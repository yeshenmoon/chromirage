// Tests for the install orchestration and layout detection. No npm, no network, no browser: every
// external action is injected. Layout fixtures are real temporary directories, because that is the part
// of the logic that must survive both this branch and the packaging branch.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runBootstrap } from "../scripts/lib/bootstrap.mjs";
import { detectLayout, resolveFirstCommand } from "../scripts/lib/environment.mjs";

function makeRepo({ rootPackage = null, corePackage = {} } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), "lc-bootstrap-"));
  if (rootPackage !== null) {
    writeFileSync(join(rootDir, "package.json"), JSON.stringify(rootPackage));
  }
  const coreDir = join(rootDir, "packages", "standard-chromium-local");
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(
    join(coreDir, "package.json"),
    JSON.stringify({ name: "standard-chromium-local", version: "1.2.0", dependencies: { playwright: "1.65.1" }, ...corePackage }),
  );
  return rootDir;
}

function collector() {
  const chunks = [];
  return { write: text => chunks.push(text), text: () => chunks.join("") };
}

/**
 * A stateful fake that behaves like a fresh machine on the first run and an installed machine afterwards.
 * `calls` records the mutating actions only, which is how the tests prove idempotency.
 */
function fakeMachine({ node = { ok: true, version: "v22.12.0", detail: "v22.12.0 (>= 20)" }, depsInstalled = false, browserInstalled = false } = {}) {
  const calls = [];
  const state = { depsInstalled, browserInstalled };
  const deps = {
    probeNode: () => node,
    probeDeps: () => (state.depsInstalled
      ? { ok: true, version: "1.65.1", pin: "1.65.1", detail: "playwright 1.65.1 (pinned 1.65.1)" }
      : { ok: false, version: null, pin: "1.65.1", detail: "playwright is not installed" }),
    installDeps: () => {
      calls.push("installDeps");
      state.depsInstalled = true;
      return { ok: true, detail: "npm install completed" };
    },
    probeBrowser: () => (state.browserInstalled
      ? { ok: true, revision: "1255", expectedRevision: "1255", browserVersion: "159.0.8154.6", detail: "Chromium 1255 (159.0.8154.6)", installCommand: "node cli.js install chromium" }
      : { ok: false, revision: null, expectedRevision: "1255", detail: "Chromium is not installed at /missing", installCommand: "node cli.js install chromium" }),
    installBrowser: () => {
      calls.push("installBrowser");
      state.browserInstalled = true;
      return { ok: true, detail: "playwright install chromium completed" };
    },
    selfCheck: () => {
      calls.push("selfCheck");
      return { ok: true, detail: "headless launch verified" };
    },
  };
  return { deps, calls, state };
}

test("fresh install runs all four steps in order and performs both downloads", async () => {
  const rootDir = makeRepo();
  const machine = fakeMachine();
  const stdout = collector();
  const stderr = collector();

  const summary = await runBootstrap({ rootDir, env: {}, argv: [], deps: machine.deps, stdout: stdout.write, stderr: stderr.write });

  assert.equal(summary.ok, true);
  assert.deepEqual(summary.steps.map(step => step.name), ["node", "dependencies", "chromium", "self-check"]);
  assert.deepEqual(machine.calls, ["installDeps", "installBrowser", "selfCheck"]);
  assert.equal(summary.steps[1].skipped, false);
  assert.equal(summary.steps[2].skipped, false);
  assert.equal(summary.nextStep, "node scripts/hello.mjs");
  assert.match(stdout.text(), /PASS — install verified/);
  // Progress goes to stderr, not stdout.
  assert.match(stderr.text(), /downloading Chromium/);
});

test("second run skips both downloads but still runs the self-check and reports verified", async () => {
  const rootDir = makeRepo();
  const machine = fakeMachine({ depsInstalled: true, browserInstalled: true });
  const stdout = collector();

  const summary = await runBootstrap({
    rootDir,
    env: {},
    argv: [],
    deps: machine.deps,
    stdout: stdout.write,
    stderr: () => {},
  });

  assert.equal(summary.ok, true);
  assert.deepEqual(machine.calls, ["selfCheck"]);
  assert.equal(summary.steps.find(step => step.name === "dependencies").skipped, true);
  assert.equal(summary.steps.find(step => step.name === "chromium").skipped, true);
  assert.equal(summary.steps.find(step => step.name === "self-check").ok, true);
  assert.match(stdout.text(), /already installed/);
  assert.match(stdout.text(), /PASS/);
});

test("Node too old fails before any install work and prints the exact fix", async () => {
  const rootDir = makeRepo();
  const machine = fakeMachine({
    node: { ok: false, version: "v18.19.1", detail: "Node.js v18.19.1 is too old; need Node.js >= 20", fix: 'nvm install 22 && nvm use 22' },
  });

  const summary = await runBootstrap({
    rootDir,
    env: {},
    argv: [],
    deps: machine.deps,
    stdout: () => {},
    stderr: () => {},
  });

  assert.equal(summary.ok, false);
  assert.equal(machine.calls.length, 0);
  assert.equal(summary.steps.length, 1);
  assert.equal(summary.steps[0].name, "node");
  assert.match(summary.nextStep, /nvm install 22/);
});

test("LC_AUTO_INSTALL=0 never downloads and returns the copy-pasteable browser command", async () => {
  const rootDir = makeRepo();
  const machine = fakeMachine({ depsInstalled: true, browserInstalled: false });

  const summary = await runBootstrap({
    rootDir,
    env: { LC_AUTO_INSTALL: "0" },
    argv: [],
    deps: machine.deps,
    stdout: () => {},
    stderr: () => {},
  });

  assert.equal(summary.ok, false);
  assert.deepEqual(machine.calls, []);
  assert.match(summary.nextStep, /install chromium/);
  assert.match(summary.reason, /LC_AUTO_INSTALL=0/);
});

test("--check on a fresh tree changes nothing and fails with the npm command", async () => {
  const rootDir = makeRepo();
  const machine = fakeMachine();

  const summary = await runBootstrap({
    rootDir,
    env: {},
    argv: ["--check"],
    deps: machine.deps,
    stdout: () => {},
    stderr: () => {},
  });

  assert.equal(summary.ok, false);
  assert.deepEqual(machine.calls, []);
  assert.match(summary.nextStep, /npm --prefix packages\/standard-chromium-local install/);
});

test("LC_JSON=1 emits exactly one JSON object with the documented shape", async () => {
  const rootDir = makeRepo();
  const machine = fakeMachine({ depsInstalled: true, browserInstalled: true });
  const stdout = collector();
  const stderr = collector();

  const summary = await runBootstrap({
    rootDir,
    env: { LC_JSON: "1" },
    argv: [],
    deps: machine.deps,
    stdout: stdout.write,
    stderr: stderr.write,
  });

  const lines = stdout.text().trim().split("\n");
  assert.equal(lines.length, 1, "stdout must contain exactly one line of JSON");
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(parsed).sort(), ["layout", "nextStep", "ok", "packageDir", "reason", "steps"]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.layout, "prefix");
  assert.equal(typeof parsed.nextStep, "string");
  for (const step of parsed.steps) {
    assert.equal(typeof step.name, "string");
    assert.equal(typeof step.ok, "boolean");
    assert.equal(typeof step.detail, "string");
  }
  assert.equal(JSON.stringify(parsed), JSON.stringify(summary));
  assert.match(stderr.text(), /\[bootstrap\]/);
});

test("layout detection picks prefix install without a root bin/workspaces", () => {
  const rootDir = makeRepo();
  const layout = detectLayout(rootDir);
  assert.equal(layout.mode, "prefix");
  assert.deepEqual(layout.npmArgs.slice(0, 4), ["--prefix", "packages/standard-chromium-local", "install", "--no-audit"]);
  assert.equal(resolveFirstCommand(layout), "node scripts/hello.mjs");
});

test("layout detection picks root install when the packaging branch adds a bin", () => {
  const rootDir = makeRepo({ rootPackage: { name: "local-chromium", bin: { lc: "bin/lc.mjs" } } });
  const layout = detectLayout(rootDir);
  assert.equal(layout.mode, "root");
  assert.deepEqual(layout.npmArgs, ["install", "--no-audit", "--no-fund"]);
});

test("layout detection picks root install for workspaces, and prefix for an inert root manifest", () => {
  const workspacesRoot = makeRepo({ rootPackage: { name: "local-chromium", workspaces: ["packages/*"] } });
  assert.equal(detectLayout(workspacesRoot).mode, "root");

  const inertRoot = makeRepo({ rootPackage: { name: "local-chromium", private: true } });
  assert.equal(detectLayout(inertRoot).mode, "prefix");
});

test("first command prefers an installed lc binary when the packaging branch provides one", () => {
  const rootDir = makeRepo({ rootPackage: { name: "local-chromium", bin: { lc: "bin/lc.mjs" } } });
  const binDir = join(rootDir, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "lc"), "#!/bin/sh\n");
  const layout = detectLayout(rootDir);
  assert.equal(resolveFirstCommand(layout), "./node_modules/.bin/lc");
});

// `install.sh` execs this file as `node <repo>/scripts/lib/bootstrap.mjs`. If the checkout path is a
// symlink (macOS `/tmp` -> `/private/tmp`, or a symlinked project dir) Node real-resolves
// `import.meta.url` but not `process.argv[1]`, so a naive string compare decides the module was
// imported and never calls main(). The install then prints nothing and exits 0 — a silent no-op that
// reports success. Probe with `--help`, which prints usage and exits without touching anything.
test("the CLI still runs when the checkout path is reached through a symlink", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = join(here, "..", "scripts", "lib", "bootstrap.mjs");
  const linkParent = mkdtempSync(join(tmpdir(), "lc-bootstrap-link-"));
  const linkedRepo = join(linkParent, "repo");
  symlinkSync(join(here, ".."), linkedRepo);

  try {
    const run = spawnSync(process.execPath, [join(linkedRepo, "scripts", "lib", "bootstrap.mjs"), "--help"], {
      encoding: "utf8",
      env: { ...process.env, LC_JSON: "0" },
    });
    assert.equal(run.status, 0);
    assert.match(run.stdout, /usage: sh install\.sh/);
  } finally {
    rmSync(linkParent, { recursive: true, force: true });
  }
});
