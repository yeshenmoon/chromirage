import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bundleEntry = resolve(here, "node_modules/standard-chromium-local/index.js");
const repoEntry = resolve(here, "../packages/standard-chromium-local/index.js");
const modulePath = existsSync(bundleEntry) ? bundleEntry : repoEntry;

const {
  ProxyUnreachableError,
  checkProxyHealth,
  diagnosePage,
  launchContext,
} = await import(pathToFileURL(modulePath).href);

function parseArgs(argv) {
  const opts = {
    proxies: [],
    urls: [],
    region: undefined,
    geoip: false,
    geoipEndpoint: undefined,
    screenshotDir: undefined,
    timeoutMs: 30000,
    settleMs: 8000,
    xvfb: false,
    healthCheck: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--proxy") {
      const value = argv[++i];
      if (!value) throw new Error("--proxy requires a URL argument");
      opts.proxies.push(value);
    } else if (arg === "--region") {
      const value = argv[++i];
      if (!value) throw new Error("--region requires a country code (e.g. US, JP, MX)");
      opts.region = value;
    } else if (arg === "--geoip") {
      opts.geoip = true;
    } else if (arg === "--geoip-endpoint") {
      const value = argv[++i];
      if (!value) throw new Error("--geoip-endpoint requires an HTTP(S) URL");
      opts.geoip = true;
      opts.geoipEndpoint = value;
    } else if (arg === "--screenshot-dir") {
      const value = argv[++i];
      if (!value) throw new Error("--screenshot-dir requires a directory path");
      opts.screenshotDir = resolve(value);
    } else if (arg === "--timeout") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--timeout requires a positive millisecond number");
      opts.timeoutMs = value;
    } else if (arg === "--settle") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value < 0) throw new Error("--settle requires a non-negative millisecond number");
      opts.settleMs = value;
    } else if (arg === "--xvfb") {
      opts.xvfb = true;
    } else if (arg === "--no-health-check") {
      opts.healthCheck = false;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.urls.push(arg);
    }
  }

  if (opts.urls.length === 0) {
    opts.urls.push("https://example.com/");
  }
  return opts;
}

function printUsage() {
  console.error(
    "Usage: bash doctor.sh --network [--proxy <url>]... [--region <CC>] [--geoip] [--geoip-endpoint <url>] [--screenshot-dir <dir>] [--timeout <ms>] [--settle <ms>] [--xvfb] [--no-health-check] [url ...]"
  );
}

function safeSlug(url, index) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/[^A-Za-z0-9._-]+/g, "_");
    return `${index + 1}-${host || "page"}.png`;
  } catch {
    return `${index + 1}-page.png`;
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exit(2);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (opts.screenshotDir) {
    mkdirSync(opts.screenshotDir, { recursive: true });
  }

  const proxyInput = opts.proxies.length === 0
    ? undefined
    : (opts.proxies.length === 1 ? opts.proxies[0] : opts.proxies);

  const report = {
    timestamp: new Date().toISOString(),
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      region: opts.region || null,
      geoip: opts.geoip,
      xvfb: opts.xvfb,
      timeoutMs: opts.timeoutMs,
      settleMs: opts.settleMs,
      screenshotDir: opts.screenshotDir || null,
    },
    exitGeo: null,
    proxyHealth: null,
    proxyEvents: [],
    proxyDiagnostics: null,
    summary: {
      total: opts.urls.length,
      countsByStatus: {},
      allOk: false,
    },
    results: [],
    error: null,
  };

  if (opts.healthCheck) {
    try {
      const checks = await checkProxyHealth({
        proxy: proxyInput,
        timeoutMs: Math.min(opts.timeoutMs, 10000),
        failOnUnreachable: true,
      });
      report.proxyHealth = checks;
    } catch (err) {
      if (err instanceof ProxyUnreachableError) {
        report.proxyHealth = err.results;
        report.error = err.message;
        report.summary.countsByStatus = { proxy_error: opts.urls.length };
        console.log(JSON.stringify(report, null, 2));
        process.exit(2);
      }
      report.error = err?.message || String(err);
      console.log(JSON.stringify(report, null, 2));
      process.exit(2);
    }
  }

  let ctx;
  try {
    const geoipOption = opts.geoip
      ? (opts.geoipEndpoint ? { endpoint: opts.geoipEndpoint, timeoutMs: Math.min(opts.timeoutMs, 8000) } : true)
      : false;
    ctx = await launchContext({
      proxy: proxyInput,
      region: opts.region,
      geoip: geoipOption,
      xvfb: opts.xvfb,
      proxyHealthCheck: false,
      timeout: opts.timeoutMs,
      onProxyError: event => {
        if (report.proxyEvents.length < 50) {
          report.proxyEvents.push(event);
        }
      },
    });
    report.exitGeo = typeof ctx.exitGeo === "function" ? ctx.exitGeo() : null;

    const page = await ctx.newPage();
    for (let i = 0; i < opts.urls.length; i++) {
      const url = opts.urls[i];
      const screenshotPath = opts.screenshotDir ? join(opts.screenshotDir, safeSlug(url, i)) : null;
      const result = await diagnosePage(page, url, {
        timeoutMs: opts.timeoutMs,
        settleMs: opts.settleMs,
        captureConsole: true,
        captureFailedRequests: true,
        screenshotOnFailurePath: screenshotPath,
        proxyDiagnostics: () => (typeof ctx.proxyDiagnostics === "function" ? ctx.proxyDiagnostics() : null),
      });
      report.results.push(result);
    }
    report.proxyDiagnostics = typeof ctx.proxyDiagnostics === "function" ? ctx.proxyDiagnostics() : null;
  } catch (err) {
    report.error = err?.message || String(err);
  } finally {
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }

  const counts = {};
  for (const r of report.results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
  }
  report.summary.countsByStatus = counts;
  report.summary.allOk =
    !report.error &&
    report.results.length === opts.urls.length &&
    report.results.every(r => r.status === "ok");

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.summary.allOk ? 0 : 1);
}

main();
