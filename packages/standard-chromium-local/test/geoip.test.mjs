import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import { clearGeoipCache, launch, launchContext } from "../index.js";

afterEach(() => {
  mock.restoreAll();
  clearGeoipCache();
});

describe("exit-aware GeoIP alignment and extended standard Playwright options", () => {
  it("auto-aligns locale, timezone, Accept-Language, geolocation through proxy bridge and caches by proxy", async () => {
    let geoHits = 0;
    const geoServer = http.createServer((req, res) => {
      geoHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          ip: "203.0.113.55",
          country_code: "MX",
          timezone: { id: "America/Monterrey" },
          latitude: 25.6866,
          longitude: -100.3161,
        })
      );
    });
    await new Promise(r => geoServer.listen(0, "127.0.0.1", r));
    const geoPort = geoServer.address().port;

    let proxyHits = 0;
    const authProxy = http.createServer((req, res) => {
      assert.equal(req.headers["proxy-authorization"], "Basic " + Buffer.from("u:p").toString("base64"));
      proxyHits += 1;
      const u = new URL(req.url);
      const up = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "GET" }, upRes => {
        res.writeHead(upRes.statusCode, upRes.headers);
        upRes.pipe(res);
      });
      up.end();
    });
    await new Promise(r => authProxy.listen(0, "127.0.0.1", r));
    const proxyPort = authProxy.address().port;

    try {
      const captured = [];
      mock.method(chromium, "launch", async opts => ({
        newContext: async ctxOpts => {
          captured.push({ launch: opts, ctx: ctxOpts });
          return { close: async () => {} };
        },
        close: async () => {},
      }));

      const ctx1 = await launchContext({
        proxy: `http://u:p@127.0.0.1:${proxyPort}`,
        proxyBypass: "",
        geoip: { endpoint: `http://127.0.0.1:${geoPort}/geo`, timeoutMs: 2000, cacheTtlMs: 60000 },
        slowMo: 5,
        userAgent: "CustomAgent/1.0",
        recordHarPath: "/tmp/test.har",
      });
      assert.equal(proxyHits, 1);
      assert.equal(geoHits, 1);
      assert.equal(captured[0].ctx.locale, "es-MX");
      assert.equal(captured[0].ctx.timezoneId, "America/Monterrey");
      assert.equal(captured[0].ctx.extraHTTPHeaders["Accept-Language"], "es-MX,es;q=0.9,en;q=0.8");
      assert.deepEqual(captured[0].ctx.geolocation, { latitude: 25.6866, longitude: -100.3161 });
      assert.equal(captured[0].ctx.userAgent, "CustomAgent/1.0");
      assert.deepEqual(captured[0].ctx.recordHar, { path: "/tmp/test.har" });
      assert.equal(captured[0].launch.slowMo, 5);
      assert.equal(ctx1.exitGeo().ip, "203.0.113.55");
      assert.equal(ctx1.exitGeo().cached, false);
      await ctx1.close();

      // Second launch with same proxy should hit TTL cache (no extra proxy/geo network hit)
      const ctx2 = await launchContext({
        proxy: `http://u:p@127.0.0.1:${proxyPort}`,
        proxyBypass: "",
        geoip: { endpoint: `http://127.0.0.1:${geoPort}/geo`, timeoutMs: 2000, cacheTtlMs: 60000 },
        timezone: "America/Tijuana", // explicit override wins over geoip
      });
      assert.equal(geoHits, 1);
      assert.equal(ctx2.exitGeo().cached, true);
      assert.equal(captured[1].ctx.timezoneId, "America/Tijuana");
      await ctx2.close();
    } finally {
      geoServer.close();
      authProxy.close();
    }
  });

  it("falls back cleanly to fallbackRegion when GeoIP endpoint is unreachable and validates options", async () => {
    mock.method(chromium, "launch", async () => ({
      newContext: async ctxOpts => ({ ctxOpts, close: async () => {} }),
      close: async () => {},
    }));

    const ctx = await launchContext({
      proxy: null,
      geoip: { endpoint: "http://127.0.0.1:1/unreachable", timeoutMs: 300, fallbackRegion: "JP" },
    });
    assert.equal(ctx.ctxOpts.locale, "ja-JP");
    assert.equal(ctx.ctxOpts.timezoneId, "Asia/Tokyo");
    assert.equal(ctx.exitGeo().source, "fallback:JP");
    await ctx.close();

    await assert.rejects(() => launch({ slowMo: -1 }), TypeError);
    await assert.rejects(() => launch({ geolocation: { latitude: 200, longitude: 0 } }), TypeError);
    await assert.rejects(() => launch({ geoip: { endpoint: "ftp://bad" } }), TypeError);
  });
});
