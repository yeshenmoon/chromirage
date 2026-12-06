#!/usr/bin/env node
// TEMPORARY diagnostic probe (Cloudflare clearance investigation — safe to delete).
//
// Measures the ACTUAL request surface (document request headers, especially Sec-CH-UA*) against the
// navigator identity claims (userAgent, userAgentData, webdriver) so a mismatch is measured, not
// guessed. Three modes:
//   node bench/cf-probe.mjs native   # launchContext({ headless: true }) only -> browser's own values
//   node bench/cf-probe.mjs sdk      # same options the benchmark uses (stealth+fingerprint)
//   node bench/cf-probe.mjs live     # ONE visit to the cf-nopecha target; document req/res + cookies
//
// native/sdk navigate to a throwaway localhost HTTP server, so no external traffic is generated.

import http from "node:http";
import { launchContext } from "../index.js";

const CH_KEYS = ["cookie", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "sec-ch-ua-platform-version", "sec-ch-ua-full-version-list", "sec-ch-ua-arch", "sec-ch-ua-bitness", "sec-ch-ua-model", "sec-ch-ua-full-version", "user-agent", "accept-language", "accept", "sec-fetch-mode", "sec-fetch-site", "sec-fetch-dest", "sec-fetch-user"];

function pickHeaders(headers) {
  const out = {};
  for (const key of CH_KEYS) {
    if (headers[key] !== undefined) out[key] = headers[key];
    else {
      const found = Object.keys(headers).find(k => k.toLowerCase() === key);
      if (found) out[found] = headers[found];
    }
  }
  return out;
}

async function navigatorSurface(page) {
  return page.evaluate(async () => {
    const uad = navigator.userAgentData || null;
    let hev = null;
    try {
      hev = uad ? await uad.getHighEntropyValues(["architecture", "bitness", "model", "platformVersion", "uaFullVersion", "fullVersionList", "wow64", "formFactors"]) : null;
    } catch (error) {
      hev = { error: String(error) };
    }
    return {
      userAgent: navigator.userAgent,
      appVersion: navigator.appVersion,
      platform: navigator.platform,
      vendor: navigator.vendor,
      webdriver: navigator.webdriver,
      languages: Array.from(navigator.languages || []),
      uaData: uad ? { brands: uad.brands, mobile: uad.mobile, platform: uad.platform } : null,
      highEntropy: hev,
    };
  });
}

function startCaptureServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    if (req.url === "/pixel.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001", "hex"));
      return;
    }
    // Accept-CH makes the browser attach the high-entropy hints to the /pixel.png request below,
    // which is exactly what a Cloudflare challenge page does when it collects them.
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "accept-ch": "Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Model, Sec-CH-UA-Form-Factors",
    });
    res.end("<!doctype html><title>lc-cf-probe</title><body>probe<img src=\"/pixel.png\"></body>");
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

async function captureMode(launchOptions, label) {
  const { server, requests, port } = await startCaptureServer();
  const context = await launchContext({ headless: true, ...launchOptions });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    const wire = [];
    cdp.on("Network.requestWillBeSentExtraInfo", info => {
      if (!info.request || info.request.url.includes("127.0.0.1")) {
        wire.push({ requestId: info.requestId, url: info.request ? info.request.url : "", headers: pickHeaders(info.headers) });
      }
    });
    const pageRequests = [];
    page.on("request", async request => {
      if (request.resourceType() === "document") {
        try {
          const all = await request.allHeaders();
          pageRequests.push({ url: request.url(), headers: pickHeaders(all) });
        } catch {
          /* gone */
        }
      }
    });
    await page.goto(`http://127.0.0.1:${port}/probe`, { waitUntil: "domcontentloaded", timeout: 20000 });
    const nav = await navigatorSurface(page);
    await new Promise(resolve => setTimeout(resolve, 300));
    return { label, navigator: nav, serverHeaders: requests.map(r => r.headers), cdpWire: wire, pageRequests };
  } finally {
    await context.close().catch(() => {});
    server.close();
  }
}

async function liveMode() {
  const { settleShield } = await import("../shield-wait.js");
  const context = await launchContext({ headless: true, stealth: true, fingerprint: true });
  try {
    const page = await context.newPage();
    const navBefore = await navigatorSurface(page);
    const documents = [];
    const interesting = [];
    // CDP-level capture: requestWillBeSentExtraInfo is the only place the raw `Cookie` header of a
    // document request is visible (Playwright's request.allHeaders() omits it), and the question
    // "was cf_clearance actually sent on the post-clearance request" is the decisive one.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    const byId = new Map();
    cdp.on("Network.requestWillBeSent", event => {
      if (event.type === "Document") {
        byId.set(event.requestId, { url: event.request.url, t: Date.now(), reqHeaders: pickHeaders(event.request.headers), cookie: null, status: null, cfMitigated: null, ray: null });
      }
    });
    cdp.on("Network.requestWillBeSentExtraInfo", event => {
      const entry = byId.get(event.requestId);
      if (entry) entry.cookie = String(event.headers.cookie || "").slice(0, 500);
    });
    cdp.on("Network.responseReceived", event => {
      const entry = byId.get(event.requestId);
      if (entry && event.type === "Document") {
        entry.status = event.response.status;
        entry.cfMitigated = event.response.headers["cf-mitigated"] || event.response.headers["CF-Mitigated"] || null;
        entry.ray = event.response.headers["cf-ray"] || event.response.headers["CF-Ray"] || null;
        documents.push(entry);
      }
    });
    const cookies = [];
    const sampler = setInterval(async () => {
      try {
        const list = await context.cookies();
        cookies.push({ t: Date.now(), names: list.map(c => `${c.name}:${String(c.value || "").length}`) });
      } catch {
        /* gone */
      }
    }, 1500);
    let navErr = null;
    try {
      await page.goto("https://nopecha.com/demo/cloudflare", { waitUntil: "domcontentloaded", timeout: 45000 });
    } catch (error) {
      navErr = String(error && error.message ? error.message : error).slice(0, 200);
    }
    await page.waitForTimeout(8000).catch(() => {});
    // Same interaction path the benchmark settles with, so the post-clearance request is observed.
    let settled = null;
    try {
      settled = await settleShield(page, { status: 403, timeoutMs: 25000, stallMs: 8000 });
    } catch (error) {
      settled = { error: String(error && error.message ? error.message : error).slice(0, 160) };
    }
    await page.waitForTimeout(3000).catch(() => {});
    clearInterval(sampler);
    const navAfter = await navigatorSurface(page).catch(() => null);
    return {
      label: "live cf-nopecha",
      navErr,
      finalUrl: page.url(),
      settled: settled ? { cleared: settled.cleared, reason: settled.reason, actions: settled.actions, waitedMs: settled.waitedMs } : null,
      navigator: navAfter || navBefore,
      documents,
      interesting,
      cookies: cookies.slice(0, 30),
    };
  } finally {
    await context.close().catch(() => {});
  }
}

const mode = process.argv[2] || "sdk";
let result;
if (mode === "native") {
  result = await captureMode({}, "native");
} else if (mode === "sdk") {
  result = await captureMode({ stealth: true, fingerprint: true }, "sdk");
} else if (mode === "live") {
  result = await liveMode();
} else {
  console.error("usage: node bench/cf-probe.mjs [native|sdk|live]");
  process.exit(2);
}
console.log(JSON.stringify(result, null, 2));
