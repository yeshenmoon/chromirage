# Verification records

These are the raw records behind the results quoted in the README. They are published so anyone can check the claims instead of trusting them.

**Current build:** HEAD `d4eb5cd` (updated 2026-12-05). Every result below names the build, date, and network exit it was measured under; a result does not transfer automatically to other builds, exits, or dates.

## Environment

- **Host**: a Muse cloud computer (Linux x86_64, Node v24.22.1) — this build is the browser layer the agent itself uses daily.
- **Browser**: stock Chrome-for-Testing 159.0.8154.6 via Playwright 1.65.1.
- **Configuration**: `stealth: true`, `fingerprint: true` for all site tests.

## Acceptance re-run at HEAD `d4eb5cd` (2026-12-05)

The full acceptance suite was re-run from a clean install of the packaged build at the current HEAD:

| Check | Outcome |
|---|---|
| `bash install.sh` | Completes end to end, exit code 0. The final smoke step returns `passed: true` — concurrent browser processes, storage isolation, survivor click, and profile restore after restart all verified |
| `bash doctor.sh --fingerprint` | Exit 0 — 30 checks, 0 failures, 0 warnings; fingerprint report `allConsistent: true`, 9/9 assertions in this invocation mode |
| JavaScript SDK test suite | **138/138 passed** (unit + integration + end-to-end) |
| Python test suite | **121/121 passed**. Note: a first run showed 4 failures that were traced to the host shell's `http_proxy` environment variables leaking into the tests, not to the code; with a clean environment the suite passes in full |

## Site battery records (build `fddf824`, the code line that shipped as `d4eb5cd`)

- **Network exits**: one US residential proxy exit (Greensboro, NC area) and one Taiwan residential exit. Exit IPs are redacted in the raw files; providers are not named.
- **Dates**: US-exit battery and hardest tier 2026-12-03 – 2026-12-04; Taiwan-exit battery 2026-12-05.

| Check | Record | Outcome |
|---|---|---|
| Install + health check | `doctor.log` | `passed: true` — two concurrent browser processes, storage isolation, profile restore after restart all verified |
| Fingerprint coherence self-check | `fingerprint-check.log` | Exit 0, **33/33 assertions, all consistent** (stealth mode, region pinned US / America/New_York / en-US). Assertion counts vary by invocation mode — the no-proxy direct invocation exercises a 9-assertion subset, also all passing |
| 12-site Cloudflare battery, US residential exit, 2 rounds | `battery-results.json` | **12/12 in both rounds** — ChatGPT, Discord, Product Hunt, Udemy, OpenAI, Notion, Perplexity, Hugging Face, Twitch, Canva, Binance, Coinbase |
| 12-site Cloudflare battery, Taiwan residential exit, 2 rounds | acceptance run, 2026-12-05 | **12/12 in both rounds** (same 12 sites) |
| Hardest tier | `hardest-results.json` | Sannysoft 0 failed cells; CreepJS timezone America/New_York (consistent with exit); iphey "Unreliable" (its own database lists the exit timezone as America/Chicago — see README) |
| Hardest tier supplement (2026-12-04) | `hardest-supplement.json` | Ticketmaster: real homepage content in 14 s, not blocked, no challenge. nopecha demo: `cf_clearance` issued but page still on "Just a moment…" after 95 s — the known P1 failure, freshly reconfirmed |
| Turnstile interactive demo | `turnstile-click-supp-results.json` | Token issued after interaction (public forced-interaction test sitekey) |

## Known failures at this build (not hidden)

- **nopecha Cloudflare demo page**: a `cf_clearance` is issued but the page stays on "Performing security verification". Tracked as P1.
- **iphey verdict**: "Unreliable" — traced to iphey's own IP database disagreeing with the browser and two other databases about the exit's timezone. Browser-side fields are consistent.
- **macOS**: launcher sources ship in the repository, but the battery and acceptance suite above were run on Linux x86_64 only. macOS is untested, not failed.

## How to reproduce

After installing (see README), run:

```sh
bash doctor.sh
bash doctor.sh --fingerprint --stealth --region US --timezone America/New_York --locale en-US
```

The site battery additionally needs a residential proxy exit; results vary by exit reputation, which is exactly why the raw records name the exit class and date.
