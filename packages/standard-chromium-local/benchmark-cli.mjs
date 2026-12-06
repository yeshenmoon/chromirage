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

import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { chromium } from "playwright";

import { BENCHMARK_TARGETS } from "./benchmark-targets.js";
import { auditAgainstBlockedList, diffSnapshots, formatSnapshotTable, permanentlyBlocked, runBenchmark } from "./benchmark.js";
import { assertHeadlessSafe, resolveBlockedTargets } from "./agent.js";
import { parseVmTarget } from "./attach.js";

// Re-exported for callers/tests that used `parseVmTarget` from this module; the implementation lives
// in attach.js next to the SSH transport it configures, so there is one parser for both entry points.
export { parseVmTarget };

async function readBlockedList() {
  // The bundled single executable has no module URL pointing at the checkout, so allow the
  // staged install to point at its copied bench/ directory, then fall back to cwd.
  const candidates = [];
  if (process.env.LC_BENCH_DIR) candidates.push(resolve(process.env.LC_BENCH_DIR, "blocked-targets.json"));
  try {
    candidates.push(new URL("./bench/blocked-targets.json", import.meta.url));
  } catch {
    /* import.meta.url is unavailable in some bundled builds */
  }
  candidates.push(resolve("bench/blocked-targets.json"));
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, "utf8");
      return JSON.parse(text).blocked || [];
    } catch {
      /* try the next location */
    }
  }
  return resolveBlockedTargets().targets;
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
      case "--only": out.only = next().split(",").map(item => item.trim()).filter(Boolean); break;
      case "--egress": out.egress = next(); break;
      case "--no-settle": out.autoSettle = false; break;
      case "--help":
      case "-h":
        console.log("usage: node benchmark-cli.mjs [--mode sdk|stock] [--rounds N] [--vendor a,b] [--only id,id] [--proxy URL] [--retry-via URL] [--cdp URL] [--vm user@host[:port]] [--out FILE] [--baseline FILE] [--settle MS] [--no-settle] [--headful]");
        process.exit(0);
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!["sdk", "stock"].includes(out.mode)) throw new Error(`--mode must be sdk or stock, got ${out.mode}`);
  if (out.cdp && out.vm) throw new Error("--cdp and --vm are mutually exclusive");
  if (out.cdp && (out.proxy || out.retryVia)) {
    throw new Error("--cdp attaches to an existing browser; --proxy/--retry-via cannot be applied. Drop them or use --proxy for a managed browser.");
  }
  if ((out.cdp || out.vm) && out.mode === "stock") {
    throw new Error("--cdp/--vm attach to an existing browser and need --mode sdk");
  }
  return out;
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

/**
 * CDP-only attach helper kept for callers that connect with Playwright's raw `connectOverCDP`.
 * `makeAttachFactory` is the transport the CLI uses because it also covers SSH/VM attaches; this
 * one is a thin compatibility shim that gives each attempt a fresh context and only closes the
 * CDP connection (never the remote browser process).
 */
export async function makeCdpFactory(options, deps = {}) {
  const browserType = deps.chromium || chromium;
  const connect = deps.connectOverCDP || browserType.connectOverCDP.bind(browserType);
  const factory = async () => {
    const browser = await connect(options.cdp);
    const context = await browser.newContext();
    const page = await context.newPage();
    page.__cdpBrowser = browser;
    page.__context = context;
    return page;
  };
  return { primary: factory, retry: null };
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
    if (page.__cdpBrowser) {
      await page.__context?.close();
      await page.__cdpBrowser.close();
    } else if (page.__context) await page.__context.close();
    else if (page.__browser) await page.__browser.close();
    else if (page.context) await page.context().close();
  } catch {
    /* already closed */
  }
}

function selectTargets(vendors, only) {
  let list = [...BENCHMARK_TARGETS];
  // `--only` wins over `--vendor`: it names exact target ids, so an attack run can spend its budget on
  // the few sites under investigation instead of re-testing every page that shares a vendor.
  if (only && only.length > 0) {
    const wanted = new Set(only);
    list = list.filter(target => wanted.has(target.id));
    const missing = only.filter(id => !list.some(target => target.id === id));
    if (missing.length > 0) throw new Error(`--only: unknown target id(s): ${missing.join(", ")}`);
    return list;
  }
  if (!vendors || vendors.length === 0) return list;
  return list.filter(target => vendors.includes(target.vendor));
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

export async function main(argv = process.argv.slice(2), { env = process.env, platform = process.platform } = {}) {
  const options = parseArgs(argv);
  assertHeadlessSafe({ headless: options.headless, env, platform });
  const targets = selectTargets(options.vendor, options.only);
  if (targets.length === 0) throw new Error(`no targets for vendor(s) ${options.vendor.join(",")}`);

  const factories = options.cdp || options.vm
    ? await makeAttachFactory(options)
    : options.mode === "sdk"
      ? await makeSdkFactory(options)
      : await makeStockFactory(options);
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
    egress: options.egress || options.proxy || options.cdp || process.env.BENCHMARK_EGRESS || "direct",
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

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

// Only run when invoked directly, so a test can import `parseArgs`/the factories without launching browsers.
if (isDirectInvocation()) {
  main().catch(error => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
}
