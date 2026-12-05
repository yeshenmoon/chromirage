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

## The one command surface (`lc`)

`lc` (alias `chromium-local`) is the one command surface. From a source checkout it is **not** on PATH:
use `npx lc <cmd>` (or the equivalent `npm run -s lc -- <cmd>`). Bare `lc` is what the
pkg / deb / tarball / npm-global installers put on PATH. `lc hello` is the same check as
`node scripts/hello.mjs`:

```sh
npx lc hello                        # offline first check (= node scripts/hello.mjs)
npx lc doctor                       # environment/browser/proxy report
npx lc launch https://example.com --json   # headless by default
npx lc capabilities --json          # capability manifest for AI agents
npx lc agent                        # NDJSON line protocol on stdin/stdout
npx lc connect --cdp http://127.0.0.1:9222   # attach to an existing Chrome
npx lc --help                       # the full list
```

Installed from pkg / deb / tarball / npm-global? Drop `npx ` and run `lc <cmd>` directly.

`lc launch` is headless by default: no window appears and focus is never stolen. That is a hard
product rule because unattended automation must not interrupt the person at the machine. A visible
window is an explicit opt-in: `LC_ALLOW_HEADFUL=1 npx lc launch https://example.com --headful`. Without
that environment variable `--headful` fails with the exact command to copy, and nothing launches.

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
- Next reads: [AGENTS.md](../AGENTS.md) for the agent contract, [docs/AGENT.md](AGENT.md) for the machine
  protocol, [JS SDK](../packages/standard-chromium-local/README.md), [Python SDK](../python/README.md).
