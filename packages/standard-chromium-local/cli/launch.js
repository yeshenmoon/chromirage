// `lc launch`: the everyday entry point. Downloads the pinned browser if needed, opens the URL,
// and keeps the process attached while a headful window is open.

import { ensureBrowser } from "./browser.js";
import { CliError } from "./errors.js";
import { PINNED_CHROMIUM, dirnameOf } from "./paths.js";

const NAV_TIMEOUT_MS = 30_000;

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

export function resolveHeadless(values = {}, env = {}) {
  if (values.headful) return false;
  if (values.headless !== undefined) return Boolean(values.headless);
  const raw = env.LC_HEADLESS;
  if (raw !== undefined && ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase())) return true;
  return false;
}

export function sanitizeProfileName(name) {
  const raw = String(name || "").trim();
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (cleaned) return cleaned;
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
  await ensureBrowser(deps, { values, purpose: "launch" });

  const core = await deps.loadCore();
  const headless = resolveHeadless(values, deps.env);
  const profileDir = values.userDataDir
    ? values.userDataDir
    : values.profileName
      ? `${deps.profilesDir()}/${sanitizeProfileName(values.profileName)}`
      : null;

  const options = { headless };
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
