import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ProfileLockedError, createProfileManager, validateProfileName } from "../index.js";

describe("managed profile manager with PID lockfile and cloning", () => {
  it("validates profile names, tracks metadata, prevents concurrent locks, and clones cleanly", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lc-profiles-test-"));
    try {
      assert.throws(() => validateProfileName("../escape"), TypeError);
      assert.throws(() => validateProfileName(""), TypeError);
      assert.throws(() => validateProfileName("bad name"), TypeError);

      const launched = [];
      const manager = createProfileManager({
        rootDir: tmpRoot,
        launcher: async (userDataDir, opts) => {
          launched.push({ userDataDir, opts });
          fs.writeFileSync(path.join(userDataDir, "cookies.db"), "session-data");
          fs.writeFileSync(path.join(userDataDir, "SingletonLock"), "transient");
          return {
            async close() {},
          };
        },
      });

      const created = manager.ensure("acct-jp", { region: "JP", notes: "primary", tags: ["prod"] });
      assert.equal(created.name, "acct-jp");
      assert.equal(created.region, "JP");
      assert.equal(created.locked, false);

      const ctx = await manager.launch("acct-jp", { headless: true });
      assert.equal(ctx.profileName, "acct-jp");
      assert.equal(launched[0].opts.region, "JP");
      assert.equal(manager.get("acct-jp").locked, true);

      // Concurrent launch / delete / clone must reject with ProfileLockedError
      await assert.rejects(() => manager.launch("acct-jp"), ProfileLockedError);
      assert.throws(() => manager.delete("acct-jp"), ProfileLockedError);
      assert.throws(() => manager.clone("acct-jp", "acct-jp-copy"), ProfileLockedError);

      await ctx.close();
      assert.equal(manager.get("acct-jp").locked, false);
      assert.ok(manager.get("acct-jp").lastUsedAt);

      // Clone copies session files while excluding Chromium SingletonLock
      const cloned = manager.clone("acct-jp", "acct-jp-copy");
      assert.equal(cloned.clonedFrom, "acct-jp");
      assert.equal(cloned.region, "JP");
      assert.equal(fs.readFileSync(path.join(cloned.userDataDir, "cookies.db"), "utf8"), "session-data");
      assert.equal(fs.existsSync(path.join(cloned.userDataDir, "SingletonLock")), false);

      assert.deepEqual(manager.list().map(p => p.name), ["acct-jp", "acct-jp-copy"]);
      assert.equal(manager.delete("acct-jp-copy"), true);
      assert.equal(manager.get("acct-jp-copy"), null);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("automatically reaps stale locks from dead PIDs and releases locks on launch failure", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lc-profiles-stale-"));
    try {
      const manager = createProfileManager({
        rootDir: tmpRoot,
        isPidAlive: pid => pid === process.pid,
        launcher: async () => {
          throw new Error("simulated browser crash");
        },
      });

      const info = manager.ensure("crashed-worker");
      fs.writeFileSync(path.join(info.baseDir, "profile.lock"), JSON.stringify({ pid: 999999 }));
      fs.writeFileSync(path.join(info.userDataDir, "SingletonLock"), "stale");

      assert.equal(manager.get("crashed-worker").stale, true);
      assert.equal(manager.get("crashed-worker").locked, false);

      const cleaned = manager.cleanupStaleLocks();
      assert.deepEqual(cleaned, ["crashed-worker"]);
      assert.equal(fs.existsSync(path.join(info.userDataDir, "SingletonLock")), false);

      // Failed launch must also release the lock it acquired
      await assert.rejects(() => manager.launch("crashed-worker"), /simulated browser crash/);
      assert.equal(manager.get("crashed-worker").locked, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
