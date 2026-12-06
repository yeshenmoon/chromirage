// Attach to a browser you did not launch: a local desktop Chrome, the Chrome the user already has
// open, or Chromium running inside a virtual machine reached through an SSH local port-forward.
//
// The core primitive is `connectContext()` / `connect()`: it accepts a full
// `ws://host:port/devtools/browser/<id>` endpoint or a bare `http://host:port` (resolved through
// `/json/version`), attaches with `chromium.connectOverCDP`, and returns a BrowserContext-like object
// with `newPage()` / `close()` — the same shape `launchContext()` returns.
//
// Attach mode cannot pass launch arguments, so `stealth` and `fingerprint` are applied with
// `context.addInitScript(...)`. That hides what a page init script can hide (navigator.webdriver set by
// JavaScript-visible flags, window.chrome, plugins, WebRTC candidates, Canvas/WebGL noise, ...). It
// cannot change anything decided before the first init script runs: the real `navigator.webdriver`
// value produced by the browser's own `--enable-automation` / `--headless` flags, binary-level patches,
// the process command line, TLS/JA3, or the browser's real GPU/driver. See README "Attaching".

import { spawn } from "node:child_process";
import net from "node:net";

import { chromium } from "playwright";

import { lookupExitGeo, validateGeoipOption } from "./geoip.js";
import {
  applyGeoipDefaults,
  attachPageIdentity,
  installInitScripts,
  preparePageIdentity,
} from "./identity.js";
import { killProcessTree } from "./pool.js";
import { mergeHeaders, resolveRegionSettings } from "./runtime.js";
import { resolveFingerprintOption } from "./fingerprint.js";
import { resolveStealthOption } from "./stealth.js";
import { resolveCdpGuardOption } from "./cdp-guard.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_TUNNEL_TIMEOUT_MS = 20_000;

const CONNECT_KEYS = [
  "cdpEndpoint",
  "stealth",
  "fingerprint",
  "cdpGuard",
  "profile",
  "region",
  "geoip",
  "timeout",
  "headless",
];
const DEBUG_BROWSER_KEYS = [
  "userDataDir",
  "port",
  "headless",
  "args",
  "executablePath",
  "timeout",
  "startupTimeout",
];
const SSH_KEYS = [
  "host",
  "user",
  "port",
  "remotePort",
  "localPort",
  "identityFile",
  "cdpPath",
  "sshBinary",
  "timeout",
  "stealth",
  "fingerprint",
  "cdpGuard",
  "profile",
  "region",
  "geoip",
];

function checkKeys(options, keys, label) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label} expects an options object`);
  }
  for (const key of Object.keys(options)) {
    if (!keys.includes(key)) {
      throw new TypeError(`${label}: unsupported option "${key}". Supported: ${keys.join(", ")}.`);
    }
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}

function assertPort(value, label, { allowUndefined = false } = {}) {
  if (value === undefined && allowUndefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new TypeError(`${label} must be an integer between 1 and 65535`);
  }
  return value;
}

function assertTimeout(value, label, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a finite, nonnegative number in milliseconds`);
  }
  return value;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isHttpUrl(url) {
  return url.protocol === "http:" || url.protocol === "https:";
}

function isWsUrl(url) {
  return url.protocol === "ws:" || url.protocol === "wss:";
}

function isBrowserWebSocketUrl(url) {
  return /\/devtools\/browser\/[^/]+/.test(url.pathname);
}

function httpOriginOf(url) {
  const protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
  return `${protocol}//${url.host}`;
}

function wsOriginOf(url) {
  const protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  return `${protocol}//${url.host}`;
}

function parseEndpoint(value) {
  const raw = assertNonEmptyString(value, "cdpEndpoint");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new TypeError(`cdpEndpoint is not a valid URL: ${raw}`);
  }
  if (!isHttpUrl(url) && !isWsUrl(url)) {
    throw new TypeError(`cdpEndpoint must be an http(s):// or ws(s):// URL, got ${url.protocol}`);
  }
  return url;
}

/** Default HTTP probe: GET a DevTools JSON endpoint and parse it. Returns null for non-2xx. */
export async function defaultProbe(url, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turn whatever the caller knows about a browser into a full CDP WebSocket endpoint.
 *
 * Accepts `ws(s)://host:port/devtools/browser/<id>` unchanged; for a bare `http(s)://host:port` or
 * `ws(s)://host:port` it reads `/json/version` and returns its `webSocketDebuggerUrl`.
 */
export async function resolveCdpEndpoint(cdpEndpoint, { probe = defaultProbe, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
  const url = parseEndpoint(cdpEndpoint);
  if (isWsUrl(url) && isBrowserWebSocketUrl(url)) return url.toString();

  const versionUrl = `${httpOriginOf(url)}/json/version`;
  let version;
  try {
    version = await probe(versionUrl, timeoutMs);
  } catch (error) {
    throw new Error(`cdpEndpoint ${url.host} did not answer ${versionUrl}: ${error?.message || error}`);
  }
  if (!version || typeof version !== "object") {
    throw new Error(`cdpEndpoint ${url.host} returned no JSON from ${versionUrl}`);
  }
  const candidate = version.webSocketDebuggerUrl || version.webSocketDebuggerURL;
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new Error(`cdpEndpoint ${url.host} did not expose webSocketDebuggerUrl at ${versionUrl}`);
  }
  let resolved;
  try {
    resolved = new URL(candidate, wsOriginOf(url) + "/");
  } catch {
    throw new Error(`cdpEndpoint ${url.host} exposed an invalid webSocketDebuggerUrl: ${candidate}`);
  }
  if (!isWsUrl(resolved)) {
    throw new Error(`cdpEndpoint ${url.host} exposed a non-WebSocket webSocketDebuggerUrl: ${candidate}`);
  }
  return resolved.toString();
}

function stderrSuffix(stderrOf) {
  const text = typeof stderrOf === "function" ? stderrOf() : "";
  if (!text) return "";
  // ssh repeats per-channel errors once per probe attempt; collapse consecutive duplicates so a
  // readiness timeout talks about the host and ports instead of 20 copies of "Connection refused".
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (lines[lines.length - 1] !== trimmed) lines.push(trimmed);
  }
  return lines.length > 0 ? ` — ${lines.join("; ")}` : "";
}

async function waitForVersion(baseUrl, { probe, timeoutMs, intervalMs = 100, child = null, stderrOf = null, isCancelled = null, what = "browser", path = "/json/version" }) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}${String(path).startsWith("/") ? "" : "/"}${path}`;
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (isCancelled?.()) return null;
    if (child && child.exitCode !== null && child.exitCode !== undefined) {
      throw new Error(`${what} exited before it became ready (code ${child.exitCode})${stderrSuffix(stderrOf)}`);
    }
    try {
      const version = await probe(endpoint, Math.max(1, Math.min(DEFAULT_PROBE_TIMEOUT_MS, deadline - Date.now())));
      if (version && typeof version === "object") return version;
    } catch (error) {
      lastError = error;
    }
    if (isCancelled?.() || Date.now() >= deadline) break;
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
  if (isCancelled?.()) return null;
  throw new Error(
    `${what} did not answer ${endpoint} within ${timeoutMs}ms` +
      (lastError ? `: ${lastError?.message || lastError}` : "") +
      stderrSuffix(stderrOf)
  );
}

function collectStderr(child) {
  let text = "";
  const stream = child && child.stderr;
  if (stream && typeof stream.on === "function") {
    stream.setEncoding?.("utf8");
    stream.on("data", chunk => {
      if (text.length < 8_000) text += String(chunk);
    });
  }
  return () => text.trim().slice(0, 2_000);
}

function waitForExit(child, ms) {
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    if (typeof child?.once === "function") child.once("exit", finish);
    setTimeout(finish, ms).unref?.();
  });
}

/** Stop a child process without ever leaving it running. Best-effort and idempotent. */
export async function terminateChild(child) {
  if (!child) return;
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  const pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
  try {
    if (pid) killProcessTree(pid, { force: false });
    else child.kill?.("SIGTERM");
  } catch {
    /* already gone */
  }
  if (!pid) return;
  await waitForExit(child, 500);
  if (child.exitCode === null || child.exitCode === undefined) {
    try {
      killProcessTree(pid, { force: true });
    } catch {
      /* already gone */
    }
  }
}

/** Pick a free TCP port on 127.0.0.1 (never the hardcoded 9222). */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      server.close(error => {
        if (error) reject(error);
        else if (!port) reject(new Error("could not allocate a free local port"));
        else resolve(port);
      });
    });
  });
}

function settingsForAttach(options) {
  const settings = {};
  const regionDefaults = resolveRegionSettings(options.region);
  if (regionDefaults) {
    settings.locale = regionDefaults.locale;
    settings.timezoneId = regionDefaults.timezoneId;
    settings.extraHTTPHeaders = mergeHeaders(regionDefaults.extraHTTPHeaders, undefined);
  }
  return settings;
}

function attachExitGeo(target, geo) {
  if (!target || typeof target !== "object") return;
  target.exitGeo = () => (geo ? { ...geo, extraHTTPHeaders: { ...(geo.extraHTTPHeaders || {}) } } : null);
}

function attachNullProxySurface(target) {
  if (!target || typeof target !== "object") return;
  if (!target.proxyDiagnostics) target.proxyDiagnostics = () => null;
  if (!target.proxyProbe) target.proxyProbe = () => Promise.resolve(null);
  if (!target.caTrust) target.caTrust = () => null;
}

function installOnNewContexts(browser, prepared) {
  const rawNewContext = typeof browser.newContext === "function" ? browser.newContext.bind(browser) : null;
  if (rawNewContext) {
    browser.newContext = async (...args) => {
      const created = await rawNewContext(...args);
      await installInitScripts(created, prepared);
      return created;
    };
  }
  const rawNewPage = typeof browser.newPage === "function" ? browser.newPage.bind(browser) : null;
  if (rawNewPage) {
    browser.newPage = async (...args) => {
      const page = await rawNewPage(...args);
      try {
        await installInitScripts(typeof page?.context === "function" ? page.context() : null, prepared);
      } catch {
        /* page/context already gone */
      }
      return page;
    };
  }
}

/**
 * Attach to an already-running browser and return a BrowserContext-like object.
 *
 * The existing context is reused when the remote browser has one, so its cookies and logged-in
 * session survive. `close()` disconnects only; it never closes the user's browser or its context.
 */
export async function connectContext(options = {}, deps = {}) {
  checkKeys(options, CONNECT_KEYS, "connectContext");
  const timeout = assertTimeout(options.timeout, "timeout", DEFAULT_CONNECT_TIMEOUT_MS);
  if (options.profile !== undefined && options.profile !== null) {
    assertNonEmptyString(options.profile, "profile");
  }
  if (options.headless !== undefined && typeof options.headless !== "boolean") {
    throw new TypeError("headless must be a boolean");
  }

  const probe = deps.probe || defaultProbe;
  const connectOverCDP = deps.connectOverCDP || chromium.connectOverCDP.bind(chromium);
  const wsEndpoint = await resolveCdpEndpoint(options.cdpEndpoint, {
    probe,
    timeoutMs: Math.max(1, Math.min(timeout || DEFAULT_PROBE_TIMEOUT_MS, 10_000)),
  });

  let browser;
  try {
    browser = await connectOverCDP(wsEndpoint, timeout ? { timeout } : undefined);
  } catch (error) {
    throw new Error(`connect: failed to attach to ${options.cdpEndpoint}: ${error?.message || error}`);
  }
  if (!browser || typeof browser.contexts !== "function") {
    throw new Error(`connect: ${options.cdpEndpoint} did not return a usable Playwright Browser`);
  }

  let context = null;
  let ownsContext = false;
  try {
    const existing = browser.contexts();
    context = Array.isArray(existing) && existing.length > 0 ? existing[0] : null;
    if (!context) {
      context = await browser.newContext();
      ownsContext = true;
    }

    const settings = settingsForAttach(options);
    const geoipConfig = validateGeoipOption(options.geoip);
    let exitGeo = null;
    if (geoipConfig) {
      exitGeo = await lookupExitGeo(geoipConfig);
      applyGeoipDefaults(settings, exitGeo, geoipConfig);
    }
    const prepared = preparePageIdentity({
      settings,
      stealthOption: resolveStealthOption(options.stealth),
      fingerprintOption: resolveFingerprintOption(options.fingerprint),
      userDataDir: options.profile || null,
      // An attached browser is usually a real desktop session; do not pretend it has a headless shell's gaps.
      headless: options.headless === true,
      // Attach cannot pass launch switches, so only the page-side cdpGuard layer applies. The binary
      // `--disable-blink-features=AutomationControlled` half would have to be on the browser's command
      // line already; `prepared.launchArgs` is intentionally ignored here.
      cdpGuardOption: resolveCdpGuardOption(options.cdpGuard),
    });

    await installInitScripts(context, prepared);
    installOnNewContexts(browser, prepared);
    attachNullProxySurface(context);
    attachExitGeo(context, exitGeo);
    attachPageIdentity(context, prepared);
    context.transport = "cdp";
    context.cdpEndpoint = wsEndpoint;

    const rawBrowserClose = browser.close.bind(browser);
    const rawContextClose = ownsContext ? context.close.bind(context) : null;
    let closing;
    context.close = (...args) => {
      closing ??= (async () => {
        let firstError = null;
        if (rawContextClose) {
          try {
            await rawContextClose(...args);
          } catch (error) {
            firstError = error;
          }
        }
        try {
          // For a browser obtained with connectOverCDP this disconnects; it does not kill the browser.
          await rawBrowserClose();
        } catch (error) {
          firstError ??= error;
        }
        if (firstError) throw firstError;
      })();
      return closing;
    };

    return context;
  } catch (error) {
    try {
      await (ownsContext && context ? context.close() : browser.close());
    } catch {
      /* best effort */
    }
    throw error;
  }
}

/** Alias: attaching is the same operation whether you call it `connect` or `connectContext`. */
export const connect = connectContext;

/**
 * Start a local Chromium with `--remote-debugging-port` on a free port, using `userDataDir` so a real,
 * persistent, already-warmed profile can be driven. Returns `{ browser, cdpEndpoint, close() }`.
 *
 * The child is killed on every failure path and on `close()`, so no zombie Chromium is left behind.
 */
export async function launchDebugBrowser(options = {}, deps = {}) {
  checkKeys(options, DEBUG_BROWSER_KEYS, "launchDebugBrowser");
  const userDataDir = assertNonEmptyString(options.userDataDir, "userDataDir");
  if (options.args !== undefined && (!Array.isArray(options.args) || !options.args.every(item => typeof item === "string"))) {
    throw new TypeError("args must be an array of strings");
  }
  if (options.headless !== undefined && typeof options.headless !== "boolean") {
    throw new TypeError("headless must be a boolean");
  }
  const startupTimeout = assertTimeout(options.startupTimeout, "startupTimeout", DEFAULT_STARTUP_TIMEOUT_MS);
  const connectTimeout = assertTimeout(options.timeout, "timeout", DEFAULT_CONNECT_TIMEOUT_MS);

  const portPicker = deps.portPicker || getFreePort;
  const port = options.port === undefined ? await portPicker() : assertPort(options.port, "port");
  const spawner = deps.spawn || spawn;
  const probe = deps.probe || defaultProbe;
  const connectOverCDP = deps.connectOverCDP || chromium.connectOverCDP.bind(chromium);

  let executable = options.executablePath;
  if (!executable) {
    try {
      executable = (deps.chromium || chromium).executablePath();
    } catch (error) {
      throw new Error(`launchDebugBrowser: could not locate the Playwright Chromium binary: ${error?.message || error}`);
    }
  }
  if (typeof executable !== "string" || !executable.trim()) {
    throw new Error("launchDebugBrowser: Chromium executable path is empty");
  }

  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(options.headless === true ? ["--headless=new"] : []),
    ...(options.args || []),
  ];

  let child;
  try {
    child = spawner(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`launchDebugBrowser: could not start Chromium at ${executable}: ${error?.message || error}`);
  }
  const stderrOf = collectStderr(child);
  const cdpEndpoint = `http://127.0.0.1:${port}`;

  try {
    await waitForVersion(cdpEndpoint, {
      probe,
      timeoutMs: startupTimeout,
      child,
      stderrOf,
      what: "Chromium debug browser",
    });
    const browser = await connectOverCDP(cdpEndpoint, connectTimeout ? { timeout: connectTimeout } : undefined);
    let closing;
    const close = () => {
      closing ??= (async () => {
        try {
          await browser.close();
        } catch {
          /* already disconnected */
        } finally {
          await terminateChild(child);
        }
      })();
      return closing;
    };
    const existing = typeof browser.contexts === "function" ? browser.contexts() : [];
    return {
      browser,
      cdpEndpoint,
      port,
      context: Array.isArray(existing) ? existing[0] || null : null,
      close,
    };
  } catch (error) {
    await terminateChild(child);
    throw error;
  }
}

function sshSpawnError(error, sshBinary) {
  const message = String(error?.message || error);
  if (error?.code === "ENOENT" || /ENOENT/.test(message)) {
    return new Error(`ssh binary not found (${sshBinary}); install OpenSSH or pass sshBinary`);
  }
  return new Error(`could not start ssh (${sshBinary}): ${message}`);
}

function sshExitError({ code, signal, stderr, user, host, port, localPort }) {
  const detail = stderr || "no stderr output";
  const target = `${user}@${host} (port ${port})`;
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no .* host key is known|failed to add the host/i.test(detail)) {
    return new Error(
      `ssh host key verification failed for ${target}: ${detail}. ` +
        "A changed key in known_hosts is refused on purpose; verify the fingerprint and remove the stale " +
        `entry with \`ssh-keygen -R [${host}]:${port}\`.`
    );
  }
  if (/permission denied|publickey|authentication failed|no supported authentication/i.test(detail)) {
    return new Error(`ssh authentication failed for ${target}: ${detail}`);
  }
  if (/address already in use|cannot listen|bind.*(?:in use|failed)|forwarding failed/i.test(detail)) {
    return new Error(`ssh could not forward local port ${localPort} (already in use?): ${detail}`);
  }
  const status = code === null || code === undefined ? signal || "unknown" : code;
  return new Error(
    `ssh exited (${status}) before the tunnel to ${target} was ready (local port ${localPort}): ${detail}`
  );
}

function normalizeCdpPath(cdpPath) {
  if (cdpPath === undefined || cdpPath === null) return "/json/version";
  const value = assertNonEmptyString(cdpPath, "cdpPath");
  return value.startsWith("/") ? value : `/${value}`;
}

function sshArgsFor({ user, host, port, localPort, remotePort, identityFile, timeout }) {
  const args = [
    "-N",
    "-L",
    `${localPort}:127.0.0.1:${remotePort}`,
    "-p",
    String(port),
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "BatchMode=yes",
    // BatchMode disables prompts, so an unknown host key would otherwise abort a first connection with
    // "Host key verification failed". accept-new trusts the key on first contact and still refuses a
    // changed key, which is the only behaviour that makes `lc connect --vm` usable against a fresh VM.
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `ConnectTimeout=${Math.max(1, Math.ceil(timeout / 1000))}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];
  if (identityFile) args.push("-i", identityFile, "-o", "IdentitiesOnly=yes");
  args.push(`${user}@${host}`);
  return args;
}

/** Parse `--vm user@host[:port]` into `connectViaSsh` options. Shared by the CLI and the benchmark. */
export function parseVmTarget(spec) {
  if (typeof spec !== "string" || !spec.trim()) throw new Error("--vm needs user@host[:port]");
  const value = spec.trim();
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) throw new Error(`--vm must look like user@host[:port], got ${value}`);
  const user = value.slice(0, at);
  let host = value.slice(at + 1);
  let port = 22;
  // A trailing :port (IPv6 hosts are not supported here; use the JS API with explicit port instead).
  const match = /^(.*):(\d+)$/.exec(host);
  if (match && !match[1].includes(":")) {
    host = match[1];
    port = Number(match[2]);
  }
  if (!host) throw new Error(`--vm has no host in ${value}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--vm has an invalid port in ${value}`);
  return { user, host, port };
}

/**
 * Drive a browser inside a VM: open `ssh -N -L localPort:127.0.0.1:remotePort user@host`, wait for the
 * forwarded port to answer the DevTools endpoint, then `connect()` through the tunnel.
 *
 * `close()` disconnects the CDP session and tears the SSH tunnel down. Every failure path kills the
 * tunnel: missing ssh binary, auth failure, a taken local port, and a remote browser that never listens.
 */
export async function connectViaSsh(options = {}, deps = {}) {
  checkKeys(options, SSH_KEYS, "connectViaSsh");
  const host = assertNonEmptyString(options.host, "host");
  const user = assertNonEmptyString(options.user, "user");
  const port = assertPort(options.port, "port", { allowUndefined: true }) ?? 22;
  const remotePort = assertPort(options.remotePort, "remotePort", { allowUndefined: true }) ?? 9222;
  const timeout = assertTimeout(options.timeout, "timeout", DEFAULT_TUNNEL_TIMEOUT_MS);
  const identityFile = options.identityFile === undefined ? null : assertNonEmptyString(options.identityFile, "identityFile");
  const sshBinary = options.sshBinary === undefined ? "ssh" : assertNonEmptyString(options.sshBinary, "sshBinary");
  const cdpPath = normalizeCdpPath(options.cdpPath);

  const portPicker = deps.portPicker || getFreePort;
  const localPort = options.localPort === undefined ? await portPicker() : assertPort(options.localPort, "localPort");
  const spawner = deps.spawn || spawn;
  const probe = deps.probe || defaultProbe;
  const connectFn = deps.connectContext || connectContext;
  const connectOverCDP = deps.connectOverCDP || chromium.connectOverCDP.bind(chromium);

  const args = sshArgsFor({ user, host, port, localPort, remotePort, identityFile, timeout });
  let child;
  try {
    child = spawner(sshBinary, args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw sshSpawnError(error, sshBinary);
  }
  const stderrOf = collectStderr(child);
  let ready = false;

  let rejectFailure;
  const failure = new Promise((_, reject) => {
    rejectFailure = reject;
  });
  failure.catch(() => {});
  if (typeof child.once === "function") {
    child.once("error", error => rejectFailure(sshSpawnError(error, sshBinary)));
    child.once("exit", (code, signal) => {
      if (!ready) {
        rejectFailure(sshExitError({ code, signal, stderr: stderrOf(), user, host, port, localPort }));
      }
    });
  }

  const endpoint = `http://127.0.0.1:${localPort}`;
  let cancelled = false;
  try {
    try {
      await Promise.race([
        waitForVersion(endpoint, {
          probe,
          timeoutMs: timeout,
          child,
          stderrOf,
          isCancelled: () => cancelled,
          path: cdpPath,
          what: `remote browser at ${host}:${remotePort} through the SSH tunnel on 127.0.0.1:${localPort} (readiness path ${cdpPath})`,
        }),
        failure,
      ]);
    } finally {
      cancelled = true;
    }
    ready = true;
    const context = await connectFn(
      {
        cdpEndpoint: endpoint,
        ...(options.stealth === undefined ? {} : { stealth: options.stealth }),
        ...(options.fingerprint === undefined ? {} : { fingerprint: options.fingerprint }),
        ...(options.cdpGuard === undefined ? {} : { cdpGuard: options.cdpGuard }),
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        ...(options.region === undefined ? {} : { region: options.region }),
        ...(options.geoip === undefined ? {} : { geoip: options.geoip }),
      },
      { probe, connectOverCDP }
    );
    const closeAttached = context.close.bind(context);
    let closing;
    context.transport = "ssh-cdp";
    context.cdpEndpoint = endpoint;
    context.tunnel = {
      pid: Number.isInteger(child.pid) ? child.pid : null,
      host,
      user,
      port,
      localPort,
      remotePort,
    };
    context.close = () => {
      closing ??= (async () => {
        try {
          await closeAttached();
        } finally {
          await terminateChild(child);
        }
      })();
      return closing;
    };
    return context;
  } catch (error) {
    ready = false;
    await terminateChild(child);
    throw error;
  }
}
