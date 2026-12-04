import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const MAX_GEOIP_RESPONSE_BYTES = 256 * 1024;
const MAX_GEOIP_CACHE_ENTRIES = 512;
const BCP47_LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
import { resolveRegionSettings } from "./runtime.js";
import { nodeCaList } from "./tls-trust.js";

const DEFAULT_GEOIP_ENDPOINTS = [
  "https://ipwho.is/",
  "https://ipapi.co/json/",
];

const geoipCache = new Map();

export function clearGeoipCache() {
  geoipCache.clear();
}

export function validateGeoipOption(value) {
  if (value === undefined || value === false || value === null) return null;
  if (value === true) {
    return {
      endpoints: [...DEFAULT_GEOIP_ENDPOINTS],
      timeoutMs: 5000,
      cacheTtlMs: 300000,
      fallbackRegion: null,
      setGeolocation: true,
      strict: false,
    };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("geoip must be a boolean or an options object");
  }
  const allowed = new Set([
    "endpoint",
    "endpoints",
    "timeoutMs",
    "cacheTtlMs",
    "fallbackRegion",
    "setGeolocation",
    "strict",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported geoip option: ${key}`);
  }
  let endpoints = [...DEFAULT_GEOIP_ENDPOINTS];
  if (value.endpoint !== undefined) {
    if (typeof value.endpoint !== "string" || !/^https?:\/\//i.test(value.endpoint.trim())) {
      throw new TypeError("geoip.endpoint must be an http:// or https:// URL");
    }
    endpoints = [value.endpoint.trim()];
  } else if (value.endpoints !== undefined) {
    if (
      !Array.isArray(value.endpoints) ||
      value.endpoints.length === 0 ||
      !value.endpoints.every(u => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
    ) {
      throw new TypeError("geoip.endpoints must be a non-empty array of http:// or https:// URLs");
    }
    endpoints = value.endpoints.map(u => u.trim());
  }
  const timeoutMs = value.timeoutMs ?? 5000;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("geoip.timeoutMs must be a positive finite number");
  }
  const cacheTtlMs = value.cacheTtlMs ?? 300000;
  if (typeof cacheTtlMs !== "number" || !Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) {
    throw new TypeError("geoip.cacheTtlMs must be a non-negative finite number");
  }
  const fallbackRegion = value.fallbackRegion ?? null;
  if (fallbackRegion !== null) {
    resolveRegionSettings(fallbackRegion);
  }
  const setGeolocation = value.setGeolocation ?? true;
  if (typeof setGeolocation !== "boolean") {
    throw new TypeError("geoip.setGeolocation must be a boolean");
  }
  const strict = value.strict ?? false;
  if (typeof strict !== "boolean") {
    throw new TypeError("geoip.strict must be a boolean");
  }
  return { endpoints, timeoutMs, cacheTtlMs, fallbackRegion, setGeolocation, strict };
}

export function parseGeoipPayload(data, source = "") {
  if (!data || typeof data !== "object") {
    throw new Error("GeoIP response is not a JSON object");
  }
  if (data.success === false || data.status === "fail" || data.error === true) {
    throw new Error(data.message || data.reason || "GeoIP provider returned an error");
  }
  const ip = typeof data.ip === "string" ? data.ip : (typeof data.query === "string" ? data.query : null);
  const rawCountry = data.country_code || data.countryCode || data.country;
  const country = typeof rawCountry === "string" && /^[a-z]{2}$/i.test(rawCountry.trim())
    ? rawCountry.trim().toUpperCase()
    : null;

  let timezoneId = null;
  if (typeof data.timezone === "string" && data.timezone.trim()) {
    timezoneId = data.timezone.trim();
  } else if (data.timezone && typeof data.timezone === "object" && typeof data.timezone.id === "string") {
    timezoneId = data.timezone.id.trim();
  } else if (typeof data.timezoneId === "string" && data.timezoneId.trim()) {
    timezoneId = data.timezoneId.trim();
  }

  let latitude = null;
  let longitude = null;
  const rawLat = data.latitude ?? data.lat;
  const rawLon = data.longitude ?? data.lon ?? data.lng;
  if (typeof rawLat === "number" && Number.isFinite(rawLat) && typeof rawLon === "number" && Number.isFinite(rawLon)) {
    latitude = rawLat;
    longitude = rawLon;
  } else if (typeof data.loc === "string" && data.loc.includes(",")) {
    const [a, b] = data.loc.split(",").map(Number);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      latitude = a;
      longitude = b;
    }
  }

  let preset = null;
  if (country) {
    try {
      preset = resolveRegionSettings(country);
    } catch {
      preset = null;
    }
  }

  const rawLocale = typeof data.locale === "string" ? data.locale.trim() : "";
  const explicitLocale = rawLocale && BCP47_LOCALE_RE.test(rawLocale) ? rawLocale : null;
  const locale = explicitLocale || (preset ? preset.locale : "en-US");
  const finalTimezone = timezoneId || (preset ? preset.timezoneId : null);
  const primaryLang = locale.split(/[-_]/)[0].toLowerCase();
  const fallbackAcceptLanguage = primaryLang === "en"
    ? `${locale},en;q=0.9`
    : `${locale},${primaryLang};q=0.9,en;q=0.8`;
  const acceptLanguage = preset && (!explicitLocale || preset.locale.toLowerCase() === explicitLocale.toLowerCase())
    ? preset.extraHTTPHeaders["Accept-Language"]
    : fallbackAcceptLanguage;

  if (!country && !finalTimezone && !ip) {
    throw new Error("GeoIP response missing country, timezone, and ip fields");
  }

  return {
    ip,
    country,
    locale,
    timezoneId: finalTimezone,
    latitude,
    longitude,
    extraHTTPHeaders: { "Accept-Language": acceptLanguage },
    source,
    cached: false,
    error: null,
  };
}

function fetchJsonDirect(urlString, timeoutMs, ca) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlString);
    const transport = target.protocol === "https:" ? https : http;
    const req = transport.request(
      target,
      {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "local-chromium-geoip/1.1" },
        timeout: timeoutMs,
        ...(target.protocol === "https:" && ca ? { ca } : {}),
      },
      res => {
        const chunks = [];
        let total = 0;
        res.on("data", c => {
          total += c.length;
          if (total > MAX_GEOIP_RESPONSE_BYTES) {
            req.destroy(new Error(`GeoIP response exceeded ${MAX_GEOIP_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode} from ${urlString}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(new Error(`Invalid JSON from ${urlString}: ${err.message}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`GeoIP request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}

function fetchJsonViaBridge(urlString, bridgeUrl, timeoutMs, ca) {
  const target = new URL(urlString);
  const bridge = new URL(bridgeUrl);
  const bridgePort = Number(bridge.port);

  if (target.protocol === "http:") {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: bridge.hostname,
          port: bridgePort,
          method: "GET",
          path: target.href,
          headers: {
            Host: target.host,
            Accept: "application/json",
            "User-Agent": "local-chromium-geoip/1.1",
          },
          timeout: timeoutMs,
        },
        res => {
          const chunks = [];
          let total = 0;
          res.on("data", c => {
            total += c.length;
            if (total > MAX_GEOIP_RESPONSE_BYTES) {
              req.destroy(new Error(`GeoIP response exceeded ${MAX_GEOIP_RESPONSE_BYTES} bytes`));
              return;
            }
            chunks.push(c);
          });
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`HTTP ${res.statusCode} from ${urlString}`));
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (err) {
              reject(new Error(`Invalid JSON from ${urlString}: ${err.message}`));
            }
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error(`GeoIP request timed out after ${timeoutMs}ms`)));
      req.on("error", reject);
      req.end();
    });
  }

  return new Promise((resolve, reject) => {
    const port = target.port ? Number(target.port) : 443;
    const bareHost = target.hostname.replace(/^\[|\]$/g, "");
    const authority = `${target.hostname}:${port}`;
    let settled = false;
    let tunnelSocket = null;
    let tlsSocket = null;
    let httpsReq = null;
    const destroyAll = () => {
      try { connectReq.destroy(); } catch {}
      try { httpsReq?.destroy(); } catch {}
      try { tlsSocket?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
    };
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        destroyAll();
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => {
      done(new Error(`GeoIP CONNECT timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const connectReq = http.request({
      host: bridge.hostname,
      port: bridgePort,
      method: "CONNECT",
      path: authority,
      headers: { Host: authority },
    });

    connectReq.on("connect", (res, socket) => {
      tunnelSocket = socket;
      if (settled || res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`GeoIP proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      tlsSocket = tls.connect({
        socket,
        servername: net.isIP(bareHost) ? undefined : bareHost,
        ...(ca ? { ca } : {}),
      });
      tlsSocket.on("error", err => done(err));
      httpsReq = https.request(
        {
          hostname: bareHost,
          port,
          path: `${target.pathname}${target.search}`,
          method: "GET",
          headers: {
            Host: target.host,
            Accept: "application/json",
            "User-Agent": "local-chromium-geoip/1.1",
            Connection: "close",
          },
          createConnection: () => tlsSocket,
        },
        innerRes => {
          const chunks = [];
          let total = 0;
          innerRes.on("data", c => {
            total += c.length;
            if (total > MAX_GEOIP_RESPONSE_BYTES) {
              done(new Error(`GeoIP response exceeded ${MAX_GEOIP_RESPONSE_BYTES} bytes`));
              return;
            }
            chunks.push(c);
          });
          innerRes.on("error", err => done(err));
          innerRes.on("end", () => {
            if (innerRes.statusCode < 200 || innerRes.statusCode >= 300) {
              done(new Error(`HTTP ${innerRes.statusCode} from ${urlString}`));
              return;
            }
            try {
              done(null, JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (err) {
              done(new Error(`Invalid JSON from ${urlString}: ${err.message}`));
            }
          });
        }
      );
      httpsReq.on("error", err => done(err));
      httpsReq.end();
    });

    connectReq.on("error", err => done(err));
    connectReq.end();
  });
}

/**
 * Resolve exit GeoIP settings through an optional active loopback proxy bridge (or direct).
 */
export async function lookupExitGeo(geoipConfig, { bridge = null, cacheKey = "direct", caTrust = null } = {}) {
  const ca = nodeCaList(caTrust);
  if (!geoipConfig) return null;
  const normalized = typeof geoipConfig === "object" && Array.isArray(geoipConfig.endpoints)
    ? geoipConfig
    : validateGeoipOption(geoipConfig);
  if (!normalized) return null;
  geoipConfig = normalized;
  const fullKey = `${cacheKey}|${geoipConfig.endpoints.join(",")}`;
  const now = Date.now();
  if (geoipConfig.cacheTtlMs > 0) {
    const cached = geoipCache.get(fullKey);
    if (cached && now < cached.expiresAt) {
      return { ...cached.value, extraHTTPHeaders: { ...cached.value.extraHTTPHeaders }, cached: true };
    }
  }

  let lastError = null;
  for (const endpoint of geoipConfig.endpoints) {
    try {
      const payload = bridge?.url
        ? await fetchJsonViaBridge(endpoint, bridge.url, geoipConfig.timeoutMs, ca)
        : await fetchJsonDirect(endpoint, geoipConfig.timeoutMs, ca);
      const parsed = parseGeoipPayload(payload, endpoint);
      if (geoipConfig.cacheTtlMs > 0) {
        if (geoipCache.size >= MAX_GEOIP_CACHE_ENTRIES) {
          for (const [k, v] of geoipCache.entries()) {
            if (now >= v.expiresAt || geoipCache.size >= MAX_GEOIP_CACHE_ENTRIES) {
              geoipCache.delete(k);
            }
            if (geoipCache.size < MAX_GEOIP_CACHE_ENTRIES) break;
          }
        }
        geoipCache.set(fullKey, { value: parsed, expiresAt: now + geoipConfig.cacheTtlMs });
      }
      return parsed;
    } catch (err) {
      lastError = err;
    }
  }

  if (geoipConfig.fallbackRegion) {
    const fb = resolveRegionSettings(geoipConfig.fallbackRegion);
    return {
      ip: null,
      country: fb.region,
      locale: fb.locale,
      timezoneId: fb.timezoneId,
      latitude: null,
      longitude: null,
      extraHTTPHeaders: { ...fb.extraHTTPHeaders },
      source: `fallback:${fb.region}`,
      cached: false,
      error: lastError ? lastError.message : "GeoIP lookup failed",
    };
  }

  if (geoipConfig.strict) {
    throw new Error(`GeoIP lookup failed: ${lastError ? lastError.message : "no endpoints succeeded"}`);
  }

  return {
    ip: null,
    country: null,
    locale: null,
    timezoneId: null,
    latitude: null,
    longitude: null,
    extraHTTPHeaders: {},
    source: "unavailable",
    cached: false,
    error: lastError ? lastError.message : "GeoIP lookup failed",
  };
}
