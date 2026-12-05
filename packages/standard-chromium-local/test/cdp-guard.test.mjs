import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import { launch, launchContext } from "../index.js";
import {
  CDP_GUARD_ARG,
  buildCdpGuardScript,
  cdpGuardLaunchArgs,
  describeCdpGuard,
  resolveCdpGuardOption,
  withCdpGuardArgs,
} from "../cdp-guard.js";

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

afterEach(() => mock.restoreAll());

// The same probe on stock Playwright: Runtime.enable makes Chrome serialize the console argument.
// Chrome 137+ no longer invokes a `stack` getter, but it still calls Error.prepareStackTrace and reads
// `error.name`. Both counters are observable from page JavaScript, so they make the leak testable
// without shipping a copy of anybody else's detector.
function cdpProbe() {
  const detected = { prepareStackTrace: 0, nameReads: 0 };
  const originalPrepare = Error.prepareStackTrace;
  Error.prepareStackTrace = function (...args) {
    detected.prepareStackTrace++;
    return originalPrepare ? originalPrepare.apply(this, args) : undefined;
  };
  const error = new Error("probe");
  Object.defineProperty(error, "name", {
    get() {
      detected.nameReads++;
      return "Error";
    },
  });
  console.debug(error);
  Error.prepareStackTrace = originalPrepare;
  const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver");
  return {
    webdriver: navigator.webdriver,
    prepareStackTrace: detected.prepareStackTrace,
    nameReads: detected.nameReads,
    consoleDebug: String(console.debug),
    webdriverGetter: descriptor ? String(descriptor.get) : null,
    initScriptMarker: Object.prototype.hasOwnProperty.call(window, "__pwInitScripts"),
  };
}

describe("cdp guard option validation", () => {
  it("is off by default and understands true / per-layer objects", () => {
    assert.equal(resolveCdpGuardOption(undefined), null);
    assert.equal(resolveCdpGuardOption(false), null);
    assert.deepEqual(resolveCdpGuardOption(true), { enabled: true, console: true, binaryWebdriver: true });
    assert.deepEqual(resolveCdpGuardOption({ console: false }), {
      enabled: true,
      console: false,
      binaryWebdriver: true,
    });
    assert.deepEqual(resolveCdpGuardOption({ binaryWebdriver: false }), {
      enabled: true,
      console: true,
      binaryWebdriver: false,
    });
    assert.throws(() => resolveCdpGuardOption("yes"), /boolean or an object/);
    assert.throws(() => resolveCdpGuardOption({ argv: [] }), /unsupported option "argv"/);
    assert.throws(() => resolveCdpGuardOption({ console: 1 }), /cdpGuard\.console must be a boolean/);
  });

  it("builds exactly one launch switch and never duplicates it", () => {
    assert.deepEqual(cdpGuardLaunchArgs(), [CDP_GUARD_ARG]);
    assert.deepEqual(withCdpGuardArgs({}, resolveCdpGuardOption(true)).args, [CDP_GUARD_ARG]);
    assert.deepEqual(withCdpGuardArgs({ args: ["--no-first-run"] }, resolveCdpGuardOption(true)).args, [
      "--no-first-run",
      CDP_GUARD_ARG,
    ]);
    assert.deepEqual(
      withCdpGuardArgs({ args: [CDP_GUARD_ARG] }, resolveCdpGuardOption(true)).args,
      [CDP_GUARD_ARG]
    );
    assert.deepEqual(withCdpGuardArgs({}, resolveCdpGuardOption({ binaryWebdriver: false })), {});
  });

  it("compiles a self-contained page script that wraps console without touching toString", () => {
    const script = buildCdpGuardScript(resolveCdpGuardOption(true));
    assert.equal(typeof script, "string");
    assert.match(script, /new Proxy/);
    assert.match(script, /prepareStackTrace|Reflect\.apply/);
    assert.doesNotMatch(script, /Function\.prototype\.toString\s*=/);
    assert.equal(buildCdpGuardScript(resolveCdpGuardOption({ console: false })).includes('"console":false'), true);
    assert.equal(buildCdpGuardScript(null), null);
    assert.deepEqual(describeCdpGuard(resolveCdpGuardOption(true)), {
      enabled: true,
      consoleSanitizer: true,
      binaryWebdriver: true,
      launchArgs: [CDP_GUARD_ARG],
      runtimeEnableRemoved: false,
    });
  });

  it("passes the binary switch through launch() without changing the stealth defaults", async () => {
    const captured = [];
    mock.method(chromium, "launch", async options => {
      captured.push(JSON.parse(JSON.stringify(options)));
      return { on() {}, newContext: async opts => ({ opts, close: async () => {}, on() {} }), close: async () => {} };
    });
    await (await launch({ cdpGuard: true, headless: true })).close();
    await (await launch({ headless: true, stealth: true, cdpGuard: true })).close();
    await (await launch({ headless: true })).close();
    assert.equal(captured.length, 3);
    assert.ok(captured[0].args.includes(CDP_GUARD_ARG), JSON.stringify(captured[0].args));
    assert.ok(
      captured[0].args.some(arg => arg.startsWith("--user-agent=") === false),
      "guard alone does not invent a User-Agent"
    );
    assert.ok(captured[1].args.includes(CDP_GUARD_ARG));
    assert.ok(captured[1].args.some(arg => arg.startsWith("--user-agent=")), "stealth carries its UA to workers");
    assert.equal(captured[2].args, undefined, "feature off leaves launch arguments untouched");
  });
});

describe("cdp guard against real Chromium", { skip: !hasChromium }, () => {
  it("removes navigator.webdriver at the binary level and silences the console serialization signal", async () => {
    const context = await launchContext({ cdpGuard: true, headless: true });
    try {
      const page = await context.newPage();
      await page.setContent("<!doctype html><title>cdp-guard</title>");
      const observed = await page.evaluate(cdpProbe);
      assert.equal(observed.webdriver, false);
      assert.equal(observed.prepareStackTrace, 0, "CDP must not call Error.prepareStackTrace");
      assert.equal(observed.nameReads, 0, "CDP must not read error.name");
      assert.match(observed.consoleDebug, /\[native code\]/, "console method still looks native");
      assert.match(observed.webdriverGetter, /\[native code\]/);
      assert.equal(observed.initScriptMarker, false);
      assert.deepEqual(context.cdpGuardInfo(), {
        enabled: true,
        consoleSanitizer: true,
        binaryWebdriver: true,
        launchArgs: [CDP_GUARD_ARG],
        runtimeEnableRemoved: false,
      });
    } finally {
      await context.close();
    }
  });

  it("control: the same probe observes the leak with the guard off", async () => {
    const context = await launchContext({ headless: true });
    try {
      const page = await context.newPage();
      await page.setContent("<!doctype html><title>cdp-control</title>");
      const observed = await page.evaluate(cdpProbe);
      assert.equal(observed.webdriver, true);
      assert.ok(observed.prepareStackTrace >= 1, "Runtime.enable serialization is observable");
      assert.ok(observed.nameReads >= 1, "Runtime.enable reads error.name");
    } finally {
      await context.close();
    }
  });

  it("with stealth enabled, the guard drops the JS webdriver accessor and keeps webdriver false", async () => {
    const context = await launchContext({ stealth: true, cdpGuard: true, headless: true });
    try {
      const page = await context.newPage();
      await page.setContent("<!doctype html><title>cdp-stealth</title>");
      const observed = await page.evaluate(cdpProbe);
      assert.equal(observed.webdriver, false);
      assert.equal(observed.prepareStackTrace, 0);
      assert.equal(observed.nameReads, 0);
      assert.equal(context.stealthInfo().settings.webdriver, false, "binary switch replaces the JS lie");
    } finally {
      await context.close();
    }
  });
});
