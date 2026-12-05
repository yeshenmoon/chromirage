#!/usr/bin/env node
// Cross-shield benchmark CLI.
//
//   node benchmark-cli.mjs                        # sdk mode, 1 round, headless, default targets
//   node benchmark-cli.mjs --mode stock           # stock Playwright as a control
//   node benchmark-cli.mjs --rounds 3 --vendor datadome,akamai
//   node benchmark-cli.mjs --proxy socks5://127.0.0.1:17023
//   node benchmark-cli.mjs --out bench/latest.json --baseline bench/baseline.json
//   node benchmark-cli.mjs --headful              # opt in to a visible window (default is headless)
//
// Runs headless by default so a benchmark never opens a window or steals focus from the user; `--headful`
// is the escape hatch for a target that measured differently under headless.
//
// Exits 1 when a baseline was supplied and any target regressed, so it can be used as a gate.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium } from "playwright";

import { BENCHMARK_TARGETS } from "./benchmark-targets.js";
import { auditAgainstBlockedList, diffSnapshots, formatSnapshotTable, permanentlyBlocked, runBenchmark } from "./benchmark.js";

async function readBlockedList() {
  try {
    const text = await readFile(new URL("./bench/blocked-targets.json", import.meta.url), "utf8");
    return JSON.parse(text).blocked || [];
  } catch {
    return [];
  }
}

export function parseArgs(argv) {
  // Headless by default: a benchmark run opens one browser per attempt, and a visible window steals focus
  // from whatever else is on screen. Pass --headful when a site must be watched (or behaves differently).
  const out = { mode: "sdk", rounds: 1, headless: true, settleMs: 12000, out: null, baseline: null, proxy: null, retryVia: null, vendor: null, egress: null, autoSettle: true, cdp: null, vm: null };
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
      case "--headful": out.headless = false; break;
      case "--settle": out.settleMs = Number(next()); break;
      case "--out": out.out = next(); break;
      case "--baseline": out.baseline = next(); break;
      case "--proxy": out.proxy = next(); break;
      case "--retry-via": out.retryVia = next(); break;
      case "--cdp": out.cdp = next(); break;
      case "--vm": out.vm = next(); break;
      case "--vendor": out.vendor = next().split(",").map(item => item.trim()).filter(Boolean); break;
      case "--egress": out.egress = next(); break;
      case "--no-settle": out.autoSettle = false; break;
      case "--help":
      case "-h":
        console.log("usage: node benchmark-cli.mjs [--mode sdk|stock] [--rounds N] [--vendor a,b] [--proxy URL] [--retry-via URL] [--cdp URL] [--vm user@host[:port]] [--out FILE] [--baseline FILE] [--settle MS] [--no-settle] [--headful]");
        process.exit(0);
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!["sdk", "stock"].includes(out.mode)) throw new Error(`--mode must be sdk or stock, got ${out.mode}`);
  if (out.cdp && out.vm) throw new Error("--cdp and --vm are mutually exclusive");
  if ((out.cdp || out.vm) && out.mode === "stock") {
    throw new Error("--cdp/--vm attach to an existing browser and need --mode sdk");
  }
  return out;
}

/** Parse `--vm user@host[:port]` into connectViaSsh options. */
export function parseVmTarget(spec) {
  if (typeof spec !== "string" || !spec.trim()) throw new Error("--vm needs user@host[:port]");
  const value = spec.trim();
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) throw new Error(`--vm must look like user@host[:port], got ${value}`);
  const user = value.slice(0, at);
  let host = value.slice(at + 1);
  let port = 22;
  // A trailing :port (IPv6 hosts are not supported here; use the JS API with explicit port instead).
  const match = /^(.*):(\d+)$/.exec(host);
  if (match && !match[1].includes(":")) {
    host = match[1];
    port = Number(match[2]);
  }
  if (!host) throw new Error(`--vm has no host in ${value}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--vm has an invalid port in ${value}`);
  return { user, host, port };
}

// `deps` lets a test inject a fake launcher so the headless wiring can be asserted without a browser.
export async function makeSdkFactory(options, deps = {}) {
  if (options && (options.cdp || options.vm)) return makeAttachFactory(options, deps);
  const launchContext = deps.launchContext || (await import("./index.js")).launchContext;
  const factoryFor = proxy => async () => {
    // `headless` is passed explicitly (the CLI default is true). launchContext only falls back to a window
    // when the caller omits it, so an explicit boolean always wins over the internal default.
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

/**
 * Attach mode for `--cdp` / `--vm`: the page factory connects to the browser instead of launching one.
 * The remote browser owns its network, so `--proxy` / `--retry-via` have no meaning here.
 */
export async function makeAttachFactory(options, deps = {}) {
  const connectContext = deps.connectContext || (await import("./index.js")).connectContext;
  const connectViaSsh = deps.connectViaSsh || (await import("./index.js")).connectViaSsh;
  if (options.proxy || options.retryVia) {
    throw new Error("--proxy/--retry-via cannot be applied to an attached browser; configure the proxy on that browser instead");
  }
  const factoryFor = () => async () => {
    const context = options.cdp
      ? await connectContext({ cdpEndpoint: options.cdp, stealth: true, fingerprint: true })
      : await connectViaSsh({ ...parseVmTarget(options.vm), stealth: true, fingerprint: true });
    const page = await context.newPage();
    page.__context = context;
    return page;
  };
  return { primary: factoryFor(), retry: null, transport: options.cdp ? "cdp" : "ssh-cdp" };
}

export async function makeStockFactory(options, deps = {}) {
  const browserType = deps.chromium || chromium;
  // Chromium's `--proxy-server` understands `socks5://` but not the `socks5h://` spelling (DNS through the
  // proxy), and Playwright rejects the scheme outright with ERR_NO_SUPPORTED_PROXIES. Normalise the label so
  // the control run fails on shields, not on a proxy URL it could never dial.
  const stockProxy = proxy => (proxy ? { server: String(proxy).replace(/^socks5h:/i, "socks5:") } : null);
  const factoryFor = proxy => async () => {
    const browser = await browserType.launch({
      headless: options.headless,
      args: ["--disable-blink-features=AutomationControlled"],
      ...(stockProxy(proxy) ? { proxy: stockProxy(proxy) } : {}),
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
    transport: factories.transport || "launch",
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
  console.log(formatSnapshotTable(snapshot));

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

// Only run when invoked directly, so a test can import `parseArgs`/the factories without launching browsers.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
}
