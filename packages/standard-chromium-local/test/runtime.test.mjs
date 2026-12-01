import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import {
  SUPPORTED_REGIONS,
  launch,
  launchContext,
  resolveRegionSettings,
} from "../index.js";
import { startXvfbSession, validateXvfbOption } from "../runtime.js";

afterEach(() => {
  mock.restoreAll();
});

describe("region presets, extraHTTPHeaders, and Xvfb headful support", () => {
  it("resolves standard region presets and allows explicit overrides", async () => {
    assert.ok(SUPPORTED_REGIONS.includes("MX"));
    assert.ok(SUPPORTED_REGIONS.includes("JP"));
    assert.deepEqual(resolveRegionSettings("mx"), {
      region: "MX",
      locale: "es-MX",
      timezoneId: "America/Mexico_City",
      extraHTTPHeaders: { "Accept-Language": "es-MX,es;q=0.9,en;q=0.8" },
    });
    assert.equal(resolveRegionSettings("uk").region, "GB");
    assert.throws(() => resolveRegionSettings("ZZ"), TypeError);

    let capturedContextOpts;
    mock.method(chromium, "launch", async () => ({
      newContext: async opts => {
        capturedContextOpts = opts;
        return { close: async () => {} };
      },
      close: async () => {},
    }));

    const ctx = await launchContext({
      region: "MX",
      timezone: "America/Monterrey",
      extraHTTPHeaders: { "X-Test": "1" },
      proxy: null,
    });
    assert.equal(capturedContextOpts.locale, "es-MX");
    assert.equal(capturedContextOpts.timezoneId, "America/Monterrey");
    assert.equal(capturedContextOpts.extraHTTPHeaders["Accept-Language"], "es-MX,es;q=0.9,en;q=0.8");
    assert.equal(capturedContextOpts.extraHTTPHeaders["X-Test"], "1");
    await ctx.close();
  });

  it("validates extraHTTPHeaders and xvfb options before launching Playwright", async () => {
    const launchSpy = mock.method(chromium, "launch", async () => ({ close: async () => {} }));
    await assert.rejects(() => launch({ extraHTTPHeaders: { "Bad\r\nKey": "1" } }), TypeError);
    await assert.rejects(() => launch({ extraHTTPHeaders: { "X-Bad": "a\r\nb" } }), TypeError);
    await assert.rejects(() => launch({ xvfb: { width: -10 } }), TypeError);
    await assert.rejects(() => launch({ xvfb: { depth: 12 } }), TypeError);
    await assert.rejects(() => launch({ xvfb: "invalid" }), TypeError);
    assert.equal(launchSpy.mock.callCount(), 0);

    assert.equal(validateXvfbOption("auto", { headless: true, platform: "linux", env: {} }), null);
    assert.equal(validateXvfbOption("auto", { headless: false, platform: "linux", env: { DISPLAY: ":0" } }), null);
    assert.deepEqual(validateXvfbOption("auto", { headless: false, platform: "linux", env: {} }), {
      width: 1280,
      height: 720,
      depth: 24,
    });
    assert.throws(() => validateXvfbOption(true, { headless: false, platform: "darwin", env: {} }), /only supported on Linux/);
  });

  it("starts and cleanly stops an isolated Xvfb display when available on Linux", async () => {
    if (process.platform !== "linux" || !existsSync("/usr/bin/Xvfb")) return;
    const session = await startXvfbSession({ width: 1024, height: 768, depth: 24 });
    const displayNum = session.display.slice(1);
    assert.ok(existsSync(`/tmp/.X11-unix/X${displayNum}`));
    await session.close();

    // launch({ xvfb: true }) sets headless: false and DISPLAY, then stops Xvfb on close
    let capturedLaunchOpts;
    mock.method(chromium, "launch", async opts => {
      capturedLaunchOpts = opts;
      return { close: async () => {} };
    });
    const browser = await launch({ xvfb: true, proxy: null });
    assert.equal(capturedLaunchOpts.headless, false);
    assert.match(capturedLaunchOpts.env.DISPLAY, /^:\d+$/);
    await browser.close();
  });
});
