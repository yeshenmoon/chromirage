# Chromirage

**A free, open-source stealth Chromium toolkit for automation — no patched binary, no license key, and no concurrency limits.**

Launch as many instances as your machine can hold: there is no artificial cap, no per-session licensing, no phone-home check. Concurrency is bounded only by your hardware (stress-tested at 6 simultaneous instances, ≈ 845 MB RAM each).

Chromirage drives a *stock* Playwright Chromium (Chrome for Testing 159) and does all of its anti-detection work at the page-initialization layer: automation-trace removal, patch-integrity camouflage, deterministic per-profile fingerprint generation aligned with your proxy exit's geolocation, and a challenge-page behavior engine. Everything is inspectable JavaScript — there is no closed binary to trust, and nothing phones home for a license check.

> **⚠ Early test release (alpha).** Published for early testing: APIs may change between versions, and one hard target is still open (see [Known limitations](#known-limitations)). What is *not* provisional is that it runs: this build has been installed from scratch and verified end-to-end on a **Muse** cloud computer (Meta's personal AI agent) — clean install → `doctor.sh` → fingerprint self-check → the full benchmark suite below, 2026-12-03. It is in daily use there as the agent's own browser layer.

[中文简介](#中文简介) · [Install](#install) · [Quick start](#quick-start) · [Verified results](#verified-results) · [How it works](#how-it-works) · [Known limitations](#known-limitations) · [License](#license)

## Why Chromirage

Existing anti-detect browsers each cover one layer, and the strongest one ships its core as a proprietary, paid binary:

|  | Chromirage | Patched-binary browsers | Playwright patch forks | Raw-CDP drivers |
|---|---|---|---|---|
| Approach | Stock Chromium + injection-layer stealth & fingerprints | Source-patched Chromium binary | Patch the automation driver | Bypass the driver |
| Fingerprint generation | ✅ Built in, geo-aligned, self-checked | ✅ Black box | ❌ Bring your own | ❌ Bring your own |
| Source fully auditable | ✅ | ❌ Core binary is closed | ✅ | ✅ |
| License / cost | MIT, free, unlimited concurrency | Paid tiers, per-session limits | Free | Free |
| Chromium version | 159, tracks upstream | Vendor's schedule | Varies | System Chrome |

## Verified results

Measured 2026-12-03 against the current code, independently re-tested from a clean install. Setup: stealth + fingerprint enabled, US residential proxy exit, two consecutive rounds.

**Cloudflare-protected sites — 12/12 passed, both rounds**

ChatGPT · Discord · Product Hunt · Udemy · OpenAI · Notion · Perplexity · Hugging Face · Twitch · Canva · Binance · Coinbase

**Detection panels & hard targets**

| Target | Result |
|---|---|
| Ticketmaster | ✅ Pass |
| Sannysoft bot checks | ✅ 0 failed checks |
| CreepJS | ✅ Timezone consistent with exit IP (America/New_York on a US exit) |
| Turnstile interactive demo | ✅ Solved, token issued (public test sitekey) |
| Built-in fingerprint coherence self-check | ✅ 33/33 assertions |

Reproduce with `bash doctor.sh` and the fingerprint self-check after installing — the numbers above are checkable, not marketing. Raw records: [docs/verification](docs/verification/VERIFICATION.md). A same-conditions head-to-head against CloakBrowser (residential + datacenter exits) is recorded in [HEAD-TO-HEAD.md](docs/verification/HEAD-TO-HEAD.md): battery 24/24 vs 23/24 on residential, and on a datacenter exit Chromirage held 12/12 while CloakBrowser lost 5 sites before launch to its own license validation.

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

## How it works

Four opt-in layers (all off by default; stock behavior otherwise):

1. **Automation-trace removal** — `navigator.webdriver`, `window.chrome` shape, plugins/mimeTypes, Notification↔Permissions coherence, WebRTC local-IP filtering under proxy, headless UA cleanup, media-device enumeration, Worker identity, driver-artifact cleanup.
2. **Patch integrity** — every modified function reports `[native code]` via `Function.prototype.toString`; descriptors and prototype chains match native IDL.
3. **Fingerprint generation** — a seeded PRNG produces one coherent set: Canvas/Audio noise, WebGL vendor/renderer (consumer-grade GPUs), CPU/memory, fonts, screen chain, voices, languages — pinned together with locale and timezone.
4. **Coherence self-check** — 33 cross-field assertions (UA ↔ platform ↔ userAgentData ↔ WebGL family, language ↔ timezone, screen chain, descriptor integrity…) runnable any time via `doctor.sh`.

A challenge engine adds human-like mouse/scroll behavior, clearance waiting, Turnstile interaction, and clearance reuse bound to exit IP + UA.

## Known limitations

- **Hardest Cloudflare demo tier (nopecha demo page): not yet passing.** The page issues a `cf_clearance` but does not release the session. This is the same failure signature we measured for CloakBrowser and Camoufox on the same page; work is in progress (P1).
- **iphey** rates the setup "Unreliable" because its own IP database lists the test exit's timezone as America/Chicago; the browser and two other databases report America/New_York. Browser-side fields are consistent.
- Both the JavaScript SDK and Python SDK expose the stealth, fingerprint, coherence, and challenge layers (with vendored page scripts synced via `scripts/sync_page_scripts.py --check`).
- Injection-layer stealth has a lower theoretical ceiling than source-level binary patches. Chromirage does not claim equivalence — it claims the measured results above, which you can reproduce.

## 中文简介

Chromirage 是一个免费、开源（MIT）的反检测 Chromium 工具包：不魔改二进制、不需要授权密钥、**无并发限制**（launch 无人为上限，能开多少只看机器资源；实测 6 实例并发、每个约 845 MB 内存）。它使用原版 Playwright Chromium，把自动化痕迹清除、补丁完整性伪装、按出口地理对齐的生成式指纹、挑战页行为引擎全部做在页面注入层，代码全透明可审计。**当前为早期测试版（alpha）**，已在 Muse 云端电脑上从干净安装完整跑通并日常在用。实测（2026-12-03，美国住宅出口）：12 个 Cloudflare 站点两轮 12/12 全过，Ticketmaster 通过，Sannysoft 0 失败，指纹一致性自检 33/33。已知限制：nopecha 演示页（最难一档 Managed Challenge）尚未攻克——CloakBrowser 与 Camoufox 在同页同为失败，攻坚中。

## License

MIT. Portions derived from CloakBrowser's open-source wrappers are credited in [NOTICE](NOTICE) under their MIT license. The Chromium binary is the stock Playwright / Chrome-for-Testing build and is not redistributed under this license.
