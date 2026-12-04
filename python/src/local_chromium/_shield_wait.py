"""Cross-shield settlement (Python SDK).

Mirror of ``packages/standard-chromium-local/shield-wait.js``. Cloudflare is handled by
``_behavior.wait_for_clearance``; this module covers the other vendors:

* DataDome - a ``captcha-delivery.com`` iframe, a slider puzzle, or an interstitial that clears itself
* PerimeterX - a "Press & Hold to confirm you are a human" button, or a ``px-captcha`` slider
* Imperva - an ``_Incapsula_Resource`` reload loop that clears after its JS runs
* Kasada - a script-driven challenge that clears after POSTing telemetry

The default is to wait and re-observe; interaction is only attempted for a shield that renders a control, and
always through user-like pointer movement. Pointer entropy matters to Cloudflare's risk score, so a live
Managed Challenge also gets continuous, harmless mouse movement while it is being waited out.
``settle_shield`` never navigates away and gives up when the page stops changing, so the caller gets a real
verdict instead of a spin.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any, Callable, Mapping

from ._shields import classify_shield
from ._behavior import create_rng

DEFAULT_SHIELD_TIMEOUT_MS = 25_000
DEFAULT_SHIELD_POLL_MS = 1_000

#: Runs in the page. Finds a press-and-hold control and returns a viewport point, or None.
_FIND_HOLD_SOURCE = r"""
(() => {
  const boxOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  };
  const clickable = (b) => b.width >= 20 && b.height >= 10;
  const visible = (el) => {
    if (!el) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width >= 20 && r.height >= 10;
  };
  const point = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  };
  const fromBox = (b, label, extra) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2, label, ...(extra || {}) });

  const dedicated = Array.from(document.querySelectorAll(
    "#px-captcha, [id*='px-captcha'], [class~='px-captcha'], [class^='px-captcha-'], [class*='px-captcha']"
  ));
  for (const host of dedicated) {
    if (/refid|message/i.test(String(host.className || ""))) continue;
    const frame = host.querySelector("iframe");
    if (visible(frame)) return { ...point(frame), label: "px-captcha-iframe", iframe: true };
    if (visible(host)) return { ...point(host), label: String(host.className || host.id || "px-captcha").slice(0, 40), iframe: false };
  }
  for (const host of dedicated) {
    if (/refid|message/i.test(String(host.className || ""))) continue;
    const b = boxOf(host);
    if (clickable(b)) return fromBox(b, "px-captcha-box", { iframe: false, forced: true });
  }

  const wrappers = Array.from(document.querySelectorAll(
    "[id*='px-captcha-wrapper'], [class*='px-captcha-wrapper'], [aria-label*='press & hold' i], [aria-label*='press and hold' i]"
  ));
  for (const node of wrappers) {
    if (visible(node)) return { ...point(node), label: "px-captcha-wrapper", iframe: false };
  }
  for (const node of wrappers) {
    const b = boxOf(node);
    if (clickable(b)) return fromBox(b, "px-captcha-wrapper-box", { iframe: false, forced: true });
  }

  const wants = /press\s*(and|&)\s*hold/i;
  const bare = /^\s*(press\s*(and|&)\s*)?hold(\s+to\s+confirm)?\s*$/i;
  const cands = [];
  for (const node of document.querySelectorAll("div, button, [role=button], input[type=button], span")) {
    const cls = String(node.className || "");
    if (/refid|message/i.test(cls)) continue;
    const text = String(node.textContent || "").trim();
    const label = String(node.getAttribute("aria-label") || "");
    const matches = wants.test(text + " " + label) || (bare.test(text) && text.length <= 40);
    if (!matches) continue;
    if (!visible(node)) continue;
    const r = node.getBoundingClientRect();
    cands.push({ ...point(node), area: r.width * r.height, label: cls.slice(0, 40) });
  }
  cands.sort((a, b) => a.area - b.area);
  if (cands.length) return { x: cands[0].x, y: cands[0].y, label: cands[0].label, iframe: false };

  for (const node of document.querySelectorAll("button, div, [role=button]")) {
    const text = String(node.textContent || "").trim();
    if (!bare.test(text)) continue;
    const r = node.getBoundingClientRect();
    if (r.width < 60 || r.height < 40) continue;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: "hold-hit-area", iframe: false };
  }

  for (const frame of document.querySelectorAll("iframe")) {
    if (!/captcha|px-captcha|pxchk|captcha-delivery/i.test(`${frame.src} ${frame.className} ${frame.id}`)) continue;
    if (visible(frame)) return { ...point(frame), label: "captcha-frame", iframe: true };
  }
  return null;
})()
"""

#: Runs in the page. Finds a PerimeterX slider handle + track, or None.
_FIND_PX_DRAG_SOURCE = r"""
(() => {
  const visible = (el) => {
    if (!el) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width >= 12 && r.height >= 12;
  };
  const hosts = Array.from(document.querySelectorAll(
    "#px-captcha, [id*='px-captcha'], [class*='px-captcha'], [aria-label*='press & hold' i]"
  ));
  const handles = ["[class*='slider']", "[class*='handle']", "[class*='knob']", "[class*='drag']", "input[type='range']", "[role='slider']"];
  for (const host of hosts) {
    const hr = host.getBoundingClientRect();
    if (hr.width < 60 || hr.height < 15) continue;
    for (const sel of handles) {
      for (const handle of Array.from(host.querySelectorAll(sel))) {
        if (!visible(handle)) continue;
        const h = handle.getBoundingClientRect();
        if (h.width >= hr.width * 0.9) continue;
        return {
          from: { x: h.x + h.width / 2, y: h.y + h.height / 2 },
          to: { x: hr.right - h.width / 2 - 2, y: h.y + h.height / 2 },
          track: { x: hr.x, y: hr.y, width: hr.width, height: hr.height },
          handle: { width: h.width, height: h.height },
          label: "px-slider",
        };
      }
    }
  }
  for (const sel of ["[class*='px-slider']", "[id*='px-slider']", "[class*='slider-handle']"]) {
    const handle = document.querySelector(sel);
    if (!visible(handle)) continue;
    const h = handle.getBoundingClientRect();
    const parent = handle.parentElement;
    const track = parent ? parent.getBoundingClientRect() : h;
    if (track.width <= h.width) continue;
    return {
      from: { x: h.x + h.width / 2, y: h.y + h.height / 2 },
      to: { x: track.right - h.width / 2 - 2, y: h.y + h.height / 2 },
      track: { x: track.x, y: track.y, width: track.width, height: track.height },
      handle: { width: h.width, height: h.height },
      label: "px-slider-standalone",
    };
  }
  return null;
})()
"""

#: Runs in the page. Finds the DataDome slider puzzle, or None.
_FIND_DATADOME_DRAG_SOURCE = r"""
(() => {
  const isPuzzle = (el) => /captcha-delivery|captcha_delivery/i.test(`${el.src || ""} ${el.id || ""} ${String(el.className || "")}`);
  let host = document.querySelector("#captcha__puzzle, [id*='captcha__puzzle'], [class*='captcha__puzzle']");
  if (!host) {
    for (const frame of Array.from(document.querySelectorAll("iframe"))) {
      if (isPuzzle(frame)) { host = frame; break; }
    }
  }
  if (!host) {
    host = document.querySelector("[class*='slider'], [id*='slider'], [class*='puzzle'], [id*='puzzle'], [class*='captcha-delivery']");
  }
  if (!host) return null;
  const r = host.getBoundingClientRect();
  if (r.width < 80 || r.height < 18) return null;
  const handleWidth = Math.min(56, Math.max(24, r.height * 0.9));
  const midY = r.y + r.height / 2;
  return {
    from: { x: r.x + handleWidth / 2 + 2, y: midY },
    to: { x: r.x + r.width - handleWidth / 2 - 4, y: midY },
    track: { x: r.x, y: r.y, width: r.width, height: r.height },
    handle: { width: handleWidth, height: r.height },
    label: "datadome-slider",
  };
})()
"""

#: Runs in the page. Finds a Turnstile control (checkbox, widget iframe, or challenge stage), or None.
_FIND_TURNSTILE_SOURCE = r"""
(() => {
  const visible = (el) => {
    if (!el) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8;
  };
  const insideConsent = (el) => {
    let node = el;
    for (let depth = 0; node && depth < 6; depth++) {
      const blob = `${node.id || ""} ${String(node.className || "")}`;
      if (/cookie|consent|subscribe|newsletter|gdpr|privacy/i.test(blob)) return true;
      node = node.parentElement;
    }
    return false;
  };
  const selectors = [
    "#challenge-stage input[type='checkbox']",
    ".cb-lb input[type='checkbox']",
    "label.cb-lb",
    "#cf-challenge-running input[type='checkbox']",
    "div[role='checkbox']",
    "input[type='checkbox']",
  ];
  for (const sel of selectors) {
    for (const node of Array.from(document.querySelectorAll(sel))) {
      if (!visible(node)) continue;
      if (insideConsent(node)) continue;
      const r = node.getBoundingClientRect();
      if (r.width > 220 || r.height > 90) continue;
      return { x: r.x + Math.min(14, r.width / 2), y: r.y + r.height / 2, label: sel, iframe: false, checkbox: true };
    }
  }
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    if (!/challenges\.cloudflare\.com|turnstile|cf-challenge/i.test(`${frame.src} ${frame.id} ${frame.title}`)) continue;
    const r = frame.getBoundingClientRect();
    if (r.width < 24 || r.height < 16) continue;
    return { x: r.x + Math.min(30, r.width / 2), y: r.y + r.height / 2, label: "challenge-iframe", iframe: true };
  }
  const container = document.querySelector("#challenge-stage, #cf-challenge-running, #challenge-running, .cf-turnstile, #turnstile-wrapper");
  if (container) {
    const r = container.getBoundingClientRect();
    if (r.width >= 20 && r.height >= 15) {
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: "challenge-stage", iframe: false };
    }
  }
  return null;
})()
"""

_READ_SNAPSHOT_SOURCE = r"""
(() => ({
  title: document.title || "",
  text: (document.body && document.body.innerText) || "",
  html: document.documentElement ? document.documentElement.outerHTML.slice(0, 120000) : "",
  url: String(location.href),
}))()
"""


def _cookie_names(page: Any) -> list[str]:
    try:
        context = page.context
        getter = context.cookies if not callable(context) else context().cookies
        cookies = getter()
        return [c.get("name", "") for c in cookies if isinstance(c, Mapping)]
    except BaseException:
        return []


async def _cookie_names_async(page: Any) -> list[str]:
    try:
        context = page.context
        context = context() if callable(context) else context
        cookies = await context.cookies()
        return [c.get("name", "") for c in cookies if isinstance(c, Mapping)]
    except BaseException:
        return []


def read_shield_observation(page: Any, *, status: int | None = None) -> dict[str, Any]:
    """Read the page as the classifier sees it (title, visible text, HTML, cookie names)."""
    try:
        snapshot = page.evaluate(_READ_SNAPSHOT_SOURCE)
    except BaseException:
        snapshot = {"title": "", "text": "", "html": "", "url": ""}
    if not isinstance(snapshot, Mapping):
        snapshot = {"title": "", "text": "", "html": "", "url": ""}
    cookies = _cookie_names(page)
    verdict = classify_shield(
        {
            "url": snapshot.get("url"),
            "title": snapshot.get("title"),
            "text": snapshot.get("text"),
            "html": snapshot.get("html"),
            "status": status,
            "cookies": cookies,
        }
    )
    return {"verdict": verdict, "snapshot": snapshot, "cookies": cookies}


async def read_shield_observation_async(page: Any, *, status: int | None = None) -> dict[str, Any]:
    """Async mirror of :func:`read_shield_observation`."""
    try:
        snapshot = await page.evaluate(_READ_SNAPSHOT_SOURCE)
    except BaseException:
        snapshot = {"title": "", "text": "", "html": "", "url": ""}
    if not isinstance(snapshot, Mapping):
        snapshot = {"title": "", "text": "", "html": "", "url": ""}
    cookies = await _cookie_names_async(page)
    verdict = classify_shield(
        {
            "url": snapshot.get("url"),
            "title": snapshot.get("title"),
            "text": snapshot.get("text"),
            "html": snapshot.get("html"),
            "status": status,
            "cookies": cookies,
        }
    )
    return {"verdict": verdict, "snapshot": snapshot, "cookies": cookies}


def _has_slider_marker(html: Any) -> bool:
    import re

    return bool(re.search(r"captcha__puzzle|captcha-delivery|class=[\"'][^\"']*\bslider|id=[\"'][^\"']*slider|\bpuzzle\b", str(html or ""), re.I))


def actions_for_shield(verdict: Mapping[str, Any] | None, *, html: str = "") -> list[str]:
    """Which interactions are worth trying for a shield. Empty means "waiting is the only lever"."""
    if not verdict or verdict.get("kind") != "challenge":
        return []
    vendor = verdict.get("vendor")
    if vendor == "cloudflare":
        return ["click", "nudge"]
    if vendor == "perimeterx":
        return ["hold", "drag"]
    if vendor == "datadome":
        return ["drag", "scroll"] if _has_slider_marker(html) else ["scroll"]
    if vendor == "imperva":
        return ["scroll"]
    return ["nudge"]


def slider_drag_path(from_pt: Mapping[str, float], to_pt: Mapping[str, float], *, steps: int = 10, rng: Callable[[], float] | None = None) -> list[dict[str, float]]:
    """Human-like slider drag points: eased horizontal travel with a little vertical jitter."""
    rng = rng or create_rng()
    count = max(2, min(24, int(steps)))
    points: list[dict[str, float]] = []
    for index in range(1, count + 1):
        t = index / count
        eased = 1 - (1 - t) ** 2.2
        points.append(
            {
                "x": from_pt["x"] + (to_pt["x"] - from_pt["x"]) * eased,
                "y": from_pt["y"] + (to_pt["y"] - from_pt["y"]) * eased + (rng() - 0.5) * 2.2,
                "t": t,
            }
        )
    return points


def entropy_plan(*, width: int = 1280, height: int = 800, count: int = 10, rng: Callable[[], float] | None = None) -> list[dict[str, float]]:
    """A scatter of pointer positions across the viewport."""
    rng = rng or create_rng()
    plan = []
    for _ in range(max(1, count)):
        plan.append(
            {
                "x": round(width * (0.08 + rng() * 0.84)),
                "y": round(height * (0.08 + rng() * 0.84)),
                "delayMs": round(40 + rng() * 130),
            }
        )
    return plan


def _entropy_points(page: Any, rng: Callable[[], float], count: int) -> list[dict[str, float]]:
    width, height = 1280, 800
    try:
        box = page.viewport_size if hasattr(page, "viewport_size") else None
        if callable(box):
            box = box()
        if isinstance(box, Mapping) and box.get("width") and box.get("height"):
            width, height = box["width"], box["height"]
    except BaseException:
        pass
    return entropy_plan(width=width, height=height, count=count, rng=rng)


async def _press_and_hold_async(page: Any, point: Mapping[str, float], *, hold_ms: int = 1200, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    await mouse.move(point["x"], point["y"], steps=20)
    await mouse.down()
    await asyncio.sleep((hold_ms + rng() * 400) / 1000)
    await mouse.up()


def _press_and_hold(page: Any, point: Mapping[str, float], *, hold_ms: int = 1200, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    mouse.move(point["x"], point["y"], steps=20)
    mouse.down()
    time.sleep((hold_ms + rng() * 400) / 1000)
    mouse.up()


async def _click_point_async(page: Any, point: Mapping[str, float], *, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    await mouse.move(point["x"], point["y"], steps=16)
    await asyncio.sleep(0.02 + rng() * 0.04)
    await mouse.move(point["x"] + 1 + rng() * 2, point["y"] + 1 + rng() * 1.5)
    await asyncio.sleep(0.03 + rng() * 0.05)
    await mouse.move(point["x"], point["y"])
    await asyncio.sleep(0.05 + rng() * 0.09)
    await mouse.down()
    await asyncio.sleep((35 + rng() * 55) / 1000)
    await mouse.up()


def _click_point(page: Any, point: Mapping[str, float], *, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    mouse.move(point["x"], point["y"], steps=16)
    time.sleep(0.02 + rng() * 0.04)
    mouse.move(point["x"] + 1 + rng() * 2, point["y"] + 1 + rng() * 1.5)
    time.sleep(0.03 + rng() * 0.05)
    mouse.move(point["x"], point["y"])
    time.sleep(0.05 + rng() * 0.09)
    mouse.down()
    time.sleep((35 + rng() * 55) / 1000)
    mouse.up()


def _signature(verdict: Mapping[str, Any] | None) -> str:
    verdict = verdict or {}
    return f"{verdict.get('vendor', '')}:{verdict.get('kind', '')}:{verdict.get('status', '')}"


async def settle_shield_async(
    page: Any,
    *,
    status: int | None = None,
    timeout_ms: float = DEFAULT_SHIELD_TIMEOUT_MS,
    poll_interval_ms: float = DEFAULT_SHIELD_POLL_MS,
    stall_ms: float = 8_000,
    action_delay_ms: float = 2_500,
    max_actions: int = 2,
    rng: Callable[[], float] | None = None,
    on_observation: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Wait for a non-Cloudflare shield to clear, interacting only when the vendor shows a control.

    Returns ``{cleared, verdict, waitedMs, actions, reason}``. Stops early on a non-retryable block and once
    the page has gone ``stall_ms * 2`` without changing.
    """
    rng = rng or create_rng()
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    performed: list[str] = []
    last = await read_shield_observation_async(page, status=status)
    last_signature = _signature(last["verdict"])
    last_change_at = started

    def report(phase: str) -> None:
        if callable(on_observation):
            try:
                on_observation({"phase": phase, **last})
            except BaseException:
                pass

    def wants_entropy() -> bool:
        verdict = last["verdict"]
        return verdict.get("vendor") == "cloudflare" and verdict.get("kind") == "challenge"

    report("initial")
    if wants_entropy():
        try:
            await _mouse_entropy_async(page, rng, 1400, 10)
        except BaseException:
            pass

    while time.monotonic() < deadline:
        verdict = last["verdict"]
        if verdict.get("kind") == "ok":
            return _result(True, "ok", last, started, performed)
        if verdict.get("kind") == "block" and verdict.get("retryable") is False:
            return _result(False, "hard-block", last, started, performed)

        if len(performed) < max_actions and (time.monotonic() - started) * 1000 >= action_delay_ms:
            plan = actions_for_shield(verdict, html=(last.get("snapshot") or {}).get("html") or "")
            nxt = next((a for a in plan if a not in performed), None)
            if nxt:
                performed.append(nxt)
                try:
                    await _perform_action_async(page, nxt, rng, verdict)
                except BaseException:
                    pass
                last = await read_shield_observation_async(page, status=status)
                report(f"action:{nxt}")
                last_signature = _signature(last["verdict"])
                last_change_at = time.monotonic()
                continue

        await asyncio.sleep(poll_interval_ms / 1000)
        last = await read_shield_observation_async(page, status=status)
        report("poll")
        if wants_entropy():
            try:
                await _mouse_entropy_async(page, rng, 550, 4)
            except BaseException:
                pass

        signature = _signature(last["verdict"])
        if signature != last_signature:
            last_signature = signature
            last_change_at = time.monotonic()
            continue
        if (time.monotonic() - last_change_at) * 1000 > stall_ms * 2:
            return _result(last["verdict"].get("kind") == "ok", "stalled", last, started, performed)

    return _result(last["verdict"].get("kind") == "ok", "timeout", last, started, performed)


def settle_shield(
    page: Any,
    *,
    status: int | None = None,
    timeout_ms: float = DEFAULT_SHIELD_TIMEOUT_MS,
    poll_interval_ms: float = DEFAULT_SHIELD_POLL_MS,
    stall_ms: float = 8_000,
    action_delay_ms: float = 2_500,
    max_actions: int = 2,
    rng: Callable[[], float] | None = None,
    on_observation: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Synchronous mirror of :func:`settle_shield_async` (for the sync Playwright API)."""
    rng = rng or create_rng()
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    performed: list[str] = []
    last = read_shield_observation(page, status=status)
    last_signature = _signature(last["verdict"])
    last_change_at = started

    def report(phase: str) -> None:
        if callable(on_observation):
            try:
                on_observation({"phase": phase, **last})
            except BaseException:
                pass

    def wants_entropy() -> bool:
        verdict = last["verdict"]
        return verdict.get("vendor") == "cloudflare" and verdict.get("kind") == "challenge"

    report("initial")
    if wants_entropy():
        try:
            _mouse_entropy(page, rng, 1400, 10)
        except BaseException:
            pass

    while time.monotonic() < deadline:
        verdict = last["verdict"]
        if verdict.get("kind") == "ok":
            return _result(True, "ok", last, started, performed)
        if verdict.get("kind") == "block" and verdict.get("retryable") is False:
            return _result(False, "hard-block", last, started, performed)

        if len(performed) < max_actions and (time.monotonic() - started) * 1000 >= action_delay_ms:
            plan = actions_for_shield(verdict, html=(last.get("snapshot") or {}).get("html") or "")
            nxt = next((a for a in plan if a not in performed), None)
            if nxt:
                performed.append(nxt)
                try:
                    _perform_action(page, nxt, rng, verdict)
                except BaseException:
                    pass
                last = read_shield_observation(page, status=status)
                report(f"action:{nxt}")
                last_signature = _signature(last["verdict"])
                last_change_at = time.monotonic()
                continue

        time.sleep(poll_interval_ms / 1000)
        last = read_shield_observation(page, status=status)
        report("poll")
        if wants_entropy():
            try:
                _mouse_entropy(page, rng, 550, 4)
            except BaseException:
                pass

        signature = _signature(last["verdict"])
        if signature != last_signature:
            last_signature = signature
            last_change_at = time.monotonic()
            continue
        if (time.monotonic() - last_change_at) * 1000 > stall_ms * 2:
            return _result(last["verdict"].get("kind") == "ok", "stalled", last, started, performed)

    return _result(last["verdict"].get("kind") == "ok", "timeout", last, started, performed)


def _result(cleared: bool, reason: str, last: Mapping[str, Any], started: float, performed: list[str]) -> dict[str, Any]:
    return {
        "cleared": cleared,
        "verdict": last["verdict"],
        "waitedMs": (time.monotonic() - started) * 1000,
        "actions": list(performed),
        "reason": reason,
    }


def _drag_points(target: Mapping[str, Any]) -> tuple[Mapping[str, float], Mapping[str, float]]:
    return target["from"], target["to"]


def _is_drag_target(value: Any) -> bool:
    return isinstance(value, Mapping) and isinstance(value.get("from"), Mapping) and isinstance(value.get("to"), Mapping)


async def _mouse_entropy_async(page: Any, rng: Callable[[], float], duration_ms: float, count: int) -> list[dict[str, float]]:
    mouse = getattr(page, "mouse", None)
    if mouse is None or not hasattr(mouse, "move"):
        return []
    plan = _entropy_points(page, rng, count)
    started = time.monotonic()
    trace: list[dict[str, float]] = []
    for point in plan:
        if (time.monotonic() - started) * 1000 > duration_ms:
            break
        try:
            await mouse.move(point["x"], point["y"])
        except BaseException:
            break
        trace.append(point)
        await asyncio.sleep(point["delayMs"] / 1000)
    return trace


def _mouse_entropy(page: Any, rng: Callable[[], float], duration_ms: float, count: int) -> list[dict[str, float]]:
    mouse = getattr(page, "mouse", None)
    if mouse is None or not hasattr(mouse, "move"):
        return []
    plan = _entropy_points(page, rng, count)
    started = time.monotonic()
    trace: list[dict[str, float]] = []
    for point in plan:
        if (time.monotonic() - started) * 1000 > duration_ms:
            break
        try:
            mouse.move(point["x"], point["y"])
        except BaseException:
            break
        trace.append(point)
        time.sleep(point["delayMs"] / 1000)
    return trace


async def _drag_slider_async(page: Any, target: Mapping[str, Any], *, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    from_pt, to_pt = _drag_points(target)
    await mouse.move(from_pt["x"], from_pt["y"], steps=16)
    await asyncio.sleep((70 + rng() * 110) / 1000)
    await mouse.down()
    await asyncio.sleep((60 + rng() * 80) / 1000)
    for point in slider_drag_path(from_pt, to_pt, steps=10, rng=rng):
        await mouse.move(point["x"], point["y"])
        await asyncio.sleep((10 + rng() * 22) / 1000)
    await asyncio.sleep((90 + rng() * 130) / 1000)
    await mouse.up()


def _drag_slider(page: Any, target: Mapping[str, Any], *, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    from_pt, to_pt = _drag_points(target)
    mouse.move(from_pt["x"], from_pt["y"], steps=16)
    time.sleep((70 + rng() * 110) / 1000)
    mouse.down()
    time.sleep((60 + rng() * 80) / 1000)
    for point in slider_drag_path(from_pt, to_pt, steps=10, rng=rng):
        mouse.move(point["x"], point["y"])
        time.sleep((10 + rng() * 22) / 1000)
    time.sleep((90 + rng() * 130) / 1000)
    mouse.up()


async def _perform_action_async(page: Any, action: str, rng: Callable[[], float], verdict: Mapping[str, Any] | None = None) -> None:
    if action == "click":
        point = await page.evaluate(_FIND_TURNSTILE_SOURCE)
        if isinstance(point, Mapping) and "x" in point and "y" in point:
            await _click_point_async(page, point, rng=rng)
        return
    if action == "hold":
        point = await page.evaluate(_FIND_HOLD_SOURCE)
        if isinstance(point, Mapping) and "x" in point and "y" in point:
            await _press_and_hold_async(page, point, rng=rng)
        return
    if action == "drag":
        source = _FIND_PX_DRAG_SOURCE if (verdict or {}).get("vendor") == "perimeterx" else _FIND_DATADOME_DRAG_SOURCE
        target = await page.evaluate(source)
        if not _is_drag_target(target):
            other = _FIND_DATADOME_DRAG_SOURCE if source == _FIND_PX_DRAG_SOURCE else _FIND_PX_DRAG_SOURCE
            target = await page.evaluate(other)
        if _is_drag_target(target):
            await _drag_slider_async(page, target, rng=rng)
        return
    if action == "scroll":
        await page.mouse.wheel(0, 120 + int(rng() * 180))
        return
    await page.mouse.move(120 + rng() * 400, 160 + rng() * 300, steps=12)


def _perform_action(page: Any, action: str, rng: Callable[[], float], verdict: Mapping[str, Any] | None = None) -> None:
    if action == "click":
        point = page.evaluate(_FIND_TURNSTILE_SOURCE)
        if isinstance(point, Mapping) and "x" in point and "y" in point:
            _click_point(page, point, rng=rng)
        return
    if action == "hold":
        point = page.evaluate(_FIND_HOLD_SOURCE)
        if isinstance(point, Mapping) and "x" in point and "y" in point:
            _press_and_hold(page, point, rng=rng)
        return
    if action == "drag":
        source = _FIND_PX_DRAG_SOURCE if (verdict or {}).get("vendor") == "perimeterx" else _FIND_DATADOME_DRAG_SOURCE
        target = page.evaluate(source)
        if not _is_drag_target(target):
            other = _FIND_DATADOME_DRAG_SOURCE if source == _FIND_PX_DRAG_SOURCE else _FIND_PX_DRAG_SOURCE
            target = page.evaluate(other)
        if _is_drag_target(target):
            _drag_slider(page, target, rng=rng)
        return
    if action == "scroll":
        page.mouse.wheel(0, 120 + int(rng() * 180))
        return
    page.mouse.move(120 + rng() * 400, 160 + rng() * 300, steps=12)
