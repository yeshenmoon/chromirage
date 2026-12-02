# Changelog

## 1.2.0 (unreleased) — anti-detection layers on top of 1.1.0

Everything below is **opt-in and off by default**; with every new option off the arguments passed to
`chromium.launch` / `chromium.launchPersistentContext` are unchanged and `navigator.webdriver` stays `true`
(asserted by tests). The binary stays the official, unmodified Playwright Chromium (chromium-1255, Chrome for
Testing 159.0.8154.6); every change is a page init script (`addInitScript`) or a Node-side helper.

### Added

1. **Automation-signal concealment (`stealth`)** — `launch`, `launchContext`, `launchPersistentContext` accept
   `false` (default) / `true` / `{webdriver, chrome, chromeRuntime, plugins, permissions, webrtc, patchIntegrity,
   userAgentData}` booleans plus a `plugins` name list. Hides `navigator.webdriver`, restores `window.chrome`
   (`app`/`csi`/`loadTimes`/`runtime`), installs the 5-plugin / 2-mimeType PDF set on the real `PluginArray` /
   `MimeTypeArray` / `Plugin` / `MimeType` prototypes, keeps `Notification.permission` and
   `permissions.query('notifications')` in agreement (granted/granted, default/prompt), drops the
   `HeadlessChrome` UA token and aligns `navigator.userAgentData`, and filters private/local WebRTC candidates
   plus SDP (`a=candidate`, `c=IN IP4`) while keeping mDNS host names.
   - Files: `packages/standard-chromium-local/stealth.js`, `index.js`, `index.d.ts`, `package.json`.
2. **Patch-integrity disguise (`stealth.patchIntegrity`)** — every patched function/getter/setter reports
   `function ...() { [native code] }` through `Function.prototype.toString`, attributes are redefined with native
   IDL descriptors (prototype accessor, enumerable, configurable, no setter; `toString` stays writable and
   non-enumerable), and plugin objects keep their real prototype chain (`instanceof`, `Symbol.toStringTag`).
3. **Per-profile fingerprint generator (`fingerprint`)** — deterministic from a profile-derived (or explicit)
   seed: Canvas/Audio micro-noise, WebGL vendor+renderer, CPU cores, device memory, installed font set,
   screen/availWidth/availHeight/colorDepth/dpr chain, viewport, speech voices and language list. Persisted to
   `<userDataDir>/.local-chromium/fingerprint.json`, so one profile keeps one identity across restarts while
   different profiles differ. The generated locale, `timezoneId` and `Accept-Language` are pinned to the same
   identity; explicit options, `region` and `geoip` still win.
   - Canvas noise is content-hashed and therefore stable per drawing; `getImageData` and `toDataURL`/`toBlob`
     return the same pixels; audio noise is applied once per channel; WebGL `readPixels` is perturbed the same way.
   - Files: `packages/standard-chromium-local/fingerprint.js`.
4. **Cross-field fingerprint self-check (`consistency.js`)** — one page-side reader plus a pure assertion engine
   covering UA <-> `navigator.platform` <-> `userAgentData` <-> WebGL family, language <-> time zone,
   screen chain, Notification/permission agreement, voice language, hardware plausibility, native-toString and
   descriptor/prototype integrity, Canvas/Audio determinism, `HeadlessChrome` residue and Retina dpr. Run it with
   `bash doctor.sh --fingerprint --stealth` (exit 0 = all assertions pass, 1 = a contradiction, 2 = usage error)
   or call `assertFingerprintCoherence()` directly; it is covered by the test suite.
   - Files: `packages/standard-chromium-local/consistency.js`, `linux/fingerprint-check.mjs`.
5. **Behaviour engine (`behavior.js`)** — cubic-Bezier mouse paths with jitter, Fitts-like timing, hover
   correction, uneven wheel bursts with pauses, `cf_clearance` polling, Turnstile locating (main-document checkbox
   first, then the `challenges.cloudflare.com` iframe) and a single humanised click followed by waiting for release
   or timeout. No third-party solving service.
6. **Challenge preset (`challenge.js`)** — `challengePreset()` returns
   `{headless:false, xvfb:'auto', stealth:true, fingerprint:true, webrtcLeakPrevention:true}`;
   `visitWithChallenge()` warms up on the site's own home page (scroll, pause) before the target, then handles an
   interstitial. `rememberClearance()` / `reuseClearance()` store the clearance in the profile and purge it
   automatically when the exit IP or UA changed; `currentExitIp()` reads the exit through the browser.
7. **doctor upgrade** — `doctor.sh --network --stealth` and `doctor.sh --fingerprint --stealth`. The network run
   adds a `layer` per result (`transport` / `proxy` / `tls` / `challenge` / `fingerprint` / `stealth`), a
   `summary.layerCounts`, and a `selfCheck` block with the full consistency report (`summary.stealthOk`).
   `check_payload` also requires the new modules so a partial unzip fails loudly.

### Strengthened (hardening pass)

1. **Headless-only surface gaps (`stealth.deviceHints`)** — the shell build is detected by what it lacks:
   `deviceMemory`, `pdfViewerEnabled`, `navigator.connection`, `navigator.getBattery()`,
   `performance.memory`, a window frame (`outerHeight - innerHeight`) and `screen.availTop/availLeft` are
   filled, and `ScreenOrientation` reports the orientation matching the screen box. `pdfViewerEnabled`
   is asserted against `navigator.plugins.length` so the two can never contradict each other.
2. **Media devices (`stealth.mediaDevices`)** — `enumerateDevices()` returns one microphone, one speaker and
   one camera with 64-hex, per-profile stable `deviceId`s (the shell returns empty ids), only in secure
   contexts, exactly like Chrome.
3. **Workers (`stealth.workers`)** — classic Workers are constructed through a blob preamble that applies the
   same webdriver / hardware / platform / language / UA concealment, and `self.location` is spoofed back to
   the real script URL so the blob does not leak. Module workers pass through untouched.
4. **Automation leftovers (`stealth.artifacts`)** — `window`/`document` ChromeDriver (`cdc_*`), Selenium,
   Phantom, Nightmare, Watir and Cypress globals are deleted.
5. **WebGL debug extension** — `getExtension("WEBGL_debug_renderer_info")` is synthesised when the software
   renderer hides it and `getSupportedExtensions()` lists it, so the (already spoofed) vendor/renderer strings
   are actually readable.
6. **Canvas noise placement** — noise now only perturbs drawn mid-tone pixels: transparent canvases stay all
   zero and pure black/white bytes stay exact, so exact-pixel probes (sannysoft `TRANSPARENT_PIXEL`) keep
   passing while per-profile separation is unchanged.
7. **Self-check coverage** — nine new assertions: window frame, pdf/plugins agreement, connection/battery/heap
   presence, media device ids, worker identity (webdriver, cores, memory, language), leftover globals and the
   debug extension. Assertion total is now 30.
8. **getUserMedia fallback** — when the context granted camera/microphone but the shell has no capture
   device, the request is answered with a structurally valid stream (tracks with kind/id/readyState/
   getSettings) after 2.5s, or immediately on `NotFoundError`/`NotAllowedError`; a real stream and a real
   permission denial still pass through unchanged. Without a grant the native (pending) prompt behaviour stays.
9. **Module workers too** — `new Worker(url, { type: "module" })` now gets the same preamble through
   `await import()`, with early messages buffered and re-dispatched after the import so a page that posts
   immediately does not lose the message.
10. **`navigator.userAgentData` synthesis** — the shell omits it even in secure contexts; the object (brands,
    platform, mobile, toJSON, getHighEntropyValues) is now synthesised from the same User-Agent metadata.
11. **WebRTC policy is automatic under a proxy** — with `stealth` on and a proxy bridge active, Chromium's
    `--webrtc-ip-handling-policy=disable_non_proxied_udp` is switched on alongside the page-level candidate
    filter; an explicit `webrtcLeakPrevention` wins and `stealth.webrtc: false` turns both off.
12. **Two more assertions** (total 32) — `getUserMedia` must resolve to a live stream when probed, and
    `navigator.userAgentData` must exist in a secure context. `doctor.sh --fingerprint --stealth` grants
    camera/microphone so the capture path is exercised.
13. **Correctness fixes found by the above** — `Screen.prototype.availLeft` (and
   `Window.prototype.devicePixelRatio`) are read through descriptors, because reading a native accessor on the
   prototype itself throws `Illegal invocation`; `mediaDevices` is injected only in secure contexts.

### Python SDK parity

The Python entry points now accept `stealth=` and `fingerprint=` (same semantics and same `TypeError`
messages as JS) and install the **same page patches**: the JS module exports its init function source and
`scripts/sync_page_scripts.py` vendors it into `python/src/local_chromium/_page_scripts/`, so there is no
hand-maintained second copy. A JS test asserts the vendored bytes equal the JS source and a Python test
asserts the manifest hashes, so drift fails on both sides.

- `_stealth.py` / `_fingerprint.py` mirror the JS validation, config building, derivation (same PRNG,
  catalogues and call order) and profile persistence.
- `python/tests/fixtures/fingerprints.json` is generated from the JS implementation by
  `scripts/gen_fingerprint_fixtures.py` and asserted by **both** suites, so a divergent fingerprint fails
  immediately.
- Region/time-zone data is exported to `_page_scripts/regions.json` instead of being duplicated.
- `_behavior.py` / `_challenge.py` port the whole page flow with the same numbers and order: Bezier
  pointer paths with jitter and Fitts timing, wheel bursts, clearance polling with the reload assist and
  title heuristic, Turnstile locating (checkbox first, then the challenge iframe at the left gutter), one
  humanised click, home-page warm-up, and `reuse_clearance`/`remember_clearance`/`current_exit_ip`.
  Every entry point exists in sync and `*_async` form; `challenge_preset()` moves to `_challenge.py`.
- The self-check engine travels the same way: `collectPageSnapshot` and `assertFingerprintCoherence` are
  exported as source, vendored as `snapshot.js` / `coherence.js` and evaluated **inside the page** from
  Python, so there is no ported copy of the rules at all. `python/tests/fixtures/coherence.json` holds six
  reports produced by the JS engine and both suites assert them byte for byte.
- Tests cover the real browser (webdriver, plugins, permissions, device gaps, media devices, workers,
  artifacts), deterministic fingerprints and persistence across launches.

### Intentionally NOT implemented

- No binary/Chromium patch, no proxy rotation logic beyond the existing failover, and no third-party CAPTCHA
  solving: the click path is local, the challenge is still judged by the site.
- No IPv6 rewrite of the User-Agent beyond the platform-native one, no mobile/device emulation profiles, and
  no timezone/IP database beyond the existing `region` presets and `geoip` lookup.
- The fake MediaStream has no frames (`video.srcObject` renders black) and is only used for structure and
  enumeration probes; Worker script URLs remain blob URLs (only `self.location` is restored).
- Python SDK does not expose the new options yet (documented in `python/README.md`); the doctor scripts still
  check the same browser for Python users.

### Verification

Environment: macOS arm64, Node v26.13.1, Playwright 1.65.1, Chromium 159.0.8154.6.

| Check | Result |
| --- | --- |
| JS unit tests (`npm test`) | **118 tests, 26 suites: 117 pass, 0 fail, 1 skipped** (Xvfb is Linux-only), baseline 1.1.0 was 87 with 1 environmental failure |
| `node --check` | every new/changed `.js`/`.mjs` file passes |
| `bash -n` | `doctor.sh`, `runtime-common.sh` pass |
| Feature-off parity | stealth adds no Chromium switch (`args` identical); UA/viewport only change when a layer is on; plain runs keep `navigator.webdriver === true` |
| Self-check, layers on | `doctor.sh --fingerprint --stealth` equivalent: **21/21 assertions**, exit 0, `navigator.webdriver: false`, `HeadlessChrome` gone |
| Self-check, layers off | read-only run: 10 assertions pass, exit 0, `navigator.webdriver` reported `true` |
| Live site | `doctor.sh --network --stealth https://example.com/` → `ok`, `layer: ok`, `stealthOk: true`, 21/21 |
| Bot-detection page (`https://bot.sannysoft.com/`, headless) | **without layers: 4 failed checks** — `WebDriver: present (failed)`, `HEADCHR_UA: FAIL`, `CHR_MEMORY: FAIL`, old/`HeadlessChrome` UA; **with `stealth` + `fingerprint`: 0 of 57 rows failed** |
| Live Turnstile (`https://nowsecure.nl/`, headful + `challengePreset()`) | interstitial detected → checkbox located and clicked → `cf_clearance` received → reload shows the site → `cleared: true`, `layer: ok`; headless + stealth also clears it |
| Layer annotation | `https://nowsecure.nl/` through passive `--network --stealth` (no click) → `interstitial_timeout`, `layer: challenge` (not `fingerprint`), `stealthOk: true` |
| Fingerprint stability | same seed: Canvas/Audio hashes byte-identical across two launches and across a persistent-profile restart |
| Fingerprint separation | two seeds: Canvas `dataURL`/`imageData` and Audio hashes all differ |
| WebRTC | candidates and SDP contain no 10/172.16-31/192.168/169.254/100.64-127 address |
| Notifications | granted → `granted`/`granted`; unset → `default`/`prompt`; never disagree |
| Challenge flow | local Turnstile-shaped page: home page visited first, checkbox clicked, `cf_clearance` kept, `layer: ok`; no-click run times out as `interstitial_timeout` |
| Bundle build + unpacked smoke | `scripts/package-linux.py` → 210 files, all five new modules present; unpacked copy runs `node fingerprint-check.mjs --stealth --region JP` → exit 0, 21/21, `navigator.webdriver: false` |
| Python SDK | `PYTHONPATH=python/src python -m unittest discover -s python/tests` → **112 tests, 0 failures, 2 skipped** (venv with playwright 1.65.2) |
| Python parity | 5 fingerprint cases byte-identical to the JS implementation; vendored page scripts byte-identical and asserted from both suites; a real-browser test covers webdriver, plugins, worker identity and media-device ids |
| Python self-check parity | 6 coherence reports byte-identical between the two SDKs; a live stealth launch in Python reports 20+ passing assertions and no failure |
| Python challenge flow | Local Turnstile-shaped page: home page visited first, checkbox clicked, `cf_clearance` kept, `layer: ok` — sync **and** async; the timeout path reports `interstitial_timeout`; wheel-burst scrolling verified |
| Hardening pass | 121 tests (120 pass, 1 skipped, 0 fail); self-check now **32/32**; sannysoft A/B with layers on: **3 runs, 0 fail, 0 warn** (off: 4 failed); worker probe reports `webdriver: false` with the page's cores/memory/language, 3 media devices with 64-hex ids, no leftover globals |

### Known limits

- `navigator.userAgentData` is absent in the headless shell build, so its checks are skipped there (present headful).
- Font spoofing changes `measureText`/`document.fonts.check` visibility only; no font files are installed.
- Canvas noise is ±1 on a few pixels; a hash-only detector still sees per-profile difference, a full pixel diff
  sees a near-identical image.
- `cf_clearance` binding remains advisory: a matching IP/UA does not guarantee acceptance.
- WebRTC filtering is a page-level candidate filter; combine it with `webrtcLeakPrevention` for the native policy.
## 1.1.0 (unreleased) - privacy and diagnostic options on top of cd212bb

Everything below is **opt-in and off by default**. With every new option left off, the arguments passed to
`chromium.launch` / `chromium.launchPersistentContext` are identical to `cd212bb` (verified, see "Verification").
The browser remains the official, unmodified Playwright Chromium (chromium-1255, Chrome for Testing 159.0.8154.6).

### Added

1. **WebRTC leak prevention (`webrtcLeakPrevention` / `webrtc_leak_prevention`)** - `launch`, `launchContext`,
   `launchPersistentContext` (JS) and every `launch*` entry point (Python). Accepts `false` (default), `true` /
   `"disable_non_proxied_udp"`, `"default_public_interface_only"`; anything else raises `TypeError`. Implemented only
   by injecting Chromium's own `--webrtc-ip-handling-policy=<value>` switch internally, the same way the CA-trust
   switch is injected, so raw `args` are still rejected. No JavaScript/WebRTC API is patched.
   - Finding: the spelling `--force-webrtc-ip-handling-policy` is accepted on the command line of Chromium 159 but has
     **no effect** (ICE candidates and STUN traffic were unchanged); the string present in the binary and honored is
     `--webrtc-ip-handling-policy`, so that is what is used.
   - Files: `packages/standard-chromium-local/{webrtc.js,index.js,index.d.ts,package.json}`,
     `python/src/local_chromium/{_webrtc.py,__init__.py}`.
2. **Headful + Xvfb preset** - `headfulPreset()` / `headful_preset()` return `{ headless: false, xvfb: "auto" }`;
   `doctor.sh --network --headful` and `doctor.sh --fingerprint --headful` use it (`--xvfb` is unchanged; `--webrtc`
   was added to `--network` as well). Never enabled automatically and never driven by challenge detection.
   - Files: `packages/standard-chromium-local/{runtime.js,index.js,index.d.ts}`, `linux/network-doctor.mjs`,
     `python/src/local_chromium/{_runtime.py,__init__.py}`.
3. **`cf_clearance` <-> exit IP / User-Agent binding (advisory)** - `ProfileManager` gains
   `recordClearanceBinding` / `getClearanceBinding` / `checkClearanceBinding` / `purgeClearance` (Python:
   `record_clearance_binding`, `get_clearance_binding`, `check_clearance_binding`, `purge_clearance`), stored as
   `clearanceBinding = { exitIp, userAgent, capturedAt }` in profile metadata only when explicitly recorded.
   `launch(name, { onExitChange: "warn" | "purge" | "ignore", exitIp })` defaults to `"ignore"` (unchanged behavior).
   Cloudflare's `cf_clearance` is bound to the client IP and User-Agent it was issued for and must not be reused from a
   different exit.
   - Purge mechanism: offline `DELETE FROM cookies WHERE name IN ('cf_clearance','__cf_bm')` on the profile's
     Chromium Cookies SQLite file (`user-data/Default/Network/Cookies`, and `user-data/Default/Cookies`, which is the
     path Chromium 159 actually used here) with `node:sqlite` (JS, Node >= 22.13, or 22.5+ with
     `--experimental-sqlite`) / stdlib `sqlite3` (Python). Refuses a locked profile (`ProfileLockedError`), is a no-op
     when the profile or store is absent, only touches the `Default` profile, and drops the recorded binding.
   - Files: `packages/standard-chromium-local/{profiles.js,index.d.ts}`, `python/src/local_chromium/{_profiles.py,__init__.py}`.
4. **Read-only fingerprint self-check** - `linux/fingerprint-check.mjs`, shipped in the Linux bundle and reachable as
   `bash doctor.sh --fingerprint [--proxy] [--region] [--geoip] [--ca-cert] [--headful|--xvfb] [--webrtc]`. It reads
   what the browser exposes to web content (`navigator.webdriver/userAgent/platform/languages/hardwareConcurrency/
   deviceMemory/plugins/mimeTypes`, `window.chrome`, `chrome.runtime`, `Notification.permission` vs
   `permissions.query`, `Intl` timezone/locale, `screen.*`, `devicePixelRatio`, WebGL unmasked vendor/renderer,
   `speechSynthesis` voice count) and asserts that `Intl` timezone, `Intl` / `navigator.languages` locale and the
   request `Accept-Language` agree with the region/geoip alignment that was applied. `navigator.webdriver` is reported
   as exposed (`true`) and is never a failure. Exit 0 = all assertions pass, 1 = alignment inconsistency, 2 = usage
   error / could not run.
   - Files: `linux/fingerprint-check.mjs`, `linux/doctor.sh`, `linux/runtime-common.sh`, `scripts/package-linux.py`.
5. **Documentation: "Anti-detection capability & boundaries"** in `linux/README-MUSE.md`,
   `packages/standard-chromium-local/README.md` and `python/README.md`, plus TSDoc in `index.d.ts`. It lists every
   automation/fingerprint surface and states whether this package aligns it, only reports it, offers a Chromium-native
   opt-in, or does not handle it. `CHANGELOG.md` is now included in the Linux ZIP and the release tarballs.

Compat shims (`packages/cloakbrowser-compat`, `python/examples/import_shim/cloakbrowser.py`) re-export the new
additive names; the existing public API shape is unchanged.

### Intentionally NOT implemented

The original request also asked for three anti-detection layers. They were deliberately **not** built:

- **L1 automation-signal concealment** (hiding `navigator.webdriver`, faking `window.chrome`, patching
  `Function.prototype.toString`),
- **L2 per-profile fingerprint spoofing** (Canvas / WebGL / Audio noise, fake renderer or hardware),
- **L3 behavioral humanization and auto-clicking Cloudflare Turnstile**.

Reason: this package is a thin wrapper around the official, unmodified Playwright Chromium. Concealing automation,
spoofing fingerprints, synthesizing human input and clicking, solving or bypassing Cloudflare / Turnstile / CAPTCHA /
WAF challenges would be evading third-party access control, so none of it (nor any third-party solving service) is
included. Raw Chromium `args` are still rejected by `launch`, `launchContext` and `launchPersistentContext`. Under
standard automation `navigator.webdriver` stays `true`, and the package makes no claim of parity with patched-Chromium
tools. See "Anti-detection capability & boundaries" in the READMEs for the per-surface treatment.

### Not run: residential-exit 12-site benchmark

The requested acceptance item "ok >= 10/12 sites on an EqualCDN residential exit" was **not run and no figure is
claimed**: it depends on the concealment/spoofing/Turnstile layers above (not implemented) and no residential exit is
available in this environment. The only network run was `doctor.sh --network --geoip` against the VM's default
**datacenter** egress (AWS us-west-2, exit IP 52.35.86.182, geoip US / America/Los_Angeles), target
`https://example.com/` only: status `ok` (HTTP 200), `allOk: true`, exit code 0. That confirms the pipeline works; it is
not the requested benchmark and says nothing about Cloudflare-protected sites.

### Verification

Environment: Linux x86_64, Node v22.23.4, Playwright 1.65.1 (JS) / 1.65.2 (Python), Chromium 159.0.8154.6.

| Check | Result |
| --- | --- |
| JS unit tests (`npm test`) | 87 tests, 24 suites: 87 pass, 0 fail, 0 skipped (baseline cd212bb: 66) |
| Python unit tests (`python3 -W error -m unittest discover -s python/tests`) | 91 tests OK (baseline: 83) |
| Linux fallback tests (`python3 scripts/test_linux_fallback.py`) | 15 tests OK |
| `bash -n` | 5/5 shell scripts (4 in `linux/`, 1 in `macos/`) |
| `node --check` | 35/35 `.js`/`.mjs` files |
| `python3 -m py_compile` | 25/25 Python files |
| TypeScript check of new `index.d.ts` surface | passes under `tsc --strict` (TypeScript 5) |
| Feature-off parity | `chromium.launch` / `launchPersistentContext` options captured for 15 launches (5 option sets x launch / launchContext / launchPersistentContext) are byte-identical between `cd212bb` and this tree |
| Raw `args` | still rejected: `unsupported option "args"` for all three launchers (unit tests) |

Real Chromium 159 results:

- **WebRTC** (local UDP STUN responder; page on `about:blank`, `proxy: null`): without the option, 2 ICE candidates
  (`host` via mDNS + `srflx`) and 1 STUN packet received; with `disable_non_proxied_udp`, **0 candidates and 0 STUN
  packets**; with `default_public_interface_only`, only the `srflx` candidate (no `host`). Python gives the same
  (1 candidate off, 0 on). Limitation: the check measures ICE/UDP exposure; modern Chromium already obfuscates `host`
  candidates with mDNS, so "no non-proxy local IPv4 in `host` candidates" is not a meaningful discriminator and was not
  used. The `--force-webrtc-ip-handling-policy` spelling had no effect (see above).
- **Fingerprint self-check** (`doctor.sh --fingerprint` from the unpacked ZIP): `--region DE --webrtc` -> exit 0,
  4/4 assertions (`Intl` timezone Europe/Berlin, locale de-DE, `navigator.languages`, `Accept-Language`),
  `navigator.webdriver: true` reported; `--geoip` on the default egress -> exit 0, geoip US / America/Los_Angeles /
  en-US all consistent; local-endpoint geoip (MX) through a SOCKS5 proxy -> consistent with es-MX /
  America/Mexico_City; `--region JP --expect-locale fr-FR` -> exit 1 (inconsistency detected); `--headful` under Xvfb
  -> exit 0 (UA token changes from `HeadlessChrome` to `Chrome`, reported as-is). Observed on this build:
  headless `window.chrome` has only `app`/`csi`/`loadTimes`, `chrome.runtime` is absent, plugins 5 / mimeTypes 2, WebGL
  renderer is SwiftShader, `screen` is 800x600, and the wire `Accept-Language` equals the context locale (e.g. `ja-JP`),
  not the preset's `q`-weighted list.
- **Clearance purge** against a real persisted profile: `cf_clearance` and `__cf_bm` written by Chromium were removed
  and an unrelated cookie survived a relaunch.
- **Bundle smoke** (`package-linux.py` -> unpack): `bash doctor.sh` passed; `bash doctor.sh --fingerprint` exit 0;
  `bash doctor.sh --network --proxy socks5://127.0.0.1:11090 https://example.com/` exit 2 with
  `Proxy unreachable ... ECONNREFUSED`.

### JavaScript-layer limits (documented, not worked around)

- WebRTC protection is Chromium's own IP-handling policy: it limits candidate exposure but does not remove WebRTC.
- Canvas / Audio fingerprints, fonts, GPU strings, hardware values, screen metrics, plugins, `window.chrome` shape and
  `navigator.webdriver` are reported only (or not handled); they reflect the host and the standard automation stack.
- `purgeClearance` needs `node:sqlite` (Node >= 22.13), only edits the `Default` profile and cannot run while the
  profile is locked.
- `cf_clearance` binding is advisory: a matching IP/UA does not guarantee a site will still accept the cookie.