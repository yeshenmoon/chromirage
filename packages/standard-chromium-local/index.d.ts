import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";

export interface ProxySettings {
  /** Proxy URL, e.g. "http://host:8080", "http://user:pass@host:8080", "https://...", "socks5://user:pass@host:1080", or "direct://". */
  server: string;
  /** Optional proxy username (overrides any username embedded in server). */
  username?: string;
  /** Optional proxy password (overrides any password embedded in server). */
  password?: string;
  /** Comma- or semicolon-separated host/domain/CIDR bypass rules. */
  bypass?: string;
}

export type SingleProxyOption = string | ProxySettings;

/**
 * Proxy configuration:
 * - string URL or ProxySettings object to route traffic through an explicit proxy
 * - non-empty array of string/ProxySettings for automatic failover across proxy endpoints
 * - null or "direct://" to disable proxying (ignoring HTTP_PROXY/HTTPS_PROXY/ALL_PROXY)
 * - undefined to automatically inherit environment proxy variables (HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY)
 */
export type ProxyOption = SingleProxyOption | SingleProxyOption[] | null;

export interface ProxyHealthCheckOptions {
  /** Probe timeout in milliseconds. Defaults to 5000. */
  timeoutMs?: number;
  /** Whether to throw ProxyUnreachableError when no proxy endpoint is reachable. Defaults to true. */
  failOnUnreachable?: boolean;
}

export interface ProxyProbeResult {
  /** Proxy URL without credentials. */
  server: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
  statusCode?: number;
}

export interface ProxyErrorEvent {
  timestamp: string;
  /** CONNECT/HTTP/UPGRADE: failed to open an upstream. TUNNEL: an established tunnel was reset or closed by the upstream. */
  kind: "CONNECT" | "HTTP" | "UPGRADE" | "TUNNEL" | (string & {});
  target: string;
  upstream: string;
  statusCode: number | null;
  message: string;
  /** Next upstream the bridge failed over to, or null when there is none. Mirrors `failoverTo`. */
  failedOverTo: string | null;
  /** Next upstream the bridge failed over to, or null (always null for a single configured proxy). */
  failoverTo: string | null;
  failoverConfigured: boolean;
  /** True when only one upstream proxy is configured, so no failover is possible. */
  singleUpstream: boolean;
  /** Human-readable note, e.g. "single upstream proxy ... configured; no backup proxy, so no failover is possible". */
  note: string;
}

export interface ProxyUpstreamProbe {
  checkedAt: string;
  timeoutMs: number;
  upstreamCount: number;
  results: ProxyProbeResult[];
  reachable: string[];
  anyReachable: boolean;
  allUnreachable: boolean;
}

export interface ProxyDiagnosticsSnapshot {
  url: string;
  port: number;
  httpUpstreams: string[];
  httpsUpstreams: string[];
  activeHttpUpstream: string | null;
  activeHttpsUpstream: string | null;
  failovers: number;
  upstreamCount: number;
  failoverConfigured: boolean;
  /** Every recorded failure: connect errors, upstream resets, premature EOF and dead-proxy tunnel closes. */
  errorCount: number;
  upstreamErrorCount: number;
  successCount: number;
  /** Upstream failures since the last successful tunnel. */
  consecutiveUpstreamErrors: number;
  /** null until the first success/failure/probe; false after a failure or failed probe. */
  upstreamReachable: boolean | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastProbe: ProxyUpstreamProbe | null;
  lastError: ProxyErrorEvent | null;
  recentErrors: ProxyErrorEvent[];
}

export interface CaTrustInfo {
  path: string;
  certificateCount: number;
  /** RFC 7469 base64(SHA-256(SubjectPublicKeyInfo)) pins handed to Chromium. */
  spkiPins: string[];
  certificates: Array<{
    subject: string;
    issuer: string;
    isCA: boolean;
    validTo: string;
    fingerprint256: string;
    spkiPin: string;
  }>;
}

export class ProxyUnreachableError extends Error {
  readonly code: "ERR_PROXY_UNREACHABLE";
  readonly proxies: string[];
  readonly results: ProxyProbeResult[];
}

export interface GeoipOptions {
  /** Custom single GeoIP JSON endpoint URL (overrides default public lookup endpoints). */
  endpoint?: string;
  /** Ordered list of GeoIP JSON endpoint URLs to try with fallback. */
  endpoints?: string[];
  /** Lookup timeout per endpoint in milliseconds. Defaults to 5000. */
  timeoutMs?: number;
  /** In-memory cache TTL per proxy/direct exit in milliseconds. Defaults to 600000 (10 minutes). */
  cacheTtlMs?: number;
  /** Optional ISO country code fallback if all GeoIP endpoints fail. */
  fallbackRegion?: string;
  /** Whether to auto-populate Playwright geolocation coordinates when available. Defaults to true. */
  setGeolocation?: boolean;
  /** Throw if GeoIP lookup fails and no fallbackRegion is provided. Defaults to false. */
  strict?: boolean;
}

export type GeoipOption = boolean | GeoipOptions;

export interface ExitGeo {
  ip: string | null;
  country: string | null;
  locale: string | null;
  timezoneId: string | null;
  latitude: number | null;
  longitude: number | null;
  extraHTTPHeaders: Record<string, string>;
  source: string;
  cached: boolean;
  error: string | null;
}

export interface XvfbOptions {
  /** Virtual display width in pixels. Defaults to 1280. */
  width?: number;
  /** Virtual display height in pixels. Defaults to 720. */
  height?: number;
  /** Color depth in bits (16, 24, or 32). Defaults to 24. */
  depth?: 16 | 24 | 32;
}

export type XvfbOption = boolean | "auto" | XvfbOptions;

/**
 * Chromium WebRTC IP handling policy applied through Chromium's own `--webrtc-ip-handling-policy` switch.
 * `false` (default) leaves WebRTC untouched; `true` is `"disable_non_proxied_udp"`.
 * Not a JavaScript shim: no page API is patched, and raw Chromium `args` remain unsupported.
 */
export type WebrtcLeakPrevention = false | true | "disable_non_proxied_udp" | "default_public_interface_only";

/**
 * Opt-in "headful under a virtual display" preset: `{ headless: false, xvfb: "auto" }`. Spread it into launch options.
 * It is never applied implicitly and nothing here reacts to challenge pages.
 */
export function headfulPreset(): { headless: false; xvfb: "auto" };

/** Validates a `webrtcLeakPrevention` value and returns the Chromium policy name, or `null` when it is off. */
export function resolveWebrtcPolicy(value?: WebrtcLeakPrevention): "disable_non_proxied_udp" | "default_public_interface_only" | null;

/**
 * Per-layer switches for the stealth init script. Building the option object enables every layer; only the
 * keys explicitly set to `false` are turned off. `plugins` replaces the built-in PDF plugin name list.
 */
export interface StealthSettings {
  /** Define `navigator.webdriver` back to `false` on Navigator.prototype. */
  webdriver?: boolean;
  /** Restore the `window.chrome` shape (app/csi/loadTimes). */
  chrome?: boolean;
  /** Restore `window.chrome.runtime` (absent from the headless shell). */
  chromeRuntime?: boolean;
  /** Install the built-in PDF plugin/mimeType set on the real prototypes. */
  plugins?: boolean | string[];
  /** Keep `Notification.permission` and `permissions.query('notifications')` in agreement. */
  permissions?: boolean;
  /** Filter private/local WebRTC candidates and SDP lines. */
  webrtc?: boolean;
  /** Native `Function.prototype.toString`, descriptor and prototype-chain integrity for every patch. */
  patchIntegrity?: boolean;
  /** Align `navigator.userAgentData` with the User-Agent. */
  userAgentData?: boolean;
  /** Fill the headless-only gaps: deviceMemory, pdfViewerEnabled, connection/battery/heap, window frame, screen edges. */
  deviceHints?: boolean;
  /** `mediaDevices.enumerateDevices` lists the machine's audio/video devices with stable ids. */
  mediaDevices?: boolean;
  /** Apply the same concealment inside classic Workers (webdriver, hardware, platform, language, location). */
  workers?: boolean;
  /** Delete window/document automation leftovers (ChromeDriver cdc_, Selenium, Phantom, Nightmare, Watir). */
  artifacts?: boolean;
}

/** `false` (default) off, `true` all layers, or an object that turns individual layers off. */
export type StealthOption = false | true | StealthSettings;

/** Validates a `stealth` value; returns `null` when the layer is off. */
export function resolveStealthOption(value?: StealthOption | null): {
  enabled: true;
  settings: Required<Omit<StealthSettings, "plugins">> & { plugins: boolean };
  plugins: string[];
} | null;

/** Maps Playwright's permission list onto the notification permission a page should report. */
export function notificationPermissionFrom(permissions?: string[]): "default" | "granted" | "denied";

/** Compiles the stealth init script for one launch (internal, exposed for tests). */
export function buildStealthScript(
  option: ReturnType<typeof resolveStealthOption>,
  context?: {
    permissions?: string[];
    userAgentData?: Record<string, unknown> | null;
    headless?: boolean;
    hardwareConcurrency?: number;
    deviceMemory?: number;
    deviceSeed?: number;
    platform?: string;
    languages?: string[];
    userAgent?: string;
  }
): string | null;

/**
 * Fingerprint option: `true` derives the seed from the profile directory (or a random one for temporary
 * contexts), a string is an explicit seed, and the object form adds explicit overrides.
 */
export type FingerprintOption =
  | false
  | true
  | string
  | {
      seed?: string;
      platform?: "darwin" | "win32" | "linux" | "macOS" | "Windows" | "Linux";
      hardwareConcurrency?: number;
      deviceMemory?: 2 | 4 | 8 | 16 | 32;
      fonts?: string[];
    };

/** One generated, internally consistent fingerprint. */
export interface FingerprintRecord {
  version: number;
  seed: string;
  platform: string;
  platformName: string;
  host: "darwin" | "win32" | "linux";
  locale: string;
  timezoneId: string;
  languages: string[];
  userAgent: string;
  chromeMajor: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  screen: {
    width: number;
    height: number;
    availWidth: number;
    availHeight: number;
    colorDepth: number;
    pixelDepth: number;
    devicePixelRatio: number;
  };
  viewport: { width: number; height: number };
  webgl: { vendor: string; renderer: string };
  canvasSeed: number;
  audioSeed: number;
  fonts: string[];
  speechVoices: Array<{ name: string; lang: string; voiceURI: string; localService: boolean; default: boolean }>;
  uaData: {
    brands: Array<[string, string]>;
    platform: string;
    platformVersion: string;
    mobile: boolean;
    architecture: string;
    bitness: string;
    uaFullVersion: string;
  };
}

export const FINGERPRINT_VERSION: number;
export function resolveFingerprintOption(value?: FingerprintOption | null): {
  enabled: true;
  seed: string | null;
  platform: "darwin" | "win32" | "linux" | null;
  overrides: { hardwareConcurrency?: number; deviceMemory?: number; fonts?: string[] };
} | null;
export function deriveFingerprint(options: {
  seed: string;
  platform?: string;
  locale?: string;
  timezoneId?: string;
  acceptLanguage?: string;
  userAgent?: string;
  chromeVersion?: string;
  overrides?: { hardwareConcurrency?: number; deviceMemory?: number; fonts?: string[] };
}): FingerprintRecord;
export function seedForProfile(profileDir: string, explicitSeed?: string | null): string;
export function fingerprintFilePath(userDataDir: string): string;
export function loadFingerprint(userDataDir: string, seed?: string | null): FingerprintRecord | null;
export function saveFingerprint(userDataDir: string, fingerprint: FingerprintRecord): string | null;
export function summarizeFingerprint(fingerprint: FingerprintRecord | null): Record<string, unknown> | null;
export function userAgentFor(options?: { platform?: string; version?: string }): string;
export function buildFingerprintScript(fingerprint: FingerprintRecord | null): string | null;

export interface RegionSettings {
  region: string;
  locale: string;
  timezoneId: string;
  extraHTTPHeaders: Record<string, string>;
}

export interface GeolocationCoordinates {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

export interface LaunchOptions {
  /** Defaults to true (or false when `xvfb` is explicitly enabled and `headless` is omitted). */
  headless?: boolean;
  /** Launch timeout in milliseconds. Defaults to 30000. Use 0 for no timeout. */
  timeout?: number;
  /** Slows down Playwright operations by the specified milliseconds. */
  slowMo?: number;
  /** Directory where downloaded files are saved. */
  downloadsPath?: string;
  /** Defaults inherited by new pages and contexts. */
  locale?: string;
  /** IANA time zone. Takes precedence over timezoneId if both are supplied. */
  timezone?: string;
  timezoneId?: string;
  /** ISO country preset (e.g. "US", "JP", "MX", "TW", "DE") aligning locale, timezoneId, and Accept-Language. */
  region?: string;
  /** Exit-aware GeoIP auto-alignment through the active proxy (or direct exit). */
  geoip?: GeoipOption;
  viewport?: BrowserContextOptions["viewport"];
  colorScheme?: BrowserContextOptions["colorScheme"];
  /** Standard Playwright context user agent override. */
  userAgent?: string;
  /** Standard Playwright context geolocation coordinates. */
  geolocation?: GeolocationCoordinates;
  /** Standard Playwright context permission grants (e.g. ["geolocation"]). */
  permissions?: string[];
  /** Standard Playwright device scale factor (> 0). */
  deviceScaleFactor?: number;
  /** Standard Playwright mobile viewport emulation flag. */
  isMobile?: boolean;
  /** Standard Playwright touch support emulation flag. */
  hasTouch?: boolean;
  /** Path to record a HAR archive for the context. */
  recordHarPath?: string;
  /** Additional standard HTTP headers applied to contexts/pages. */
  extraHTTPHeaders?: Record<string, string>;
  /** Whether to ignore HTTPS errors when loading pages. */
  ignoreHTTPSErrors?: boolean;
  /** Proxy URL, ProxySettings, failover list, or null to disable environment proxy inheritance. */
  proxy?: ProxyOption;
  /** Optional bypass list applied when proxy is a string URL, failover list, or inherited from environment variables. */
  proxyBypass?: string;
  /** Pre-launch proxy TCP/handshake health check. Defaults to false; pass true or `{ timeoutMs }`. */
  proxyHealthCheck?: boolean | ProxyHealthCheckOptions;
  /** Callback invoked on upstream proxy transport/handshake errors or failover transitions. */
  onProxyError?: (event: ProxyErrorEvent) => void;
  /**
   * PEM file with the CA (or leaf/intermediate) certificate(s) of a TLS-inspecting egress proxy. The PEM is validated
   * as X.509, its SPKI SHA-256 pins are passed to Chromium via --ignore-certificate-errors-spki-list (no raw `args`
   * are exposed), and it is also trusted for the bridge's https upstream and the GeoIP client. Chromium only matches
   * pins against certificates actually served in the TLS chain, so include the presented leaf or intermediate if the
   * server does not send its root.
   */
  caCertPath?: string;
  /** Linux-only Xvfb virtual display launcher for headful mode without an existing X server. See `headfulPreset()`. */
  xvfb?: XvfbOption;
  /**
   * Opt-in WebRTC leak prevention for proxy privacy (default `false`: no change). Accepts `true` /
   * `"disable_non_proxied_udp"` or `"default_public_interface_only"`; anything else throws `TypeError`.
   * Implemented by injecting Chromium's native `--webrtc-ip-handling-policy=<value>` switch internally. It limits which
   * ICE/UDP candidates are exposed; it does not remove WebRTC from the page and does not spoof any fingerprint.
   */
  webrtcLeakPrevention?: WebrtcLeakPrevention;
  /**
   * Opt-in automation-signal concealment (default `false`): `navigator.webdriver`, `window.chrome`, plugins,
   * permission surfaces, WebRTC candidate filtering, native-shaped patches, a non-headless User-Agent and an
   * aligned `navigator.userAgentData`. With a proxy active it also enables Chromium's native
   * `--webrtc-ip-handling-policy=disable_non_proxied_udp` unless `webrtcLeakPrevention` is explicitly set
   * (`false` included) or `stealth.webrtc` is `false`. Disabling the layer restores 1.1.0 behaviour.
   */
  stealth?: StealthOption;
  /**
   * Opt-in per-profile fingerprint (default `false`): deterministic Canvas/Audio noise, WebGL strings,
   * CPU/memory, fonts, screen chain, voices, languages, and the matching locale/timezone/Accept-Language.
   * Persistent profiles keep the identity across restarts in `<userDataDir>/.local-chromium/fingerprint.json`.
   */
  fingerprint?: FingerprintOption;
  /**
   * Opt-in CDP / automation attack-surface reduction (default `false`). `true` enables both layers.
   *
   * - `binaryWebdriver` (default true): adds Chromium's `--disable-blink-features=AutomationControlled`
   *   so `navigator.webdriver` is false in the binary; when `stealth` is also on, the page-side webdriver
   *   accessor is not installed (the native getter is left alone).
   * - `console` (default true): wraps console methods in callable Proxies that keep `Error` arguments out
   *   of CDP's console serializer (the public `runtimeEnableLeak` signal), without patching
   *   `Function.prototype.toString`.
   *
   * This does not remove CDP's `Runtime.enable` command (that is driver-level); see
   * `cdpGuardInfo().runtimeEnableRemoved`.
   */
  cdpGuard?: boolean | CdpGuardOptions;
}

export interface CdpGuardOptions {
  /** Keep page-supplied Error arguments out of CDP's serialization (default true). */
  console?: boolean;
  /** Add `--disable-blink-features=AutomationControlled` at launch (default true). */
  binaryWebdriver?: boolean;
}

export interface CdpGuardInfo {
  enabled: true;
  consoleSanitizer: boolean;
  binaryWebdriver: boolean;
  launchArgs: string[];
  /** Always false: removing Runtime.enable itself requires patching the Playwright driver. */
  runtimeEnableRemoved: false;
}

type ContextSettings = Pick<
  BrowserContextOptions,
  | "locale"
  | "timezoneId"
  | "viewport"
  | "colorScheme"
  | "userAgent"
  | "geolocation"
  | "permissions"
  | "deviceScaleFactor"
  | "isMobile"
  | "hasTouch"
  | "extraHTTPHeaders"
  | "acceptDownloads"
  | "ignoreHTTPSErrors"
> & {
  region?: string;
  recordHarPath?: string;
  proxy?: ProxyOption;
  proxyHealthCheck?: boolean | ProxyHealthCheckOptions;
  onProxyError?: (event: ProxyErrorEvent) => void;
};

export interface LaunchContextOptions extends LaunchOptions {
  contextOptions?: ContextSettings & Pick<BrowserContextOptions, "storageState">;
}

export interface LaunchPersistentContextOptions extends Omit<LaunchContextOptions, "contextOptions"> {
  /** Nonempty path to the profile directory. */
  userDataDir: string;
  contextOptions?: ContextSettings;
}

export type ManagedBrowser = Browser & {
  proxyDiagnostics(): ProxyDiagnosticsSnapshot | null;
  /** Live-probes every upstream proxy (default 2000ms); resolves null without a proxy bridge. */
  proxyProbe(options?: { timeoutMs?: number }): Promise<ProxyUpstreamProbe | null>;
  caTrust(): CaTrustInfo | null;
  exitGeo(): ExitGeo | null;
  /** Present when the stealth layer is on: the active per-layer switches. */
  stealthInfo?(): { enabled: true; settings: StealthSettings; plugins: string[] };
  /** Present when the fingerprint layer is on: the summarized identity of this launch. */
  fingerprintInfo?(): Record<string, unknown>;
  /** Present when the cdpGuard layer is on: which halves are active and what is still not fixed. */
  cdpGuardInfo?(): CdpGuardInfo;
};

export type ManagedBrowserContext = BrowserContext & {
  proxyDiagnostics(): ProxyDiagnosticsSnapshot | null;
  proxyProbe(options?: { timeoutMs?: number }): Promise<ProxyUpstreamProbe | null>;
  caTrust(): CaTrustInfo | null;
  exitGeo(): ExitGeo | null;
  /** Present when the stealth layer is on: the active per-layer switches. */
  stealthInfo?(): { enabled: true; settings: StealthSettings; plugins: string[] };
  /** Present when the fingerprint layer is on: the summarized identity of this launch. */
  fingerprintInfo?(): Record<string, unknown>;
  /** Present when the cdpGuard layer is on: which halves are active and what is still not fixed. */
  cdpGuardInfo?(): CdpGuardInfo;
  profileName?: string;
  profileDir?: string;
};

export type DiagnosticStatus =
  | "ok"
  /** An interstitial was observed and no passive wait ran (settleMs: 0). */
  | "interstitial"
  /** The page was still an interstitial when the passive settle budget ended. Observation only. */
  | "interstitial_timeout"
  | "blocked"
  /** Proxy failure, including a proxy that died mid-session. */
  | "proxy_error"
  /** Certificate failure (ERR_CERT_*); see `hint` and the `caCertPath` option. */
  | "tls_error"
  | "network_error"
  | "timeout";

export type InterstitialState = "settled" | "still_challenging_at_deadline" | "unsettled_no_wait" | null;

export interface DiagnosePageOptions {
  timeoutMs?: number;
  /**
   * Passive wait for an interstitial to resolve on its own. Defaults to 30000. Use 0 for no wait.
   * When omitted, the wait may be adaptively extended up to `maxSettleMs` while the page is still changing or an
   * active challenge script is present. Nothing is ever clicked, solved or bypassed.
   */
  settleMs?: number;
  /** Upper bound for adaptive extension. Defaults to 45000 when `settleMs` is omitted, otherwise `settleMs`. */
  maxSettleMs?: number;
  pollIntervalMs?: number;
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  /**
   * Bridge diagnostics. Auto-read from `page.context().proxyDiagnostics` (launchContext/launch) when omitted;
   * pass `false` to disable.
   */
  proxyDiagnostics?: ProxyDiagnosticsSnapshot | (() => ProxyDiagnosticsSnapshot | null) | false | null;
  /** Live proxy probe used on transport disconnects. Auto-read from `page.context().proxyProbe` when omitted. */
  proxyProbe?: ((options?: { timeoutMs?: number }) => Promise<ProxyUpstreamProbe | null>) | false | null;
  caTrust?: CaTrustInfo | (() => CaTrustInfo | null) | false | null;
  /** Probe the proxy on a transport disconnect. Defaults to true. */
  probeProxyOnDisconnect?: boolean;
  /** Probe timeout. Defaults to 2000. */
  proxyProbeTimeoutMs?: number;
  /** Extra attempts after a `network_error` or `timeout`. Defaults to 0; never retries ok/blocked/tls_error/proxy_error. */
  retries?: number;
  /** Delay between attempts in milliseconds. Defaults to 1000. */
  retryDelayMs?: number;
  captureConsole?: boolean;
  captureFailedRequests?: boolean;
  screenshotOnFailurePath?: string | null;
}

export interface PageDiagnosticResult {
  url: string;
  finalUrl: string;
  status: DiagnosticStatus;
  httpStatus: number | null;
  title: string;
  elapsedMs: number;
  settledAfterMs: number;
  clearedInterstitial: boolean;
  interstitialState: InterstitialState;
  settleBudgetMs: number;
  settleExtended: boolean;
  indicators: string[];
  /** Human-readable explanation for non-ok statuses. */
  hint: string | null;
  /** Likely origin of a failure: "proxy", "tls", "target" or "target-or-network". */
  attribution: string | null;
  cookiesPresent: string[];
  headers: {
    server?: string;
    cfRay?: string;
    cfMitigated?: string;
    contentType?: string;
  };
  consoleErrors: Array<{ type: "console.error" | "pageerror"; text: string }>;
  failedRequests: Array<{ url: string; method: string; resourceType: string; errorText: string | null }>;
  screenshotPath: string | null;
  error: string | null;
  proxyDiagnostics: ProxyDiagnosticsSnapshot | null;
  proxyProbe: ProxyUpstreamProbe | null;
  /** Navigation attempts made, always >= 1. */
  attempts: number;
  retried: boolean;
  attemptHistory: Array<{ attempt: number; status: DiagnosticStatus; error: string | null }>;
}

export interface BrowserPoolOptions {
  /** Concurrency ceiling, or `"auto"` to size it from free RAM (see {@link recommendMaxConcurrent}). */
  maxConcurrent?: number | "auto";
  maxQueueSize?: number;
  maxMemoryMB?: number | null;
  checkIntervalMs?: number;
  closeOnMemoryExceeded?: boolean;
  onMemoryExceeded?: (event: { pid: number; rssMB: number; maxMemoryMB: number; browser: ManagedBrowser }) => void;
  registerSignalCleanup?: boolean;
  launchOptions?: LaunchOptions;
  launcher?: (options?: LaunchOptions) => Promise<ManagedBrowser>;
}

export interface BrowserPoolStats {
  maxConcurrent: number;
  maxMemoryMB: number | null;
  active: number;
  inFlight: number;
  queued: number;
  totalLaunched: number;
  memoryKills: number;
  orphanReaps: number;
  closed: boolean;
}

export interface BrowserPool {
  acquire(overrides?: LaunchOptions): Promise<ManagedBrowser>;
  withBrowser<T>(fn: (browser: ManagedBrowser) => Promise<T>, overrides?: LaunchOptions): Promise<T>;
  stats(): BrowserPoolStats;
  close(): Promise<void>;
  runWatchdogTick(): Promise<void>;
}

export type ProxyRouterStrategy = "failover" | "fastest" | "round-robin" | "sticky";

export interface ProxyRouterOptions {
  proxies: SingleProxyOption[];
  strategy?: ProxyRouterStrategy;
  cooldownMs?: number;
  failureThreshold?: number;
  ewmaAlpha?: number;
  probeTimeoutMs?: number;
}

export interface ProxyNodeStats {
  index: number;
  proxy: string;
  state: "healthy" | "open";
  ewmaLatencyMs: number | null;
  lastLatencyMs: number | null;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  cooldownRemainingMs: number;
  lastError: string | null;
}

export interface ProxyRouter {
  select(sessionKey?: string): SingleProxyOption;
  ordered(sessionKey?: string): SingleProxyOption[];
  launchOptions(sessionKey?: string): {
    proxy: SingleProxyOption[];
    onProxyError: (event: ProxyErrorEvent) => void;
  };
  probeAll(options?: { timeoutMs?: number }): Promise<ProxyProbeResult[]>;
  recordSuccess(proxyRef: string | SingleProxyOption, latencyMs?: number): boolean;
  recordFailure(proxyRef: string | SingleProxyOption, errorMessage?: string): boolean;
  onProxyError(event: Partial<ProxyErrorEvent>): void;
  reset(proxyRef?: string | SingleProxyOption): void;
  stats(): ProxyNodeStats[];
}

export class ProfileLockedError extends Error {
  readonly code: "PROFILE_LOCKED";
  readonly profile: string;
  readonly lock: { pid: number; hostname?: string; acquiredAt?: string } | null;
}

export interface ProfileInfo {
  name: string;
  createdAt: string | null;
  lastUsedAt: string | null;
  clonedFrom?: string;
  region: string | null;
  notes: string | null;
  tags: string[];
  baseDir: string;
  userDataDir: string;
  locked: boolean;
  stale: boolean;
  lock: { pid: number; hostname?: string; acquiredAt?: string } | null;
}

/** The exit IP and User-Agent a Cloudflare `cf_clearance` cookie was obtained with. It is bound to both. */
export interface ClearanceBinding {
  exitIp: string;
  userAgent: string;
  /** ISO timestamp of the explicit `recordClearanceBinding` call. */
  capturedAt: string;
}

export interface ClearanceCheck {
  /** Whether a binding has been recorded for the profile. */
  bound: boolean;
  /** True only when every supplied field (`exitIp` and/or `userAgent`) equals the recorded binding. */
  matches: boolean;
  reason: string;
  stored: ClearanceBinding | null;
}

export interface PurgeClearanceResult {
  profile: string;
  /** False when the profile does not exist (the call was a no-op). */
  exists: boolean;
  /** Number of `cf_clearance` / `__cf_bm` cookie rows deleted. */
  purged: number;
  stores: Array<{ path: string; deleted: number }>;
  /** True when a recorded binding was removed because the clearance it described was purged. */
  bindingCleared: boolean;
}

/** Explicit, opt-in clearance handling for `ProfileManager.launch`. Both fields default to "do nothing". */
export interface ProfileClearanceLaunchOptions {
  /**
   * Default `"ignore"` (nothing is compared or changed). `"warn"` emits a `ClearanceBindingWarning` process warning when
   * the supplied exit differs from the recorded binding; `"purge"` removes `cf_clearance` / `__cf_bm` before launch.
   * `"warn"` and `"purge"` require `exitIp` and/or `userAgent` so there is something to compare.
   */
  onExitChange?: "warn" | "purge" | "ignore";
  /** Current exit IP, used only for the `onExitChange` comparison; it is not passed to the browser. */
  exitIp?: string;
}

export interface ProfileManagerOptions {
  rootDir?: string;
  defaultLaunchOptions?: Omit<LaunchPersistentContextOptions, "userDataDir">;
  launcher?: (userDataDir: string, options?: Omit<LaunchPersistentContextOptions, "userDataDir">) => Promise<ManagedBrowserContext>;
}

export interface ProfileManager {
  readonly rootDir: string;
  ensure(name: string, meta?: { region?: string | null; notes?: string | null; tags?: string[] }): ProfileInfo;
  get(name: string): ProfileInfo | null;
  getPath(name: string): string;
  list(): ProfileInfo[];
  clone(sourceName: string, targetName: string, options?: { allowLocked?: boolean }): ProfileInfo;
  delete(name: string, options?: { force?: boolean }): boolean;
  remove(name: string, options?: { force?: boolean }): boolean;
  cleanupStaleLocks(): string[];
  launch(
    name: string,
    overrides?: Omit<LaunchPersistentContextOptions, "userDataDir"> & ProfileClearanceLaunchOptions
  ): Promise<ManagedBrowserContext & { clearanceCheck?: ClearanceCheck & { purge?: PurgeClearanceResult } }>;
  /**
   * Explicitly record the exit IP and User-Agent a profile's `cf_clearance` was obtained with (metadata only).
   * `cf_clearance` is bound to both and must not be reused from a different exit. Never called automatically.
   */
  recordClearanceBinding(name: string, binding: { exitIp: string; userAgent: string }): ClearanceBinding;
  getClearanceBinding(name: string): ClearanceBinding | null;
  /** Advisory and read-only: compares only the supplied fields with the recorded binding. */
  checkClearanceBinding(name: string, current?: { exitIp?: string; userAgent?: string }): ClearanceCheck;
  /**
   * Opt-in, offline: deletes `cf_clearance` and `__cf_bm` rows from the profile's Chromium Cookies SQLite store
   * (`Default/Network/Cookies`, or `Default/Cookies` on older layouts) via `node:sqlite` and clears the recorded
   * binding. Throws `ProfileLockedError` while the profile is in use; a no-op if the profile or store is missing.
   */
  purgeClearance(name: string): PurgeClearanceResult;
  acquireLock(name: string): { pid: number; hostname: string; acquiredAt: string };
  releaseLock(name: string): boolean;
}

export const SUPPORTED_REGIONS: readonly string[];

export function resolveRegionSettings(region: string): RegionSettings;

export interface LoadedCaCertificates {
  path: string;
  /** PEM text of the validated certificates. */
  pem: string;
  certificates: CaTrustInfo["certificates"];
  spkiPins: string[];
}

/** Validates a PEM bundle (X.509) and computes its SPKI pins without launching a browser. */
export function loadCaCertificates(path: string, label?: string): LoadedCaCertificates;

export function lookupExitGeo(options?: GeoipOption): Promise<ExitGeo | null>;
export function clearGeoipCache(): void;

export interface CheckProxyHealthResult {
  mode: "bridge" | "direct" | "disabled" | (string & {});
  /** True when at least one upstream is reachable (always true for direct/disabled). */
  ok: boolean;
  healthy: string[];
  results: ProxyProbeResult[];
}

/** The proxy is the first argument; passing an options object containing `proxy` throws a TypeError. */
export function checkProxyHealth(
  proxy?: ProxyOption,
  options?: {
    proxyBypass?: string;
    timeoutMs?: number;
    /** host:port tunnel target to open through each proxy instead of only handshaking. */
    target?: string;
    env?: Record<string, string | undefined>;
    /** CA PEM trusted for https proxies. */
    caCertPath?: string;
  }
): Promise<CheckProxyHealthResult>;

export function createProxyRouter(options: ProxyRouterOptions): ProxyRouter;

export function validateProfileName(name: string): string;
export function createProfileManager(options?: ProfileManagerOptions): ProfileManager;

export type ShieldVendor =
  | "cloudflare"
  | "datadome"
  | "akamai"
  | "kasada"
  | "perimeterx"
  | "imperva"
  | "aws-waf"
  | "sucuri"
  | "bigip"
  | "none";

export type ShieldKind = "ok" | "challenge" | "block" | "rate-limit";

export interface ShieldVerdict {
  /** Which bot-management product handled the response (Cloudflare is only named when it is the shield, not just the CDN). */
  vendor: ShieldVendor;
  /** What the visitor has to do: nothing (`ok`), a solvable `challenge`, a hard `block`, or back off (`rate-limit`). */
  kind: ShieldKind;
  /** 0..1, rises with the number of independent markers that matched. */
  confidence: number;
  /** True when the page merely references the vendor (an embedded widget) rather than being challenged by it. */
  embedded: boolean;
  evidence: string[];
  /** False when retrying cannot help (a hard IP/URL rejection). */
  retryable?: boolean;
  status: number | null;
}

/**
 * Classify one page observation into a shield vendor + kind. Pure: pass response status, headers, cookie names
 * and the page's title/visible text/HTML; no browser required.
 */
export function classifyShield(input?: {
  url?: string;
  title?: string;
  text?: string;
  html?: string;
  status?: number | null;
  headers?: Record<string, string> | string[];
  cookies?: string[] | Array<{ name: string }> | string;
}): ShieldVerdict;

export const SHIELD_VENDORS: readonly ShieldVendor[];

/** True when the observation still requires the visitor to do something. */
export function isShielded(verdict: ShieldVerdict | null | undefined): boolean;

/** Whether another attempt is worth it (a hard URL rejection is not). */
export function isRetryableShield(verdict: ShieldVerdict | null | undefined): boolean;

export const DEFAULT_SHIELD_TIMEOUT_MS: number;
export const DEFAULT_SHIELD_POLL_MS: number;

/** Read the page as the classifier sees it (title, visible text, HTML, cookie names). */
export function readShieldObservation(
  page: Page,
  options?: { status?: number | null }
): Promise<{ verdict: ShieldVerdict; snapshot: { title: string; text: string; html: string; url: string }; cookies: string[] }>;

/** Which interactions are worth trying for a given shield. Empty means "waiting is the only lever". */
export function actionsForShield(
  verdict: ShieldVerdict | null | undefined,
  options?: { html?: string }
): string[];

/** User-like press-and-hold, used for PerimeterX-style controls. */
export function pressAndHold(page: Page, point: { x: number; y: number }, options?: { holdMs?: number; rng?: () => number }): Promise<void>;

/** Move to `point` with a human path + hover correction and click once. Used for a Turnstile checkbox. */
export function clickPoint(page: Page, point: { x: number; y: number }, options?: { rng?: () => number }): Promise<void>;

/** Eased slider-drag points (horizontal travel + vertical jitter). Pure: same rng -> same path. */
export function sliderDragPath(
  from: { x: number; y: number },
  to: { x: number; y: number },
  options?: { steps?: number; rng?: () => number }
): Array<{ x: number; y: number; t: number }>;

/** Press on `from`, drag to `to` through `sliderDragPath`, then release. */
export function dragSlider(
  page: Page,
  points: { from: { x: number; y: number }; to: { x: number; y: number } },
  options?: { rng?: () => number; steps?: number }
): Promise<void>;

/** A scatter of pointer positions across the viewport. Pure. */
export function entropyPlan(options?: { width?: number; height?: number; count?: number; rng?: () => number }): Array<{ x: number; y: number; delayMs: number }>;

/** Move the pointer around the viewport for up to `durationMs` (Cloudflare scores pointer entropy). */
export function mouseEntropy(
  page: Page,
  options?: { rng?: () => number; durationMs?: number; count?: number; viewport?: { width: number; height: number } | null }
): Promise<Array<{ x: number; y: number; delayMs: number }>>;

/**
 * Wait for a non-Cloudflare shield to clear, interacting only when the vendor shows a control.
 * Returns a verdict either way; `reason` says why it stopped.
 */
export function settleShield(
  page: Page,
  options?: {
    status?: number | null;
    timeoutMs?: number;
    pollIntervalMs?: number;
    stallMs?: number;
    actionDelayMs?: number;
    maxActions?: number;
    rng?: () => number;
    onObservation?: (observation: { phase: string } & Awaited<ReturnType<typeof readShieldObservation>>) => void;
  }
): Promise<{ cleared: boolean; verdict: ShieldVerdict; waitedMs: number; actions: string[]; reason: "ok" | "hard-block" | "stalled" | "timeout"; via: "light-dom" | "frame-tree" | "cdp-pierce" | null }>;

export function classifyPageObservation(input?: {
  httpStatus?: number | null;
  headers?: Record<string, string>;
  title?: string;
  text?: string;
  htmlSnippet?: string;
  finalUrl?: string;
  cookies?: string[] | Array<{ name: string }> | string;
  errorMessage?: string | null;
  proxyDiagnostics?: ProxyDiagnosticsSnapshot | null;
  proxyProbe?: ProxyUpstreamProbe | null;
  proxyErrorDuringNavigation?: boolean | null;
  caTrust?: CaTrustInfo | null;
}): {
  status: DiagnosticStatus;
  indicators: string[];
  hint: string | null;
  attribution: string | null;
  shield: ShieldVerdict;
};

export function diagnosePage(page: Page, url: string, options?: DiagnosePageOptions): Promise<PageDiagnosticResult>;

export function getProcessTreeRssMB(rootPid: number): number | null;
export function killProcessTree(rootPid: number, options?: { force?: boolean }): number;

/** Injectable readers so memory sizing is testable offline on any platform. */
export interface MemoryProbeDeps {
  /** Override `process.platform`; lets tests exercise the linux/darwin branches anywhere. */
  platform?: string;
  /** Linux: contents of `/proc/meminfo`. */
  readLinuxMeminfo?: () => string;
  /** macOS: output of `vm_stat`. */
  readDarwinVmStat?: () => string;
  /** Other platforms: available memory in MiB. */
  freememMB?: () => number;
}

/**
 * Memory available to new processes in MiB, or null when it cannot be read.
 *
 * Linux uses `MemAvailable` and macOS sums free + inactive + speculative + purgeable
 * from `vm_stat`. `os.freemem()` is deliberately not used for sizing: it reports
 * ~1.1 GiB free on a 24 GiB Mac whose real headroom is far larger.
 */
export function availableMemoryMB(deps?: MemoryProbeDeps): number | null;

/**
 * How many browsers fit in RAM right now, clamped to `floor`..`cap`.
 *
 * Reads free memory from the machine it runs on (Linux `MemAvailable`, macOS `vm_stat`),
 * so it sizes whatever host it is called from. The `memoryMBPerBrowser` default of 1100
 * comes from measuring **Muse's configuration** — Linux x86_64, Node v24, Debian 12,
 * chromium-1255 — where one page held ~1005 MiB of process-tree RSS and four concurrent
 * browsers averaged 1030 MiB each (total 4119 MiB). A second page added ~378 MiB.
 *
 * The same build measured far lower on macOS arm64 / Node v26.13.1 (~642 MiB for one
 * page); those figures are the outlier and sizing a Linux cloud box from them would
 * OOM it. The Linux numbers come from x86_64 binaries under Rosetta 2 on an aarch64
 * VM — close to Muse's native host, but re-measure there for an exact budget.
 */
export function recommendMaxConcurrent(options?: {
  /** Per-browser budget; 1100 sits above the 1030 MiB mean measured on Linux x86_64. */
  memoryMBPerBrowser?: number;
  /** RAM held back for the OS and the calling Node process. */
  reserveMB?: number;
  cap?: number;
  floor?: number;
  deps?: MemoryProbeDeps;
}): number;

export function createBrowserPool(options?: BrowserPoolOptions): BrowserPool;

export function launch(options?: LaunchOptions): Promise<ManagedBrowser>;
export function launchContext(options?: LaunchContextOptions): Promise<ManagedBrowserContext>;
export function launchPersistentContext(options: LaunchPersistentContextOptions): Promise<ManagedBrowserContext>;

// ---------------------------------------------------------------- attach an existing browser over CDP

/** Where a benchmark result ran: a browser we launched, a local CDP attach, or a VM over SSH. */
export type BrowserTransport = "launch" | "cdp" | "ssh-cdp";

export interface CdpProbeOptions {
  /** Injectable `/json/version` probe (default: fetch). Must resolve the parsed JSON object. */
  probe?: (url: string, timeoutMs: number) => Promise<Record<string, unknown> | null>;
  timeoutMs?: number;
}

export interface AttachOptions {
  /**
   * A full `ws://host:port/devtools/browser/<id>` endpoint, or a bare `http://host:port` /
   * `ws://host:port`; the bare form is resolved through `/json/version`.
   */
  cdpEndpoint: string;
  /** Opt-in automation-signal concealment, installed with `context.addInitScript(...)`. */
  stealth?: StealthOption;
  /** Opt-in fingerprint, installed with `context.addInitScript(...)`; use `profile` to keep it stable. */
  fingerprint?: FingerprintOption;
  /** A profile directory used as the fingerprint seed/persistence key (nothing is launched). */
  profile?: string;
  /** Region preset used to derive the attached identity (locale/timezone/Accept-Language for the scripts). */
  region?: string;
  /** Exit GeoIP lookup used to align the attached identity; there is no launch-time proxy bridge. */
  geoip?: GeoipOption;
  /** CDP connect timeout in milliseconds. Defaults to 15000. */
  timeout?: number;
  /** True when the attached browser is a headless shell. Defaults to false (a real desktop session). */
  headless?: boolean;
}

export interface SshTunnel {
  pid: number | null;
  host: string;
  user: string;
  port: number;
  localPort: number;
  remotePort: number;
}

/**
 * The object `connect` / `connectContext` return: the same surface as `ManagedBrowserContext`, plus the
 * transport used. `close()` disconnects only and leaves the attached browser (and its session) running.
 */
export type ManagedAttachedContext = ManagedBrowserContext & {
  transport: "cdp" | "ssh-cdp";
  cdpEndpoint: string;
  tunnel?: SshTunnel;
};

export interface ConnectViaSshOptions {
  host: string;
  user: string;
  /** SSH port. Defaults to 22. */
  port?: number;
  /** DevTools port inside the VM. Defaults to 9222. */
  remotePort?: number;
  /** Host-side port to forward; a free port is picked when omitted. */
  localPort?: number;
  identityFile?: string;
  /** Readiness path checked through the tunnel. Defaults to "/json/version". */
  cdpPath?: string;
  /** ssh executable. Defaults to "ssh". */
  sshBinary?: string;
  /** Tunnel readiness timeout in milliseconds. Defaults to 20000. */
  timeout?: number;
  stealth?: StealthOption;
  fingerprint?: FingerprintOption;
  profile?: string;
  region?: string;
  geoip?: GeoipOption;
}

export interface LaunchDebugBrowserOptions {
  /** A real, persistent profile directory driven through `--remote-debugging-port`. */
  userDataDir: string;
  /** Fixed port; a free port is picked when omitted. */
  port?: number;
  headless?: boolean;
  args?: string[];
  executablePath?: string;
  /** CDP connect timeout in milliseconds. Defaults to 15000. */
  timeout?: number;
  /** Time to wait for `/json/version`. Defaults to 15000. */
  startupTimeout?: number;
}

export interface DebugBrowserHandle {
  browser: Browser;
  cdpEndpoint: string;
  port: number;
  context: BrowserContext | null;
  /** Disconnects and kills the Chromium child that this helper started. */
  close(): Promise<void>;
}

/**
 * Attach to a running browser. Reuses the existing context (cookies, logged-in session) and applies
 * `stealth` / `fingerprint` through `addInitScript`; `close()` only disconnects.
 */
export function connect(options: AttachOptions): Promise<ManagedAttachedContext>;
export function connectContext(options: AttachOptions): Promise<ManagedAttachedContext>;

/** Start a local Chromium with `--remote-debugging-port` on a free port using `userDataDir`. */
export function launchDebugBrowser(options: LaunchDebugBrowserOptions): Promise<DebugBrowserHandle>;

/** Attach to a browser inside a VM through an SSH `-L` port-forward; `close()` also tears it down. */
export function connectViaSsh(options: ConnectViaSshOptions): Promise<ManagedAttachedContext & { tunnel: SshTunnel }>;

/** Resolve a bare http/ws endpoint through `/json/version`; a full DevTools ws URL is returned unchanged. */
export function resolveCdpEndpoint(cdpEndpoint: string, options?: CdpProbeOptions): Promise<string>;

/** Pick a free TCP port on 127.0.0.1. */
export function getFreePort(): Promise<number>;

/** Stop a child process helper (best effort, escalates SIGTERM to SIGKILL). */
export function terminateChild(child: { exitCode?: number | null; pid?: number; kill?: (signal?: string) => boolean }): Promise<void>;

export const DEFAULT_CONNECT_TIMEOUT_MS: number;
export const DEFAULT_PROBE_TIMEOUT_MS: number;
export const DEFAULT_STARTUP_TIMEOUT_MS: number;
export const DEFAULT_TUNNEL_TIMEOUT_MS: number;

// ---------------------------------------------------------------- consistency self-check

export const REGION_TIMEZONES: Readonly<Record<string, readonly string[]>>;
/** Page-side reader source; the Python SDK vendors this exact string. */
export const FINGERPRINT_SNAPSHOT_SOURCE: string;
/** Self-contained assertion engine source; the Python SDK evaluates it in the page. */
export const FINGERPRINT_COHERENCE_SOURCE: string;

export interface ConsistencyCheck {
  id: string;
  field: string;
  actual: unknown;
  expected: unknown;
  consistent: boolean | null;
  reason: string;
  severity: "assert" | "info";
}

export interface ConsistencyReport {
  checks: ConsistencyCheck[];
  summary: {
    total: number;
    assertions: number;
    passed: number;
    failed: number;
    failedFields: string[];
    allConsistent: boolean;
    informational: number;
  };
}

/** Reads every fingerprint surface from a page (read-only). */
export function collectPageSnapshot(
  page: Page,
  options?: { timezone?: string; probeFonts?: string[]; capture?: boolean }
): Promise<Record<string, unknown>>;

/**
 * Pure cross-field assertions over a snapshot: UA/platform/userAgentData/WebGL, language/time zone, screen
 * chain, permissions, voices, hardware, patch integrity, descriptor/prototype shape and noise determinism.
 * `stealth`/`fingerprint` turn the corresponding surfaces into assertions; `aligned` asserts locale<->time zone.
 */
export function assertFingerprintCoherence(
  raw: Record<string, unknown>,
  options?: { stealth?: boolean; fingerprint?: boolean; probeFonts?: string[]; aligned?: boolean }
): ConsistencyReport;

// ---------------------------------------------------------------- humanised input

export interface MousePoint { x: number; y: number }
export type RngSource = number | (() => number);
export interface PathPoint extends MousePoint { t: number; delayMs: number }
export interface MouseTrace { from: MousePoint; to: MousePoint; points: number; durationMs: number; pausedMs: number }
export interface ScrollPlanEntry { deltaY: number; pauseMs: number }
export interface ClearanceWaitResult {
  cleared: boolean;
  reason: string;
  waitedMs: number;
  cookieNames: string[];
  status: string;
  title: string;
  finalUrl: string;
  handoffs?: number;
  clearance?: ClearanceDescription | null;
  challenge?: ChallengeStateSnapshot | null;
}
export interface TurnstileLocation {
  found: boolean;
  kind: "checkbox" | "iframe" | "container" | null;
  selector: string | null;
  box: { x: number; y: number; width: number; height: number } | null;
  point: MousePoint | null;
  /** False for a container that only wraps the widget: clicking it is not the challenge control. */
  interactive: boolean;
  /**
   * Which discovery path produced this record. `light-dom` is the cheap `querySelectorAll` path;
   * `frame-tree` found the widget through `page.frames()` (a widget mounted in a closed shadow root);
   * `cdp-pierce` found it through a pierced CDP document. `null` when nothing was found.
   */
  via: "light-dom" | "frame-tree" | "cdp-pierce" | null;
  /** The frame URL, for a `frame-tree` hit. */
  frameUrl?: string;
  /** The CDP node id, for a `cdp-pierce` hit. */
  nodeId?: number;
  reason?: string;
}
export interface TurnstileState {
  located: TurnstileLocation;
  stable: boolean;
  waitedMs: number;
  box: { x: number; y: number; width: number; height: number } | null;
}
export interface SolveTurnstileResult {
  attempted: boolean;
  clicked: boolean;
  cleared: boolean;
  steps: Array<Record<string, unknown>>;
  waitedMs: number;
  located: TurnstileLocation;
  result: ClearanceWaitResult | null;
  clickDelayMs?: number | null;
}

export function createRng(source?: RngSource): () => number;
export function bezierPath(from: MousePoint, to: MousePoint, options?: { steps?: number; rng?: RngSource; curvature?: number }): PathPoint[];
export function pointerDurationMs(from: MousePoint, to: MousePoint, options?: { rng?: RngSource }): number;
export function scrollPlan(totalDelta: number, options?: { rng?: RngSource; steps?: number }): ScrollPlanEntry[];
export function humanMouseMove(page: Page, to: MousePoint, options?: { from?: MousePoint; rng?: RngSource; steps?: number; settlePauseMs?: number }): Promise<MouseTrace>;
export function humanHoverJitter(page: Page, point: MousePoint, options?: { rng?: RngSource }): Promise<void>;
export function humanScroll(page: Page, options?: { deltaY?: number; rng?: RngSource; steps?: number }): Promise<{ bursts: ScrollPlanEntry[]; scrolled: number }>;
export function humanPause(rng?: RngSource, options?: { minMs?: number; maxMs?: number }): Promise<number>;
/** Randomised press-and-hold duration (8-15s by default). Pure per rng. */
export function holdDurationMs(options?: { minMs?: number; maxMs?: number; rng?: RngSource }): number;
/** One planned micro-movement while the button is held: sub-pixel-relative drift plus the pause after it. */
export interface MicroHoldStep {
  dx: number;
  dy: number;
  delayMs: number;
}
/** Plan the `pointermove` stream emitted during a press-and-hold, with a breathing rhythm. Pure. */
export function microHoldPlan(options?: {
  durationMs?: number;
  rng?: RngSource;
  maxDrift?: number;
  minGapMs?: number;
  maxGapMs?: number;
  breathPeriodMs?: number;
}): MicroHoldStep[];
/** Press and hold on `point` while streaming biological micro-movement, then release. */
export function pressAndHoldSustain(
  page: Page,
  point: MousePoint,
  options?: {
    durationMs?: number;
    rng?: RngSource;
    maxDrift?: number;
    minGapMs?: number;
    maxGapMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    approach?: (page: Page, point: MousePoint, options: { rng: RngSource }) => Promise<unknown>;
    onMove?: (step: MicroHoldStep, index: number) => void;
  }
): Promise<{ durationMs: number; plannedMs: number; moves: number }>;
export function isChallengeStatus(status: string): boolean;
export function waitForClearance(page: Page, options?: {
  url?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  requireCookie?: boolean;
  challengeAgeMs?: number;
  maxHandoffs?: number;
  handoffGraceMs?: number;
  handoffIdleMs?: number;
  response?: { status?: number | null; headers?: Record<string, string>; cfMitigated?: string | null; cfRay?: string | null } | null;
  onObservation?: (observation: ClearanceObservation) => void;
}): Promise<ClearanceWaitResult>;
export function locateTurnstile(page: Page, options?: { cdpPierce?: boolean }): Promise<TurnstileLocation>;
/**
 * Opt-in secondary discovery: walk a pierced CDP document for `iframe#cf-chl-widget-*` inside closed shadow
 * roots and resolve its box. Returns `null` (never throws) when CDP is unavailable or no widget is found.
 */
export function locateTurnstileViaCdpPierce(page: Page): Promise<TurnstileLocation | null>;
export function waitForStableWidget(page: Page, options?: { timeoutMs?: number; pollIntervalMs?: number; stableMs?: number }): Promise<TurnstileState>;
export function solveTurnstile(page: Page, options?: {
  url?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  requireCookie?: boolean;
  rng?: RngSource;
  challengeAgeMs?: number;
  maxHandoffs?: number;
  handoffGraceMs?: number;
  onObservation?: (observation: ClearanceObservation) => void;
}): Promise<SolveTurnstileResult>;

// ---------------------------------------------------------------- clearance diagnosis

/** How a browser cookie jar would carry `cf_clearance` to `url`. All fields are observational. */
export interface ClearanceCookieRecord {
  name: string;
  /** Length plus a short prefix; the credential itself is never copied out. */
  valueFingerprint: string | null;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string | null;
}

export interface ClearanceDescription {
  url: string;
  /** A `cf_clearance` cookie exists in the jar at all. */
  present: boolean;
  /** True when the browser would actually attach the cookie to this document request. */
  wouldSend: boolean;
  /** `would-send` | `absent` | `no-domain-match` | `path-mismatch` | `secure-context-mismatch` | `expired` | `unknown-target` */
  reason: string;
  cookie: ClearanceCookieRecord | null;
  cookies: ClearanceCookieRecord[];
  bundleCookie: boolean;
  expiresInMs: number | null;
}

export interface ChallengeStateSnapshot {
  href: string;
  title: string;
  readyState: string;
  visibility: string | null;
  focused: boolean | null;
  hasChallengeOpt: boolean;
  cType: string | null;
  cvId: string | null;
  cRay: string | null;
  cNounce: string | null;
  cITime: number | null;
  cZone: string | null;
  chlApiWidgetId: string | null;
  stageText: string | null;
  running: boolean;
  success: boolean;
  checkbox: { selector: string; box: { x: number; y: number; width: number; height: number } } | null;
  interactive: boolean;
  turnstileTokenLength: number;
  challengeScriptLoaded: boolean;
}

export interface ClearanceObservation {
  at: number;
  url: string;
  state: { status: string; title: string; finalUrl: string; clearance?: ClearanceDescription | null };
  challenge: ChallengeStateSnapshot | null;
  clearanceAgeMs: number | null;
  handoffs: number;
}

export interface ClearanceRechallengeReport {
  /** Independent attribution code: `clearance-rechallenge`. */
  code: string;
  /** `clearance` — the failure belongs to the post-clearance layer, not the widget. */
  attribution: string;
  status: string;
  url: string;
  /** The first (most specific) cause code. */
  primaryCause: string;
  causes: Array<{ code: string; detail: string }>;
  indicators: string[];
  evidence: string[];
  hint: string;
  /** What the page actually validated when it re-challenged. */
  validated: {
    response: { status: number | null; cfMitigated: string | null; cfRay: string | null };
    challenge: {
      type: string | null;
      cvId: string | null;
      cRay: string | null;
      cNounce: string | null;
      cITime: string | null;
      stage: string | null;
      stageText: string | null;
      interactive: boolean;
      turnstileTokenLength: number | null;
      challengeScriptLoaded: boolean;
    };
    clearance: {
      present: boolean;
      wouldSend: boolean;
      reason: string;
      domain: string | null;
      path: string | null;
      secure: boolean | null;
      httpOnly: boolean | null;
      sameSite: string | null;
      expiresInMs: number | null;
      ageMs: number | null;
      valueChanged: boolean | null;
      bundleCookie: boolean;
    };
    interaction: {
      clicked: boolean;
      interactive: boolean;
      clickDelayMs: number | null;
      pageFocused: boolean | null;
      pointerSteps: number | null;
      forcedNavigations: number | null;
      softReloads: number | null;
      pendingChallengeRequests: number | null;
    };
    navigation: { firstRay: string | null; currentRay: string | null; rayChanged: boolean; firstType: string | null; currentType: string | null; typeChanged: boolean };
  };
}

export const CLEARANCE_COOKIE: string;
export const CLEARANCE_BUNDLE_COOKIE: string;
export const CLEARANCE_RECHALLENGE_CODE: string;
export const CLEARANCE_ATTRIBUTION: string;
export const FINALIZE_GRACE_MS: number;
export const MIN_INTERACTION_DELAY_MS: number;
export const HANDOFF_IDLE_MS: number;
export const WIDGET_STABLE_MS: number;

/** Page-side challenge state reader source; the Python SDK vendors this exact string. */
export const CHALLENGE_STATE_SOURCE: string;
export function challengeStateScript(): string;
export function describeClearance(
  cookies: Array<{ name: string; value?: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expires?: number }> | null | undefined,
  url: string,
  options?: { now?: number }
): ClearanceDescription;
export function clearanceValueChanged(before: ClearanceDescription | null, after: ClearanceDescription | null): boolean;
export function challengeStageOf(state: ChallengeStateSnapshot | null | undefined): string | null;
export function readChallengeState(page: Page): Promise<ChallengeStateSnapshot | null>;
/**
 * True when a page title is one of Cloudflare's challenge titles. A real site can keep loading the
 * challenge script on its own pages, so the title — not the HTML heuristic — decides whether "interstitial"
 * means a challenge screen. Shared by `looksCleared()` and the attribution rules.
 */
export function looksLikeChallengeScreen(title: string | null | undefined): boolean;
export function attributeClearanceRechallenge(input: {
  status: string;
  url: string;
  /** Final page title; a non-challenge title makes this return null (not a re-challenge). */
  pageTitle?: string | null;
  clearance?: ClearanceDescription | null;
  issuedClearance?: ClearanceDescription | null;
  clearanceAgeMs?: number | null;
  response?: { status?: number | null; cfMitigated?: string | null; cfRay?: string | null } | null;
  challenge?: ChallengeStateSnapshot | null;
  firstChallenge?: ChallengeStateSnapshot | null;
  interaction?: Record<string, unknown> | null;
}): ClearanceRechallengeReport | null;

// ---------------------------------------------------------------- challenge preset

export type ChallengeLayer = "ok" | "challenge" | "fingerprint" | "tls" | "proxy" | "transport" | "other" | "unknown";

/** Headful + Xvfb + stealth + fingerprint + WebRTC policy; spread into launch options. */
export function challengePreset(overrides?: Partial<LaunchOptions>): LaunchContextOptions;

/** Which layer a diagnostic result is stuck at. */
export function challengeLayer(result: { status?: string } | null | undefined): ChallengeLayer;

export interface ChallengeResult {
  url: string;
  elapsedMs: number;
  warmup: { url: string; status: string; elapsedMs: number } | null;
  initial: { status: string; httpStatus: number | null; title: string; finalUrl: string; indicators: string[]; hint: string | null; error: string | null };
  challenge: {
    detected: boolean;
    attempted: boolean;
    clicked: boolean;
    cleared: boolean;
    waitedMs: number;
    reason: string | null;
    steps: Array<Record<string, unknown>>;
    layer?: ChallengeLayer | null;
    clickDelayMs?: number | null;
    interactive?: boolean;
    locatedKind?: string | null;
  };
  final: { status: string; httpStatus: number | null; title: string; finalUrl: string; indicators: string[]; hint: string | null; error: string | null; clearance?: ClearanceDescription | null };
  cleared: boolean;
  /**
   * True when the page is usable but the HTML heuristic still reports "interstitial" because the site
   * loads the challenge script on its own pages (e.g. nowsecure.nl). Not a rejection.
   */
  interstitialFalsePositive: boolean;
  clearanceCookies: Array<{ name: string; domain: string; expires: number }>;
  layer: ChallengeLayer;
  /** Present only when clearance was issued but the site still answered with a challenge. */
  rechallenge: ClearanceRechallengeReport | null;
  steps: Array<Record<string, unknown>>;
}

export function visitWithChallenge(
  page: Page,
  url: string,
  options?: {
    warmUp?: boolean;
    timeoutMs?: number;
    challengeTimeoutMs?: number;
    pollIntervalMs?: number;
    rng?: RngSource;
    expectClearance?: boolean;
    /** Passive quiet time before the first look at an interstitial (default 1500-2300ms). */
    settleMs?: number | null;
    /** Minimum age of the clearance before any hand-off reload is allowed (default 2500). */
    handoffGraceMs?: number;
  }
): Promise<ChallengeResult>;

export interface ClearanceReuseResult {
  profile: string;
  bound: boolean;
  /** `null` when neither exitIp nor userAgent was supplied: nothing was compared and nothing is purged. */
  matches: boolean | null;
  purged: boolean;
  purgedCookies?: number;
  reason: string;
}

export function reuseClearance(manager: ProfileManager, profileName: string, options?: { exitIp?: string; userAgent?: string; autoPurge?: boolean }): ClearanceReuseResult;
export function rememberClearance(manager: ProfileManager, profileName: string, options?: { exitIp?: string; userAgent?: string }): ClearanceBinding;
export function currentExitIp(page: Page, options?: { geoip?: { ip?: string } | null; timeoutMs?: number }): Promise<string | null>;

// Machine-facing agent protocol (headless-only).
export * from "./agent.js";
