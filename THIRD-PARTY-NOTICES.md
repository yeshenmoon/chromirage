# Third-Party Notices

Local Chromium is licensed under the MIT License (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
This file records every third-party component that is (a) a dependency, (b) vendored, or (c) an
external evaluator used only when a human runs a manual script. It also records, explicitly, the
projects we read for ideas and did **not** copy from. The survey behind these decisions, with
verified licence files and last-commit dates, is in [`docs/OSS-SURVEY.md`](docs/OSS-SURVEY.md).

Verified on 2026-12-05. `node scripts/check-notices.mjs` enforces the mechanically checkable parts:
declared dependency licences, the deny-list, the presence of every dependency in this file, matching
outbound licence declarations, and notice headers on vendored files.

## 1. Runtime dependencies

| Component | Version | Licence | URL | What we use it for | Distribution |
| --- | --- | --- | --- | --- | --- |
| Playwright (`playwright`) | 1.65.1 (JS), 1.65.2 (Python) | Apache-2.0 | https://github.com/microsoft/playwright | Browser launch, contexts, CDP transport | npm / PyPI dependency, not vendored |
| Playwright Core (`playwright-core`) | 1.65.1 | Apache-2.0 | https://github.com/microsoft/playwright | Transitive runtime of `playwright` | npm dependency, not vendored |
| Chromium / Chrome for Testing | revision 1255 (Chromium 159.0.8154.6) | BSD-3-Clause plus the third-party licences bundled in Chromium's `LICENSE` | https://chromium.googlesource.com/chromium/src/+/main/LICENSE | The browser binary that Playwright downloads | Downloaded by Playwright at install time, not vendored in this repository |

Playwright's Apache-2.0 licence requires retaining its `LICENSE` and `NOTICE` when redistributing
the work or a derivative. We do not modify or repackage Playwright; when a deployment bundles the npm
package, keep `node_modules/playwright/LICENSE` and `node_modules/playwright/NOTICE` intact.

## 2. Components previously recorded in `NOTICE`

| Component | Licence | URL | What we use it for | Distribution |
| --- | --- | --- | --- | --- |
| CloakBrowser | MIT | see [`NOTICE`](NOTICE) | API-compatibility shims and CloakBrowser-compatible SDK entrypoints / concepts; see [`NOTICE`](NOTICE) for the exact file list and the full MIT text | Source-derived files in this repository, with the original MIT notice retained |

`NOTICE` remains the authoritative attribution record for the CloakBrowser-derived files. This file
does not replace or weaken it.

## 3. External evaluators (not dependencies, not vendored)

| Component | Licence | URL | What we use it for | Distribution |
| --- | --- | --- | --- | --- |
| CreepJS | MIT (code) plus a trademark policy | https://github.com/abrahamjuliot/creepjs | `scripts/fingerprint-selfcheck.mjs` navigates to the official GitHub Pages deployment and reads the public `window.Fingerprint` result. No code is copied or vendored. The trademark policy forbids using the name for public mirrors; we do not host one. | Not distributed; test-time network access only |
| Brotector | MIT | https://github.com/kaliiiiiiiiii/brotector | Listed in the survey as an external evaluator; no code used | Not distributed |
| rebrowser-bot-detector | **No licence file found** (all rights reserved by default) | https://github.com/rebrowser/rebrowser-bot-detector | Public web page used as a black-box reference for the leak taxonomy only; **no code copied** | Not distributed |

## 4. Read for ideas, independently implemented, no code copied

`packages/standard-chromium-local/cdp-guard.js` was written from the publicly documented behaviour
of the projects below. The file header repeats this attribution. No source code, comments, test
fixtures or strings were copied, vendored or translated from these repositories.

| Component | Licence | URL | What informed us |
| --- | --- | --- | --- |
| Patchright | Apache-2.0 | https://github.com/Kaliiiiiiiiii-Vinyzu/patchright | The list of driver-level leaks (`Runtime.enable`, `Console.enable`, `--enable-automation`, `--disable-popup-blocking`, `--disable-component-update`, `--disable-default-apps`, `--disable-extensions`) and the observation that `--disable-blink-features=AutomationControlled` hides `navigator.webdriver` at the binary level |
| rebrowser-patches | MIT | https://github.com/rebrowser/rebrowser-patches | The `Runtime.enable` → console-argument serialization signal; `sourceURL` / `UtilityScript` / utility-world leaks; the `navigator.webdriver` launch-switch fix; the warning that JS-level stealth plugins are themselves detectable |
| fingerprint-suite | Apache-2.0 | https://github.com/apify/fingerprint-suite | Survey only: fingerprint generation/injection architecture and the Apache-2.0 precedent for a permissive fingerprint stack |
| BrowserForge | Apache-2.0 | https://github.com/daijro/browserforge | Survey only: header/fingerprint generation model and its stated reimplementation of fingerprint-suite |

## 5. Deliberately not used

The following were examined and rejected. The negative record is intentional; it documents that the
decision was made on licence grounds, not on capability grounds.

| Project | Licence found | Why no code was taken |
| --- | --- | --- |
| nodriver | AGPL-3.0 | Copyleft incompatible with this MIT project; network-use copyleft would reach users of any derived service |
| undetected-chromedriver | GPL-3.0 | Copyleft incompatible with MIT redistribution |
| Camoufox | MPL-2.0 | File-level copyleft; also a patched Firefox, not a Chromium/Playwright drop-in. Idea-level only |
| Turnstile-Solver (Theyka) | CC-BY-NC 4.0 | Non-commercial clause; not an OSI open-source licence and not compatible with this project's use |
| rebrowser-bot-detector | No licence file | All rights reserved by default; no copying. Only the hosted page was observed as a black box |
| Any solver / bypass service aimed at hCaptcha/Turnstile | Mixed, often no licence or commercial ToS | Out of scope; interacting with challenges is already limited to the site's own rendered control (see the package README) |

## 6. Attribution rules for future contributions

1. Do not add a dependency without adding a row to section 1 and recording its real licence.
2. Do not copy code from a repository unless its licence is MIT, BSD-2/3-Clause, ISC, or Apache-2.0
   (Apache-2.0 additionally requires keeping its `NOTICE` and stating changes).
3. MPL-2.0 code may only be copied into a separate, clearly marked file, never into an MIT file.
4. GPL-2.0/3.0, AGPL-3.0, LGPL, SSPL, BUSL/BSL, Commons-Clause, CC-BY-NC, "source-available" and
   unlicensed code may only be read for ideas; re-implement independently and record the inspiration.
5. Vendored files must start with `Vendored from <URL> (<licence>)` or an `SPDX-License-Identifier`
   header; `scripts/check-notices.mjs` enforces this for `vendor/` directories.
