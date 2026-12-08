# Changelog

## Unreleased

### Added — memory-aware concurrency sizing for cloud VMs

Measured the pinned r1255 build to find what a cloud browser costs. **These figures are from Muse's
configuration** — Linux x86_64, Node v24, Debian 12 — which is what these defaults are for: one page
held **~1005 MiB** of process-tree RSS (1004.3 / 1008.8 over two runs), four concurrent browsers
averaged **1030 MiB** each (1026–1032, total 4119 MiB), a second page added ~378 MiB (two pages
~1383 MiB), and launch took 1.6–1.7s. Memory, not startup, is the constraint.

An earlier revision derived the defaults from **macOS arm64 / Node v26.13.1**, where the same build
measured only ~642 MiB for one page and 2541 MiB for four. That is **57% lower** and is the outlier:
sizing a Linux cloud box from it would ask for 5 browsers on a 4 GB machine (5 × 1030 = 5150 MiB) and
take it down with the OOM killer. The Linux measurement replaced it.

Provenance caveat: the Linux figures come from x86_64 binaries under Rosetta 2 translation on an
aarch64 VM, the closest available to Muse's native x86_64 host. Native hardware may differ; the free
memory is read live from the target host and is the part to trust.

- **`recommendMaxConcurrent({ memoryMBPerBrowser, reserveMB, cap, floor })`** (`pool.js`, exported from
  `index.js`) sizes concurrency from free RAM using the Linux-measured per-browser cost (1100 MiB
  default, sitting above the 1030 MiB mean; 512 MiB reserved for the OS and the calling Node process;
  clamped to 1..8).
- **`maxConcurrent: "auto"`** on `createBrowserPool` uses it. The numeric default stays `4` so existing
  callers are unaffected; cloud deployments should opt in.
- **`availableMemoryMB(deps?)`** is exported and dependency-injectable so the arithmetic is testable
  offline on any platform (`platform`/`readLinuxMeminfo`/`readDarwinVmStat`/`freememMB`).
- Sizing deliberately does **not** use `os.freemem()`: it reports ~1.1 GiB free on a 24 GiB Mac because
  it counts cache as used, which would size a desktop down to 1 browser. Linux reads `MemAvailable`
  (what the OOM killer sees) and macOS sums free + inactive + speculative + purgeable from `vm_stat`.
- `linux/README-MUSE.md` gains a cloud-memory sizing section with the measured table and the
  `maxConcurrent: "auto"` recipe.
- **Python parity** (`python/src/local_chromium/_pool.py`): `recommend_max_concurrent()` and
  `available_memory_mb()` are the same algorithm with the same injectable readers, and both
  `BrowserPool` and `AsyncBrowserPool` accept `max_concurrent="auto"`. The numeric default stays `4`.
  A cross-check against injected readings agrees with the JS implementation on every case (including
  the darwin `vm_stat` total of 4375 MiB), so the two SDKs size a given machine identically.

### Fixed — proxy bypass rules and stale test assertions

- **IPv6-mapped loopback in bypass rules** (`proxy.js`): the `<loopback>` rule matched on raw strings
  only (`localhost`, `127.0.0.1`, `::1`, `127.` prefix), so `::ffff:127.0.0.1` fell through and loopback
  traffic could be routed to the upstream proxy. Loopback is now classified by `net.isIP` with the mapped
  address compared to its IPv4 form, and CIDR matching tests the mapped address too.
- **Python launch assertions** (`test_lifecycle.py`, `test_contexts.py`): three tests compared the exact
  kwargs passed to Playwright and predated the SDK's local telemetry-proxy injection, so they failed
  against `proxy={'server': ..., 'bypass': 'localhost,127.0.0.1,::1'}`. They now expect the proxy
  (`proxy=ANY`, plus a bypass-list/loopback-server check on the call-list assertion).

### Fixed — Muse Linux packaging did not build

- **`scripts/package-linux.py`** (`add_sdk`) copied every `files` entry from the SDK manifest and then
  `read_bytes()`'d it. One entry is the directory `cli/`, so the build died with
  `IsADirectoryError: .../standard-chromium-local/cli` and **no Muse ZIP could be produced at all**.
  Directory entries are now expanded recursively (and symlinks rejected). The package now builds:
  `dist/Muse-Local-Chromium-1.3-Linux.zip`, 243 files, with `cli/` contributing 16.
- Corrected provenance in `pool.js`, `_pool.py`, `index.d.ts`, `README-MUSE.md`, `python/README.md` and
  `CHANGELOG.md`: the per-browser cost figures were measured on **macOS arm64 / Node v26.13.1**, and an
  earlier revision claimed they had also been measured on Linux x86_64. They had not been. Muse is a
  **Linux x86_64 cloud computer on Node v24**, so the figures are the order of magnitude and the method,
  not Muse's measurements; the free-memory reading is taken live from the target host and is the part
  to trust.
- `linux/smoke.mjs` now reports a `memoryBudget` block in its acceptance JSON, and fails with an
  actionable message (rather than an OOM crash mid-run) when the host cannot fit the two concurrent
  browsers the isolation check needs.

### Changed — published measured results

- **README** now carries a measured-results section instead of a bare pass/fail count. The old
  "28 of 32 sites pass, the other 4 fail" reads like a 0/4 measure of overall shield capability; the 4
  targets in `bench/blocked-targets.json` are deliberately the hardest samples and `cf-nopecha` is a
  tracked open P1. The section publishes the 12-site Cloudflare battery per exit (Taiwan residential
  12/12, US residential 12/12, and the honest 11/12 retest at HEAD `d4eb5cd` where Product Hunt stayed
  on "Just a moment"), states that exit-IP reputation dominates results on protected sites, and marks
  every figure as a measurement under a stated date/build/exit rather than a guarantee.

### Added

- **`docs/verification/`** — raw records behind the published results: the 12-site battery JSON, the
  fingerprint-coherence log (33/33 assertions), hardest-tier results, and `VERIFICATION.md` naming the
  build, date, and network exit for each figure.

## 1.3.0 — installable CLI, one-command bootstrap, and AI agent layer

The product is now installable without cloning the repo or running `npm install`: every release ships a
Node SEA single-file `lc` for five targets, native installers around it, and a Chromium bootstrap that
downloads and verifies the pinned r1255 build on first use. The same release also carries the source-checkout
one-command installer, the AI agent line protocol (`lc agent`), and CDP/VM attach (`lc connect`), so the code
path, the binary, and the model-facing surface are one product.

### Added — installable CLI and single-file distributions

- **`lc` CLI** (`bin`: `lc`, `chromium-local`) with `launch`, `bench`, `doctor`, `install-browser`,
  `version` and `uninstall`; every command has `--help`, `--json`, non-zero exit codes and a
  copy-pasteable `fix:` line. Global `--json`/`--help`/`--version` work before or after the command.
  `lc bench` forwards to the existing `benchmark-cli.mjs` (child process for the npm channel, in-process
  module for SEA) instead of reimplementing it.
- **Single-file builds** via `scripts/build-dist.mjs`: esbuild bundle → Node v26.14.0 SEA blob → postject,
  for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64` (`.exe`), plus a portable
  `lc-1.3.0.cjs` for Node >= 20. Playwright stays external next to the binary (`lib/lc/node_modules`,
  `LC_LIB_DIR` override) with a clear `Playwright runtime not found` error.
- **Installers**: macOS `.pkg` (pkgbuild/productbuild, `--prefix`, optional Developer ID signing via
  `LC_CODESIGN_IDENTITY` / `LC_INSTALLER_IDENTITY`), Linux `.deb` + `install.sh` + `docker/Dockerfile`,
  Windows `.zip` + `install.ps1`, and a root `package.json` with `bin` for `npx standard-chromium-local`.
  Pure-JS ustar/ar writers make `.tar.gz` and `.deb` without requiring `dpkg-deb` or a Linux host.
- **Chromium bootstrap**: pinned r1255 / 159.0.8154.6 is verified by executing `--version`; missing
  browsers are downloaded on first `launch` after a `cdn.playwright.dev` reachability probe, gated by
  `--yes` / `LC_AUTO_INSTALL=1` and cancellable with `--no-install` / `LC_AUTO_INSTALL=0`. `lc doctor`
  stays read-only unless `--install` is passed. Cache lives under the standard `ms-playwright` root.
- **Uninstall**: `lc uninstall --dry-run` lists only lc-owned paths (binary, r1255 browser directories,
  config/profiles) with sizes; `--yes` removes them, with `--keep-browser` / `--keep-config` opt-outs.
- **Verification and docs**: `scripts/verify-dist.mjs` checks archives, `SHA256SUMS` and `manifest.json`
  (which records executed vs only-built targets); `docs/INSTALL.md`, `RELEASE.md` and the rewritten
  README cover all five channels, proxy env vars, headless servers/containers, signing and troubleshooting.
- **Tests**: 38 test files including CLI argument parsing, five-target artifact mapping, doctor PASS/FAIL
  and fix text, consent-gate behaviour, stable `--json`, uninstall dry-run, and benchmark passthrough;
  heavy operations are injected, so CI needs no network or browser.

### Added — one-command bootstrap, agent protocol, and CDP/VM attach

- **`install.sh` / `install.ps1`**: one command, no arguments, idempotent, re-runnable after a partial
  failure. Layout-agnostic (`root` when a root `package.json` declares `bin`/`workspaces`, otherwise
  `prefix` at `packages/standard-chromium-local`), `--check`, `LC_JSON=1`, `LC_AUTO_INSTALL=0`, respects
  `PLAYWRIGHT_BROWSERS_PATH`.
- **Bootstrap scripts**: `scripts/lib/bootstrap.mjs` (step orchestration + one-object JSON summary),
  `scripts/lib/environment.mjs` (layout/Playwright/Chromium probes), `scripts/verify-install.mjs`
  (five-check self-test), and `scripts/hello.mjs` (offline first command, also reachable as `lc hello`).
- **Agent protocol**: `agent.js` / `agent.d.ts` / `agent-cli.mjs` (JS) and `local_chromium/agent.py`
  (Python) with the same JSON shapes; `lc agent` runs the newline-delimited JSON line protocol, and
  `lc capabilities --json` prints the same manifest. `docs/AGENT.md` and `examples/agents/` document it.
- **CDP/VM attach**: `attach.js` exports `connect`, `connectViaSsh`, `launchDebugBrowser`, exposed as
  `lc connect --cdp <url>` / `lc connect --vm user@host[:port]`; `lc bench` forwards both `--cdp` and `--vm`.
- **Unified entry point**: `lc` now has `launch`, `bench`, `doctor`, `install-browser`, `uninstall`,
  `version`, `agent`, `capabilities`, `connect`, and `hello`; `agent-cli.mjs` stays a thin wrapper for
  callers that already invoke the file path.
- **Tests**: the root `npm test` runs the union — integration's agent/attach/bootstrap suites, packaging's
  CLI suites, and the shared package tests — with no network or browser required.

### Changed

- Version 1.3.0 in the root package, `packages/standard-chromium-local`, `cli/version.js` and
  `python/pyproject.toml`; the build refuses to run when those disagree or when Playwright's bundled
  `browsers.json` drifts from the r1255 pin.
- Python remains SDK-only; the `lc` CLI ships with the JS package/release artifacts.

## 1.2.0 — anti-detection layers on top of 1.1.0

Everything below is **opt-in and off by default**; with every new option off the arguments passed to
`chromium.launch` / `chromium.launchPersistentContext` are unchanged and `navigator.webdriver` stays `true`
(asserted by tests). The binary stays the official, unmodified Playwright Chromium (chromium-1255, Chrome for
Testing 159.0.8154.6); every change is a page init script (`addInitScript`) or a Node-side helper.

### Agent protocol (machine-facing, headless-only)

New `agent.js` / `agent.d.ts` / `agent-cli.mjs` (JS) and `local_chromium/agent.py` (Python) expose one
small JSON protocol for AI-driven scripting, with identical shapes in both languages:

- `open`, `snapshot`, `click`, `fill`, `press`, `select`, `text`, `attr`, `eval` (opt-in), `screenshot`,
  `settle`, `capabilities`, `ping`, `close`.
- Snapshot refs are short (`e1`, `e2`, …), stable inside one document, globally monotonic across
  navigations, and validated by generation. A stale ref returns `STALE_REF` and never reaches the page.
- Headless is the default and the only path unless `LC_ALLOW_HEADFUL=1`; `assertHeadlessSafe()` throws
  `HEADFUL_REFUSED` before a browser is spawned. Linux without `DISPLAY` uses the existing Xvfb helper.
- `snapshot` is capped at 200 nodes / 20,000 serialised bytes, with an explicit `truncated` marker;
  `text` is capped at 8,000 chars and screenshots return a path, never inline bytes.
- `agent-cli.mjs` reads newline-delimited JSON on stdin and writes exactly one JSON object per line on
  stdout (logs on stderr only). `node agent-cli.mjs capabilities --json` prints the manifest, including
  pinned Playwright/Chromium, platform/arch, supported vendors and `bench/blocked-targets.json`.
- `examples/agents/` ships five runnable templates; `docs/AGENT.md` carries the schema, error codes and
  supported platform matrix. No installer, Electron app, tray icon or window management is added.

Verified end-to-end against a live local page with the real headless Chromium:

```text
> {"cmd":"open","url":"http://127.0.0.1:8731/"}
< {"ok":true,"url":"http://127.0.0.1:8731/","status":200,"vendor":"none","challenge":{"kind":"ok","confidence":1,"embedded":false,"evidence":[]}}
> {"cmd":"snapshot"}
< {"ok":true,"url":"http://127.0.0.1:8731/","title":"Agent E2E","truncated":false,"nodes":[{"ref":"e1","role":"heading","name":"Agent E2E page","depth":1},{"ref":"e2","role":"textbox","name":"Your name","depth":1},{"ref":"e3","role":"button","name":"Greet","depth":1},{"ref":"e4","role":"link","name":"Go to second page","depth":1}]}
> {"cmd":"fill","ref":"e2","text":"Ada Lovelace"}
< {"ok":true,"changed":["e2"]}
> {"cmd":"click","ref":"e3"}
< {"ok":true,"changed":["e3"]}
> {"cmd":"click","ref":"e4"}
< {"ok":true,"changed":["e4"]}
> {"cmd":"snapshot"}
< {"ok":true,"url":"http://127.0.0.1:8731/second.html","title":"Second","truncated":false,"nodes":[{"ref":"e5","role":"heading","name":"Second page","depth":1}]}
> {"cmd":"click","ref":"e3"}
< {"ok":false,"error":"STALE_REF","hint":"That ref belonged to an earlier document. Run snapshot() again before acting on it."}
> {"cmd":"close"}
< {"ok":true}
```

Eight lines in, eight JSON lines out; the only stderr line is the `STALE_REF` log.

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

8. **Attach to a browser that is already running (`connect`, `connectContext`, `launchDebugBrowser`,
   `connectViaSsh`)** — first-class CDP attachment for a local desktop browser and a browser inside a VM, so
   stealth / fingerprint can be used against a real session instead of only an SDK-launched Chromium.
   - `connect({cdpEndpoint, stealth, fingerprint, profile, region, geoip, timeout, headless})` accepts a full
     `ws://host:port/devtools/browser/<id>` or a bare `http://host:port` / `ws://host:port` (resolved through
     `/json/version`) and returns a `BrowserContext`-shaped object with `newPage()` and `close()`.
     `stealth` / `fingerprint` are installed with `context.addInitScript(...)` (reusing the same script
     builders), an existing context is reused rather than replaced (cookies and login state survive), and
     `close()` only disconnects the CDP session — it does not close the user's browser or context.
   - `launchDebugBrowser({userDataDir, port?, headless?, executablePath?, args?, startupTimeout?})` starts a
     local Chromium with `--remote-debugging-port` on a dynamically allocated free port, waits for
     `/json/version`, returns `{browser, context, cdpEndpoint, port, close()}`, and kills the child (SIGTERM →
     SIGKILL) when readiness fails or `close()` is called. Attaching to a Chrome the user already started is
     just `connect({cdpEndpoint: "http://127.0.0.1:9222"})`.
   - `connectViaSsh({host, user, port = 22, remotePort = 9222, localPort?, identityFile?, cdpPath?,
     sshBinary?, timeout?})` opens `ssh -N -L localPort:127.0.0.1:remotePort user@host` (with
     `ExitOnForwardFailure=yes`, `BatchMode=yes`, `ConnectTimeout`), waits for the forwarded `/json/version`,
     then attaches. `close()` tears down both CDP and the tunnel; missing `ssh`, auth failure, a taken local
     port and a remote port that never answers all fail fast with clear errors, and the child is always reaped.
   - Benchmark: `benchmark-cli.mjs` gains `--cdp <url>` and `--vm <user@host[:port]>` (SDK mode only; rejected
     with `--proxy` / `--retry-via`), and every snapshot now records `transport: "launch" | "cdp" | "ssh-cdp"`.
   - Python mirror: `connect` / `connect_async`, `launch_debug_browser` / `launch_debug_browser_async`,
     `connect_via_ssh` / `connect_via_ssh_async`, `resolve_cdp_endpoint`, `get_free_port`, and the
     `AttachedContext` / `DebugBrowser` handles, all exported from `local_chromium`.
   - Files: `packages/standard-chromium-local/attach.js`, `identity.js`, `benchmark.js`, `benchmark-cli.mjs`,
     `index.js`, `index.d.ts`, `test/attach.test.mjs`, `test/benchmark.test.mjs`;
     `python/src/local_chromium/_attach.py`, `__init__.py`, `tests/test_attach.py`.
   - Honest limits: attach mode cannot change `navigator.webdriver` when it is produced by the browser's own
     launch flags, binary patches, process command line, TLS/JA3 or HTTP/2 fingerprints, or launch-time locale /
     timezone / viewport / proxy; `addInitScript` only affects navigations after it is installed.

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

### Clearance re-challenge (`clearance-rechallenge`)

The hardest Managed Challenge tier could issue `cf_clearance` and still answer the next document request with
the same interstitial ("Performing security verification" looping until timeout). The cause is the *second*
validation Cloudflare runs after the cookie is set, not the first one, so nothing here retries or brute-forces
the challenge: the flow was changed to stop interrupting it and to report precisely what was rejected.

1. **No navigation cancels the finalisation exchange** — `waitForClearance()` used to `page.goto()` as soon as
   `cf_clearance` showed up, which aborts the challenge platform's in-flight telemetry/token POST while it is
   still finalising. Clearance is now observed passively; the only hand-off allowed is a single `reload()` and
   only when the platform is quiet (`challenge.running !== true`), the page has not changed for
   `HANDOFF_IDLE_MS` (400ms) and the cookie is older than `FINALIZE_GRACE_MS` (2500ms). `visitWithChallenge()`
   likewise replaces its post-click reload with a passive settle read.
2. **Clearance carriage is checked, not assumed** — `describeClearance(cookies, url)` answers whether the
   browser's jar would actually attach the cookie to *this* document request: domain/leading-dot matching,
   path prefix, `Secure` vs an HTTPS target, expiry, and value. `wouldSend: false` names the exact mismatch:
   `no-domain-match`, `path-mismatch`, `secure-context-mismatch`, `expired` (or `absent` when the jar has no
   `cf_clearance` for this origin at all).
3. **Interactions cannot fire blind** — `locateTurnstile()` now separates real controls (`#challenge-stage
   input[type='checkbox']`, the `challenges.cloudflare.com` iframe) from non-interactive containers
   (`.cf-turnstile`, `#turnstile-wrapper`) and reports `interactive: false` for the latter, so the wrapper is
   never clicked. `waitForStableWidget()` additionally requires the widget box to hold still for
   `WIDGET_STABLE_MS` (500ms) *and* `MIN_INTERACTION_DELAY_MS` (1200ms) to have elapsed, and `solveTurnstile()`
   refuses to click at all once the jar already holds a clearance.
4. **New attribution code** — `CLEARANCE_RECHALLENGE_CODE` (`"clearance-rechallenge"`) with attribution layer
   `"clearance"`, produced by `attributeClearanceRechallenge()`. `challengeLayer()` therefore returns
   `"clearance"` instead of lumping this in with `"challenge"`, and `visitWithChallenge()` / `diagnosePage()`
   return a `rechallenge` record whose `primaryCause` distinguishes `challenge-never-completed` (the decisive
   one: the widget never produced its response token, so the issued cookie was never finalised),
   `clearance-not-attached`, `navigation-interrupted-telemetry`, `click-on-non-interactive-widget`,
   `interaction-too-fast`, `page-not-focused`, `clearance-not-finalised`, `clearance-reissued`,
   `new-challenge-chain` and `server-rejected-clearance`. When the challenge never completes, the record also
   separates `widget-not-mounted` — the challenge script loaded but no Turnstile frame exists at all, so there is
   nothing to complete and waiting longer cannot help; that shape is decided by the exit being challenged, not by
   the page — from a widget that mounted and merely stalled. Frame presence is read from the Playwright frame
   tree, because Turnstile mounts its iframe inside a closed shadow root that the page's own DOM walk cannot see.
   The record also carries `validated` — the observed
   `_cf_chl_opt` snapshot (`cType`, `cvId`, `cRay`, `cNounce`, `cITime`, `stage`), Turnstile response token
   length, response `cf-mitigated` / `cf-ray` headers, interaction timing and the cookie's own attributes — so a
   re-challenge can be told apart from a stale cookie or a wrong-domain write without guessing.
5. **Two rules that had to be right for the attribution to mean anything** — a real site keeps loading
   `turnstile/v0/api.js` on its *own* pages (nowsecure.nl does), so the HTML heuristic calls it "interstitial".
   `looksLikeChallengeScreen()` now decides what a challenge screen is by title, shared by `looksCleared()` and
   the attribution, and `visitWithChallenge()` reports `interstitialFalsePositive` instead of blaming the
   clearance for that. And a challenge that never renders a control is *not* a challenge with nothing to do:
   `solveTurnstile()` used to return immediately on "not found", which abandoned auto-resolving Managed
   Challenges half-way; it now keeps observing passively for the rest of the budget.
6. **Read-only probe** — `CHALLENGE_STATE_SOURCE` / `readChallengeState()` collect the above with no clicks, no
   focus changes and no navigation.
   - Files: `packages/standard-chromium-local/clearance.js`, `behavior.js`, `challenge.js`, `diagnostics.js`,
     `python/src/local_chromium/_clearance.py`, `_behavior.py`, `_challenge.py`, `_diagnostics.py`.

### Cross-shield identification and a reproducible benchmark

Everything above is Cloudflare-specific because Cloudflare was the original target. This section generalises
the detector and adds the evidence needed to say, per vendor, whether a site can be automated through.

1. **Vendor classifier (`shields.js`)** — `classifyShield({status, headers, cookies, title, text, html})`
   returns `{vendor, kind, confidence, embedded, evidence, retryable, status}` and covers Cloudflare, DataDome,
   Akamai Bot Manager, Kasada, PerimeterX/HUMAN, Imperva/Incapsula, AWS WAF, Sucuri and F5 BIG-IP. It is pure
   data in / data out, so the same rules run in JS and Python and the same fixtures assert both.
   - Three rules were needed to make it correct, each found by running it against live sites:
     - **A vendor on the wire is not the vendor in front.** Hermès serves `cf-ray` and `__cf_bm` because
       Cloudflare is its CDN, but the shield that decides the verdict is DataDome (`datadome` cookie). Cloudflare
       is therefore only reported when no real bot-management vendor matches.
     - **Phrase markers must be matched against visible text, not raw HTML.** Discord Status and Walmart were
       classified as challenges because their own scripts contain the words "captcha" / "verify". `kind` now
       reads title + `innerText`; the raw HTML is only used for structural markers (`id="challenge-stage"`,
       `px-captcha`, `_Incapsula_Resource`, ...).
     - **Block wording needs an error status.** Ordinary pages say "access denied" in their own copy, so
       `block` requires `status >= 400`. Akamai's "Access Denied" + `Reference #` is a block (not retryable);
       a 429 is a bare rate limit.
2. **Settlement for non-Cloudflare shields (`shield-wait.js`)** — `settleShield(page)` waits for a challenge
   to clear and interacts only when the vendor actually shows a control, and only after the passive wait has had
   a chance (interaction is additive). Per vendor:
   - **Cloudflare** — locate the Turnstile control (`#challenge-stage`/`#cf-challenge-running` checkbox,
     `div[role=checkbox]`, `iframe[src*=challenges.cloudflare.com]`, else `#challenge-stage`), move to it and
     click once (the iframe's checkbox sits ~30px in from its left edge). The whole wait also gets continuous
     mouse-move entropy across the viewport, because Cloudflare scores pointer activity.
   - **PerimeterX** — humanised press-and-hold, widened to find the control in layouts where `#px-captcha`'s
     iframe is `display:none`: `[aria-label*="Press & Hold" i]`, `[id*="px-captcha-wrapper"]`, a large
     "Hold" hit area, and the wrapper's non-zero bounding box even when the node reads as hidden. A slider
     handle inside the `px-captcha` container then gets a drag.
   - **DataDome** — detect the slider puzzle (`iframe#captcha-delivery`, `#captcha__puzzle`, `.slider`,
     `[class*=slider]`) and drag the handle with easing plus vertical jitter, targeting the track's right
     edge minus the handle width; otherwise a small scroll.
   - **Imperva** — scroll; others — a pointer nudge.
   `actionsForShield(verdict, {html})` returns the per-vendor plan (`cloudflare → ["click","nudge"]`,
   `perimeterx → ["hold","drag"]`, `datadome → ["drag","scroll"]` when a slider marker is present else
   `["scroll"]`), and the new primitives `clickPoint`, `sliderDragPath`, `dragSlider`, `entropyPlan` and
   `mouseEntropy` are exported. All of it is mirrored in `python/src/local_chromium/_shield_wait.py`.
3. **Benchmark (`benchmark.js`, `benchmark-targets.js`, `benchmark-cli.mjs`)** — 28 landing pages for the
   eight shields plus two unshielded controls, one round by default: one visit per target (一个页面只访问一次)
   because a target that cannot pass its single attempt is recorded as blocked rather than retried, which keeps
   the run fast (a single Cloudflare run can swing from 0/5 to 3/3 within minutes, so `--rounds N` remains
   available when stability data is wanted), judged by `classifyShield` and by the site's own content. Labels
   are retagged to the measured truth and every snapshot records `observedVendor`, so a label that drifts
   from the live vendor is reported as `vendorDrift` instead of silently bucketing the target. Results are a
   JSON snapshot with per-vendor
   totals, `permanentlyBlocked()` lists never-passed targets with the observed shape, and `diffSnapshots()`
   reports a per-target regression so the CLI can gate on `--baseline`. Run `node benchmark-cli.mjs --mode stock`
   for a stock-Playwright control, `--no-settle` for the raw first look, `--proxy` for a specific primary exit.
4. **Egress rescue (`--retry-via`)** — `runBenchmark({ createRetryPage })` re-runs an attempt once through a
   fallback exit when the outcome looks like the exit is the problem (`isEgressSuspect`: `rate-limit`, a
   navigation error, or — for eligible targets — a 403/429 `block` or an unsettled `challenge`). Each attempt
   carries `egressUsed` and an `egressAttempts` trail (`{egress, passed, kind, status, navigationError}`), the
   printed table shows the winning exit, and a transport drop on the fallback (`ERR_ABORTED` / premature EOF
   from the proxy) is retried once more instead of being recorded as a site verdict. Eligibility is the
   documented blocked list plus `fallbackEgress: true` on a target, so trimming the list does not silently turn
   the retry off.
5. **`classifyPageObservation().shield`** — the existing diagnostics result now also carries the shield verdict,
   so `diagnosePage()` reports which vendor handled the response alongside the Cloudflare-centric status.
6. **Shared fixtures** — `test/fixtures/shield-cases.json` is asserted by both `test/shields.test.mjs` and
   `python/tests/test_shields.py`, so the two SDKs cannot drift.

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
- `_clearance.py` mirrors `clearance.js` field for field (`describe_clearance`, `attribute_clearance_rechallenge`,
  `challenge_stage_of`, `read_challenge_state` sync + async) and the page probe is vendored from the JS source as
  `_page_scripts/challenge_state.js`, so the attribution rules cannot drift between the two SDKs.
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
- Python and JS expose the same options and run the same patches; the doctor scripts still
  check the same browser for Python users.

### Fixed

- **`stealth: { plugins: false }` threw instead of turning the layer off.** The options table documents
  `plugins` as either a name list or `false`, and every consumer guards the layer with
  `settings.plugins !== false`, but `resolveStealthOption` only accepted a non-empty array and never wrote
  `settings.plugins`, so the guard had nothing to compare against. `false` is now accepted and stored;
  a non-array, non-`false` value still throws. Fixed in both SDKs.

### Verification

Environment: macOS arm64, Node v26.13.1, Playwright 1.65.1, Chromium 159.0.8154.6.

| Check | Result |
| --- | --- |
| JS unit tests (`npm test`) | **256 tests, 62 suites: 255 pass, 0 fail, 1 skipped** (Xvfb is Linux-only), baseline 1.1.0 was 87 with 1 environmental failure |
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
| Clearance re-challenge pass | JS `node --test test/`: **175 tests, 174 pass, 0 fail, 1 skipped** (Xvfb is Linux-only) — 35 of them new plus the widget-mount case below; Python: **130 tests, 0 failures, 2 skipped**; `fingerprint-check` against real Chromium: 10 pass, 1 skipped, no inconsistency |
| Clearance flow (real Chromium, local Turnstile-shaped page) | interstitial → checkbox located as a real control (`kind: "checkbox"`, `interactive: true`) → one humanised click after the 1200ms/500ms stability gates → `cf_clearance` → **passive settle, no competing navigation** → `cleared: true`, `layer: ok`, `rechallenge: null` |
| Wrapper is not a control | `.cf-turnstile` / `#turnstile-wrapper` resolve to `interactive: false`, `kind: "container"` and are never clicked; once the jar holds a clearance, no click is attempted at all |
| Re-challenge attribution | a clearance that is not carried (`no-domain-match`, `path-mismatch`, `secure-context-mismatch`, `expired`) reports `code: "clearance-rechallenge"`, `attribution: "clearance"`, `layer: "clearance"` and the matching `primaryCause`; the record lists the `_cf_chl_opt` snapshot, token length, `cf-mitigated`/`cf-ray` and cookie attributes |
| Live `nopecha.com/demo/cloudflare` (the reported case, headless + stealth + fingerprint, 3 rounds) | 1/3 cleared (`layer: ok`); the other 2 returned the independent code with `primaryCause: "challenge-never-completed"` — `cf_clearance` **was attached** to the document request, `cf-mitigated: challenge`, `cf-ray` rotated, **Turnstile token length 0**, and **0 forced navigations / 0 in-page reloads**: the widget never finished and the site reloaded itself, so the clearance was never finalised. No retry or brute force is performed. |
| `nopecha.com/demo/cloudflare`, stock Playwright vs. stealth (SOCKS5 exit `167.253.96.249`, headful, 3 rounds each) | **identical**: stock 0/3 and stealth 0/3. Inside the widget frame both report the same shape — `document.body.children.length === 0`, no `input[type=checkbox]`, `cf-turnstile-response` length 0. A real mouse click at the frame's measured centre changed nothing. So the stall on this exit is the exit being challenged, not a defect the stealth layers introduce. |
| Widget-frame probe against a clearing site | `turnstileMounted` is read from the Playwright frame tree (the widget iframe lives in a closed shadow root, so `document.querySelectorAll('iframe')` and `window.length` both report 0 there). On `nowsecure.nl` it reports `true` with 2 frames and the flow still clears (`cleared: true`, `layer: ok`, 14.3s); on `nopecha.com` it also reports `true` with 1 frame, so the new cause correctly stays silent there and does not claim the widget is missing. |
| Residential exits, `nopecha.com` (headful, interleaved stock vs. SDK, 5 rounds each on `17023` = HKBN AS9269) | **effectively tied and both poor**: stock 1/5, SDK 0/5. An earlier non-interleaved run showed stock 3/3 vs. stealth 0/3, but that did not reproduce once the two modes alternated inside the same time window — the challenge verdict on this exit swings by the minute, so single-mode batches overstate any difference. Conclusion: `nopecha`'s Managed Challenge on a residential exit is dominated by per-session luck, not by the stealth layers. |
| Residential exits, cross-site (headful, 2 rounds each) | `datadome-hermes` 1/2 stock, 2/2 SDK; `datadome-vinted`, `cf-ticketmaster`, `kasada-nike`, `cf-sneakernews` tied; `akamai-walmart` had one SDK `ERR` (bridge socket hang up to `crt.rootg2.amazontrust.com`, a CRL fetch, not a block). No site where the SDK lost to stock. |
| Exit inventory | `17001` = Carolina Digital Phone AS26407 (US/NC, `proxy:false hosting:false`), `17023` = HKBN AS9269 (HK, residential), `17024`/`17025` both resolve to AS2914 NTT and are flagged `proxy:true`, so they are not usable as residential evidence. |
| Live `nopecha` clearance carriage (decisive probe) | after clearance was issued, an explicit document request carrying the 440-char cookie returned `403` + `cf-mitigated: challenge`; the cookie value was **not** reissued and the UA was identical across every reload (1 value for both `navigator.userAgent` and request UA) — the failure is the unfinalised token, not carriage or identity drift |
| Live `nowsecure.nl` (baseline, 2 rounds) | `cleared: true`, `layer: ok` — and now correctly labelled `interstitialFalsePositive: true` instead of being reported as a re-challenge |
| Feature-off parity | every new path is read-only or gated on a detected challenge: with no challenge, no probe runs and no navigation is added, so 1.1 behaviour is unchanged |
| HTML-heuristic false positive | a local site that loads the challenge script on its own page is `cleared: true`, `layer: ok`, `rechallenge: null` with the real browser; a non-challenge title makes `attributeClearanceRechallenge()` return `null` |
| Cross-shield classifier (unit + shared fixtures) | 17 JS assertions and 21 Python assertions on `test/fixtures/shield-cases.json`, byte-for-byte agreement between the two SDKs; junk inputs (`undefined`, `null`, `{headers:null}`, `{cookies:5}`, `{html:42}`, `{status:NaN}`) never throw |
| Cross-shield classifier (live) | three rule fixes were found only by running it: Hermès serves `cf-ray` + `__cf_bm` **and** `datadome`, and the verdict now names DataDome; Discord Status (200, 1375 chars) and Walmart (200, 4000 chars) are no longer "challenges" just because their scripts contain "captcha"; Akamai's `Access Denied` + `Reference #` is a `block`, not a retryable challenge |
| Cross-shield benchmark, 1 round, macOS direct + `--retry-via` residential (`bench/baseline.json`) | **28/32 targets solvable, 28/32 attempts (88%)** — Cloudflare 3/5 (3/5), DataDome 3/3 (3/3), Akamai 6/6 (6/6), Kasada 3/4 (3/4), PerimeterX 2/3 (2/3), Imperva 3/3 (3/3), AWS WAF 2/2 (2/2), Sucuri 2/2 (2/2), F5 BIG-IP 2/2 (2/2), unshielded controls 2/2 (2/2); every passing target passed its single visit, and `vendorDrift` is empty (all 32 labels agree with the measurement) |
| Sucuri and F5 BIG-IP now have live targets | the classifier named nine vendors while only seven had benchmark sites, so the claim rested on synthetic fixtures for two of them. Added `su-sucuri` (sucuri.net) and `su-themehigh` (themehigh.com), both 200 with `x-sucuri-id`/`x-sucuri-cache` and `server: Sucuri/Cloudproxy`, and `f5-purdue` (purdue.edu) plus `f5-census` (census.gov), which set the ASM sensor pair (`TS01*` + `BIGipServer`, `TSPD_101` on purdue). The F5 pair is not just persistence cookies: appending `?x=%00` returns the ASM rejection page `The requested URL was rejected`, so the classification reflects a site that actually gates traffic |
| Target retagging (2026-12-05) | the per-vendor table used to bucket by the hand-written `vendor` label while the classifier only observed once, so 5 of 28 disagreed. Each target was loaded 3x and re-labelled from structural evidence (request paths, globals, vendor cookies/headers): `ak-asos` kasada→**akamai** (`x-akamai-transformed` + `_abck`/`ak_bmsc`/`bm_sz`, no Kasada trace); `ks-footlocker` datadome→**kasada** (`/149e9513-.../p.js` + `window.KPSDK`); `ks-twitch` aws-waf→**kasada** (`k.twitchcdn.net/149e9513-.../p.js` + `window.KPSDK` + `KP_UIDz-ssn`); `aws-imdb` imperva→**aws-waf** (`aws-waf-token` + `awswaf.com`, no Incapsula marker); `none-discord-status` cloudflare→**none** (200, `server: AtlassianEdge`, no shield marker). `ak-nike` keeps both Akamai cookies and an `api.nike.com` Kasada script and stays Akamai; `ak-adobe` is recognised from `akamai-grn`/`akamai-cache-status` headers even though it sets no `_abck` |
| Kasada signature tightened | strong evidence now requires a structural signal — an `x-kpsdk`/`x-kasada`/`x-kpsdk-ct`/`x-kpsdk-cd` header, an `x-kpsdk-ct`/`x-kpsdk-cd` HTML marker, or the `149e9513-01fa-4fb0-aad4-566afd725d1b` script path / `kasada-config.js` (matched in HTML **and** subresource request URLs, so twitch's request-only signal counts). A bare `KP_UIDz` cookie drops to weight 1 (0.55 confidence alone, below a competing Akamai 4-signal score) and bare `kpsdk` text is weak. Shared fixtures add: lone `KP_UIDz` loses to Akamai, the script path wins, `kasada-config.js` wins, a request-path-only signal wins, and a bare `kpsdk` substring is only `embedded`. `ks-ticketmaster`/`ks-chewy`/`ks-footlocker`/`ks-twitch` still classify kasada and `aws-hypebeast`/`aws-imdb` still classify aws-waf |
| Label-drift visibility | `runBenchmark()` records `observedVendor` (the dominant classifier verdict across a target's attempts) and `summarize()` returns `vendorDrift`; `formatSnapshotTable()` adds a `seen` column with a `!` marker plus a `WARNING: label/observation drift` block. Covered by pure unit tests (no browser) |
| Imperva coverage (was 1 sample, now 3) | `im-imperva` (imperva.com), `im-experian` (experian.com), `im-epson` (epson.com) each 1/1, all HTTP 200 with real body text, proven by `x-iinfo` + `x-cdn: Imperva` headers, `incap_ses_*` / `visid_incap_*` / `nlbi_*` cookies and the `_Incapsula_Resource` sensor script. IMDb moved out to AWS WAF: it answers 202 + `aws-waf-token`/`awswaf.com` and carries no Incapsula marker |
| Imperva marker bug (fixed) | `_Incapsula_Resource` is the sensor *script* every Imperva page loads, so it was wrongly a `challenge` marker and classified three healthy 200 pages (imperva/experian/epson) as challenges. The interstitial loads it as an **iframe** and says `Incapsula incident ID`; the classifier now matches `<iframe … _Incapsula_Resource` and `incapsula incident`, so healthy pages are `ok` and interstitials stay `challenge`. Mirrored in `_shields.py` and covered by two new shared fixtures |
| Cross-shield benchmark, default rounds | the default is **one round**: one visit per target (一个页面只访问一次), because a target that cannot pass its single attempt is recorded as blocked rather than retried — the run stays fast (过不了就算了). Shield verdicts still swing (`nopecha` has moved 0/5 → 3/3 within minutes on one exit), so `--rounds N` remains available when stability data is wanted; the diff is per target rather than one average |
| Settlement actually helping | `cf-nowsecure` went 0/1 → 1/1 once `settleShield` was allowed to wait; `px-zillow` and `dd-etsy` were unchanged, which is what produced the `control-not-rendered` / `captcha-required` reasons instead of a vague failure |
| Interactive settlement (before → after) | `ks-ticketmaster`, `cf-sneakernews`, `dd-etsy`, `px-fiverr` all 0/2 → 2/2, `dd-footlocker` 0/2 → 2/2 and `ak-staples` 0/2 → 2/2 with the residential retry (measured; see the egress rows below). The Cloudflare click+nudge and pointer entropy did not rescue `cf-nopecha` (still 0/2) which is the expected behaviour from the earlier 0/5-vs-0/5 probe |
| Egress retry, measured (residential `socks5h://127.0.0.1:17001`, exit `208.53.22.21`) | footlocker: direct `ERR_CONNECTION_CLOSED` → residential 200 (2/2); staples: direct 403 Akamai `Access Denied` → residential 200 (2/2, one attempt retried after a proxy `ERR_ABORTED`); ticketmaster: direct 403 Kasada empty body → residential 200 (2/2); sneakernews: direct 403 Cloudflare "Just a moment..." → residential 200 (2/2); etsy: direct 403 DataDome empty body → residential 200 (2/2) |
| Documented-impossible list (`bench/blocked-targets.json`) | 4 targets, each **observed on both exits in the same run** with `egressChecked: "direct+residential"` and `lastChecked`: `cf-nopecha` and `cf-upwork` `challenge-never-completes` (403 + challenge script, no interactive control, residential the same), `ks-chewy` `rate-limit` (429 empty body on both exits), `px-zillow` `control-not-rendered` (hold+drag fire, control never becomes interactive on either exit) |
| Python parity | `test_shields.py` / `test_shield_wait.py` cover actions per vendor (including the DataDome slider branch), drag path geometry + target, press-and-hold emitting move→down→up, click-before-release, and Cloudflare pointer entropy, sync **and** async; full Python suite **169 pass / 0 fail / 2 skipped** |
| Regression suites | JS: 273 tests, 272 pass / 0 fail / 1 skipped (Xvfb is Linux-only), including the `shield-wait` action/drag/entropy cases, the Imperva fixtures, the new Kasada tightening fixtures and `vendorDrift`; Python: 169 pass / 0 fail / 2 skipped |

### Known limits

- `navigator.userAgentData` is absent in the headless shell build, so its checks are skipped there (present headful).
- Font spoofing changes `measureText`/`document.fonts.check` visibility only; no font files are installed.
- Canvas noise is ±1 on a few pixels; a hash-only detector still sees per-profile difference, a full pixel diff
  sees a near-identical image.
- `cf_clearance` binding remains advisory: a matching IP/UA does not guarantee acceptance.
- On the reported `nopecha.com/demo/cloudflare` case the remaining failure is **not** the widget failing to
  appear. Measured with the frame-tree locator: the widget is mounted inside a **closed shadow root**, is
  reachable through `page.frames()`, is clicked successfully and reports `Verification successful. Waiting for
  nopecha.com to respond` — and the origin still never answers. Clearance state is inconsistent between runs
  (a frame-tree run did set `cf_clearance` and still ended on a 403), so obtaining a clearance cookie is not
  the blocker. This build reports which discovery path found the widget (`via: light-dom | frame-tree |
  cdp-pierce`), but it does not `eval()` challenge platform code, install paid/alternate solvers or retry to
  force an unfinished token through. Earlier entries in this file that describe this target as
  `challenge-never-completes` / "no interactive control" are superseded by this measurement.
- The 12-site residential-exit benchmark was **not** re-run here (no US residential exit in this environment);
  the local Turnstile-shaped page, the live `nowsecure.nl` baseline and the unit/behaviour suites stand in for
  it. Re-run it on the acceptance box before shipping, twice in a row.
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