// `lc connect`: attach to a browser you did not launch, over CDP or through an SSH-forwarded VM.
//
// Thin wrapper over attach.js: resolve/open the page, print the resolved endpoint, disconnect. The
// tunnel lifetime, CDP resolution, stealth/fingerprint init scripts and process cleanup all live in
// `connect()` / `connectViaSsh()`; nothing here reimplements them.

import { CliError } from "./errors.js";
import { normalizeUrl } from "./launch.js";

const NAV_TIMEOUT_MS = 30_000;

function usageError(message) {
  return new CliError(message, {
    code: "LC_USAGE",
    exitCode: 2,
    fix: "lc connect --cdp http://127.0.0.1:9222 [url] | lc connect --vm user@host[:port] [url]",
  });
}

/**
 * @param {object} args
 * @param {Record<string, any>} args.values parsed flags (`cdp`, `vm`, `url`)
 * @param {string[]} args.positionals optional URL positional
 * @param {boolean} args.json
 * @param {object} args.deps
 * @returns {Promise<number>} exit code
 */
export async function runConnect({ values, positionals, json, deps }) {
  const cdp = values.cdp || null;
  const vm = values.vm || null;
  if (Boolean(cdp) === Boolean(vm)) {
    throw usageError("pass exactly one of --cdp <url> or --vm user@host[:port]");
  }
  if (cdp && (values.proxy || values["retry-via"])) {
    throw usageError("--cdp attaches to an existing browser; configure the proxy on that browser instead");
  }

  const url = normalizeUrl(positionals[0] || values.url || "about:blank");
  const attach = await import("../attach.js");

  let context = null;
  try {
    let target;
    if (cdp) {
      target = { kind: "cdp", cdp };
      context = await attach.connect({ cdpEndpoint: cdp, stealth: true, fingerprint: true });
    } else {
      const parsed = attach.parseVmTarget(vm);
      target = { kind: "vm", ...parsed };
      context = await attach.connectViaSsh({ ...parsed, stealth: true, fingerprint: true });
    }

    const page = await context.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    const title = await page.title().catch(() => "");
    const finalUrl = page.url?.() || url;
    const info = {
      schemaVersion: 1,
      ok: true,
      transport: context.transport || (cdp ? "cdp" : "ssh-cdp"),
      endpoint: context.cdpEndpoint || cdp || null,
      url,
      finalUrl,
      title,
      target,
    };

    if (json) {
      deps.stdout.write(`${JSON.stringify(info)}\n`);
    } else {
      deps.stdout.write(
        `attached via ${info.transport} (${info.endpoint || "ssh tunnel"})\n` +
          `  opened ${finalUrl}${title ? ` — ${title}` : ""}\n`
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`could not connect to the browser: ${error.message}`, {
      code: "LC_CONNECT_FAILED",
      fix: cdp
        ? "Check that Chrome was started with --remote-debugging-port and that the URL is reachable."
        : "Check the SSH user/host/port, that the remote Chromium listens on --remote-debugging-port, and that ssh is installed.",
    });
  } finally {
    if (context) await context.close().catch(() => {});
  }
}
