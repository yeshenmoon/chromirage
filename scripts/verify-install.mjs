#!/usr/bin/env node
// Shared install self-check. Used by install.sh / install.ps1 through scripts/lib/bootstrap.mjs and
// directly by humans and agents:
//
//   node scripts/verify-install.mjs           # human table
//   node scripts/verify-install.mjs --json    # one JSON object for machines
//
// Exit codes: 0 = all checks pass, 1 = a check failed, 2 = usage error.
//
// Overlaps `lc doctor` on purpose: this runs in a source checkout with no CLI installed, while
// packages/standard-chromium-local/cli/doctor.js is the in-binary equivalent. Keep the checks in
// sync when a new platform prerequisite is added; do not make one call the other.

import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  defaultFs,
  detectLayout,
  probeBrowserState,
  probeDepsState,
  probeNodeState,
  relativeFromRoot,
  resolveFirstCommand,
} from "./lib/environment.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url)); // scripts/
export const REPO_ROOT = join(HERE, "..");

const moduleCache = new Map();

export function importCorePackage(layout) {
  const file = pathToFileURL(join(layout.packageDir, "index.js")).href;
  if (!moduleCache.has(file)) moduleCache.set(file, import(file));
  return moduleCache.get(file);
}

export function createVerifyDeps() {
  return {
    probeNode: () => probeNodeState(),
    probePlaywright: ({ layout }) => {
      const state = probeDepsState(layout);
      return {
        ok: state.ok,
        detail: state.detail,
        version: state.version,
        expected: state.pin,
      };
    },
    probePackage: async ({ layout }) => {
      const mod = await importCorePackage(layout);
      const required = ["launch", "launchContext", "launchPersistentContext"];
      const missing = required.filter(name => typeof mod[name] !== "function");
      return {
        ok: missing.length === 0,
        detail: missing.length ? `missing exports: ${missing.join(", ")}` : "imports cleanly; launch() exported",
      };
    },
    probeBrowser: ({ layout, fs }) => probeBrowserState(layout, fs),
    probeHeadless: async ({ layout }) => {
      const mod = await importCorePackage(layout);
      const startedAt = Date.now();
      const browser = await mod.launch({ headless: true, timeout: 30000 });
      try {
        const page = await browser.newPage();
        await page.goto("about:blank", { waitUntil: "load" });
        const version = browser.version();
        const ms = Date.now() - startedAt;
        return {
          ok: true,
          detail: `headless launch ok: Chromium ${version} (${ms}ms)`,
          version,
          ms,
        };
      } finally {
        await browser.close().catch(() => {});
      }
    },
  };
}

export function failedCheckNextStep(failed, layout, results) {
  if (!failed) return resolveFirstCommand(layout);
  switch (failed.name) {
    case "node":
      return failed.detail;
    case "playwright":
    case "package":
      return layout.npmCommand;
    case "chromium": {
      const browser = results.find(item => item.name === "chromium");
      return browser?.installCommand || browser?.nextStep || `node ${relativeFromRoot(layout.rootDir, join(layout.packageDir, "node_modules", "playwright", "cli.js"))} install chromium`;
    }
    case "headless":
      return resolveFirstCommand(layout);
    default:
      return resolveFirstCommand(layout);
  }
}

/**
 * Run every check in order. `deps` is injectable so the JSON contract can be tested without launching
 * a browser or touching the network.
 */
export async function verifyInstall({ rootDir = REPO_ROOT, env = process.env, fs = defaultFs, deps = {} } = {}) {
  const resolved = { ...createVerifyDeps(), ...deps };
  const layout = detectLayout(rootDir, fs);
  const ctx = { rootDir, layout, packageDir: layout.packageDir, env, fs };
  const results = [];
  const versions = { node: null, playwright: null, chromium: null };

  async function check(name, fn) {
    try {
      const outcome = (await fn()) || {};
      const entry = {
        name,
        ok: Boolean(outcome.ok),
        detail: outcome.detail || (outcome.ok ? "ok" : "failed"),
        ...outcome,
      };
      entry.name = name;
      results.push(entry);
      return entry;
    } catch (error) {
      const message = error?.message || String(error);
      const firstLine = message.split("\n").map(line => line.trim()).find(Boolean) || message;
      const entry = { name, ok: false, detail: firstLine };
      results.push(entry);
      return entry;
    }
  }

  const node = await check("node", () => resolved.probeNode(ctx));
  versions.node = node.version || node.raw || null;

  const playwright = await check("playwright", () => resolved.probePlaywright(ctx));
  versions.playwright = playwright.version || null;

  await check("package", () => resolved.probePackage(ctx));

  const browser = await check("chromium", () => resolved.probeBrowser(ctx));
  if (browser.version || browser.browserVersion || browser.revision) {
    versions.chromium = {
      revision: browser.revision || null,
      browserVersion: browser.browserVersion || browser.version || null,
      executablePath: browser.executablePath || null,
    };
  }

  await check("headless", () => resolved.probeHeadless({ ...ctx, browser }));

  const failed = results.find(item => !item.ok) || null;
  return {
    ok: !failed,
    rootDir,
    layout: layout.mode,
    packageDir: relativeFromRoot(rootDir, layout.packageDir),
    checks: results.map(item => ({
      name: item.name,
      ok: item.ok,
      detail: item.detail,
      // Keep the machine-readable fields an agent needs without dumping whole Playwright objects.
      ...(item.name === "chromium" && item.executablePath
        ? { executablePath: item.executablePath, revision: item.revision, expectedRevision: item.expectedRevision }
        : {}),
      ...(item.name === "playwright" && item.expected ? { expected: item.expected } : {}),
    })),
    versions,
    nextStep: failedCheckNextStep(failed, layout, results),
  };
}

export function formatHuman(summary) {
  const lines = ["Local Chromium install check", ""];
  for (const check of summary.checks) {
    const mark = check.ok ? "ok  " : "FAIL";
    lines.push(`  ${mark}  ${check.name.padEnd(11)} ${check.detail}`);
  }
  lines.push("");
  if (summary.ok) {
    lines.push(`PASS — install verified. Next: ${summary.nextStep}`);
  } else {
    const first = summary.checks.find(check => !check.ok);
    lines.push(`FAIL — ${first?.detail || "check failed"}`);
    lines.push(`Next: ${summary.nextStep}`);
  }
  return lines.join("\n");
}

export async function main({ argv = process.argv.slice(2), rootDir = REPO_ROOT, env = process.env, deps = {} } = {}) {
  const json = argv.includes("--json") || env.LC_JSON === "1";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write("usage: node scripts/verify-install.mjs [--json]\n");
    return 0;
  }
  const unknown = argv.filter(arg => !["--json", "--help", "-h"].includes(arg));
  if (unknown.length) {
    process.stderr.write(`verify-install: unknown argument ${unknown[0]}\n`);
    return 2;
  }
  const summary = await verifyInstall({ rootDir, env, deps });
  if (json) {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    process.stdout.write(`${formatHuman(summary)}\n`);
  }
  return summary.ok ? 0 : 1;
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

const invokedDirectly = isDirectInvocation();
if (invokedDirectly) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stderr.write(`verify-install: ${error?.stack || error}\n`);
      process.exitCode = 1;
    });
}
