#!/usr/bin/env node
// TEMPORARY diagnostic probe (tunnel-drop investigation — safe to delete).
//
// Runs ONE shielded, headless attempt against a target the way benchmark-cli does, but with
// timestamped evidence on BOTH sides of the question:
//   - every request/response/failure touching the anti-bot telemetry hosts (px-cloud, px-client,
//     cdndex, kpsdk, ips.js, script.ac, challenges.cloudflare) with status / net error text
//   - the clearance-cookie timeline (`_px3` VALUE LENGTH over time — is it frozen at 631?)
//   - every local-proxy failure event via onProxyError, timestamped
//   - the exact moment the context closes (so a "premature EOF" at teardown is distinguishable
//     from one mid-attempt)
//
// Usage: node bench/px-telemetry-probe.mjs [zillow|chewy] [--proxy http://127.0.0.1:7897]

import { launchContext } from "../index.js";
import { settleShield } from "../shield-wait.js";

const TARGETS = {
  zillow: "https://www.zillow.com/",
  chewy: "https://www.chewy.com/",
};

const args = process.argv.slice(2);
const targetKey = args.find(a => !a.startsWith("--")) || "zillow";
const proxyIdx = args.indexOf("--proxy");
const proxy = proxyIdx >= 0 ? args[proxyIdx + 1] : "http://127.0.0.1:7897";
const url = TARGETS[targetKey];
if (!url) {
  console.error("usage: node bench/px-telemetry-probe.mjs [zillow|chewy] [--proxy URL]");
  process.exit(2);
}

const t0 = Date.now();
const ts = () => String(Date.now() - t0).padStart(6, " ") + "ms";
const events = [];
const record = (kind, data) => {
  const entry = { at: ts(), kind, ...data };
  events.push(entry);
  console.log(`${entry.at} ${kind} ${JSON.stringify(data)}`);
};

const proxyErrors = [];
const cookieTimeline = [];

const TELEMETRY = /collector|px-client|px-cloud|cdndex|kpsdk|ips\.js|script\.ac|challenges\.cloudflare/i;

record("probe-start", { url, proxy });

const context = await launchContext({
  headless: true,
  stealth: true,
  fingerprint: true,
  proxy,
  onProxyError: event => {
    proxyErrors.push({ at: ts(), ...event });
    record("proxy-error", { kind: event.kind, target: event.target, upstream: event.upstream, message: event.message });
  },
});

try {
  const page = await context.newPage();

  page.on("response", res => {
    try {
      const u = String(res.url());
      if (!TELEMETRY.test(u)) return;
      record("telemetry-res", { m: res.request().method(), u: u.slice(0, 140), st: res.status() });
    } catch { /* gone */ }
  });
  page.on("requestfailed", req => {
    try {
      const u = String(req.url());
      if (!TELEMETRY.test(u)) return;
      const err = typeof req.failure === "function" ? req.failure() : null;
      record("telemetry-fail", { m: req.method(), u: u.slice(0, 140), err: (err && err.errorText) || "unknown" });
    } catch { /* gone */ }
  });

  let navStatus = null;
  let navErr = null;
  try {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    navStatus = response ? response.status() : null;
  } catch (error) {
    navErr = String(error && error.message ? error.message : error).slice(0, 200);
  }
  record("navigate", { status: navStatus, navErr });

  const sampler = setInterval(async () => {
    try {
      const list = await context.cookies();
      cookieTimeline.push({
        at: ts(),
        cookies: list
          .filter(c => /^(cf_|__cf|_px|px|KP_|bm_|akaalb)/i.test(c.name))
          .map(c => `${c.name}:${String(c.value || "").length}`),
      });
    } catch { /* gone */ }
  }, 1500);

  let settled = null;
  try {
    settled = await settleShield(page, { status: navStatus, timeoutMs: 25000, stallMs: 8000 });
  } catch (error) {
    settled = { error: String(error && error.message ? error.message : error).slice(0, 160) };
  }
  await page.waitForTimeout(3000).catch(() => {});
  clearInterval(sampler);

  const finalCookies = (await context.cookies().catch(() => [])).map(c => `${c.name}:${String(c.value || "").length}`);
  record("attempt-done", {
    title: await page.title().catch(() => ""),
    settled: settled ? { cleared: settled.cleared, reason: settled.reason, waitedMs: settled.waitedMs } : null,
    finalCookies,
  });
} finally {
  record("closing-context", {});
  await context.close().catch(() => {});
  record("context-closed", {});
  // Any proxy error recorded after "closing-context" is teardown noise, not a mid-attempt drop.
  await new Promise(resolve => setTimeout(resolve, 800));
}

record("probe-end", { proxyErrors: proxyErrors.length, telemetryEvents: events.filter(e => /telemetry/.test(e.kind)).length });
console.log("\n=== cookie timeline (_px3 length is the frozen-at-631 question) ===");
for (const sample of cookieTimeline) console.log(`${sample.at} ${sample.cookies.join(" ") || "(none)"}`);
console.log("\n=== proxy errors ===");
console.log(JSON.stringify(proxyErrors, null, 2));
