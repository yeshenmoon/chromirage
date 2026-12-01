import { existsSync, realpathSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Read-only self-check. It launches the standard Playwright Chromium, reads what the browser exposes to web
// content, and compares the locale/timezone/Accept-Language surfaces with the region/geoip alignment the wrapper
// applied. It never modifies, hides or spoofs any value (navigator.webdriver stays whatever automation makes it).

const here = dirname(fileURLToPath(import.meta.url));
const bundleEntry = resolve(here, "node_modules/standard-chromium-local/index.js");
const repoEntry = resolve(here, "../packages/standard-chromium-local/index.js");
const modulePath = existsSync(bundleEntry) ? bundleEntry : repoEntry;

const { headfulPreset, launchContext, resolveRegionSettings } = await import(pathToFileURL(modulePath).href);

const EXIT_OK = 0;
const EXIT_INCONSISTENT = 1;
const EXIT_ERROR = 2;

const WEBRTC_POLICIES = ["disable_non_proxied_udp", "default_public_interface_only"];

export function parseArgs(argv) {
  const opts = {
    proxies: [],
    region: undefined,
    geoip: false,
    geoipEndpoint: undefined,
    caCert: undefined,
    xvfb: false,
    headless: undefined,
    webrtc: false,
    locale: undefined,
    timezone: undefined,
    expectLocale: undefined,
    expectTimezone: undefined,
    timeoutMs: 30000,
    help: false,
  };
  const need = (i, flag, what) => {
    const value = argv[i];
    if (!value) throw new Error(`${flag} requires ${what}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--proxy") {
      opts.proxies.push(need(++i, arg, "a URL argument"));
    } else if (arg === "--region") {
      opts.region = need(++i, arg, "a country code (e.g. US, JP, MX)");
    } else if (arg === "--geoip") {
      opts.geoip = true;
    } else if (arg === "--geoip-endpoint") {
      opts.geoipEndpoint = need(++i, arg, "an HTTP(S) URL");
      opts.geoip = true;
    } else if (arg === "--ca-cert") {
      opts.caCert = resolve(need(++i, arg, "a PEM file path"));
    } else if (arg === "--xvfb") {
      opts.xvfb = true;
    } else if (arg === "--headful") {
      Object.assign(opts, headfulPreset());
    } else if (arg === "--webrtc") {
      const next = argv[i + 1];
      if (WEBRTC_POLICIES.includes(next)) {
        opts.webrtc = next;
        i++;
      } else {
        opts.webrtc = true;
      }
    } else if (arg === "--locale") {
      opts.locale = need(++i, arg, "a locale such as ja-JP");
    } else if (arg === "--timezone") {
      opts.timezone = need(++i, arg, "an IANA timezone such as Asia/Tokyo");
    } else if (arg === "--expect-locale") {
      opts.expectLocale = need(++i, arg, "a locale such as ja-JP");
    } else if (arg === "--expect-timezone") {
      opts.expectTimezone = need(++i, arg, "an IANA timezone such as Asia/Tokyo");
    } else if (arg === "--timeout") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--timeout requires a positive millisecond number");
      opts.timeoutMs = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.error(
    "Usage: bash doctor.sh --fingerprint [--proxy <url>]... [--region <CC>] [--geoip] [--geoip-endpoint <url>] [--ca-cert <pem>] [--xvfb] [--headful] [--webrtc [disable_non_proxied_udp|default_public_interface_only]] [--locale <tag>] [--timezone <IANA>] [--expect-locale <tag>] [--expect-timezone <IANA>] [--timeout <ms>]\n" +
      "Read-only: prints one JSON report of the values the browser exposes to web content and checks that locale, timezone and Accept-Language agree with the region/geoip alignment that was applied.\n" +
      "Exit codes: 0 = every applicable consistency assertion passed; 1 = an alignment inconsistency was found; 2 = usage error or the check could not run.\n" +
      "navigator.webdriver is reported as the browser exposes it (true under standard automation); it is never hidden and never counted as a failure."
  );
}

const primarySubtag = tag => (typeof tag === "string" ? tag.trim().split(/[-_]/)[0].toLowerCase() : "");

function firstAcceptLanguage(header) {
  if (typeof header !== "string") return null;
  const first = header.split(",")[0]?.split(";")[0]?.trim();
  return first || null;
}

/** Page-side reader. Only reads; nothing here assigns to any browser object. */
async function collectInPage(expectedTimezone) {
  const out = {};
  const read = (key, fn) => {
    try {
      out[key] = fn();
    } catch (error) {
      out[key] = { error: String(error && error.message ? error.message : error) };
    }
  };

  read("navigator.webdriver", () => navigator.webdriver);
  read("navigator.userAgent", () => navigator.userAgent);
  read("navigator.platform", () => navigator.platform);
  read("navigator.language", () => navigator.language);
  read("navigator.languages", () => Array.from(navigator.languages || []));
  read("navigator.hardwareConcurrency", () => navigator.hardwareConcurrency ?? null);
  read("navigator.deviceMemory", () => navigator.deviceMemory ?? null);
  read("navigator.plugins.length", () => navigator.plugins.length);
  read("navigator.mimeTypes.length", () => navigator.mimeTypes.length);
  read("window.chrome", () => {
    const present = typeof window.chrome !== "undefined" && window.chrome !== null;
    return { present, keys: present ? Object.keys(window.chrome).sort() : [] };
  });
  read("chrome.runtime", () => {
    const present = typeof window.chrome !== "undefined" && window.chrome !== null && typeof window.chrome.runtime !== "undefined";
    return {
      present,
      type: present ? typeof window.chrome.runtime : "undefined",
      keys: present && window.chrome.runtime ? Object.keys(window.chrome.runtime).sort() : [],
    };
  });
  read("Intl.timeZone", () => Intl.DateTimeFormat().resolvedOptions().timeZone);
  read("Intl.locale", () => Intl.DateTimeFormat().resolvedOptions().locale);
  read("Intl.timeZone.expectedCanonical", () =>
    expectedTimezone ? new Intl.DateTimeFormat("en", { timeZone: expectedTimezone }).resolvedOptions().timeZone : null
  );
  read("screen.width", () => screen.width);
  read("screen.height", () => screen.height);
  read("screen.availWidth", () => screen.availWidth);
  read("screen.availHeight", () => screen.availHeight);
  read("screen.colorDepth", () => screen.colorDepth);
  read("window.devicePixelRatio", () => window.devicePixelRatio);
  read("webgl", () => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return { available: false, vendor: null, renderer: null };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      available: true,
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
    };
  });
  read("speechSynthesis.voices", () => (typeof speechSynthesis === "undefined" ? null : speechSynthesis.getVoices().length));

  let queryState = null;
  let queryError = null;
  try {
    queryState = (await navigator.permissions.query({ name: "notifications" })).state;
  } catch (error) {
    queryError = String(error && error.message ? error.message : error);
  }
  let notificationPermission = null;
  try {
    notificationPermission = typeof Notification === "undefined" ? null : Notification.permission;
  } catch (error) {
    queryError = queryError || String(error && error.message ? error.message : error);
  }
  out["permissions.notifications"] = { notificationPermission, queryState, error: queryError };
  return out;
}

function field(value, extra = {}) {
  return { value, ...extra };
}

/** Pure: turns raw page values + the applied alignment into the report fields and assertions. */
export function buildReport({ raw, acceptLanguageHeader, expected }) {
  const fields = {};
  const checks = [];
  const assertField = (name, entry, check) => {
    fields[name] = entry;
    if (check) checks.push({ field: name, ...check });
  };

  const webdriver = raw["navigator.webdriver"];
  fields["navigator.webdriver"] = field(webdriver, {
    note: "reported as exposed by the browser; this package does not hide it (true under standard automation)",
  });
  for (const key of [
    "navigator.userAgent",
    "navigator.platform",
    "navigator.hardwareConcurrency",
    "navigator.deviceMemory",
    "navigator.plugins.length",
    "navigator.mimeTypes.length",
    "screen.width",
    "screen.height",
    "screen.availWidth",
    "screen.availHeight",
    "screen.colorDepth",
    "window.devicePixelRatio",
    "speechSynthesis.voices",
  ]) {
    fields[key] = field(raw[key]);
  }
  fields["window.chrome"] = field(raw["window.chrome"]);
  fields["chrome.runtime"] = field(raw["chrome.runtime"]);
  fields["webgl.UNMASKED_VENDOR_WEBGL"] = field(raw.webgl?.vendor ?? null, { available: Boolean(raw.webgl?.available) });
  fields["webgl.UNMASKED_RENDERER_WEBGL"] = field(raw.webgl?.renderer ?? null, { available: Boolean(raw.webgl?.available) });

  const perm = raw["permissions.notifications"];
  const permissionPairs = new Set(["default:prompt", "granted:granted", "denied:denied"]);
  const permissionConsistent =
    perm.notificationPermission === null || perm.queryState === null
      ? null
      : permissionPairs.has(`${perm.notificationPermission}:${perm.queryState}`);
  fields["permissions.notifications"] = field(perm, {
    consistent: permissionConsistent,
    informational: true,
    reason:
      permissionConsistent === null
        ? "Notification.permission or permissions.query unavailable"
        : permissionConsistent
          ? "Notification.permission and permissions.query agree"
          : "Notification.permission and permissions.query disagree (reported only, not an alignment assertion)",
  });

  const align = expected;
  const noExpectation = "no region/geoip/locale/timezone alignment was requested";

  const tz = raw["Intl.timeZone"];
  if (align.timezoneId) {
    const rawCanonical = raw["Intl.timeZone.expectedCanonical"];
    const canonical = typeof rawCanonical === "string" && rawCanonical ? rawCanonical : align.timezoneId;
    const ok = tz === canonical;
    assertField("Intl.timeZone", field(tz, {
      expected: align.timezoneId,
      consistent: ok,
      reason: ok
        ? `matches the context timezoneId from ${align.timezoneSource}`
        : `Intl timezone ${tz} differs from the context timezoneId ${align.timezoneId} (${align.timezoneSource})`,
    }), { consistent: ok });
  } else {
    fields["Intl.timeZone"] = field(tz, { consistent: null, reason: noExpectation });
  }

  const intlLocale = raw["Intl.locale"];
  const languages = raw["navigator.languages"];
  if (align.locale) {
    const want = primarySubtag(align.locale);
    const okLocale = primarySubtag(intlLocale) === want;
    assertField("Intl.locale", field(intlLocale, {
      expected: align.locale,
      exactMatch: intlLocale === align.locale,
      consistent: okLocale,
      reason: okLocale
        ? `primary language "${want}" matches the context locale from ${align.localeSource}`
        : `Intl locale ${intlLocale} primary language differs from the context locale ${align.locale} (${align.localeSource})`,
    }), { consistent: okLocale });

    const first = Array.isArray(languages) ? languages[0] : null;
    const okLanguages = primarySubtag(first) === want;
    assertField("navigator.languages", field(languages, {
      expected: align.locale,
      consistent: okLanguages,
      reason: okLanguages
        ? `first language "${first}" matches the context locale primary language "${want}"`
        : `first language ${first} differs from the context locale ${align.locale}`,
    }), { consistent: okLanguages });

    const headerFirst = firstAcceptLanguage(acceptLanguageHeader);
    const okHeader = headerFirst !== null && primarySubtag(headerFirst) === want;
    assertField("http.Accept-Language", field(acceptLanguageHeader ?? null, {
      expected: align.locale,
      consistent: okHeader,
      reason: okHeader
        ? `primary language "${want}" matches the request header`
        : `Accept-Language ${acceptLanguageHeader ?? "<absent>"} does not start with the context locale ${align.locale}`,
    }), { consistent: okHeader });
  } else {
    fields["Intl.locale"] = field(intlLocale, { consistent: null, reason: noExpectation });
    fields["navigator.languages"] = field(languages, { consistent: null, reason: noExpectation });
    fields["http.Accept-Language"] = field(acceptLanguageHeader ?? null, { consistent: null, reason: noExpectation });
  }

  const failed = checks.filter(item => item.consistent === false);
  return {
    fields,
    alignment: {
      expected: {
        locale: align.locale ?? null,
        localeSource: align.localeSource ?? null,
        timezoneId: align.timezoneId ?? null,
        timezoneSource: align.timezoneSource ?? null,
      },
      assertions: checks.length,
      failed: failed.map(item => item.field),
      allConsistent: failed.length === 0,
    },
  };
}

/** Which locale/timezone the wrapper applied to the context: explicit option > region preset > geoip. */
export function expectedAlignment(opts, exitGeo) {
  const region = opts.region ? resolveRegionSettings(opts.region) : null;
  const pick = (explicit, explicitSource, fromRegion, fromGeo) => {
    if (explicit) return [explicit, explicitSource];
    if (fromRegion) return [fromRegion, `region ${region.region}`];
    if (fromGeo) return [fromGeo, `geoip ${exitGeo?.country ?? ""}`.trim()];
    return [null, null];
  };
  const [locale, localeSource] = opts.expectLocale
    ? [opts.expectLocale, "--expect-locale"]
    : pick(opts.locale, "--locale", region?.locale, exitGeo?.locale);
  const [timezoneId, timezoneSource] = opts.expectTimezone
    ? [opts.expectTimezone, "--expect-timezone"]
    : pick(opts.timezone, "--timezone", region?.timezoneId, exitGeo?.timezoneId);
  return { locale, localeSource, timezoneId, timezoneSource };
}

function startHeaderServer() {
  return new Promise((resolveServer, reject) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>fingerprint-check</title></head><body>fingerprint-check</body></html>");
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveServer({ server, seen, port: server.address().port }));
  });
}

function emit(report, code) {
  report.summary.exitCode = code;
  process.exitCode = code;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, () => process.exit(code));
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exit(EXIT_ERROR);
  }
  if (opts.help) {
    printUsage();
    process.exit(EXIT_OK);
  }

  const report = {
    timestamp: new Date().toISOString(),
    mode: "read-only self-check of the standard Playwright Chromium; no value is modified, hidden or spoofed",
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      region: opts.region || null,
      geoip: opts.geoip,
      proxyCount: opts.proxies.length,
      headless: opts.headless ?? null,
      xvfb: opts.xvfb,
      webrtcLeakPrevention: opts.webrtc,
      caCert: opts.caCert || null,
    },
    browser: null,
    exit: { ip: null, userAgent: null },
    exitGeo: null,
    fields: {},
    alignment: null,
    warnings: [],
    summary: { allConsistent: false, webdriver: null, exitCode: EXIT_ERROR },
    error: null,
  };

  let ctx;
  let headerServer;
  try {
    headerServer = await startHeaderServer();
    const proxyInput = opts.proxies.length === 0 ? undefined : opts.proxies.length === 1 ? opts.proxies[0] : opts.proxies;
    const geoipOption = opts.geoip
      ? opts.geoipEndpoint
        ? { endpoint: opts.geoipEndpoint, timeoutMs: Math.min(opts.timeoutMs, 8000) }
        : true
      : false;
    ctx = await launchContext({
      proxy: proxyInput,
      region: opts.region,
      geoip: geoipOption,
      xvfb: opts.xvfb,
      ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
      ...(opts.webrtc ? { webrtcLeakPrevention: opts.webrtc } : {}),
      ...(opts.locale ? { locale: opts.locale } : {}),
      ...(opts.timezone ? { timezoneId: opts.timezone } : {}),
      caCertPath: opts.caCert,
      proxyHealthCheck: false,
      timeout: opts.timeoutMs,
    });
    report.exitGeo = typeof ctx.exitGeo === "function" ? ctx.exitGeo() : null;
    if (opts.geoip && (!report.exitGeo || report.exitGeo.source === "unavailable")) {
      report.warnings.push(
        `geoip lookup produced no data (${report.exitGeo?.error || "unknown error"}); no geoip alignment was applied, so none is asserted`
      );
    }
    const expected = expectedAlignment(opts, report.exitGeo);

    const page = await ctx.newPage();
    const target = `http://127.0.0.1:${headerServer.port}/`;
    await page.goto(target, { waitUntil: "load", timeout: opts.timeoutMs });
    report.browser = ctx.browser?.()?.version?.() ?? null;
    const raw = await page.evaluate(collectInPage, expected.timezoneId);
    const request = headerServer.seen.find(item => item.url === "/") || headerServer.seen[0];
    const built = buildReport({ raw, acceptLanguageHeader: request?.headers?.["accept-language"], expected });
    report.fields = built.fields;
    report.alignment = built.alignment;
    report.exit = { ip: report.exitGeo?.ip ?? null, userAgent: raw["navigator.userAgent"] ?? null };
    report.summary.allConsistent = built.alignment.allConsistent;
    report.summary.webdriver = raw["navigator.webdriver"];
  } catch (err) {
    report.error = err?.message || String(err);
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    if (headerServer) await new Promise(done => headerServer.server.close(done));
  }

  if (report.error) return emit(report, EXIT_ERROR);
  emit(report, report.alignment.allConsistent ? EXIT_OK : EXIT_INCONSISTENT);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch(err => {
    console.error(`fingerprint-check failed: ${err?.stack || err}`);
    process.exit(EXIT_ERROR);
  });
}
