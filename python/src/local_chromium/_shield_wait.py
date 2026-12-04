"""Cross-shield settlement (Python SDK).

Mirror of ``packages/standard-chromium-local/shield-wait.js``. Cloudflare is handled by
``_behavior.wait_for_clearance``; this module covers the other vendors:

* DataDome - a ``captcha-delivery.com`` iframe, or an interstitial that clears itself
* PerimeterX - a "Press & Hold to confirm you are a human" button, or a ``px-captcha`` slider
* Imperva - an ``_Incapsula_Resource`` reload loop that clears after its JS runs
* Kasada - a script-driven challenge that clears after POSTing telemetry

The default is to wait and re-observe; interaction is only attempted for a shield that renders a control, and
always through user-like pointer movement. ``settle_shield`` never navigates away and gives up when the page
stops changing, so the caller gets a real verdict instead of a spin.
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
  for (const host of document.querySelectorAll("#px-captcha, [class~='px-captcha'], [class^='px-captcha-']")) {
    if (/refid|message/i.test(String(host.className || ""))) continue;
    const frame = host.querySelector("iframe");
    if (visible(frame)) return { ...point(frame), label: "px-captcha-iframe", iframe: true };
    if (visible(host)) return { ...point(host), label: String(host.className || host.id || "px-captcha").slice(0, 40), iframe: false };
  }
  const wants = /press\s*(and|&)\s*hold/i;
  const cands = [];
  for (const node of document.querySelectorAll("div, button, [role=button], input[type=button]")) {
    const cls = String(node.className || "");
    if (/refid|message/i.test(cls)) continue;
    if (!wants.test(`${node.textContent || ""} ${node.getAttribute("aria-label") || ""}`)) continue;
    if (!visible(node)) continue;
    const r = node.getBoundingClientRect();
    cands.push({ ...point(node), area: r.width * r.height, label: cls.slice(0, 40) });
  }
  cands.sort((a, b) => a.area - b.area);
  if (cands.length) return { x: cands[0].x, y: cands[0].y, label: cands[0].label, iframe: false };
  for (const frame of document.querySelectorAll("iframe")) {
    if (!/captcha|px-captcha|pxchk|captcha-delivery/i.test(`${frame.src} ${frame.className} ${frame.id}`)) continue;
    if (visible(frame)) return { ...point(frame), label: "captcha-frame", iframe: true };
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


def actions_for_shield(verdict: Mapping[str, Any] | None) -> list[str]:
    """Which interactions are worth trying for a shield. Empty means "waiting is the only lever"."""
    if not verdict or verdict.get("kind") != "challenge":
        return []
    vendor = verdict.get("vendor")
    if vendor == "perimeterx":
        return ["hold"]
    if vendor in ("datadome", "imperva"):
        return ["scroll"]
    return ["nudge"]


async def _press_and_hold_async(page: Any, point: Mapping[str, float], *, hold_ms: int = 1200, rng: Callable[[], float]) -> None:
    mouse = page.mouse
    await mouse.move(point["x"], point["y"], steps=20)
    await mouse.down()
    await asyncio.sleep((hold_ms + rng() * 400) / 1000)
    await mouse.up()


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

    report("initial")

    while time.monotonic() < deadline:
        verdict = last["verdict"]
        if verdict.get("kind") == "ok":
            return _result(True, "ok", last, started, performed)
        if verdict.get("kind") == "block" and verdict.get("retryable") is False:
            return _result(False, "hard-block", last, started, performed)

        if len(performed) < max_actions and (time.monotonic() - started) * 1000 >= action_delay_ms:
            plan = actions_for_shield(verdict)
            nxt = next((a for a in plan if a not in performed), None)
            if nxt:
                performed.append(nxt)
                await _perform_action_async(page, nxt, rng)
                last = await read_shield_observation_async(page, status=status)
                report(f"action:{nxt}")
                last_signature = _signature(last["verdict"])
                last_change_at = time.monotonic()
                continue

        await asyncio.sleep(poll_interval_ms / 1000)
        last = await read_shield_observation_async(page, status=status)
        report("poll")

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

    report("initial")

    while time.monotonic() < deadline:
        verdict = last["verdict"]
        if verdict.get("kind") == "ok":
            return _result(True, "ok", last, started, performed)
        if verdict.get("kind") == "block" and verdict.get("retryable") is False:
            return _result(False, "hard-block", last, started, performed)

        if len(performed) < max_actions and (time.monotonic() - started) * 1000 >= action_delay_ms:
            plan = actions_for_shield(verdict)
            nxt = next((a for a in plan if a not in performed), None)
            if nxt:
                performed.append(nxt)
                _perform_action(page, nxt, rng)
                last = read_shield_observation(page, status=status)
                report(f"action:{nxt}")
                last_signature = _signature(last["verdict"])
                last_change_at = time.monotonic()
                continue

        time.sleep(poll_interval_ms / 1000)
        last = read_shield_observation(page, status=status)
        report("poll")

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


async def _perform_action_async(page: Any, action: str, rng: Callable[[], float]) -> None:
    if action == "hold":
        point = await page.evaluate(_FIND_HOLD_SOURCE)
        if point:
            await _press_and_hold_async(page, point, rng=rng)
        return
    if action == "scroll":
        await page.mouse.wheel(0, 120 + int(rng() * 180))
        return
    await page.mouse.move(120 + rng() * 400, 160 + rng() * 300, steps=12)


def _perform_action(page: Any, action: str, rng: Callable[[], float]) -> None:
    if action == "hold":
        point = page.evaluate(_FIND_HOLD_SOURCE)
        if point:
            mouse = page.mouse
            mouse.move(point["x"], point["y"], steps=20)
            mouse.down()
            time.sleep((1200 + rng() * 400) / 1000)
            mouse.up()
        return
    if action == "scroll":
        page.mouse.wheel(0, 120 + int(rng() * 180))
        return
    page.mouse.move(120 + rng() * 400, 160 + rng() * 300, steps=12)
