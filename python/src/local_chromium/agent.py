"""Machine-facing agent protocol, mirroring ``packages/standard-chromium-local/agent.js``.

Every method returns a small JSON-serialisable dict with exactly the same keys as the JavaScript
implementation, so a model does not care which language drives it. Page-level failures are returned
as ``{"ok": False, "error": <CODE>, "hint": <sentence>}``; setup errors raise :class:`AgentError`.

The same three rules apply:

1. Headless only. ``headless=False`` raises unless ``LC_ALLOW_HEADFUL=1`` is set.
2. Refs are short (``e1``, ``e2``, ...), stable inside one document, and never reused across a
   navigation; a stale ref returns ``STALE_REF`` instead of clicking a different element.
3. Every response is capped; ``snapshot`` reports ``truncated`` when it dropped nodes.

See ``docs/AGENT.md`` for the wire schema.
"""

from __future__ import annotations

import json
import os
import platform as _platform
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, TextIO

from ._shield_wait import settle_shield
from ._shields import SHIELD_VENDORS, classify_shield

SNAPSHOT_MAX_NODES = 200
SNAPSHOT_MAX_BYTES = 20_000
MAX_TEXT_CHARS = 8_000
MAX_EVAL_BYTES = 8_000
FIELD_MAX_CHARS = 120
REF_MEMORY_LIMIT = 5_000
EXTRACT_MAX_NODES = 4_000

_PACKAGE_DIR = Path(__file__).resolve().parent
_REPO_BLOCKED_TARGETS = (
    _PACKAGE_DIR.parents[2] / "packages" / "standard-chromium-local" / "bench" / "blocked-targets.json"
)

AGENT_COMMANDS: dict[str, dict[str, Any]] = {
    "open": {"args": {"url": "string"}, "returns": "{ok,url,status,vendor,challenge}", "description": "Navigate the single page and classify the shield it hit."},
    "snapshot": {"args": {}, "returns": "{ok,url,title,truncated,nodes:[{ref,role,name,value?,depth}]}", "description": "Compact accessibility-style tree with stable refs."},
    "click": {"args": {"ref": "string"}, "returns": "{ok,changed}", "description": "Click the element a snapshot ref points at."},
    "fill": {"args": {"ref": "string", "text": "string"}, "returns": "{ok,changed}", "description": "Set a text field and dispatch input/change."},
    "press": {"args": {"ref": "string", "key": "string"}, "returns": "{ok,changed}", "description": "Focus a ref and press a Playwright key name."},
    "select": {"args": {"ref": "string", "value": "string"}, "returns": "{ok,changed}", "description": "Choose an <option> by value or visible text."},
    "text": {"args": {"ref": "string?"}, "returns": "{ok,text,truncated}", "description": "Read page or element text, capped at 8000 chars."},
    "attr": {"args": {"ref": "string", "name": "string"}, "returns": "{ok,value}", "description": "Read one attribute."},
    "eval": {"args": {"fn": "string"}, "returns": "{ok,value,truncated?}", "description": "Run a page function. Disabled unless LC_ALLOW_EVAL=1."},
    "screenshot": {"args": {"fullPage": "boolean?"}, "returns": "{ok,path}", "description": "Write a PNG to a temp dir and return its path."},
    "settle": {"args": {"target": "string?", "timeoutMs": "number?"}, "returns": "{ok,vendor,passed,waitedMs,reason}", "description": "Run the shield settlement loop once for the current page."},
    "capabilities": {"args": {}, "returns": "manifest", "description": "Report vendors, commands, pinned browser, limits, blocked targets."},
    "ping": {"args": {}, "returns": "{ok,pong:true}", "description": "Liveness check."},
    "close": {"args": {}, "returns": "{ok}", "description": "Close the page and its browser context."},
}


class AgentError(Exception):
    """A setup/programmer error. Page-level failures use ``{"ok": False, ...}`` instead."""

    def __init__(self, code: str, hint: str) -> None:
        super().__init__(f"{code}: {hint}")
        self.code = code
        self.hint = hint

    def to_json(self) -> dict[str, Any]:
        return {"ok": False, "error": self.code, "hint": self.hint}


def _failure(error: str, hint: str) -> dict[str, Any]:
    return {"ok": False, "error": error, "hint": hint}


def _describe(error: BaseException) -> str:
    message = str(error) if error else "unknown error"
    return re.sub(r"\s+", " ", message).strip()[:300]


def _is_navigation_race(error: BaseException) -> bool:
    return bool(
        re.search(
            r"execution context was destroyed|navigat|frame was detached|target closed",
            _describe(error),
            re.IGNORECASE,
        )
    )


def _field(value: Any) -> str:
    if value is None:
        return ""
    text = re.sub(r"\s+", " ", str(value)).strip()
    return text[: FIELD_MAX_CHARS - 1] + "…" if len(text) > FIELD_MAX_CHARS else text


def _json_bytes(payload: Any) -> int:
    return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def assert_headless_safe(
    *,
    headless: bool = True,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> bool:
    """Refuse headful launch unless the operator set ``LC_ALLOW_HEADFUL=1``."""
    if headless is True:
        return True
    if headless is not False:
        raise AgentError("BAD_ARGUMENT", "headless must be a boolean (it defaults to True).")
    environ = os.environ if env is None else env
    if environ.get("LC_ALLOW_HEADFUL") == "1":
        return True
    name = platform or sys.platform
    raise AgentError(
        "HEADFUL_REFUSED",
        f"Refusing to open a visible browser on {name}: this toolkit is headless-only by design. "
        "Set LC_ALLOW_HEADFUL=1 only when you are the person at the machine and understand that a window will take focus.",
    )


def resolve_headless_launch(
    *,
    headless: bool = True,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    assert_headless_safe(headless=headless, env=env, platform=platform)
    environ = os.environ if env is None else env
    name = platform or sys.platform
    virtual = headless is False and name == "linux" and not environ.get("DISPLAY")
    return {"headless": headless is not False, "xvfb": "auto" if virtual else None}


def read_pinned_versions() -> dict[str, str | None]:
    """Read the Playwright/Chromium versions this build pins.

    A resolved Playwright install wins, because that is what would actually launch. Without it
    (a bare checkout, a docs build) report the exact pinned versions instead of ``None``.
    """
    fallback: dict[str, str | None] = {
        "playwright": "1.65.2",
        "chromium": "159.0.8154.6",
        "revision": "1255",
    }
    try:
        import playwright

        base = Path(playwright.__file__).resolve().parent / "driver" / "package" / "browsers.json"
        data = json.loads(base.read_text(encoding="utf-8"))
        chromium = next((item for item in data.get("browsers", []) if item.get("name") == "chromium"), {})
        try:
            from importlib.metadata import version as dist_version

            version = dist_version("playwright")
        except Exception:
            version = None
        return {
            "playwright": version or fallback["playwright"],
            "chromium": chromium.get("browserVersion") or fallback["chromium"],
            "revision": chromium.get("revision") or fallback["revision"],
        }
    except Exception:
        return fallback


def _read_package_version() -> str | None:
    try:
        from importlib.metadata import version as dist_version

        return dist_version("local-chromium")
    except Exception:
        return "1.2.0"


def _read_blocked_targets() -> list[dict[str, Any]]:
    try:
        data = json.loads(_REPO_BLOCKED_TARGETS.read_text(encoding="utf-8"))
        return [
            {
                "id": entry.get("id"),
                "vendor": entry.get("vendor"),
                "url": entry.get("url"),
                "reason": entry.get("reason"),
            }
            for entry in data.get("blocked", [])
        ]
    except Exception:
        return []


def get_capabilities(
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    arch: str | None = None,
) -> dict[str, Any]:
    """Return the capability manifest (same keys as the JavaScript version)."""
    environ = os.environ if env is None else env
    name = platform or sys.platform
    if arch:
        machine = arch
    else:
        machine = _platform.machine() or "unknown"
    headful_allowed = environ.get("LC_ALLOW_HEADFUL") == "1"
    has_display = bool(environ.get("DISPLAY")) if name == "linux" else name in ("darwin", "win32")
    return {
        "ok": True,
        "name": "local-chromium agent",
        "package": "local-chromium",
        "version": _read_package_version(),
        "protocol": 1,
        "headless": True,
        "headlessOnly": True,
        "headfulAllowed": headful_allowed,
        "virtualDisplay": "xvfb (only after LC_ALLOW_HEADFUL=1)" if name == "linux" and not has_display else None,
        "pinned": read_pinned_versions(),
        "platform": {"os": name, "arch": machine, "display": "available" if has_display else "none"},
        "shields": {"vendors": list(SHIELD_VENDORS), "settlement": "settle_shield (_shield_wait.py)"},
        "limits": {
            "snapshotMaxNodes": SNAPSHOT_MAX_NODES,
            "snapshotMaxBytes": SNAPSHOT_MAX_BYTES,
            "textMaxChars": MAX_TEXT_CHARS,
            "evalMaxBytes": MAX_EVAL_BYTES,
            "evalEnabled": environ.get("LC_ALLOW_EVAL") == "1",
            "screenshots": "written to a temp directory, never returned inline",
        },
        "commands": AGENT_COMMANDS,
        "blockedTargets": _read_blocked_targets(),
        "limitations": [
            "Cloudflare Turnstile targets in blockedTargets mount inside a closed shadow root (light-DOM iframe queries see 0); the frame tree reaches and clicks the widget, but the origin still answers 403. cf_clearance is not the blocker: a warm profile received it and was still hard-blocked.",
            "Image-grid CAPTCHAs, reCAPTCHA audio challenges and e-mail/SMS verification are never solved.",
            "The session is one page in one context; there are no tabs, no downloads UI and no PDF viewer.",
            "Refs die on navigation (including same-document navigations that fire framenavigated). Re-run snapshot.",
            "eval() is disabled unless LC_ALLOW_EVAL=1 and can always be refused by the page's CSP.",
            "A benchmark failure on a blocked target is expected, not a regression.",
        ],
    }


DOC_SCRIPT = r"""/*lc:doc*/ () => ({
  title: document.title || "",
  text: (document.body && document.body.innerText) || "",
  html: document.documentElement ? String(document.documentElement.outerHTML).slice(0, 120000) : "",
  url: String(location.href)
})"""

SNAPSHOT_SCRIPT = r"""/*lc:snapshot*/ (maxNodes) => {
  const state = window.__lcAgentState || (window.__lcAgentState = {});
  if (!state.ids) state.ids = new WeakMap();
  if (!state.idMap) state.idMap = new Map();
  if (!state.refs) state.refs = new Map();
  if (state.idSeq === undefined) state.idSeq = 0;
  const idOf = element => {
    let id = state.ids.get(element);
    if (id === undefined) { id = ++state.idSeq; state.ids.set(element, id); state.idMap.set(id, element); }
    return id;
  };
  const tags = {
    A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", IMG: "img",
    H1: "heading", H2: "heading", H3: "heading", H4: "heading", H5: "heading", H6: "heading",
    FORM: "form", NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo",
    ASIDE: "complementary", UL: "list", OL: "list", LI: "listitem", TABLE: "table",
    DIALOG: "dialog", SUMMARY: "button", DETAILS: "group"
  };
  const inputRole = element => {
    const type = String(element.getAttribute("type") || "text").toLowerCase();
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "submit" || type === "button" || type === "reset" || type === "file") return "button";
    if (type === "search") return "searchbox";
    if (type === "range") return "slider";
    if (type === "hidden") return null;
    return "textbox";
  };
  const textOf = element => {
    const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
    return text.length > 120 ? text.slice(0, 119) + "…" : text;
  };
  const hidden = element => {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
    const rect = element.getBoundingClientRect();
    return rect.width <= 0 && rect.height <= 0;
  };
  const nameOf = (element, role) => {
    const label = element.getAttribute("aria-label");
    if (label) return label;
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean).map(textOf).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (element.labels && element.labels.length) {
      const fromLabel = textOf(element.labels[0]);
      if (fromLabel) return fromLabel;
    }
    if (role === "img") return element.getAttribute("alt") || element.getAttribute("title") || "";
    if (role === "textbox" || role === "combobox" || role === "searchbox") {
      return element.getAttribute("placeholder") || element.getAttribute("title") || "";
    }
    return element.getAttribute("title") || textOf(element);
  };
  const valueOf = element => {
    if (typeof HTMLInputElement !== "undefined" && element instanceof HTMLInputElement) {
      if (element.type === "password") return "***";
      if (element.type === "checkbox" || element.type === "radio") return element.checked ? "true" : "false";
      return element.value;
    }
    if (typeof HTMLSelectElement !== "undefined" && element instanceof HTMLSelectElement) return element.value;
    if (typeof HTMLTextAreaElement !== "undefined" && element instanceof HTMLTextAreaElement) return element.value;
    return undefined;
  };
  const structural = new Set(["heading", "img", "list", "listitem", "table", "form", "navigation", "main", "banner", "contentinfo", "complementary", "dialog", "group", "alert", "status", "tabpanel"]);
  const interactive = new Set(["link", "button", "checkbox", "radio", "textbox", "combobox", "searchbox", "slider", "switch", "tab", "menuitem", "option", "spinbutton"]);
  const nodes = [];
  const visit = (element, depth) => {
    if (nodes.length >= maxNodes) return;
    if (!element || element.nodeType !== 1) return;
    const tag = element.tagName;
    if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "SVG", "PATH"].includes(tag)) return;
    if (element.getAttribute("aria-hidden") === "true") return;
    if (hidden(element)) return;
    let role = element.getAttribute("role");
    if (!role) { if (tag === "INPUT") role = inputRole(element); else role = tags[tag] || ""; }
    if (role === "presentation" || role === "none") role = "";
    if (tag === "A" && !element.hasAttribute("href") && role === "link") role = "generic";
    const focusable = element.tabIndex >= 0 && element.tabIndex !== -1;
    const editable = element.hasAttribute && element.hasAttribute("contenteditable");
    const keep = role && (interactive.has(role) || structural.has(role) || editable || (role !== "generic" && focusable));
    if (keep) {
      const id = idOf(element);
      const name = nameOf(element, role);
      const value = valueOf(element);
      const node = { id, role, name: name || "", depth };
      if (value !== undefined && value !== null && String(value) !== "") node.value = String(value);
      nodes.push(node);
    }
    if (element.shadowRoot) { for (const child of element.shadowRoot.children) visit(child, depth + 1); }
    for (const child of element.children) visit(child, depth + 1);
  };
  if (document.body) visit(document.body, 0);
  return { nodes, url: String(location.href), title: document.title || "",
           token: state.doc || (state.doc = String(Date.now()) + ":" + String(Math.random())) };
}"""

REGISTER_SCRIPT = r"""/*lc:register*/ (arg) => {
  const state = window.__lcAgentState;
  if (!state) return { status: "missing" };
  for (const entry of arg.refs) {
    const element = state.idMap.get(entry.id);
    if (element && element.isConnected) state.refs.set(entry.ref, element);
  }
  return { status: "ok" };
}"""

ACT_SCRIPT = r"""/*lc:act*/ (arg) => {
  const state = window.__lcAgentState;
  const element = state && state.refs.get(arg.ref);
  if (!element) return { status: "missing" };
  if (!element.isConnected) { state.refs.delete(arg.ref); return { status: "detached" }; }
  const fire = type => element.dispatchEvent(new Event(type, { bubbles: true }));
  try {
    if (arg.action === "click") {
      element.scrollIntoView && element.scrollIntoView({ block: "center", inline: "center" });
      element.click();
      return { status: "ok" };
    }
    if (arg.action === "focus") { element.focus(); return { status: "ok" }; }
    if (arg.action === "fill") {
      element.focus();
      if (element.isContentEditable) {
        element.textContent = String(arg.text ?? "");
      } else {
        const proto = (typeof HTMLTextAreaElement !== "undefined" && element instanceof HTMLTextAreaElement)
          ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(element, String(arg.text ?? "")); else element.value = String(arg.text ?? "");
      }
      fire("input"); fire("change");
      return { status: "ok" };
    }
    if (arg.action === "select") {
      if (!element.options) return { status: "not-a-select" };
      const wanted = String(arg.value ?? "");
      const option = Array.from(element.options).find(item => item.value === wanted || String(item.text || "").trim() === wanted);
      if (!option) return { status: "option-not-found" };
      element.value = option.value;
      fire("input"); fire("change");
      return { status: "ok" };
    }
    return { status: "bad-action" };
  } catch (error) {
    return { status: "error", message: String((error && error.message) || error).slice(0, 200) };
  }
}"""

TEXT_SCRIPT = r"""/*lc:text*/ (arg) => {
  const state = window.__lcAgentState;
  let element = null;
  if (arg.ref) {
    element = state && state.refs.get(arg.ref);
    if (!element) return { status: "missing" };
    if (!element.isConnected) { state.refs.delete(arg.ref); return { status: "detached" }; }
  }
  const source = element || document.body;
  const text = (source && (source.innerText || source.textContent)) || "";
  return { status: "ok", text: String(text) };
}"""

ATTR_SCRIPT = r"""/*lc:attr*/ (arg) => {
  const state = window.__lcAgentState;
  const element = state && state.refs.get(arg.ref);
  if (!element) return { status: "missing" };
  if (!element.isConnected) { state.refs.delete(arg.ref); return { status: "detached" }; }
  return { status: "ok", value: element.getAttribute(arg.name) };
}"""

TOKEN_SCRIPT = r"""/*lc:token*/ () => {
  const state = window.__lcAgentState || (window.__lcAgentState = {});
  return state.doc || (state.doc = String(Date.now()) + ":" + String(Math.random()));
}"""


def allocate_ref(session: Any, element_id: int) -> str:
    key = f"{session.gen}:{element_id}"
    ref = session.ref_by_element.get(key)
    if ref is None:
        session.ref_seq += 1
        ref = f"e{session.ref_seq}"
        session.ref_by_element[key] = ref
        session.issued_refs[ref] = session.gen
    return ref


def cap_snapshot(
    raw_nodes: Iterable[Mapping[str, Any]] | None,
    *,
    url: str = "",
    title: str = "",
    max_nodes: int = SNAPSHOT_MAX_NODES,
    max_bytes: int = SNAPSHOT_MAX_BYTES,
    ref_for: Callable[[int], str],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Build the capped snapshot payload; exported so the caps can be tested without a browser."""
    kept: list[dict[str, Any]] = []
    nodes: list[dict[str, Any]] = []
    truncated = False
    items = list(raw_nodes or [])
    for raw in items:
        if not isinstance(raw, Mapping) or not isinstance(raw.get("id"), int):
            continue
        node: dict[str, Any] = {"ref": "e00000000", "role": raw.get("role") or "generic", "name": _field(raw.get("name"))}
        value = raw.get("value")
        if value is not None and str(value) != "":
            node["value"] = _field(value)
        depth = raw.get("depth")
        if isinstance(depth, int) and depth > 0:
            node["depth"] = depth
        candidate = {"ok": True, "url": url, "title": title, "truncated": False, "nodes": [*nodes, node]}
        if len(nodes) >= max_nodes or _json_bytes(candidate) > max_bytes:
            truncated = True
            break
        ref = ref_for(raw["id"])
        node["ref"] = ref
        nodes.append(node)
        kept.append({"ref": ref, "id": raw["id"]})
    if not truncated and len(items) > len(nodes):
        truncated = True
    return {"ok": True, "url": url, "title": title, "truncated": truncated, "nodes": nodes}, kept


def _serialise_eval_value(value: Any) -> dict[str, Any]:
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return _failure("EVAL_RESULT_NOT_SERIALISABLE", "eval() must return a plain JSON value (no cycles, no functions).")
    if text is None:
        text = "null"
    encoded = text.encode("utf-8")
    if len(encoded) > MAX_EVAL_BYTES:
        end = MAX_EVAL_BYTES
        while end > 0 and (encoded[end] & 0xC0) == 0x80:
            end -= 1
        return {"ok": True, "truncated": True, "value": encoded[:end].decode("utf-8")}
    return {"ok": True, "value": json.loads(text)}


class AgentSession:
    """A headless single-page session. Construct with :func:`create_agent_session`."""

    def __init__(
        self,
        *,
        headless: bool = True,
        launch: Callable[[dict[str, Any]], Any] | None = None,
        screenshot_dir: str | os.PathLike[str] | None = None,
        allow_eval: bool | None = None,
        timeout: float = 30_000,
        env: Mapping[str, str] | None = None,
        platform: str | None = None,
        **launch_options: Any,
    ) -> None:
        resolved = resolve_headless_launch(headless=headless, env=env, platform=platform)
        self.gen = 0
        self.ref_seq = 0
        self.ref_by_element: dict[str, str] = {}
        self.issued_refs: dict[str, int] = {}
        self.page: Any = None
        self.context: Any = None
        self.closed = False
        self.last_status: int | None = None
        self.last_verdict: dict[str, Any] | None = None
        self.doc_token: str | None = None
        self.screenshot_counter = 0
        self.timeout = timeout
        self.environ = os.environ if env is None else env
        self.platform = platform or sys.platform
        self.allow_eval = (self.environ.get("LC_ALLOW_EVAL") == "1") if allow_eval is None else bool(allow_eval)
        self.screenshot_dir = str(screenshot_dir) if screenshot_dir else None
        self.launch_options: dict[str, Any] = dict(launch_options)
        self.launch_options["headless"] = resolved["headless"]
        self.launch_options.setdefault("timeout", timeout)
        if resolved["xvfb"] is not None:
            self.launch_options["xvfb"] = resolved["xvfb"]
        self._launcher = launch or _default_launch

    # -- public protocol -------------------------------------------------
    def open(self, url: str) -> dict[str, Any]:
        if not isinstance(url, str) or not url.strip():
            return _failure("BAD_ARGUMENT", 'open needs a non-empty URL string, e.g. {"cmd":"open","url":"https://example.com/"}')
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        page = ensured["page"]
        try:
            response = page.goto(url.strip(), wait_until="domcontentloaded", timeout=self.timeout)
        except BaseException as error:
            if _is_navigation_race(error) and getattr(page, "url", "about:blank") != "about:blank":
                response = None
            else:
                return _failure(
                    "NAVIGATION_FAILED",
                    f"Could not open {url} ({_describe(error)}). Check the URL, the proxy and the network.",
                )
        self.gen += 1
        self._prune_refs()
        self.doc_token = None
        self.page = page
        status = None
        if response is not None:
            status = getattr(response, "status", None)
            status = status() if callable(status) else status
        doc = {"title": "", "text": "", "html": "", "url": getattr(page, "url", url)}
        try:
            observed = page.evaluate(DOC_SCRIPT)
            if isinstance(observed, Mapping):
                doc.update(observed)
        except BaseException:
            pass
        cookies: list[str] = []
        try:
            cookies = [item.get("name") for item in page.context.cookies() if isinstance(item, Mapping)]
        except BaseException:
            pass
        headers: dict[str, str] = {}
        try:
            raw_headers = getattr(response, "headers", None) if response is not None else None
            headers = dict(raw_headers or {})
        except BaseException:
            headers = {}
        verdict = classify_shield(
            {
                "url": doc.get("url") or url,
                "title": doc.get("title"),
                "html": doc.get("html"),
                "text": doc.get("text"),
                "status": status,
                "headers": headers,
                "cookies": cookies,
            }
        )
        self.last_status = status
        self.last_verdict = verdict
        return {
            "ok": True,
            "url": doc.get("url") or url,
            "status": status,
            "vendor": verdict.get("vendor"),
            "challenge": {
                "kind": verdict.get("kind"),
                "confidence": verdict.get("confidence"),
                "embedded": verdict.get("embedded"),
                "evidence": list(verdict.get("evidence") or [])[:5],
            },
        }

    def snapshot(self) -> dict[str, Any]:
        if self.closed:
            return _failure("SESSION_CLOSED", "Call create_agent_session() again or reopen the session.")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        page = ensured["page"]
        self._sync_document()
        try:
            observed = page.evaluate(SNAPSHOT_SCRIPT, EXTRACT_MAX_NODES)
        except BaseException as error:
            return _failure("SNAPSHOT_FAILED", f"Could not read the page ({_describe(error)}). Re-run open() first.")
        if isinstance(observed, Mapping) and isinstance(observed.get("token"), str):
            self.doc_token = observed["token"]
        raw_nodes = observed.get("nodes") if isinstance(observed, Mapping) else []
        url = (observed.get("url") if isinstance(observed, Mapping) else "") or getattr(page, "url", "")
        title = (observed.get("title") if isinstance(observed, Mapping) else "") or ""
        result, kept = cap_snapshot(
            raw_nodes,
            url=url,
            title=title,
            ref_for=lambda element_id: allocate_ref(self, element_id),
        )
        if kept:
            try:
                page.evaluate(REGISTER_SCRIPT, {"refs": kept})
            except BaseException as error:
                return _failure("SNAPSHOT_FAILED", f"Refs could not be registered ({_describe(error)}). Re-run open() first.")
        return result

    def click(self, ref: str) -> dict[str, Any]:
        return self._act(ref, "click", {})

    def fill(self, ref: str, text: str) -> dict[str, Any]:
        if not isinstance(text, str):
            return _failure("BAD_ARGUMENT", 'fill needs a string as the second argument, e.g. {"cmd":"fill","ref":"e3","text":"hello"}')
        return self._act(ref, "fill", {"text": text})

    def press(self, ref: str, key: str) -> dict[str, Any]:
        if not isinstance(key, str) or not key.strip() or len(key) > 50:
            return _failure("BAD_ARGUMENT", 'press needs a Playwright key name (for example "Enter" or "Tab").')
        focused = self._act(ref, "focus", {})
        if focused.get("ok") is not True:
            return focused
        page = self.page
        keyboard = getattr(page, "keyboard", None)
        if keyboard is None or not hasattr(keyboard, "press"):
            return _failure("PRESS_UNSUPPORTED", "The injected page has no keyboard; press() needs a real Playwright page.")
        try:
            keyboard.press(key)
            return {"ok": True, "changed": [ref]}
        except BaseException as error:
            if _is_navigation_race(error):
                return {"ok": True, "changed": [ref]}
            return _failure("PRESS_FAILED", f'Key "{key}" was refused ({_describe(error)}).')

    def select(self, ref: str, value: str) -> dict[str, Any]:
        if not isinstance(value, str):
            return _failure("BAD_ARGUMENT", "select needs the option value or visible text as a string.")
        return self._act(ref, "select", {"value": value})

    def text(self, ref: str | None = None) -> dict[str, Any]:
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        if ref is not None and not isinstance(ref, str):
            return _failure("BAD_ARGUMENT", "text() takes an optional ref string.")
        if ref is not None:
            self._sync_document()
            check = self._check_ref(ref)
            if check is not None:
                return check
        try:
            observed = self.page.evaluate(TEXT_SCRIPT, {"ref": ref})
        except BaseException as error:
            return _failure("TEXT_FAILED", f"Could not read text ({_describe(error)}).")
        status = observed.get("status") if isinstance(observed, Mapping) else None
        if status == "missing":
            return _failure("UNKNOWN_REF", "No such ref. Run snapshot() again and use a ref it returned.")
        if status == "detached":
            return _failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again.")
        raw = str(observed.get("text") or "") if isinstance(observed, Mapping) else ""
        if len(raw) > MAX_TEXT_CHARS:
            return {"ok": True, "text": raw[:MAX_TEXT_CHARS], "truncated": True}
        return {"ok": True, "text": raw, "truncated": False}

    def attr(self, ref: str, name: str) -> dict[str, Any]:
        if not isinstance(name, str) or not name.strip():
            return _failure("BAD_ARGUMENT", "attr needs an attribute name.")
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        self._sync_document()
        check = self._check_ref(ref)
        if check is not None:
            return check
        try:
            observed = self.page.evaluate(ATTR_SCRIPT, {"ref": ref, "name": name})
        except BaseException as error:
            return _failure("ATTR_FAILED", f'Could not read attribute "{name}" ({_describe(error)}).')
        status = observed.get("status") if isinstance(observed, Mapping) else None
        if status == "missing":
            return _failure("UNKNOWN_REF", "No such ref. Run snapshot() again.")
        if status == "detached":
            return _failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again.")
        return {"ok": True, "value": observed.get("value") if isinstance(observed, Mapping) else None}

    def eval(self, fn_source: str) -> dict[str, Any]:
        if not self.allow_eval:
            return _failure(
                "EVAL_DISABLED",
                "eval() is disabled. Set LC_ALLOW_EVAL=1 (or allow_eval=True) only when you accept arbitrary page execution.",
            )
        if not isinstance(fn_source, str) or not fn_source.strip():
            return _failure("BAD_ARGUMENT", "eval needs a JavaScript function source string.")
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        try:
            return _serialise_eval_value(self.page.evaluate(fn_source))
        except BaseException as error:
            return _failure("EVAL_FAILED", f"The page rejected the function ({_describe(error)}).")

    def screenshot(self, full_page: bool = False) -> dict[str, Any]:
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        if not isinstance(full_page, bool):
            return _failure("BAD_ARGUMENT", "screenshot.full_page must be a boolean.")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        if not self.screenshot_dir:
            self.screenshot_dir = tempfile.mkdtemp(prefix="lc-agent-")
        os.makedirs(self.screenshot_dir, exist_ok=True)
        self.screenshot_counter += 1
        destination = os.path.join(self.screenshot_dir, f"shot-{int(time.time() * 1000)}-{self.screenshot_counter}.png")
        try:
            self.page.screenshot(path=destination, full_page=full_page)
        except BaseException as error:
            return _failure("SCREENSHOT_FAILED", f"Could not capture the page ({_describe(error)}).")
        return {"ok": True, "path": destination}

    def settle(self, target: str | None = None, timeout_ms: float | None = None) -> dict[str, Any]:
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        if target is not None and not isinstance(target, str):
            return _failure("BAD_ARGUMENT", "settle.target must be a string label (vendor or URL).")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        options: dict[str, Any] = {"status": self.last_status}
        if isinstance(timeout_ms, (int, float)) and timeout_ms > 0:
            options["timeout_ms"] = timeout_ms
        try:
            report = settle_shield(self.page, **options)
        except BaseException as error:
            return _failure("SETTLE_FAILED", f"Settlement could not run ({_describe(error)}).")
        verdict = report.get("verdict") or self.last_verdict or {}
        self.last_verdict = verdict
        return {
            "ok": True,
            "vendor": verdict.get("vendor", "none"),
            "passed": bool(report.get("cleared")),
            "waitedMs": report.get("waitedMs", 0),
            "reason": report.get("reason", "unknown"),
        }

    def close(self) -> dict[str, Any]:
        if self.closed:
            return {"ok": True}
        self.closed = True
        errors: list[str] = []
        for resource in (self.page, self.context):
            if resource is not None and hasattr(resource, "close"):
                try:
                    resource.close()
                except BaseException as error:
                    errors.append(_describe(error))
        self.page = None
        self.context = None
        self.ref_by_element.clear()
        self.issued_refs.clear()
        if errors:
            return _failure("CLOSE_FAILED", f"Close reported: {'; '.join(errors)}")
        return {"ok": True}

    def capabilities(self) -> dict[str, Any]:
        return get_capabilities(env=self.environ, platform=self.platform)

    # -- internals -------------------------------------------------------
    def _ensure_page(self) -> dict[str, Any]:
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        try:
            if self.context is None:
                self.context = self._launcher(dict(self.launch_options))
            if self.page is None:
                if not hasattr(self.context, "new_page"):
                    return _failure("LAUNCH_FAILED", "The context factory did not return an object with new_page().")
                self.page = self.context.new_page()
                self.gen += 1
                self.doc_token = None
                self._prune_refs()
                target = self.page

                def on_navigation(*_args: Any) -> None:
                    self.gen += 1
                    self._prune_refs()

                if hasattr(target, "on"):
                    target.on("framenavigated", on_navigation)
            return {"page": self.page}
        except BaseException as error:
            return _failure("LAUNCH_FAILED", f"Could not start the browser ({_describe(error)}).")

    def _prune_refs(self) -> None:
        prefix = f"{self.gen}:"
        for key in list(self.ref_by_element):
            if not key.startswith(prefix):
                del self.ref_by_element[key]
        if len(self.issued_refs) > REF_MEMORY_LIMIT:
            drop = len(self.issued_refs) - REF_MEMORY_LIMIT
            for ref in list(self.issued_refs)[:drop]:
                del self.issued_refs[ref]

    def _sync_document(self) -> None:
        """Detect a document swap even when the sync Playwright event pump lags behind a click."""
        if self.page is None:
            return
        if not hasattr(self.page, "evaluate"):
            return
        try:
            token = self.page.evaluate(TOKEN_SCRIPT)
        except BaseException:
            return
        if not isinstance(token, str):
            return
        if self.doc_token is not None and token != self.doc_token:
            self.gen += 1
            self._prune_refs()
        self.doc_token = token

    def _check_ref(self, ref: Any) -> dict[str, Any] | None:
        if not isinstance(ref, str) or not re.fullmatch(r"e\d+", ref):
            return _failure("BAD_REF", 'Refs look like "e1", "e2", ... Take one from the latest snapshot().')
        if ref not in self.issued_refs:
            return _failure("UNKNOWN_REF", "No such ref in this session. Run snapshot() and use a ref it returned.")
        if self.issued_refs[ref] != self.gen:
            return _failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again before acting on it.")
        return None

    def _act(self, ref: Any, action: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        if self.closed:
            return _failure("SESSION_CLOSED", "The session is closed.")
        ensured = self._ensure_page()
        if "page" not in ensured:
            return ensured
        self._sync_document()
        check = self._check_ref(ref)
        if check is not None:
            return check
        try:
            observed = self.page.evaluate(ACT_SCRIPT, {"ref": ref, "action": action, **dict(payload)})
        except BaseException as error:
            if _is_navigation_race(error):
                self.gen += 1
                self._prune_refs()
                return {"ok": True, "changed": [ref]}
            return _failure("ACTION_FAILED", f"The {action} action failed ({_describe(error)}).")
        status = observed.get("status") if isinstance(observed, Mapping) else None
        if status == "missing":
            return _failure("UNKNOWN_REF", "The page no longer holds that ref. Run snapshot() again.")
        if status == "detached":
            return _failure("STALE_REF", "The element was removed from the document. Run snapshot() again.")
        if status == "option-not-found":
            return _failure("OPTION_NOT_FOUND", "No <option> matched that value or visible text. Re-run snapshot() and check the select.")
        if status == "not-a-select":
            return _failure("NOT_A_SELECT", "select() only works on a <select> element.")
        if status == "error":
            return _failure("ACTION_FAILED", f"The page rejected the {action} ({_field(observed.get('message') if isinstance(observed, Mapping) else '')}).")
        if status != "ok":
            return _failure("ACTION_FAILED", f"Unexpected page response for {action}: {_field(status)}.")
        return {"ok": True, "changed": [ref]}


def _default_launch(options: dict[str, Any]) -> Any:
    from . import launch_context

    return launch_context(**options)


def create_agent_session(
    *,
    headless: bool = True,
    launch: Callable[[dict[str, Any]], Any] | None = None,
    screenshot_dir: str | os.PathLike[str] | None = None,
    allow_eval: bool | None = None,
    timeout: float = 30_000,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    **launch_options: Any,
) -> AgentSession:
    """Create a headless agent session with the same surface as the JavaScript version."""
    return AgentSession(
        headless=headless,
        launch=launch,
        screenshot_dir=screenshot_dir,
        allow_eval=allow_eval,
        timeout=timeout,
        env=env,
        platform=platform,
        **launch_options,
    )


def dispatch_command(session: AgentSession, message: Any) -> dict[str, Any]:
    """Dispatch one already-parsed protocol command (same command table as JavaScript)."""
    if not isinstance(message, Mapping):
        return _failure("BAD_MESSAGE", 'Each line must be one JSON object, e.g. {"cmd":"snapshot"}')
    cmd = message.get("cmd")
    if not isinstance(cmd, str) or not cmd.strip():
        return _failure("UNKNOWN_COMMAND", 'Missing "cmd". Use one of: open, snapshot, click, fill, press, select, text, attr, eval, screenshot, settle, capabilities, ping, close.')
    if cmd == "ping":
        return {"ok": True, "pong": True}
    if cmd == "capabilities":
        return session.capabilities()
    if cmd == "close":
        return session.close()
    if cmd == "open":
        if not isinstance(message.get("url"), str) or not message["url"].strip():
            return _failure("BAD_ARGUMENT", 'open needs {"cmd":"open","url":"https://..."}.')
        return session.open(message["url"])
    if cmd == "snapshot":
        return session.snapshot()
    if cmd == "click":
        if not isinstance(message.get("ref"), str):
            return _failure("BAD_ARGUMENT", 'click needs {"cmd":"click","ref":"e1"}.')
        return session.click(message["ref"])
    if cmd == "fill":
        if not isinstance(message.get("ref"), str) or not isinstance(message.get("text"), str):
            return _failure("BAD_ARGUMENT", 'fill needs {"cmd":"fill","ref":"e1","text":"..."}.')
        return session.fill(message["ref"], message["text"])
    if cmd == "press":
        if not isinstance(message.get("ref"), str) or not isinstance(message.get("key"), str):
            return _failure("BAD_ARGUMENT", 'press needs {"cmd":"press","ref":"e1","key":"Enter"}.')
        return session.press(message["ref"], message["key"])
    if cmd == "select":
        if not isinstance(message.get("ref"), str) or not isinstance(message.get("value"), str):
            return _failure("BAD_ARGUMENT", 'select needs {"cmd":"select","ref":"e1","value":"..."}.')
        return session.select(message["ref"], message["value"])
    if cmd == "text":
        return session.text(message.get("ref"))
    if cmd == "attr":
        if not isinstance(message.get("ref"), str) or not isinstance(message.get("name"), str):
            return _failure("BAD_ARGUMENT", 'attr needs {"cmd":"attr","ref":"e1","name":"href"}.')
        return session.attr(message["ref"], message["name"])
    if cmd == "eval":
        source = message.get("fn", message.get("code"))
        if not isinstance(source, str):
            return _failure("BAD_ARGUMENT", 'eval needs {"cmd":"eval","fn":"() => document.title"}.')
        return session.eval(source)
    if cmd == "screenshot":
        return session.screenshot(full_page=message.get("fullPage") is True)
    if cmd == "settle":
        return session.settle(target=message.get("target"), timeout_ms=message.get("timeoutMs"))
    return _failure(
        "UNKNOWN_COMMAND",
        f'Unknown cmd "{_field(cmd)}". Use one of: open, snapshot, click, fill, press, select, text, attr, eval, screenshot, settle, capabilities, ping, close.',
    )


def run_line_protocol(
    session: AgentSession,
    instream: Iterable[str],
    outstream: TextIO,
    errstream: TextIO | None = None,
) -> dict[str, int]:
    """One JSON object per input line in, exactly one per line out; logs only on ``errstream``."""
    errors = errstream or sys.stderr
    commands = 0
    for raw in instream:
        commands += 1
        line = raw.rstrip("\r\n")
        try:
            message = json.loads(line)
        except (ValueError, TypeError):
            reply = _failure("BAD_JSON", 'Send exactly one JSON object per line, e.g. {"cmd":"snapshot"}')
            errors.write("[lc-agent] BAD_JSON\n")
            outstream.write(json.dumps(reply, ensure_ascii=False, separators=(",", ":")) + "\n")
            outstream.flush()
            continue
        try:
            reply = dispatch_command(session, message)
        except AgentError as error:
            errors.write(f"[lc-agent] {error.code}: {error.hint}\n")
            reply = error.to_json()
        except BaseException as error:  # noqa: BLE001 - protocol boundary
            errors.write(f"[lc-agent] INTERNAL: {_describe(error)}\n")
            reply = _failure("INTERNAL", "The session raised an internal error. Retry once, then reopen the session if it persists.")
        if reply.get("ok") is False:
            errors.write(f"[lc-agent] {reply.get('error')}: {reply.get('hint')}\n")
        try:
            text = json.dumps(reply, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError):
            text = json.dumps(
                _failure("RESPONSE_NOT_SERIALISABLE", "The session returned a value JSON cannot encode."),
                separators=(",", ":"),
            )
        outstream.write(text + "\n")
        outstream.flush()
    return {"commands": commands}
