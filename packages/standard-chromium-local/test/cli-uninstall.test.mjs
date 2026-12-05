import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { run } from "../cli/index.js";
import { buildUninstallPlan } from "../cli/uninstall.js";
import { baseDeps, windowsDeps } from "./helpers/cli-fixtures.mjs";

const EXISTING = new Set([
  "/opt/lc/bin/lc",
  "/Users/test/Library/Caches/ms-playwright/chromium-1255",
  "/Users/test/Library/Application Support/local-chromium",
]);

describe("lc uninstall", () => {
  it("--dry-run lists binary, browser cache, and config, and removes nothing", async () => {
    const removed = [];
    const { deps, out } = baseDeps({
      existsSync: path => EXISTING.has(path),
      pathSize: () => 1024,
      removePath: async path => {
        removed.push(path);
      },
    });
    const code = await run(["uninstall", "--dry-run"], deps);
    assert.equal(code, 0);
    assert.deepEqual(removed, []);
    assert.match(out(), /dry run, nothing deleted/);
    assert.match(out(), /\/opt\/lc\/bin\/lc/);
    assert.match(out(), /chromium-1255/);
    assert.match(out(), /chromium_headless_shell-1255/);
    assert.match(out(), /Application Support\/local-chromium/);
    assert.match(out(), /nothing was removed/);
  });

  it("is a dry run when --yes is absent", async () => {
    const removed = [];
    const { deps, out } = baseDeps({ removePath: async path => removed.push(path) });
    assert.equal(await run(["uninstall"], deps), 0);
    assert.deepEqual(removed, []);
    assert.match(out(), /nothing was removed/);
  });

  it("--yes removes only the planned paths that exist", async () => {
    const removed = [];
    const { deps, out } = baseDeps({
      existsSync: path => EXISTING.has(path),
      pathSize: () => 2048,
      removePath: async path => {
        removed.push(path);
      },
    });
    const code = await run(["uninstall", "--yes"], deps);
    assert.equal(code, 0);
    assert.deepEqual(removed.sort(), [...EXISTING].sort());
    assert.match(out(), /Removed\./);
  });

  it("--keep-browser and --keep-config narrow the plan", () => {
    const { deps } = baseDeps();
    const plan = buildUninstallPlan(deps, { keepBrowser: true, keepConfig: true });
    assert.deepEqual(plan.map(item => item.id), ["binary"]);
    assert.equal(plan[0].shared, false);
  });

  it("prints valid JSON with dryRun=true and no deletion", async () => {
    let removed = 0;
    const { deps, out } = baseDeps({
      existsSync: () => true,
      pathSize: () => 42,
      removePath: async () => {
        removed += 1;
      },
    });
    const code = await run(["uninstall", "--dry-run", "--json"], deps);
    assert.equal(code, 0);
    assert.equal(removed, 0);
    const payload = JSON.parse(out());
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.dryRun, true);
    assert.equal(payload.removed, false);
    assert.deepEqual(payload.paths.map(item => item.id), ["binary", "runtime", "chromium", "headless-shell", "config"]);
    assert.ok(payload.paths.every(item => item.bytes === 42 && item.exists === true));
  });

  it("reports a removal failure with exit code 1 without pretending success", async () => {
    const { deps, err } = baseDeps({
      isSea: true,
      existsSync: path => path === "/opt/lc/bin/lc",
      removePath: async () => {
        throw new Error("EPERM: operation not permitted");
      },
    });
    const code = await run(["uninstall", "--yes"], deps);
    assert.equal(code, 1);
    assert.match(err(), /could not remove 1 path/);
    assert.match(err(), /EPERM/);
  });

  it("uses backslash-safe paths on Windows", () => {
    const { deps } = windowsDeps();
    const plan = buildUninstallPlan(deps, {});
    assert.ok(plan.some(item => item.path === "C:\\Users\\test\\AppData\\Local\\ms-playwright\\chromium-1255"));
    assert.ok(plan.some(item => item.path === "C:\\Users\\test\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1255"));
  });
});
