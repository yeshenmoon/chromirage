#!/usr/bin/env node
// The first command to run after install. Offline by design: opens about:blank, prints one JSON object,
// exits 0. No network, no visible window, no profile on disk.
//
//   node scripts/hello.mjs
//
// Expected shape:
//   {"ok":true,"node":"v22.12.0","playwright":"1.65.1",
//    "chromium":{"executablePath":"...","revision":"1255","version":"159.0.8154.6"},
//    "headless":true,"url":"about:blank","ms":412}

import { readJsonFile, detectLayout, findPlaywrightDir, relativeFromRoot } from "./lib/environment.mjs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)); // scripts/
const ROOT = join(HERE, "..");

function emit(payload, code) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = code;
}

let browser = null;
try {
  const layout = detectLayout(ROOT);
  const packageDir = layout.packageDir;
  const pwDir = findPlaywrightDir(layout);
  if (!pwDir) {
    throw new Error("playwright is not installed; run `sh install.sh` first");
  }

  const playwright = createRequire(join(pwDir, "package.json"))("playwright");
  const core = await import(pathToFileURL(join(packageDir, "index.js")).href);
  const pwVersion = readJsonFile(join(pwDir, "package.json"))?.version || null;

  const executablePath = playwright.chromium.executablePath();
  const startedAt = Date.now();
  browser = await core.launch({ headless: true, timeout: 30000 });
  const page = await browser.newPage();
  await page.goto("about:blank", { waitUntil: "load" });
  const version = browser.version();
  const ms = Date.now() - startedAt;

  emit(
    {
      ok: true,
      node: process.version,
      playwright: pwVersion,
      chromium: {
        executablePath,
        revision: String(executablePath).match(/chromium-(\d+)/)?.[1] || null,
        version,
      },
      headless: true,
      url: "about:blank",
      ms,
      packageDir: relativeFromRoot(ROOT, packageDir),
    },
    0,
  );
} catch (error) {
  process.stderr.write(`hello: ${error?.message || error}\n`);
  emit({ ok: false, error: String(error?.message || error) }, 1);
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
}
