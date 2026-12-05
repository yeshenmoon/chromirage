#!/usr/bin/env node
// One-command installer for Local Chromium.
//
// Installers are intentionally thin: install.sh / install.ps1 only find Node and delegate here. All the
// decision-making (layout detection, step order, idempotency, JSON summary) lives in this module so it can
// be unit-tested with injected probes.
//
//   node scripts/lib/bootstrap.mjs            # install (or repair) and verify
//   node scripts/lib/bootstrap.mjs --check    # verify only, change nothing
//   LC_JSON=1 node scripts/lib/bootstrap.mjs  # one JSON object on stdout, progress on stderr
//   LC_AUTO_INSTALL=0 ...                     # never download; fail with the exact command instead
//
// Exit codes: 0 = verified, 1 = a step failed, 2 = usage error.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MIN_NODE_MAJOR,
  defaultFs,
  detectLayout,
  findPlaywrightDir,
  probeBrowserState,
  probeDepsState,
  probeNodeState,
  relativeFromRoot,
  resolveFirstCommand,
} from "./environment.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url)); // scripts/lib
export const REPO_ROOT = join(HERE, "..", "..");
const VERIFY_INSTALL = new URL("../verify-install.mjs", import.meta.url);

function commandLine(argv) {
  return `node scripts/lib/bootstrap.mjs${argv.length ? ` ${argv.join(" ")}` : ""}`;
}

export function createDefaultDeps() {
  return {
    probeNode: () => probeNodeState(),
    probeDeps: ({ layout, fs }) => probeDepsState(layout, fs),
    installDeps: ({ layout, env }) => {
      const result = spawnSync("npm", layout.npmArgs, {
        cwd: layout.rootDir,
        env,
        // stdout of npm must never be confused with our JSON on stdout.
        stdio: ["inherit", 2, 2],
      });
      if (result.error) {
        return { ok: false, detail: `npm install failed: ${result.error.message}` };
      }
      return {
        ok: result.status === 0,
        detail: result.status === 0 ? `${layout.npmCommand} completed` : `npm install failed (exit ${result.status})`,
      };
    },
    probeBrowser: ({ layout, fs }) => probeBrowserState(layout, fs),
    installBrowser: ({ layout, env, fs }) => {
      const pwDir = findPlaywrightDir(layout, fs);
      if (!pwDir) return { ok: false, detail: "playwright is not installed" };
      const cli = join(pwDir, "cli.js");
      const result = spawnSync(process.execPath, [cli, "install", "chromium"], {
        cwd: layout.rootDir,
        env,
        stdio: ["inherit", 2, 2],
      });
      if (result.error) {
        return { ok: false, detail: `Chromium install failed: ${result.error.message}` };
      }
      return {
        ok: result.status === 0,
        detail: result.status === 0 ? "playwright install chromium completed" : `playwright install chromium failed (exit ${result.status})`,
      };
    },
    selfCheck: async ({ rootDir, env, fs }) => {
      const { verifyInstall } = await import(VERIFY_INSTALL.href);
      const summary = await verifyInstall({ rootDir, env, fs });
      const failed = summary.checks.find(item => !item.ok);
      return {
        ok: summary.ok,
        detail: summary.ok
          ? "headless launch verified"
          : `${failed?.name || "check"} failed: ${failed?.detail || "unknown error"}`,
        nextStep: summary.nextStep,
      };
    },
  };
}

function humanSummary(summary) {
  const lines = ["Local Chromium bootstrap", ""];
  for (const step of summary.steps) {
    const state = step.ok ? (step.skipped ? "skip" : "ok  ") : "FAIL";
    lines.push(`  [${state}] ${step.name.padEnd(12)} ${step.detail}`);
  }
  lines.push("");
  if (summary.ok) {
    lines.push(`PASS — install verified. Next: ${summary.nextStep}`);
    lines.push("Source checkout: `lc` is not on PATH; use `npx lc <cmd>` or `npm run -s lc -- <cmd>`.");
  } else {
    lines.push(`FAIL — ${summary.reason || "bootstrap failed"}`);
    lines.push(`Next: ${summary.nextStep}`);
  }
  return lines.join("\n");
}

/**
 * Orchestrate the install. Every external action is injected through `deps`:
 *   probeNode(ctx), probeDeps(ctx), installDeps(ctx), probeBrowser(ctx), installBrowser(ctx), selfCheck(ctx)
 * Each returns `{ ok, detail, ... }`. Nothing else touches the machine.
 */
export async function runBootstrap(options = {}) {
  const rootDir = options.rootDir || REPO_ROOT;
  const env = options.env || process.env;
  const fs = options.fs || defaultFs;
  const argv = options.argv || [];
  const stdout = options.stdout || (text => process.stdout.write(text));
  const stderr = options.stderr || (text => process.stderr.write(text));
  const deps = { ...createDefaultDeps(), ...(options.deps || {}) };

  const known = ["--check", "--yes", "--help", "-h"];
  const unknown = argv.filter(arg => !known.includes(arg));
  if (unknown.length) {
    stderr(`[bootstrap] unknown argument: ${unknown[0]}\n`);
    stderr(`usage: ${commandLine(["--check", "--yes"])}\n`);
    return {
      ok: false,
      exitCode: 2,
      layout: null,
      packageDir: null,
      steps: [],
      nextStep: commandLine([]),
      reason: `unknown argument ${unknown[0]}`,
    };
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    stdout([
      "usage: sh install.sh [--check] [--yes]",
      "       install.ps1 [-Check] [-Yes]",
      "",
      "  --check   verify only, change nothing",
      "  --yes     non-interactive (the installer never prompts; accepted for CI/agents)",
      "",
      "Env: LC_JSON=1 (one JSON object on stdout), LC_AUTO_INSTALL=0 (never download).",
    ].join("\n") + "\n");
    return { ok: true, exitCode: 0, layout: null, packageDir: null, steps: [], nextStep: "", reason: null };
  }

  const json = env.LC_JSON === "1";
  const checkOnly = argv.includes("--check");
  const autoInstall = env.LC_AUTO_INSTALL !== "0";
  const layout = detectLayout(rootDir, fs);
  const firstCommand = resolveFirstCommand(layout, fs);
  const steps = [];
  const summary = {
    ok: false,
    layout: layout.mode,
    packageDir: relativeFromRoot(rootDir, layout.packageDir),
    steps,
    nextStep: firstCommand,
    reason: null,
  };

  const log = text => stderr(`[bootstrap] ${text}\n`);
  const record = (name, ok, detail, extra = {}) => {
    const step = { name, ok: Boolean(ok), skipped: Boolean(extra.skipped), detail, ...extra };
    steps.push(step);
    log(`${step.ok ? (step.skipped ? "skip" : "ok") : "FAIL"} ${name}: ${detail}`);
    return step;
  };
  const finish = (ok, reason = null, nextStep = firstCommand) => {
    summary.ok = ok;
    summary.reason = reason;
    summary.nextStep = ok ? firstCommand : nextStep;
    if (json) {
      stdout(`${JSON.stringify(summary)}\n`);
    } else {
      stdout(`${humanSummary(summary)}\n`);
    }
    return summary;
  };

  log(`repo ${rootDir}`);
  log(`layout ${layout.mode}: ${layout.installKind}${checkOnly ? " (--check: no changes)" : ""}`);

  // 1. Node version. Fail here before any download: an old Node cannot run the package or Playwright.
  let nodeState;
  try {
    nodeState = deps.probeNode({ rootDir, env });
  } catch (error) {
    nodeState = { ok: false, detail: error?.message || String(error), fix: error?.message || String(error) };
  }
  if (!nodeState?.ok) {
    record("node", false, nodeState?.detail || "Node.js check failed");
    return finish(false, nodeState?.detail || "Node.js check failed", nodeState?.fix || `Install Node.js >= ${MIN_NODE_MAJOR} from https://nodejs.org/en/download`);
  }
  record("node", true, nodeState.detail || nodeState.version || "ok");

  // 2. JS dependencies. Skipped when the pinned Playwright already resolves.
  let depState = await deps.probeDeps({ rootDir, layout, packageDir: layout.packageDir, env, fs });
  if (depState?.ok) {
    record("dependencies", true, `${depState.detail} already installed`, { skipped: true });
  } else if (checkOnly) {
    record("dependencies", false, depState?.detail || "dependencies missing");
    return finish(false, "dependencies are not installed (--check does not modify anything)", layout.npmCommand);
  } else if (!autoInstall) {
    record("dependencies", false, "dependencies are not installed and LC_AUTO_INSTALL=0");
    return finish(false, "downloads disabled by LC_AUTO_INSTALL=0", layout.npmCommand);
  } else {
    log(`installing dependencies with: ${layout.npmCommand}`);
    const installed = await deps.installDeps({ rootDir, layout, packageDir: layout.packageDir, env, fs });
    if (!installed?.ok) {
      record("dependencies", false, installed?.detail || "npm install failed");
      return finish(false, "dependency installation failed", layout.npmCommand);
    }
    depState = await deps.probeDeps({ rootDir, layout, packageDir: layout.packageDir, env, fs });
    if (!depState?.ok) {
      record("dependencies", false, depState?.detail || "dependencies still missing after install");
      return finish(false, "dependencies are still missing after npm install", layout.npmCommand);
    }
    record("dependencies", true, `installed ${depState.detail}`);
  }

  // 3. Pinned Chromium. Always reuse Playwright's own installer so the revision matches the package pin.
  let browserState = await deps.probeBrowser({ rootDir, layout, packageDir: layout.packageDir, env, fs });
  if (browserState?.ok) {
    record("chromium", true, `${browserState.detail} already installed`, { skipped: true });
  } else if (checkOnly) {
    record("chromium", false, browserState?.detail || "Chromium missing");
    return finish(false, "Chromium is not installed (--check does not modify anything)", browserState?.installCommand || "node scripts/verify-install.mjs");
  } else if (!autoInstall) {
    record("chromium", false, `${browserState?.detail || "Chromium missing"}; LC_AUTO_INSTALL=0`);
    return finish(
      false,
      "Chromium is missing and downloads are disabled by LC_AUTO_INSTALL=0",
      browserState?.installCommand || "LC_AUTO_INSTALL=1 sh install.sh",
    );
  } else {
    log(`downloading Chromium with: ${browserState?.installCommand || "playwright install chromium"}`);
    const installed = await deps.installBrowser({ rootDir, layout, packageDir: layout.packageDir, env, fs });
    if (!installed?.ok) {
      record("chromium", false, installed?.detail || "Chromium download failed");
      return finish(false, "Chromium download failed", browserState?.installCommand || "node scripts/verify-install.mjs");
    }
    browserState = await deps.probeBrowser({ rootDir, layout, packageDir: layout.packageDir, env, fs });
    if (!browserState?.ok) {
      record("chromium", false, browserState?.detail || "Chromium still missing after install");
      return finish(false, "Chromium is still missing after install", browserState?.installCommand || "node scripts/verify-install.mjs");
    }
    record("chromium", true, `installed ${browserState.detail}`);
  }

  // 4. Self-check. Always runs, including on a re-run, so "already installed" is proven not assumed.
  let selfCheck;
  try {
    selfCheck = await deps.selfCheck({ rootDir, layout, packageDir: layout.packageDir, env, fs });
  } catch (error) {
    selfCheck = { ok: false, detail: error?.message || String(error), nextStep: "node scripts/verify-install.mjs" };
  }
  if (!selfCheck?.ok) {
    record("self-check", false, selfCheck?.detail || "self-check failed");
    return finish(false, selfCheck?.detail || "self-check failed", selfCheck?.nextStep || "node scripts/verify-install.mjs");
  }
  record("self-check", true, selfCheck.detail || "headless launch verified");

  log(`next: ${firstCommand}`);
  return finish(true, null);
}

export async function main({ argv = process.argv.slice(2), env = process.env, rootDir = REPO_ROOT, fs = defaultFs, deps = {} } = {}) {
  const summary = await runBootstrap({ argv, env, rootDir, fs, deps });
  if (Number.isInteger(summary.exitCode)) return summary.exitCode;
  return summary.ok ? 0 : 1;
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    // `import.meta.url` is real-resolved by Node; compare real paths so a symlinked checkout
    // (macOS /tmp -> /private/tmp) still runs instead of silently exiting 0.
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  }
}

const invokedDirectly = isDirectInvocation();
if (invokedDirectly) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stderr.write(`[bootstrap] ${error?.stack || error}\n`);
      process.exitCode = 1;
    });
}
