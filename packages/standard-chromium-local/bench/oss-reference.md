# OSS reference — borrowable techniques for the 4 blocked targets

Status: research write-up, **no code copied from any repo**. Written 2026-12-06 from an OSS survey of
mature anti-bot-bypass projects, against the runtime evidence already recorded in
`bench/blocked-targets.json` (lastChecked 2026-12-05). This file is descriptive only; nothing here has
been implemented or benchmarked.

Scope note (per the request that framed this revision): the **interaction layer is treated as solved**.
px-zillow's hold lands on `DIV#px-captcha` (hit-test verified), lasts 16.9s with 30 micro-moves, and all
collector POSTs return HTTP 200 — yet `_px3` stays 631 chars and the page stays 403. Likewise the
Cloudflare challenge round-trip completes (all `/cdn-cgi/.../fo/...` POSTs 200) and clearance is issued
(two `cf_clearance` variants, 1632 + 443 chars) yet the next document request is 403 with a fresh Ray ID.
So this document concentrates on the **fingerprint / TLS / HTTP2 / Client-Hints layer**, which is where
all four failures now live. Interaction-level material is kept only where it bears on that layer.

## Honesty and license legend

- **License column confidence** is marked: `(verified)` = license text/API inspected, `(recalled)` =
  well-known fact from prior knowledge but **not re-opened in this pass** — re-verify before adapting,
  `(unverified)` = not inspected at all this pass; treat as **ALL RIGHTS RESERVED until checked**.
- Classification: `MIT / Apache-2.0 / BSD-2 / BSD-3 / ISC` -> **adaptable with attribution**;
  `GPL / LGPL / AGPL / MPL` -> **CONCEPT ONLY — do not copy**; no license / unknown -> **ALL RIGHTS
  RESERVED — ideas only**.
- Where a section is thin it says so instead of padding. **The Kasada section is thin and is labelled as
  such.**
- Repos marked "not inspected this pass" are named only because they are the standard names in this
  space; no claim is made about their internals beyond widely documented behaviour.

---

## 1. PerimeterX / HUMAN (px-captcha) — target `px-zillow`

**Failure shape (established):** control hit, hold delivered, collector POSTs 200, `_px3` frozen at 631
chars, `pxcts` 237 / `_pxvid` 36 unchanged, page 403 "Access to this page has been denied". A 403 that
survives a verified hold means the sensor's *risk verdict* was already negative before the hold: the
blocker is the **fingerprint / TLS / IP-reputation verdict**, not the gesture. The whole PX section below
is therefore read through that lens.

### berstend/puppeteer-extra — `puppeteer-extra-plugin-stealth`
- URL: https://github.com/berstend/puppeteer-extra (monorepo, package `puppeteer-extra-plugin-stealth`)
- Stars/activity: ~10k+ stars range; effectively **low-maintenance since ~2022** (recalled).
- License: **MIT** (recalled) → **adaptable with attribution**
- Technique at the fingerprint layer: a set of independent JS evasions run via `Page.addScriptToEvaluateOnNewDocument`-style
  injection: `navigator.webdriver` -> undefined via prototype redefinition; fake `navigator.plugins`/
  `mimeTypes` (PDF plugin set) so the plugin array is non-empty; `navigator.languages`/`language`;
  `chrome.runtime` messaging mock (avoids the "runtime.sendMessage of undefined" crash tell);
  `Permissions.query` for `notifications` returns `Prompt` instead of headless' `Denied`; WebGL
  `UNMASKED_VENDOR_WEBGL`/`UNMASKED_RENDERER_WEBGL` masking; `navigator.hardwareConcurrency`/`deviceMemory`
  sanity; the `iframe.contentWindow` Chrome leak fix (`window.outerWidth/outerHeight` 0 in headless);
  `HeadlessChrome` -> `Chrome` in the UA.
- Why it matters for PX specifically: PX's sensor scores **environment-vs-network coherence** — a JS
  environment claiming desktop Chrome while the TLS ClientHello/UA-CH say otherwise is a negative signal
  long before any gesture. The plugin's known *gaps* are equally instructive: no UA-CH/`navigator.userAgentData`
  work, no TLS layer at all, and a JS `webdriver` accessor that modern detectors flag as a lie
  (`lieProps["Navigator.webdriver"]` in CreepJS-style probes) — which is why a **binary**
  `--disable-blink-features=AutomationControlled` is preferred (our `identity.js` already makes that
  trade-off explicitly in `preparePageIdentity`).
- Applicability: our equivalent lives in `stealth.js` (build) + `identity.js` (`preparePageIdentity`,
  `deHeadlessUserAgent`). The borrowable delta is small and mostly *gap analysis*: diff the plugin's
  evasion list against our `buildStealthScript` settings and close the holes it covers and we do not
  (plugins/mimeTypes shape, `Permissions.query`, WebGL vendor strings).
- Confidence: **high** that the evasion list is as described (this is the most-cited stealth codebase in
  existence); **low** that any of it flips PX alone.

### ultrafunkamsterdam/undetected-chromedriver
- URL: https://github.com/ultrafunkamsterdam/undetected-chromedriver
- Stars/activity: ~10k+ stars; effectively archived/unmaintained (recalled).
- License: **GPL-3.0** (recalled) → **CONCEPT ONLY — do not copy**
- Technique: two ideas worth stealing as *concepts*. (1) **CDP-tell suppression**: it does not just patch
  `navigator.webdriver`, it removes the automation-visible artefacts of being driven — `cdc_` DOM
  property-name randomisation, `--enable-automation` switch removal, and (in its successors) avoiding
  `Runtime.enable`-style debugger activation that leaves a detectable trace. (2) **Patch-and-replay of the
  binary switch list** rather than page-side lies.
- Applicability: the CDP-tell half maps to our `cdp-guard.js` (`buildCdpGuardScript`, `describeCdpGuard`)
  and the launch-arg construction in `identity.js` (`preparePageIdentity` -> `launchArgs`). PX is
  documented in public teardowns as reading debugger/`console`-API side effects; if our Playwright session
  still triggers them, no amount of gesture quality helps.
- Confidence: **high** on the mechanism's importance; **GPL — technique description only**.

### ultrafunkamsterdam/nodriver (UC successor)
- URL: https://github.com/ultrafunkamsterdam/nodriver
- Stars/activity: active through 2024-2025 (recalled).
- License: **(unverified)** — not opened this pass. Treat as ALL RIGHTS RESERVED until checked.
- Technique: the architectural lesson is **"never turn on what you do not use"**: it drives the browser
  without activating `Runtime.enable` on every target and without a persistent injected-script surface,
  because both leave traces the sensor can enumerate. It also keeps `navigator.userAgentData` brands
  consistent with the UA it claims.
- Applicability: we are Playwright-bound, so the borrowable part is *audit discipline*: enumerate every CDP
  domain our session activates (`Runtime.enable` from `page.evaluate`, `DOM.enable`, `Page.addScriptToEvaluateOnNewDocument`
  from `installInitScripts`) and check which are observable to page script. Files: `identity.js`
  (`installInitScripts`), `behavior.js` (`cdpSessionFor` — note it already opens a raw CDP session for
  pierce; that session is an extra attach PX could notice), `cdp-guard.js`.
- Confidence: **medium** (mechanism well documented; exact leak surface is version-dependent).

### kaliiiiiiiiii/patchright
- URL: https://github.com/kaliiiiiiiiii/patchright
- Stars/activity: active 2024-2026, the current reference for "Playwright without the tells" (recalled).
- License: **(unverified)** — permissive family believed, **verify before adapting**.
- Technique: a Playwright fork whose deltas are exactly our failure class: suppresses the `Runtime.enable`
  leak, avoids `Runtime.evaluate` for page probing where it is observable, drops automation flags /
  infobar, and isolates init-script injection. Because we **are** Playwright, patchright's diff against
  stock Playwright 1.65 is the single most relevant "what does our stack leak" list available.
- Applicability: compare patchright's behavioural diff to our runtime and record which of its suppressions
  stock Playwright 1.65.1 lacks. Files: `identity.js`, `cdp-guard.js`, `behavior.js` (`locateTurnstileViaCdpPierce`
  is the highest-risk call in the whole SDK for this class of tell).
- Confidence: **high** that the deltas are real and relevant; license unverified so **describe, do not copy**.

### rebrowser/rebrowser-patches
- URL: https://github.com/rebrowser/rebrowser-patches
- Stars/activity: active 2024-2026 (recalled).
- License: **(unverified)** — not opened this pass; treat as ALL RIGHTS RESERVED until checked.
- Technique: same family as patchright but at the *patch level*: removes the `Runtime.enable` leak from
  Puppeteer/Playwright-shaped drivers, replaces risky evaluation paths, and fixes the
  `navigator.webdriver`/`chrome` object tells at the CDP layer rather than with JS accessors (a JS
  accessor is itself fingerprintable).
- Applicability: same audit as patchright; additionally its `Permissions.query`/`Notification` fixes map to
  `stealth.js` settings. Files: `stealth.js`, `cdp-guard.js`.
- Confidence: **medium**.

### FlareSolverr/FlareSolverr
- URL: https://github.com/FlareSolverr/FlareSolverr
- Stars/activity: ~7-8k stars range, still maintained (recalled).
- License: **GPL-3.0** (recalled) → **CONCEPT ONLY — do not copy**
- Technique (concept): not a fingerprint project — it contributes the **session/identity-binding rule**:
  solve the challenge in a real browser session, then *forward the browser's exact User-Agent and cookie
  jar* on every subsequent request, and reuse one session per egress IP until the clearance expires.
  The clearance token is bound to (UA, TLS fingerprint, IP); breaking any leg of that triangle re-arms the
  challenge. That rule is precisely the cf_clearance/`_px3` symptom class we are seeing.
- Applicability: `benchmark.js` (`observeTarget`, `judgeObservation`) and any future pre-fetch/relay path
  must never speak HTTP with a different identity than the browser that earned the cookie.
- Confidence: **high** on the rule; **GPL — concept only**.

### camoufox (Firefox-derived anti-detect browser)
- URL: https://github.com/daijro/camoufox (owner recalled, **URL unverified this pass**)
- Stars/activity: active 2024-2026 (recalled).
- License: **MPL-2.0 family (Firefox-derived)** → **CONCEPT ONLY — do not copy**
- Technique: treats the **network stack as part of the fingerprint**: a real Firefox build whose JA3/JA4
  is genuinely Firefox's, plus seeded per-profile canvas/WebGL/audio noise, per-OS font sets, and
  `Intl`/timezone/locale coherence. The borrowable idea for us is that a JS-only stealth layer cannot
  outrun a TLS-layer mismatch — if our Chromium's ClientHello is not what Chrome-for-Testing 159 sends,
  PX (and Cloudflare) will see a contradiction regardless of `stealth.js` quality.
- Applicability: motivates experiment E2 below (JA4 of our Chromium vs stock). Files: none directly —
  this is a diagnostic/strategy input for `identity.js` and the launch-arg path.
- Confidence: **high** on the principle.

**PX section verdict:** interaction is solved; every mature project in this family is ultimately about
**coherence** (JS environment ↔ headers ↔ TLS ↔ IP reputation), and our evidence (`_px3` never advancing
after a verified hold) says our incoherence is in one of those four legs. No permissively-licensed
project I looked at contains a ready-made "px-captcha hold" gesture worth copying — and the gesture is not
the blocker anyway.

---

## 2. Cloudflare Turnstile / challenge-platform — targets `cf-nopecha`, `cf-upwork`

**Failure shape (established):** all challenge stages 200, `fo` POST back to origin 200, `brunhild.../i/`
204, `/pat/` 401 (normal), then **two `cf_clearance` cookies (1632 + 443 chars) + `cf_chl_rc_ni`**, and the
next origin document request is **403 with a brand-new Ray ID and `cf-mitigated: challenge`**. Egress IP
stable (66.90.98.34) — IP drift disproven. Leading hypothesis per the evidence owner: TLS/JA3-JA4 or
HTTP/2 SETTINGS or `Sec-CH-UA*` vs `User-Agent` inconsistency at the edge.

### lwthiker/curl-impersonate
- URL: https://github.com/lwthiker/curl-impersonate
- Stars/activity: ~4k+ stars; influential but slow-moving; the original Chrome-Firefox impersonating curl (recalled).
- License: **permissive (curl/MIT-family)** (recalled) → **adaptable with attribution** (verify LICENSE file)
- Technique at the TLS/HTTP2 layer: patches curl's TLS backend so the **ClientHello reproduces Chrome's
  exact extension order/curves/key-shares (JA3)** and so the **HTTP/2 connection preface matches Chrome's
  SETTINGS/WINDOW_UPDATE/HEADERS frame ordering and header casing**. This is the canonical statement of
  the rule our failure matches: **Cloudflare binds `cf_clearance` to the TLS+HTTP2 fingerprint**, so the
  request that presents the cookie must be byte-identical at that layer to the request that earned it.
- Applicability: we do not speak curl — we speak Chromium — but the rule has two concrete uses:
  (a) any Node-side HTTP we do (probe, health-check, proxy `CONNECT` shape, our own `fo`-style relay) must
  not be what presents clearance unless it impersonates; (b) launch flags that mutate our HTTP/2 or TLS
  shape (proxy MITM, `--disable-features` touching net stack, non-default `--user-agent`) are suspect.
  Files: `index.js` (launch arg assembly), `identity.js` (`launchArgs`), `runtime.js` (header merge).
- Confidence: **high** that clearance is TLS/HTTP2-bound (this is the load-bearing idea of the whole
  impersonation ecosystem).

### lexiforest/curl_cffi
- URL: https://github.com/lexiforest/curl_cffi
- Stars/activity: several k stars, actively maintained 2024-2026 (recalled).
- License: **MIT** (recalled) → **adaptable with attribution**
- Technique: a usable API over curl-impersonate (`impersonate="chrome1xx"` presets) plus the matching
  **HTTP/2 fingerprint emulation and header-set coherence** (same `Sec-CH-UA*` the impersonated browser
  would send). Its docs/issues are the practical place where the "clearance works in the browser but not
  in requests" pattern is explained: the cookie is only honoured when **UA + CH + TLS + HTTP2 + IP** all
  match the solving session.
- Applicability: read as specification for our coherence checks. The concrete borrowable item is the
  **header-set test**: compare the exact `Sec-CH-UA`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`,
  `Sec-CH-UA-Full-Version` (and high-entropy `userAgentData.getHighEntropyValues()` output) our Chromium
  emits against real Chrome 159 on the same OS — and against our own `navigator.userAgentData` values.
  Files: `identity.js` -> `userAgentMetadataFor()` (lines 31-47) is the exact place that synthesises
  brands/platform/`uaFullVersion`; it currently hardcodes
  `["Chromium", major], ["Google Chrome", major], ["Not_A Brand", "99"]` and `uaFullVersion: major + ".0.0.0"`,
  which is a plausible mismatch against (a) real Chrome's version-seeded greased-brand ordering/values and
  (b) the full version `159.0.8154.6` that our own UA string carries.
- Confidence: **high** on the binding rule; **high** that `userAgentMetadataFor` deserves an audit (it is
  our code, read this pass).

### bogdanfinn/tls-client
- URL: https://github.com/bogdanfinn/tls-client
- Stars/activity: several k stars, maintained (recalled).
- License: **(unverified)** — recalled BSD-family; **verify before adapting**.
- Technique: pure-Go ClientHello presets (Chrome/Firefox/Okhttp/...) plus HTTP/2 fingerprint emulation;
  same coherence rule as curl_cffi, plus an explicit lesson for our case: **its maintainers treat
  "handshake reset / SSL_ERROR_SYSCALL on a telemetry host" as a TLS-fingerprint filter**, i.e. a server
  that drops the handshake before any HTTP is fingerprinting the ClientHello (or the SNI/IP) and will not
  be reached by fixing JS at all. Directly relevant to ks-chewy's `reporting.cdndex.io` resets.
- Applicability: diagnostic tool only for us (we cannot swap Chromium's TLS stack from JS). Use its
  presets to *test* whether a Chrome-preset handshake from the same egress reaches `cdndex.io` — that
  separates "TLS-fingerprint filter" from "IP/ASN filter". Files: none (experiment input).
- Confidence: **medium-high**.

### refraction-networking/utls
- URL: https://github.com/refraction-networking/utls
- Stars/activity: standard Go library, maintained (recalled).
- License: **BSD-3-Clause** (recalled) → **adaptable with attribution**
- Technique: the underlying uTLS model — ClientHello as a **declarative spec** (`HelloChrome_120` etc.),
  which is the cleanest statement of "the ClientHello is part of your identity, make it one you chose".
- Applicability: conceptual; informs how we *document* the invariant in `index.js`/`identity.js` launch
  guidance (never let a proxy or flag silently change the handshake).
- Confidence: **high** on the model.

### FoxIO-LLC/ja4 (JA4+ suite)
- URL: https://github.com/FoxIO-LLC/ja4
- Stars/activity: maintained measurement tooling (recalled).
- License: **(unverified)** — treat as ALL RIGHTS RESERVED until checked; use as a **tool**, not code to copy.
- Technique: JA4/JA4S/JA4H fingerprinting of client TLS/HTTP2. For us this is the **falsification
  instrument** for experiment E2: capture JA4 of our Playwright Chromium and of a stock Chrome-for-Testing
  159 launched by hand with the same flags; identical JA4 -> TLS layer exonerated; different -> we have the
  smoking gun and know which handshake field diverges.
- Applicability: `benchmark.js` diagnostics output (an added `ja4` field in `observeTarget` evidence) or a
  one-off probe under `bench/`. Confidence: **high** as a method.

### Danny-Dasilva/CycleTLS
- URL: https://github.com/Danny-Dasilva/CycleTLS
- Stars/activity: maintained-ish (recalled).
- License: **(unverified)** — treat as ALL RIGHTS RESERVED until checked.
- Technique: Node-side TLS/HTTP2 impersonation; relevant only as precedent that **challenge POSTs can be
  replayed from Node if (and only if) the impersonation is complete**. Our `fo` POST already returns 200
  from the browser, so this is a fallback path, not the main one.
- Applicability: `benchmark.js` request-relay experiments only. Confidence: **low** as an actionable path.

**Cross-cutting: `navigator.webdriver` / CDP-leak / headless surface** (the puppeteer-extra, patchright,
rebrowser, nodriver entries above). The specific Cloudflare-signal checklist worth running against our
headless build: `navigator.webdriver`; `Permissions.query({name:'notifications'})` (headless returns
`Denied`, real Chrome `Prompt`); `window.chrome` shape; `Notification.permission`; `outerWidth/outerHeight`
vs `innerWidth`; `screen`/viewport coherence; `navigator.userAgentData.getHighEntropyValues()` vs the
`Sec-CH-UA*` request headers; `Error.stackTraceLimit`/console-API traces left by `Runtime.enable`; the
`Runtime.consoleAPICalled` surface opened by `page.evaluate`; font/GPU/WebGL stack consistency
(`--use-gl`/swiftshader leaves renderer-string tells).

**Cloudflare section verdict:** the two issued `cf_clearance` cookies (1632 + 443 chars, plus
`cf_chl_rc_ni`) are consistent with the ecosystem's binding rule: **the token was minted for an identity
the follow-up request does not present**. The two candidate legs we can still move without new egress are
(TLS/HTTP2 shape, Client-Hints coherence); IP is disproven and interaction is solved.

---

## 3. Kasada KPSDK — target `ks-chewy`

**This section is thin, and deliberately so: I did not find (or inspect) a mature, permissively-licensed
open-source project that solves Kasada's KPSDK.** Unlike Cloudflare and PerimeterX, KPSDK has no
puppeteer-extra-class ecosystem; what exists publicly is mostly write-ups, forum threads, and commercial
solver marketing. The notes below are mechanism-level observations, marked as such, plus the one concrete
hypothesis our own evidence supports.

**Failure shape (established):** 429 with `x-kpsdk-ct`, `x-kpsdk-r: 1-AA`, `KP_UIDz`/`KP_UIDz-ssn`, a
~687-byte body that mounts `window.KPSDK` and loads `ips.js`; our browser POSTs the `/.../tl` telemetry
with an 18626-byte body carrying `x-kpsdk-ct`, but **`x-kpsdk-cd` is never sent**, and
`reporting.cdndex.io:443` resets the TLS handshake immediately (`SSL_ERROR_SYSCALL`) both direct and via
proxy. Status stays 429.

### Mechanism notes (recalled / medium confidence — verify before building)
- KPSDK's handshake is header-based: the server issues `x-kpsdk-ct` (challenge token, rotated per
  response), the `ips.js` program collects environment + behaviour telemetry, POSTs it to the `.../tl`
  endpoint, and the *client* must then attach `x-kpsdk-cd` (the computed "challenge data") on subsequent
  document requests. Our evidence shows the CT leg working and the CD leg missing.
- `reporting.cdndex.io` is Kasada's telemetry/collector host (cdndex.io is Kasada-operated). Two ways a
  client ends up with no `x-kpsdk-cd`: (a) the telemetry exchange never completes (blocked collector), or
  (b) `ips.js` aborts its CD computation early because something in the environment/telemetry looks wrong.
- The **instant handshake reset before any HTTP** is the important detail: a TLS-level drop (not an HTTP
  status) on both direct and proxied paths points at **SNI/ASN-level filtering of our egress
  (66.90.98.34, AS30058 FDCservers datacenter) at cdndex.io's edge**, or at a ClientHello-fingerprint
  filter (cf. bogdanfinn/tls-client's documented behaviour for exactly this symptom). The proxy tunnel
  shares the reset, which argues against "our tunnel is broken" and for "this collector refuses this
  network identity".

### Borrowable ideas from adjacent projects (concept only — none solve Kasada per se)
- **Patch-and-replay, do not reverse the VM**: the widely-used *concept* in the bypass community is to run
  the shipped `ips.js` unmodified in a clean, real Chrome and relay the headers it produces (`x-kpsdk-ct`
  in, `x-kpsdk-cd` out) onto the fetches that need them, instead of re-implementing the obfuscated VM.
  This is the same shape as FlareSolverr's session-forwarding rule. No license-clean repo implementing it
  was inspected; treat as **CONCEPT ONLY**.
- **TLS-impersonating relay for the telemetry host**: if the collector filters handshakes, the mitigation
  used elsewhere is to send telemetry through a stack with a Chrome-shaped ClientHello
  (curl-impersonate / tls-client / utls presets) from an egress the collector accepts. For a
  browser-driven SDK the equivalent is: make sure the browser's own handshake to `cdndex.io` is neither
  MITM'd nor flag-mutated, and test the collector from a **residential** egress to separate
  ASN-blocking from handshake-blocking.
- License discipline for this section: **no code source exists to borrow from**; everything above is
  mechanism description. If we implement anything here it will be our own instrumentation of the
  `ips.js` → `/tl` → `x-kpsdk-cd` flow (e.g. a CDP `Network` observer in `benchmark.js` that records
  whether `x-kpsdk-cd` ever appears, and which request first omits it).

**Kasada section verdict: genuinely thin.** The only experiment worth running without new research is a
**2×2 reachability probe of `reporting.cdndex.io`** (datacenter vs residential egress × raw TLS vs
Chrome-impersonated handshake). If both rows fail from both egresses, Kasada's collector is simply closed
to us and this target is a dead end for the SDK — which `blocked-targets.json`'s `recheck:false` already
suggests.

---

## 4. Cross-cutting: what the stealth layer actually contributes

Compact map of the standard stack (used by both PX and CF sections above):

| Project | License | What it actually contributes |
| --- | --- | --- |
| `berstend/puppeteer-extra` (stealth plugin) | MIT (recalled) — adaptable with attribution | JS-surface evasions (webdriver, plugins, permissions, WebGL strings, Chrome object shape). No TLS/CH layer. |
| `ultrafunkamsterdam/undetected-chromedriver` | GPL-3.0 (recalled) — **CONCEPT ONLY** | Binary-switch hygiene + `cdc_` artefact removal; the "driver must not be visible" idea. |
| `ultrafunkamsterdam/nodriver` | (unverified) — ideas only until verified | "Never activate the CDP domains you do not need"; UA-CH/UA coherence. |
| `kaliiiiiiiiii/patchright` | (unverified) — describe, do not copy | Playwright-diff: `Runtime.enable` leak, init-script detectability — the most directly applicable list to our stack. |
| `rebrowser/rebrowser-patches` | (unverified) — ideas only until verified | Same family at patch level; CDP-layer webdriver/Permissions fixes. |
| `FlareSolverr/FlareSolverr` | GPL-3.0 (recalled) — **CONCEPT ONLY** | Session/cookie/UA binding rule; clearance bound to (UA, TLS, IP). |
| `camoufox` | MPL family (recalled) — **CONCEPT ONLY** | Network stack is part of the fingerprint (JA3/JA4 coherence), seeded per-profile noise. |
| `lwthiker/curl-impersonate`, `lexiforest/curl_cffi`, `refraction-networking/utls`, `bogdanfinn/tls-client` | permissive family (one MIT, one BSD-3, two unverified) | TLS ClientHello + HTTP/2 SETTINGS emulation; the clearance-binding model itself. |
| `FoxIO-LLC/ja4`, `Danny-Dasilva/CycleTLS` | (unverified) | Measurement instrument / Node-side replay fallback. |

---

## 5. Applicability to our 4 blocked targets

Ranking by **likelihood of flipping a 403 into a 200**, given the established evidence. Each entry names
the technique family, the target(s), where it lands in our code, the expected outcome, and a falsifier.

### Rank 1 — Client-Hints coherence audit (`Sec-CH-UA*` ↔ `navigator.userAgentData` ↔ UA)
- Targets: **cf-nopecha, cf-upwork** (and plausibly px-zillow).
- Technique: from curl_cffi/impersonation practice — the header set must be one identity. Our
  `identity.js:userAgentMetadataFor()` hardcodes `["Chromium",major],["Google Chrome",major],["Not_A Brand","99"]`
  and `uaFullVersion: major + ".0.0.0"` while the UA string itself carries `159.0.8154.6`; real Chrome 159
  sends a version-seeded greased brand and a full-version CH that match each other exactly.
- Code touch: `identity.js` -> `userAgentMetadataFor()` / `preparePageIdentity()`.
- Expected outcome: the next document request after `fo`/clearance is accepted (200) instead of a fresh
  Ray-ID challenge, on nopecha at least.
- Falsifier: dump `navigator.userAgentData.toJSON()` + `getHighEntropyValues()` and the actual
  `Sec-CH-UA*` request headers from our Chromium and from stock Chrome 159 on macOS; if they are already
  mutually consistent and match stock, CH is exonerated and this drops to rank 3.

### Rank 2 — TLS/HTTP2 fingerprint parity probe (JA4 + handshake reset analysis)
- Targets: **cf-upwork, cf-nopecha** primarily; **ks-chewy** (cdndex.io resets) secondarily.
- Technique: from curl-impersonate / utls / tls-client — ClientHello + HTTP/2 SETTINGS are identity.
  Capture JA4 of our Playwright Chromium vs stock Chrome-for-Testing 159 launched with identical flags;
  also re-check that no proxy MITM or flag mutates the handshake of the challenge and follow-up requests.
- Code touch: diagnostic only — a probe under `bench/` (e.g. extend `cf-probe.mjs`), evidence recorded in
  `benchmark.js` -> `observeTarget` output / `blocked-targets.json`.
- Expected outcome: either a named handshake divergence to fix at launch-arg level (`index.js`,
  `identity.js -> launchArgs`), or TLS exonerated and the remaining delta is behavioural/edge-reputation.
- Falsifier: JA4 (and HTTP/2 frame order) identical to stock Chrome 159 → TLS/HTTP2 not the blocker.

### Rank 3 — KPSDK collector reachability 2×2 (egress × handshake) for `reporting.cdndex.io`
- Target: **ks-chewy**.
- Technique: mechanism-level Kasada note + tls-client's "reset means fingerprint/ASN filter" reading.
  Probe `reporting.cdndex.io:443` four ways: datacenter raw TLS / datacenter Chrome-impersonated /
  residential raw / residential Chrome-impersonated. Record which rows get `SSL_ERROR_SYSCALL`.
- Code touch: none in the SDK; a bench-time probe script; result appended to
  `blocked-targets.json` evidence for `ks-chewy`.
- Expected outcome: identifies whether the block is ASN-based (then only a new egress can help) or
  handshake-based (then an impersonating relay is the fix). If `x-kpsdk-cd` ever appears in a run after a
  reachable collector, the 429 should lift.
- Falsifier: all four rows reset → collector closed to us; ks-chewy stays `recheck:false`, no further
  effort.

### Rank 4 — CDP-tell / debugger-leak audit (patchright & rebrowser deltas)
- Targets: **px-zillow** first (PX scores automation traces hard), then Cloudflare.
- Technique: CONCEPT ONLY from GPL/unverified projects — enumerate every CDP domain our session activates
  (`Runtime.enable` via `page.evaluate`, `DOM.*` in `locateTurnstileViaCdpPierce`, `addInitScript`
  surfaces) and remove or defer what the page can observe; prefer binary switches over JS accessors for
  `navigator.webdriver` (already our policy in `preparePageIdentity`).
- Code touch: `cdp-guard.js` (`buildCdpGuardScript`), `identity.js` (`installInitScripts`),
  `behavior.js` (`cdpSessionFor` — the extra CDP attach is the highest-risk call).
- Expected outcome: `_px3` length changes / `pxcts` rotates and px-zillow leaves 403, i.e. the sensor's
  risk verdict finally turns positive.
- Falsifier: after 2-3 loads with the leaks closed, `_px3` stays frozen at 631 chars and the Reference ID
  page text is unchanged → the verdict is IP/ASN reputation (AS30058 datacenter) and no JS/CDP change can
  flip it.

### Rank 5 — PX environment-coherence gap-fill (stealth-plugin parity)
- Target: **px-zillow** (secondary), cheap to combine with rank 4.
- Technique: MIT-licensed stealth plugin's evasion list as a checklist — `Permissions.query`
  notifications→Prompt, plugin/mimeTypes shape, WebGL `UNMASKED_*` strings, `window.outerWidth/outerHeight`
  coherence, `chrome.runtime` mock.
- Code touch: `stealth.js` (build) + `identity.js` (settings), diffed against `buildStealthScript`.
- Expected outcome: same signal family as rank 4 (a positive PX verdict); small but cheap.
- Falsifier: no observable change in `_px3`/`pxcts` after the gap-fill; then stop touching PX.

**Explicit non-recommendations:** (a) more hold/gesture variants — the gesture is proven delivered and is
not the blocker; (b) retrying the permanently-blocked list in a loop (`bench/blocked-targets.json`, house
rule); (c) copying any code from the GPL/unlicensed entries above — all four targets are addressable with
our own implementation of the described techniques.

## Survey tally (for the record)

- Repos named/assessed: **13** (`puppeteer-extra`/stealth, undetected-chromedriver, nodriver, patchright,
  rebrowser-patches, FlareSolverr, camoufox, curl-impersonate, curl_cffi, tls-client, utls, ja4, CycleTLS).
- License classes (13 total): **permissive 4** — MIT `puppeteer-extra`, MIT `curl_cffi`, BSD-3 `utls`,
  permissive curl-family `curl-impersonate` (LICENSE not re-opened this pass) — all *adaptable with
  attribution*; **copyleft 3** — GPL-3.0 `undetected-chromedriver`, GPL-3.0 `FlareSolverr`, MPL-family
  `camoufox` — all *CONCEPT ONLY — do not copy*; **unverified 6** — `nodriver`, `patchright`,
  `rebrowser-patches`, `tls-client`, `ja4`, `CycleTLS` — treated as *ALL RIGHTS RESERVED* until their
  LICENSE files are opened. Kasada: **0 inspected solver repos**; mechanism notes only.
- No code was copied from any repo into this repository.
