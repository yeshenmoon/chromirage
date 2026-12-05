import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseArgs as parseBenchArgs } from "../benchmark-cli.mjs";
import { run } from "../cli/index.js";
import { resolveLaunchMode } from "../cli/launch.js";
import { baseDeps, fakeCore } from "./helpers/cli-fixtures.mjs";

// Every test injects fake deps: no browser process, no network, no window.

describe("lc launch is headless by default", () => {
  it("(a) resolves headless: true with no flags", async () => {
    const fake = fakeCore({ title: "Default" });
    const { deps, out } = baseDeps({ loadCore: async () => fake.core });

    const code = await run(["launch", "about:blank"], deps);

    assert.equal(code, 0);
    assert.equal(fake.calls.launch.headless, true);
    assert.equal(fake.calls.browserClosed, true);
    assert.match(out(), /opened about:blank/);
  });

  it("(b) refuses --headful without LC_ALLOW_HEADFUL=1 before any launch", async () => {
    const fake = fakeCore();
    let loadCoreCalls = 0;
    const { deps, err, out } = baseDeps({
      env: {},
      loadCore: async () => {
        loadCoreCalls += 1;
        return fake.core;
      },
    });

    const code = await run(["launch", "about:blank", "--headful"], deps);

    assert.equal(code, 1);
    assert.match(err(), /LC_ALLOW_HEADFUL/);
    assert.match(err(), /headful mode requires LC_ALLOW_HEADFUL=1/);
    assert.match(err(), /LC_ALLOW_HEADFUL=1 lc launch about:blank --headful/);
    assert.equal(loadCoreCalls, 0);
    assert.equal(fake.calls.launch, undefined);
    assert.equal(out(), "");
  });

  it("(c) permits --headful with LC_ALLOW_HEADFUL=1 and resolves headless: false", async () => {
    const fake = fakeCore();
    const { deps } = baseDeps({
      env: { LC_ALLOW_HEADFUL: "1" },
      loadCore: async () => fake.core,
    });

    const code = await run(["launch", "about:blank", "--headful", "--timeout", "0.01"], deps);

    assert.equal(code, 0);
    assert.equal(fake.calls.launch.headless, false);
    assert.equal(fake.calls.launch.xvfb, undefined);
  });

  it("(c2) a permitted headful run on Linux without DISPLAY uses Xvfb", () => {
    const mode = resolveLaunchMode(
      { headful: true },
      { LC_ALLOW_HEADFUL: "1" },
      "linux",
      "lc launch about:blank --headful"
    );
    assert.deepEqual(mode, { headless: false, headful: true, headfulAllowed: true, xvfb: "auto" });

    const withDisplay = resolveLaunchMode(
      { headful: true },
      { LC_ALLOW_HEADFUL: "1", DISPLAY: ":0" },
      "linux"
    );
    assert.equal(withDisplay.xvfb, undefined);
  });

  it("(d) --headless is still accepted and idempotent", async () => {
    for (const argv of [
      ["launch", "about:blank", "--headless"],
      ["launch", "about:blank", "--headless", "--timeout", "0"],
    ]) {
      const fake = fakeCore();
      const { deps } = baseDeps({ loadCore: async () => fake.core });
      assert.equal(await run(argv, deps), 0);
      assert.equal(fake.calls.launch.headless, true);
    }
  });

  it("(e) --json reports the effective mode in every case", async () => {
    const cases = [
      { argv: ["launch", "about:blank", "--json"], env: {}, expected: { headless: true, headful: false, headfulAllowed: false } },
      {
        argv: ["launch", "about:blank", "--headless", "--json"],
        env: {},
        expected: { headless: true, headful: false, headfulAllowed: false },
      },
      {
        argv: ["launch", "about:blank", "--headful", "--timeout", "0.01", "--json"],
        env: { LC_ALLOW_HEADFUL: "1" },
        expected: { headless: false, headful: true, headfulAllowed: true },
      },
    ];

    for (const { argv, env, expected } of cases) {
      const fake = fakeCore();
      const { deps, out } = baseDeps({ env, loadCore: async () => fake.core });
      assert.equal(await run(argv, deps), 0);
      const payload = JSON.parse(out());
      assert.equal(payload.headless, expected.headless);
      assert.equal(payload.headful, expected.headful);
      assert.equal(payload.headfulAllowed, expected.headfulAllowed);
    }
  });

  it("(e2) --json reports the refusal without launching", async () => {
    const fake = fakeCore();
    const { deps, out } = baseDeps({ env: {}, loadCore: async () => fake.core });
    const code = await run(["launch", "about:blank", "--headful", "--json"], deps);

    assert.equal(code, 1);
    assert.equal(fake.calls.launch, undefined);
    const payload = JSON.parse(out());
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "LC_HEADFUL_REFUSED");
    assert.match(payload.error.message, /LC_ALLOW_HEADFUL/);
    assert.match(payload.error.fix, /LC_ALLOW_HEADFUL=1 lc launch about:blank --headful/);
  });
});

describe("other CLI entry points stay headless", () => {
  it("(f) lc hello launches headless", async () => {
    const page = { goto: async () => {}, title: async () => "", url: () => "about:blank" };
    const browser = { newPage: async () => page, version: () => "Chromium 159.0.8154.6", close: async () => {} };
    let launchOptions = null;
    const { deps, out } = baseDeps({
      isSea: true,
      existsSync: () => false,
      loadCore: async () => ({
        launch: async options => {
          launchOptions = options;
          return browser;
        },
      }),
    });

    assert.equal(await run(["hello"], deps), 0);
    assert.equal(launchOptions.headless, true);
    assert.equal(JSON.parse(out()).headless, true);
  });

  it("(f2) lc bench defaults to headless and refuses an ungated --headful", async () => {
    assert.equal(parseBenchArgs([]).headless, true);

    let spawns = 0;
    const { deps, err } = baseDeps({
      isSea: false,
      env: {},
      existsSync: () => true,
      benchCliPath: () => "/repo/packages/standard-chromium-local/benchmark-cli.mjs",
      spawnInherit: async () => {
        spawns += 1;
        return { code: 0 };
      },
    });

    const code = await run(["bench", "--headful"], deps);
    assert.equal(code, 1);
    assert.equal(spawns, 0);
    assert.match(err(), /LC_ALLOW_HEADFUL/);
    assert.match(err(), /LC_ALLOW_HEADFUL=1 lc bench --headful/);
  });
});
