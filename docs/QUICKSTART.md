# Quickstart (human path)

Three commands per platform. Run everything from the repository root.

## macOS / Linux

```sh
sh install.sh
node scripts/verify-install.mjs
node scripts/hello.mjs
```

## Windows PowerShell

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
node scripts\verify-install.mjs
node scripts\hello.mjs
```

## What success looks like

`install.sh` ends with `PASS — install verified. Next: node scripts/hello.mjs`. `verify-install.mjs` prints a
five-row table (`node`, `playwright`, `package`, `chromium`, `headless`) and exits 0. `hello.mjs` prints one JSON
object containing `"ok":true`, the Chromium `executablePath`, and its `revision` (`1255` for Playwright 1.65.1).

## What now

```js
// save as run.mjs and run: node run.mjs
import { launch } from "./packages/standard-chromium-local/index.js";

const browser = await launch({ headless: true });
const page = await browser.newPage();
await page.goto("https://example.com", { waitUntil: "domcontentloaded" });
console.log(await page.title());
await browser.close();
```

- Re-run the installer any time; it skips satisfied steps and still prints what it verified.
- `sh install.sh --check` verifies without changing anything.
- `LC_JSON=1 sh install.sh` emits one JSON object for scripts/agents.
- Air-gapped or metered: `LC_AUTO_INSTALL=0 sh install.sh` fails with the exact manual download command.
- Node.js is required: 20+ minimum (22.12+ recommended).
- No visible window: every example and CLI defaults to `headless: true`.
- Next reads: [AGENTS.md](../AGENTS.md) for the agent contract, [JS SDK](../packages/standard-chromium-local/README.md),
  [Python SDK](../python/README.md).
