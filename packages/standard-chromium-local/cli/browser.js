// Browser provisioning: probe the Playwright-pinned Chromium, verify the exact version, and
// download it on demand with an explicit consent gate.

import {
  BrowserMissingError,
  CliError,
  InstallDeclinedError,
  NetworkUnavailableError,
} from "./errors.js";
import { PINNED_CHROMIUM } from "./paths.js";

const DOWNLOAD_HOST = "https://cdn.playwright.dev/";

function firstLine(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)[0] || null;
}

export function extractRevision(pathOrMessage) {
  if (!pathOrMessage) return null;
  const match = /chromium[-_](\d+)/i.exec(String(pathOrMessage));
  return match ? match[1] : null;
}

export function cacheRootFromExecutable(executablePath) {
  if (!executablePath) return null;
  const normalized = String(executablePath).replace(/\\/g, "/");
  const index = normalized.search(/\/chromium[-_]\d+/i);
  if (index < 0) return null;
  return normalized.slice(0, index) || "/";
}

function registryInfo(deps) {
  try {
    const registry = deps.loadPlaywrightRegistry?.();
    if (!registry) return null;
    const executable = registry.registry.executables().find(item => item.name === PINNED_CHROMIUM.name);
    if (!executable) return null;
    return {
      revision: extractRevision(executable.directory),
      version: executable.browserVersion || null,
      directory: executable.directory,
    };
  } catch {
    return null;
  }
}

/**
 * Probe the pinned browser. Everything that can fail (Playwright resolution, the executable
 * check, `--version`) is reported instead of thrown, so `lc doctor` can render a row per cause.
 */
export async function probeBrowser(deps) {
  const info = registryInfo(deps);
  const expectedRevision = PINNED_CHROMIUM.revision;
  const expectedVersion = PINNED_CHROMIUM.version;
  const base = {
    expectedRevision,
    expectedVersion,
    pinnedPlaywright: PINNED_CHROMIUM.playwright,
    cacheDir: deps.browserCacheDir?.() ?? null,
    playwrightRevision: info?.revision ?? null,
    executablePath: null,
    version: null,
    revision: null,
    versionMatches: false,
    revisionMatches: false,
    present: false,
    ready: false,
    reason: "missing",
    error: null,
  };

  let playwright;
  try {
    playwright = await deps.loadPlaywright();
  } catch (error) {
    return { ...base, reason: "playwright-missing", error: error.message, fix: error.fix || null };
  }

  let executablePath = null;
  let probeError = null;
  try {
    executablePath = playwright.chromium.executablePath();
  } catch (error) {
    probeError = error?.message || String(error);
  }

  const revision = extractRevision(executablePath) || extractRevision(probeError) || info?.revision || null;
  const cacheDir = cacheRootFromExecutable(executablePath) || base.cacheDir;
  const present = Boolean(executablePath) && Boolean(deps.existsSync(executablePath));

  let version = null;
  if (present) {
    const result = await deps.runProcess(executablePath, ["--version"], { timeoutMs: 8000, env: deps.env });
    version = firstLine(result.stdout) || firstLine(result.stderr);
  }

  const revisionMatches = revision === expectedRevision;
  const versionMatches = Boolean(version) && version.includes(expectedVersion);
  const common = {
    ...base,
    cacheDir,
    executablePath,
    version,
    revision,
    revisionMatches,
    versionMatches,
    present,
    error: probeError,
  };

  if (!present && !revisionMatches && revision) {
    return {
      ...common,
      reason: "revision-mismatch",
      fix: `This lc build pins Chromium r${expectedRevision}, but the installed Playwright resolves r${revision}. Reinstall standard-chromium-local@1.3.0 (or run npm ci in the repo) so the pin and Playwright agree.`,
    };
  }
  if (!present) {
    return { ...common, reason: "missing", fix: "lc install-browser" };
  }
  if (!revisionMatches) {
    return {
      ...common,
      reason: "revision-mismatch",
      fix: `Installed Chromium is r${revision}; lc pins r${expectedRevision}. Run \`lc install-browser --force\`.`,
    };
  }
  if (!version) {
    return {
      ...common,
      reason: "version-unreadable",
      fix: `The Chromium executable exists but did not answer --version. Run \`lc install-browser --force\`, or check that ${executablePath} is executable.`,
    };
  }
  if (!versionMatches) {
    return {
      ...common,
      reason: "version-mismatch",
      fix: `Installed Chromium reports "${version}", expected ${expectedVersion}. Run \`lc install-browser --force\`.`,
    };
  }
  return { ...common, reason: "ready", ready: true, fix: null };
}

export function statusSummary(status) {
  if (status.ready) return `Chromium ${PINNED_CHROMIUM.version} (r${PINNED_CHROMIUM.revision}) at ${status.executablePath}`;
  if (status.reason === "playwright-missing") return "Playwright runtime is missing";
  if (status.reason === "revision-mismatch") {
    return `Chromium revision mismatch (have r${status.revision ?? "?"}, want r${PINNED_CHROMIUM.revision})`;
  }
  if (status.reason === "version-mismatch") {
    return `Chromium version mismatch (have ${status.version || "?"}, want ${PINNED_CHROMIUM.version})`;
  }
  if (status.reason === "version-unreadable") return "Chromium executable exists but could not be verified";
  return `Pinned Chromium r${PINNED_CHROMIUM.revision} is not installed`;
}

/**
 * Consent gate. Default is to install (that is what out-of-box means), even non-interactively.
 * `--no-install` always wins; `LC_AUTO_INSTALL=0` disables; `--yes`/`LC_AUTO_INSTALL=1` approve.
 */
export function resolveInstallConsent(values = {}, env = {}) {
  if (values.noInstall) {
    return { allowed: false, source: "--no-install" };
  }
  if (values.yes || values.install === true) {
    return { allowed: true, source: values.yes ? "--yes" : "--install" };
  }
  const raw = env.LC_AUTO_INSTALL;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const value = String(raw).trim().toLowerCase();
    if (["0", "false", "no", "off"].includes(value)) {
      return { allowed: false, source: "LC_AUTO_INSTALL" };
    }
    if (["1", "true", "yes", "on"].includes(value)) {
      return { allowed: true, source: "LC_AUTO_INSTALL" };
    }
  }
  return { allowed: true, source: "default" };
}

function declinedError(status, consent) {
  return new InstallDeclinedError(
    `${statusSummary(status)}; download disabled by ${consent.source}.`,
    {
      fix: "Run `lc install-browser` (or set LC_AUTO_INSTALL=1) once you are on a network that can reach cdn.playwright.dev.",
    }
  );
}

function assertInstallable(status, { repair = false } = {}) {
  if (status.reason === "playwright-missing") {
    throw new CliError("Cannot download Chromium because the Playwright runtime itself is missing.", {
      code: "LC_PLAYWRIGHT_MISSING",
      fix: "Reinstall lc from a release package (the binary's lib/ directory is incomplete).",
    });
  }
  if (!repair && (status.reason === "revision-mismatch" || status.reason === "version-mismatch")) {
    throw new BrowserMissingError(statusSummary(status), {
      fix: status.fix || "lc install-browser --force",
      code: "LC_BROWSER_MISMATCH",
    });
  }
}

/**
 * Ensure the pinned browser is usable, downloading it when allowed. Returns the fresh status.
 * `options.force` is for `lc install-browser --force`; `options.purpose` is only for messages.
 */
export async function ensureBrowser(deps, { values = {}, force = false, purpose = "launch", repair = false, status = null } = {}) {
  status = status || (await deps.probeBrowser());
  if (status.ready && !force) return status;
  assertInstallable(status, { repair });

  const consent = resolveInstallConsent(values, deps.env);
  if (!consent.allowed) throw declinedError(status, consent);

  const reachable = await deps.checkDownloadHost({ url: DOWNLOAD_HOST, timeoutMs: 6000 });
  if (!reachable.ok) {
    throw new NetworkUnavailableError(
      `Cannot reach cdn.playwright.dev (${reachable.error || `HTTP ${reachable.status}`})${consent.source === "default" ? "" : ` [${consent.source}]`}.`,
      {
        fix:
          "Fix direct connectivity or set HTTPS_PROXY/ALL_PROXY, then retry. To install later without network checks, run " +
          "`lc install-browser` on a connected machine and copy PLAYWRIGHT_BROWSERS_PATH across.",
      }
    );
  }

  deps.stderr.write(
    `pinned Chromium r${PINNED_CHROMIUM.revision} (${PINNED_CHROMIUM.version}) is missing; downloading for ${purpose}.\n` +
      "  set LC_AUTO_INSTALL=0 or pass --no-install to disable automatic downloads.\n"
  );
  const installer = deps.installChromium || deps.installChromiumImpl;
  await installer({ force, values, purpose });

  const after = await deps.probeBrowser();
  if (!after.ready) {
    throw new BrowserMissingError(`${statusSummary(after)} after install.`, {
      code: "LC_INSTALL_FAILED",
      fix: after.fix || "Re-run `lc install-browser --force`, or run `npx playwright install chromium` manually.",
    });
  }
  deps.stderr.write(`Chromium ready: ${after.version || PINNED_CHROMIUM.version} (${after.executablePath}).\n`);
  return after;
}

export function missingBrowserHint(status) {
  return {
    message: statusSummary(status),
    fix: status.fix || "lc install-browser",
    cacheDir: status.cacheDir || null,
  };
}
