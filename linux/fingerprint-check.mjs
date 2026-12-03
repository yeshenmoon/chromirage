import { existsSync, realpathSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Fingerprint self-check. It launches the standard Playwright Chromium, reads what the browser exposes to web
// content, compares the locale/timezone/Accept-Language surfaces with the region/geoip alignment the wrapper
// applied, and (with --stealth) asserts that every fingerprint field is coherent with every other one:
// User-Agent / navigator.platform / userAgentData / WebGL / Intl locale+timezone / screen chain / permission
// surfaces / speech voices / patch integrity. Without --stealth nothing is modified, hidden or spoofed.

const here = dirname(fileURLToPath(import.meta.url));
const bundleEntry = resolve(here, "node_modules/standard-chromium-local/index.js");
const repoEntry = resolve(here, "../packages/standard-chromium-local/index.js");
const modulePath = existsSync(bundleEntry) ? bundleEntry : repoEntry;

const { assertFingerprintCoherence, collectPageSnapshot, headfulPreset, launchContext, resolveRegionSettings } =
  await import(pathToFileURL(modulePath).href);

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
    stealth: false,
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
    } else if (arg === "--stealth") {
      opts.stealth = true;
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
    "Usage: bash doctor.sh --fingerprint [--proxy <url>]... [--region <CC>] [--geoip] [--geoip-endpoint <url>] [--ca-cert <pem>] [--xvfb] [--headful] [--stealth] [--webrtc [disable_non_proxied_udp|default_public_interface_only]] [--locale <tag>] [--timezone <IANA>] [--expect-locale <tag>] [--expect-timezone <IANA>] [--timeout <ms>]\n" +
      "Prints one JSON report of the values the browser exposes to web content and asserts that locale, timezone and Accept-Language agree with the region/geoip alignment that was applied.\n" +
      "With --stealth it enables the stealth + fingerprint layers and additionally asserts every cross-field rule: UA <-> navigator.platform <-> userAgentData <-> WebGL <-> Intl locale/timezone <-> screen chain <-> permissions <-> voices <-> patch integrity <-> noise determinism.\n" +
      "Exit codes: 0 = every applicable consistency assertion passed; 1 = an alignment/coherence inconsistency was found; 2 = usage error or the check could not run.\n" +
      "Without --stealth, navigator.webdriver is reported as exposed (true under standard automation)."
  );
}

const primarySubtag = tag => (typeof tag === "string" ? tag.trim().split(/[-_]/)[0].toLowerCase() : "");

function firstAcceptLanguage(header) {
  if (typeof header !== "string") return null;
  const first = header.split(",")[0]?.split(";")[0]?.trim();
  return first || null;
}

function field(value, extra = {}) {
  return { value, ...extra };
}

/** Pure: turns raw page values + the applied alignment into the report fields and assertions. */
export function buildReport({
  raw,
  acceptLanguageHeader,
  expected,
  exitGeo = null,
  fingerprintInfo = null,
  stealth = false,
  fingerprint = false,
  probeFonts = [],
}) {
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
  const profileWebgl =
    fingerprintInfo && fingerprintInfo.webgl && fingerprintInfo.webgl.vendor && fingerprintInfo.webgl.renderer
      ? fingerprintInfo.webgl
      : null;
  if (profileWebgl) {
    const observedVendor = raw.webgl?.vendor ?? null;
    const observedRenderer = raw.webgl?.renderer ?? null;
    const okVendor = observedVendor === profileWebgl.vendor;
    const okRenderer = observedRenderer === profileWebgl.renderer;
    assertField(
      "webgl.UNMASKED_VENDOR_WEBGL",
      field(observedVendor, {
        available: Boolean(raw.webgl?.available),
        expected: profileWebgl.vendor,
        consistent: okVendor,
        reason: okVendor
          ? "observed WebGL vendor matches the generated profile"
          : `observed WebGL vendor (${observedVendor}) differs from profile (${profileWebgl.vendor})`,
      }),
      { consistent: okVendor }
    );
    assertField(
      "webgl.UNMASKED_RENDERER_WEBGL",
      field(observedRenderer, {
        available: Boolean(raw.webgl?.available),
        expected: profileWebgl.renderer,
        consistent: okRenderer,
        reason: okRenderer
          ? "observed WebGL renderer matches the generated profile"
          : `observed WebGL renderer (${observedRenderer}) differs from profile (${profileWebgl.renderer})`,
      }),
      { consistent: okRenderer }
    );
  } else {
    fields["webgl.UNMASKED_VENDOR_WEBGL"] = field(raw.webgl?.vendor ?? null, { available: Boolean(raw.webgl?.available) });
    fields["webgl.UNMASKED_RENDERER_WEBGL"] = field(raw.webgl?.renderer ?? null, { available: Boolean(raw.webgl?.available) });
  }

  const perm = raw["permissions.notifications"] || {};
  const permissionPairs = new Set(["default:prompt", "granted:granted", "denied:denied"]);
  const permissionConsistent =
    perm.notificationPermission == null || perm.queryState == null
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

  const geoTz = exitGeo && typeof exitGeo.timezoneId === "string" && exitGeo.timezoneId.trim() ? exitGeo.timezoneId.trim() : null;
  const profileTz =
    fingerprintInfo && typeof fingerprintInfo.timezoneId === "string" && fingerprintInfo.timezoneId.trim()
      ? fingerprintInfo.timezoneId.trim()
      : null;
  const explicitTimezoneOverride = Boolean(
    align.timezoneSource &&
      (/^--(?:timezone|expect-timezone)$/.test(align.timezoneSource) || align.timezoneSource.startsWith("region "))
  );
  const rawCanonical = raw["Intl.timeZone.expectedCanonical"];
  const effectiveTimezoneId = align.timezoneId || (!explicitTimezoneOverride ? geoTz : null);
  const effectiveTimezoneSource = align.timezoneId
    ? align.timezoneSource
    : geoTz
      ? `geoip ${exitGeo?.country ?? ""}`.trim()
      : null;

  const tz = raw["Intl.timeZone"];
  if (effectiveTimezoneId) {
    const canonical = typeof rawCanonical === "string" && rawCanonical ? rawCanonical : effectiveTimezoneId;
    const ok = tz === canonical || tz === effectiveTimezoneId;
    assertField("Intl.timeZone", field(tz, {
      expected: effectiveTimezoneId,
      consistent: ok,
      reason: ok
        ? `matches the context timezoneId from ${effectiveTimezoneSource}`
        : `Intl timezone ${tz} differs from the context timezoneId ${effectiveTimezoneId} (${effectiveTimezoneSource})`,
    }), { consistent: ok });
  } else {
    fields["Intl.timeZone"] = field(tz, { consistent: null, reason: noExpectation });
  }

  if (profileTz && geoTz && !explicitTimezoneOverride) {
    const geoCanonical =
      effectiveTimezoneId === geoTz && typeof rawCanonical === "string" && rawCanonical ? rawCanonical : geoTz;
    const okProfileTz = profileTz === geoTz || profileTz === geoCanonical;
    assertField("profile.timezoneId", field(profileTz, {
      expected: geoTz,
      consistent: okProfileTz,
      reason: okProfileTz
        ? `generated profile timezone ${profileTz} matches exit geoip timezone ${geoTz}`
        : `generated profile timezone ${profileTz} differs from exit geoip timezone ${geoTz}`,
    }), { consistent: okProfileTz });
  } else if (profileTz && align.timezoneId) {
    const canonical = typeof rawCanonical === "string" && rawCanonical ? rawCanonical : align.timezoneId;
    const okProfileTz = profileTz === align.timezoneId || profileTz === canonical;
    assertField("profile.timezoneId", field(profileTz, {
      expected: align.timezoneId,
      consistent: okProfileTz,
      reason: okProfileTz
        ? `generated profile timezone ${profileTz} matches expected timezone ${align.timezoneId} (${align.timezoneSource})`
        : `generated profile timezone ${profileTz} differs from expected timezone ${align.timezoneId} (${align.timezoneSource})`,
    }), { consistent: okProfileTz });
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

  // Everything a detector can observe, plus the cross-field assertions.
  for (const key of [
    "navigator.language",
    "screen.pixelDepth",
    "window.innerWidth",
    "window.innerHeight",
    "userAgentData",
    "speechSynthesis.firstVoice",
    "plugins.instanceofPluginArray",
    "mimeTypes.instanceofMimeTypeArray",
    "plugins.toStringTag",
    "plugins.first",
    "mimeTypes.first",
    "canvas.first",
    "canvas.second",
    "canvas.sameObject.twice",
    "audio.first",
    "audio.second",
    "fonts.probe",
  ]) {
    if (key in raw) fields[key] = field(raw[key]);
  }
  fields["integrity.nativeToString"] = field({
    "Function.prototype.toString": raw["integrity.functionToString.source"],
    "navigator.webdriver getter": raw["integrity.webdriver"] ? raw["integrity.webdriver"].getterSource : null,
    "HTMLCanvasElement.toDataURL": raw["integrity.canvas.toDataURL"],
    "CanvasRenderingContext2D.getImageData": raw["integrity.canvas.getImageData"],
    "CanvasRenderingContext2D.measureText": raw["integrity.canvas.measureText"],
    "Permissions.query": raw["integrity.permissions.query"],
    "SpeechSynthesis.getVoices": raw["integrity.speech.getVoices"],
    "RTCPeerConnection.createOffer": raw["integrity.rtc.createOffer"],
  });
  fields["integrity.descriptors"] = field({
    webdriver: raw["integrity.webdriver"],
    plugins: raw["integrity.plugins"],
    functionToString: raw["integrity.functionToString"],
    notificationPermission: raw["integrity.notification.permission"],
  });

  const consistency = assertFingerprintCoherence(raw, {
    stealth,
    fingerprint,
    probeFonts,
    aligned: Boolean(expected.locale || expected.timezoneId),
  });

  const failed = checks.filter(item => item.consistent === false);
  return {
    fields,
    consistency,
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
      stealth: opts.stealth,
      caCert: opts.caCert || null,
    },
    browser: null,
    exit: { ip: null, userAgent: null },
    exitGeo: null,
    fields: {},
    alignment: null,
    consistency: null,
    stealth: null,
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
      : undefined;
    ctx = await launchContext({
      proxy: proxyInput,
      region: opts.region,
      ...(geoipOption !== undefined ? { geoip: geoipOption } : {}),
      xvfb: opts.xvfb,
      ...(opts.stealth ? { stealth: true, fingerprint: true, permissions: ["camera", "microphone"] } : {}),
      ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
      ...(opts.webrtc ? { webrtcLeakPrevention: opts.webrtc } : {}),
      ...(opts.locale ? { locale: opts.locale } : {}),
      ...(opts.timezone ? { timezoneId: opts.timezone } : {}),
      caCertPath: opts.caCert,
      proxyHealthCheck: false,
      timeout: opts.timeoutMs,
    });
    report.exitGeo = typeof ctx.exitGeo === "function" ? ctx.exitGeo() : null;
    if ((opts.geoip || (opts.stealth && opts.proxies.length > 0 && !opts.region)) && (!report.exitGeo || report.exitGeo.source === "unavailable")) {
      report.warnings.push(
        `geoip lookup produced no data (${report.exitGeo?.error || "unknown error"}); no geoip alignment was applied, so none is asserted`
      );
    }
    const expected = expectedAlignment(opts, report.exitGeo);

    const page = await ctx.newPage();
    const target = `http://127.0.0.1:${headerServer.port}/`;
    await page.goto(target, { waitUntil: "load", timeout: opts.timeoutMs });
    report.browser = ctx.browser?.()?.version?.() ?? null;
    const fingerprintInfo = typeof ctx.fingerprintInfo === "function" ? ctx.fingerprintInfo() : null;
    const probeFonts = fingerprintInfo && Array.isArray(fingerprintInfo.fonts) ? fingerprintInfo.fonts : [];
    const raw = await collectPageSnapshot(page, {
      timezone: expected.timezoneId || report.exitGeo?.timezoneId || null,
      probeFonts,
      capture: Boolean(opts.stealth),
    });
    const request = headerServer.seen.find(item => item.url === "/") || headerServer.seen[0];
    const built = buildReport({
      raw,
      acceptLanguageHeader: request?.headers?.["accept-language"],
      expected,
      exitGeo: report.exitGeo,
      fingerprintInfo,
      stealth: Boolean(opts.stealth),
      fingerprint: Boolean(opts.stealth),
      probeFonts,
    });
    report.fields = built.fields;
    report.alignment = built.alignment;
    report.consistency = built.consistency;
    report.exit = { ip: report.exitGeo?.ip ?? null, userAgent: raw["navigator.userAgent"] ?? null };
    report.summary.allConsistent =
      built.alignment.allConsistent && (!opts.stealth || built.consistency.summary.allConsistent);
    report.summary.alignmentOk = built.alignment.allConsistent;
    report.summary.coherenceOk = built.consistency.summary.allConsistent;
    report.summary.consistency = built.consistency.summary;
    report.summary.webdriver = raw["navigator.webdriver"];
    report.stealth = {
      enabled: Boolean(opts.stealth),
      mode: opts.stealth ? "stealth + fingerprint layers on" : "off (read-only report)",
      fingerprint: fingerprintInfo,
    };
  } catch (err) {
    report.error = err?.message || String(err);
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    if (headerServer) await new Promise(done => headerServer.server.close(done));
  }

  if (report.error) return emit(report, EXIT_ERROR);
  const coherent = report.consistency ? report.consistency.summary.allConsistent : true;
  emit(report, report.alignment.allConsistent && coherent ? EXIT_OK : EXIT_INCONSISTENT);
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