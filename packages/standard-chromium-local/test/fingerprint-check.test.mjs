import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { chromium } from "playwright";
import { startSocks5 } from "./helpers/socks5.mjs";

const script = fileURLToPath(new URL("../../../linux/fingerprint-check.mjs", import.meta.url));
const { buildReport, expectedAlignment, parseArgs } = await import(pathToFileURL(script).href);
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const canRunHeadful =
  Boolean(process.env.DISPLAY) || (process.platform === "linux" && spawnSync("which", ["Xvfb"], { stdio: "ignore" }).status === 0);

const CLEAN_ENV = { ...process.env };
for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
  delete CLEAN_ENV[key];
}

function runCheck(args, { timeoutMs = 90000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"], env: CLEAN_ENV });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`fingerprint-check timed out: ${args.join(" ")}\n${stderr}`));
    }, timeoutMs);
    child.on("close", code => {
      clearTimeout(timer);
      let report = null;
      try {
        report = JSON.parse(stdout);
      } catch {
        // usage errors print no JSON
      }
      resolve({ code, stdout, stderr, report });
    });
  });
}

function startGeoServer(payload) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

const EXPECTED_FIELDS = [
  "navigator.webdriver",
  "navigator.userAgent",
  "navigator.platform",
  "navigator.languages",
  "navigator.hardwareConcurrency",
  "navigator.deviceMemory",
  "navigator.plugins.length",
  "navigator.mimeTypes.length",
  "window.chrome",
  "chrome.runtime",
  "permissions.notifications",
  "Intl.timeZone",
  "Intl.locale",
  "screen.width",
  "screen.height",
  "screen.availWidth",
  "screen.availHeight",
  "screen.colorDepth",
  "window.devicePixelRatio",
  "webgl.UNMASKED_VENDOR_WEBGL",
  "webgl.UNMASKED_RENDERER_WEBGL",
  "speechSynthesis.voices",
  "http.Accept-Language",
];

describe("fingerprint-check (read-only self-check) logic", () => {
  it("parses options, including the headful preset and webrtc policy", () => {
    const opts = parseArgs(["--region", "JP", "--geoip", "--headful", "--webrtc", "default_public_interface_only", "--proxy", "socks5://127.0.0.1:1"]);
    assert.equal(opts.region, "JP");
    assert.equal(opts.geoip, true);
    assert.equal(opts.headless, false);
    assert.equal(opts.xvfb, "auto");
    assert.equal(opts.webrtc, "default_public_interface_only");
    assert.deepEqual(opts.proxies, ["socks5://127.0.0.1:1"]);
    assert.equal(parseArgs([]).headless, undefined);
    assert.throws(() => parseArgs(["--bogus"]), /Unknown option/);
    assert.throws(() => parseArgs(["--region"]), /requires/);
    assert.throws(() => parseArgs(["https://example.com/"]), /Unexpected argument/);
  });

  it("derives the applied alignment as explicit option > region > geoip", () => {
    const geo = { country: "MX", locale: "es-MX", timezoneId: "America/Mexico_City" };
    assert.deepEqual(expectedAlignment({ region: "JP" }, geo), {
      locale: "ja-JP", localeSource: "region JP", timezoneId: "Asia/Tokyo", timezoneSource: "region JP",
    });
    assert.equal(expectedAlignment({}, geo).locale, "es-MX");
    assert.equal(expectedAlignment({ region: "JP", locale: "de-DE" }, geo).locale, "de-DE");
    assert.equal(expectedAlignment({}, null).locale, null);
  });

  it("buildReport flags real inconsistencies and never asserts against navigator.webdriver", () => {
    const raw = {
      "navigator.webdriver": true,
      "navigator.userAgent": "UA",
      "navigator.languages": ["en-US"],
      "Intl.timeZone": "America/New_York",
      "Intl.timeZone.expectedCanonical": "Asia/Tokyo",
      "Intl.locale": "en-US",
      "permissions.notifications": { notificationPermission: "denied", queryState: "prompt", error: null },
      webgl: { available: false },
    };
    const { fields, alignment } = buildReport({
      raw,
      acceptLanguageHeader: "en-US",
      expected: { locale: "ja-JP", localeSource: "region JP", timezoneId: "Asia/Tokyo", timezoneSource: "region JP" },
    });
    assert.equal(alignment.allConsistent, false);
    assert.deepEqual(alignment.failed, ["Intl.timeZone", "Intl.locale", "navigator.languages", "http.Accept-Language"]);
    assert.equal(fields["navigator.webdriver"].value, true);
    assert.equal("consistent" in fields["navigator.webdriver"], false);
    assert.equal(fields["permissions.notifications"].consistent, false);
    assert.equal(fields["permissions.notifications"].informational, true);
    assert.equal(alignment.assertions, 4);
  });

  it("buildReport fails self-check when generated profile timezone disagrees with exit geoip timezone", () => {
    const raw = {
      "navigator.webdriver": false,
      "navigator.userAgent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      "navigator.languages": ["en-US", "en"],
      "Intl.timeZone": "America/New_York",
      "Intl.timeZone.expectedCanonical": "America/New_York",
      "Intl.locale": "en-US",
      "permissions.notifications": { notificationPermission: "default", queryState: "prompt", error: null },
      webgl: { available: true, vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)" },
    };
    const exitGeo = { country: "US", locale: "en-US", timezoneId: "America/New_York" };
    const mismatched = buildReport({
      raw,
      acceptLanguageHeader: "en-US,en;q=0.9",
      expected: expectedAlignment({}, exitGeo),
      exitGeo,
      fingerprintInfo: { timezoneId: "America/Anchorage", locale: "en-US" },
    });
    assert.equal(mismatched.alignment.allConsistent, false);
    assert.ok(mismatched.alignment.failed.includes("profile.timezoneId"));
    assert.equal(mismatched.fields["profile.timezoneId"].consistent, false);
    assert.equal(mismatched.fields["profile.timezoneId"].value, "America/Anchorage");
    assert.equal(mismatched.fields["profile.timezoneId"].expected, "America/New_York");

    const matched = buildReport({
      raw,
      acceptLanguageHeader: "en-US,en;q=0.9",
      expected: expectedAlignment({}, exitGeo),
      exitGeo,
      fingerprintInfo: { timezoneId: "America/New_York", locale: "en-US" },
    });
    assert.equal(matched.alignment.allConsistent, true);
    assert.equal(matched.fields["profile.timezoneId"].consistent, true);
  });
});

describe("fingerprint-check against real Chromium", { skip: !hasChromium }, () => {
  it("reports every field, honestly reports navigator.webdriver, and region alignment is self-consistent", async () => {
    const { code, report, stderr } = await runCheck(["--region", "JP"]);
    assert.equal(code, 0, stderr);
    assert.equal(report.error, null);
    for (const name of EXPECTED_FIELDS) assert.ok(name in report.fields, `missing field ${name}`);
    assert.equal(report.fields["navigator.webdriver"].value, true, "standard automation leaves webdriver true; it must be reported, not hidden");
    assert.equal(report.summary.webdriver, true);
    assert.match(report.fields["navigator.userAgent"].value, /Chrome\/\d+/);
    assert.equal(report.fields["Intl.timeZone"].value, "Asia/Tokyo");
    assert.equal(report.fields["Intl.timeZone"].consistent, true);
    assert.equal(report.fields["Intl.locale"].value, "ja-JP");
    assert.equal(report.fields["Intl.locale"].consistent, true);
    assert.equal(report.fields["http.Accept-Language"].consistent, true);
    assert.match(report.fields["http.Accept-Language"].value, /^ja/);
    assert.equal(report.fields["navigator.languages"].consistent, true);
    assert.equal(typeof report.fields["screen.width"].value, "number");
    assert.equal(typeof report.fields["window.chrome"].value.present, "boolean");
    assert.equal(typeof report.fields["chrome.runtime"].value.present, "boolean");
    assert.equal(report.alignment.allConsistent, true);
    assert.equal(report.alignment.assertions, 4);
    assert.equal(report.summary.exitCode, 0);
  });

  it("with geoip (local endpoint) the applied locale/timezone/Accept-Language agree with the exit geo, via a SOCKS5 proxy", async () => {
    const geo = await startGeoServer({ ip: "203.0.113.9", country_code: "MX", timezone: "America/Mexico_City", latitude: 19.4, longitude: -99.1 });
    const socks = await startSocks5();
    try {
      const { code, report, stderr } = await runCheck(["--proxy", socks.url, "--geoip-endpoint", geo.url]);
      assert.equal(code, 0, stderr);
      assert.equal(report.exitGeo.country, "MX");
      assert.equal(report.exit.ip, "203.0.113.9");
      assert.equal(report.fields["Intl.timeZone"].value, "America/Mexico_City");
      assert.equal(report.fields["Intl.locale"].value, "es-MX");
      assert.match(report.fields["http.Accept-Language"].value, /^es/);
      assert.equal(report.alignment.expected.localeSource, "geoip MX");
      assert.equal(report.alignment.allConsistent, true);
      assert.equal(report.fields["navigator.webdriver"].value, true);
    } finally {
      await socks.close();
      geo.server.close();
    }
  });

  it("without region/geoip nothing is asserted, and an expectation that does not match exits 1", async () => {
    const plain = await runCheck([]);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(plain.report.alignment.assertions, 0);
    assert.equal(plain.report.fields["Intl.timeZone"].consistent, null);
    assert.equal(plain.report.fields["navigator.webdriver"].value, true);

    const mismatch = await runCheck(["--region", "JP", "--expect-locale", "fr-FR"]);
    assert.equal(mismatch.code, 1);
    assert.equal(mismatch.report.alignment.allConsistent, false);
    assert.ok(mismatch.report.alignment.failed.includes("Intl.locale"));
    assert.equal(mismatch.report.summary.exitCode, 1);
  });

  it("failed geoip lookup is reported as a warning and not as an inconsistency; usage errors exit 2", async () => {
    const dead = await runCheck(["--geoip-endpoint", "http://127.0.0.1:1/"]);
    assert.equal(dead.code, 0, dead.stderr);
    assert.equal(dead.report.alignment.assertions, 0);
    assert.match(dead.report.warnings[0], /geoip lookup produced no data/);
    const usage = await runCheck(["--bogus"]);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /Unknown option/);
    const bad = await runCheck(["--region", "ZZ"]);
    assert.equal(bad.code, 2);
    assert.match(bad.report.error, /Unsupported region/);
  });

  it("starts with webrtcLeakPrevention and the headful preset", { skip: !canRunHeadful }, async () => {
    const { code, report, stderr } = await runCheck(["--region", "US", "--webrtc", "--headful"]);
    assert.equal(code, 0, stderr);
    assert.equal(report.runtime.webrtcLeakPrevention, true);
    assert.equal(report.runtime.headless, false);
    assert.equal(report.fields["navigator.webdriver"].value, true);
  });

  it("with --stealth and a US East proxy exit, aligns profile timezone, Intl.timeZone, locale and Accept-Language to exit geoip", async () => {
    const geo = await startGeoServer({
      ip: "198.51.100.88",
      country_code: "US",
      timezone: "America/New_York",
      latitude: 40.7128,
      longitude: -74.006,
    });
    const socks = await startSocks5();
    try {
      const { code, report, stderr } = await runCheck(["--stealth", "--proxy", socks.url, "--geoip-endpoint", geo.url]);
      assert.equal(code, 0, stderr);
      assert.equal(report.exitGeo.timezoneId, "America/New_York");
      assert.equal(report.stealth.fingerprint.timezoneId, "America/New_York");
      assert.equal(report.fields["profile.timezoneId"].value, "America/New_York");
      assert.equal(report.fields["profile.timezoneId"].consistent, true);
      assert.equal(report.fields["Intl.timeZone"].value, "America/New_York");
      assert.equal(report.fields["Intl.timeZone"].consistent, true);
      assert.equal(report.fields["Intl.locale"].value, "en-US");
      assert.match(report.fields["http.Accept-Language"].value, /^en-US/i);
      assert.equal(report.alignment.allConsistent, true);
      assert.equal(report.summary.allConsistent, true);
      assert.equal(report.fields["webgl.UNMASKED_VENDOR_WEBGL"].value, report.stealth.fingerprint.webgl.vendor);
      assert.equal(report.fields["webgl.UNMASKED_RENDERER_WEBGL"].value, report.stealth.fingerprint.webgl.renderer);
      assert.equal(report.fields["webgl.UNMASKED_VENDOR_WEBGL"].consistent, true);
      assert.equal(report.fields["webgl.UNMASKED_RENDERER_WEBGL"].consistent, true);
      assert.doesNotMatch(report.fields["webgl.UNMASKED_RENDERER_WEBGL"].value, /llvmpipe|swiftshader/i);
    } finally {
      await socks.close();
      geo.server.close();
    }
  });

  it("buildReport fails alignment when observed WebGL differs from profile WebGL", () => {
    const raw = {
      "navigator.webdriver": false,
      "navigator.userAgent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      "navigator.platform": "Linux x86_64",
      "navigator.language": "en-US",
      "navigator.languages": ["en-US", "en"],
      "Intl.locale": "en-US",
      "Intl.timeZone": "America/New_York",
      webgl: {
        available: true,
        vendor: "Google Inc. (Mesa)",
        renderer: "ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits), OpenGL 4.5)",
      },
    };
    const report = buildReport({
      raw,
      acceptLanguageHeader: "en-US,en;q=0.9",
      expected: { locale: "en-US", localeSource: "geoip US", timezoneId: "America/New_York", timezoneSource: "geoip US" },
      exitGeo: { timezoneId: "America/New_York", country: "US", locale: "en-US" },
      fingerprintInfo: {
        timezoneId: "America/New_York",
        locale: "en-US",
        webgl: {
          vendor: "Google Inc. (Intel)",
          renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)",
        },
      },
      stealth: true,
      fingerprint: true,
    });
    assert.equal(report.alignment.allConsistent, false);
    assert.equal(report.fields["webgl.UNMASKED_VENDOR_WEBGL"].consistent, false);
    assert.equal(report.fields["webgl.UNMASKED_RENDERER_WEBGL"].consistent, false);
  });
});
