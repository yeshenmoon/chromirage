// `lc launch`: the everyday entry point. Downloads the pinned browser if needed, opens the URL,
// and is headless by default. A visible window is an explicit opt-in, gated behind
// LC_ALLOW_HEADFUL=1 exactly like the agent layer (agent.js `assertHeadlessSafe`), because
// unattended automation must never steal desktop focus from the person at the machine.

import { ensureBrowser } from "./browser.js";
import { CliError } from "./errors.js";
import { PINNED_CHROMIUM, dirnameOf } from "./paths.js";

const NAV_TIMEOUT_MS = 30_000;
const HEADFUL_ENV_VAR = "LC_ALLOW_HEADFUL";

export function normalizeUrl(input) {
  const raw = String(input || "").trim() || "about:blank";
  if (/^(about|data|file|https?):/i.test(raw)) return raw;
  if (/^[a-z0-9.-]+\.[a-z]{2,}([/:?#].*)?$/i.test(raw)) return `https://${raw}`;
  throw new CliError(`"${raw}" does not look like a URL.`, {
    code: "LC_BAD_URL",
    fix: "Pass a full URL (https://example.com), a bare host (example.com), or about:blank.",
    exitCode: 2,
  });
}

/** Mirrors agent.js: headful is allowed only when the operator opts in explicitly. */
export function headfulAllowed(env = {}) {
  return env?.[HEADFUL_ENV_VAR] === "1";
}

/** The one refusal used by every CLI command that could open a window. */
export function headfulRefusal(command) {
  return new CliError(
    `Refusing to open a visible browser window: headful mode requires ${HEADFUL_ENV_VAR}=1.`,
    {
      code: "LC_HEADFUL_REFUSED",
      exitCode: 1,
      fix:
        `The default is headless so unattended automation never steals desktop focus. ` +
        `If you are the person at this machine and accept that a window will take focus, run \`${HEADFUL_ENV_VAR}=1 ${command}\`.`,
    }
  );
}

export function assertHeadfulAllowed(env = {}, { command = "lc launch <url> --headful" } = {}) {
  if (headfulAllowed(env)) return true;
  throw headfulRefusal(command);
}

/**
 * Resolve the effective browser mode for a CLI command.
 *
 * Headless is the default and `--headless` is a compatibility no-op. `--headful` (or the unusual
 * `--headless=false`) is a window request and must pass the LC_ALLOW_HEADFUL=1 gate. On Linux
 * without DISPLAY a permitted headful run uses the existing Xvfb helper, matching agent.js.
 */
export function resolveLaunchMode(
  values = {},
  env = {},
  platform = process.platform,
  command = "lc launch <url> --headful"
) {
  const headfulRequested = values.headful === true || values.headless === false;
  if (headfulRequested) assertHeadfulAllowed(env, { command });
  const headless = !headfulRequested;
  const xvfb = !headless && platform === "linux" && !env?.DISPLAY ? "auto" : undefined;
  return { headless, headful: !headless, headfulAllowed: headfulAllowed(env), xvfb };
}

export function resolveHeadless(values = {}, env = {}, platform = process.platform, command) {
  return resolveLaunchMode(values, env, platform, command).headless;
}

export function sanitizeProfileName(name) {
  const raw = String(name || "").trim();
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (cleaned && cleaned !== "." && cleaned !== ".." && /[A-Za-z0-9]/.test(cleaned)) return cleaned;
  throw new CliError("--profile-name needs at least one letter or digit.", { code: "LC_BAD_PROFILE", exitCode: 2 });
}

async function closeQuietly(browser, context) {
  try {
    if (browser) await browser.close();
    else if (context) await context.close();
  } catch {
    /* already closed */
  }
}

function waitForWindowClose({ browser, context, timeoutSeconds, deps }) {
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.removeListener("SIGINT", onSigint);
      resolve();
    };
    const onSigint = () => {
      deps.stdout.write("\nclosing Chromium...\n");
      closeQuietly(browser, context).finally(finish);
    };
    process.once("SIGINT", onSigint);
    if (timeoutSeconds > 0) {
      timer = setTimeout(() => {
        closeQuietly(browser, context).finally(finish);
      }, timeoutSeconds * 1000);
    }
    if (browser?.once) browser.once("disconnected", finish);
    else context?.once?.("close", finish);
  });
}

function launchFix(error) {
  const message = String(error?.message || error);
  if (/Executable doesn't exist|ENOENT/i.test(message)) {
    return "The pinned browser is missing or unreadable. Run `lc install-browser`, then retry (see `lc doctor`).";
  }
  if (/ERR_NO_SUPPORTED_PROXIES|proxy/i.test(message)) {
    return "Check the proxy URL/credentials (http://user:pass@host:port or socks5://host:port), or drop --proxy for a direct connection.";
  }
  if (/Xvfb|DISPLAY/i.test(message)) {
    return "Headful mode on a Linux server needs Xvfb: sudo apt-get install -y xvfb. Or pass --headless.";
  }
  if (/Timeout|timeout/i.test(message)) {
    return "The page did not finish loading. Retry, check the proxy, or open about:blank to test the browser alone.";
  }
  return "Run `lc doctor` to check the browser install, proxy, and platform.";
}

export async function runLaunch({ values, positionals, json, deps }) {
  const url = normalizeUrl(positionals[0]);
  const mode = resolveLaunchMode(values, deps.env || {}, deps.platform || process.platform, `lc launch ${url} --headful`);
  await ensureBrowser(deps, { values, purpose: "launch" });

  const core = await deps.loadCore();
  const { headless } = mode;
  const profileDir = values.userDataDir
    ? values.userDataDir
    : values.profileName
      ? `${deps.profilesDir()}/${sanitizeProfileName(values.profileName)}`
      : null;

  const options = { headless };
  if (mode.xvfb) options.xvfb = mode.xvfb;
  if (values.proxy) options.proxy = values.proxy;
  if (values.region) options.region = values.region;
  if (values.stealth) options.stealth = true;
  if (values.fingerprint) options.fingerprint = true;

  let browser = null;
  let context = null;
  try {
    if (profileDir) {
      deps.ensureDir?.(profileDir);
      context = await core.launchPersistentContext({ ...options, userDataDir: profileDir });
      browser = null;
    } else {
      browser = await core.launch(options);
      context = await browser.newContext();
    }

    const page = context.pages?.()[0] || (await context.newPage());
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    const title = await page.title().catch(() => "");
    const finalUrl = page.url?.() || url;
    const info = {
      schemaVersion: 1,
      ok: true,
      url,
      finalUrl,
      title,
      headless,
      headful: mode.headful,
      headfulAllowed: mode.headfulAllowed,
      profile: profileDir,
      chromium: {
        revision: PINNED_CHROMIUM.revision,
        version: PINNED_CHROMIUM.version,
      },
      executable: deps.isSea ? deps.execPath : deps.argv?.[1] || deps.execPath,
    };

    if (json) {
      deps.stdout.write(`${JSON.stringify(info)}\n`);
    } else if (headless) {
      deps.stdout.write(`opened ${finalUrl}\n  title: ${title || "(none)"}\n  chromium: ${PINNED_CHROMIUM.version} (r${PINNED_CHROMIUM.revision})\n`);
      if (profileDir) deps.stdout.write(`  profile: ${profileDir}\n`);
    } else {
      deps.stdout.write(
        `Chromium ${PINNED_CHROMIUM.version} opened ${finalUrl}${title ? ` — ${title}` : ""}.\n` +
          "Close the window or press Ctrl+C to exit.\n"
      );
    }

    if (headless) {
      await closeQuietly(browser, context);
      return 0;
    }

    await waitForWindowClose({ browser, context, timeoutSeconds: Number(values.timeout || 0), deps });
    await closeQuietly(browser, context);
    return 0;
  } catch (error) {
    await closeQuietly(browser, context);
    throw new CliError(`failed to open ${url}: ${error.message}`, {
      code: "LC_LAUNCH_FAILED",
      fix: launchFix(error),
    });
  }
}
