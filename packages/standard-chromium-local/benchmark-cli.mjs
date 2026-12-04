#!/usr/bin/env node
// Cross-shield benchmark CLI.
//
//   node benchmark-cli.mjs                        # sdk mode, 2 rounds, default targets
//   node benchmark-cli.mjs --mode stock           # stock Playwright as a control
//   node benchmark-cli.mjs --rounds 3 --vendor datadome,akamai
//   node benchmark-cli.mjs --proxy socks5://127.0.0.1:17023
//   node benchmark-cli.mjs --out bench/latest.json --baseline bench/baseline.json
//
// Exits 1 when a baseline was supplied and any target regressed, so it can be used as a gate.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { chromium } from "playwright";

import { BENCHMARK_TARGETS } from "./benchmark-targets.js";
import { auditAgainstBlockedList, diffSnapshots, permanentlyBlocked, runBenchmark } from "./benchmark.js";

async function readBlockedList() {
  try {
    const text = await readFile(new URL("./bench/blocked-targets.json", import.meta.url), "utf8");
    return JSON.parse(text).blocked || [];
  } catch {
    return [];
  }
}

function parseArgs(argv) {
  const out = { mode: "sdk", rounds: 2, headless: false, settleMs: 12000, out: null, baseline: null, proxy: null, retryVia: null, vendor: null, egress: null, autoSettle: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case "--mode": out.mode = next(); break;
      case "--rounds": out.rounds = Number(next()); break;
      case "--headless": out.headless = true; break;
      case "--settle": out.settleMs = Number(next()); break;
      case "--out": out.out = next(); break;
      case "--baseline": out.baseline = next(); break;
      case "--proxy": out.proxy = next(); break;
      case "--retry-via": out.retryVia = next(); break;
      case "--vendor": out.vendor = next().split(",").map(item => item.trim()).filter(Boolean); break;
      case "--egress": out.egress = next(); break;
      case "--no-settle": out.autoSettle = false; break;
      case "--help":
      case "-h":
        console.log("usage: node benchmark-cli.mjs [--mode sdk|stock] [--rounds N] [--vendor a,b] [--proxy URL] [--retry-via URL] [--out FILE] [--baseline FILE] [--settle MS] [--no-settle] [--headless]");
        process.exit(0);
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!["sdk", "stock"].includes(out.mode)) throw new Error(`--mode must be sdk or stock, got ${out.mode}`);
  return out;
}

async function makeSdkFactory(options) {
  const { launchContext } = await import("./index.js");
  const factoryFor = proxy => async () => {
    const context = await launchContext({
      headless: options.headless,
      stealth: true,
      fingerprint: true,
      ...(proxy ? { proxy } : {}),
    });
    const page = await context.newPage();
    page.__context = context;
    return page;
  };
  return { primary: factoryFor(options.proxy), retry: options.retryVia ? factoryFor(options.retryVia) : null };
}

async function makeStockFactory(options) {
  const factoryFor = proxy => async () => {
    const browser = await chromium.launch({
      headless: options.headless,
      args: ["--disable-blink-features=AutomationControlled"],
      ...(proxy ? { proxy: { server: proxy } } : {}),
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.__browser = browser;
    return page;
  };
  return { primary: factoryFor(options.proxy), retry: options.retryVia ? factoryFor(options.retryVia) : null };
}

async function closePage(page) {
  try {
    if (page.__context) await page.__context.close();
    else if (page.__browser) await page.__browser.close();
    else if (page.context) await page.context().close();
  } catch {
    /* already closed */
  }
}

function selectTargets(vendors) {
  if (!vendors || vendors.length === 0) return [...BENCHMARK_TARGETS];
  return BENCHMARK_TARGETS.filter(target => vendors.includes(target.vendor));
}

function formatTable(snapshot) {
  const lines = [];
  const pad = (text, width) => String(text).padEnd(width);
  lines.push(`${pad("target", 22)} ${pad("vendor", 12)} ${pad("pass", 8)} ${pad("egress", 14)} ${pad("kinds", 30)} title`);
  for (const target of snapshot.targets) {
    const marks = target.attempts.map(item => (item.passed ? "PASS" : "fail")).join(",");
    const kinds = [...new Set(target.attempts.map(item => item.kind))].join("/");
    const egresses = [...new Set(target.attempts.map(item => item.egressUsed || "-").filter(Boolean))].join("/");
    const title = target.attempts[target.attempts.length - 1].observable.title;
    lines.push(`${pad(target.id, 22)} ${pad(target.vendor, 12)} ${pad(`${target.passes}/${target.rounds}`, 8)} ${pad(egresses, 14)} ${pad(kinds, 30)} ${title}`);
  }
  const t = snapshot.totals;
  lines.push("");
  lines.push(`overall: ${t.solvedTargets}/${t.targets} targets solved, ${t.passes}/${t.attempts} attempts (${(t.passRate * 100).toFixed(0)}%)`);
  for (const [vendor, bucket] of Object.entries(snapshot.vendors)) {
    lines.push(`  ${pad(vendor, 12)} ${bucket.targetPasses}/${bucket.targets} targets, ${bucket.passes}/${bucket.attempts} attempts`);
  }
  return lines.join("\n");
}

function egressLabel(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return /^socks/.test(parsed.protocol) ? `socks ${parsed.host}` : parsed.host || url;
  } catch {
    return url;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targets = selectTargets(options.vendor);
  if (targets.length === 0) throw new Error(`no targets for vendor(s) ${options.vendor.join(",")}`);

  const factories = options.mode === "sdk" ? await makeSdkFactory(options) : await makeStockFactory(options);
  const known = await readBlockedList();

  let done = 0;
  const total = targets.length * options.rounds;
  const startedAt = Date.now();
  const snapshot = await runBenchmark({
    targets,
    createPage: factories.primary,
    createRetryPage: factories.retry,
    closePage,
    rounds: options.rounds,
    settleMs: options.settleMs,
    autoSettle: options.autoSettle,
    mode: options.mode,
    egress: options.egress || options.proxy || process.env.BENCHMARK_EGRESS || "direct",
    retryEgress: options.retryVia ? egressLabel(options.retryVia) : null,
    blockedIds: new Set(known.map(item => item.id)),
    onResult: ({ target, round, record }) => {
      done += 1;
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
      const retried = record.egressAttempts && record.egressAttempts.length > 1 ? ` egress=${record.egressUsed}` : "";
      process.stdout.write(
        `[${String(done).padStart(2)}/${total} ${elapsed}s] ${target.id} r${round} ${record.passed ? "PASS" : "fail"} ` +
          `vendor=${record.vendor} kind=${record.kind} status=${record.observable.status} chars=${record.observable.chars}${retried}\n`
      );
    },
  });

  console.log("");
  console.log(formatTable(snapshot));

  const blocked = permanentlyBlocked(snapshot);
  if (blocked.length > 0) {
    const known = await readBlockedList();
    const audit = auditAgainstBlockedList(snapshot, known);
    console.log("");
    if (audit.expected.length > 0) {
      console.log("expected failures (documented in bench/blocked-targets.json):");
      for (const item of audit.expected) console.log(`  ${item.id} (${item.vendor}) ${item.reason} :: ${item.title}`);
    }
    if (audit.unexpected.length > 0) {
      console.log("");
      console.log("UNEXPECTED failures (never passed, not in the blocked list):");
      for (const item of audit.unexpected) {
        console.log(`  ${item.id} (${item.vendor}) kinds=${item.kinds.join("/")} status=${item.status} :: ${item.title}`);
      }
      process.exitCode = 1;
    }
    if (audit.nowPassing.length > 0) {
      console.log("");
      console.log("now passing (shrink bench/blocked-targets.json):");
      for (const item of audit.nowPassing) console.log(`  ${item.id} ${(item.passRate * 100).toFixed(0)}% (was blocked: ${item.reason})`);
    }
  }

  if (options.out) {
    const outPath = resolve(options.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(`\nwrote ${outPath}`);
  }

  if (options.baseline) {
    let before = null;
    try {
      before = JSON.parse(await readFile(resolve(options.baseline), "utf8"));
    } catch (error) {
      console.error(`could not read baseline ${options.baseline}: ${error.message}`);
    }
    if (before) {
      const diff = diffSnapshots(before, snapshot);
      console.log("");
      if (!diff.changed) {
        console.log(`no per-target change vs ${options.baseline}`);
      } else {
        console.log(`diff vs ${options.baseline}:`);
        for (const change of diff.changes) console.log(`  ${change.id}: ${change.change} ${change.before} -> ${change.after}`);
        if (diff.changes.some(change => change.change === "regressed")) {
          console.error("\nregression detected");
          process.exitCode = 1;
        }
      }
    }
  }
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
