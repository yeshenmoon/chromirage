import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { FINGERPRINT_COHERENCE_SOURCE, FINGERPRINT_SNAPSHOT_SOURCE } from "../consistency.js";
import { assertFingerprintCoherence, primarySubtag, regionSubtag } from "../consistency.js";

const NATIVE = "function name() { [native code] }";

function coherentRaw(overrides = {}) {
  const base = {
    "navigator.webdriver": false,
    "navigator.userAgent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    "navigator.platform": "MacIntel",
    "navigator.language": "ja-JP",
    "navigator.languages": ["ja-JP", "ja", "en"],
    "navigator.hardwareConcurrency": 8,
    "navigator.deviceMemory": 16,
    "navigator.plugins.length": 5,
    "navigator.mimeTypes.length": 2,
    "Intl.locale": "ja-JP",
    "Intl.timeZone": "Asia/Tokyo",
    "Intl.offsetMinutes": 540,
    "screen.width": 1512,
    "screen.height": 982,
    "screen.availWidth": 1512,
    "screen.availHeight": 957,
    "screen.colorDepth": 24,
    "screen.pixelDepth": 24,
    "window.devicePixelRatio": 2,
    "window.innerWidth": 1400,
    "window.innerHeight": 820,
    webgl: {
      available: true,
      vendor: "Google Inc. (Apple)",
      renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
    },
    userAgentData: {
      present: true,
      platform: "macOS",
      mobile: false,
      brands: [
        { brand: "Chromium", version: "159" },
        { brand: "Google Chrome", version: "159" },
      ],
    },
    "permissions.notifications": { notificationPermission: "default", queryState: "prompt", error: null },
    "speechSynthesis.voices": 4,
    "speechSynthesis.firstVoice": { name: "Kyoko", lang: "ja-JP" },
    "plugins.instanceofPluginArray": true,
    "mimeTypes.instanceofMimeTypeArray": true,
    "mimeTypes.first": { sameAsFirstPlugin: true },
    "canvas.first": { dataURL: "aaaa", imageData: "bbbb" },
    "canvas.second": { dataURL: "aaaa", imageData: "bbbb" },
    "canvas.sameObject.twice": { sameDataURL: true, sameImageData: true },
    "audio.first": "cccc",
    "audio.second": "cccc",
    "integrity.webdriver": {
      kind: "accessor",
      enumerable: true,
      configurable: true,
      hasSetter: false,
      getterSource: NATIVE,
    },
    "integrity.plugins": { kind: "accessor", enumerable: true, configurable: true, hasSetter: false },
    "integrity.functionToString": { kind: "data", enumerable: false, configurable: true, writable: true, hasSetter: false },
    "integrity.functionToString.source": NATIVE,
    "integrity.canvas.toDataURL": NATIVE,
    "integrity.canvas.getImageData": NATIVE,
    "integrity.canvas.measureText": NATIVE,
    "integrity.permissions.query": NATIVE,
    "integrity.rtc.createOffer": NATIVE,
    "integrity.speech.getVoices": NATIVE,
    "integrity.notification.permission": { kind: "accessor", enumerable: true, configurable: true, hasSetter: false, getterSource: NATIVE },
    "fonts.probe": { baseline: 371.04, widths: { Arial: 365.97 }, checked: { Arial: true } },
    "navigator.pdfViewerEnabled": true,
    "window.frame": { innerWidth: 1400, innerHeight: 820, outerWidth: 1400, outerHeight: 907 },
    "screen.edges": { availLeft: 0, availTop: 0 },
    "navigator.connection": { present: true, effectiveType: "4g", rtt: 50, downlink: 10 },
    "navigator.battery": { available: true },
    "performance.memory": { present: true, jsHeapSizeLimit: 4294705152 },
    "mediaDevices.devices": { count: 3, kinds: ["audioinput", "audiooutput", "videoinput"], idLengths: [64, 64, 64] },
    worker: {
      webdriver: false,
      cores: 8,
      memory: 16,
      platform: "MacIntel",
      languages: ["ja-JP", "ja", "en"],
      href: "https://example.test/app.js",
    },
    artifacts: { present: [] },
    "webgl.debugExtension": { available: true, supported: true, extension: true, vendor: "Google Inc. (Apple)" },
    "window.isSecureContext": true,
    "mediaDevices.capture": { resolved: true, tracks: ["audioinput", "videoinput"], active: true },
  };
  return { ...base, ...overrides };
}

const options = () => ({ stealth: true, fingerprint: true, probeFonts: ["Arial", "Helvetica"] });
const checkById = (report, id) => report.checks.find(item => item.id === id);

const COHERENCE_FIXTURE = new URL("../../../python/tests/fixtures/coherence.json", import.meta.url);

describe("cross-field consistency engine", () => {
  it("keeps the Python vendored engine and reader byte-identical", () => {
    const vendored = name => readFileSync(new URL("../../../python/src/local_chromium/_page_scripts/" + name, import.meta.url), "utf8");
    assert.equal(vendored("snapshot.js"), FINGERPRINT_SNAPSHOT_SOURCE, "run scripts/sync_page_scripts.py");
    assert.equal(vendored("coherence.js"), FINGERPRINT_COHERENCE_SOURCE, "run scripts/sync_page_scripts.py");
  });

  it("reproduces the shared cross-SDK fixture reports", () => {
    const cases = JSON.parse(readFileSync(COHERENCE_FIXTURE, "utf8"));
    assert.ok(cases.length >= 5);
    for (const item of cases) {
      // JSON round-trip both sides: the fixture came through JSON, so undefined-valued keys are gone there.
      assert.deepEqual(
        JSON.parse(JSON.stringify(assertFingerprintCoherence(item.snapshot, item.options))),
        item.report,
        "case " + item.name + " drifted; run scripts/gen_coherence_fixtures.py"
      );
    }
  });

  it("accepts a fully coherent profile and reports every assertion", () => {
    const report = assertFingerprintCoherence(coherentRaw(), options());
    const failed = report.checks.filter(item => item.consistent === false);
    assert.deepEqual(failed, [], JSON.stringify(failed));
    assert.equal(report.summary.allConsistent, true);
    assert.equal(report.summary.failed, 0);
    assert.ok(report.summary.assertions >= 20);
    for (const id of [
      "ua.platform",
      "uaCh.platform",
      "uaCh.brandVersion",
      "webgl.platform",
      "webgl.vendorAgreement",
      "screen.chain",
      "locale.primary",
      "languages.first",
      "locale.timezoneRegion",
      "permissions.notifications",
      "webdriver.reported",
      "integrity.nativeToString",
      "integrity.descriptors",
      "prototype.plugins",
      "determinism.canvas",
      "determinism.audio",
      "voices.locale",
      "hardware.plausible",
      "fonts.installed",
      "ua.headlessToken",
      "dpr.platform",
      "headless.windowFrame",
      "pdf.plugins",
      "device.connection",
      "device.battery",
      "device.memory",
      "media.devices",
      "worker.identity",
      "artifacts.clean",
      "webgl.debugExtension",
      "media.capture",
      "uaData.exposed",
    ]) {
      assert.ok(checkById(report, id), "missing check " + id);
    }
  });

  it("flags the User-Agent / platform / userAgentData / WebGL disagreements", () => {
    const ua = assertFingerprintCoherence(
      coherentRaw({
        "navigator.userAgent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      }),
      options()
    );
    assert.equal(checkById(ua, "ua.platform").consistent, false);
    // userAgentData still names the platform navigator.platform reports, so it is the UA alone that is off.
    assert.equal(checkById(ua, "uaCh.platform").consistent, true);

    const chPlatform = assertFingerprintCoherence(
      coherentRaw({ userAgentData: { present: true, platform: "Windows", mobile: false, brands: [{ brand: "Chromium", version: "159" }] } }),
      options()
    );
    assert.equal(checkById(chPlatform, "uaCh.platform").consistent, false);

    const brand = assertFingerprintCoherence(
      coherentRaw({ userAgentData: { present: true, platform: "macOS", mobile: false, brands: [{ brand: "Chromium", version: "158" }] } }),
      options()
    );
    assert.equal(checkById(brand, "uaCh.brandVersion").consistent, false);

    const gpu = assertFingerprintCoherence(
      coherentRaw({ webgl: { available: true, vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)" } }),
      options()
    );
    assert.equal(checkById(gpu, "webgl.platform").consistent, false);
    assert.equal(checkById(gpu, "webgl.vendorAgreement").consistent, true);

    const vendorMismatch = assertFingerprintCoherence(
      coherentRaw({ webgl: { available: true, vendor: "Google Inc. (Intel)", renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)" } }),
      options()
    );
    assert.equal(checkById(vendorMismatch, "webgl.vendorAgreement").consistent, false);
  });

  it("flags screen chain, locale and time zone contradictions", () => {
    const screen = assertFingerprintCoherence(coherentRaw({ "screen.availWidth": 2000, "screen.colorDepth": 30 }), options());
    assert.equal(checkById(screen, "screen.chain").consistent, false);

    const language = assertFingerprintCoherence(coherentRaw({ "navigator.language": "fr-FR", "Intl.locale": "ja-JP" }), options());
    assert.equal(checkById(language, "locale.primary").consistent, false);

    const languages = assertFingerprintCoherence(coherentRaw({ "navigator.languages": ["fr-FR", "fr"] }), options());
    assert.equal(checkById(languages, "languages.first").consistent, false);

    const timezone = assertFingerprintCoherence(coherentRaw({ "Intl.timeZone": "America/New_York" }), options());
    assert.equal(checkById(timezone, "locale.timezoneRegion").consistent, false);
  });

  it("flags permission disagreement, hidden-webdriver failures and implausible hardware", () => {
    const permission = assertFingerprintCoherence(
      coherentRaw({ "permissions.notifications": { notificationPermission: "denied", queryState: "prompt", error: null } }),
      options()
    );
    assert.equal(checkById(permission, "permissions.notifications").consistent, false);

    const webdriver = assertFingerprintCoherence(coherentRaw({ "navigator.webdriver": true }), options());
    assert.equal(checkById(webdriver, "webdriver.reported").consistent, false);
    assert.equal(webdriver.summary.allConsistent, false);

    const hardware = assertFingerprintCoherence(coherentRaw({ "navigator.hardwareConcurrency": 0, "navigator.deviceMemory": 3 }), options());
    assert.equal(checkById(hardware, "hardware.plausible").consistent, false);

    const partiallyReadable = assertFingerprintCoherence(coherentRaw({ "navigator.deviceMemory": null }), options());
    assert.equal(checkById(partiallyReadable, "hardware.plausible").consistent, null);
  });

  it("flags non-native patches, wrong descriptor shapes, broken prototypes and unstable noise", () => {
    const integrity = assertFingerprintCoherence(
      coherentRaw({
        "integrity.canvas.toDataURL": "function toDataURL() { return 'wrapped'; }",
        "integrity.functionToString.source": "function toString() { return 'wrapped'; }",
      }),
      options()
    );
    assert.equal(checkById(integrity, "integrity.nativeToString").consistent, false);

    const descriptors = assertFingerprintCoherence(
      coherentRaw({ "integrity.webdriver": { kind: "accessor", enumerable: false, configurable: true, hasSetter: true } }),
      options()
    );
    assert.equal(checkById(descriptors, "integrity.descriptors").consistent, false);

    const prototypes = assertFingerprintCoherence(
      coherentRaw({ "plugins.instanceofPluginArray": false, "mimeTypes.first": { sameAsFirstPlugin: false } }),
      options()
    );
    assert.equal(checkById(prototypes, "prototype.plugins").consistent, false);

    const unstable = assertFingerprintCoherence(coherentRaw({ "canvas.second": { dataURL: "zzzz", imageData: "yyyy" } }), options());
    assert.equal(checkById(unstable, "determinism.canvas").consistent, false);

    const repeat = assertFingerprintCoherence(coherentRaw({ "canvas.sameObject.twice": { sameDataURL: false, sameImageData: false } }), options());
    assert.equal(checkById(repeat, "determinism.canvasRepeat").consistent, false);

    const audio = assertFingerprintCoherence(coherentRaw({ "audio.second": "dddd" }), options());
    assert.equal(checkById(audio, "determinism.audio").consistent, false);

    const voices = assertFingerprintCoherence(coherentRaw({ "speechSynthesis.firstVoice": { lang: "en-US" } }), options());
    assert.equal(checkById(voices, "voices.locale").consistent, false);
  });

  it("flags headless-only gaps: window frame, pdf flag, missing device APIs, empty device list, worker identity and leftovers", () => {
    const frame = assertFingerprintCoherence(
      coherentRaw({ "window.frame": { innerWidth: 1400, innerHeight: 820, outerWidth: 1400, outerHeight: 820 } }),
      options()
    );
    assert.equal(checkById(frame, "headless.windowFrame").consistent, false);

    const pdf = assertFingerprintCoherence(coherentRaw({ "navigator.pdfViewerEnabled": false }), options());
    assert.equal(checkById(pdf, "pdf.plugins").consistent, false);

    const apis = assertFingerprintCoherence(
      coherentRaw({
        "navigator.connection": { present: false },
        "navigator.battery": { available: false },
        "performance.memory": { present: false },
      }),
      options()
    );
    assert.equal(checkById(apis, "device.connection").consistent, false);
    assert.equal(checkById(apis, "device.battery").consistent, false);
    assert.equal(checkById(apis, "device.memory").consistent, false);

    const devices = assertFingerprintCoherence(
      coherentRaw({ "mediaDevices.devices": { count: 0, kinds: [], idLengths: [] } }),
      options()
    );
    assert.equal(checkById(devices, "media.devices").consistent, false);
    const emptyIds = assertFingerprintCoherence(
      coherentRaw({ "mediaDevices.devices": { count: 2, kinds: ["audioinput", "videoinput"], idLengths: [0, 64] } }),
      options()
    );
    assert.equal(checkById(emptyIds, "media.devices").consistent, false);

    const worker = assertFingerprintCoherence(
      coherentRaw({ worker: { webdriver: true, cores: 4, memory: 8, languages: ["en-US"] } }),
      options()
    );
    assert.equal(checkById(worker, "worker.identity").consistent, false);

    const leftovers = assertFingerprintCoherence(coherentRaw({ artifacts: { present: ["callPhantom"] } }), options());
    assert.equal(checkById(leftovers, "artifacts.clean").consistent, false);

    const capture = assertFingerprintCoherence(
      coherentRaw({ "mediaDevices.capture": { resolved: false, reason: "NotAllowedError" } }),
      options()
    );
    assert.equal(checkById(capture, "media.capture").consistent, false);
    const noTracks = assertFingerprintCoherence(
      coherentRaw({ "mediaDevices.capture": { resolved: true, tracks: [], active: true } }),
      options()
    );
    assert.equal(checkById(noTracks, "media.capture").consistent, false);

    const noUaData = assertFingerprintCoherence(
      coherentRaw({ userAgentData: { present: false }, "window.isSecureContext": true }),
      options()
    );
    assert.equal(checkById(noUaData, "uaData.exposed").consistent, false);

    const noExtension = assertFingerprintCoherence(
      coherentRaw({ "webgl.debugExtension": { available: true, supported: false, extension: false } }),
      options()
    );
    assert.equal(checkById(noExtension, "webgl.debugExtension").consistent, false);

    const llvmpipe = assertFingerprintCoherence(
      coherentRaw({
        "navigator.platform": "Linux x86_64",
        "navigator.userAgent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
        userAgentData: { present: true, platform: "Linux", mobile: false, brands: [{ brand: "Chromium", version: "159" }] },
        webgl: {
          available: true,
          vendor: "Google Inc. (Mesa)",
          renderer: "ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits), OpenGL 4.5)",
        },
      }),
      options()
    );
    assert.equal(checkById(llvmpipe, "webgl.hardware").consistent, false);
    assert.equal(checkById(llvmpipe, "webgl.hardware").severity, "assert");

    for (const [vendor, renderer] of [
      ["Google Inc. (Intel)", "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)"],
      ["Google Inc. (AMD)", "ANGLE (AMD, Mesa AMD Radeon RX 6600 (radeonsi, navi23), OpenGL 4.6)"],
      ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.129.03)"],
    ]) {
      const linuxGpu = assertFingerprintCoherence(
        coherentRaw({
          "navigator.platform": "Linux x86_64",
          "navigator.userAgent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
          userAgentData: { present: true, platform: "Linux", mobile: false, brands: [{ brand: "Chromium", version: "159" }] },
          webgl: { available: true, vendor, renderer },
        }),
        options()
      );
      assert.equal(checkById(linuxGpu, "webgl.platform").consistent, true, renderer);
      assert.equal(checkById(linuxGpu, "webgl.vendorAgreement").consistent, true, renderer);
      assert.equal(checkById(linuxGpu, "webgl.hardware").consistent, true, renderer);
    }
  });

  it("only reports (never asserts) the automation surface when no stealth layer is on", () => {
    const report = assertFingerprintCoherence(
      coherentRaw({ "navigator.webdriver": true, "navigator.userAgent": "Mozilla/5.0 HeadlessChrome/159.0.0.0" }),
      {}
    );
    assert.equal(checkById(report, "webdriver.reported").severity, "info");
    assert.equal(checkById(report, "integrity.nativeToString").severity, "info");
    assert.equal(checkById(report, "webdriver.reported").consistent, true);
  });

  it("splits language tags the way the rest of the package does", () => {
    assert.equal(primarySubtag("zh-TW"), "zh");
    assert.equal(regionSubtag("zh-TW"), "TW");
    assert.equal(regionSubtag("ja"), "");
    assert.equal(regionSubtag(undefined), "");
  });
});
