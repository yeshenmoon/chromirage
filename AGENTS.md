# Local Chromium — agent install contract

> One-command install and a verified headless launch of the official Playwright Chromium (`chromium-1255`,
> Chrome for Testing 159.0.8154.6). Follow this file top to bottom; do not improvise entry points.

## What this is

Local Chromium is a Node library plus a thin installer that launches the stock Playwright Chromium, with isolated
temporary contexts and persistent profiles. The core package is `packages/standard-chromium-local` (ESM, pinned
`playwright@1.65.1`). It is not a service and needs no license key; the only large download is Chromium itself.

## Install — exact commands

Clone (skip if the checkout already exists), then run the installer from the repository root.

macOS / Linux (POSIX `sh`; works on macOS bash 3.2 and Linux dash):

```sh
git clone https://origin.cursor.com/git/zaibenghuai/local-chromium.git
cd local-chromium
sh install.sh
```

Windows (PowerShell 5.1 or 7+):

```powershell
git clone https://origin.cursor.com/git/zaibenghuai/local-chromium.git
cd local-chromium
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer is idempotent, non-interactive, and layout-agnostic. It checks Node.js, installs dependencies at the
root when a root `package.json` declares `bin`/`workspaces`, otherwise with
`npm --prefix packages/standard-chromium-local install`, then downloads the Chromium revision Playwright pins
using Playwright's own CLI (`PLAYWRIGHT_BROWSERS_PATH` is respected), then runs a headless self-check.
Re-running after a failure is safe and fast.

Useful flags and environment variables:

| Need | Command |
| --- | --- |
| Verify only, change nothing | `sh install.sh --check` |
| Machine-readable result | `LC_JSON=1 sh install.sh` |
| Never download (air-gapped / proxy) | `LC_AUTO_INSTALL=0 sh install.sh` — fails with the exact manual command |
| Windows equivalents | `install.ps1 -Check`, `install.ps1 -Yes` |

Exit codes: `0` verified, `1` a step failed (the final `Next:` line is copy-pasteable), `2` usage error.

## The unified `lc` command surface

One `lc` binary (alias `chromium-local`) is the whole user-facing surface. Every command has `--help`;
`--json` is accepted before or after the command. There is no second entry point to learn:

> **From a source checkout, `lc` is not on PATH.** Run `npx lc <cmd>` (or the equivalent
> `npm run -s lc -- <cmd>`). Bare `lc <cmd>` is what the pkg / deb / tarball / npm-global installers put on
> PATH; the table below keeps `lc <cmd>` as the canonical command surface.

| Command | What it does |
| --- | --- |
| `lc launch [url]` | Launch the managed Chromium and open a URL — headless by default; `--headful` needs `LC_ALLOW_HEADFUL=1`. |
| `lc bench [flags]` | Forward to `benchmark-cli.mjs`; supports `--mode`, `--rounds`, `--vendor`, `--proxy`, `--retry-via`, `--cdp`, `--vm`, `--baseline`, `--egress`, `--headful` (needs `LC_ALLOW_HEADFUL=1`); headless by default. |
| `lc doctor` | Read-only environment/browser/proxy self-check (`--install` repairs). |
| `lc install-browser` | Download and verify the pinned Chromium (r1255 / 159.0.8154.6). |
| `lc uninstall` | List (`--dry-run`) or remove only lc-owned paths. |
| `lc version` | lc, Playwright and pinned Chromium versions. |
| `lc agent` | Newline-delimited JSON agent protocol on stdin/stdout (`docs/AGENT.md`). |
| `lc capabilities` | The same capability manifest as the agent's `capabilities` command. |
| `lc connect --cdp <url>` / `--vm user@host[:port]` | Attach to a browser you did not launch. |
| `lc hello` | Offline first-run check; alias for `node scripts/hello.mjs`. |

**Headless is the default and the rule.** Unattended automation must never steal desktop focus from the
person at the machine. `lc launch`, `lc hello`, and `lc bench` all default to headless; `--headless` is
still accepted because it is now the default. Opening a window requires the explicit pair
`LC_ALLOW_HEADFUL=1` plus `--headful`; without the variable the CLI fails, prints the exact command, and
does not start a browser.

`lc agent` and `node packages/standard-chromium-local/agent-cli.mjs` are the same loop: the file is the
reference implementation the CLI mounts, not a second protocol. `scripts/hello.mjs` likewise stays the
canonical first command its path is documented under. Run `lc --help` for the live list.

## Verify — expected output

```sh
node scripts/verify-install.mjs
```

Exit `0` and a table ending in exactly:

```text
PASS — install verified. Next: node scripts/hello.mjs
```

The five checks are `node`, `playwright`, `package`, `chromium`, `headless`. For machines:

```sh
node scripts/verify-install.mjs --json
```

`--json` prints one object with `ok`, `layout` (`root` | `prefix`), `packageDir`, `checks[]`
(`{name, ok, detail}`), `versions` (`{node, playwright, chromium:{revision, browserVersion, executablePath}}`),
and `nextStep`. Same shape as the bootstrap summary when `LC_JSON=1`.

## First command — prove value in one step

```sh
node scripts/hello.mjs
```

It opens `about:blank` headless (offline, no visible window, no profile written), prints one JSON object, exits 0:

```json
{"ok":true,"node":"v22.12.0","playwright":"1.65.1","chromium":{"executablePath":".../chromium-1255/...","revision":"1255","version":"159.0.8154.6"},"headless":true,"url":"about:blank","ms":2700,"packageDir":"packages/standard-chromium-local"}
```

If the installer detected a packaged `lc`/`chromium-local` binary it prints that instead of `node scripts/hello.mjs`.
Use the `Next:` value it printed; do not assume a global `lc` exists. From a source checkout `lc` is not on PATH:
use `npx lc hello` (or `npm run -s lc -- hello`). Once `lc` is on PATH, `lc hello` is the same check as
`node scripts/hello.mjs`.

## Run the tool headlessly

```js
import { launch } from "./packages/standard-chromium-local/index.js";

const browser = await launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.goto("https://example.com", { waitUntil: "domcontentloaded", timeout: 30000 });
  console.log(await page.title());
} finally {
  await browser.close();
}
```

Every entry point (`launch`, `launchContext`, `launchPersistentContext`) takes `headless: true`. Pass a proxy as
`proxy: "http://user:pass@host:port"` or `socks5://host:port`; use `launchPersistentContext({ userDataDir })` only
when state must survive a restart.

## Hard rules

1. **Always `headless: true`.** Never `--headful`, never `challengePreset()` (it requests a visible window), never
   open a visible browser. If a target needs a display, run it under Xvfb on Linux, not on the user's desktop.
2. **Never retry a failing shield target in a loop.** One visit per target. Retrying a challenge burns time and IP
   reputation. The permanently blocked evidence list is
   `packages/standard-chromium-local/bench/blocked-targets.json` (`cf-nopecha`, `cf-upwork`, `ks-chewy`,
   `px-zillow`); do not add retries for them.
3. **Do not run the network benchmark unless asked.** `benchmark-cli.mjs` hits live sites for minutes. When asked,
   keep it bounded: `--rounds 1 --vendor <one-vendor>` and headless (the default).
4. **`LC_AUTO_INSTALL=0` means no download.** Fail with the printed command; do not fetch Chromium another way.
5. **Do not change the Playwright pin or `engines`.** Reproducibility depends on `playwright@1.65.1` →
   `chromium-1255`.
6. **Tests must stay offline.** Inject fakes for network/browser work. Do not touch the user's real profiles.

## Which file answers which question

| Question | File |
| --- | --- |
| Public API, launch options | `packages/standard-chromium-local/index.js`, `index.d.ts` |
| Human JS SDK guide | `packages/standard-chromium-local/README.md` |
| Install orchestration (layout, steps, JSON) | `scripts/lib/bootstrap.mjs`, `scripts/lib/environment.mjs` |
| Self-check | `scripts/verify-install.mjs` |
| Works on my machine? | `scripts/hello.mjs` |
| Tests | `npm test` at the root (union: `test/*.test.mjs` + `packages/standard-chromium-local/test/*.test.mjs`) |
| Bootstrap/verifier tests | `test/*.test.mjs` |
| CLI, agent protocol, attach | `packages/standard-chromium-local/cli/`, `agent.js`, `agent-cli.mjs`, `attach.js` |
| Cross-shield benchmark | `packages/standard-chromium-local/benchmark-cli.mjs`, `benchmark.js`, `bench/` |
| Shield diagnostics | `packages/standard-chromium-local/diagnostics.js`, `shields.js` |
| Stealth / fingerprint / behaviour | `stealth.js`, `fingerprint.js`, `behavior.js`, `consistency.js` |
| Python mirror | `python/`, `python/README.md` |
| Linux/Muse packaging | `linux/LINUX-INSTALL.md`, `scripts/package-linux.py` |

## Troubleshooting — keyed on the real error strings

| Error you see | Cause | Fix |
| --- | --- | --- |
| `browserType.launch: Executable doesn't exist at .../chromium-1255/...` | Chromium not installed for the pinned revision, or `PLAYWRIGHT_BROWSERS_PATH` points at a different cache | `sh install.sh` (or `node packages/standard-chromium-local/node_modules/playwright/cli.js install chromium`); if a custom cache is set, export the same `PLAYWRIGHT_BROWSERS_PATH` for install and run |
| `Executable doesn't exist` after the installer passed | Shell env differs from the one used to install | Re-run `node scripts/verify-install.mjs` in the same shell; it prints the resolved path |
| `ERR_NO_SUPPORTED_PROXIES` | Proxy URL scheme is unsupported or malformed; Chromium rejected it | Use `http://host:port`, `https://host:port`, or `socks5://host:port`. SOCKS4 is unsupported. Verify with `checkProxyHealth()` before launching |
| `ERR_TUNNEL_CONNECTION_FAILED`, `ECONNREFUSED 127.0.0.1:<port>` | Local proxy / SSH tunnel is not running | Start the tunnel, then retry. The SDK does not start tunnels |
| `ssh: command not found` / `spawn ssh ENOENT` | A residential-exit workflow expects an SSH tunnel but OpenSSH is absent | Install OpenSSH (`apt-get install openssh-client`, `brew install openssh`) or use a plain TCP proxy; this repo does not shell out to `ssh` itself |
| `Node.js v18.x is too old; need Node.js >= 20` | Old Node on PATH | Install Node 22 LTS: `nvm install 22 && nvm use 22` (or `brew install node` / `winget install OpenJS.NodeJS.LTS`), then re-run the installer |
| `Cannot find module 'playwright'` | Dependencies skipped or a partial `node_modules` | `sh install.sh` (or `npm ci` at the root; the package-local `npm --prefix packages/standard-chromium-local install` also works) |
| `EACCES: permission denied` under `node_modules` or the browser cache | Install was run with `sudo` or the cache is root-owned | Never `sudo npm`. Fix ownership (`sudo chown -R "$USER" ...`) or set a writable `PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright` |
| `ENOSPC` / `no space left on device` | Browser download needs ~200–400 MB | Free disk space, then re-run; the download resumes from the Playwright cache |
| `getaddrinfo ENOTFOUND` / `ETIMEDOUT` during install | Corporate proxy or no network | Configure npm and Playwright (`HTTPS_PROXY`, `npm config set proxy`, `npm config set https-proxy`), or pre-provision deps + Chromium and run the installer with `LC_AUTO_INSTALL=0` |
| `error while loading shared libraries: libnss3.so` (Linux) | Missing Chromium system libraries | `npx playwright install-deps chromium` (needs sudo) or install the distro packages from Playwright's Linux requirements. The bootstrap does **not** run this automatically |
| `playwright 1.65.x does not match pinned 1.65.1` | Dependencies changed under the pin | Re-run the installer; it re-checks the declared pin and reinstalls |
| PowerShell: `'sh' is not recognized` | Windows shell | Use `install.ps1`, not `install.sh` |
| `LC_HEADFUL_REFUSED: ... headful mode requires LC_ALLOW_HEADFUL=1` | `--headful` was passed without the explicit opt-in | Remove `--headful` (headless is the default), or run `LC_ALLOW_HEADFUL=1 lc launch <url> --headful` only at the machine |
| `--headful` produced a window / focus theft | `LC_ALLOW_HEADFUL=1` was set and `--headful` was passed | Remove both; the default in every CLI and entry point here is headless |

## Machine-readable install summary

`LC_JSON=1 sh install.sh` writes exactly one object to stdout (progress goes to stderr):

```json
{
  "ok": true,
  "layout": "root",
  "packageDir": "packages/standard-chromium-local",
  "steps": [
    {"name": "node", "ok": true, "skipped": false, "detail": "v22.12.0 (>= 20)"},
    {"name": "dependencies", "ok": true, "skipped": true, "detail": "playwright 1.65.1 (pinned 1.65.1) already installed"},
    {"name": "chromium", "ok": true, "skipped": true, "detail": "Chromium 1255 (159.0.8154.6) already installed"},
    {"name": "self-check", "ok": true, "skipped": false, "detail": "headless launch verified"}
  ],
  "nextStep": "node scripts/hello.mjs",
  "reason": null
}
```

Parse it as one JSON value; do not scrape the human output. `ok: false` means stop and run `nextStep`.
