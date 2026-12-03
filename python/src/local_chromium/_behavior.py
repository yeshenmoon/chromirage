"""Human-like input and challenge observation for the Python SDK.

Same model as packages/standard-chromium-local/behavior.js: Bezier pointer paths with jitter and
Fitts-like timing, uneven wheel bursts, clearance polling with a reload assist, and a single humanised
click on a Turnstile checkbox. Pure helpers are shared by the sync and async drivers.
"""

from __future__ import annotations

import math
import re
import time
from typing import Any, Callable

from ._diagnostics import classify_page_observation

CLEARANCE_COOKIE = "cf_clearance"
POLL_DEFAULT_MS = 500

INTERSTITIAL_TITLE = re.compile(
    r"just a moment|attention required|checking your browser|verifying|one more step|please wait|security check",
    re.IGNORECASE,
)

# Challenge-scoped selectors first: a bare input[type="checkbox"] also matches cookie-consent and
# subscribe boxes elsewhere on the interstitial, which must never be clicked before the real widget.
CHECKBOX_SELECTORS = (
    "#challenge-stage input[type='checkbox']",
    ".cb-lb input[type='checkbox']",
    "label.cb-lb",
    ".cf-turnstile",
    "#turnstile-wrapper",
)

TURNSTILE_IFRAME_SELECTORS = (
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[title*="Widget"]',
    'iframe[src*="turnstile"]',
)

_MASK = 0xFFFFFFFF


def create_rng(source: Any = None) -> Callable[[], float]:
    """mulberry32; accepts a callable, a number, or nothing."""
    if callable(source):
        return source
    if source is None:
        import random as _random

        # Mirror behavior.js: Date.now() ^ (Math.random() * 0xffffffff) — two default RNGs created in
        # the same millisecond must not produce identical sequences.
        state = (int(time.time() * 1000) ^ int(_random.random() * 0xFFFFFFFF)) & _MASK
    else:
        state = int(source) & _MASK

    def random() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & _MASK
        t = state
        t = ((t ^ (t >> 15)) * (t | 1)) & _MASK
        t = (t ^ (t + (((t ^ (t >> 7)) * (t | 61)) & _MASK))) & _MASK
        return ((t ^ (t >> 14)) & _MASK) / 4294967296

    return random


def _ease_in_out_quad(t: float) -> float:
    return 2 * t * t if t < 0.5 else 1 - pow(-2 * t + 2, 2) / 2


def bezier_path(
    origin: dict[str, float],
    target: dict[str, float],
    *,
    steps: int = 26,
    rng: Callable[[], float] | None = None,
    curvature: float = 0.18,
) -> list[dict[str, float]]:
    """Cubic Bezier path with a modest bow, ease-in/out timing and per-step jitter."""
    if not origin or not target:
        raise TypeError("bezier_path requires from and to points")
    random = create_rng(rng)
    dx = target["x"] - origin["x"]
    dy = target["y"] - origin["y"]
    distance = math.hypot(dx, dy)
    if distance < 0.5:
        return [{"x": target["x"], "y": target["y"], "t": 1.0, "delayMs": 0.0}]
    bow = min(140.0, max(8.0, distance * curvature))
    normal_x = 0.0 if distance == 0 else -dy / distance
    normal_y = 0.0 if distance == 0 else dx / distance
    bend = (random() - 0.5) * bow
    control1 = {
        "x": origin["x"] + dx * 0.3 + normal_x * bend,
        "y": origin["y"] + dy * 0.3 + normal_y * bend,
    }
    control2 = {
        "x": origin["x"] + dx * 0.7 + normal_x * bend * 0.6,
        "y": origin["y"] + dy * 0.7 + normal_y * bend * 0.6,
    }
    points: list[dict[str, float]] = []
    previous = dict(origin)
    for index in range(1, steps + 1):
        t = index / steps
        eased = _ease_in_out_quad(t)
        inverse = 1 - eased
        x = (
            inverse * inverse * inverse * origin["x"]
            + 3 * inverse * inverse * eased * control1["x"]
            + 3 * inverse * eased * eased * control2["x"]
            + eased * eased * eased * target["x"]
        )
        y = (
            inverse * inverse * inverse * origin["y"]
            + 3 * inverse * inverse * eased * control1["y"]
            + 3 * inverse * eased * eased * control2["y"]
            + eased * eased * eased * target["y"]
        )
        jitter_x = (random() - 0.5) * min(1.6, distance / 120)
        jitter_y = (random() - 0.5) * min(1.6, distance / 120)
        point = {"x": x + jitter_x, "y": y + jitter_y}
        step_distance = math.hypot(point["x"] - previous["x"], point["y"] - previous["y"])
        points.append({**point, "t": t, "delayMs": round(6 + step_distance * 1.6 + random() * 12)})
        previous = point
    return points


def pointer_duration_ms(origin: dict[str, float], target: dict[str, float], *, rng: Any = None) -> int:
    random = create_rng(rng)
    distance = math.hypot(target.get("x", 0) - origin.get("x", 0), target.get("y", 0) - origin.get("y", 0))
    base = 180 + 260 * math.log2(1 + distance / 30)
    return round(base * (0.85 + random() * 0.4))


def scroll_plan(total_delta: float, *, rng: Any = None, steps: int = 4) -> list[dict[str, float]]:
    random = create_rng(rng)
    count = max(1, steps)
    weights = [1 / (index + 1) for index in range(count)]
    weight_sum = sum(weights)
    remaining = total_delta
    plan: list[dict[str, float]] = []
    for index in range(count):
        share = remaining if index == count - 1 else round(total_delta * weights[index] / weight_sum)
        remaining -= share
        plan.append({"deltaY": share, "pauseMs": round(70 + random() * 260 + abs(share) * 0.6)})
    return plan


def _sleep(ms: float) -> None:
    if ms > 0:
        time.sleep(ms / 1000)


def is_challenge_status(status: Any) -> bool:
    return status in ("interstitial", "interstitial_timeout")


def looks_cleared(state: dict[str, Any]) -> bool:
    status = state.get("status")
    if status == "ok":
        return True
    if not is_challenge_status(status):
        return False
    return not INTERSTITIAL_TITLE.search(str(state.get("title") or ""))


CHALLENGE_LAYERS = {
    "ok": "ok",
    "interstitial": "challenge",
    "interstitial_timeout": "challenge",
    "blocked": "fingerprint",
    "tls_error": "tls",
    "proxy_error": "proxy",
    "network_error": "transport",
    "timeout": "transport",
}


def challenge_layer(result: Mapping[str, Any] | None) -> str:  # type: ignore[name-defined]
    if not result:
        return "unknown"
    status = result.get("status")
    if not status:
        return "unknown"
    return CHALLENGE_LAYERS.get(status, "other")


def _cookies_for(page: Any, url: str | None) -> list[str]:
    context = getattr(page, "context", None)
    if context is None:
        return []
    try:
        target = url or page.url
        cookies = context.cookies([target]) if target and target.startswith(("http://", "https://")) else context.cookies()
        return [cookie.get("name", "") for cookie in cookies]
    except BaseException:
        return []


def _classify_state(title: str, html: str, final_url: str, cookies: list[str]) -> dict[str, Any]:
    classification = classify_page_observation(title=title, html_snippet=html, final_url=final_url)
    return {
        "title": title,
        "finalUrl": final_url,
        "cookies": cookies,
        "status": classification["status"],
        "indicators": classification["indicators"],
    }


def _read_state(page: Any, url: str | None = None) -> dict[str, Any]:
    final_url = ""
    try:
        final_url = page.url
    except BaseException:
        pass
    title = ""
    try:
        title = page.title()
    except BaseException:
        pass
    html = ""
    try:
        html = str(page.content())[:16384]
    except BaseException:
        pass
    return _classify_state(title, html, final_url, _cookies_for(page, url))


async def _read_state_async(page: Any, url: str | None = None) -> dict[str, Any]:
    final_url = ""
    try:
        final_url = page.url
    except BaseException:
        pass
    title = ""
    try:
        title = await page.title()
    except BaseException:
        pass
    html = ""
    try:
        html = str(await page.content())[:16384]
    except BaseException:
        pass
    context = getattr(page, "context", None)
    cookies: list[str] = []
    if context is not None:
        try:
            target = url or final_url
            listed = await context.cookies([target]) if target and target.startswith(("http://", "https://")) else await context.cookies()
            cookies = [cookie.get("name", "") for cookie in listed]
        except BaseException:
            cookies = []
    return _classify_state(title, html, final_url, cookies)


def _clearance_summary(state: dict[str, Any], cleared: bool, reason: str, started: float) -> dict[str, Any]:
    return {
        "cleared": cleared,
        "reason": reason,
        "waitedMs": round((time.monotonic() - started) * 1000),
        "cookieNames": [name for name in state.get("cookies", []) if name in ("cf_clearance", "__cf_bm")],
        "status": state.get("status"),
        "title": state.get("title"),
        "finalUrl": state.get("finalUrl"),
    }


def _cleared_reason(state: dict[str, Any], has_cookie: bool) -> str:
    if not has_cookie:
        return "the interstitial cleared without a cf_clearance cookie"
    if is_challenge_status(state.get("status")):
        return "cf_clearance is set and the page is back to the site title"
    return "cf_clearance cookie present and the interstitial is gone"


def wait_for_clearance(
    page: Any,
    *,
    url: str | None = None,
    timeout_ms: float = 60000,
    poll_interval_ms: float = POLL_DEFAULT_MS,
    require_cookie: bool = True,
) -> dict[str, Any]:
    """Poll until the clearance cookie appears and the page is no longer an interstitial."""
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    reloads = 0
    last = {"cookies": [], "status": "unknown", "title": "", "finalUrl": ""}
    while True:
        last = _read_state(page, url)
        has_cookie = CLEARANCE_COOKIE in last["cookies"]
        if has_cookie and is_challenge_status(last.get("status")) and reloads < 2:
            reloads += 1
            try:
                page.goto(url or last.get("finalUrl"), wait_until="domcontentloaded", timeout=max(5000, min(20000, timeout_ms)))
            except BaseException:
                pass
            continue
        if (has_cookie or not require_cookie) and looks_cleared(last):
            return _clearance_summary(last, True, _cleared_reason(last, has_cookie), started)
        if time.monotonic() >= deadline:
            break
        _sleep(min(poll_interval_ms, max(50, (deadline - time.monotonic()) * 1000)))
    return _clearance_summary(last, False, "timed out waiting for cf_clearance and a non-interstitial page", started)


async def wait_for_clearance_async(
    page: Any,
    *,
    url: str | None = None,
    timeout_ms: float = 60000,
    poll_interval_ms: float = POLL_DEFAULT_MS,
    require_cookie: bool = True,
) -> dict[str, Any]:
    import asyncio

    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    reloads = 0
    last = {"cookies": [], "status": "unknown", "title": "", "finalUrl": ""}
    while True:
        last = await _read_state_async(page, url)
        has_cookie = CLEARANCE_COOKIE in last["cookies"]
        if has_cookie and is_challenge_status(last.get("status")) and reloads < 2:
            reloads += 1
            try:
                await page.goto(url or last.get("finalUrl"), wait_until="domcontentloaded", timeout=max(5000, min(20000, timeout_ms)))
            except BaseException:
                pass
            continue
        if (has_cookie or not require_cookie) and looks_cleared(last):
            return _clearance_summary(last, True, _cleared_reason(last, has_cookie), started)
        if time.monotonic() >= deadline:
            break
        await asyncio.sleep(min(poll_interval_ms, max(50, (deadline - time.monotonic()) * 1000)) / 1000)
    return _clearance_summary(last, False, "timed out waiting for cf_clearance and a non-interstitial page", started)


def _visible_box(element: Any) -> dict[str, float] | None:
    try:
        if element.is_visible() is False:
            return None
        return element.bounding_box()
    except BaseException:
        return None


def locate_turnstile(page: Any) -> dict[str, Any]:
    """Locate the Turnstile control (main-document checkbox first, then the challenge iframe)."""
    for selector in CHECKBOX_SELECTORS:
        try:
            handles = page.query_selector_all(selector)
        except BaseException:
            handles = []
        for handle in handles:
            box = _visible_box(handle)
            if not box or box["width"] < 4 or box["height"] < 4:
                continue
            return {
                "found": True,
                "kind": "checkbox",
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + min(14, box["width"] / 2), "y": box["y"] + box["height"] / 2},
            }
    for selector in TURNSTILE_IFRAME_SELECTORS:
        try:
            handles = page.query_selector_all(selector)
        except BaseException:
            handles = []
        for handle in handles:
            try:
                box = handle.bounding_box()
            except BaseException:
                box = None
            if not box or box["width"] < 30 or box["height"] < 20:
                continue
            inset_x = min(30, max(12, box["width"] * 0.06))
            return {
                "found": True,
                "kind": "iframe",
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + inset_x, "y": box["y"] + box["height"] / 2},
            }
    return {"found": False, "kind": None, "selector": None, "box": None, "point": None}


async def locate_turnstile_async(page: Any) -> dict[str, Any]:
    for selector in CHECKBOX_SELECTORS:
        try:
            handles = await page.query_selector_all(selector)
        except BaseException:
            handles = []
        for handle in handles:
            try:
                visible = await handle.is_visible()
                box = None if visible is False else await handle.bounding_box()
            except BaseException:
                box = None
            if not box or box["width"] < 4 or box["height"] < 4:
                continue
            return {
                "found": True,
                "kind": "checkbox",
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + min(14, box["width"] / 2), "y": box["y"] + box["height"] / 2},
            }
    for selector in TURNSTILE_IFRAME_SELECTORS:
        try:
            handles = await page.query_selector_all(selector)
        except BaseException:
            handles = []
        for handle in handles:
            try:
                box = await handle.bounding_box()
            except BaseException:
                box = None
            if not box or box["width"] < 30 or box["height"] < 20:
                continue
            inset_x = min(30, max(12, box["width"] * 0.06))
            return {
                "found": True,
                "kind": "iframe",
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + inset_x, "y": box["y"] + box["height"] / 2},
            }
    return {"found": False, "kind": None, "selector": None, "box": None, "point": None}


def human_mouse_move(
    page: Any,
    target: dict[str, float],
    *,
    origin: dict[str, float] | None = None,
    rng: Any = None,
    steps: int = 26,
    settle_pause_ms: float | None = None,
) -> dict[str, Any]:
    random = create_rng(rng)
    start = origin or {"x": round(40 + random() * 120), "y": round(40 + random() * 120)}
    path = bezier_path(start, target, steps=steps, rng=random)
    started = time.monotonic()
    last = dict(start)
    for point in path:
        page.mouse.move(point["x"], point["y"])
        last = point
        _sleep(point["delayMs"])
    pause = settle_pause_ms if settle_pause_ms is not None else round(40 + random() * 160)
    _sleep(pause)
    return {
        "from": start,
        "to": {"x": last["x"], "y": last["y"]},
        "points": len(path),
        "durationMs": round((time.monotonic() - started) * 1000),
        "pausedMs": pause,
    }


async def human_mouse_move_async(page: Any, target: dict[str, float], **kwargs: Any) -> dict[str, Any]:
    import asyncio

    random = create_rng(kwargs.get("rng"))
    origin = kwargs.get("origin")
    steps = kwargs.get("steps", 26)
    start = origin or {"x": round(40 + random() * 120), "y": round(40 + random() * 120)}
    path = bezier_path(start, target, steps=steps, rng=random)
    started = time.monotonic()
    last = dict(start)
    for point in path:
        await page.mouse.move(point["x"], point["y"])
        last = point
        await asyncio.sleep(point["delayMs"] / 1000)
    pause = kwargs.get("settle_pause_ms")
    pause = round(40 + random() * 160) if pause is None else pause
    await asyncio.sleep(pause / 1000)
    return {
        "from": start,
        "to": {"x": last["x"], "y": last["y"]},
        "points": len(path),
        "durationMs": round((time.monotonic() - started) * 1000),
        "pausedMs": pause,
    }


def human_hover_jitter(page: Any, point: dict[str, float], *, rng: Any = None) -> None:
    random = create_rng(rng)
    wobble = 1 + random() * 2.5
    page.mouse.move(point["x"] + wobble, point["y"] + wobble * 0.6)
    _sleep(20 + random() * 40)
    page.mouse.move(point["x"], point["y"])
    _sleep(30 + random() * 90)


async def human_hover_jitter_async(page: Any, point: dict[str, float], *, rng: Any = None) -> None:
    import asyncio

    random = create_rng(rng)
    wobble = 1 + random() * 2.5
    await page.mouse.move(point["x"] + wobble, point["y"] + wobble * 0.6)
    await asyncio.sleep((20 + random() * 40) / 1000)
    await page.mouse.move(point["x"], point["y"])
    await asyncio.sleep((30 + random() * 90) / 1000)


def human_scroll(page: Any, *, delta_y: float = 400, rng: Any = None, steps: int = 4) -> dict[str, Any]:
    random = create_rng(rng)
    plan = scroll_plan(delta_y, rng=random, steps=steps)
    scrolled = 0
    for burst in plan:
        page.mouse.wheel(0, burst["deltaY"])
        scrolled += burst["deltaY"]
        _sleep(burst["pauseMs"])
    return {"bursts": plan, "scrolled": scrolled}


async def human_scroll_async(page: Any, *, delta_y: float = 400, rng: Any = None, steps: int = 4) -> dict[str, Any]:
    import asyncio

    random = create_rng(rng)
    plan = scroll_plan(delta_y, rng=random, steps=steps)
    scrolled = 0
    for burst in plan:
        await page.mouse.wheel(0, burst["deltaY"])
        scrolled += burst["deltaY"]
        await asyncio.sleep(burst["pauseMs"] / 1000)
    return {"bursts": plan, "scrolled": scrolled}


def human_pause(rng: Any = None, *, min_ms: float = 400, max_ms: float = 1600) -> float:
    random = create_rng(rng)
    duration = round(min_ms + random() * max(0, max_ms - min_ms))
    _sleep(duration)
    return duration


async def human_pause_async(rng: Any = None, *, min_ms: float = 400, max_ms: float = 1600) -> float:
    import asyncio

    random = create_rng(rng)
    duration = round(min_ms + random() * max(0, max_ms - min_ms))
    await asyncio.sleep(duration / 1000)
    return duration


def solve_turnstile(
    page: Any,
    *,
    url: str | None = None,
    timeout_ms: float = 60000,
    poll_interval_ms: float = POLL_DEFAULT_MS,
    require_cookie: bool = True,
    rng: Any = None,
) -> dict[str, Any]:
    """Move to the control, hover, click once, then wait for release or timeout."""
    random = create_rng(rng)
    steps: list[dict[str, Any]] = []
    started = time.monotonic()
    located = locate_turnstile(page)
    if not located["found"]:
        return {"attempted": False, "clicked": False, "cleared": False, "steps": steps, "waitedMs": 0, "located": located, "result": None}
    steps.append({"step": "located", "kind": located["kind"], "selector": located["selector"], "point": located["point"]})
    origin = {"x": round(20 + random() * 200), "y": round(20 + random() * 160)}
    move = human_mouse_move(page, located["point"], origin=origin, rng=random)
    steps.append({"step": "moved", "points": move["points"], "durationMs": move["durationMs"]})
    _sleep(60 + random() * 220)
    human_hover_jitter(page, located["point"], rng=random)
    steps.append({"step": "hovered"})
    _sleep(80 + random() * 200)
    clicked = False
    try:
        page.mouse.down(button="left")
        _sleep(55 + random() * 70)
        page.mouse.up(button="left")
        clicked = True
        steps.append({"step": "clicked", "point": located["point"]})
    except BaseException as error:
        steps.append({"step": "click-failed", "error": str(error)})
    remaining = max(1000, timeout_ms - (time.monotonic() - started) * 1000)
    result = wait_for_clearance(page, url=url, timeout_ms=remaining, poll_interval_ms=poll_interval_ms, require_cookie=require_cookie)
    steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"]})
    return {
        "attempted": True,
        "clicked": clicked,
        "cleared": result["cleared"],
        "steps": steps,
        "waitedMs": round((time.monotonic() - started) * 1000),
        "located": located,
        "result": result,
    }


async def solve_turnstile_async(
    page: Any,
    *,
    url: str | None = None,
    timeout_ms: float = 60000,
    poll_interval_ms: float = POLL_DEFAULT_MS,
    require_cookie: bool = True,
    rng: Any = None,
) -> dict[str, Any]:
    import asyncio

    random = create_rng(rng)
    steps: list[dict[str, Any]] = []
    started = time.monotonic()
    located = await locate_turnstile_async(page)
    if not located["found"]:
        return {"attempted": False, "clicked": False, "cleared": False, "steps": steps, "waitedMs": 0, "located": located, "result": None}
    steps.append({"step": "located", "kind": located["kind"], "selector": located["selector"], "point": located["point"]})
    origin = {"x": round(20 + random() * 200), "y": round(20 + random() * 160)}
    move = await human_mouse_move_async(page, located["point"], origin=origin, rng=random)
    steps.append({"step": "moved", "points": move["points"], "durationMs": move["durationMs"]})
    await asyncio.sleep((60 + random() * 220) / 1000)
    await human_hover_jitter_async(page, located["point"], rng=random)
    steps.append({"step": "hovered"})
    await asyncio.sleep((80 + random() * 200) / 1000)
    clicked = False
    try:
        await page.mouse.down(button="left")
        await asyncio.sleep((55 + random() * 70) / 1000)
        await page.mouse.up(button="left")
        clicked = True
        steps.append({"step": "clicked", "point": located["point"]})
    except BaseException as error:
        steps.append({"step": "click-failed", "error": str(error)})
    remaining = max(1000, timeout_ms - (time.monotonic() - started) * 1000)
    result = await wait_for_clearance_async(page, url=url, timeout_ms=remaining, poll_interval_ms=poll_interval_ms, require_cookie=require_cookie)
    steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"]})
    return {
        "attempted": True,
        "clicked": clicked,
        "cleared": result["cleared"],
        "steps": steps,
        "waitedMs": round((time.monotonic() - started) * 1000),
        "located": located,
        "result": result,
    }
