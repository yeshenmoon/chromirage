import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { createBrowserPool, getProcessTreeRssMB } from "../index.js";

function makeFakeBrowser(pid = 999999) {
  const emitter = new EventEmitter();
  let closed = false;
  emitter.process = () => ({ pid });
  emitter.close = async () => {
    closed = true;
  };
  emitter.isClosed = () => closed;
  return emitter;
}

describe("browser concurrency pool and memory watchdog", () => {
  it("closes a browser that finishes launching after pool.close()", async () => {
    let resolveLaunch;
    const gate = new Promise(resolve => { resolveLaunch = resolve; });
    const browser = makeFakeBrowser(0);
    const pool = createBrowserPool({
      maxConcurrent: 1,
      registerSignalCleanup: false,
      launcher: async () => { await gate; return browser; },
    });

    const acquiring = pool.acquire();
    await new Promise(resolve => setTimeout(resolve, 20)); // acquire is now inside the launcher
    await pool.close();
    resolveLaunch();

    await assert.rejects(() => acquiring, /closed/i);
    assert.ok(browser.isClosed(), "the late-launched browser must be closed, not leaked");
    assert.equal(pool.stats().active, 0);
    assert.equal(pool.stats().totalLaunched, 0);
  });

  it("measures current process tree RSS on Linux", () => {
    if (process.platform !== "linux") return;
    const rss = getProcessTreeRssMB(process.pid);
    assert.equal(typeof rss, "number");
    assert.ok(rss > 0);
  });

  it("enforces maxConcurrent with FIFO queue and maxQueueSize", async () => {
    let running = 0;
    let peak = 0;
    const pool = createBrowserPool({
      maxConcurrent: 2,
      maxQueueSize: 2,
      registerSignalCleanup: false,
      launcher: async () => makeFakeBrowser(0),
    });

    const tasks = [1, 2, 3, 4].map(id =>
      pool.withBrowser(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise(r => setTimeout(r, 40));
        running -= 1;
        return id;
      })
    );

    const results = await Promise.all(tasks);
    assert.deepEqual(results, [1, 2, 3, 4]);
    assert.equal(peak, 2);
    assert.equal(pool.stats().active, 0);
    assert.equal(pool.stats().totalLaunched, 4);

    // Queue overflow rejection
    const b1 = await pool.acquire();
    const b2 = await pool.acquire();
    const q1 = pool.acquire();
    const q2 = pool.acquire();
    await assert.rejects(() => pool.acquire(), /queue limit/i);

    await b1.close();
    await b2.close();
    const b3 = await q1;
    const b4 = await q2;
    await b3.close();
    await b4.close();
    await pool.close();
  });

  it("triggers memory watchdog and closes offending browser when RSS exceeds maxMemoryMB", async () => {
    const events = [];
    const fakeBrowser = makeFakeBrowser(123456);
    const pool = createBrowserPool({
      maxConcurrent: 2,
      maxMemoryMB: 512,
      checkIntervalMs: 60000,
      registerSignalCleanup: false,
      launcher: async () => fakeBrowser,
      measureRssMB: () => 768.5,
      onMemoryExceeded: ev => events.push(ev),
    });

    await pool.acquire();
    assert.equal(pool.stats().active, 1);

    await pool.runWatchdogTick();

    assert.equal(events.length, 1);
    assert.equal(events[0].rssMB, 768.5);
    assert.equal(events[0].maxMemoryMB, 512);
    assert.equal(fakeBrowser.isClosed(), true);
    assert.equal(pool.stats().active, 0);
    assert.equal(pool.stats().memoryKills, 1);
    await pool.close();
  });

  it("releases slot automatically if browser disconnects unexpectedly", async () => {
    const fakeBrowser = makeFakeBrowser(0);
    const pool = createBrowserPool({
      maxConcurrent: 1,
      registerSignalCleanup: false,
      launcher: async () => fakeBrowser,
    });

    await pool.acquire();
    assert.equal(pool.stats().active, 1);
    fakeBrowser.emit("disconnected");
    assert.equal(pool.stats().active, 0);
    await pool.close();
  });
});
