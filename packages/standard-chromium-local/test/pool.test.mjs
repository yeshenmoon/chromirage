import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import {
  availableMemoryMB,
  createBrowserPool,
  getProcessTreeRssMB,
  recommendMaxConcurrent,
} from "../index.js";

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

describe("auto-sizing concurrency from available memory", () => {
  // Sizes are measured on Muse's configuration: Linux x86_64 / Node v24 / Debian 12 /
  // chromium-1255, where one page held ~1005 MiB and four concurrent browsers averaged
  // 1030 MiB each (total 4119 MiB). The 1100 MiB default budget sits above that mean.
  // (The same build measured ~642 MiB on macOS arm64 / Node v26 — the outlier, and the
  // reason these defaults must not be derived from a desktop measurement.)
  // These assert the arithmetic against injected memory readings so they run offline
  // and identically on every platform (repo rule: no network, no browser).
  const linux = (availKB) => ({
    platform: "linux",
    readLinuxMeminfo: () => `MemTotal:        4194304 kB\nMemAvailable:    ${availKB} kB\n`,
  });

  it("derives concurrency from MemAvailable with the measured per-browser cost", () => {
    // (2048 MiB - 512 reserve) / 1100 MiB per browser = 1
    assert.equal(recommendMaxConcurrent({ deps: linux(2097152) }), 1);
    // (8192 - 512) / 1100 = 6
    assert.equal(recommendMaxConcurrent({ deps: linux(8388608) }), 6);
    // (512 - 512) / 1100 = 0, clamped to floor
    assert.equal(recommendMaxConcurrent({ deps: linux(524288) }), 1);
  });

  it("keeps a small cloud box inside its real budget", () => {
    // The regression that motivated this: sizing a Linux box from the ~642 MiB macOS
    // figure asked for 5 browsers on a 4 GB machine (5 * 1030 MiB = 5150 MiB) and OOMed
    // it. With the Linux-measured budget a 4 GB box gets 3, which fits.
    assert.equal(recommendMaxConcurrent({ deps: linux(4194304) }), 3); // 4 GiB
    assert.equal(recommendMaxConcurrent({ deps: linux(2097152) }), 1); // 2 GiB
    // 3 browsers at the 1030 MiB mean leaves ~1 GB free on a 4 GiB box.
    assert.ok(3 * 1030 < 4096 - 512);
  });

  it("never sizes a cloud box past its real measured cost", () => {
    // REQUIREMENT, not an implementation detail. If this fails, the per-browser budget
    // no longer matches the Linux x86_64 measurement in
    // docs/verification/BROWSER-MEMORY.md. Do NOT "fix" this test to match a new
    // default: a smaller budget re-opens the OOM failure, because it inflates the
    // concurrency allowed on a small box past what the machine can actually hold.
    //
    // Measured (Linux x86_64 / Node v24 / Debian 12 / chromium-1255):
    //   one browser, one page = ~1005 MiB; four concurrent = mean 1030 MiB.
    // The macOS figure (~642 MiB) is the outlier and must not be used here.
    const MEASURED_MEAN_MB = 1030;
    for (const boxMB of [2048, 4096, 8192]) {
      const n = recommendMaxConcurrent({ deps: linux(boxMB * 1024) });
      const projected = n * MEASURED_MEAN_MB;
      assert.ok(
        projected <= boxMB - 512,
        `a ${boxMB} MiB box was allowed ${n} browsers = ${projected} MiB, ` +
          `which does not fit after the 512 MiB OS reserve`
      );
    }
    // And the specific case that blew up: a 4 GiB box must not get 5.
    assert.ok(recommendMaxConcurrent({ deps: linux(4194304) }) < 5);
  });

  it("honours a smaller per-browser cost and a raised reserve", () => {
    assert.equal(recommendMaxConcurrent({ memoryMBPerBrowser: 240, deps: linux(2097152) }), 6);
    assert.equal(recommendMaxConcurrent({ reserveMB: 1536, deps: linux(2097152) }), 1);
  });

  it("falls back to 2 when memory cannot be read", () => {
    const boom = {
      platform: "linux",
      readLinuxMeminfo: () => {
        throw new Error("no /proc");
      },
    };
    assert.equal(recommendMaxConcurrent({ deps: boom }), 2);
    assert.equal(recommendMaxConcurrent({ deps: { platform: "plan9", freememMB: () => { throw new Error("x"); } } }), 2);
  });

  it("sums free + inactive + speculative + purgeable on darwin, not os.freemem", () => {
    // os.freemem() reports ~1.1 GiB on a 24 GiB Mac because cache counts as used;
    // sizing on it would recommend 1 browser on a desktop. vm_stat sees the
    // reclaimable pages, so the same machine sizes to the cap.
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                              100000.",
      "Pages active:                            200000.",
      "Pages inactive:                          150000.",
      "Pages speculative:                        20000.",
      "Pages purgeable:                          10000.",
      "Pages wired down:                        100000.",
    ].join("\n");
    // (100000+150000+20000+10000) = 280000 pages * 16384 B = 4375 MiB -> (4375 - 512) / 1100 = 3
    const miB = availableMemoryMB({ platform: "darwin", readDarwinVmStat: () => vmStat });
    assert.ok(Math.abs(miB - 4375) < 2, `expected ~4375 MiB, got ${miB}`);
    assert.equal(recommendMaxConcurrent({ deps: { platform: "darwin", readDarwinVmStat: () => vmStat } }), 3);
  });

  it("reads MemAvailable ahead of MemFree on linux", () => {
    const info = "MemFree:          102400 kB\nMemAvailable:    2097152 kB\n";
    assert.equal(availableMemoryMB({ platform: "linux", readLinuxMeminfo: () => info }), 2048);
  });

  it("exposes the resolved concurrency and rejects a bad auto form", async () => {
    let captured;
    const pool = createBrowserPool({
      launcher: async () => {
        const b = makeFakeBrowser();
        captured = b;
        return b;
      },
      maxConcurrent: "auto",
      maxMemoryMB: null,
      measureRssMB: () => null,
      registerSignalCleanup: false,
    });
    assert.equal(Number.isInteger(pool.stats().maxConcurrent), true);
    assert.ok(pool.stats().maxConcurrent >= 1);
    assert.ok(captured === undefined); // nothing launched yet
    assert.throws(() => createBrowserPool({ launcher: async () => makeFakeBrowser(), maxConcurrent: 0 }), TypeError);
    assert.throws(() => createBrowserPool({ launcher: async () => makeFakeBrowser(), maxConcurrent: "many" }), TypeError);
    await pool.close();
  });
});
