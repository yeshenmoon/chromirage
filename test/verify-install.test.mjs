// Contract tests for scripts/verify-install.mjs. The probes are injected, so this never launches a
// browser and never touches the network; it locks the JSON shape an agent is expected to parse.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verifyInstall, formatHuman } from "../scripts/verify-install.mjs";

function makeRepo(rootPackage = null) {
  const rootDir = mkdtempSync(join(tmpdir(), "lc-verify-"));
  if (rootPackage !== null) writeFileSync(join(rootDir, "package.json"), JSON.stringify(rootPackage));
  const coreDir = join(rootDir, "packages", "standard-chromium-local");
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(join(coreDir, "package.json"), JSON.stringify({ name: "standard-chromium-local", dependencies: { playwright: "1.65.1" } }));
  return rootDir;
}

function healthyDeps() {
  return {
    probeNode: () => ({ ok: true, version: "v22.12.0", detail: "v22.12.0 (>= 20)" }),
    probePlaywright: () => ({ ok: true, version: "1.65.1", expected: "1.65.1", detail: "playwright 1.65.1 (pinned 1.65.1)" }),
    probePackage: () => ({ ok: true, detail: "imports cleanly; launch() exported" }),
    probeBrowser: () => ({
      ok: true,
      detail: "Chromium 1255 (159.0.8154.6)",
      executablePath: "/cache/ms-playwright/chromium-1255/chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      revision: "1255",
      expectedRevision: "1255",
      browserVersion: "159.0.8154.6",
      installCommand: "node cli.js install chromium",
    }),
    probeHeadless: () => ({ ok: true, detail: "headless launch ok: Chromium 159.0.8154.6 (300ms)", version: "159.0.8154.6", ms: 300 }),
  };
}

test("verify-install JSON shape: ordered checks, versions, and nextStep", async () => {
  const rootDir = makeRepo();
  const summary = await verifyInstall({ rootDir, deps: healthyDeps() });

  assert.equal(summary.ok, true);
  assert.deepEqual(Object.keys(summary).sort(), ["checks", "layout", "nextStep", "ok", "packageDir", "rootDir", "versions"]);
  assert.deepEqual(summary.checks.map(check => check.name), ["node", "playwright", "package", "chromium", "headless"]);
  for (const check of summary.checks) {
    assert.equal(typeof check.ok, "boolean");
    assert.equal(typeof check.detail, "string");
  }
  assert.equal(summary.layout, "prefix");
  assert.equal(summary.versions.node, "v22.12.0");
  assert.equal(summary.versions.playwright, "1.65.1");
  assert.deepEqual(summary.versions.chromium, {
    revision: "1255",
    browserVersion: "159.0.8154.6",
    executablePath: "/cache/ms-playwright/chromium-1255/chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  });
  assert.equal(summary.nextStep, "node scripts/hello.mjs");
  // The summary must be JSON-safe: no Error objects, no Playwright handles.
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(summary)));
});

test("verify-install returns a fix command for the first failed check", async () => {
  const rootDir = makeRepo();
  const deps = healthyDeps();
  deps.probeBrowser = () => ({
    ok: false,
    detail: "Chromium is not installed at /cache/chromium-1255/x",
    installCommand: "node packages/standard-chromium-local/node_modules/playwright/cli.js install chromium",
    revision: null,
    expectedRevision: "1255",
  });

  const summary = await verifyInstall({ rootDir, deps });

  assert.equal(summary.ok, false);
  const chromium = summary.checks.find(check => check.name === "chromium");
  assert.equal(chromium.ok, false);
  assert.match(summary.nextStep, /install chromium/);
  assert.match(formatHuman(summary), /^FAIL — Chromium is not installed/m);
});

test("verify-install catches a thrown probe as a failed check instead of crashing", async () => {
  const rootDir = makeRepo();
  const deps = healthyDeps();
  deps.probePackage = () => {
    throw new Error("Cannot find module 'playwright'");
  };

  const summary = await verifyInstall({ rootDir, deps });

  assert.equal(summary.ok, false);
  assert.equal(summary.checks.find(check => check.name === "package").ok, false);
  assert.match(summary.checks.find(check => check.name === "package").detail, /Cannot find module/);
});

test("verify-install detects root layout when a root bin appears", async () => {
  const rootDir = makeRepo({ name: "local-chromium", bin: { lc: "bin/lc.mjs" } });
  const summary = await verifyInstall({ rootDir, deps: healthyDeps() });
  assert.equal(summary.layout, "root");
});
