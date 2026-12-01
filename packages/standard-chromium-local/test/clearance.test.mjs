import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { chromium } from "playwright";
import { ProfileLockedError, createProfileManager } from "../index.js";

const sqlite = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:sqlite") : undefined;
const hasChromium = (() => {
  try {
    return fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
const UA = "Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0 Safari/537.36";

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lc-clearance-"));
  return Promise.resolve(fn(root)).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

function writeCookieStore(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  db.exec("CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO cookies (host_key, name, value) VALUES (?, ?, ?)");
  for (const row of rows) insert.run(...row);
  db.close();
}

function readCookieNames(file) {
  const db = new sqlite.DatabaseSync(file);
  try {
    return db.prepare("SELECT name FROM cookies ORDER BY name").all().map(r => r.name);
  } finally {
    db.close();
  }
}

describe("cf_clearance <-> exit IP / User-Agent binding (advisory, opt-in)", () => {
  it("records, reads and checks a binding explicitly; nothing is recorded implicitly", () =>
    withRoot(async root => {
      const launched = [];
      const manager = createProfileManager({
        rootDir: root,
        launcher: async (dir, opts) => {
          launched.push(opts);
          return { async close() {} };
        },
      });
      assert.deepEqual(manager.checkClearanceBinding("ghost", { exitIp: "1.2.3.4" }), {
        bound: false,
        matches: false,
        reason: "profile does not exist",
        stored: null,
      });
      assert.throws(() => manager.recordClearanceBinding("ghost", { exitIp: "1.2.3.4", userAgent: UA }), /does not exist/);

      manager.ensure("acct");
      const ctx = await manager.launch("acct", { headless: true });
      await ctx.close();
      assert.equal(manager.getClearanceBinding("acct"), null);
      assert.equal(manager.checkClearanceBinding("acct", { exitIp: "1.2.3.4", userAgent: UA }).bound, false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "acct", "metadata.json"), "utf8")).clearanceBinding, undefined);

      assert.throws(() => manager.recordClearanceBinding("acct", { exitIp: "", userAgent: UA }), TypeError);
      assert.throws(() => manager.recordClearanceBinding("acct", { exitIp: "1.2.3.4" }), TypeError);
      const stored = manager.recordClearanceBinding("acct", { exitIp: "203.0.113.7", userAgent: UA });
      assert.deepEqual(Object.keys(stored).sort(), ["capturedAt", "exitIp", "userAgent"]);
      assert.equal(Number.isNaN(Date.parse(stored.capturedAt)), false);
      assert.deepEqual(manager.getClearanceBinding("acct"), stored);

      const same = manager.checkClearanceBinding("acct", { exitIp: "203.0.113.7", userAgent: UA });
      assert.equal(same.bound, true);
      assert.equal(same.matches, true);
      assert.deepEqual(same.stored, stored);

      const moved = manager.checkClearanceBinding("acct", { exitIp: "198.51.100.9", userAgent: UA });
      assert.equal(moved.matches, false);
      assert.match(moved.reason, /exit IP changed \(recorded 203\.0\.113\.7, current 198\.51\.100\.9\)/);
      const newUa = manager.checkClearanceBinding("acct", { exitIp: "203.0.113.7", userAgent: "Other/1.0" });
      assert.equal(newUa.matches, false);
      assert.match(newUa.reason, /User-Agent changed/);
      const none = manager.checkClearanceBinding("acct", {});
      assert.equal(none.bound, true);
      assert.equal(none.matches, false);
      assert.match(none.reason, /cannot compare/);
      assert.equal(manager.checkClearanceBinding("acct", { exitIp: "203.0.113.7" }).matches, true);

      // The binding survives ensure(), launch() and clone() metadata rewrites.
      manager.ensure("acct", { notes: "n" });
      assert.deepEqual(manager.getClearanceBinding("acct"), stored);
      await (await manager.launch("acct")).close();
      assert.deepEqual(manager.getClearanceBinding("acct"), stored);
      manager.clone("acct", "acct-copy");
      assert.deepEqual(manager.getClearanceBinding("acct-copy"), stored);
      assert.equal(launched.every(opts => !("onExitChange" in opts) && !("exitIp" in opts)), true);
    }));

  it("purgeClearance is a safe no-op without a profile or cookie store", () =>
    withRoot(async root => {
      const manager = createProfileManager({ rootDir: root });
      assert.deepEqual(manager.purgeClearance("missing"), { profile: "missing", exists: false, purged: 0, stores: [], bindingCleared: false });
      manager.ensure("empty");
      manager.recordClearanceBinding("empty", { exitIp: "203.0.113.7", userAgent: UA });
      const result = manager.purgeClearance("empty");
      assert.equal(result.exists, true);
      assert.equal(result.purged, 0);
      assert.deepEqual(result.stores, []);
      assert.equal(manager.getClearanceBinding("empty"), null);
      assert.equal(manager.get("empty").locked, false);
    }));

  it("purgeClearance removes only cf_clearance and __cf_bm rows, refuses locked profiles", { skip: !sqlite }, () =>
    withRoot(async root => {
      const manager = createProfileManager({ rootDir: root });
      manager.ensure("acct");
      const store = path.join(root, "acct", "user-data", "Default", "Network", "Cookies");
      const legacy = path.join(root, "acct", "user-data", "Default", "Cookies");
      writeCookieStore(store, [
        [".example.com", "cf_clearance", "abc"],
        [".example.com", "__cf_bm", "def"],
        [".other.org", "cf_clearance", "ghi"],
        [".example.com", "session", "keep"],
        [".example.com", "_cf_bm_lookalike", "keep"],
      ]);
      writeCookieStore(legacy, [[".example.com", "cf_clearance", "old"], [".example.com", "pref", "keep"]]);
      manager.recordClearanceBinding("acct", { exitIp: "203.0.113.7", userAgent: UA });

      manager.acquireLock("acct");
      assert.throws(() => manager.purgeClearance("acct"), ProfileLockedError);
      assert.deepEqual(readCookieNames(store), ["__cf_bm", "_cf_bm_lookalike", "cf_clearance", "cf_clearance", "session"]);
      manager.releaseLock("acct");

      const result = manager.purgeClearance("acct");
      assert.equal(result.purged, 4);
      assert.deepEqual(result.stores.map(item => item.deleted), [3, 1]);
      assert.equal(result.bindingCleared, true);
      assert.deepEqual(readCookieNames(store), ["_cf_bm_lookalike", "session"]);
      assert.deepEqual(readCookieNames(legacy), ["pref"]);
      assert.equal(manager.getClearanceBinding("acct"), null);
      assert.equal(manager.get("acct").locked, false);
      assert.equal(manager.purgeClearance("acct").purged, 0);
    }));

  it("launch ignores clearance by default and only acts on an explicit onExitChange", { skip: !sqlite }, () =>
    withRoot(async root => {
      const seen = [];
      const manager = createProfileManager({
        rootDir: root,
        launcher: async (dir, opts) => {
          seen.push({ dir, opts });
          return { async close() {} };
        },
      });
      manager.ensure("acct");
      const store = path.join(root, "acct", "user-data", "Default", "Network", "Cookies");
      writeCookieStore(store, [[".example.com", "cf_clearance", "abc"], [".example.com", "session", "keep"]]);
      manager.recordClearanceBinding("acct", { exitIp: "203.0.113.7", userAgent: UA });

      const warnings = [];
      const onWarning = warning => warnings.push(warning);
      process.on("warning", onWarning);
      try {
        // Default: moved exit IP is not even looked at; cookies and binding stay untouched.
        const plain = await manager.launch("acct", { headless: true, userAgent: "Other/1.0" });
        await plain.close();
        assert.deepEqual(seen.at(-1).opts, { headless: true, userAgent: "Other/1.0" });
        assert.equal(plain.clearanceCheck, undefined);
        assert.deepEqual(readCookieNames(store), ["cf_clearance", "session"]);
        const explicitIgnore = await manager.launch("acct", { onExitChange: "ignore", exitIp: "198.51.100.9" });
        await explicitIgnore.close();
        assert.deepEqual(seen.at(-1).opts, {});
        assert.deepEqual(readCookieNames(store), ["cf_clearance", "session"]);

        await assert.rejects(() => manager.launch("acct", { onExitChange: "nuke" }), /onExitChange must be one of/);
        await assert.rejects(() => manager.launch("acct", { onExitChange: "warn" }), /needs exitIp and\/or userAgent/);
        assert.equal(manager.get("acct").locked, false);

        // warn: reports but never mutates.
        const warned = await manager.launch("acct", { onExitChange: "warn", exitIp: "198.51.100.9" });
        await warned.close();
        assert.equal(warned.clearanceCheck.matches, false);
        assert.deepEqual(seen.at(-1).opts, {});
        assert.deepEqual(readCookieNames(store), ["cf_clearance", "session"]);
        assert.notEqual(manager.getClearanceBinding("acct"), null);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(warnings.some(w => w.name === "ClearanceBindingWarning" && /exit IP changed/.test(w.message)), true);

        // warn with a matching exit: silent.
        const before = warnings.length;
        const matching = await manager.launch("acct", { onExitChange: "warn", exitIp: "203.0.113.7" });
        await matching.close();
        assert.equal(matching.clearanceCheck.matches, true);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(warnings.length, before);

        // purge: removes clearance cookies before the browser launches, drops the stale binding.
        const purged = await manager.launch("acct", { onExitChange: "purge", exitIp: "198.51.100.9" });
        await purged.close();
        assert.equal(purged.clearanceCheck.purge.purged, 1);
        assert.deepEqual(readCookieNames(store), ["session"]);
        assert.equal(manager.getClearanceBinding("acct"), null);
        assert.deepEqual(seen.at(-1).opts, {});
      } finally {
        process.off("warning", onWarning);
      }
    }));

  it("purges persisted cookies written by real Chromium and keeps unrelated ones", { skip: !sqlite || !hasChromium }, () =>
    withRoot(async root => {
      const manager = createProfileManager({ rootDir: root });
      const cookie = (name, value) => ({ name, value, domain: "example.com", path: "/", expires: Math.floor(Date.now() / 1000) + 86400 });
      const first = await manager.launch("real", { proxy: null, headless: true });
      await first.addCookies([cookie("cf_clearance", "c1"), cookie("__cf_bm", "b1"), cookie("session", "s1")]);
      await first.close();
      manager.recordClearanceBinding("real", { exitIp: "203.0.113.7", userAgent: UA });

      const result = manager.purgeClearance("real");
      assert.equal(result.purged, 2);
      assert.equal(result.stores.length, 1);
      assert.match(result.stores[0].path, /Default[\\/](Network[\\/])?Cookies$/);

      const second = await manager.launch("real", { proxy: null, headless: true });
      try {
        const names = (await second.cookies("https://example.com/")).map(item => item.name);
        assert.deepEqual(names, ["session"]);
      } finally {
        await second.close();
      }
    }));
});
