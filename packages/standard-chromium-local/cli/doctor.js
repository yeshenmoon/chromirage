// `lc doctor`: a read-only environment report with actionable fixes. The table and the JSON
// payload are produced from the same check objects, so they can never disagree.

import { ensureBrowser, statusSummary } from "./browser.js";
import { PINNED_CHROMIUM, PRODUCT, TARGET_IDS, tryResolveTarget } from "./paths.js";
import { VERSION } from "./version.js";

const MIN_NODE_MAJOR = 20;

function parseNodeMajor(version) {
  const match = /^v?(\d+)\./.exec(String(version || ""));
  return match ? Number(match[1]) : null;
}

function envProxy(env) {
  const httpsProxy = env.HTTPS_PROXY || env.https_proxy;
  const httpProxy = env.HTTP_PROXY || env.http_proxy;
  const allProxy = env.ALL_PROXY || env.all_proxy;
  return httpsProxy || httpProxy || allProxy || null;
}

function check(id, label, status, detail, fix = null) {
  return { id, label, status, detail, fix };
}

function pathReport(deps) {
  return {
    executable: deps.isSea ? deps.execPath : deps.argv?.[1] || deps.execPath,
    runtimeKind: deps.isSea ? "single-executable" : "node",
    libDir: deps.libDir || null,
    browserCache: deps.browserCacheDir(),
    configDir: deps.configDir(),
    profilesDir: deps.profilesDir(),
  };
}

function formatTable(report) {
  const rows = report.checks.map(item => [item.label, item.status.toUpperCase(), item.detail]);
  const widths = [0, 0, 0].map((_, column) => Math.max(...rows.map(row => row[column].length), column === 1 ? 6 : 0));
  const lines = [
    `${PRODUCT.command} ${VERSION} — doctor`,
    `${report.target || `${report.platform}/${report.arch} (unsupported)`}  (${report.runtime.kind}, Node ${report.runtime.node})`,
    "",
    `  ${"CHECK".padEnd(widths[0])}  ${"STATUS".padEnd(widths[1])}  DETAIL`,
  ];
  for (const row of rows) {
    lines.push(`  ${row[0].padEnd(widths[0])}  ${row[1].padEnd(widths[1])}  ${row[2]}`);
  }
  const failed = report.checks.filter(item => item.status === "fail");
  lines.push("");
  if (failed.length === 0) {
    lines.push("All checks passed.");
  } else {
    lines.push(`${failed.length} check${failed.length === 1 ? "" : "s"} failed.`);
    for (const item of failed) {
      if (item.fix) lines.push(`  ${item.id}: ${item.fix}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Run the checks. `deps.probeBrowser`, `deps.checkDownloadHost`, and `deps.probeProxy` are the
 * only network/process touch points and are injected by tests.
 */
export async function buildDoctorReport(deps, values = {}) {
  const checks = [];
  const nodeMajor = parseNodeMajor(deps.nodeVersion);
  const target = deps.target || tryResolveTarget(deps.platform, deps.arch);
  const runtimeKind = deps.isSea ? "single executable" : "system node";

  if (nodeMajor !== null && nodeMajor >= MIN_NODE_MAJOR) {
    checks.push(check("runtime", "runtime", "pass", `Node ${deps.nodeVersion} (${runtimeKind})`));
  } else if (deps.isSea) {
    checks.push(check("runtime", "runtime", "pass", `embedded Node ${deps.nodeVersion} (${runtimeKind})`));
  } else {
    checks.push(
      check(
        "runtime",
        "runtime",
        "fail",
        `Node ${deps.nodeVersion || "unknown"} (${runtimeKind})`,
        "Install Node.js 20 or newer, or use a single-file lc release binary (it embeds Node)."
      )
    );
  }

  if (target) {
    checks.push(check("platform", "platform", "pass", `${deps.platform}/${deps.arch} -> ${target.id}`));
  } else {
    checks.push(
      check(
        "platform",
        "platform",
        "fail",
        `${deps.platform}/${deps.arch} is not a supported target`,
        `Use a release for one of: ${TARGET_IDS.join(", ")}.`
      )
    );
  }

  let status = await deps.probeBrowser();
  let installError = null;
  if (!status.ready && values.install) {
    try {
      status = await ensureBrowser(deps, {
        values: { ...values, install: true },
        purpose: "doctor",
        repair: true,
        status,
      });
    } catch (error) {
      installError = error;
    }
  }

  if (status.ready) {
    checks.push(check("browser", "browser", "pass", statusSummary(status)));
  } else {
    checks.push(
      check(
        "browser",
        "browser",
        "fail",
        `${statusSummary(status)}${status.cacheDir ? ` (cache: ${status.cacheDir})` : ""}`,
        status.fix || "lc install-browser"
      )
    );
  }

  if (installError) {
    checks.push(check("install", "install", "fail", installError.message, installError.fix || "Check network and retry `lc install-browser`."));
  }

  const cacheDir = status.cacheDir || deps.browserCacheDir();
  checks.push(
    check(
      "browser-cache",
      "browser cache",
      cacheDir ? "pass" : "warn",
      cacheDir || "PLAYWRIGHT_BROWSERS_PATH=0 (browsers live inside the package)"
    )
  );

  if (status.ready) {
    checks.push(check("download-host", "download host", "skip", "not needed while the pinned browser is present"));
  } else {
    const reachable = await deps.checkDownloadHost({ url: "https://cdn.playwright.dev/", timeoutMs: 5000 });
    checks.push(
      check(
        "download-host",
        "download host",
        reachable.ok ? "pass" : "fail",
        reachable.ok ? `cdn.playwright.dev reachable (HTTP ${reachable.status})` : reachable.error || `HTTP ${reachable.status}`,
        "Fix direct connectivity or set HTTPS_PROXY/ALL_PROXY, then run `lc install-browser`."
      )
    );
  }

  const proxy = values.proxy || envProxy(deps.env);
  if (!proxy) {
    checks.push(check("proxy", "proxy", "pass", "none configured (direct connection)"));
  } else {
    let probe;
    try {
      probe = await deps.probeProxy(proxy);
    } catch (error) {
      probe = { ok: false, error: error.message };
    }
    checks.push(
      check(
        "proxy",
        "proxy",
        probe.ok ? "pass" : "fail",
        probe.ok ? `reachable in ${probe.latencyMs}ms (${proxy.replace(/\/\/[^@/]*@/, "//***@")})` : probe.error || "unreachable",
        "Check the proxy URL and credentials (http://user:pass@host:port), or unset the *_PROXY variables for a direct connection."
      )
    );
  }

  const configDir = deps.configDir();
  checks.push(check("config", "config dir", configDir ? "pass" : "warn", `${configDir} (created on first persistent launch)`));

  checks.push(
    check(
      "install",
      "install mode",
      "pass",
      deps.isSea ? `single executable at ${deps.execPath}` : `npm/node entry at ${deps.argv?.[1] || "unknown"}`
    )
  );

  const report = {
    schemaVersion: 1,
    ok: checks.every(item => item.status !== "fail"),
    product: PRODUCT.name,
    command: PRODUCT.command,
    version: VERSION,
    platform: deps.platform,
    arch: deps.arch,
    target: target ? target.id : null,
    runtime: {
      kind: deps.isSea ? "single-executable" : "node",
      node: deps.nodeVersion,
    },
    paths: pathReport(deps),
    pinnedChromium: {
      revision: PINNED_CHROMIUM.revision,
      version: PINNED_CHROMIUM.version,
      playwright: PINNED_CHROMIUM.playwright,
    },
    checks,
  };
  return report;
}

export async function runDoctor({ values, json, deps }) {
  const report = await buildDoctorReport(deps, values);
  if (json) {
    deps.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    deps.stdout.write(formatTable(report));
  }
  return report.ok ? 0 : 1;
}
