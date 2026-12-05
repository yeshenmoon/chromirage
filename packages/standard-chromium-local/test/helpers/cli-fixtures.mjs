// Shared fakes for CLI tests. Nothing here touches the network, the filesystem, or a browser.

import { TARGETS, tryResolveTarget } from "../../cli/paths.js";

export function capture() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: chunk => (stdout += String(chunk)) },
    stderr: { write: chunk => (stderr += String(chunk)) },
    out: () => stdout,
    err: () => stderr,
  };
}

export function browserStatus(overrides = {}) {
  const ready = overrides.ready ?? true;
  return {
    expectedRevision: "1255",
    expectedVersion: "159.0.8154.6",
    pinnedPlaywright: "1.65.1",
    cacheDir: "/Users/test/Library/Caches/ms-playwright",
    playwrightRevision: "1255",
    executablePath: ready
      ? "/Users/test/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
      : null,
    version: ready ? "Google Chrome for Testing 159.0.8154.6" : null,
    revision: ready ? "1255" : null,
    versionMatches: ready,
    revisionMatches: ready,
    present: ready,
    ready,
    reason: ready ? "ready" : "missing",
    error: null,
    fix: ready ? null : "lc install-browser",
    ...overrides,
  };
}

export function probeQueue(...statuses) {
  let index = 0;
  return async () => {
    const status = statuses[Math.min(index, statuses.length - 1)];
    index += 1;
    return status;
  };
}

export function fakeCore({ title = "Example Domain", finalUrl = null } = {}) {
  const calls = { contextClosed: false, browserClosed: false };
  const page = {
    goto: async (url, options) => {
      calls.goto = { url, options };
    },
    title: async () => title,
    url: () => finalUrl || calls.goto?.url || "about:blank",
  };
  const context = {
    pages: () => [],
    newPage: async () => page,
    close: async () => {
      calls.contextClosed = true;
    },
  };
  const browser = {
    newContext: async () => context,
    close: async () => {
      calls.browserClosed = true;
    },
  };
  return {
    calls,
    core: {
      launch: async options => {
        calls.launch = options;
        return browser;
      },
      launchPersistentContext: async options => {
        calls.persistent = options;
        return context;
      },
    },
  };
}

export function baseDeps(overrides = {}) {
  const streams = capture();
  const deps = {
    platform: "darwin",
    arch: "arm64",
    env: {},
    homedir: "/Users/test",
    execPath: "/opt/lc/bin/lc",
    argv: ["node", "/repo/packages/standard-chromium-local/cli.js"],
    isSea: true,
    libDir: "/opt/lc/lib/lc",
    target: tryResolveTarget("darwin", "arm64"),
    stdout: streams.stdout,
    stderr: streams.stderr,
    isTTY: false,
    existsSync: () => false,
    pathSize: () => 0,
    removePath: async () => {},
    ensureDir: () => {},
    browserCacheDir: () => "/Users/test/Library/Caches/ms-playwright",
    configDir: () => "/Users/test/Library/Application Support/local-chromium",
    profilesDir: () => "/Users/test/Library/Application Support/local-chromium/profiles",
    nodeVersion: "v22.14.0",
    playwrightVersion: () => "1.65.1",
    probeBrowser: async () => browserStatus(),
    checkDownloadHost: async () => ({ ok: true, status: 200 }),
    probeProxy: async () => ({ ok: true, latencyMs: 3 }),
    installChromiumImpl: async () => {},
    spawnInherit: async () => ({ code: 0 }),
    loadPlaywright: async () => {
      throw new Error("loadPlaywright should be stubbed in this test");
    },
    loadPlaywrightRegistry: () => null,
    loadCore: async () => fakeCore().core,
    loadBench: async () => ({ main: async () => 0 }),
    ...overrides,
  };
  return { deps, streams, out: streams.out, err: streams.err };
}

export function windowsDeps(overrides = {}) {
  return baseDeps({
    platform: "win32",
    arch: "x64",
    target: TARGETS["win32-x64"],
    execPath: "C:\\Program Files\\lc\\lc.exe",
    browserCacheDir: () => "C:\\Users\\test\\AppData\\Local\\ms-playwright",
    configDir: () => "C:\\Users\\test\\AppData\\Roaming\\local-chromium",
    profilesDir: () => "C:\\Users\\test\\AppData\\Roaming\\local-chromium\\profiles",
    probeBrowser: async () => browserStatus({ ready: false }),
    ...overrides,
  });
}
