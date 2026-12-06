// `lc hello`: thin alias for scripts/hello.mjs from a source checkout.
//
// The script stays the canonical offline first command (AGENTS.md and docs/QUICKSTART.md reference
// its path), so this command spawns it when it exists. A packaged/SEA binary does not ship `scripts/`,
// so it runs the same tiny check inline and prints the same JSON shape.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import process from "node:process";

import { CliError } from "./errors.js";

const HELLO_SCRIPT = fileURLToPath(new URL("../../../scripts/hello.mjs", import.meta.url));

function revisionOf(executablePath) {
  const match = String(executablePath || "").match(/chromium[-_](\d+)/i);
  return match ? match[1] : null;
}

async function runInline(deps) {
  let browser = null;
  const startedAt = Date.now();
  try {
    const core = await deps.loadCore();
    browser = await core.launch({ headless: true, timeout: 30_000 });
    const page = await browser.newPage();
    await page.goto("about:blank", { waitUntil: "load" });

    let executablePath = null;
    try {
      const playwright = await deps.loadPlaywright();
      executablePath = playwright.chromium.executablePath();
    } catch {
      /* version still tells you the browser launched */
    }

    deps.stdout.write(
      `${JSON.stringify({
        ok: true,
        node: process.version,
        playwright: deps.playwrightVersion(),
        chromium: {
          executablePath,
          revision: revisionOf(executablePath),
          version: browser.version(),
        },
        headless: true,
        url: "about:blank",
        ms: Date.now() - startedAt,
        source: "lc hello (inline)",
      })}\n`
    );
    return 0;
  } catch (error) {
    deps.stderr.write(`hello: ${error?.message || error}\n`);
    deps.stdout.write(`${JSON.stringify({ ok: false, error: String(error?.message || error) })}\n`);
    return 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

/**
 * @param {object} args
 * @param {object} args.deps injected CLI dependencies
 * @returns {Promise<number>} exit code
 */
export async function runHello({ deps }) {
  if (!deps.isSea && existsSync(HELLO_SCRIPT)) {
    const result = await deps.spawnInherit(deps.nodeExecutable, [HELLO_SCRIPT], { env: deps.env });
    if (result.code !== 0 && result.code !== undefined) {
      throw new CliError(`scripts/hello.mjs exited with code ${result.code}.`, {
        code: "LC_HELLO_FAILED",
        fix: "Run `sh install.sh` to install dependencies and Chromium, then retry `lc hello`.",
      });
    }
    return 0;
  }
  return runInline(deps);
}
