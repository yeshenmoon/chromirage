#!/usr/bin/env node
// Opt-in fingerprint self-check against CreepJS.
//
// CreepJS (https://github.com/abrahamjuliot/creepjs, MIT) is an *evaluator*: it tries to detect
// prototype tampering, headless Chrome and inconsistent fingerprints. We do not vendor or copy it;
// this script navigates to the official GitHub Pages deployment and reads the public
// `window.Fingerprint` result object. CreepJS's trademark policy forbids hosting public mirrors, so
// the default URL is the official one and `--url` is only for a local checkout.
//
// This script makes a network request and is therefore NOT part of `npm test`. Run it manually:
//
//   node scripts/fingerprint-selfcheck.mjs                 # stealth + cdpGuard
//   node scripts/fingerprint-selfcheck.mjs --all           # stock / stealth / guard / guard+UA / both
//   node scripts/fingerprint-selfcheck.mjs --json          # machine-readable
//
// Exit codes: 0 = no critical flags, 1 = critical flags present, 2 = evaluator did not load.

import { launchContext, userAgentFor } from "../packages/standard-chromium-local/index.js";

const DEFAULT_URL = "https://abrahamjuliot.github.io/creepjs/";

const MODES = {
  stock: { label: "stock", options: {} },
  stealth: { label: "stealth", options: { stealth: true } },
  guard: { label: "cdpGuard", options: { cdpGuard: true } },
  // Native-lean profile: binary webdriver + a de-headless UA, zero page-side patches.
  "guard+ua": { label: "cdpGuard+UA", options: { cdpGuard: true, userAgent: userAgentFor() } },
  "stealth+guard": { label: "stealth+cdpGuard", options: { stealth: true, cdpGuard: true } },
};

// Weights are ours, not CreepJS's. They express how much each public flag costs us in this
// project's threat model: direct automation proof first, then headless tells, then tamper tells.
const WEIGHTS = {
  "headless.webDriverIsOn": 40,
  "headless.hasHeadlessUA": 25,
  "headless.hasHeadlessWorkerUA": 20,
  "headless.stealth.hasIframeProxy": 15,
  "headless.stealth.hasToStringProxy": 10,
  "headless.stealth.hasBadChromeRuntime": 10,
  "headless.stealth.hasBadWebGL": 10,
  "headless.stealth.hasHighChromeIndex": 5,
  "likeHeadless.noChrome": 15,
  "likeHeadless.hasPermissionsBug": 10,
  "likeHeadless.noPlugins": 10,
  "likeHeadless.noMimeTypes": 5,
  "likeHeadless.notificationIsDenied": 5,
  "likeHeadless.uaDataIsBlank": 10,
  "likeHeadless.pdfIsDisabled": 5,
  "likeHeadless.hasSwiftShader": 10,
  "likeHeadless.noWebShare": 3,
  "likeHeadless.hasKnownBgColor": 5,
  "likeHeadless.noTaskbar": 5,
  "likeHeadless.noContentIndex": 2,
  "likeHeadless.noContactsManager": 2,
  "likeHeadless.noDownlinkMax": 2,
  "likeHeadless.prefersLightColor": 1,
};

const CRITICAL = new Set([
  "headless.webDriverIsOn",
  "headless.hasHeadlessUA",
  "headless.hasHeadlessWorkerUA",
  "headless.stealth.hasIframeProxy",
  "headless.stealth.hasToStringProxy",
  "headless.stealth.hasBadChromeRuntime",
  "headless.stealth.hasBadWebGL",
]);

function parseArgs(argv) {
  const args = { url: DEFAULT_URL, json: false, all: false, timeout: 45_000, modes: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") args.json = true;
    else if (arg === "--all") args.all = true;
    else if (arg === "--url") args.url = argv[++i];
    else if (arg === "--timeout") args.timeout = Number(argv[++i]);
    else if (MODES[arg]) args.modes.push(arg);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/fingerprint-selfcheck.mjs [stock|stealth|guard|guard+ua|stealth+guard]... [--all] [--json] [--url URL]");
      process.exit(0);
    } else {
      throw new Error("unknown argument: " + arg);
    }
  }
  if (!Number.isFinite(args.timeout) || args.timeout < 5_000) throw new Error("--timeout must be >= 5000 ms");
  if (args.all) args.modes = Object.keys(MODES);
  if (args.modes.length === 0) args.modes = ["stealth+guard"];
  return args;
}

async function collect(page) {
  return page.evaluate(() => {
    const fingerprint = window.Fingerprint;
    const h = fingerprint.headless;
    const worker = fingerprint.workerScope || {};
    const lies = fingerprint.lies || {};
    const nav = fingerprint.navigator || {};
    return {
      webdriver: nav.webdriver,
      userAgent: nav.userAgent,
      workerUserAgent: worker.userAgent,
      headless: h.headless,
      likeHeadless: h.likeHeadless,
      stealth: h.stealth,
      ratings: {
        headless: h.headlessRating,
        likeHeadless: h.likeHeadlessRating,
        stealth: h.stealthRating,
      },
      platformEstimate: h.platformEstimate,
      totalLies: lies.totalLies,
      lieKeys: lies.data ? Object.keys(lies.data) : [],
      features: fingerprint.features ? fingerprint.features.version : null,
    };
  });
}

async function readEvaluator(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page
      .evaluate(() => {
        const fingerprint = window.Fingerprint;
        return Boolean(
          fingerprint &&
            fingerprint.headless &&
            fingerprint.headless.headless &&
            fingerprint.headless.likeHeadless &&
            fingerprint.headless.stealth
        );
      })
      .catch(() => false);
    if (ready) return collect(page);
    await page.waitForTimeout(1_000);
  }
  throw new Error("CreepJS did not publish window.Fingerprint within " + timeoutMs + " ms");
}

function grade(raw) {
  const flags = {};
  for (const [key, value] of Object.entries(raw.headless || {})) flags["headless." + key] = value;
  for (const [key, value] of Object.entries(raw.likeHeadless || {})) flags["likeHeadless." + key] = value;
  for (const [key, value] of Object.entries(raw.stealth || {})) flags["headless.stealth." + key] = value;

  const vectors = [];
  let penalty = 0;
  for (const [key, value] of Object.entries(flags)) {
    if (value !== true) continue;
    const weight = WEIGHTS[key] || 0;
    vectors.push({ vector: key, weight });
    penalty += weight;
  }
  vectors.sort((a, b) => b.weight - a.weight || a.vector.localeCompare(b.vector));
  return {
    ok: !vectors.some(item => CRITICAL.has(item.vector)),
    score: Math.max(0, 100 - penalty),
    vectors_flagged: vectors.map(item => item.vector),
    vectors,
  };
}

function printTable(label, graded, raw) {
  console.log("");
  console.log("mode: " + label + "   score: " + graded.score + "/100   ok: " + (graded.ok ? "yes" : "NO"));
  console.log("-".repeat(74));
  console.log("vector".padEnd(46) + "cost".padStart(6));
  console.log("-".repeat(74));
  if (graded.vectors.length === 0) console.log("(no public CreepJS flags fired)");
  for (const item of graded.vectors) {
    console.log(item.vector.padEnd(46) + String(item.weight).padStart(6));
  }
  console.log("-".repeat(74));
  console.log(
    "CreepJS ratings: headless=" +
      raw.ratings.headless +
      " likeHeadless=" +
      raw.ratings.likeHeadless +
      " stealth=" +
      raw.ratings.stealth +
      "   lies=" +
      raw.totalLies
  );
}

async function runMode(mode, args) {
  const ctx = await launchContext({ ...MODES[mode].options, headless: true });
  try {
    const page = await ctx.newPage();
    await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: args.timeout });
    const raw = await readEvaluator(page, args.timeout);
    const graded = grade(raw);
    return { mode: MODES[mode].label, ...graded, raw };
  } finally {
    await ctx.close();
  }
}

const args = parseArgs(process.argv.slice(2));
const results = [];
for (const mode of args.modes) {
  try {
    const result = await runMode(mode, args);
    results.push(result);
    if (!args.json) printTable(result.mode, result, result.raw);
  } catch (error) {
    results.push({ mode, ok: false, error: String(error?.message || error) });
  }
}

if (args.json) {
  console.log(JSON.stringify({ url: args.url, results }, null, 2));
} else if (results.length > 1) {
  console.log("");
  console.log("summary");
  console.log("-".repeat(46));
  console.log("mode".padEnd(24) + "score".padStart(8) + "  ok");
  for (const result of results) {
    if (result.error) console.log(result.mode.padEnd(24) + "  ERROR  " + result.error);
    else console.log(result.mode.padEnd(24) + String(result.score).padStart(8) + "  " + (result.ok ? "yes" : "NO"));
  }
}

const failed = results.some(result => result.error || !result.ok);
process.exit(results.some(result => result.error) ? 2 : failed ? 1 : 0);
