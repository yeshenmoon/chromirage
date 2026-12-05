# OSS survey: stealth / anti-detect / anti-bot bypass

Date: 2026-12-05. Scope: find techniques that are genuinely better than this project's, take only
what the licence allows, and make the attribution mechanically verifiable.

This report is deliberately split into a licence gate, a factual survey and an adoption record. The
negative record (what we refused to copy and why) is part of the deliverable.

## 0. Outbound licence gate (verified first)

| Declaration | Value | Evidence |
| --- | --- | --- |
| Root `LICENSE` | MIT | full MIT text, "Copyright (c) 2026 Local Chromium Contributors" |
| `packages/standard-chromium-local/package.json` | `"license": "MIT"` | field read directly |
| `python/pyproject.toml` | `license = { text = "MIT" }` | field read directly |
| Root `README.md` | no conflicting licence claim | read |
| Root `NOTICE` | MIT project; CloakBrowser-derived files also MIT | read |

**Verdict: MIT, permissive.** No declaration disagrees. The strictest plausible reading is still MIT,
so the gate below assumes we must remain permissive and may not take copyleft code.

Two non-licence inconsistencies were found and one compliance gap was fixed:

1. `npm-shrinkwrap.json` still says version 1.1.0 while `package.json` says 1.2.0. Cosmetic, not a
   licence issue, but it makes a licence scan of the tarball confusing.
2. `package.json` is `"private": true`, yet the README documents shipping a `.tgz`. `private` only
   stops `npm publish`; it does not change the MIT grant for files that are handed out.
3. **Compliance gap (fixed):** npm only auto-includes a `LICENSE` that sits *inside* the package
   directory, and the Python sdist does not reach `../LICENSE`. The shipped JS tarball and Python
   wheel could therefore travel without the MIT text. Added
   `packages/standard-chromium-local/LICENSE` and `python/LICENSE` as byte-identical copies, added
   them to the package `files` / flit sdist list, and made `scripts/check-notices.mjs` fail if a copy
   is missing or differs from the root text.

### 0.1 Licence compatibility matrix (decided before reading any code)

| Licence | Copy code into this MIT repo? | Vendor with attribution? | Re-implement the idea? | Notes |
| --- | --- | --- | --- | --- |
| MIT | Yes | Yes | Yes | Keep copyright + permission notice in all copies / substantial portions |
| ISC / BSD-2-Clause | Yes | Yes | Yes | Keep notice; BSD-2 has no endorsement clause |
| BSD-3-Clause | Yes | Yes | Yes | Keep notice; do not use contributor names to endorse |
| Apache-2.0 | Yes | Yes | Yes | Keep `LICENSE` **and** `NOTICE`; state changed files; patent grant included |
| MPL-2.0 | File-level only | Only as separate, unmodified files with source available | Yes, preferred | Do not merge MPL code into MIT files; a larger work may stay MIT if MPL files remain separate |
| LGPL-2.1 / 3.0 | No (practically) | Only with relinking / replacement ability | Yes | JS and Python have no clean dynamic-linking story; treat as no-copy |
| GPL-2.0 / GPL-3.0 | **No** | **No** | Yes | Viral copyleft; incompatible with MIT redistribution |
| AGPL-3.0 | **No** | **No** | Yes | Network-use copyleft reaches a hosted service |
| SSPL / BUSL / BSL / Commons Clause | **No** | **No** | Yes | Source-available, not open source; field-of-use or time restrictions |
| CC-BY-NC / NonCommercial | **No** | **No** | Yes | Non-commercial restriction; not OSI open source |
| No licence file / "all rights reserved" | **No** | **No** | Yes (read-only) | Default copyright: no rights granted at all |
| Proprietary / EULA | **No** | **No** | Yes (read-only) | Contract terms may also forbid the use case |

Hard line applied in this work: **not one line of GPL, AGPL, unlicensed, MPL or source-available code
entered this repository.** MPL and Apache projects were read for ideas only where their terms allow
that; Apache/MIT code would have been copyable, but was still re-implemented to keep the diff small.

## 1. Survey

Method: every licence below was read from the repository's actual licence file
(`raw.githubusercontent.com/<repo>/<default-branch>/LICENSE*`), not from a README badge. Activity is
the GitHub `pushed_at` field for 15 repos and the commits Atom feed for the rest (the unauthenticated
API rate limit was hit). "Unverified" is stated where a file could not be fetched.

| # | Repository | Licence (verified file) | Last activity | What it actually contributes | Verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | [Kaliiiiiiiiii-Vinyzu/patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright) | Apache-2.0 (`LICENSE`, "Copyright 2024 Vinyzu") | 2026-12-02 | Patches the Playwright **driver**: avoids `Runtime.enable`, disables `Console.enable`, removes `--enable-automation`, `--disable-popup-blocking`, `--disable-component-update`, `--disable-default-apps`, `--disable-extensions`, adds `--disable-blink-features=AutomationControlled`, closed-shadow-root interaction | **REIMPLEMENT-AS-IDEA** — copied 0 lines; used the leak list and the binary webdriver insight |
| 2 | [rebrowser/rebrowser-patches](https://github.com/rebrowser/rebrowser-patches) | MIT (`LICENSE`) | 2026-11-02 | Same class of driver patches, plus detailed public write-ups: `Runtime.enable` → console-argument serialization; `sourceURL` / `UtilityScript` / utility-world leaks; drop-in `rebrowser-playwright` | **REIMPLEMENT-AS-IDEA** — copied 0 lines; the console-serialization signal is re-implemented independently in `cdp-guard.js` |
| 3 | [rebrowser/rebrowser-bot-detector](https://github.com/rebrowser/rebrowser-bot-detector) | **No licence file** (404 for LICENSE) | 2026-10-19 | The current public taxonomy of automation leaks: runtimeEnableLeak, sourceUrlLeak, mainWorldExecution, navigatorWebdriver, pwInitScripts, nativeTampering, workerConsistency, popupBlocking, ipcFloodingProtection, storagePartitioning, documentInterception | **TEST-ONLY (black box)** — no code copied; the hosted page was used only as a reference. Unlicensed = all rights reserved |
| 4 | [abrahamjuliot/creepjs](https://github.com/abrahamjuliot/creepjs) | MIT code + trademark policy (`LICENSE`, `TRADEMARKS.md`) | 2026-06-11 | 21 evaluator categories (contentWindow, CSS, JS runtime, console errors, Canvas, WebGL, fonts, voices, screen, resistance, timezone) with lie detection; publishes `window.Fingerprint` | **TEST-ONLY — adopted as the self-check harness.** Not vendored, no code copied, official GitHub Pages only (trademark policy forbids public mirrors) |
| 5 | [kaliiiiiiiiii/brotector](https://github.com/kaliiiiiiiiii/brotector) | MIT (`master/LICENSE`) | 2024-12-03 | Click-based driver detector that also crashes some drivers; useful as an external evaluator | **TEST-ONLY** — no code used; stale, so not a base |
| 6 | [berstend/puppeteer-extra](https://github.com/berstend/puppeteer-extra) (`puppeteer-extra-plugin-stealth`) | MIT (`LICENSE`) | 2024-07-18 | The classic JS evasion set: webdriver, chrome.runtime, plugins, languages, WebGL vendor, permissions, iframe.contentWindow, media codecs | **AVOID as a technique** — licence is fine, but it is stale and its JS tampering is exactly what `nativeTampering` / `workerConsistency` detect. rebrowser's own README reports it turns tests red |
| 7 | [AtuboDad/playwright_stealth](https://github.com/AtuboDad/playwright_stealth) | MIT (`LICENSE`) | 2024-07-29 | Port of the same evasion list to Playwright; no driver-level fix | **AVOID as a technique** — same reason; stale |
| 8 | [apify/fingerprint-suite](https://github.com/apify/fingerprint-suite) | Apache-2.0 (`LICENSE.md`) | 2026-12-03 | `fingerprint-generator`, `fingerprint-injector`, `header-generator`, Bayesian network for realistic fingerprints | **REIMPLEMENT-AS-IDEA / not adopted** — good permissive reference for dataset-driven consistency; adding it would add a large dependency tree with no measured gain over our seeded generator |
| 9 | [daijro/browserforge](https://github.com/daijro/browserforge) | Apache-2.0 (`LICENSE`) | 2026-10-29 | Python reimplementation of fingerprint-suite; weighted header/fingerprint generation | **REIMPLEMENT-AS-IDEA** — not adopted (Python-only, overlapping capability) |
| 10 | [fingerprintjs/fingerprintjs](https://github.com/fingerprintjs/fingerprintjs) | MIT (`LICENSE`, package 5.3.0) | 2026-12-02 | Browser fingerprinting library; the commercial Fingerprint Pro product is separate | **NOT NEEDED** — MIT, but it is a fingerprint *vendor*, not a consistency engine for us |
| 11 | [lwthiker/curl-impersonate](https://github.com/lwthiker/curl-impersonate) | MIT (`LICENSE`) | 2024-07-18 | curl with Chrome/Firefox TLS + HTTP/2 fingerprints | **NOT APPLICABLE** — our architecture is Playwright-only; no non-browser fetch path. Stale |
| 12 | [lexiforest/curl_cffi](https://github.com/lexiforest/curl_cffi) | MIT (`LICENSE`) | 2026-12-03 | Python bindings to curl-impersonate (TLS/JA3 impersonation) | **NOT APPLICABLE** — same reason; would only matter for a future fetch-only mode |
| 13 | [bogdanfinn/tls-client](https://github.com/bogdanfinn/tls-client) | BSD-3-Clause (`LICENSE`) | 2026-11-29 | Go TLS client with browser-like ClientHello / HTTP/2 settings | **NOT APPLICABLE** — non-browser transport |
| 14 | [daijro/camoufox](https://github.com/daijro/camoufox) | MPL-2.0 (`LICENSE`) | 2026-12-04 | Patched Firefox with fingerprint spoofing built into the binary | **AVOID** — file-level copyleft and a different engine; idea only, no code |
| 15 | [ultrafunkamsterdam/nodriver](https://github.com/ultrafunkamsterdam/nodriver) | AGPL-3.0 (`LICENSE.txt`) | 2026-10-26 | Async CDP driver, no WebDriver; strong stealth by avoiding the WebDriver protocol | **AVOID** — AGPL-3.0 is incompatible with this MIT project |
| 16 | [ultrafunkamsterdam/undetected-chromedriver](https://github.com/ultrafunkamsterdam/undetected-chromedriver) | GPL-3.0 (`LICENSE`) | 2025-07-05 | Patches ChromeDriver / Chrome to remove automation flags | **AVOID** — GPL-3.0 |
| 17 | [omkarcloud/botasaurus](https://github.com/omkarcloud/botasaurus) | MIT (`LICENSE`) | 2026-11-13 | Anti-detect scraping framework (driver patches, profiles, UI) | **AVOID as a base** — permissive but a whole framework; incompatible architecture and no technique we lack |
| 18 | [seleniumbase/SeleniumBase](https://github.com/seleniumbase/SeleniumBase) | MIT (`LICENSE`) | 2026-12-05 | Large test framework with UC mode / CDP mode | **NOT NEEDED** — permissive, but a framework, not a component |
| 19 | [Xetera/ghost-cursor](https://github.com/Xetera/ghost-cursor) | MIT (`LICENSE`) | 2026-08-04 | Bezier mouse paths, Fitts-law timing | **NOT NEEDED** — we already have `behavior.js` with Bezier + Fitts + jitter |
| 20 | [zfcsoftware/puppeteer-real-browser](https://github.com/zfcsoftware/puppeteer-real-browser) | MIT (`LICENSE.md`) | 2025-09-03 | Puppeteer wrapper that launches a real Chrome and works around CDP/closed-shadow-root issues | **REIMPLEMENT-AS-IDEA** — its launch-flag and shadow-root ideas are relevant; not adopted now |
| 21 | [Theyka/Turnstile-Solver](https://github.com/Theyka/Turnstile-Solver) | **CC-BY-NC 4.0** (`LICENSE`) | 2025-08-02 | Turnstile interaction/solver automation | **AVOID** — non-commercial licence, and out of scope (vendor ToS) |
| 22 | [FlareSolverr/FlareSolverr](https://github.com/FlareSolverr/FlareSolverr) | MIT (`LICENSE`) | 2026-10-24 | Proxy server that solves Cloudflare challenges with a real browser | **AVOID** — MIT, but it is a bypass service, not a technique; vendor ToS / out of scope |
| 23 | [sarperavci/CloudflareBypassForScraping](https://github.com/sarperavci/CloudflareBypassForScraping) | MIT (`LICENSE`) | 2026-11-28 | Undetected Chrome + challenge settlement for scraping | **AVOID** — same ToS/scope reason |
| 24 | [VeNoMouS/cloudscraper](https://github.com/VeNoMouS/cloudscraper) | MIT (`LICENSE`) | 2025-06-10 | Python requests wrapper that emulates Cloudflare's JS challenge | **AVOID** — not a browser technique, ToS, and stale |
| 25 | [bot.sannysoft.com](https://bot.sannysoft.com/) | Proprietary test page, no repo | live | Classic webdriver/plugins/permissions checks | **TEST-ONLY** — external page, no code |
| 26 | pixelscan.net / browserscan.net / bot.incolumitas.com | Proprietary test pages, no repo | live | Fingerprint/consistency scoring | **TEST-ONLY** — external pages, no code |

Legend: ADOPT = code taken; REIMPLEMENT-AS-IDEA = idea read, code written independently;
TEST-ONLY = used as an external evaluator, no code; AVOID = not used, with the reason stated;
NOT APPLICABLE / NOT NEEDED = no use for this architecture.

## 2. What was actually adopted

### 2.1 `cdp-guard.js` (new, opt-in, independent implementation)

`packages/standard-chromium-local/cdp-guard.js` is our own code. It implements two things:

1. **Binary `navigator.webdriver`**: adds
   `--disable-blink-features=AutomationControlled` at launch. This is strictly better than our
   existing page-side accessor because Chromium's own getter stays native. When `stealth` is also on,
   the guard disables the JS `webdriver` layer so the two do not fight. CreepJS's
   `headless.webDriverIsOn` check is
   `(... ) || !!navigator.webdriver || !!lieProps['Navigator.webdriver']` — it fires on the lie, not
   just on the value. The measurement below confirms the change.
2. **Console-serialization signal**: a callable `Proxy` around `console.log/debug/info/warn/error/trace`
   removes page-supplied `Error` arguments before CDP serializes them. The `Proxy` keeps
   `Function.prototype.toString` reporting `[native code]`; we never patch global `toString`. The
   sanitizer reads only own *data* properties, so a detector's `name` getter is not invoked by us
   either.

**Explicit non-claim:** `Runtime.enable` itself is still sent by Playwright. `cdpGuardInfo()` returns
`runtimeEnableRemoved: false`. Removing the command requires patching the Playwright driver
(rebrowser-patches / Patchright), which is a different, far more invasive project. We only remove the
documented *side effect* of the command.

### 2.2 Worker `User-Agent` at the binary level

CreepJS reaches `ServiceWorker` / `SharedWorker` scopes, which Playwright's per-context CDP
`userAgent` does not reach, and which our page-side `Worker` patch does not cover. We now append
`--user-agent=<the resolved identity UA>` to the launch arguments whenever a User-Agent is resolved.
This is a Chromium switch, not a JS patch. Measured effect: `headless.hasHeadlessWorkerUA` went from
true to false in both `stealth` and `stealth+cdpGuard`.

A stock module worker from a `blob:` URL could not be constructed in this Chromium even without any
stealth code (reproduced), so that is not caused by our wrapper.

### 2.3 CreepJS self-check

`scripts/fingerprint-selfcheck.mjs` is opt-in, network-only and **not** part of `npm test`. It opens
the official CreepJS page headless, waits for `window.Fingerprint`, and emits
`{ok, score, vectors_flagged, raw}` as JSON plus a table. The score weights are ours and documented
in the script; `ok` is deliberately stricter and means **no critical flag fired** (webdriver, headless
UA, worker UA, iframe proxy, toString proxy, bad chrome.runtime, bad WebGL).

Measured 2026-12-05 on macOS, Chromium 159.0.8154.6, headless, direct egress:

| Mode | Score (0-100) | `ok` | CreepJS lies | Critical flags that fired |
| --- | --- | --- | --- | --- |
| stock (no layers) | 0 | no | 0 | `webDriverIsOn`, `hasHeadlessUA`, `hasHeadlessWorkerUA` |
| `stealth: true` | 33 | no | 21 | `webDriverIsOn`, `hasToStringProxy` |
| `cdpGuard: true` | 38 | no | 0 | `hasHeadlessUA`, `hasHeadlessWorkerUA` |
| `cdpGuard: true` + de-headless `userAgent` | **83** | **yes** | 1 | none — only environment tells (`hasKnownBgColor`, `noTaskbar`, …) |
| `stealth + cdpGuard` | 73 | no | 20 | `hasToStringProxy` |

This is the uncomfortable, useful result: **our existing JS stealth was making the `webdriver` check
worse, not better**, because CreepJS flags the accessor as a lie. The native-lean profile
(`cdpGuard` + a real de-headless User-Agent, no JS patches) is the only configuration that passes
our critical set. `stealth` still has value for plugins/permissions/media devices, but its
`patchIntegrity` layer is directly flagged by `hasToStringProxy`.

### 2.4 Attribution infrastructure

- `THIRD-PARTY-NOTICES.md`: dependencies, external evaluators, idea sources, negative record.
- `scripts/check-notices.mjs`: fails on outbound licence disagreement, a dependency with no licence,
  an avoid-list licence, an unknown Python dependency, a dependency missing from the notices, a
  packaged `LICENSE` that differs from the root, or a vendored source file without a notice header.
- `node scripts/check-notices.mjs` passes (4 checks) and was verified to fail with exit 1 when
  `THIRD-PARTY-NOTICES.md` is removed.

## 3. What we deliberately did not copy

| Project | Licence | Why not |
| --- | --- | --- |
| nodriver | AGPL-3.0 | Network copyleft; hard no |
| undetected-chromedriver | GPL-3.0 | Viral copyleft; hard no |
| Camoufox | MPL-2.0 | File-level copyleft + different engine; idea only |
| Turnstile-Solver | CC-BY-NC 4.0 | Non-commercial; also out of scope |
| rebrowser-bot-detector | None found | All rights reserved; only the hosted page was observed |
| FlareSolverr / CloudflareBypassForScraping / cloudscraper | MIT | Licence permits copying, but they are challenge-bypass services against vendor ToS and outside our architecture |
| puppeteer-extra-plugin-stealth / playwright_stealth | MIT | Licence permits copying, but the technique is stale and self-defeating under modern lie detection. We did not copy them either |

No GPL/AGPL/unlicensed/source-available/MPL code was copied. The only new third-party interaction is
a manual, network-based navigation to the official CreepJS deployment.

## 4. Residual leaks (not fixed here)

From the public taxonomy, these remain and are driver-level, not page-level:

- `Runtime.enable` is still sent; only its console side effect is reduced.
- `sourceURL` / `UtilityScript` naming in Playwright evaluation stacks.
- `mainWorldExecution`: `page.evaluate()` runs in the main world.
- `--disable-popup-blocking`, `--disable-ipc-flooding-protection`, and disabled
  `ThirdPartyStoragePartitioning` are Playwright defaults.
- `documentInterception`: any `route.fulfill()` of the main document is visible via
  `nextProtocol`.
- Headful-vs-headless differences beyond the User-Agent (screen geometry, taskbar, background
  colour) are environment tells, not something JS should fake.

## 5. Reproduce

```sh
cd packages/standard-chromium-local
env -u ALL_PROXY -u HTTPS_PROXY -u HTTP_PROXY \
  PLAYWRIGHT_BROWSERS_PATH=$HOME/Library/Caches/ms-playwright \
  node --test test/*.test.mjs

cd ../..
env -u ALL_PROXY -u HTTPS_PROXY -u HTTP_PROXY \
  PLAYWRIGHT_BROWSERS_PATH=$HOME/Library/Caches/ms-playwright \
  node scripts/fingerprint-selfcheck.mjs --all --json

node scripts/check-notices.mjs
```
