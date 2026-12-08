import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { freemem } from "node:os";

function readProcSnapshot() {
  if (process.platform !== "linux") return null;
  const children = new Map();
  const rssKb = new Map();
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let status;
    try {
      status = readFileSync(`/proc/${pid}/status`, "utf8");
    } catch {
      continue;
    }
    const ppidMatch = /^PPid:\s+(\d+)/m.exec(status);
    const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    const ppid = ppidMatch ? Number(ppidMatch[1]) : 0;
    const rss = rssMatch ? Number(rssMatch[1]) : 0;
    rssKb.set(pid, rss);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  return { children, rssKb };
}

function collectTreePids(rootPid, snapshot) {
  if (!snapshot || !snapshot.rssKb.has(rootPid)) return [];
  const ordered = [];
  const queue = [rootPid];
  const seen = new Set([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift();
    ordered.push(pid);
    for (const child of snapshot.children.get(pid) || []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return ordered;
}

/**
 * Sum the resident set size (VmRSS) in MiB for `rootPid` and all its Linux descendants.
 * Returns null on non-Linux platforms or when the PID no longer exists.
 */
export function getProcessTreeRssMB(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  const snap = readProcSnapshot();
  if (!snap || !snap.rssKb.has(rootPid)) return null;
  const pids = collectTreePids(rootPid, snap);
  let totalKb = 0;
  for (const pid of pids) {
    totalKb += snap.rssKb.get(pid) || 0;
  }
  return Math.round((totalKb / 1024) * 100) / 100;
}

function tryKill(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Terminate `rootPid` and all Linux descendants (children first), escalating to SIGKILL if needed.
 */
export function killProcessTree(rootPid, { force = false } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return 0;
  const snap = readProcSnapshot();
  const pids = snap && snap.rssKb.has(rootPid)
    ? collectTreePids(rootPid, snap).reverse()
    : [rootPid];
  let signaled = 0;
  for (const pid of pids) {
    if (tryKill(pid, force ? "SIGKILL" : "SIGTERM")) signaled += 1;
  }
  return signaled;
}

async function extractBrowserPid(browser) {
  try {
    const proc = typeof browser?.process === "function" ? browser.process() : null;
    if (Number.isInteger(proc?.pid) && proc.pid > 0) return proc.pid;
  } catch { /* fall through */ }
  if (typeof browser?.newBrowserCDPSession === "function") {
    let cdp = null;
    try {
      cdp = await browser.newBrowserCDPSession();
      const info = await cdp.send("SystemInfo.getProcessInfo");
      const entry = Array.isArray(info?.processInfo)
        ? info.processInfo.find(p => p?.type === "browser" && Number.isInteger(p.id) && p.id > 0)
        : null;
      if (entry) return entry.id;
    } catch {
      return null;
    } finally {
      if (cdp) await cdp.detach().catch(() => {});
    }
  }
  return null;
}

/**
 * How many browsers fit in RAM right now.
 *
 * Sizing is driven by the *target* machine. Two numbers are involved:
 *
 * - How much RAM is free: read live at call time (Linux `MemAvailable`, macOS
 *   `vm_stat`), so this always reflects whatever host Muse actually runs on.
 * - How much a browser costs: the `memoryMBPerBrowser` default of 1100 MiB.
 *
 * That cost is **measured on Muse's configuration**, which is what matters here:
 * Linux x86_64, Node v24, Debian 12, chromium-1255. One page held **~1005 MiB** of
 * process-tree RSS (1004.3 / 1008.8 across two runs), four concurrent browsers
 * averaged **1030 MiB** each (1026–1032, total 4119 MiB), and a second page in the
 * same browser added ~378 MiB (two pages: ~1383 MiB). Launch took 1.6–1.7s there.
 *
 * The same build measured much lower on macOS arm64 / Node v26.13.1 — ~642 MiB for
 * one page, 2541 MiB for four. Those numbers are the outlier and must not be used to
 * size a Linux cloud box: doing so would request 5 browsers on a 4 GB machine and
 * take it down with the OOM killer. 1100 leaves margin above the 1030 MiB measured.
 *
 * Caveat on provenance: the Linux figures come from x86_64 binaries running under
 * Rosetta 2 translation on an aarch64 VM, the closest available to Muse's native
 * x86_64 host. Native hardware may differ somewhat; re-measure on Muse if you need
 * an exact budget rather than a safe ceiling.
 *
 * @param {object} [options]
 * @param {number} [options.memoryMBPerBrowser=1100] per-browser budget; 1100 sits above the 1030 MiB mean measured on Linux x86_64
 * @param {number} [options.reserveMB=512] RAM held back for the OS and this Node process
 * @param {number} [options.cap=8] upper bound regardless of how much RAM is free
 * @param {number} [options.floor=1] lower bound; a browser may still be asked for
 * @param {object} [options.deps] injectable memory readers (see {@link availableMemoryMB})
 * @returns {number} integer concurrency recommendation, `floor`..`cap`
 */
export function recommendMaxConcurrent({
  memoryMBPerBrowser = 1100,
  reserveMB = 512,
  cap = 8,
  floor = 1,
  deps = undefined,
} = {}) {
  for (const [name, value] of Object.entries({ memoryMBPerBrowser, reserveMB, cap, floor })) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new TypeError(`recommendMaxConcurrent: ${name} must be a positive finite number`);
    }
  }
  if (floor > cap) throw new TypeError("recommendMaxConcurrent: floor must be <= cap");
  const availMB = availableMemoryMB(deps);
  const usable = availMB === null ? null : availMB - reserveMB;
  if (usable === null) return Math.min(cap, Math.max(floor, 2));
  const fit = Math.floor(usable / memoryMBPerBrowser);
  return Math.min(cap, Math.max(floor, fit));
}

/**
 * Memory available to new processes, in MiB.
 *
 * Linux reports `MemAvailable` (already accounts for reclaimable page cache), which
 * is what the OOM killer effectively has to work with — and Linux is where Muse runs.
 *
 * `os.freemem()` is *not* a substitute on macOS: it counts only untouched pages and
 * reports ~1.1 GiB free on a 24 GiB machine whose real headroom is far larger, so
 * sizing on it would recommend 1 browser on a desktop. macOS gets `vm_stat` instead,
 * summing free + inactive + speculative + purgeable.
 *
 * Returns null when it cannot be determined; callers then fall back to a fixed value.
 *
 * @param {{ readLinuxMeminfo?: () => string, readDarwinVmStat?: () => string, platform?: string, freememMB?: () => number }} [deps] injectable for tests
 */
export function availableMemoryMB({
  readLinuxMeminfo,
  readDarwinVmStat,
  platform = process.platform,
  freememMB,
} = {}) {
  const readVmStat = readDarwinVmStat ?? (() => execFileSync("vm_stat", { encoding: "utf8" }));
  const readMeminfo = readLinuxMeminfo ?? (() => readFileSync("/proc/meminfo", "utf8"));
  const readFree = freememMB ?? (() => freemem() / 1024 / 1024);

  if (platform === "linux") {
    try {
      const info = readMeminfo();
      const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(info);
      if (m) return Number(m[1]) / 1024;
      const f = /^MemFree:\s+(\d+)\s*kB/m.exec(info);
      if (f) return Number(f[1]) / 1024;
    } catch {
      return null;
    }
    return null;
  }

  if (platform === "darwin") {
    try {
      const vmStat = readVmStat();
      const pageSizeMatch = /page size of (\d+) bytes/.exec(vmStat);
      const pageBytes = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
      const wanted = /^(Pages free|Pages inactive|Pages speculative|Pages purgeable):/m;
      let pages = 0;
      for (const line of vmStat.split("\n")) {
        if (!wanted.test(line)) continue;
        const n = /(\d+)\s*\.$/.exec(line.trim());
        if (n) pages += Number(n[1]);
      }
      return pages ? (pages * pageBytes) / 1024 / 1024 : null;
    } catch {
      return null;
    }
  }

  try {
    return readFree();
  } catch {
    return null;
  }
}

/**
 * Create a bounded concurrency pool + optional RSS memory watchdog + orphan process reaper.
 */
export function createBrowserPool({
  maxConcurrent = 4,
  maxQueueSize = Infinity,
  maxMemoryMB = null,
  checkIntervalMs = 5000,
  closeOnMemoryExceeded = true,
  onMemoryExceeded = null,
  registerSignalCleanup = true,
  launchOptions = {},
  launcher,
  measureRssMB = getProcessTreeRssMB,
} = {}) {
  // `"auto"` sizes concurrency from free RAM. Cloud VMs are small: the fixed default
  // of 4 browsers measured 2541 MiB, which OOMs a 2 GB box.
  let resolvedMaxConcurrent = maxConcurrent;
  if (maxConcurrent === "auto") {
    resolvedMaxConcurrent = recommendMaxConcurrent();
  }
  if (!Number.isInteger(resolvedMaxConcurrent) || resolvedMaxConcurrent < 1) {
    throw new TypeError("maxConcurrent must be an integer >= 1, or \"auto\"");
  }
  if (maxQueueSize !== Infinity && (!Number.isInteger(maxQueueSize) || maxQueueSize < 0)) {
    throw new TypeError("maxQueueSize must be a non-negative integer or Infinity");
  }
  if (maxMemoryMB !== null && (typeof maxMemoryMB !== "number" || !Number.isFinite(maxMemoryMB) || maxMemoryMB <= 0)) {
    throw new TypeError("maxMemoryMB must be a positive finite number or null");
  }
  if (typeof checkIntervalMs !== "number" || !Number.isFinite(checkIntervalMs) || checkIntervalMs < 50) {
    throw new TypeError("checkIntervalMs must be a number >= 50");
  }
  if (onMemoryExceeded !== null && typeof onMemoryExceeded !== "function") {
    throw new TypeError("onMemoryExceeded must be a function");
  }
  if (typeof launcher !== "function") {
    throw new TypeError("createBrowserPool requires a launcher function");
  }

  let closed = false;
  let inFlight = 0;
  let totalLaunched = 0;
  let memoryKills = 0;
  let orphanReaps = 0;
  const active = new Map(); // browser -> { pid, launchedAt, closing, released }
  const waiters = [];
  let watchdogTimer = null;

  function drainQueue() {
    while (!closed && inFlight < resolvedMaxConcurrent && waiters.length > 0) {
      const next = waiters.shift();
      inFlight += 1;
      next.resolve();
    }
  }

  function releaseSlot(browser, { reapOrphans = false } = {}) {
    const entry = active.get(browser);
    if (!entry || entry.released) return;
    entry.released = true;
    active.delete(browser);
    if (reapOrphans && entry.pid) {
      const reaped = killProcessTree(entry.pid, { force: false });
      if (reaped > 0) {
        orphanReaps += reaped;
        setTimeout(() => killProcessTree(entry.pid, { force: true }), 500).unref();
      }
    }
    inFlight = Math.max(0, inFlight - 1);
    drainQueue();
  }

  async function runWatchdogTick() {
    if (closed || maxMemoryMB === null) return;
    for (const [browser, entry] of [...active.entries()]) {
      if (entry.closing || !entry.pid) continue;
      const rssMB = measureRssMB(entry.pid);
      if (typeof rssMB !== "number" || !Number.isFinite(rssMB)) continue;
      if (rssMB > maxMemoryMB) {
        entry.closing = true;
        memoryKills += 1;
        const event = { pid: entry.pid, rssMB, maxMemoryMB, browser };
        if (onMemoryExceeded) {
          try { onMemoryExceeded(event); } catch { /* ignore */ }
        } else {
          process.stderr.write(
            `[local-chromium watchdog] Browser PID ${entry.pid} RSS ${rssMB} MiB exceeded limit ${maxMemoryMB} MiB${closeOnMemoryExceeded ? "; closing" : ""}\n`
          );
        }
        if (closeOnMemoryExceeded) {
          try {
            await browser.close();
          } catch {
            // Fall through to orphan reaping.
          } finally {
            releaseSlot(browser, { reapOrphans: true });
          }
        }
      }
    }
  }

  if (maxMemoryMB !== null) {
    watchdogTimer = setInterval(() => {
      runWatchdogTick().catch(() => {});
    }, checkIntervalMs);
    watchdogTimer.unref();
  }

  const cleanupSync = () => {
    for (const entry of active.values()) {
      if (entry.pid) killProcessTree(entry.pid, { force: true });
    }
  };
  const onSigInt = () => { cleanupSync(); };
  const onSigTerm = () => { cleanupSync(); };
  if (registerSignalCleanup) {
    process.once("exit", cleanupSync);
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);
  }

  function removeCleanupListeners() {
    if (!registerSignalCleanup) return;
    process.off("exit", cleanupSync);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  }

  async function acquire(overrides = {}) {
    if (closed) throw new Error("BrowserPool is closed");

    if (inFlight >= resolvedMaxConcurrent) {
      if (waiters.length >= maxQueueSize) {
        throw new Error(`BrowserPool queue limit (${maxQueueSize}) exceeded`);
      }
      await new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
      if (closed) {
        inFlight = Math.max(0, inFlight - 1);
        throw new Error("BrowserPool is closed");
      }
    } else {
      inFlight += 1;
    }

    let browser;
    try {
      browser = await launcher({ ...launchOptions, ...overrides });
    } catch (err) {
      inFlight = Math.max(0, inFlight - 1);
      drainQueue();
      throw err;
    }

    totalLaunched += 1;
    const pid = await extractBrowserPid(browser);
    const entry = { pid, launchedAt: Date.now(), closing: false, released: false };
    active.set(browser, entry);
    if (pid && !("browserPid" in browser)) {
      Object.defineProperty(browser, "browserPid", { value: pid, enumerable: false, configurable: true });
    }

    const origClose = browser.close.bind(browser);
    browser.close = async (...args) => {
      entry.closing = true;
      try {
        return await origClose(...args);
      } finally {
        releaseSlot(browser, { reapOrphans: true });
      }
    };

    if (typeof browser.on === "function") {
      browser.on("disconnected", () => {
        // Unexpected crash/disconnect: ensure slot is released and stray children are reaped.
        releaseSlot(browser, { reapOrphans: true });
      });
    }

    return browser;
  }

  async function withBrowser(fn, overrides = {}) {
    if (typeof fn !== "function") throw new TypeError("withBrowser requires a callback function");
    const browser = await acquire(overrides);
    try {
      return await fn(browser);
    } finally {
      await browser.close().catch(() => {});
    }
  }

  function stats() {
    return {
      maxConcurrent: resolvedMaxConcurrent,
      maxMemoryMB,
      active: active.size,
      inFlight,
      queued: waiters.length,
      totalLaunched,
      memoryKills,
      orphanReaps,
      closed,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    removeCleanupListeners();
    while (waiters.length > 0) {
      waiters.shift().reject(new Error("BrowserPool closed while waiting for a slot"));
    }
    const browsers = [...active.keys()];
    await Promise.allSettled(browsers.map(b => b.close()));
    for (const entry of active.values()) {
      if (entry.pid) killProcessTree(entry.pid, { force: true });
    }
    active.clear();
    inFlight = 0;
  }

  return {
    acquire,
    withBrowser,
    stats,
    close,
    runWatchdogTick,
  };
}
