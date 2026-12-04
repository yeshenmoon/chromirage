import { readdirSync, readFileSync } from "node:fs";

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
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new TypeError("maxConcurrent must be an integer >= 1");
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
    while (!closed && inFlight < maxConcurrent && waiters.length > 0) {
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
  const makeSignalHandler = signal => () => {
    cleanupSync();
    if (process.listenerCount(signal) === 0) {
      try { process.kill(process.pid, signal); } catch {}
    }
  };
  const onSigInt = makeSignalHandler("SIGINT");
  const onSigTerm = makeSignalHandler("SIGTERM");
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

    if (inFlight >= maxConcurrent) {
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

    // The pool may have been closed while the launch was in flight. Handing back a browser the
    // pool no longer tracks would leak it (close() already ran and will not run again), so close
    // it here, release the slot and surface the closed state to the caller.
    if (closed) {
      inFlight = Math.max(0, inFlight - 1);
      const pid = await extractBrowserPid(browser);
      try {
        await browser.close();
      } catch {
        if (pid) killProcessTree(pid, { force: true });
      }
      drainQueue();
      throw new Error("BrowserPool is closed");
    }

    const pid = await extractBrowserPid(browser);
    if (closed) {
      inFlight = Math.max(0, inFlight - 1);
      try {
        await browser.close();
      } catch {
        if (pid) killProcessTree(pid, { force: true });
      }
      drainQueue();
      throw new Error("BrowserPool is closed");
    }

    totalLaunched += 1;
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
      maxConcurrent,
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
