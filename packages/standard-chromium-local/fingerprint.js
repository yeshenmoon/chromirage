// Per-profile fingerprint generation.
//
// A fingerprint is derived from a seed with a small deterministic PRNG, so the same seed always yields
// the same Canvas/Audio noise, WebGL vendor+renderer, CPU/memory values, font set, screen chain and
// speech voice list, while different seeds differ. For persistent profiles the seed is the profile
// directory, so a profile keeps one identity across launches; the generated fingerprint is written to
// <userDataDir>/.local-chromium/fingerprint.json and reused on later launches.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PINNED_CHROMIUM } from "./cli/paths.js";
import { REGION_TIMEZONES } from "./consistency.js";

export const FINGERPRINT_VERSION = 1;

const PLATFORM_ALIASES = Object.freeze({
  darwin: "darwin",
  mac: "darwin",
  macos: "darwin",
  macintel: "darwin",
  win32: "win32",
  windows: "win32",
  win: "win32",
  linux: "linux",
});

const UA_TEMPLATES = Object.freeze({
  darwin: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36",
  win32: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36",
});

const NAVIGATOR_PLATFORM = Object.freeze({ darwin: "MacIntel", win32: "Win32", linux: "Linux x86_64" });
const UA_CH_PLATFORM = Object.freeze({ darwin: "macOS", win32: "Windows", linux: "Linux" });

// The GREASE brand pairing this pinned binary puts on the wire, measured with bench/cf-probe.mjs
// ("native" run against the r1255 Chrome for Testing): `sec-ch-ua` carries "Not/A)Brand";v="8" and
// the full-version list carries "Not/A)Brand";v="8.0.0.0". Claiming the spec's *example* string
// ("Not_A Brand";v="99") instead is what makes an automated profile trivially greppable.
const UA_GREASE = Object.freeze({ brand: "Not/A)Brand", shortVersion: "8", fullVersion: "8.0.0.0" });

/** The full (four-part) Chromium version for the major being claimed, or a reduced fallback. */
function fullVersionFor(major, fullVersion) {
  const pinned = PINNED_CHROMIUM.version;
  const pinnedMajor = pinned.split(".")[0];
  // `Chrome/159.0.0.0` (the reduced UA form) is not a real build version; treat it as "unspecified".
  const usable = typeof fullVersion === "string" && fullVersion.trim() && !/\.0\.0\.0$/.test(fullVersion.trim());
  if (usable) return fullVersion.trim();
  return String(major) === pinnedMajor ? pinned : `${major}.0.0.0`;
}

/**
 * The one User-Agent / Client-Hints claim every layer shares.
 *
 * `navigator.userAgentData` (page side) and the `Sec-CH-UA*` request headers (network side, via
 * `Network.setUserAgentOverride` in identity.js) MUST be built from this same object: the pinned
 * browser reports `Chrome/<major>.0.0.0` in the reduced UA but the real four-part version in the
 * high-entropy hints, and any layer that disagrees with the others is a fingerprinting signal.
 */
export function uaDataFor({ host, majorVersion, fullVersion } = {}) {
  const hostKey = normalizePlatform(host) || normalizePlatform(process.platform) || "linux";
  const major = String(majorVersion != null ? majorVersion : PINNED_CHROMIUM.version.split(".")[0]);
  const full = fullVersionFor(major, fullVersion);
  return {
    brands: [
      ["Chromium", major],
      ["Google Chrome", major],
      [UA_GREASE.brand, UA_GREASE.shortVersion],
    ],
    fullVersionList: [
      ["Chromium", full],
      ["Google Chrome", full],
      [UA_GREASE.brand, UA_GREASE.fullVersion],
    ],
    platform: UA_CH_PLATFORM[hostKey],
    platformVersion: hostKey === "darwin" ? "14.5.0" : hostKey === "win32" ? "10.0.0" : "6.5.0",
    mobile: false,
    architecture: hostKey === "darwin" ? "arm" : "x86",
    bitness: "64",
    model: "",
    wow64: false,
    formFactors: ["Desktop"],
    uaFullVersion: full,
  };
}

// A small, plausible hardware catalogue per host platform.
const HARDWARE = Object.freeze({
  darwin: {
    cores: [8, 10, 12],
    memory: [8, 16],
    screens: [
      { width: 1512, height: 982, dpr: 2, reservedHeight: 25 },
      { width: 1440, height: 900, dpr: 2, reservedHeight: 25 },
      { width: 1728, height: 1117, dpr: 2, reservedHeight: 25 },
      { width: 1680, height: 1050, dpr: 2, reservedHeight: 25 },
      { width: 2560, height: 1440, dpr: 2, reservedHeight: 25 },
    ],
    gpus: [
      ["Google Inc. (Apple)", "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)"],
      ["Google Inc. (Apple)", "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)"],
      ["Google Inc. (Apple)", "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)"],
    ],
    fonts: [
      "Helvetica", "Helvetica Neue", "Arial", "Times New Roman", "Courier New", "Verdana", "Georgia",
      "Trebuchet MS", "Monaco", "Menlo", "Arial Black", "Comic Sans MS", "Impact", "Tahoma", "Palatino",
    ],
  },
  win32: {
    cores: [4, 8, 12, 16],
    memory: [4, 8, 16],
    screens: [
      { width: 1920, height: 1080, dpr: 1, reservedHeight: 40 },
      { width: 1536, height: 864, dpr: 1.25, reservedHeight: 40 },
      { width: 2560, height: 1440, dpr: 1, reservedHeight: 40 },
      { width: 1366, height: 768, dpr: 1, reservedHeight: 40 },
    ],
    gpus: [
      ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)"],
      ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
      ["Google Inc. (AMD)", "ANGLE (AMD, AMD Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ],
    fonts: [
      "Arial", "Times New Roman", "Courier New", "Segoe UI", "Tahoma", "Verdana", "Georgia", "Calibri",
      "Cambria", "Consolas", "Microsoft Sans Serif", "Trebuchet MS", "Impact", "Comic Sans MS", "Palatino Linotype",
    ],
  },
  linux: {
    cores: [4, 8, 16],
    memory: [4, 8, 16],
    screens: [
      { width: 1920, height: 1080, dpr: 1, reservedHeight: 0 },
      { width: 1600, height: 900, dpr: 1, reservedHeight: 0 },
      { width: 2560, height: 1440, dpr: 1, reservedHeight: 0 },
    ],
    gpus: [
      ["Google Inc. (Intel)", "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)"],
      ["Google Inc. (Intel)", "ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2), OpenGL 4.6)"],
      ["Google Inc. (AMD)", "ANGLE (AMD, Mesa AMD Radeon RX 6600 (radeonsi, navi23), OpenGL 4.6)"],
      ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.129.03)"],
    ],
    fonts: [
      "DejaVu Sans", "DejaVu Serif", "DejaVu Sans Mono", "Liberation Sans", "Liberation Serif",
      "Liberation Mono", "Noto Sans", "Ubuntu", "Cantarell", "FreeSans", "Nimbus Sans",
    ],
  },
});

const VOICE_TABLE = Object.freeze({
  de: ["Anna", "Petra"],
  en: ["Samantha", "Daniel", "Karen", "Alex"],
  es: ["Monica", "Paulina"],
  fr: ["Amelie", "Thomas"],
  it: ["Alice", "Luca"],
  ja: ["Kyoko", "Otoya"],
  ko: ["Yuna", "Sora"],
  nl: ["Xander", "Ellen"],
  pt: ["Luciana", "Joana"],
  sv: ["Alva", "Oskar"],
  zh: ["Ting-Ting", "Mei-Jia"],
});

const FONT_DELTA_MULTIPLIERS = Object.freeze([0.37, 0.41, 0.43, 0.47, 0.53, 0.59, 0.61, 0.67, 0.71, 0.73, 0.79, 0.83]);

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** Deterministic 32-bit seed material for one (seed, salt) pair. */
function seedInt(seed, salt) {
  const digest = sha256Hex(seed + "\u0000" + salt);
  return parseInt(digest.slice(0, 8), 16) >>> 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(random, list) {
  return list[Math.floor(random() * list.length) % list.length];
}

function normalizePlatform(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const key = PLATFORM_ALIASES[value.trim().toLowerCase()];
  return key || null;
}

/**
 * Validate the fingerprint option.
 *
 * - undefined / false / null -> null
 * - true -> seed from the profile (persistent) or a random one (temporary)
 * - string -> explicit seed
 * - { seed?, platform?, hardwareConcurrency?, deviceMemory?, fonts? } -> explicit components
 */
export function resolveFingerprintOption(value) {
  if (value === undefined || value === false || value === null) return null;
  if (value === true) return { enabled: true, seed: null, platform: null, overrides: {} };
  if (typeof value === "string") {
    const seed = value.trim();
    if (!seed) throw new TypeError("fingerprint seed must be a non-empty string");
    if (seed.length > 128) throw new TypeError("fingerprint seed must be at most 128 characters");
    return { enabled: true, seed, platform: null, overrides: {} };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("fingerprint must be a boolean, a seed string, or an options object");
  }
  const allowed = new Set(["seed", "platform", "hardwareConcurrency", "deviceMemory", "fonts"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError("fingerprint: unsupported option \"" + key + "\"");
  }
  let seed = null;
  if (value.seed !== undefined) {
    if (typeof value.seed !== "string" || !value.seed.trim()) {
      throw new TypeError("fingerprint.seed must be a non-empty string");
    }
    seed = value.seed.trim();
    if (seed.length > 128) throw new TypeError("fingerprint.seed must be at most 128 characters");
  }
  let platform = null;
  if (value.platform !== undefined) {
    platform = normalizePlatform(value.platform);
    if (!platform) throw new TypeError("fingerprint.platform must be one of darwin, win32, linux (or macOS, Windows, Linux)");
  }
  const overrides = {};
  if (value.hardwareConcurrency !== undefined) {
    if (!Number.isInteger(value.hardwareConcurrency) || value.hardwareConcurrency < 1 || value.hardwareConcurrency > 64) {
      throw new TypeError("fingerprint.hardwareConcurrency must be an integer between 1 and 64");
    }
    overrides.hardwareConcurrency = value.hardwareConcurrency;
  }
  if (value.deviceMemory !== undefined) {
    if (![2, 4, 8, 16, 32].includes(value.deviceMemory)) {
      throw new TypeError("fingerprint.deviceMemory must be one of 2, 4, 8, 16, 32");
    }
    overrides.deviceMemory = value.deviceMemory;
  }
  if (value.fonts !== undefined) {
    if (!Array.isArray(value.fonts) || value.fonts.length === 0 || !value.fonts.every(f => typeof f === "string" && f.trim())) {
      throw new TypeError("fingerprint.fonts must be a non-empty array of font family names");
    }
    overrides.fonts = value.fonts.map(f => f.trim());
  }
  return { enabled: true, seed, platform, overrides };
}

/** A Chrome User-Agent string for the host platform (used when only the stealth layer is on). */
export function userAgentFor({ platform = process.platform, version = "159.0.0.0" } = {}) {
  const host = normalizePlatform(platform) || "linux";
  return UA_TEMPLATES[host].replace("{version}", version);
}

/** Stable seed for a persistent profile directory. */
export function seedForProfile(profileDir, explicitSeed) {
  if (explicitSeed) return explicitSeed;
  const resolved = path.resolve(profileDir);
  return "profile:" + sha256Hex(resolved).slice(0, 24);
}

function languagesFromAcceptLanguage(acceptLanguage, locale) {
  const tags = [];
  if (typeof acceptLanguage === "string") {
    for (const part of acceptLanguage.split(",")) {
      const tag = part.split(";")[0].trim();
      if (tag && !tags.includes(tag)) tags.push(tag);
    }
  }
  if (locale && !tags.includes(locale)) tags.unshift(locale);
  if (tags.length === 0) tags.push("en-US", "en");
  // A real browser also lists the bare language and English; the Accept-Language header derived from
  // this list stays in step with navigator.languages.
  const primary = String(tags[0] || "en-US").split(/[-_]/)[0];
  if (primary && !tags.includes(primary)) tags.push(primary);
  if (!tags.includes("en") && primary !== "en") tags.push("en");
  return tags.slice(0, 4);
}

function voicesFor(locale, platform, random) {
  const primary = String(locale || "en-US").split(/[-_]/)[0].toLowerCase();
  const names = VOICE_TABLE[primary] || VOICE_TABLE.en;
  const voices = [];
  const count = 2 + Math.floor(random() * 3);
  for (let index = 0; index < count; index++) {
    const name = names[(index + Math.floor(random() * names.length)) % names.length];
    const lang = index === 0 ? locale || "en-US" : primary + "-" + (primary === "en" ? "US" : primary.toUpperCase());
    voices.push({ name, lang, voiceURI: name, localService: true, default: index === 0 });
  }
  voices.push({ name: "Google US English", lang: "en-US", voiceURI: "Google US English", localService: false, default: false });
  return voices;
}

/**
 * Derive a complete, internally consistent fingerprint. Pure: same inputs -> same output.
 */
export function deriveFingerprint({
  seed,
  platform = process.platform,
  locale = "en-US",
  timezoneId,
  acceptLanguage,
  userAgent,
  chromeVersion = PINNED_CHROMIUM.version,
  overrides = {},
} = {}) {
  if (typeof seed !== "string" || !seed) throw new TypeError("deriveFingerprint requires a seed string");
  const host = normalizePlatform(platform) || normalizePlatform(process.platform) || "linux";
  const catalogue = HARDWARE[host];
  const random = mulberry32(seedInt(seed, "base"));

  const cores = overrides.hardwareConcurrency ?? pick(random, catalogue.cores);
  const memory = overrides.deviceMemory ?? pick(random, catalogue.memory);
  const screenEntry = pick(random, catalogue.screens);
  const [gpuVendor, gpuRenderer] = pick(random, catalogue.gpus);
  const baseFonts = overrides.fonts ?? catalogue.fonts;

  const reserved = screenEntry.reservedHeight;
  const availHeight = Math.max(600, screenEntry.height - reserved);
  const viewportHeight = Math.max(480, availHeight - 87);
  const viewportWidth = Math.min(screenEntry.width, 1920);

  // The wire UA is the REDUCED form (`Chrome/<major>.0.0.0`) even though the hints below carry the
  // real four-part version — that is exactly what the pinned binary does (measured with
  // bench/cf-probe.mjs: `Chrome/159.0.0.0` on the wire, `159.0.8154.6` in fullVersionList).
  const explicitUserAgent = userAgent && userAgent.trim() ? userAgent.trim() : "";
  const versionMatch = /Chrome\/(\d+)/.exec(explicitUserAgent || chromeVersion);
  const majorVersion = versionMatch ? versionMatch[1] : String(chromeVersion).split(".")[0];
  const resolvedUserAgent = explicitUserAgent
    ? explicitUserAgent
    : UA_TEMPLATES[host].replace("{version}", majorVersion + ".0.0.0");
  // A caller-supplied UA that carries a four-part version overrides the pinned one in the hints too,
  // so the claim never contradicts the UA it ships with.
  const explicitFullVersion = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(explicitUserAgent);
  const claimFullVersion = explicitFullVersion ? explicitFullVersion[1] : chromeVersion;

  const languages = languagesFromAcceptLanguage(acceptLanguage, locale);
  // Pin the time zone to the language region so locale, time zone, languages and User-Agent describe one
  // coherent identity instead of inheriting the host's mismatched combination. An explicit or GeoIP-derived
  // timezoneId always takes precedence over the seed-picked default (consume the PRNG draw either way so
  // downstream seed-derived fields such as speechVoices remain stable).
  const localeRegion = (/^[A-Za-z]{2,3}[-_]([A-Za-z]{2})$/.exec(String(locale || "").trim()) || [null, ""])[1].toUpperCase();
  const timezoneOptions = REGION_TIMEZONES[localeRegion] || ["UTC"];
  const seedTimezoneId = timezoneOptions[Math.floor(random() * timezoneOptions.length) % timezoneOptions.length];
  const resolvedTimezoneId = typeof timezoneId === "string" && timezoneId.trim() ? timezoneId.trim() : seedTimezoneId;

  return {
    version: FINGERPRINT_VERSION,
    seed: seed.slice(0, 128),
    platform: NAVIGATOR_PLATFORM[host],
    platformName: UA_CH_PLATFORM[host],
    host,
    locale: locale || "en-US",
    timezoneId: resolvedTimezoneId,
    languages,
    userAgent: resolvedUserAgent,
    chromeMajor: majorVersion,
    hardwareConcurrency: cores,
    deviceMemory: memory,
    screen: {
      width: screenEntry.width,
      height: screenEntry.height,
      availWidth: screenEntry.width,
      availHeight,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: screenEntry.dpr,
    },
    viewport: { width: viewportWidth, height: viewportHeight },
    webgl: { vendor: gpuVendor, renderer: gpuRenderer },
    canvasSeed: seedInt(seed, "canvas"),
    audioSeed: seedInt(seed, "audio"),
    fonts: [...baseFonts],
    speechVoices: voicesFor(locale, host, random),
    uaData: uaDataFor({ host, majorVersion, fullVersion: claimFullVersion }),
  };
}

export function fingerprintFilePath(userDataDir) {
  return path.join(path.resolve(userDataDir), ".local-chromium", "fingerprint.json");
}

/** Persisted fingerprint, or null when the file is missing / from another version / another seed. */
export function loadFingerprint(userDataDir, seed) {
  if (!userDataDir) return null;
  const file = fingerprintFilePath(userDataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== FINGERPRINT_VERSION) return null;
    if (seed && parsed.seed !== seed) return null;
    if (!parsed.screen || !parsed.webgl) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Write a fingerprint into the profile directory (atomic replace). */
export function saveFingerprint(userDataDir, fingerprint) {
  if (!userDataDir) return null;
  const file = fingerprintFilePath(userDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(fingerprint, null, 2) + "\n", "utf8");
  fs.renameSync(temporary, file);
  return file;
}

const SOFTWARE_RENDERER_RE = /llvmpipe|swiftshader|software\s+(?:renderer|rasterizer)|microsoft\s+basic\s+render/i;

/**
 * Resolve the fingerprint for one launch: reuse what the profile persisted, otherwise derive and
 * persist. Temporary contexts (no userDataDir) derive a fresh one per seed.
 */
export function resolveFingerprint({
  userDataDir,
  option,
  platform,
  locale,
  timezoneId,
  acceptLanguage,
  userAgent,
}) {
  if (!option) return null;
  const seed = option.seed || (userDataDir ? seedForProfile(userDataDir, null) : "ephemeral:" + Date.now() + ":" + Math.random());
  const persisted = loadFingerprint(userDataDir, seed);
  if (persisted) {
    // Keep the identity, but follow the live locale/timezone/UA alignment when the caller or exit geoip changed it.
    if (locale) {
      persisted.locale = locale;
      persisted.languages = languagesFromAcceptLanguage(acceptLanguage, locale);
    } else if (acceptLanguage) {
      persisted.languages = languagesFromAcceptLanguage(acceptLanguage, persisted.locale);
    }
    if (typeof timezoneId === "string" && timezoneId.trim()) {
      persisted.timezoneId = timezoneId.trim();
    }
    if (userAgent) persisted.userAgent = userAgent;
    if (persisted.webgl && SOFTWARE_RENDERER_RE.test(String(persisted.webgl.renderer || ""))) {
      const host = normalizePlatform(persisted.host) || normalizePlatform(platform) || normalizePlatform(process.platform) || "linux";
      const [gpuVendor, gpuRenderer] = pick(mulberry32(seedInt(seed, "gpu-heal")), HARDWARE[host].gpus);
      persisted.webgl = { vendor: gpuVendor, renderer: gpuRenderer };
      if (userDataDir) saveFingerprint(userDataDir, persisted);
    }
    return { fingerprint: persisted, seed, path: userDataDir ? fingerprintFilePath(userDataDir) : null, reused: true };
  }
  const fingerprint = deriveFingerprint({
    seed,
    platform: option.platform || platform,
    locale,
    timezoneId,
    acceptLanguage,
    userAgent,
    overrides: option.overrides,
  });
  const written = userDataDir ? saveFingerprint(userDataDir, fingerprint) : null;
  return { fingerprint, seed, path: written, reused: false };
}

/** Compact view for doctor reports and logs. */
export function summarizeFingerprint(fingerprint) {
  if (!fingerprint) return null;
  return {
    seed: fingerprint.seed,
    platform: fingerprint.platform,
    locale: fingerprint.locale,
    timezoneId: fingerprint.timezoneId,
    userAgent: fingerprint.userAgent,
    hardwareConcurrency: fingerprint.hardwareConcurrency,
    deviceMemory: fingerprint.deviceMemory,
    screen: fingerprint.screen,
    viewport: fingerprint.viewport,
    webgl: fingerprint.webgl,
    fonts: [...(fingerprint.fonts || [])],
    fontCount: fingerprint.fonts.length,
    languages: fingerprint.languages,
    voiceCount: fingerprint.speechVoices.length,
    canvasSeed: fingerprint.canvasSeed,
    audioSeed: fingerprint.audioSeed,
  };
}

/**
 * The page-side init function. Serialised with Function.prototype.toString, so it must stay
 * self-contained.
 */
function fingerprintInit(config) {
  const cfg = config || {};
  const PATCHED = new WeakMap();
  const ORIGINAL_TO_STRING = Function.prototype.toString;

  // A `function(){}` declaration carries an own, non-configurable `prototype` property that native
  // IDL methods do not have; `getOwnPropertyNames(fn)` would flag every wrapper at once. Wrap it in
  // a Proxy whose shorthand-method target has no own `prototype` and is non-constructable; the apply
  // trap forwards with the caller's `this` and the original closure stays intact.
  function nativeShape(fn) {
    if (!fn || !Object.prototype.hasOwnProperty.call(fn, "prototype")) return fn;
    try {
      const methodHolder = { lcNative() {} };
      return new Proxy(methodHolder.lcNative, {
        apply(target, thisArg, args) {
          return Reflect.apply(fn, thisArg, args);
        },
        get(target, prop, receiver) {
          if (prop === "prototype") return undefined;
          return Reflect.get(fn, prop, receiver);
        },
        getOwnPropertyDescriptor(target, prop) {
          if (prop === "prototype") return undefined;
          const desc = Object.getOwnPropertyDescriptor(fn, prop);
          if (desc) desc.configurable = true;
          return desc;
        },
        has(target, prop) {
          if (prop === "prototype") return false;
          return Reflect.has(fn, prop);
        },
        ownKeys() {
          return Reflect.ownKeys(fn).filter(key => key !== "prototype");
        },
        defineProperty(target, prop, desc) {
          return Reflect.defineProperty(fn, prop, desc);
        },
        deleteProperty(target, prop) {
          return Reflect.deleteProperty(fn, prop);
        },
        getPrototypeOf() {
          return Function.prototype;
        },
      });
    } catch (error) {
      return fn;
    }
  }

  function markNative(fn, label, arity) {
    fn = nativeShape(fn);
    const name = label || "anonymous";
    PATCHED.set(fn, "function " + name + "() { [native code] }");
    try {
      Object.defineProperty(fn, "name", { value: name, configurable: true });
    } catch (error) {
      /* frozen */
    }
    if (typeof arity === "number") {
      try {
        Object.defineProperty(fn, "length", { value: arity, configurable: true });
      } catch (error) {
        /* frozen */
      }
    }
    return fn;
  }

  function define(target, prop, descriptor) {
    try {
      Object.defineProperty(target, prop, descriptor);
      return true;
    } catch (error) {
      return false;
    }
  }

  function accessor(target, prop, get, set) {
    return define(target, prop, {
      get: markNative(get, "get " + prop),
      set: set ? markNative(set, "set " + prop) : undefined,
      enumerable: true,
      configurable: true,
    });
  }

  function wrapMethod(target, prop, factory) {
    const original = target && target[prop];
    if (typeof original !== "function") return false;
    const wrapper = factory(original);
    if (typeof wrapper !== "function") return false;
    const shaped = markNative(wrapper, prop, original.length);
    return define(target, prop, { value: shaped, writable: true, enumerable: true, configurable: true });
  }

  // toString integrity is installed by the stealth layer too; doing it here keeps the canvas/audio/
  // WebGL wrappers from being the one detectable difference when only the fingerprint is enabled.
  const toStringWrapper = markNative(function toString() {
    if (PATCHED.has(this)) return PATCHED.get(this);
    return ORIGINAL_TO_STRING.call(this);
  }, "toString", 0);
  define(Function.prototype, "toString", { value: toStringWrapper, writable: true, enumerable: false, configurable: true });

  // ---------------------------------------------------------------- navigator hardware
  if (typeof cfg.hardwareConcurrency === "number") {
    accessor(Navigator.prototype, "hardwareConcurrency", function hardwareConcurrency() {
      return cfg.hardwareConcurrency;
    });
  }
  if (typeof cfg.deviceMemory === "number") {
    accessor(Navigator.prototype, "deviceMemory", function deviceMemory() {
      return cfg.deviceMemory;
    });
  }
  if (cfg.platform) {
    accessor(Navigator.prototype, "platform", function platform() {
      return cfg.platform;
    });
  }
  if (Array.isArray(cfg.languages) && cfg.languages.length > 0) {
    const languageList = cfg.languages.slice();
    accessor(Navigator.prototype, "languages", function languages() {
      return languageList.slice();
    });
    accessor(Navigator.prototype, "language", function language() {
      return languageList[0];
    });
  }
  if (cfg.uaData && Array.isArray(cfg.uaData.brands) && cfg.uaData.brands.length > 0) {
    const meta = cfg.uaData;
    const brandList = meta.brands;
    const brandObjects = () => brandList.map(entry => ({ brand: entry[0], version: entry[1] }));
    const highEntropy = values => {
      const merged = { ...(values || {}) };
      merged.brands = brandObjects();
      merged.platform = String(meta.platform || (values && values.platform) || "");
      if (meta.platformVersion) merged.platformVersion = meta.platformVersion;
      if (meta.uaFullVersion) merged.uaFullVersion = meta.uaFullVersion;
      // Real Chrome fills fullVersionList and formFactors here; leaving them empty next to a claimed
      // full version is itself a detectable contradiction.
      if (Array.isArray(meta.fullVersionList) && meta.fullVersionList.length > 0) {
        merged.fullVersionList = meta.fullVersionList.map(entry => ({ brand: entry[0], version: entry[1] }));
      }
      if (Array.isArray(meta.formFactors)) merged.formFactors = meta.formFactors.slice();
      merged.mobile = Boolean(meta.mobile);
      merged.architecture = meta.architecture || (values && values.architecture) || "x86";
      merged.bitness = meta.bitness || (values && values.bitness) || "64";
      merged.model = "";
      merged.wow64 = false;
      return merged;
    };
    let target = navigator.userAgentData || null;
    const synthetic = !target && typeof window !== "undefined" && window.isSecureContext;
    if (synthetic) {
      target = {};
      define(navigator, "userAgentData", { value: target, enumerable: true, configurable: true });
    }
    const holder = synthetic ? target : target && Object.getPrototypeOf(target);
    if (target && holder) {
      accessor(holder, "brands", function brands() {
        return brandObjects();
      });
      accessor(holder, "mobile", function mobile() {
        return Boolean(meta.mobile);
      });
      accessor(holder, "platform", function platform() {
        return String(meta.platform || "");
      });
      if (synthetic) {
        define(target, "toJSON", {
          value: markNative(function toJSON() {
            return { brands: brandObjects(), mobile: Boolean(meta.mobile), platform: String(meta.platform || "") };
          }, "toJSON", 0),
          writable: true,
          enumerable: true,
          configurable: true,
        });
        define(target, "getHighEntropyValues", {
          value: markNative(function getHighEntropyValues() {
            return Promise.resolve(highEntropy({}));
          }, "getHighEntropyValues", 1),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        wrapMethod(holder, "getHighEntropyValues", original =>
          function getHighEntropyValues(hints) {
            return Promise.resolve(original.call(this, hints)).then(highEntropy, () => highEntropy({}));
          }
        );
      }
    }
  }

  // ---------------------------------------------------------------- screen chain
  if (cfg.screen) {
    const screenValues = cfg.screen;
    for (const key of ["width", "height", "availWidth", "availHeight", "colorDepth", "pixelDepth"]) {
      const value = screenValues[key];
      if (typeof value === "number") {
        accessor(Screen.prototype, key, function screenValue() {
          return value;
        });
      }
    }
    if (typeof screenValues.devicePixelRatio === "number") {
      const dpr = screenValues.devicePixelRatio;
      const shapedGetter = markNative(function devicePixelRatio() {
        return dpr;
      }, "get devicePixelRatio");
      define(window, "devicePixelRatio", {
        get: shapedGetter,
        enumerable: true,
        configurable: true,
      });
      const hasWindowAccessor =
        typeof Window !== "undefined" && Boolean(Object.getOwnPropertyDescriptor(Window.prototype, "devicePixelRatio"));
      if (hasWindowAccessor) {
        define(Window.prototype, "devicePixelRatio", {
          get: shapedGetter,
          enumerable: true,
          configurable: true,
        });
      }
    }
  }

  // ---------------------------------------------------------------- WebGL vendor/renderer
  if (cfg.webgl && (cfg.webgl.vendor || cfg.webgl.renderer)) {
    const vendorValue = cfg.webgl.vendor || "";
    const rendererValue = cfg.webgl.renderer || "";
    const DEBUG_EXTENSION = "WEBGL_debug_renderer_info";
    // Native getExtension returns the same object on every call for one context; keep one synthetic
    // instance per context (and give it a non-Object prototype like the real host object).
    const syntheticExtensions = new WeakMap();
    const syntheticExtension = context => {
      let ext = syntheticExtensions.get(context);
      if (!ext) {
        ext = Object.create(null);
        Object.defineProperty(ext, "UNMASKED_VENDOR_WEBGL", { value: 0x9245, enumerable: true, configurable: true });
        Object.defineProperty(ext, "UNMASKED_RENDERER_WEBGL", { value: 0x9246, enumerable: true, configurable: true });
        syntheticExtensions.set(context, ext);
      }
      return ext;
    };
    const patch = prototype => {
      if (!prototype) return;
      wrapMethod(prototype, "getParameter", original =>
        function getParameter(parameter) {
          if (parameter === 0x9245) return vendorValue;
          if (parameter === 0x9246) return rendererValue;
          return original.call(this, parameter);
        }
      );
      // A software renderer (SwiftShader) hides the extension and with it the strings; a real GPU always
      // exposes it, so synthesise it when the native implementation does not.
      const originalGetExtension = prototype.getExtension;
      wrapMethod(prototype, "getExtension", original =>
        function getExtension(name) {
          const result = original.call(this, name);
          if (!result && typeof name === "string" && name.toLowerCase() === DEBUG_EXTENSION.toLowerCase()) {
            return syntheticExtension(this);
          }
          return result;
        }
      );
      wrapMethod(prototype, "getSupportedExtensions", original =>
        function getSupportedExtensions() {
          const list = original.call(this);
          if (!Array.isArray(list)) return list;
          let nativeExtension = null;
          try { nativeExtension = originalGetExtension.call(this, DEBUG_EXTENSION); } catch (error) { nativeExtension = null; }
          if (nativeExtension) return list;
          return list.includes(DEBUG_EXTENSION) ? list : list.concat([DEBUG_EXTENSION]);
        }
      );
    };
    if (typeof WebGLRenderingContext === "function") patch(WebGLRenderingContext.prototype);
    if (typeof WebGL2RenderingContext === "function") patch(WebGL2RenderingContext.prototype);
  }

  // ---------------------------------------------------------------- Canvas noise
  const canvasSeed = (cfg.canvasSeed >>> 0) || 1;
  const hashBytes = (bytes, seed) => {
    let hash = seed >>> 0;
    for (let index = 0; index < bytes.length; index += 11) {
      hash = Math.imul(hash ^ bytes[index], 16777619) >>> 0;
    }
    return hash >>> 0;
  };
  const perturb = imageData => {
    const data = imageData && imageData.data;
    if (!data || data.length < 4) return imageData;
    let state = hashBytes(data, canvasSeed);
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    const pixelCount = data.length >> 2;
    const changes = 3 + (state % 4);
    for (let index = 0; index < changes; index++) {
      let pixel = next() % pixelCount;
      const channel = next() % 3;
      // Prefer mid-tone samples: black/white pixels are what exact-pixel probes compare byte for byte,
      // and a transparent canvas must stay all zero (sannysoft's TRANSPARENT_PIXEL probe).
      let at = pixel * 4 + channel;
      let suitable = false;
      for (let attempt = 0; attempt < 48; attempt++) {
        const candidate = data[at];
        if (candidate > 8 && candidate < 247 && data[pixel * 4 + 3] > 0) {
          suitable = true;
          break;
        }
        pixel = next() % pixelCount;
        at = pixel * 4 + channel;
      }
      if (!suitable) continue;
      const delta = (next() % 3) - 1;
      const value = data[at] + delta;
      data[at] = value < 0 ? 0 : value > 255 ? 255 : value;
    }
    return imageData;
  };

  // Capture the unpatched reader first: encodeNoisy() must perturb exactly once, using the same
  // algorithm as getImageData(), so the two observable paths agree pixel for pixel.
  const ORIGINAL_GET_IMAGE_DATA = typeof CanvasRenderingContext2D === "function"
    ? CanvasRenderingContext2D.prototype.getImageData
    : null;

  if (ORIGINAL_GET_IMAGE_DATA) {
    wrapMethod(CanvasRenderingContext2D.prototype, "getImageData", original =>
      function getImageData(...args) {
        const result = original.apply(this, args);
        try {
          perturb(result);
        } catch (error) {
          /* detached buffer */
        }
        return result;
      }
    );
  }

  const encodeNoisy = (canvas, encode) => {
    try {
      const context = canvas.getContext("2d");
      if (!context || !ORIGINAL_GET_IMAGE_DATA) return encode(canvas);
      // Use the unpatched reader so the perturbation is applied exactly once.
      const imageData = ORIGINAL_GET_IMAGE_DATA.call(context, 0, 0, canvas.width, canvas.height);
      if (!imageData || !imageData.data || imageData.data.length === 0) return encode(canvas);
      perturb(imageData);
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      const copyContext = copy.getContext("2d");
      if (!copyContext) return encode(canvas);
      copyContext.putImageData(imageData, 0, 0);
      return encode(copy);
    } catch (error) {
      return encode(canvas);
    }
  };
  if (typeof HTMLCanvasElement === "function" && ORIGINAL_GET_IMAGE_DATA) {
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    if (typeof originalToDataURL === "function") {
      wrapMethod(HTMLCanvasElement.prototype, "toDataURL", () =>
        function toDataURL(type, quality) {
          return encodeNoisy(this, canvas => originalToDataURL.call(canvas, type, quality));
        }
      );
    }
    if (typeof originalToBlob === "function") {
      wrapMethod(HTMLCanvasElement.prototype, "toBlob", () =>
        function toBlob(callback, type, quality) {
          return encodeNoisy(this, canvas => originalToBlob.call(canvas, callback, type, quality));
        }
      );
    }
  }

  // WebGL readPixels: same seed-driven perturbation so a GPU readback is not identical across profiles.
  if (typeof WebGLRenderingContext === "function") {
    for (const prototype of [WebGLRenderingContext.prototype, typeof WebGL2RenderingContext === "function" ? WebGL2RenderingContext.prototype : null]) {
      if (!prototype) continue;
      wrapMethod(prototype, "readPixels", original =>
        function readPixels(...args) {
          const result = original.apply(this, args);
          const pixels = args[6];
          if (pixels && pixels.length) {
            try {
              perturb({ data: pixels });
            } catch (error) {
              /* typed array unavailable */
            }
          }
          return result;
        }
      );
    }
  }

  // ---------------------------------------------------------------- Audio noise
  const audioSeed = (cfg.audioSeed >>> 0) || 1;
  const audioDelta = index => {
    let state = (audioSeed ^ Math.imul(index + 1, 2654435761)) >>> 0;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state % 2001) / 1000000 - 0.001;
  };
  if (typeof AnalyserNode === "function") {
    wrapMethod(AnalyserNode.prototype, "getFloatFrequencyData", original =>
      function getFloatFrequencyData(array) {
        const result = original.call(this, array);
        if (array && array.length) {
          for (let index = 0; index < array.length; index += 7) {
            array[index] -= audioDelta(index);
          }
        }
        return result;
      }
    );
    wrapMethod(AnalyserNode.prototype, "getByteFrequencyData", original =>
      function getByteFrequencyData(array) {
        const result = original.call(this, array);
        if (array && array.length) {
          for (let index = 0; index < array.length; index += 13) {
            const delta = (audioDelta(index) * 255) | 0;
            if (delta !== 0) {
              const value = array[index] - delta;
              array[index] = value < 0 ? 0 : value > 255 ? 255 : value;
            }
          }
        }
        return result;
      }
    );
  }
  if (typeof AudioBuffer === "function") {
    // Perturb each channel exactly once: repeated reads must return byte-identical samples, and two
    // renderings of the same graph must produce the same noisy buffer.
    const NOISED_CHANNELS = new WeakMap();
    wrapMethod(AudioBuffer.prototype, "getChannelData", original =>
      function getChannelData(channel) {
        const data = original.call(this, channel);
        let applied = NOISED_CHANNELS.get(this);
        if (!applied) {
          applied = new Set();
          NOISED_CHANNELS.set(this, applied);
        }
        if (!applied.has(channel) && data && data.length) {
          for (let index = 0; index < data.length; index += 997) {
            data[index] += audioDelta(index) / 10000;
          }
          applied.add(channel);
        }
        return data;
      }
    );
  }

  // ---------------------------------------------------------------- font set
  const fonts = Array.isArray(cfg.fonts) ? cfg.fonts : [];
  const fontLookup = new Map();
  for (const name of fonts) fontLookup.set(String(name).toLowerCase(), name);
  const familyOf = fontShorthand => {
    if (typeof fontShorthand !== "string") return null;
    const match = /(?:^|\s)(?:"([^"]+)"|'([^']+)'|([A-Za-z][A-Za-z0-9 _-]*))\s*(?:,|$)/.exec(fontShorthand);
    const value = match ? match[1] || match[2] || match[3] : null;
    return value ? value.trim() : null;
  };
  const fontDelta = family => {
    let hash = 2166136261;
    const key = String(family).toLowerCase();
    for (let index = 0; index < key.length; index++) {
      hash = Math.imul(hash ^ key.charCodeAt(index), 16777619) >>> 0;
    }
    return 0.35 + (hash % 60) / 100;
  };

  if (typeof CanvasRenderingContext2D === "function") {
    wrapMethod(CanvasRenderingContext2D.prototype, "measureText", original =>
      function measureText(text) {
        const metrics = original.call(this, text);
        const family = familyOf(this.font);
        if (!family || !fontLookup.has(family.toLowerCase())) return metrics;
        const delta = fontDelta(family) * String(text).length;
        return new Proxy(metrics, {
          get(target, prop, receiver) {
            if (prop === "width") return target.width + delta;
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
    );
  }
  if (typeof FontFaceSet === "function") {
    wrapMethod(FontFaceSet.prototype, "check", original =>
      function check(font, text) {
        const family = familyOf(font);
        if (family && fontLookup.has(family.toLowerCase())) return true;
        return original.call(this, font, text);
      }
    );
  }

  // ---------------------------------------------------------------- speech voices
  if (typeof SpeechSynthesis === "function" && Array.isArray(cfg.voices) && cfg.voices.length) {
    const voices = cfg.voices.map(entry => {
      const voice = Object.create(SpeechSynthesisVoice.prototype);
      for (const key of ["name", "lang", "voiceURI", "localService", "default"]) {
        define(voice, key, { value: entry[key], enumerable: true, configurable: true });
      }
      return voice;
    });
    wrapMethod(SpeechSynthesis.prototype, "getVoices", () => function getVoices() {
      return voices.slice();
    });
  }
}

/** The page-side init function as source text. The Python SDK vendors this exact string. */
export const FINGERPRINT_INIT_SOURCE = fingerprintInit.toString();

/** Serialise the fingerprint init function for addInitScript(). */
export function buildFingerprintScript(fingerprint) {
  if (!fingerprint) return null;
  const config = {
    hardwareConcurrency: fingerprint.hardwareConcurrency,
    deviceMemory: fingerprint.deviceMemory,
    platform: fingerprint.platform,
    languages: fingerprint.languages,
    uaData: fingerprint.uaData || null,
    screen: fingerprint.screen,
    webgl: fingerprint.webgl,
    canvasSeed: fingerprint.canvasSeed,
    audioSeed: fingerprint.audioSeed,
    fonts: fingerprint.fonts,
    voices: fingerprint.speechVoices,
  };
  return "(" + fingerprintInit.toString() + ")(" + JSON.stringify(config) + ");";
}
