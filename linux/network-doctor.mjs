import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bundleEntry = resolve(here, "node_modules/standard-chromium-local/index.js");
const repoEntry = resolve(here, "../packages/standard-chromium-local/index.js");
const modulePath = existsSync(bundleEntry) ? bundleEntry : repoEntry;

const {
  assertFingerprintCoherence,
  challengeLayer,
  checkProxyHealth,
  collectPageSnapshot,
  diagnosePage,
  headfulPreset,
  launchContext,
} = await import(pathToFileURL(modulePath).href);

const EXIT_OK = 0;
const EXIT_NOT_OK = 1;
const EXIT_ERROR = 2;

export function parseArgs(argv) {
  const opts = {
    proxies: [],
    urls: [],
    region: undefined,
    geoip: false,
    geoipEndpoint: undefined,
    screenshotDir: undefined,
    timeoutMs: 30000,
    settleMs: undefined,
    maxSettleMs: undefined,
    retries: 1,
    retryDelayMs: 1000,
    caCert: undefined,
    xvfb: false,
    headless: undefined,
    webrtc: false,
    stealth: false,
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
    } else if (arg === "--max-settle") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value < 0) throw new Error("--max-settle requires a non-negative millisecond number");
      opts.maxSettleMs = value;
    } else if (arg === "--retries") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 0) throw new Error("--retries requires a non-negative integer");
      opts.retries = value;
    } else if (arg === "--retry-delay") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value < 0) throw new Error("--retry-delay requires a non-negative millisecond number");
      opts.retryDelayMs = value;
    } else if (arg === "--ca-cert") {
      const value = argv[++i];
      if (!value) throw new Error("--ca-cert requires a PEM file path");
      opts.caCert = resolve(value);
    } else if (arg === "--xvfb") {
      opts.xvfb = true;
    } else if (arg === "--headful") {
      const preset = headfulPreset();
      opts.headless = preset.headless;
      if (opts.xvfb === false) opts.xvfb = preset.xvfb;
    } else if (arg === "--stealth") {
      opts.stealth = true;
    } else if (arg === "--webrtc") {
      const next = argv[i + 1];
      if (next === "disable_non_proxied_udp" || next === "default_public_interface_only") {
        opts.webrtc = next;
        i++;
      } else {
        opts.webrtc = true;
      }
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
    "Usage: bash doctor.sh --network [--proxy <url>]... [--region <CC>] [--geoip] [--geoip-endpoint <url>] [--screenshot-dir <dir>] [--timeout <ms>] [--settle <ms>] [--max-settle <ms>] [--retries <n>] [--retry-delay <ms>] [--ca-cert <pem>] [--xvfb] [--headful] [--stealth] [--webrtc [disable_non_proxied_udp|default_public_interface_only]] [--no-health-check] [url ...]\n" +
      "Exit codes: 0 = every URL ok; 1 = at least one URL not ok; 2 = usage error, unreachable proxy, or the run could not complete.\n" +
      "With --stealth the run uses the stealth + fingerprint layers and adds \"layer\" to every result, so a failing site says which layer it is stuck at (transport / proxy / tls / challenge / fingerprint / stealth).\n" +
      "Defaults: --settle 30000 (passive interstitial wait, adaptively extended up to --max-settle 45000 unless --settle is given), --retries 1 (one retry for network_error/timeout)."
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

function computeExitCode(report, expectedUrlCount) {
  if (report.error) return EXIT_ERROR;
  if (!Array.isArray(report.results) || report.results.length !== expectedUrlCount) return EXIT_ERROR;
  if (!report.results.every(item => item && item.status === "ok")) return EXIT_NOT_OK;
  return EXIT_OK;
}

function finish(report, expectedUrlCount) {
  const counts = {};
  for (const r of report.results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
  }
  if (Object.keys(counts).length > 0) report.summary.countsByStatus = counts;
  const layers = {};
  for (const result of report.results) {
    if (!result) continue;
    const layer = result.layer || "unknown";
    layers[layer] = (layers[layer] || 0) + 1;
  }
  if (Object.keys(layers).length > 0) report.summary.layerCounts = layers;
  if (report.selfCheck) report.summary.stealthOk = report.selfCheck.summary.allConsistent;
  const code = computeExitCode(report, expectedUrlCount);
  report.summary.allOk = code === EXIT_OK;
  report.summary.exitCode = code;
  process.exitCode = code;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, () => process.exit(code));
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exit(EXIT_ERROR);
  }

  if (opts.help) {
    printUsage();
    process.exit(EXIT_OK);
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
      ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
      ...(opts.webrtc ? { webrtcLeakPrevention: opts.webrtc } : {}),
      stealth: opts.stealth,
      timeoutMs: opts.timeoutMs,
      settleMs: opts.settleMs,
      maxSettleMs: opts.maxSettleMs ?? null,
      retries: opts.retries,
      caCert: opts.caCert || null,
      screenshotDir: opts.screenshotDir || null,
    },
    exitGeo: null,
    proxyHealth: null,
    proxyEvents: [],
    proxyDiagnostics: null,
    caTrust: null,
    summary: {
      total: opts.urls.length,
      countsByStatus: {},
      allOk: false,
      exitCode: EXIT_ERROR,
    },
    results: [],
    error: null,
  };

  if (opts.healthCheck) {
    try {
      const health = await checkProxyHealth(proxyInput, {
        timeoutMs: Math.min(opts.timeoutMs, 10000),
        caCertPath: opts.caCert,
      });
      report.proxyHealth = health;
      if (health.mode === "bridge" && !health.ok) {
        const summary = health.results
          .filter(item => !item.ok)
          .map(item => `${item.server} (${item.error})`)
          .join("; ");
        report.error = `Proxy unreachable: ${summary}`;
        report.summary.countsByStatus = { proxy_error: opts.urls.length };
        return finish(report, opts.urls.length);
      }
    } catch (err) {
      report.error = err?.message || String(err);
      return finish(report, opts.urls.length);
    }
  }

  let ctx;
  try {
    const geoipOption = opts.geoip
      ? (opts.geoipEndpoint ? { endpoint: opts.geoipEndpoint, timeoutMs: Math.min(opts.timeoutMs, 8000) } : true)
      : undefined;
    ctx = await launchContext({
      proxy: proxyInput,
      region: opts.region,
      ...(geoipOption !== undefined ? { geoip: geoipOption } : {}),
      xvfb: opts.xvfb,
      ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
      ...(opts.webrtc ? { webrtcLeakPrevention: opts.webrtc } : {}),
      ...(opts.stealth ? { stealth: true, fingerprint: true } : {}),
      caCertPath: opts.caCert,
      proxyHealthCheck: false,
      timeout: opts.timeoutMs,
      onProxyError: event => {
        if (report.proxyEvents.length < 50) {
          report.proxyEvents.push(event);
        }
      },
    });
    report.exitGeo = typeof ctx.exitGeo === "function" ? ctx.exitGeo() : null;
    report.caTrust = typeof ctx.caTrust === "function" ? ctx.caTrust() : null;

    const page = await ctx.newPage();
    for (let i = 0; i < opts.urls.length; i++) {
      const url = opts.urls[i];
      const screenshotPath = opts.screenshotDir ? join(opts.screenshotDir, safeSlug(url, i)) : null;
      const result = await diagnosePage(page, url, {
        timeoutMs: opts.timeoutMs,
        ...(opts.settleMs !== undefined ? { settleMs: opts.settleMs } : {}),
        ...(opts.maxSettleMs !== undefined ? { maxSettleMs: opts.maxSettleMs } : {}),
        retries: opts.retries,
        retryDelayMs: opts.retryDelayMs,
        captureConsole: true,
        captureFailedRequests: true,
        screenshotOnFailurePath: screenshotPath,
      });
      report.results.push(result);
    }

    if (opts.stealth) {
      const fingerprintInfo = typeof ctx.fingerprintInfo === "function" ? ctx.fingerprintInfo() : null;
      const probeFonts = fingerprintInfo && Array.isArray(fingerprintInfo.fonts) ? fingerprintInfo.fonts : [];
      const raw = await collectPageSnapshot(page, { probeFonts });
      const coherence = assertFingerprintCoherence(raw, { stealth: true, fingerprint: true, probeFonts });
      report.selfCheck = {
        fingerprint: fingerprintInfo,
        summary: coherence.summary,
        failed: coherence.checks.filter(item => item.consistent === false),
      };
      for (const result of report.results) {
        result.stealthOk = coherence.summary.allConsistent;
      }
    }
    for (const result of report.results) {
      result.layer = challengeLayer(result);
    }
    report.proxyDiagnostics = typeof ctx.proxyDiagnostics === "function" ? ctx.proxyDiagnostics() : null;
  } catch (err) {
    report.error = err?.message || String(err);
  } finally {
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }

  finish(report, opts.urls.length);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch(err => {
    console.error(`network-doctor failed: ${err?.stack || err}`);
    process.exit(EXIT_ERROR);
  });
}
