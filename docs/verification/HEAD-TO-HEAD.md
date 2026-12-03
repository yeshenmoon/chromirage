# Head-to-head: Chromirage vs CloakBrowser

Same evening, same machine, same target lists, same pass criteria, same exits for both tools. Measured 2026-12-03/04. Full machine-readable summary: `head-to-head-summary.json` (exit IPs and provider names redacted).

- **Chromirage**: commit `fddf824` (the code in this repository), stock Chromium 159.
- **CloakBrowser**: v0.7.3, Chromium 156 Pro, vendor's own launcher.
- **Exits**: one US residential exit; two US datacenter exits (hosting verified via ip-api). Both tools were confirmed on the identical exit IP per condition.

## Residential exit — 12-site Cloudflare battery, 2 rounds

|  | Round 1 | Round 2 | Total |
|---|---|---|---|
| Chromirage | 12/12 | 12/12 | **24/24** |
| CloakBrowser | 12/12 | 11/12 | 23/24 |

CloakBrowser's only miss: Product Hunt stuck on "Just a moment…" for the full 65 s window in round 2. Per-site times: CloakBrowser 12–17 s vs Chromirage 8–14 s.

## Residential exit — hardest tier

| Target | Chromirage | CloakBrowser |
|---|---|---|
| nopecha Cloudflare demo | ❌ clearance issued, page not released (95 s) | ❌ no clearance (96 s) |
| Turnstile demos | ✅ | ✅ |
| CreepJS | ✅ timezone aligned to exit | ✅ (see note) |
| BrowserScan | ✅ | ✅ |
| Sannysoft | ✅ 0 failed | ✅ |
| Ticketmaster | ✅ | ✅ |
| iphey | "Unreliable" (iphey's own DB) | "Unreliable" (same) |

Note: CloakBrowser launched with timezone **UTC** against a US exit — its geoip alignment could not be enabled in this environment (missing optional `geoip2` dependency; after installing it, its GeoIP database was reported unavailable). Chromirage aligned automatically on all three exits tested (residential + both datacenters). CloakBrowser also presents a Windows persona (UA Chrome 156, Intel D3D11 renderer) while running on a Linux host.

## Datacenter exits — where the gap really comes from

Battery on datacenter exit A:

- **Chromirage: 12/12** (Product Hunt slow, 63 s, but passed). No stations lost vs residential.
- **CloakBrowser: 6/12 raw — with an asterisk.** Only 7 of 12 sites ever launched; 6 of those 7 passed and only Product Hunt genuinely failed its challenge. The other 5 (Hugging Face, Twitch, Canva, Binance, Coinbase) **never started: the Pro license validation died mid-run.** A retry round scored 0/12, all dead on license validation. Verified separately: license validation goes through the configured proxy — via the residential exit it falls back to a cached validation and launches; via this datacenter exit the license server was unreachable and startup hard-failed; via datacenter exit B it recovered.

Hardest-tier lite on datacenter exit B: nopecha demo — both stuck (Chromirage with clearance, CloakBrowser without). Ticketmaster — **both** tools were served the "Your Browsing Activity Has Been Paused" page: identical degradation.

**Reading**: datacenter degradation is mostly exit reputation, not browser capability — Ticketmaster treats both tools identically. CloakBrowser's extra losses come from its license layer's dependence on the exit, an architectural cost of the paid/black-box model, not weaker fingerprinting.

## Resources (single measurement, same method)

|  | Startup → blank page | Idle RSS (all chrome processes) |
|---|---|---|
| Chromirage | **1813 ms** | 893 MB / 11 processes |
| CloakBrowser | 3282 ms | **761 MB / 10 processes** |

## Self-checks

- Chromirage: `doctor.sh` exit 0. Fingerprint coherence: 33/33 assertions in the archived run (`fingerprint-check.log`, stealth mode, region pinned); assertion counts vary by invocation mode (a no-proxy direct run exercises a 9-assertion subset, also all passing).
- CloakBrowser: no equivalent self-check ships with it.
