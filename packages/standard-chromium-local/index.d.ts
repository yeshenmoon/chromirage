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
  proxy: string;
  protocol: string;
  reachable: boolean;
  latencyMs: number;
  error: string | null;
}

export interface ProxyErrorEvent {
  timestamp: string;
  kind: "connect" | "http" | "upgrade";
  target: string;
  proxy: string;
  code: string | null;
  statusCode: number | null;
  message: string;
  failoverTo: string | null;
}

export interface ProxyDiagnosticsSnapshot {
  httpUpstreams: string[];
  httpsUpstreams: string[];
  activeHttpUpstream: string | null;
  activeHttpsUpstream: string | null;
  failoverCount: number;
  errorCount: number;
  lastError: ProxyErrorEvent | null;
  recentErrors: ProxyErrorEvent[];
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
  /** Linux-only Xvfb virtual display launcher for headful mode without an existing X server. */
  xvfb?: XvfbOption;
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
  exitGeo(): ExitGeo | null;
};

export type ManagedBrowserContext = BrowserContext & {
  proxyDiagnostics(): ProxyDiagnosticsSnapshot | null;
  exitGeo(): ExitGeo | null;
  profileName?: string;
  profileDir?: string;
};

export type DiagnosticStatus =
  | "ok"
  | "interstitial"
  | "blocked"
  | "proxy_error"
  | "network_error"
  | "timeout";

export interface DiagnosePageOptions {
  timeoutMs?: number;
  settleMs?: number;
  pollIntervalMs?: number;
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  proxyDiagnostics?: ProxyDiagnosticsSnapshot | (() => ProxyDiagnosticsSnapshot | null) | null;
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
  indicators: string[];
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
}

export interface BrowserPoolOptions {
  maxConcurrent?: number;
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
  launch(name: string, overrides?: Omit<LaunchPersistentContextOptions, "userDataDir">): Promise<ManagedBrowserContext>;
  acquireLock(name: string): { pid: number; hostname: string; acquiredAt: string };
  releaseLock(name: string): boolean;
}

export const SUPPORTED_REGIONS: readonly string[];

export function resolveRegionSettings(region: string): RegionSettings;

export function lookupExitGeo(options?: GeoipOption): Promise<ExitGeo | null>;
export function clearGeoipCache(): void;

export function checkProxyHealth(options?: {
  proxy?: ProxyOption;
  proxyBypass?: string;
  timeoutMs?: number;
  failOnUnreachable?: boolean;
}): Promise<ProxyProbeResult[]>;

export function createProxyRouter(options: ProxyRouterOptions): ProxyRouter;

export function validateProfileName(name: string): string;
export function createProfileManager(options?: ProfileManagerOptions): ProfileManager;

export function classifyPageObservation(input?: {
  httpStatus?: number | null;
  headers?: Record<string, string>;
  title?: string;
  htmlSnippet?: string;
  finalUrl?: string;
  errorMessage?: string | null;
  proxyDiagnostics?: ProxyDiagnosticsSnapshot | null;
}): { status: DiagnosticStatus; indicators: string[] };

export function diagnosePage(page: Page, url: string, options?: DiagnosePageOptions): Promise<PageDiagnosticResult>;

export function getProcessTreeRssMB(rootPid: number): number | null;
export function killProcessTree(rootPid: number, options?: { force?: boolean }): number;
export function createBrowserPool(options?: BrowserPoolOptions): BrowserPool;

export function launch(options?: LaunchOptions): Promise<ManagedBrowser>;
export function launchContext(options?: LaunchContextOptions): Promise<ManagedBrowserContext>;
export function launchPersistentContext(options: LaunchPersistentContextOptions): Promise<ManagedBrowserContext>;
