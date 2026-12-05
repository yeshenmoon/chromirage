# Agent Protocol (`docs/AGENT.md`)

This document is the contract between this toolkit and an AI agent. It is written for a model that
reads JSON, not for a person clicking buttons.

## What this layer is — and what it is not

**It is** a headless, script-driven Chromium helper: a small JSON protocol over the existing shield
classification and settlement code, exposed identically by JavaScript (`standard-chromium-local/agent`)
and Python (`local_chromium.agent`). An agent opens one page, reads a capped tree with short refs,
acts on a ref, optionally waits out a shield, and gets one JSON object back for every command.

**It is not** a desktop application. There is no Electron shell, no tray icon, no window manager, no
GUI installer wizard, and no UI to click. There is no private-browsing window for a human, no tab
strip, no download shelf, no PDF viewer. A visible browser is considered a bug: the default path is
headless everywhere, and headful is refused unless the operator sets `LC_ALLOW_HEADFUL=1`. The target
user is a model with a shell, not a person at a desk.

## Supported matrix

| Environment | Status | Notes |
| --- | --- | --- |
| macOS (Intel/Apple Silicon) | supported | local desktop, no window |
| Linux x64/arm64 | supported | server, CI, container; explicit `DISPLAY` not required |
| Windows x64 | supported | paths built with `node:path`; no shell-only constructs |
| VM over SSH | supported | nothing reads `DISPLAY` unless headful was explicitly allowed |
| Container | supported | headless Chromium only; no X server needed |
| Headful desktop | opt-in only | `LC_ALLOW_HEADFUL=1`; on Linux without `DISPLAY` uses Xvfb |

The JS side uses `os.platform()`, `os.arch()`, `path.join()` and `node:tmpdir()`. The Python side
uses `sys.platform`, `os.path` and `tempfile`. Nothing assumes a macOS bundle layout.

### How it ships

The agent layer is part of the single `lc` product, not a separate installer:

- npm / npx: `standard-chromium-local` publishes `agent.js`, `agent.d.ts`, `agent-cli.mjs` and the
  `cli/` tree (`files` + `exports["./agent"]`); `lc agent` and `lc capabilities` are subcommands of the
  same binary documented in [docs/INSTALL.md](INSTALL.md).
- pip: the `python/` tree is a normal flit project named `local-chromium`
  (`pip install ./python`) and exports `local_chromium.agent`.
- Single-file releases embed the same modules; `lc agent` runs the protocol in-process.

Both channels ship the same protocol version (`protocol: 1`).

## JavaScript quick start

```js
import { createAgentSession } from "standard-chromium-local/agent";

const session = createAgentSession(); // headless: true by default
try {
  console.log(await session.open("https://example.com/"));
  const tree = await session.snapshot();
  const link = tree.nodes.find(node => node.role === "link");
  console.log(await session.click(link.ref));
  console.log(await session.text());
  console.log(await session.screenshot({ fullPage: true }));
} finally {
  await session.close();
}
```

## Python quick start

```python
from local_chromium import create_agent_session

session = create_agent_session()  # headless by default
try:
    print(session.open("https://example.com/"))
    tree = session.snapshot()
    link = next(node for node in tree["nodes"] if node["role"] == "link")
    print(session.click(link["ref"]))
    print(session.text())
    print(session.screenshot(full_page=True))
finally:
    session.close()
```

The Python dict keys are byte-for-byte the same as the JavaScript JSON keys. Only the calling
convention is Pythonic (`snapshot()`, `screenshot(full_page=True)`); the wire protocol is shared.

## Line protocol (`lc agent`)

`lc agent` is the supported entry point. `packages/standard-chromium-local/agent-cli.mjs` is the
reference implementation it mounts; the file stays runnable for callers that already invoke it
directly, and both paths share one loop (`runAgentCli`) — there is no second protocol.

From a source checkout, `lc` is **not** on PATH: use `npx lc agent` (or `npm run -s lc -- agent`).
The commands below show the installed-channel form; swap the prefix the same way for the others.

```sh
lc agent
lc capabilities --json
lc agent --headful   # only with LC_ALLOW_HEADFUL=1

# equivalent, for scripts pinned to the file path:
node packages/standard-chromium-local/agent-cli.mjs
node packages/standard-chromium-local/agent-cli.mjs capabilities --json
```

Rules that never change:

1. One JSON object per **input line** → exactly one JSON object per **output line**, in order.
2. stdout carries responses only. Logs, warnings and error hints also go to stderr. Nothing else is
   ever printed to stdout, not even a banner.
3. A malformed line, unknown command or bad ref returns `{"ok":false,"error":"<CODE>","hint":"..."}`.
   A stack trace is never written to stdout.
4. Blank input lines count as commands and receive a `BAD_JSON` reply.
5. The process exits only after stdin closes or a `close` command; the session is closed on exit.

Example session (the actual output of a live run is in `CHANGELOG.md` and the branch report):

```text
{"cmd":"open","url":"https://example.com/"}
{"cmd":"snapshot"}
{"cmd":"click","ref":"e4"}
{"cmd":"close"}
```

## Command schema

Every command is one JSON object with a `cmd` field. Responses are one JSON object. All keys are
camelCase in both languages.

| `cmd` | Arguments | Success response | Description |
| --- | --- | --- | --- |
| `open` | `url: string` | `{ok, url, status, vendor, challenge}` | Navigate the single page; classify the shield with `classifyShield`. |
| `snapshot` | — | `{ok, url, title, truncated, nodes}` | Compact accessibility tree; `nodes[i] = {ref, role, name, value?, depth?}`. |
| `click` | `ref: string` | `{ok, changed: [ref]}` | Click the element the ref points at. |
| `fill` | `ref, text: string` | `{ok, changed: [ref]}` | Set a text field, dispatch `input` + `change`. |
| `press` | `ref, key: string` | `{ok, changed: [ref]}` | Focus the ref and send a Playwright key name. |
| `select` | `ref, value: string` | `{ok, changed: [ref]}` | Choose an `<option>` by value or visible text. |
| `text` | `ref?: string` | `{ok, text, truncated}` | Page or element text; capped at 8,000 chars. |
| `attr` | `ref, name: string` | `{ok, value}` | One attribute (`null` when absent). |
| `eval` | `fn: string` | `{ok, value, truncated?}` | Page function; **disabled** unless `LC_ALLOW_EVAL=1`. |
| `screenshot` | `fullPage?: boolean` | `{ok, path}` | PNG written to a temp dir; never inlined. |
| `settle` | `target?: string, timeoutMs?: number` | `{ok, vendor, passed, waitedMs, reason}` | Run `settleShield` once on the current page. |
| `capabilities` | — | manifest | Vendors, commands, pinned browser, limits, blocked targets. |
| `ping` | — | `{ok, pong: true}` | Liveness. |
| `close` | — | `{ok}` | Close page + context; idempotent. |

`open.challenge` is `{kind, confidence, embedded, evidence}`. `kind` is one of `ok`, `challenge`,
`block`, `rate-limit`.

## Error codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `BAD_JSON` | A line was not JSON. | Send one JSON object per line. |
| `BAD_MESSAGE` | JSON was not an object (array/string/number). | Wrap it in `{...}`. |
| `UNKNOWN_COMMAND` | `cmd` missing or unknown. | Use the table above. |
| `BAD_ARGUMENT` | A required argument is missing/typed wrong. | Fix the field named in `hint`. |
| `BAD_REF` | A ref did not match `e1`, `e2`, … | Take a ref from `snapshot()`. |
| `UNKNOWN_REF` | No such ref was ever issued in this session. | Re-run `snapshot()`. |
| `STALE_REF` | The ref belonged to an earlier document. | Re-run `snapshot()`; never reuse the old ref. |
| `NAVIGATION_FAILED` | `goto` failed (DNS, proxy, refused). | Check URL/network; retry. |
| `LAUNCH_FAILED` | Context/page could not be created. | Check the browser install and proxy. |
| `ACTION_FAILED` | The page threw during click/fill/press/select. | Re-snapshot; the element may be covered. |
| `OPTION_NOT_FOUND` | No `<option>` matched the value/text. | Re-snapshot, use the option's value. |
| `NOT_A_SELECT` | `select` was used on a non-`<select>`. | Use `click` for custom dropdowns. |
| `EVAL_DISABLED` | `eval` without opt-in. | Set `LC_ALLOW_EVAL=1` only if you accept page execution. |
| `EVAL_FAILED` | Page function threw or CSP refused. | Try a smaller function; do not rely on `eval`. |
| `EVAL_RESULT_NOT_SERIALISABLE` | Return value had cycles/functions. | Return plain JSON. |
| `SNAPSHOT_FAILED` | Page could not be read (detached/navigating). | Re-run `open()` / `snapshot()`. |
| `TEXT_FAILED`, `ATTR_FAILED`, `SCREENSHOT_FAILED`, `SETTLE_FAILED`, `PRESS_FAILED` | The specific operation failed. | See `hint`; usually retry after a snapshot. |
| `SESSION_CLOSED` | An operation after `close`. | Create a new session. |
| `CLOSE_FAILED` | The browser reported an error while closing. | Safe to ignore after exit; resources are gone. |
| `INTERNAL` | Unexpected exception, already logged to stderr. | Retry once, then reopen. |

Setup errors are thrown, not returned: `HEADFUL_REFUSED`, `BAD_ARGUMENT` at construction time,
`NO_SESSION` when the line protocol has no session. They never reach stdout in protocol mode.

## Refs and why a stale ref cannot click the wrong thing

The snapshot assigns `e1`, `e2`, … in document order. The session keeps two maps:

- `refByElement: "generation:elementId" → ref` — stable inside one document, so two snapshots of the
  same page return the same refs.
- `issuedRefs: ref → generation` — the ref is **never reused**, even after navigation.

A snapshot returns `e1..e200`; after a navigation, the next refs continue at `e201`, not `e1`. A ref
is validated three ways before any page script runs:

1. It matches `^e\d+$` (`BAD_REF` otherwise).
2. It exists in `issuedRefs` (`UNKNOWN_REF` otherwise).
3. Its recorded generation equals the current generation (`STALE_REF` otherwise).

The page additionally keeps `window.__lcAgentState.refs`, only populated for the current document;
if the element vanished or the window was replaced, the page script returns `missing`/`detached`, which
the session also reports as `STALE_REF`/`UNKNOWN_REF`. Because refs are never reissued, there is no
window in which `e3` points at a different element: it either is the original element or it fails.

Both implementations also compare a page-side document token (`/*lc:token*/`) before touching a ref,
so a document swap is noticed even if the navigation event has not been delivered yet. The token is
created lazily by the page script and lives only in that document; a new document necessarily has a
different token. If an action triggers a navigation that has not committed yet, a second click can
still run against the old document (it is still the current document), but it can never resolve a
ref against the new one. After a navigation commits, the ref answers `STALE_REF`; re-run `snapshot()`.

## Caps, and why these numbers

| Cap | Value | Reason |
| --- | --- | --- |
| `snapshot` nodes | 200 | Enough for a form or article index; beyond that a model rarely acts on the tail. |
| `snapshot` serialised bytes | 20,000 | Fits comfortably in a model context without crowding out instructions; measured on the exact wire JSON, so the guarantee is real. |
| Extracted page nodes | 4,000 | Page-side guard so a hostile/huge DOM cannot stall the evaluate call. |
| `text` chars | 8,000 | About two screens of prose; `truncated: true` tells the model to narrow the ref. |
| `eval` bytes | 8,000 | `eval` is a debugging escape hatch, not a data channel. |
| Field chars | 120 | Names/values are labels; long ones are noise. |
| Ref memory | 5,000 | Bounded stale-ref table; after that the oldest refs answer `UNKNOWN_REF` (still a clean error). |

`truncated: true` is always explicit. The snapshot builder measures `JSON.stringify(result)` before
adding each node and stops before the 20,000-byte budget, so a model can trust that a `truncated:
false` payload is complete.

## Headless guarantee

- `headless` defaults to `true` in `createAgentSession` / `create_agent_session`, and the guard runs
  before any browser is spawned.
- `headless: false` throws `HEADFUL_REFUSED` unless `LC_ALLOW_HEADFUL=1`.
- When headful was explicitly allowed on Linux without `DISPLAY`, the launcher passes `xvfb: "auto"`,
  which reuses the existing Xvfb session helper in `runtime.js`/`_runtime.py`. It still does not open
  a window on the host desktop.
- The CLI defaults to headless; `--headful` only flips the request, the environment still gates it.
- No code path calls `browser.newPage` with a visible flag outside this resolution.

`assertHeadlessSafe()` / `assert_headless_safe()` are exported so an embedding script can assert the
same invariant before allocating resources.

## Capability manifest

Read it before deciding how to handle a site:

```json
{
  "ok": true,
  "protocol": 1,
  "headlessOnly": true,
  "headfulAllowed": false,
  "pinned": { "playwright": "1.65.1", "chromium": "159.0.8154.6", "revision": "1255" },
  "platform": { "os": "darwin", "arch": "arm64", "display": "available" },
  "shields": { "vendors": ["cloudflare", "datadome", "akamai", "kasada", "perimeterx", "imperva", "aws-waf", "sucuri", "bigip", "none"] },
  "limits": { "snapshotMaxNodes": 200, "snapshotMaxBytes": 20000, "textMaxChars": 8000, "evalEnabled": false },
  "blockedTargets": [
    { "id": "cf-nopecha", "vendor": "cloudflare", "url": "https://nopecha.com/demo/cloudflare", "reason": "turnstile-verified-no-clearance" }
  ],
  "blockedTargetsSource": "filesystem",
  "commands": { "open": { "args": { "url": "string" }, "returns": "{ok,url,status,vendor,challenge}" } }
}
```

`blockedTargets` is read from `packages/standard-chromium-local/bench/blocked-targets.json`; the dist
build also embeds that JSON, so a bare single-file SEA binary reports the same list instead of `[]`.
`blockedTargetsSource` says which copy answered: `filesystem` when the file was found and parsed
(authoritative, so a user can override a shipped list) or `embedded` when only the compiled-in copy
was available. A failure on one of those targets is expected, not a regression. The manifest also
lists `limitations` in prose.

`pinned` is what would actually launch: a resolved Playwright install wins, and a bare checkout
reports the exact versions this package pins (Playwright 1.65.1 / Chromium 159.0.8154.6 in JS,
1.65.2 in Python) rather than `null`.

## Recipes

`examples/agents/` contains short, runnable templates a model can copy:

| File | What it does |
| --- | --- |
| `open-and-extract.mjs` | Open a URL, snapshot, read text, print the tree. |
| `fill-a-form-and-submit.mjs` | Find the first textbox/submit button, fill and click. |
| `wait-out-a-shield-then-scrape.mjs` | Open, `settle` only when the verdict is not `ok`, then scrape. |
| `take-a-screenshot.mjs` | Write a full-page PNG and print the path. |
| `batch-url-status.mjs` | One page, many URLs; print status/vendor per URL. |

All five use the default headless session and close in `finally`.

## What an AI still cannot do through this layer

- Pass the blocked Cloudflare Turnstile targets in `bench/blocked-targets.json`. The Turnstile widget
  **does** mount inside a **closed shadow root**, so a light-DOM `querySelectorAll('iframe')` returns 0;
  `page.frames()` + `frame.frameElement()` reaches and clicks it and the page reports "Verification
  successful", but the origin still answers 403. `cf_clearance` is not the blocker: a warm persistent
  profile received the cookie and was still hard-blocked.
- Solve image-grid/reCAPTCHA/audio CAPTCHAs, e-mail/SMS verification, or account logins that require
  a human secret.
- Keep multiple tabs, handle download prompts, print to PDF, or expose a browser UI.
- Survive a stale ref after navigation; it must re-snapshot. That is deliberate.
- Read or act inside cross-origin iframes (the snapshot script walks the top document; iframe content
  is not traversed).
- Return images inline; screenshots are files on disk.
