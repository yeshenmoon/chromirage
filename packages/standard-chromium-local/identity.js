// Page identity: the stealth / fingerprint init scripts for one launch or attachment.
//
// This module is shared by `launch*` (a browser we start) and `connect` (a browser somebody else
// started). The same `preparePageIdentity()` call compiles the scripts and mutates the context
// settings that are still under our control; the caller decides whether those settings can be
// applied at launch (new context) or only expressed through `addInitScript` (attached context).

import { createHash, randomBytes } from "node:crypto";

import { buildCdpGuardScript, describeCdpGuard } from "./cdp-guard.js";
import { buildFingerprintScript, resolveFingerprint, summarizeFingerprint, uaDataFor, userAgentFor } from "./fingerprint.js";
import { buildStealthScript } from "./stealth.js";
import { mergeHeaders } from "./runtime.js";

function acceptLanguageOf(headers) {
  if (!headers || typeof headers !== "object") return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "accept-language") return String(value);
  }
  return undefined;
}

/**
 * Chromium re-serialises the CDP accept-language override with its own per-tag `;q=` suffixes, so
 * the override must carry the RAW tag list: feeding it an already q-suffixed header doubles every
 * quality value on the wire (measured: `en-SG,en;q=0.9;q=0.9,...`).
 */
function rawAcceptLanguageOf(headers) {
  const header = acceptLanguageOf(headers);
  if (!header) return undefined;
  const tags = header
    .split(",")
    .map(part => part.split(";")[0].trim())
    .filter(Boolean);
  return tags.length ? tags.join(",") : undefined;
}

function deHeadlessUserAgent(userAgent) {
  return typeof userAgent === "string" ? userAgent.replace(/HeadlessChrome/g, "Chrome") : userAgent;
}

function hostOf(platform) {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

function userAgentMetadataFor(userAgent, host) {
  const major = (/Chrome\/(\d+)/.exec(String(userAgent || "")) || [])[1];
  // One claim builder for every layer (see fingerprint.js `uaDataFor`): the page-side
  // navigator.userAgentData patch and the network-side Sec-CH-UA* headers must not diverge.
  return uaDataFor({ host, majorVersion: major });
}

/**
 * The CDP `Network.setUserAgentOverride` shape of one uaData claim: brands and fullVersionList are
 * `{brand, version}` objects on the wire and inside CDP, but `[brand, version]` pairs in the
 * fingerprint record.
 */
function cdpUserAgentMetadata(uaData) {
  const pairs = list => (Array.isArray(list) ? list.map(entry => ({ brand: entry[0], version: entry[1] })) : undefined);
  return {
    brands: pairs(uaData.brands),
    fullVersionList: pairs(uaData.fullVersionList),
    platform: String(uaData.platform || ""),
    platformVersion: String(uaData.platformVersion || ""),
    architecture: uaData.architecture || "x86",
    model: uaData.model || "",
    mobile: Boolean(uaData.mobile),
    bitness: uaData.bitness || "64",
    wow64: Boolean(uaData.wow64),
    formFactors: Array.isArray(uaData.formFactors) ? [...uaData.formFactors] : ["Desktop"],
  };
}

function acceptLanguageString(tags) {
  return (tags || [])
    .map((tag, index) => (index === 0 ? tag : tag + ";q=" + (1 - 0.1 * index).toFixed(1)))
    .join(",");
}

export function applyFingerprintSettings(settings, fingerprint) {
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

/** Align context settings with the exit GeoIP result, unless an explicit option already set them. */
export function applyGeoipDefaults(settings, geo, geoipConfig) {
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

/**
 * Resolve the page identity for one launch or attachment: optional stealth layers, optional
 * per-profile fingerprint, and the User-Agent / viewport / deviceScaleFactor that follow from them.
 * Mutates settings once, then compiles the init scripts the context must install before the first
 * page script runs.
 */
export function preparePageIdentity({
  settings,
  stealthOption,
  fingerprintOption,
  userDataDir,
  headless,
  cdpGuardOption = null,
}) {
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
  // Last, so the console wrapper also covers errors raised by the fingerprint script above.
  const cdpGuardScript = buildCdpGuardScript(cdpGuardOption);
  if (cdpGuardScript) scripts.push(cdpGuardScript);
  // Playwright sets the page User-Agent through CDP, which does not reach ServiceWorker / SharedWorker
  // scopes. Chromium's own --user-agent switch does, so carry the same identity at the binary level.
  // This is a launch switch, not a JS patch: worker `navigator.userAgent` stays self-consistent without
  // touching `WorkerNavigator.prototype`.
  const launchArgs = typeof settings.userAgent === "string" ? ["--user-agent=" + settings.userAgent] : [];
  // The one UA / Client-Hints claim for the network stack. Playwright derives its own
  // `userAgentMetadata` from the User-Agent *string* (platformVersion parsed out of
  // "Mac OS X 10_15_7", architecture guessed from "Intel", empty brand / full-version lists), which
  // puts Sec-CH-UA* headers on the wire that contradict navigator.userAgentData. One
  // `Network.setUserAgentOverride` per page (see installUserAgentOverrides) fixes the request
  // headers and the JS surface from the same record, and its `acceptLanguage` also keeps the
  // navigation request's Accept-Language identical to the subresource one.
  const userAgentOverride =
    userAgentData && typeof settings.userAgent === "string"
      ? {
          userAgent: settings.userAgent,
          acceptLanguage: rawAcceptLanguageOf(settings.extraHTTPHeaders),
          platform: record ? record.platform : navigatorPlatformFor(host),
          userAgentMetadata: cdpUserAgentMetadata(userAgentData),
        }
      : null;
  return { scripts, stealth: stealthOption, fingerprint, cdpGuard: cdpGuardOption, launchArgs, webrtcPolicy: null, userAgentOverride };
}

export async function installInitScripts(context, prepared) {
  if (!context || !prepared) return;
  if (typeof context.addInitScript === "function") {
    for (const script of prepared.scripts || []) {
      try {
        await context.addInitScript(script);
      } catch {
        // A context that is already closed needs no scripts.
      }
    }
  }
  await installUserAgentOverrides(context, prepared);
}

/**
 * Apply the shared UA / Client-Hints claim to every page of the context (now and later).
 *
 * Playwright's own `Emulation.setUserAgentOverride` runs during page initialization and its
 * metadata guess disagrees with both the UA and navigator.userAgentData; the `page` event fires
 * only after that initialization completes (Playwright reports a page as new post-init), so the
 * override sent here is deterministically the last write for the page target.
 */
async function installUserAgentOverrides(context, prepared) {
  const override = prepared && prepared.userAgentOverride;
  if (!override || !context || typeof context.newCDPSession !== "function") return;
  const apply = page => {
    pushUserAgentOverride(page, override).catch(() => {});
  };
  try {
    for (const page of typeof context.pages === "function" ? context.pages() : []) apply(page);
    context.on?.("page", apply);
  } catch {
    /* a context that is already closed needs no overrides */
  }
}

const uaSessions = new WeakMap();

async function pushUserAgentOverride(page, override) {
  const session = await page.context().newCDPSession(page);
  // The session is deliberately kept open for the life of the page: Chromium restores the network
  // agent state when a DevTools session detaches, which silently reverts the override a request
  // later (measured: document request carried the claim, the next subresource the old one).
  const keep = uaSessions.get(page.context()) || new Set();
  keep.add(session);
  uaSessions.set(page.context(), keep);
  page.on?.("close", () => {
    keep.delete(session);
    session.detach().catch(() => {});
  });
  const params = {
    userAgent: override.userAgent,
    acceptLanguage: override.acceptLanguage,
    platform: override.platform,
    userAgentMetadata: override.userAgentMetadata,
  };
  try {
    await session.send("Network.setUserAgentOverride", params);
  } catch {
    // Same command, older domain: protocol builds that lack it under Network expose it here.
    await session.send("Emulation.setUserAgentOverride", params);
  }
}

/** Expose the active stealth / fingerprint summary on a browser or context object. */
export function attachPageIdentity(target, prepared) {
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
