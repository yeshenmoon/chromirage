import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import { launch, launchContext, launchPersistentContext } from "../index.js";

afterEach(() => {
  mock.restoreAll();
});

describe("standard-chromium-local concurrency and lifecycle", () => {
  it("launches arbitrary concurrent browsers without artificial concurrency limits", async () => {
    const count = 64;
    let inFlight = 0;
    let peakInFlight = 0;
    let releaseBarrier;
    const barrier = new Promise(resolve => {
      releaseBarrier = resolve;
    });

    mock.method(chromium, "launch", async options => {
      assert.equal(options.channel, "chromium");
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (inFlight === count) releaseBarrier();
      await barrier;
      inFlight -= 1;
      return {
        newContext: mock.fn(async opts => ({ opts })),
        newPage: mock.fn(async opts => ({ opts })),
        close: mock.fn(async () => {}),
      };
    });

    const browsers = await Promise.all(
      Array.from({ length: count }, (_, i) => launch({ locale: `en-US`, headless: i % 2 === 0 }))
    );
    assert.equal(peakInFlight, count);
    assert.equal(browsers.length, count);
    await Promise.all(browsers.map(browser => browser.close()));
  });

  it("propagates launch defaults and handles overrides safely", async () => {
    const newContextSpy = mock.fn(async opts => opts);
    const newPageSpy = mock.fn(async opts => opts);
    mock.method(chromium, "launch", async () => ({
      newContext: newContextSpy,
      newPage: newPageSpy,
      close: async () => {},
    }));

    const browser = await launch({
      locale: "zh-TW",
      timezone: "Asia/Taipei",
      timezoneId: "UTC",
      viewport: { width: 1280, height: 720 },
    });

    // The mocked context is the options object itself, so the proxy adapter can attach helper
    // functions to it; only the data fields are the contract under test.
    const dataOnly = options => Object.fromEntries(Object.entries(options).filter(([, value]) => typeof value !== "function"));
    assert.deepEqual(dataOnly(await browser.newContext()), {
      locale: "zh-TW",
      timezoneId: "Asia/Taipei",
      viewport: { width: 1280, height: 720 },
    });
    assert.deepEqual(dataOnly(await browser.newPage({ viewport: null, timezoneId: "Europe/Paris" })), {
      locale: "zh-TW",
      timezoneId: "Europe/Paris",
      viewport: null,
    });
    assert.equal(await browser.newContext(null), null);
  });

  it("closes dedicated browser once on concurrent launchContext close", async () => {
    const contextClose = mock.fn(async () => {});
    const browserClose = mock.fn(async () => {});
    mock.method(chromium, "launch", async () => ({
      newContext: async () => ({ close: contextClose }),
      close: browserClose,
    }));

    const context = await launchContext({ locale: "fr-FR" });
    await Promise.all([context.close({ reason: "done" }), context.close({ reason: "ignored" })]);
    assert.equal(contextClose.mock.callCount(), 1);
    assert.equal(browserClose.mock.callCount(), 1);
  });

  it("still closes browser when context.close throws synchronously or rejects, and aggregates dual errors", async () => {
    const browserClose1 = mock.fn(async () => {});
    mock.method(chromium, "launch", async () => ({
      newContext: async () => ({
        close() {
          throw new Error("sync context failure");
        },
      }),
      close: browserClose1,
    }));

    const ctx1 = await launchContext();
    await assert.rejects(() => ctx1.close(), /sync context failure/);
    assert.equal(browserClose1.mock.callCount(), 1);

    mock.restoreAll();
    mock.method(chromium, "launch", async () => ({
      newContext: async () => ({
        close: async () => {
          throw new Error("context close failed");
        },
      }),
      close: async () => {
        throw new Error("browser close failed");
      },
    }));

    const ctx2 = await launchContext();
    await assert.rejects(
      () => ctx2.close(),
      error =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0].message === "context close failed" &&
        error.errors[1].message === "browser close failed"
    );
  });

  it("validates options before invoking Playwright", async () => {
    const launchSpy = mock.method(chromium, "launch", async () => ({}));
    const persistentSpy = mock.method(chromium, "launchPersistentContext", async () => ({}));

    await assert.rejects(() => launch({ args: [] }), TypeError);
    await assert.rejects(() => launch({ headless: "true" }), TypeError);
    await assert.rejects(() => launch({ timeout: -5 }), TypeError);
    await assert.rejects(() => launchContext({ viewport: { width: 0, height: 600 } }), TypeError);
    await assert.rejects(() => launchPersistentContext({ userDataDir: "   " }), TypeError);
    await assert.rejects(
      () => launchPersistentContext({ userDataDir: "./p", contextOptions: { storageState: "s.json" } }),
      TypeError
    );

    assert.equal(launchSpy.mock.callCount(), 0);
    assert.equal(persistentSpy.mock.callCount(), 0);
  });
});
