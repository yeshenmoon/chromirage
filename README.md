# Chromirage

**A free, open-source stealth Chromium toolkit for automation — no patched binary, no license key, and no concurrency limits.**

Chromirage drives a *stock* Playwright Chromium (Chrome for Testing 159) and does all of its anti-detection work at the page-initialization layer: automation-trace removal, patch-integrity camouflage, deterministic per-profile fingerprint generation aligned with your proxy exit's geolocation, and a challenge-page behavior engine. Everything is inspectable JavaScript — there is no closed binary to trust, and nothing phones home for a license check.

Concurrency is bounded only by your hardware: there is no artificial cap and no per-session licensing. In our own stress test, 6 instances ran simultaneously at ≈ 845 MB RAM each (measured 2026-12-03; see [Measured results](#measured-results)).

> **⚠ Early test release (alpha).** Published for early testing: APIs may change between versions, and one hard target is still open (see [Known limitations](#known-limitations)). What is *not* provisional is that it runs: the current build (HEAD `d4eb5cd`) was installed from scratch and put through the full acceptance suite — clean install, health and fingerprint checks, both test suites, and a 12-site live battery — with every result published in [Measured results](#measured-results) and the raw records kept in [`docs/verification/`](docs/verification/VERIFICATION.md). It is in daily use as the browser layer of a **Muse** cloud computer (Meta's personal AI agent).

[中文简介](#中文简介) · [Measured results](#measured-results) · [Install](#install) · [Quick start](#quick-start) · [How the layers work](#how-the-layers-work) · [Known limitations](#known-limitations) · [FAQ](#faq) · [License](#license)

## Measured results

Every number in this section comes from a test we actually ran. Conditions are stated next to each result, the raw records are in [`docs/verification/`](docs/verification/VERIFICATION.md), and the failures are published in the same place as the passes. A result is a measurement from a specific date, build, and network exit — not a guarantee for other exits or future dates.

### Install and self-checks (HEAD `d4eb5cd`, 2026-12-05)

| Check | Result |
|---|---|
| `bash install.sh`, clean install from the packaged build | Completes end to end; the final smoke test returns `passed: true` — two concurrent browser processes, storage isolation between profiles, a click surviving in the surviving process, and profile restore after restart all verified |
| `bash doctor.sh --fingerprint` | 30 checks, 0 failures, 0 warnings; fingerprint report `allConsistent: true` (9/9 assertions in this invocation mode) |
| Fingerprint coherence self-check, full stealth-mode run (archived) | 33/33 assertions, all consistent — the assertion count depends on the invocation mode; both modes are recorded in the verification files |

### Test suites (2026-12-04 – 2026-12-05)

| Suite | Result |
|---|---|
| JavaScript SDK test suite (unit + integration + end-to-end) | **138/138 passed** |
| Python test suite | **121/121 passed** |

### Live battery: 12 Cloudflare-protected sites

Configuration for all runs: `stealth: true`, `fingerprint: true`, headful challenge preset. A "pass" means the site's real content loaded — not a challenge page, not a block page.

| Network exit | Round 1 | Round 2 | Dates |
|---|---|---|---|
| Taiwan residential | 12/12 | 12/12 | 2026-12-05 |
| US residential (release build) | 12/12 | 12/12 | 2026-12-03 – 2026-12-04 |
| US residential (retest at HEAD `d4eb5cd`) | 11/12 | 11/12 | 2026-12-05 |

In the 2026-12-05 retest at HEAD `d4eb5cd` on the US exit, Product Hunt stayed on "Just a moment" in both rounds (a `cf_clearance` was issued) — the same failure signature recorded for the earlier baseline on that exit, not a regression introduced by this build. The 12/12 US rounds above are the release build's results from 2026-12-03 – 2026-12-04.

The 12 sites: ChatGPT · Discord · Product Hunt · Udemy · OpenAI · Notion · Perplexity · Hugging Face · Twitch · Canva · Binance · Coinbase.

Exit reputation dominates results on protected sites, which is why the exit class and date are part of the result. The same battery on a poor-reputation exit will score worse, for reasons that have nothing to do with the browser.

### Detection panels and hard targets (US residential exit, 2026-12-03 – 2026-12-04)

| Target | Result |
|---|---|
| Ticketmaster | ✅ Real homepage content served, not blocked, no challenge |
| Sannysoft bot checks | ✅ 0 failed checks |
| CreepJS | ✅ Timezone consistent with the exit IP (America/New_York on a US exit) |
| BrowserScan | ✅ Passed |
| Turnstile interactive demo | ✅ Solved after interaction, token issued (public test sitekey) |
| nopecha Cloudflare demo page | ❌ **Not passing** — a `cf_clearance` is issued, but the page stays on "Performing security verification" (re-confirmed 2026-12-04, 95 s window). This is the hardest tier we test against and it is still open; see [Known limitations](#known-limitations) |

### Reproduce it

After installing (below), the self-checks take one command each:

```sh
bash doctor.sh                     # install + runtime health check, ends with the smoke result
bash doctor.sh --fingerprint       # fingerprint coherence report
```

The test suites ship in the repository (`packages/standard-chromium-local/` for JavaScript, `python/` for Python) and run with their standard tooling. The live battery needs a residential proxy exit; the exact configuration and per-site records are in [`docs/verification/`](docs/verification/VERIFICATION.md).

## Install

Requirements: Python 3.9+, Node.js 22.12+.

```sh
git clone https://github.com/yeshenmoon/chromirage.git
cd chromirage
python3 scripts/package-linux.py        # builds dist/Muse-Local-Chromium-1.2-Linux.zip
unzip dist/Muse-Local-Chromium-1.2-Linux.zip -d ~/chromirage-app
cd ~/chromirage-app/Muse-Local-Chromium
bash install.sh                          # installs the runtime and self-verifies isolation
bash doctor.sh                           # health check (use --fingerprint --stealth for coherence check)
```

> **Unsigned build:** the package is not code-signed. On macOS, allow the first launch manually when Gatekeeper warns (right-click → Open); on Windows, confirm the SmartScreen prompt. You do not need to disable Gatekeeper or SmartScreen.

macOS launcher sources are under `macos/`; the JavaScript SDK is under `packages/standard-chromium-local/`; the Python SDK is under `python/`.

## Quick start

```js
import { launchContext, challengePreset, visitWithChallenge } from "standard-chromium-local";

// Plain stealth browsing with a generated, self-consistent fingerprint
const context = await launchContext({ stealth: true, fingerprint: true, proxy: "http://127.0.0.1:8080" });
const page = await context.newPage();
await page.goto("https://example.com");
await context.close();

// Challenge-protected sites: headful preset + warm-up visit + challenge handling
const ctx2 = await launchContext({ ...challengePreset(), proxy: "http://127.0.0.1:8080" });
const page2 = await ctx2.newPage();
const result = await visitWithChallenge(page2, "https://protected-site.example/");
await ctx2.close();
```

Fingerprints are derived deterministically from the profile: the same profile produces the same fingerprint across restarts, different profiles produce different ones, and timezone/locale are pinned to the proxy exit's geolocation so the fields never contradict each other.

## How the layers work

Four opt-in layers (all off by default; stock behavior otherwise):

1. **Automation-trace removal** — `navigator.webdriver`, `window.chrome` shape, plugins/mimeTypes, Notification↔Permissions coherence, WebRTC local-IP filtering under proxy, headless UA cleanup, media-device enumeration, Worker identity, driver-artifact cleanup.
2. **Patch integrity** — every modified function reports `[native code]` via `Function.prototype.toString`; descriptors and prototype chains match native IDL.
3. **Fingerprint generation** — a seeded PRNG produces one coherent set: Canvas/Audio noise, WebGL vendor/renderer (consumer-grade GPUs), CPU/memory, fonts, screen chain, voices, languages — pinned together with locale and timezone.
4. **Coherence self-check** — cross-field assertions (UA ↔ platform ↔ userAgentData ↔ WebGL family, language ↔ timezone, screen chain, descriptor integrity…) runnable any time via `doctor.sh`.

A challenge engine adds human-like mouse/scroll behavior, clearance waiting, Turnstile interaction, and clearance reuse bound to exit IP + UA.

**The trade-off, stated plainly:** working at the injection layer means the whole stealth stack is readable source you can audit, and the browser underneath is the stock build — but the theoretical ceiling of injection-layer stealth is lower than that of a Chromium whose source code itself was patched. Chromirage does not claim otherwise. It claims the measured results above, which you can reproduce.

## Known limitations

- **Hardest Cloudflare demo tier (nopecha demo page): not yet passing.** The page issues a `cf_clearance` but does not release the session. Work is in progress (tracked internally as P1).
- **iphey** rates the setup "Unreliable" because its own IP database lists the test exit's timezone as America/Chicago; the browser and two other databases report America/New_York. Browser-side fields are consistent.
- The live battery above was run on Linux x86_64. macOS launcher sources are included, but the full battery has not been re-run on macOS — treat macOS support as untested rather than broken or proven.
- Results on protected sites depend heavily on exit-IP reputation. A datacenter or flagged exit will score worse with any browser; the battery numbers above are residential-exit measurements.

## FAQ

**Is it really free?** Yes — MIT licensed, no key, no account, no paid tier, no concurrency limit. The Chromium it drives is the stock Playwright / Chrome-for-Testing build.

**Does it solve CAPTCHAs?** No. It reduces how often challenges appear by presenting a coherent, ordinary browser; the challenge engine handles the interactive Turnstile flow measured above. It does not integrate any CAPTCHA-solving service.

**Why not patch the Chromium binary instead?** Because then the core of the tool would be a binary you cannot inspect. The injection-layer approach keeps every line auditable, at the cost of a lower theoretical ceiling — see the trade-off note under [How the layers work](#how-the-layers-work).

**Which platforms are tested?** The install path, self-checks, and live battery are verified on Linux x86_64. macOS sources ship in the repository but are not yet battery-tested.

## 中文简介

Chromirage 是一个免费、开源（MIT）的反检测 Chromium 工具包：不魔改二进制、不需要授权密钥、**无并发限制**（launch 无人为上限，能开多少只看机器资源；实测 6 实例并发、每个约 845 MB 内存）。它使用原版 Playwright Chromium，把自动化痕迹清除、补丁完整性伪装、按出口地理对齐的生成式指纹、挑战页行为引擎全部做在页面注入层，代码全透明可审计。**当前为早期测试版（alpha）**，已在 Muse 云端电脑上从干净安装完整跑通并日常在用。

实测数据（条件与原始记录见 `docs/verification/`）：12 个 Cloudflare 站点电池——台湾住宅出口两轮 12/12；美国住宅出口发布版两轮 12/12、当前版本（`d4eb5cd`）复测两轮 11/12（Product Hunt 两轮卡在验证页、已拿到 clearance，与基线同一失败、非本次回归）；JavaScript 测试套件 138/138、Python 测试套件 121/121；`install.sh` 全程通过（末步 smoke 返回 passed），`doctor.sh --fingerprint` 30 项检查全过、指纹报告 allConsistent。已知限制：nopecha 演示页（最难一档 Managed Challenge）尚未攻克——能拿到 `cf_clearance`，但页面仍停在验证画面，攻坚中。

## License

MIT. Portions derived from CloakBrowser's open-source wrappers are credited in [NOTICE](NOTICE) under their MIT license. The Chromium binary is the stock Playwright / Chrome-for-Testing build and is not redistributed under this license.
