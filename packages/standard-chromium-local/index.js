import { createHash, randomBytes } from "node:crypto";
import { chromium } from "playwright";
import {
  ProxyUnreachableError,
  activateProxyPlan,
  checkProxyHealth,
  resolveProxyPlan,
  validateHealthCheckOption,
} from "./proxy.js";
import {
  SUPPORTED_REGIONS,
  headfulPreset,
  mergeHeaders,
  resolveRegionSettings,
  startXvfbSession,
  validateExtraHTTPHeaders,
  validateXvfbOption,
} from "./runtime.js";

import { classifyPageObservation, diagnosePage } from "./diagnostics.js";
import { clearGeoipCache, lookupExitGeo, validateGeoipOption } from "./geoip.js";
import { createProxyRouter } from "./proxy-router.js";
import { chromiumTrustArgs, describeCaTrust, loadCaCertificates } from "./tls-trust.js";
import { chromiumWebrtcArgs, resolveWebrtcPolicy } from "./webrtc.js";
import {
  buildFingerprintScript,
  resolveFingerprint,
  resolveFingerprintOption,
  summarizeFingerprint,
  userAgentFor,
} from "./fingerprint.js";
import { buildStealthScript, resolveStealthOption } from "./stealth.js";
import {
  buildCdpGuardScript,
  describeCdpGuard,
  resolveCdpGuardOption,
  withCdpGuardArgs,
} from "./cdp-guard.js";
import {
  ProfileLockedError,
  createProfileManager as createProfileManagerBase,
  validateProfileName,
} from "./profiles.js";
import {
  createBrowserPool as createBrowserPoolBase,
  getProcessTreeRssMB,
  killProcessTree,
} from "./pool.js";

export function createBrowserPool(options = {}) {
  return createBrowserPoolBase({ launcher: launch, ...options });
}

export function createProfileManager(options = {}) {
  return createProfileManagerBase({
    launcher: (userDataDir, opts = {}) => launchPersistentContext({ ...opts, userDataDir }),
    ...options,
  });
}

export {
  ProfileLockedError,
  ProxyUnreachableError,
  SUPPORTED_REGIONS,
  checkProxyHealth,
  classifyPageObservation,
  clearGeoipCache,
  createProxyRouter,
  diagnosePage,
  getProcessTreeRssMB,
  headfulPreset,
  killProcessTree,
  loadCaCertificates,
  lookupExitGeo,
  resolveRegionSettings,
  resolveWebrtcPolicy,
  validateProfileName,
};

// Stealth / fingerprint / behaviour surface (opt-in).
export {
  FINGERPRINT_VERSION,
  buildFingerprintScript,
  deriveFingerprint,
  fingerprintFilePath,
  loadFingerprint,
  resolveFingerprintOption,
  saveFingerprint,
  seedForProfile,
  summarizeFingerprint,
  userAgentFor,
} from "./fingerprint.js";
export { buildStealthScript, notificationPermissionFrom, resolveStealthOption } from "./stealth.js";
export {
  CDP_GUARD_ARG,
  buildCdpGuardScript,
  cdpGuardLaunchArgs,
  describeCdpGuard,
  resolveCdpGuardOption,
} from "./cdp-guard.js";
export { SHIELD_VENDORS, classifyShield, isRetryableShield, isShielded } from "./shields.js";
export {
  DEFAULT_SHIELD_POLL_MS,
  DEFAULT_SHIELD_TIMEOUT_MS,
  actionsForShield,
  clickPoint,
  dragSlider,
  entropyPlan,
  mouseEntropy,
  pressAndHold,
  readShieldObservation,
  settleShield,
  sliderDragPath,
} from "./shield-wait.js";
export {
  FINGERPRINT_COHERENCE_SOURCE,
  FINGERPRINT_SNAPSHOT_SOURCE,
  assertFingerprintCoherence,
  collectPageSnapshot,
  REGION_TIMEZONES,
} from "./consistency.js";
export {
  bezierPath,
  createRng,
  humanHoverJitter,
  humanMouseMove,
  humanPause,
  humanScroll,
  isChallengeStatus,
  locateTurnstile,
  pointerDurationMs,
  scrollPlan,
  solveTurnstile,
  waitForClearance,
  waitForStableWidget,
} from "./behavior.js";
export {
  CHALLENGE_STATE_SOURCE,
  CLEARANCE_ATTRIBUTION,
  CLEARANCE_BUNDLE_COOKIE,
  CLEARANCE_COOKIE,
  CLEARANCE_RECHALLENGE_CODE,
  FINALIZE_GRACE_MS,
  HANDOFF_IDLE_MS,
  MIN_INTERACTION_DELAY_MS,
  WIDGET_STABLE_MS,
  attributeClearanceRechallenge,
  challengeStageOf,
  challengeStateScript,
  clearanceValueChanged,
  describeClearance,
  looksLikeChallengeScreen,
  readChallengeState,
} from "./clearance.js";
export {
  challengeLayer,
  challengePreset,
  currentExitIp,
  rememberClearance,
  reuseClearance,
  visitWithChallenge,
} from "./challenge.js";

const launchKeys = [
  "headless",
  "timeout",
  "slowMo",
  "downloadsPath",
  "locale",
  "timezone",
  "timezoneId",
  "region",
  "geoip",
  "viewport",
  "colorScheme",
  "userAgent",
  "geolocation",
  "permissions",
  "deviceScaleFactor",
  "isMobile",
  "hasTouch",
  "extraHTTPHeaders",
  "ignoreHTTPSErrors",
  "recordHarPath",
  "proxy",
  "proxyBypass",
  "proxyHealthCheck",
  "onProxyError",
  "caCertPath",
  "xvfb",
  "webrtcLeakPrevention",
  "stealth",
  "fingerprint",
  "cdpGuard",
];
const contextKeys = [...launchKeys, "contextOptions"];
const persistentKeys = [...contextKeys, "userDataDir"];
const persistentSettings = [
  "locale",
  "timezoneId",
  "viewport",
  "colorScheme",
  "userAgent",
  "geolocation",
  "permissions",
  "deviceScaleFactor",
  "isMobile",
  "hasTouch",
  "extraHTTPHeaders",
  "acceptDownloads",
  "ignoreHTTPSErrors",
  "recordHar",
  "proxy",
];
const temporarySettings = [...persistentSettings, "storageState"];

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

function browserOptions({ headless, timeout, slowMo, downloadsPath, xvfb }) {
  if (headless !== undefined && typeof headless !== "boolean") {
    throw new TypeError("headless must be a boolean");
  }
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
    throw new TypeError("timeout must be a finite, nonnegative number in milliseconds");
  }
  if (slowMo !== undefined && (typeof slowMo !== "number" || !Number.isFinite(slowMo) || slowMo < 0)) {
    throw new TypeError("slowMo must be a finite, nonnegative number in milliseconds");
  }
  if (downloadsPath !== undefined && (typeof downloadsPath !== "string" || !downloadsPath.trim())) {
    throw new TypeError("downloadsPath must be a non-empty string");
  }
  const explicitXvfb = xvfb === true || (typeof xvfb === "object" && xvfb !== null && !Array.isArray(xvfb));
  const effectiveHeadless = headless !== undefined ? headless : (explicitXvfb ? false : undefined);
  const xvfbConfig = validateXvfbOption(xvfb, { headless: effectiveHeadless ?? true });
  const launchOpts = { channel: "chromium", headless: effectiveHeadless, timeout };
  if (slowMo !== undefined) launchOpts.slowMo = slowMo;
  if (downloadsPath !== undefined) launchOpts.downloadsPath = downloadsPath;
  return {
    launchOpts,
    xvfbConfig,
  };
}

function mergeLaunchParams(launchOpts, launchPatch, envPatch) {
  const merged = { ...launchOpts, ...launchPatch, ...envPatch };
  if (launchOpts.args || launchPatch.args) {
    merged.args = [...(launchOpts.args || []), ...(launchPatch.args || [])];
  }
  return merged;
}

function validateGeolocation(geo) {
  if (geo === undefined) return;
  if (!geo || typeof geo !== "object" || Array.isArray(geo)) {
    throw new TypeError("geolocation must be an object with latitude and longitude");
  }
  if (typeof geo.latitude !== "number" || !Number.isFinite(geo.latitude) || geo.latitude < -90 || geo.latitude > 90) {
    throw new TypeError("geolocation.latitude must be a finite number between -90 and 90");
  }
  if (typeof geo.longitude !== "number" || !Number.isFinite(geo.longitude) || geo.longitude < -180 || geo.longitude > 180) {
    throw new TypeError("geolocation.longitude must be a finite number between -180 and 180");
  }
  if (geo.accuracy !== undefined && (typeof geo.accuracy !== "number" || !Number.isFinite(geo.accuracy) || geo.accuracy < 0)) {
    throw new TypeError("geolocation.accuracy must be a non-negative finite number");
  }
}

function contextOptions(options, supportedSettings) {
  const nested = options.contextOptions === undefined ? {} : options.contextOptions;
  checkKeys(nested, supportedSettings, "contextOptions");
  const regionDefaults = resolveRegionSettings(options.region);
  const settings = { ...nested };
  if (settings.extraHTTPHeaders !== undefined) {
    settings.extraHTTPHeaders = validateExtraHTTPHeaders(settings.extraHTTPHeaders, "contextOptions.extraHTTPHeaders");
  }
  if (regionDefaults) {
    if (settings.locale === undefined) settings.locale = regionDefaults.locale;
    if (settings.timezoneId === undefined) settings.timezoneId = regionDefaults.timezoneId;
    settings.extraHTTPHeaders = mergeHeaders(regionDefaults.extraHTTPHeaders, settings.extraHTTPHeaders);
  }
  for (const key of [
    "locale",
    "timezoneId",
    "colorScheme",
    "viewport",
    "ignoreHTTPSErrors",
    "userAgent",
    "geolocation",
    "permissions",
    "deviceScaleFactor",
    "isMobile",
    "hasTouch",
  ]) {
    if (options[key] !== undefined) settings[key] = options[key];
  }
  if (options.timezone !== undefined) settings.timezoneId = options.timezone;
  if (options.recordHarPath !== undefined) {
    if (typeof options.recordHarPath !== "string" || !options.recordHarPath.trim()) {
      throw new TypeError("recordHarPath must be a non-empty file path string");
    }
    settings.recordHar = { path: options.recordHarPath };
  }
  if (options.extraHTTPHeaders !== undefined) {
    const topHeaders = validateExtraHTTPHeaders(options.extraHTTPHeaders, "extraHTTPHeaders");
    settings.extraHTTPHeaders = mergeHeaders(settings.extraHTTPHeaders, topHeaders);
  }
  if (settings.ignoreHTTPSErrors !== undefined && typeof settings.ignoreHTTPSErrors !== "boolean") {
    throw new TypeError("ignoreHTTPSErrors must be a boolean");
  }
  if (settings.userAgent !== undefined && (typeof settings.userAgent !== "string" || !settings.userAgent.trim())) {
    throw new TypeError("userAgent must be a non-empty string");
  }
  if (settings.deviceScaleFactor !== undefined && (typeof settings.deviceScaleFactor !== "number" || !Number.isFinite(settings.deviceScaleFactor) || settings.deviceScaleFactor <= 0)) {
    throw new TypeError("deviceScaleFactor must be a positive finite number");
  }
  if (settings.isMobile !== undefined && typeof settings.isMobile !== "boolean") {
    throw new TypeError("isMobile must be a boolean");
  }
  if (settings.hasTouch !== undefined && typeof settings.hasTouch !== "boolean") {
    throw new TypeError("hasTouch must be a boolean");
  }
  if (settings.permissions !== undefined && (!Array.isArray(settings.permissions) || !settings.permissions.every(p => typeof p === "string" && p.length > 0))) {
    throw new TypeError("permissions must be an array of non-empty strings");
  }
  validateGeolocation(settings.geolocation);
  const { viewport } = settings;
  if (viewport !== undefined && viewport !== null) {
    checkKeys(viewport, ["width", "height"], "viewport");
    for (const dimension of ["width", "height"]) {
      if (!Number.isInteger(viewport[dimension]) || viewport[dimension] <= 0) {
        throw new TypeError(`viewport.${dimension} must be a positive integer`);
      }
    }
  }
  return settings;
}

function applyGeoipDefaults(settings, geo, geoipConfig) {
  if (!geo) return;
  if (settings.locale === undefined && geo.locale) settings.locale = geo.locale;
  if (settings.timezoneId === undefined && geo.timezoneId) settings.timezoneId = geo.timezoneId;
  if (geo.extraHTTPHeaders && Object.keys(geo.extraHTTPHeaders).length > 0) {
    settings.extraHTTPHeaders = mergeHeaders(geo.extraHTTPHeaders, settings.extraHTTPHeaders);
  }
  if (
    geoipConfig?.setGeolocation &&
    settings.geolocation === undefined &&
    typeof geo.latitude === "number" &&
    typeof geo.longitude === "number"
  ) {
    settings.geolocation = { latitude: geo.latitude, longitude: geo.longitude };
  }
}

function attachExitGeo(target, geo) {
  if (!target || typeof target !== "object") return;
  target.exitGeo = () => (geo ? { ...geo, extraHTTPHeaders: { ...(geo.extraHTTPHeaders || {}) } } : null);
}

function proxyCacheKey(bridge, proxyPlan) {
  const diag = bridge ? bridge.getDiagnostics() : null;
  if (diag?.activeHttpsUpstream || diag?.activeHttpUpstream) {
    return diag.activeHttpsUpstream || diag.activeHttpUpstream;
  }
  return proxyPlan?.mode || "direct";
}

function withDefaults(defaults, overrides) {
  if (overrides === undefined) return { ...defaults };
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    const merged = { ...defaults, ...overrides };
    if (defaults.extraHTTPHeaders && overrides.extraHTTPHeaders) {
      merged.extraHTTPHeaders = mergeHeaders(defaults.extraHTTPHeaders, overrides.extraHTTPHeaders);
    }
    return merged;
  }
  return overrides;
}

function attachResourceCleanup(target, resources) {
  const valid = resources.filter(Boolean);
  if (!valid.length || !target || typeof target.close !== "function") return;
  const closeTarget = target.close.bind(target);
  let closing;
  const releaseAll = async () => {
    await Promise.all(valid.map(item => item.close().catch(() => {})));
  };
  target.on?.("close", () => {
    releaseAll().catch(() => {});
  });
  target.close = (...args) => {
    closing ??= (async () => {
      try {
        await closeTarget(...args);
      } finally {
        await releaseAll();
      }
    })();
    return closing;
  };
}

function attachBridgeClose(target, bridge, childBridges) {
  if (!bridge || !target || typeof target.close !== "function") return;
  const closeTarget = target.close.bind(target);
  let closing;
  const releaseBridge = async () => {
    childBridges?.delete(bridge);
    await bridge.close();
  };
  target.on?.("close", () => {
    releaseBridge().catch(() => {});
  });
  target.close = (...args) => {
    closing ??= (async () => {
      try {
        await closeTarget(...args);
      } finally {
        await releaseBridge();
      }
    })();
    return closing;
  };
}

function validateProxyCallbacks(options) {
  validateHealthCheckOption(options.proxyHealthCheck);
  if (options.onProxyError !== undefined && typeof options.onProxyError !== "function") {
    throw new TypeError("onProxyError must be a function");
  }
}

function attachProxyDiagnostics(target, bridge) {
  if (!target || typeof target !== "object") return;
  target.proxyDiagnostics = () => (bridge ? bridge.getDiagnostics() : null);
  target.proxyProbe = (probeOptions = {}) => (bridge ? bridge.probeUpstreams(probeOptions) : Promise.resolve(null));
}

function attachCaTrust(target, caTrust) {
  if (!target || typeof target !== "object") return;
  target.caTrust = () => describeCaTrust(caTrust);
}

function resolveCaTrust(options) {
  if (options.caCertPath === undefined) return null;
  return loadCaCertificates(options.caCertPath, "caCertPath");
}

// ---------------------------------------------------------------- stealth / fingerprint wiring

function acceptLanguageOf(headers) {
  if (!headers || typeof headers !== "object") return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "accept-language") return String(value);
  }
  return undefined;
}

function deHeadlessUserAgent(userAgent) {
  return typeof userAgent === "string" ? userAgent.replace(/HeadlessChrome/g, "Chrome") : userAgent;
}

function hostOf(platform) {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

function userAgentMetadataFor(userAgent, host) {
  const major = (/Chrome\/(\d+)/.exec(String(userAgent || "")) || [null, "159"])[1];
  return {
    brands: [
      ["Chromium", major],
      ["Google Chrome", major],
      ["Not_A Brand", "99"],
    ],
    platform: host === "darwin" ? "macOS" : host === "win32" ? "Windows" : "Linux",
    platformVersion: host === "darwin" ? "14.5.0" : host === "win32" ? "10.0.0" : "6.5.0",
    mobile: false,
    architecture: host === "darwin" ? "arm" : "x86",
    bitness: "64",
    uaFullVersion: major + ".0.0.0",
  };
}

function acceptLanguageString(tags) {
  return (tags || [])
    .map((tag, index) => (index === 0 ? tag : tag + ";q=" + (1 - 0.1 * index).toFixed(1)))
    .join(",");
}

function applyFingerprintSettings(settings, fingerprint) {
  if (!fingerprint) return;
  if (settings.viewport === undefined || settings.viewport === null) settings.viewport = { ...fingerprint.viewport };
  if (settings.deviceScaleFactor === undefined) settings.deviceScaleFactor = fingerprint.screen.devicePixelRatio;
  if (settings.userAgent === undefined) settings.userAgent = fingerprint.userAgent;
  // The time zone, locale and Accept-Language always describe the same identity as the rest of the
  // fingerprint; an explicit option, region preset or geoip lookup still wins because it is already set.
  if (settings.locale === undefined && fingerprint.locale) settings.locale = fingerprint.locale;
  if (settings.timezoneId === undefined && fingerprint.timezoneId) settings.timezoneId = fingerprint.timezoneId;
  if (acceptLanguageOf(settings.extraHTTPHeaders) === undefined) {
    settings.extraHTTPHeaders = {
      ...(settings.extraHTTPHeaders || {}),
      "Accept-Language": acceptLanguageString(fingerprint.languages),
    };
  }
}

/**
 * Resolve the page identity for one launch: optional stealth layers, optional per-profile fingerprint,
 * and the User-Agent / viewport / deviceScaleFactor that follow from them. Mutates settings once, then
 * compiles the init scripts the context must install before the first page script runs.
 */
function navigatorPlatformFor(host) {
  if (host === "darwin") return "MacIntel";
  if (host === "win32") return "Win32";
  return "Linux x86_64";
}

function languagesForWorker(settings) {
  const header = acceptLanguageOf(settings.extraHTTPHeaders);
  const tags = [];
  if (header) {
    for (const part of header.split(",")) {
      const tag = part.split(";")[0].trim();
      if (tag && !tags.includes(tag)) tags.push(tag);
    }
  }
  if (settings.locale && !tags.includes(settings.locale)) tags.unshift(settings.locale);
  if (tags.length === 0) return null;
  const primary = tags[0].split(/[-_]/)[0];
  if (primary && !tags.includes(primary)) tags.push(primary);
  if (!tags.includes("en") && primary !== "en") tags.push("en");
  return tags.slice(0, 4);
}

function preparePageIdentity({ settings, stealthOption, fingerprintOption, userDataDir, headless, cdpGuardOption = null }) {
  const host = hostOf(process.platform);
  // When the binary switch hides navigator.webdriver, do not also install the page-side accessor:
  // a JS accessor is a fingerprintable lie (CreepJS reports `lieProps["Navigator.webdriver"]`), while
  // the binary switch leaves the native getter in place. An explicit webdriver layer still wins when
  // the caller disabled the binary half of the guard.
  if (cdpGuardOption?.binaryWebdriver && stealthOption) {
    stealthOption = { ...stealthOption, settings: { ...stealthOption.settings, webdriver: false } };
  }
  let fingerprint = null;
  if (fingerprintOption) {
    fingerprint = resolveFingerprint({
      userDataDir,
      option: fingerprintOption,
      platform: host,
      locale: settings.locale,
      timezoneId: settings.timezoneId,
      acceptLanguage: acceptLanguageOf(settings.extraHTTPHeaders),
      userAgent: settings.userAgent,
    });
    applyFingerprintSettings(settings, fingerprint.fingerprint);
  } else if (stealthOption && settings.userAgent === undefined) {
    settings.userAgent = userAgentFor({ platform: host });
  }
  if (stealthOption && settings.userAgent !== undefined) {
    settings.userAgent = deHeadlessUserAgent(settings.userAgent);
  }
  const userAgentData = fingerprint
    ? fingerprint.fingerprint.uaData
    : stealthOption
      ? userAgentMetadataFor(settings.userAgent, host)
      : null;
  const record = fingerprint ? fingerprint.fingerprint : null;
  // Without a fingerprint record, derive the media-device seed from the profile directory so two
  // profiles never share one device identity; ephemeral contexts get a fresh random seed.
  let deviceSeed;
  if (record) {
    deviceSeed = record.canvasSeed;
  } else if (userDataDir) {
    deviceSeed = parseInt(createHash("sha256").update("device:" + userDataDir).digest("hex").slice(0, 8), 16) >>> 0;
  } else {
    deviceSeed = randomBytes(4).readUInt32BE(0) >>> 0;
  }
  const scripts = [];
  const stealthScript = buildStealthScript(stealthOption, {
    permissions: settings.permissions,
    userAgentData,
    headless: headless !== false,
    hardwareConcurrency: record ? record.hardwareConcurrency : undefined,
    deviceMemory: record ? record.deviceMemory : 8,
    deviceSeed,
    platform: record ? record.platform : navigatorPlatformFor(host),
    languages: record ? record.languages : languagesForWorker(settings),
    userAgent: settings.userAgent,
    webgl: record ? record.webgl : null,
  });
  if (stealthScript) scripts.push(stealthScript);
  const fingerprintScript = buildFingerprintScript(fingerprint ? fingerprint.fingerprint : null);
  if (fingerprintScript) scripts.push(fingerprintScript);
  // Last, so the console wrapper also covers errors raised by the script above.
  const cdpGuardScript = buildCdpGuardScript(cdpGuardOption);
  if (cdpGuardScript) scripts.push(cdpGuardScript);
  // Playwright sets the page User-Agent through CDP, which does not reach ServiceWorker / SharedWorker
  // scopes. Chromium's own --user-agent switch does, so carry the same identity at the binary level.
  // This is a launch switch, not a JS patch: worker `navigator.userAgent` stays self-consistent without
  // touching `WorkerNavigator.prototype`.
  const launchArgs = typeof settings.userAgent === "string" ? ["--user-agent=" + settings.userAgent] : [];
  return { scripts, stealth: stealthOption, fingerprint, cdpGuard: cdpGuardOption, launchArgs, webrtcPolicy: null };
}

async function installInitScripts(context, prepared) {
  if (!context || typeof context.addInitScript !== "function" || !prepared || !prepared.scripts.length) return;
  for (const script of prepared.scripts) {
    try {
      await context.addInitScript(script);
    } catch {
      // A context that is already closed needs no scripts.
    }
  }
}

function attachPageIdentity(target, prepared) {
  if (!target || typeof target !== "object" || !prepared) return;
  if (prepared.stealth) {
    target.stealthInfo = () => ({
      enabled: true,
      settings: { ...prepared.stealth.settings },
      plugins: [...prepared.stealth.plugins],
      webrtcPolicy: prepared.webrtcPolicy ?? null,
    });
  }
  if (prepared.fingerprint) {
    target.fingerprintInfo = () => summarizeFingerprint(prepared.fingerprint.fingerprint);
  }
  if (prepared.cdpGuard) {
    target.cdpGuardInfo = () => describeCdpGuard(prepared.cdpGuard);
  }
}

/**
 * Under a proxy the page-level candidate filter alone is not enough: also switch on Chromium's own
 * "no non-proxied UDP" policy so ICE never leaves around the tunnel. An explicit option always wins.
 */
function autoWebrtcPolicy(explicitPolicy, stealthOption, proxyActive, explicitOff = false) {
  if (explicitPolicy) return explicitPolicy;
  // An explicit `webrtcLeakPrevention: false` must beat the proxy-driven automatic policy; only an
  // absent option (undefined) lets the automatic switch engage.
  if (explicitOff) return null;
  const stealthWebrtc = stealthOption && stealthOption.settings.webrtc !== false;
  return proxyActive && stealthWebrtc ? "disable_non_proxied_udp" : null;
}

/**
 * When fingerprint is enabled under a proxy and the caller did not pin `region` (nor explicitly
 * disable `geoip`), align timezoneId, locale and Accept-Language from the proxy exit's GeoIP lookup
 * so the profile never falls back to a seed-picked timezone that disagrees with the exit.
 */
function autoGeoipConfig(explicitConfig, fingerprintOption, region, proxyActive, explicitOff = false) {
  if (explicitConfig) return explicitConfig;
  if (explicitOff) return null;
  if (!fingerprintOption || !proxyActive || region !== undefined) return null;
  return validateGeoipOption({ strict: false });
}

function withTrustArgs(launchPatch, caTrust, webrtcPolicy = null) {
  const injected = [...chromiumTrustArgs(caTrust), ...chromiumWebrtcArgs(webrtcPolicy)];
  if (!injected.length) return launchPatch;
  return { ...launchPatch, args: [...(launchPatch.args || []), ...injected] };
}

export async function launch(options = {}) {
  checkKeys(options, launchKeys, "launch");
  const { launchOpts, xvfbConfig } = browserOptions(options);
  const defaults = contextOptions(options, []);
  const explicitGeoipConfig = validateGeoipOption(options.geoip);
  validateProxyCallbacks(options);
  const explicitWebrtcPolicy = resolveWebrtcPolicy(options.webrtcLeakPrevention);
  const caTrust = resolveCaTrust(options);
  const stealthOption = resolveStealthOption(options.stealth);
  const fingerprintOption = resolveFingerprintOption(options.fingerprint);
  const cdpGuardOption = resolveCdpGuardOption(options.cdpGuard);
  const proxyPlan = resolveProxyPlan(options.proxy, options.proxyBypass);
  const { launchPatch: proxyLaunchPatch, bridge } = await activateProxyPlan(proxyPlan, {
    healthCheck: options.proxyHealthCheck,
    onProxyError: options.onProxyError,
    caTrust,
  });
  const geoipConfig = autoGeoipConfig(
    explicitGeoipConfig,
    fingerprintOption,
    options.region,
    Boolean(bridge),
    options.geoip === false
  );
  const webrtcPolicy = autoWebrtcPolicy(explicitWebrtcPolicy, stealthOption, Boolean(bridge), options.webrtcLeakPrevention === false);
  const launchPatch = withCdpGuardArgs(withTrustArgs(proxyLaunchPatch, caTrust, webrtcPolicy), cdpGuardOption);

  let xvfbSession = null;
  let exitGeo = null;
  let browser;
  let prepared = null;
  try {
    if (geoipConfig) {
      exitGeo = await lookupExitGeo(geoipConfig, { bridge, cacheKey: proxyCacheKey(bridge, proxyPlan), caTrust });
      applyGeoipDefaults(defaults, exitGeo, geoipConfig);
    }
    prepared = preparePageIdentity({
      settings: defaults,
      stealthOption,
      fingerprintOption,
      userDataDir: null,
      headless: xvfbConfig ? false : launchOpts.headless !== false,
      cdpGuardOption,
    });
    prepared.webrtcPolicy = webrtcPolicy;
    if (xvfbConfig) {
      xvfbSession = await startXvfbSession(xvfbConfig);
    }
    const envPatch = xvfbSession ? { env: { ...process.env, DISPLAY: xvfbSession.display } } : {};
    const identityPatch = prepared.launchArgs?.length
      ? { ...launchPatch, args: [...(launchPatch.args || []), ...prepared.launchArgs] }
      : launchPatch;
    browser = await chromium.launch(mergeLaunchParams(launchOpts, identityPatch, envPatch));
  } catch (error) {
    await xvfbSession?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    throw error;
  }

  attachProxyDiagnostics(browser, bridge);
  attachExitGeo(browser, exitGeo);
  attachCaTrust(browser, caTrust);
  attachPageIdentity(browser, prepared);

  const childBridges = new Set();
  const cleanupResources = async () => {
    const bridges = [...childBridges];
    childBridges.clear();
    if (bridge) bridges.push(bridge);
    await Promise.all([
      ...bridges.map(item => item.close().catch(() => {})),
      xvfbSession ? xvfbSession.close().catch(() => {}) : Promise.resolve(),
    ]);
  };

  browser.on?.("disconnected", () => {
    cleanupResources().catch(() => {});
  });

  const closeBrowser = browser.close.bind(browser);
  let browserClosing;
  browser.close = (...args) => {
    browserClosing ??= (async () => {
      try {
        await closeBrowser(...args);
      } finally {
        await cleanupResources();
      }
    })();
    return browserClosing;
  };

  const hasDefaults = Object.keys(defaults).length > 0;
  const rawNewContext = browser.newContext?.bind(browser);
  const rawNewPage = browser.newPage?.bind(browser);

  const wrapCreator = rawCreate => async (overrides, ...rest) => {
    const hasCustomProxy =
      overrides &&
      typeof overrides === "object" &&
      !Array.isArray(overrides) &&
      Object.hasOwn(overrides, "proxy") &&
      overrides.proxy !== undefined;

    if (!hasCustomProxy) {
      let plain;
      if (!hasDefaults && overrides === undefined && rest.length === 0) {
        plain = await rawCreate();
      } else {
        const nextOverrides = hasDefaults ? withDefaults(defaults, overrides) : overrides;
        plain = await rawCreate(nextOverrides, ...rest);
      }
      const plainContext = typeof plain?.context === "function" ? plain.context() : plain;
      await installInitScripts(plainContext, prepared);
      if (bridge && plainContext && typeof plainContext === "object") {
        if (!plainContext.proxyDiagnostics) attachProxyDiagnostics(plainContext, bridge);
        if (caTrust && !plainContext.caTrust) attachCaTrust(plainContext, caTrust);
      } else if (caTrust && plainContext && typeof plainContext === "object" && !plainContext.caTrust) {
        attachCaTrust(plainContext, caTrust);
      }
      return plain;
    }

    const ctxPlan = resolveProxyPlan(overrides.proxy, undefined, { allowEnv: false, label: "proxy" });
    const { contextProxy, bridge: ctxBridge } = await activateProxyPlan(ctxPlan, {
      forContext: true,
      healthCheck: options.proxyHealthCheck,
      onProxyError: options.onProxyError,
      caTrust,
    });
    if (ctxBridge) childBridges.add(ctxBridge);
    const merged = hasDefaults ? withDefaults(defaults, overrides) : { ...overrides };
    if (contextProxy !== undefined) {
      merged.proxy = contextProxy;
    } else {
      delete merged.proxy;
    }

    try {
      const created = await rawCreate(merged, ...rest);
      await installInitScripts(typeof created?.context === "function" ? created.context() : created, prepared);
      if (ctxBridge) {
        attachBridgeClose(created, ctxBridge, childBridges);
        attachProxyDiagnostics(created, ctxBridge);
        const createdContext = typeof created?.context === "function" ? created.context() : null;
        if (createdContext && typeof createdContext === "object") attachProxyDiagnostics(createdContext, ctxBridge);
      }
      if (caTrust) {
        attachCaTrust(created, caTrust);
        const createdContext = typeof created?.context === "function" ? created.context() : null;
        if (createdContext && typeof createdContext === "object") attachCaTrust(createdContext, caTrust);
      }
      return created;
    } catch (error) {
      if (ctxBridge) {
        childBridges.delete(ctxBridge);
        await ctxBridge.close().catch(() => {});
      }
      throw error;
    }
  };

  if (rawNewContext) browser.newContext = wrapCreator(rawNewContext);
  if (rawNewPage) browser.newPage = wrapCreator(rawNewPage);
  return browser;
}

export async function launchContext(options = {}) {
  checkKeys(options, contextKeys, "launchContext");
  const { launchOpts, xvfbConfig } = browserOptions(options);
  const parsedSettings = contextOptions(options, temporarySettings);
  const stealthOption = resolveStealthOption(options.stealth);
  const fingerprintOption = resolveFingerprintOption(options.fingerprint);
  const cdpGuardOption = resolveCdpGuardOption(options.cdpGuard);
  const needsDefaultViewport =
    parsedSettings.viewport === undefined &&
    (parsedSettings.deviceScaleFactor !== undefined || parsedSettings.isMobile !== undefined);
  const settings = needsDefaultViewport ? parsedSettings : { viewport: null, ...parsedSettings };
  const explicitGeoipConfig = validateGeoipOption(options.geoip);
  validateProxyCallbacks(options);
  const nestedProxy = settings.proxy;
  delete settings.proxy;
  if (nestedProxy !== undefined) {
    resolveProxyPlan(nestedProxy, undefined, { allowEnv: false, label: "contextOptions.proxy" });
  }
  const effectiveProxy = options.proxy !== undefined ? options.proxy : nestedProxy;
  const explicitWebrtcPolicy = resolveWebrtcPolicy(options.webrtcLeakPrevention);
  const caTrust = resolveCaTrust(options);
  const proxyPlan = resolveProxyPlan(effectiveProxy, options.proxyBypass);
  const { launchPatch: proxyLaunchPatch, bridge } = await activateProxyPlan(proxyPlan, {
    healthCheck: options.proxyHealthCheck,
    onProxyError: options.onProxyError,
    caTrust,
  });
  const geoipConfig = autoGeoipConfig(
    explicitGeoipConfig,
    fingerprintOption,
    options.region,
    Boolean(bridge),
    options.geoip === false
  );
  const webrtcPolicy = autoWebrtcPolicy(explicitWebrtcPolicy, stealthOption, Boolean(bridge), options.webrtcLeakPrevention === false);
  const launchPatch = withCdpGuardArgs(withTrustArgs(proxyLaunchPatch, caTrust, webrtcPolicy), cdpGuardOption);

  let xvfbSession = null;
  let exitGeo = null;
  let browser;
  let prepared = null;
  const closeSidecars = () =>
    Promise.all([
      bridge ? bridge.close().catch(() => {}) : Promise.resolve(),
      xvfbSession ? xvfbSession.close().catch(() => {}) : Promise.resolve(),
    ]);
  try {
    if (geoipConfig) {
      exitGeo = await lookupExitGeo(geoipConfig, { bridge, cacheKey: proxyCacheKey(bridge, proxyPlan), caTrust });
      applyGeoipDefaults(settings, exitGeo, geoipConfig);
    }
    prepared = preparePageIdentity({
      settings,
      stealthOption,
      fingerprintOption,
      userDataDir: null,
      headless: xvfbConfig ? false : launchOpts.headless !== false,
      cdpGuardOption,
    });
    prepared.webrtcPolicy = webrtcPolicy;
    if (xvfbConfig) {
      xvfbSession = await startXvfbSession(xvfbConfig);
    }
    const envPatch = xvfbSession ? { env: { ...process.env, DISPLAY: xvfbSession.display } } : {};
    const identityPatch = prepared.launchArgs?.length
      ? { ...launchPatch, args: [...(launchPatch.args || []), ...prepared.launchArgs] }
      : launchPatch;
    browser = await chromium.launch(mergeLaunchParams(launchOpts, identityPatch, envPatch));
  } catch (error) {
    await closeSidecars();
    throw error;
  }

  browser.on?.("disconnected", () => {
    closeSidecars().catch(() => {});
  });

  try {
    const context = await browser.newContext(settings);
    await installInitScripts(context, prepared);
    attachProxyDiagnostics(context, bridge);
    attachExitGeo(context, exitGeo);
    attachCaTrust(context, caTrust);
    attachPageIdentity(context, prepared);
    const closeContext = context.close.bind(context);
    let closing;
    context.close = closeOptions => {
      closing ??= (async () => {
        let contextError;
        let hasContextError = false;
        try {
          await closeContext(closeOptions);
        } catch (error) {
          hasContextError = true;
          contextError = error;
        }
        try {
          await browser.close(closeOptions);
        } catch (browserError) {
          await closeSidecars();
          if (hasContextError) {
            throw new AggregateError([contextError, browserError], "Context close and browser cleanup both failed");
          }
          throw browserError;
        }
        await closeSidecars();
        if (hasContextError) throw contextError;
      })();
      return closing;
    };
    return context;
  } catch (error) {
    try {
      await browser.close();
    } catch (cleanupError) {
      await closeSidecars();
      throw new AggregateError([error, cleanupError], "Context creation and browser cleanup both failed");
    }
    await closeSidecars();
    throw error;
  }
}

export async function launchPersistentContext(options) {
  checkKeys(options, persistentKeys, "launchPersistentContext");
  if (typeof options.userDataDir !== "string" || !options.userDataDir.trim()) {
    throw new TypeError("launchPersistentContext requires a nonempty profile directory in userDataDir");
  }
  const { launchOpts, xvfbConfig } = browserOptions(options);
  const settings = contextOptions(options, persistentSettings);
  const stealthOption = resolveStealthOption(options.stealth);
  const fingerprintOption = resolveFingerprintOption(options.fingerprint);
  const cdpGuardOption = resolveCdpGuardOption(options.cdpGuard);
  const explicitGeoipConfig = validateGeoipOption(options.geoip);
  validateProxyCallbacks(options);
  const nestedProxy = settings.proxy;
  delete settings.proxy;
  if (nestedProxy !== undefined) {
    resolveProxyPlan(nestedProxy, undefined, { allowEnv: false, label: "contextOptions.proxy" });
  }
  const effectiveProxy = options.proxy !== undefined ? options.proxy : nestedProxy;
  const explicitWebrtcPolicy = resolveWebrtcPolicy(options.webrtcLeakPrevention);
  const caTrust = resolveCaTrust(options);
  const proxyPlan = resolveProxyPlan(effectiveProxy, options.proxyBypass);
  const { launchPatch: proxyLaunchPatch, bridge } = await activateProxyPlan(proxyPlan, {
    healthCheck: options.proxyHealthCheck,
    onProxyError: options.onProxyError,
    caTrust,
  });
  const geoipConfig = autoGeoipConfig(
    explicitGeoipConfig,
    fingerprintOption,
    options.region,
    Boolean(bridge),
    options.geoip === false
  );
  const webrtcPolicy = autoWebrtcPolicy(explicitWebrtcPolicy, stealthOption, Boolean(bridge), options.webrtcLeakPrevention === false);
  const launchPatch = withCdpGuardArgs(withTrustArgs(proxyLaunchPatch, caTrust, webrtcPolicy), cdpGuardOption);

  let xvfbSession = null;
  let exitGeo = null;
  let context;
  let prepared = null;
  try {
    if (geoipConfig) {
      exitGeo = await lookupExitGeo(geoipConfig, { bridge, cacheKey: proxyCacheKey(bridge, proxyPlan), caTrust });
      applyGeoipDefaults(settings, exitGeo, geoipConfig);
    }
    prepared = preparePageIdentity({
      settings,
      stealthOption,
      fingerprintOption,
      userDataDir: options.userDataDir,
      headless: xvfbConfig ? false : launchOpts.headless !== false,
      cdpGuardOption,
    });
    prepared.webrtcPolicy = webrtcPolicy;
    if (xvfbConfig) {
      xvfbSession = await startXvfbSession(xvfbConfig);
    }
    const envPatch = xvfbSession ? { env: { ...process.env, DISPLAY: xvfbSession.display } } : {};
    const identityPatch = prepared.launchArgs?.length
      ? { ...launchPatch, args: [...(launchPatch.args || []), ...prepared.launchArgs] }
      : launchPatch;
    const mergedLaunch = mergeLaunchParams(launchOpts, identityPatch, envPatch);
    const needsDefaultViewport =
      settings.viewport === undefined &&
      (settings.deviceScaleFactor !== undefined || settings.isMobile !== undefined);
    const persistentOpts = needsDefaultViewport
      ? { ...settings, ...mergedLaunch }
      : { viewport: null, ...settings, ...mergedLaunch };
    context = await chromium.launchPersistentContext(options.userDataDir, persistentOpts);
  } catch (error) {
    await xvfbSession?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    throw error;
  }

  await installInitScripts(context, prepared);
  attachProxyDiagnostics(context, bridge);
  attachExitGeo(context, exitGeo);
  attachCaTrust(context, caTrust);
  attachPageIdentity(context, prepared);
  attachResourceCleanup(context, [bridge, xvfbSession]);
  return context;
}
