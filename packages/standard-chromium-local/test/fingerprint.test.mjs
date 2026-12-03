import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { chromium } from "playwright";
import { clearGeoipCache, launchContext, launchPersistentContext } from "../index.js";
import { startSocks5 } from "./helpers/socks5.mjs";
import {
  FINGERPRINT_INIT_SOURCE,
  FINGERPRINT_VERSION,
  deriveFingerprint,
  fingerprintFilePath,
  loadFingerprint,
  resolveFingerprint,
  resolveFingerprintOption,
  seedForProfile,
  summarizeFingerprint,
  userAgentFor,
} from "../fingerprint.js";
import { collectPageSnapshot } from "../consistency.js";

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

async function inPage(options) {
  const ctx = await launchContext({ proxy: null, headless: true, ...options });
  try {
    const page = await ctx.newPage();
    await page.goto("about:blank");
    const raw = await collectPageSnapshot(page, { probeFonts: ["Arial", "Helvetica"] });
    return { raw, info: ctx.fingerprintInfo ? ctx.fingerprintInfo() : null };
  } finally {
    await ctx.close();
  }
}

describe("fingerprint option validation", () => {
  it("keeps the Python vendored copy byte-identical to the JS source", () => {
    const vendored = new URL(
      "../../../python/src/local_chromium/_page_scripts/fingerprint_init.js",
      import.meta.url
    );
    assert.equal(readFileSync(vendored, "utf8"), FINGERPRINT_INIT_SOURCE, "run scripts/sync_page_scripts.py");
  });

  it("accepts booleans, seeds and explicit overrides, and rejects nonsense", () => {
    assert.equal(resolveFingerprintOption(undefined), null);
    assert.equal(resolveFingerprintOption(false), null);
    assert.deepEqual(resolveFingerprintOption(true), { enabled: true, seed: null, platform: null, overrides: {} });
    assert.equal(resolveFingerprintOption("abc").seed, "abc");
    const configured = resolveFingerprintOption({
      seed: "seed-1",
      platform: "Windows",
      hardwareConcurrency: 12,
      deviceMemory: 16,
      fonts: ["Arial"],
    });
    assert.equal(configured.platform, "win32");
    assert.equal(configured.overrides.hardwareConcurrency, 12);
    assert.deepEqual(configured.overrides.fonts, ["Arial"]);
    assert.throws(() => resolveFingerprintOption("  "), /non-empty string/);
    assert.throws(() => resolveFingerprintOption({ platform: "beos" }), /platform must be one of/);
    assert.throws(() => resolveFingerprintOption({ hardwareConcurrency: 0 }), /between 1 and 64/);
    assert.throws(() => resolveFingerprintOption({ deviceMemory: 3 }), /deviceMemory must be/);
    assert.throws(() => resolveFingerprintOption({ fonts: [] }), /non-empty array/);
    assert.throws(() => resolveFingerprintOption({ nope: 1 }), /unsupported option "nope"/);
  });
});

describe("fingerprint derivation", () => {
  it("is deterministic per seed and different across seeds", () => {
    const a = deriveFingerprint({ seed: "alpha", platform: "darwin", locale: "ja-JP", acceptLanguage: "ja-JP,ja;q=0.9,en;q=0.8" });
    const a2 = deriveFingerprint({ seed: "alpha", platform: "darwin", locale: "ja-JP", acceptLanguage: "ja-JP,ja;q=0.9,en;q=0.8" });
    const b = deriveFingerprint({ seed: "beta", platform: "darwin", locale: "ja-JP" });
    assert.deepEqual(a, a2);
    assert.notEqual(a.canvasSeed, b.canvasSeed);
    assert.notEqual(a.audioSeed, b.audioSeed);
    assert.notEqual(a.seed, b.seed);
    assert.equal(a.version, FINGERPRINT_VERSION);
    assert.equal(a.platform, "MacIntel");
    assert.deepEqual(a.languages, ["ja-JP", "ja", "en"]);
    assert.ok(a.speechVoices.length >= 3);
    assert.equal(a.speechVoices[0].lang, "ja-JP");
    assert.ok(a.fonts.length > 5);
    assert.ok(a.webgl.renderer.includes("ANGLE"));
    assert.ok(a.screen.availHeight <= a.screen.height);
    assert.ok(a.viewport.height <= a.screen.availHeight);
  });

  it("keeps the platform-specific chain coherent for Windows and Linux", () => {
    for (const [platform, navigatorPlatform, token] of [
      ["win32", "Win32", "Windows NT 10.0"],
      ["linux", "Linux x86_64", "X11; Linux x86_64"],
    ]) {
      const fingerprint = deriveFingerprint({ seed: "platform-" + platform, platform, locale: "en-US" });
      assert.equal(fingerprint.platform, navigatorPlatform);
      assert.ok(fingerprint.userAgent.includes(token), fingerprint.userAgent);
      assert.ok(fingerprint.webgl.renderer.match(/Direct3D|Mesa|OpenGL/), fingerprint.webgl.renderer);
    }
    assert.match(userAgentFor({ platform: "win32" }), /Windows NT/);
  });

  it("derives a stable seed from the profile path and summarizes without the heavy fields", () => {
    const first = seedForProfile("/tmp/profile-a");
    assert.equal(first, seedForProfile("/tmp/profile-a"));
    assert.notEqual(first, seedForProfile("/tmp/profile-b"));
    assert.equal(seedForProfile("/tmp/profile-a", "explicit"), "explicit");

    const summary = summarizeFingerprint(deriveFingerprint({ seed: "s", platform: "darwin" }));
    assert.equal(summary.seed, "s");
    assert.equal(summary.fontCount > 0, true);
    assert.equal(summary.fonts.length, summary.fontCount);
  });
});

describe("fingerprint persistence", () => {
  it("writes one fingerprint per profile directory and reuses it", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-fp-"));
    try {
      const option = resolveFingerprintOption(true);
      const first = resolveFingerprint({ userDataDir: dir, option, platform: "darwin", locale: "de-DE" });
      assert.equal(first.reused, false);
      const file = fingerprintFilePath(dir);
      assert.equal(existsSync(file), true);
      const stored = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(stored.seed, first.seed);
      assert.equal(stored.version, FINGERPRINT_VERSION);

      const second = resolveFingerprint({ userDataDir: dir, option, platform: "darwin", locale: "de-DE" });
      assert.equal(second.reused, true);
      assert.deepEqual(second.fingerprint.canvasSeed, first.fingerprint.canvasSeed);
      assert.deepEqual(second.fingerprint.screen, first.fingerprint.screen);

      const other = resolveFingerprint({ userDataDir: mkdtempSync(join(tmpdir(), "lc-fp2-")), option, platform: "darwin", locale: "de-DE" });
      assert.notEqual(other.fingerprint.canvasSeed, first.fingerprint.canvasSeed);

      assert.equal(loadFingerprint(dir, "other-seed"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fingerprint against real Chromium", { skip: !hasChromium }, () => {
  it("exposes the generated hardware, screen, WebGL, fonts and voices, and keeps the same identity across launches", async () => {
    const first = await inPage({ fingerprint: "stable-seed", locale: "ja-JP", region: "JP" });
    const second = await inPage({ fingerprint: "stable-seed", locale: "ja-JP", region: "JP" });
    const info = first.info;
    assert.ok(info, "fingerprintInfo should be attached");

    const read = raw => ({
      cores: raw["navigator.hardwareConcurrency"],
      memory: raw["navigator.deviceMemory"],
      platform: raw["navigator.platform"],
      screen: [raw["screen.width"], raw["screen.height"], raw["screen.availWidth"], raw["screen.availHeight"], raw["window.devicePixelRatio"]],
      renderer: raw["webgl"].renderer,
      languages: raw["navigator.languages"],
      canvas: raw["canvas.first"].dataURL,
      voices: raw["speechSynthesis.voices"],
    });
    const a = read(first.raw);
    const b = read(second.raw);

    assert.equal(a.cores, info.hardwareConcurrency);
    assert.equal(a.memory, info.deviceMemory);
    assert.equal(a.platform, info.platform);
    assert.deepEqual(a.screen, [info.screen.width, info.screen.height, info.screen.availWidth, info.screen.availHeight, info.screen.devicePixelRatio]);
    assert.equal(a.renderer, info.webgl.renderer);
    assert.deepEqual(a.languages, ["ja-JP", "ja", "en"]);
    assert.ok(a.voices > 0);
    assert.equal(first.raw["fonts.probe"].checked["Arial"], true);
    assert.deepEqual(a, b);
  });

  it("gives different profiles different Canvas/Audio fingerprints", async () => {
    const alpha = await inPage({ fingerprint: "profile-alpha" });
    const beta = await inPage({ fingerprint: "profile-beta" });
    assert.notEqual(alpha.raw["canvas.first"].dataURL, beta.raw["canvas.first"].dataURL);
    assert.notEqual(alpha.raw["canvas.first"].imageData, beta.raw["canvas.first"].imageData);
    assert.notEqual(alpha.raw["audio.first"], beta.raw["audio.first"]);
    assert.notEqual(alpha.info.seed, beta.info.seed);
  });

  it("persists the identity in a persistent profile and reuses it after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-fp-profile-"));
    try {
      const runOnce = async () => {
        const ctx = await launchPersistentContext({ userDataDir: dir, proxy: null, headless: true, fingerprint: true });
        try {
          const page = ctx.pages()[0] || (await ctx.newPage());
          await page.goto("about:blank");
          const raw = await collectPageSnapshot(page, {});
          return { info: ctx.fingerprintInfo(), canvas: raw["canvas.first"], screen: raw["screen.width"], cores: raw["navigator.hardwareConcurrency"] };
        } finally {
          await ctx.close();
        }
      };
      const one = await runOnce();
      const two = await runOnce();
      assert.ok(existsSync(fingerprintFilePath(dir)));
      assert.deepEqual(one.info, two.info);
      assert.deepEqual(one.canvas, two.canvas);
      assert.equal(one.screen, two.screen);
      assert.equal(one.cores, two.cores);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prioritises proxy exit GeoIP over seed timezone/locale/Accept-Language when fingerprint is on and region is omitted", async () => {
    clearGeoipCache();
    // Pick a seed that would otherwise generate America/Anchorage for en-US.
    let anchorageSeed = null;
    for (let i = 0; i < 200; i++) {
      const candidate = `anchorage-probe-${i}`;
      if (deriveFingerprint({ seed: candidate, platform: process.platform, locale: "en-US" }).timezoneId === "America/Anchorage") {
        anchorageSeed = candidate;
        break;
      }
    }
    assert.ok(anchorageSeed, "expected to find a seed that randomly picks America/Anchorage");

    const geoServer = await new Promise(resolve => {
      const server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ip: "198.51.100.77",
          country_code: "US",
          timezone: "America/New_York",
          latitude: 40.7128,
          longitude: -74.006,
        }));
      });
      server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
    });
    const headerServer = await new Promise(resolve => {
      const seen = [];
      const server = http.createServer((req, res) => {
        seen.push(req.headers);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>ok</body></html>");
      });
      server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/` }));
    });
    const socks = await startSocks5();
    try {
      const ctx = await launchContext({
        proxy: socks.url,
        headless: true,
        fingerprint: anchorageSeed,
        geoip: { endpoint: geoServer.url, timeoutMs: 3000 },
      });
      try {
        const page = await ctx.newPage();
        await page.goto(headerServer.url, { waitUntil: "domcontentloaded" });
        const raw = await collectPageSnapshot(page, {});
        const info = ctx.fingerprintInfo();
        const geo = ctx.exitGeo();
        assert.equal(geo.timezoneId, "America/New_York");
        assert.equal(info.timezoneId, "America/New_York");
        assert.equal(info.locale, "en-US");
        assert.equal(raw["Intl.timeZone"], "America/New_York");
        assert.equal(raw["Intl.locale"], "en-US");
        assert.equal(raw["navigator.languages"][0], "en-US");
        assert.match(String(headerServer.seen[0]["accept-language"] || ""), /^en-US/i);
      } finally {
        await ctx.close();
      }
    } finally {
      await socks.close();
      geoServer.server.close();
      headerServer.server.close();
      clearGeoipCache();
    }
  });

  it("auto-enables geoip under a proxy when fingerprint is on and region is omitted, while explicit region or geoip:false wins", async () => {
    clearGeoipCache();
    const captured = [];
    mock.method(chromium, "launch", async options => {
      return {
        on() {},
        newContext: async opts => {
          captured.push(opts);
          return { opts, addInitScript: async () => {}, close: async () => {}, on() {} };
        },
        close: async () => {},
      };
    });
    try {
      // Explicit region suppresses auto-geoip and keeps region timezone/locale.
      const withRegion = await launchContext({
        proxy: "http://127.0.0.1:1",
        proxyHealthCheck: false,
        fingerprint: "region-seed",
        region: "DE",
      });
      assert.equal(withRegion.exitGeo(), null);
      assert.equal(withRegion.fingerprintInfo().timezoneId, "Europe/Berlin");
      assert.equal(withRegion.fingerprintInfo().locale, "de-DE");
      await withRegion.close();

      // Explicit geoip: false suppresses auto-geoip.
      const geoOff = await launchContext({
        proxy: "http://127.0.0.1:1",
        proxyHealthCheck: false,
        fingerprint: "geo-off-seed",
        geoip: false,
      });
      assert.equal(geoOff.exitGeo(), null);
      await geoOff.close();

      // With fingerprint on + proxy active + no region + geoip omitted, auto-geoip engages (gracefully falls back when unreachable).
      const autoGeo = await launchContext({
        proxy: "http://127.0.0.1:1",
        proxyHealthCheck: false,
        fingerprint: "auto-geo-seed",
      });
      assert.ok(autoGeo.exitGeo(), "auto-geoip should run when fingerprint is on under a proxy without explicit region");
      assert.equal(autoGeo.exitGeo().source, "unavailable");
      await autoGeo.close();

      // With fingerprint off, auto-geoip does not engage (1.1 parity).
      const plain = await launchContext({
        proxy: "http://127.0.0.1:1",
        proxyHealthCheck: false,
      });
      assert.equal(plain.exitGeo(), null);
      await plain.close();
    } finally {
      mock.restoreAll();
      clearGeoipCache();
    }
  });
});

describe("WebGL consumer GPU derivation, persistence healing and Chromium surfaces", () => {
  it("never derives software renderers across linux, win32 and darwin and keeps uaData/platform coherent", () => {
    const softwareRe = /llvmpipe|swiftshader|software\s+(?:renderer|rasterizer)|microsoft\s+basic\s+render/i;
    for (const host of ["linux", "win32", "darwin"]) {
      for (let i = 0; i < 100; i += 1) {
        const fp = deriveFingerprint({ seed: `gpu-${host}-${i}`, platform: host, locale: "en-US" });
        assert.doesNotMatch(fp.webgl.renderer, softwareRe, `software renderer on ${host}: ${fp.webgl.renderer}`);
        assert.doesNotMatch(fp.webgl.vendor, /mesa|google\s*\(google\)/i, `software vendor on ${host}: ${fp.webgl.vendor}`);
        if (host === "darwin") {
          assert.equal(fp.platform, "MacIntel");
          assert.equal(fp.uaData.platform, "macOS");
          assert.equal(fp.uaData.architecture, "arm");
          assert.match(fp.webgl.renderer, /Apple|Metal/);
        } else if (host === "win32") {
          assert.equal(fp.platform, "Win32");
          assert.equal(fp.uaData.platform, "Windows");
          assert.equal(fp.uaData.architecture, "x86");
          assert.match(fp.webgl.renderer, /Direct3D11/);
        } else {
          assert.equal(fp.platform, "Linux x86_64");
          assert.equal(fp.uaData.platform, "Linux");
          assert.equal(fp.uaData.architecture, "x86");
          assert.match(fp.webgl.renderer, /OpenGL/);
        }
      }
    }
  });

  it("heals persisted profiles containing a legacy llvmpipe renderer on reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-fp-gpu-heal-"));
    try {
      const first = resolveFingerprint({
        userDataDir: dir,
        option: resolveFingerprintOption("heal-seed"),
        platform: "linux",
        locale: "en-US",
      });
      const legacy = {
        ...first.fingerprint,
        webgl: {
          vendor: "Google Inc. (Mesa)",
          renderer: "ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits), OpenGL 4.5)",
        },
      };
      writeFileSync(first.path, JSON.stringify(legacy, null, 2) + "\n", "utf8");

      const healed = resolveFingerprint({
        userDataDir: dir,
        option: resolveFingerprintOption("heal-seed"),
        platform: "linux",
        locale: "en-US",
      });
      assert.equal(healed.reused, true);
      assert.doesNotMatch(healed.fingerprint.webgl.renderer, /llvmpipe|swiftshader/i);
      assert.match(healed.fingerprint.webgl.renderer, /OpenGL/);

      const saved = JSON.parse(readFileSync(first.path, "utf8"));
      assert.deepEqual(saved.webgl, healed.fingerprint.webgl);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes profile WebGL vendor/renderer across WebGL1, WebGL2, iframe, OffscreenCanvas and Worker", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/worker.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end(`
          self.onmessage = () => {
            const read = (kind) => {
              try {
                const c = new OffscreenCanvas(1, 1);
                const gl = c.getContext(kind);
                if (!gl) return null;
                const ext = gl.getExtension("WEBGL_debug_renderer_info");
                return ext ? {
                  vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
                  renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
                } : null;
              } catch (e) { return { error: String(e) }; }
            };
            self.postMessage({ gl1: read("webgl"), gl2: read("webgl2") });
          };
        `);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><body>ok</body></html>");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const ctx = await launchContext({
      proxy: null,
      headless: true,
      stealth: true,
      fingerprint: { seed: "webgl-surfaces-seed" },
    });
    try {
      const info = ctx.fingerprintInfo();
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "load" });
      const observed = await page.evaluate(async () => {
        const readCanvas = (canvas, kind) => {
          const gl = canvas.getContext(kind);
          if (!gl) return null;
          const ext = gl.getExtension("WEBGL_debug_renderer_info");
          return ext
            ? { vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) }
            : null;
        };
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const worker = await new Promise(resolve => {
          const w = new Worker("/worker.js");
          w.onmessage = e => { w.terminate(); resolve(e.data); };
          w.onerror = e => { w.terminate(); resolve({ error: e.message }); };
          w.postMessage(0);
        });
        return {
          gl1: readCanvas(document.createElement("canvas"), "webgl"),
          gl2: readCanvas(document.createElement("canvas"), "webgl2"),
          iframeGl1: readCanvas(iframe.contentDocument.createElement("canvas"), "webgl"),
          offscreen: readCanvas(new OffscreenCanvas(1, 1), "webgl"),
          worker,
        };
      });
      for (const [label, surface] of [
        ["gl1", observed.gl1],
        ["gl2", observed.gl2],
        ["iframeGl1", observed.iframeGl1],
        ["offscreen", observed.offscreen],
        ["worker.gl1", observed.worker?.gl1],
        ["worker.gl2", observed.worker?.gl2],
      ]) {
        assert.deepEqual(surface, info.webgl, `${label} should match profile WebGL`);
      }
    } finally {
      await ctx.close();
      server.close();
    }
  });

  it("keeps platform, UA, userAgentData and WebGL coherent when fingerprint runs without stealth", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><body>ok</body></html>");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const ctx = await launchContext({
      proxy: null,
      headless: true,
      fingerprint: { seed: "win-only-seed", platform: "win32" },
    });
    try {
      const info = ctx.fingerprintInfo();
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "load" });
      const out = await page.evaluate(async () => {
        const gl = document.createElement("canvas").getContext("webgl");
        const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
        const high = navigator.userAgentData
          ? await navigator.userAgentData.getHighEntropyValues(["platform", "architecture"])
          : null;
        return {
          platform: navigator.platform,
          userAgent: navigator.userAgent,
          uaDataPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
          uaDataArch: high ? high.architecture : null,
          webgl: ext
            ? { vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) }
            : null,
        };
      });
      assert.equal(out.platform, "Win32");
      assert.match(out.userAgent, /Windows NT/);
      assert.equal(out.uaDataPlatform, "Windows");
      assert.equal(out.uaDataArch, "x86");
      assert.deepEqual(out.webgl, info.webgl);
      assert.match(out.webgl.renderer, /Direct3D11/);
    } finally {
      await ctx.close();
      server.close();
    }
  });
});
