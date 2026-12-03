# Verification records

These are the raw records behind the results quoted in the README. They are published so anyone can check the claims instead of trusting them.

## Environment

- **Host**: a Muse cloud computer (Linux x86_64, Node v24.22.1) — this build is the browser layer the agent itself uses daily.
- **Build under test**: commit `fddf824` (geoip/WebGL/LICENSE fix branch), installed from a clean package via `bash install.sh`, no local patches.
- **Browser**: stock Chrome-for-Testing 159.0.8154.6 via Playwright 1.65.1.
- **Network exit for site tests**: one US residential proxy exit (Greensboro, NC area). The exit IP is redacted in the raw files; the service provider is not named.
- **Configuration**: `stealth: true`, `fingerprint: true` for all site tests.
- **Dates**: site battery and hardest tier re-tested 2026-12-03 (UTC 16:xx, see timestamps in the JSON files); doctor and fingerprint self-check re-run 2026-12-04.

## Results

| Check | Record | Outcome |
|---|---|---|
| Install + health check | `doctor.log` | `passed: true` — two concurrent browser processes, storage isolation, profile restore after restart all verified |
| Fingerprint coherence self-check | `fingerprint-check.log` | Exit 0, **33/33 assertions, all consistent** (stealth mode, region pinned US / America/New_York / en-US) |
| 12-site Cloudflare battery, 2 rounds | `battery-results.json` | **12/12 in both rounds** — ChatGPT, Discord, Product Hunt, Udemy, OpenAI, Notion, Perplexity, Hugging Face, Twitch, Canva, Binance, Coinbase |
| Hardest tier | `hardest-results.json` | Sannysoft 0 failed cells; CreepJS timezone America/New_York (consistent with exit); iphey "Unreliable" (its own database lists the exit timezone as America/Chicago — see README) |
| Hardest tier supplement (2026-12-04) | `hardest-supplement.json` | Ticketmaster: real homepage content in 14 s, not blocked, no challenge. nopecha demo: `cf_clearance` issued but page still on "Just a moment…" after 95 s — the known P1 failure, freshly reconfirmed |
| Turnstile interactive demo | `turnstile-click-supp-results.json` | Token issued after interaction (public forced-interaction test sitekey) |

## Known failures at this commit (not hidden)

- **nopecha Cloudflare demo page**: a `cf_clearance` is issued but the page stays on "Performing security verification". Same failure signature measured for CloakBrowser and Camoufox on the same page and exit class. Tracked as P1.
- **iphey verdict**: "Unreliable" — traced to iphey's own IP database disagreeing with the browser and two other databases about the exit's timezone. Browser-side fields are consistent.

## How to reproduce

After installing (see README), run:

```sh
bash doctor.sh
bash doctor.sh --fingerprint --stealth --region US --timezone America/New_York --locale en-US
```

The site battery additionally needs a residential proxy exit; results vary by exit reputation, which is exactly why the raw records name the exit class and date.
