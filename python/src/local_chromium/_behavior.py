"""Human-like input and challenge observation for the Python SDK.

Same model as packages/standard-chromium-local/behavior.js: Bezier pointer paths with jitter and
Fitts-like timing, uneven wheel bursts, passive clearance polling with at most one quiet hand-off reload,
and a single humanised click on a Turnstile checkbox that never fires once clearance exists. Pure helpers
are shared by the sync and async drivers.
"""

from __future__ import annotations

import math
import re
import time
from typing import Any, Callable

from ._clearance import (
    CLEARANCE_COOKIE,
    FINALIZE_GRACE_MS,
    HANDOFF_IDLE_MS,
    MIN_INTERACTION_DELAY_MS,
    WIDGET_STABLE_MS,
    challenge_platform_idle,
    describe_clearance,
    looks_like_challenge_screen,
    read_challenge_state,
    read_challenge_state_async,
)
from ._diagnostics import classify_page_observation

POLL_DEFAULT_MS = 500

# Kept for callers that imported it before `looks_like_challenge_screen` existed; the pattern itself lives
# in `_clearance` so the response rules and the wait loop cannot disagree.
INTERSTITIAL_TITLE = re.compile(
    r"just a moment|attention required|checking your browser|verifying|security verification|one more step"
    r"|please wait|security check|verify you are human|ddos-guard",
    re.IGNORECASE,
)

# Challenge-scoped selectors first: a bare input[type="checkbox"] also matches cookie-consent and
# subscribe boxes elsewhere on the interstitial, which must never be clicked before the real widget.
CHECKBOX_SELECTORS = (
    "#challenge-stage input[type='checkbox']",
    ".cb-lb input[type='checkbox']",
    "label.cb-lb",
)

# Containers are only clicked when they actually contain the widget; a container alone is not a control.
WIDGET_CONTAINER_SELECTORS = (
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
    # A site can keep loading the Turnstile script on its real pages, which makes the HTML heuristic report
    # an interstitial forever. The title is the shared, trustworthy signal, so both SDKs agree.
    status = state.get("status")
    if status == "ok":
        return True
    if not is_challenge_status(status):
        return False
    return not looks_like_challenge_screen(str(state.get("title") or ""))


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


def challenge_layer(result: Mapping[str, Any] | None) -> str:
    if not result:
        return "unknown"
    status = result.get("status")
    if not status:
        return "unknown"
    # A page that has (or had) cf_clearance but is challenged again is not a plain challenge: it gets its
    # own layer instead of being lumped in.
    if status in ("interstitial", "interstitial_timeout") and (
        result.get("rechallenge") or result.get("attribution") == "clearance"
    ):
        return "clearance"
    return CHALLENGE_LAYERS.get(status, "other")


def _cookies_for(page: Any, url: str | None) -> list[dict[str, Any]]:
    context = getattr(page, "context", None)
    if context is None:
        return []
    try:
        target = url or page.url
        cookies = context.cookies([target]) if target and target.startswith(("http://", "https://")) else context.cookies()
        return [dict(cookie) for cookie in cookies]
    except BaseException:
        return []


def _classify_state(title: str, html: str, final_url: str, cookie_list: list[dict[str, Any]], url: str | None = None) -> dict[str, Any]:
    classification = classify_page_observation(title=title, html_snippet=html, final_url=final_url)
    effective_url = url or final_url
    return {
        "title": title,
        "finalUrl": final_url,
        "cookies": [cookie.get("name", "") for cookie in cookie_list],
        "cookieList": cookie_list,
        "clearance": describe_clearance(cookie_list, effective_url),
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
    return _classify_state(title, html, final_url, _cookies_for(page, url), url)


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
    cookie_list: list[dict[str, Any]] = []
    if context is not None:
        try:
            target = url or final_url
            listed = await context.cookies([target]) if target and target.startswith(("http://", "https://")) else await context.cookies()
            cookie_list = [dict(cookie) for cookie in listed]
        except BaseException:
            cookie_list = []
    return _classify_state(title, html, final_url, cookie_list, url)


def _clearance_summary(state: dict[str, Any], cleared: bool, reason: str, started: float, **extra: Any) -> dict[str, Any]:
    summary = {
        "cleared": cleared,
        "reason": reason,
        "waitedMs": round((time.monotonic() - started) * 1000),
        "cookieNames": [name for name in state.get("cookies", []) if name in ("cf_clearance", "__cf_bm")],
        "status": state.get("status"),
        "title": state.get("title"),
        "finalUrl": state.get("finalUrl"),
        "clearance": state.get("clearance"),
    }
    summary.update(extra)
    return summary


def _cleared_reason(state: dict[str, Any], has_cookie: bool) -> str:
    if not has_cookie:
        return "the interstitial cleared without a cf_clearance cookie"
    if is_challenge_status(state.get("status")):
        return "cf_clearance is set and the page is back to the site title"
    return "cf_clearance cookie present and the interstitial is gone"


def _read_document_response(response: Any) -> dict[str, Any] | None:
    if response is None or not callable(getattr(response, "status", None)):
        return None
    headers: dict[str, str] = {}
    try:
        raw = response.all_headers() if callable(getattr(response, "all_headers", None)) else getattr(response, "headers", None)
        if isinstance(raw, dict):
            headers = {str(key).lower(): str(value) for key, value in raw.items()}
    except BaseException:
        headers = {}
    return {
        "status": response.status,
        "cfMitigated": headers.get("cf-mitigated") or None,
        "cfRay": headers.get("cf-ray") or None,
    }


def _challenge_quiet(challenge: dict[str, Any] | None) -> bool:
    # Delegates to the shared rule: a missing `#challenge-running` spinner is not evidence that the
    # platform is done, because modern Managed Challenge pages never render that marker at all.
    return challenge_platform_idle(challenge)


def wait_for_clearance(
    page: Any,
    *,
    url: str | None = None,
    timeout_ms: float = 60000,
    poll_interval_ms: float = POLL_DEFAULT_MS,
    require_cookie: bool = True,
    max_handoffs: int = 1,
    handoff_grace_ms: float = FINALIZE_GRACE_MS,
    handoff_idle_ms: float = HANDOFF_IDLE_MS,
    on_observation: Callable[[dict[str, Any]], Any] | None = None,
    response: Any = None,
) -> dict[str, Any]:
    """Poll until clearance is present and the page is no longer an interstitial.

    Observational by default: it never clicks anything. It makes at most ``max_handoffs`` (default 1)
    reloads, and only when the clearance is already present, the challenge platform has gone quiet, and
    the page has not changed for ``handoff_idle_ms``. An early reload is what makes a clearance miss its
    finalisation: the platform posts its own telemetry and then reloads the page itself, and a competing
    navigation cancels that exchange, so the next request is challenged again.
    """
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    last: dict[str, Any] = {"cookies": [], "clearance": describe_clearance([], url), "status": "unknown", "title": "", "finalUrl": ""}
    handoffs = 0
    first_clearance_at: float | None = None
    last_signature: str | None = None
    last_change_at = started
    last_response = _read_document_response(response)

    def _finish(cleared: bool, reason: str) -> dict[str, Any]:
        return _clearance_summary(last, cleared, reason, started, handoffs=handoffs, response=last_response)

    while True:
        last = _read_state(page, url)
        challenging = is_challenge_status(last.get("status"))
        has_cookie = CLEARANCE_COOKIE in last["cookies"]
        if has_cookie and first_clearance_at is None:
            first_clearance_at = time.monotonic()
        signature = f"{last.get('status')}|{last.get('title')}|{last.get('finalUrl')}"
        if signature != last_signature:
            last_signature = signature
            last_change_at = time.monotonic()
        challenge = read_challenge_state(page) if challenging else None
        if callable(on_observation):
            try:
                on_observation({
                    "at": int(time.time() * 1000),
                    "url": url or last.get("finalUrl"),
                    "state": last,
                    "challenge": challenge,
                    "clearanceAgeMs": None if first_clearance_at is None else (time.monotonic() - first_clearance_at) * 1000,
                    "handoffs": handoffs,
                })
            except BaseException:
                pass

        if (has_cookie or not require_cookie) and looks_cleared(last):
            return _finish(True, _cleared_reason(last, has_cookie))

        if time.monotonic() >= deadline:
            break

        # Hand-off only when nothing is happening any more: a live challenge must be left alone so it can
        # finish its own exchange.
        now = time.monotonic()
        idle = (now - last_change_at) * 1000 >= handoff_idle_ms
        settled_enough = first_clearance_at is not None and (now - first_clearance_at) * 1000 >= handoff_grace_ms
        if has_cookie and challenging and handoffs < max_handoffs and settled_enough and idle and _challenge_quiet(challenge):
            handoffs += 1
            budget = max(5000, min(20000, (deadline - now) * 1000 or 5000))
            try:
                if callable(getattr(page, "reload", None)):
                    reloaded = page.reload(wait_until="domcontentloaded", timeout=budget)
                else:
                    reloaded = page.goto(url or last.get("finalUrl"), wait_until="domcontentloaded", timeout=budget)
                last_response = _read_document_response(reloaded) or last_response
            except BaseException:
                pass
            last_change_at = time.monotonic()
            continue

        _sleep(min(poll_interval_ms, max(50, (deadline - time.monotonic()) * 1000)))
    return _finish(False, "timed out waiting for cf_clearance and a non-interstitial page")


async def wait_for_clearance_async(
    page: Any,
    *,
    url: str | None = None,
    timeout_ms: float = 60000,
    poll_interval_ms: float = POLL_DEFAULT_MS,
    require_cookie: bool = True,
    max_handoffs: int = 1,
    handoff_grace_ms: float = FINALIZE_GRACE_MS,
    handoff_idle_ms: float = HANDOFF_IDLE_MS,
    on_observation: Callable[[dict[str, Any]], Any] | None = None,
    response: Any = None,
) -> dict[str, Any]:
    import asyncio

    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    last: dict[str, Any] = {"cookies": [], "clearance": describe_clearance([], url), "status": "unknown", "title": "", "finalUrl": ""}
    handoffs = 0
    first_clearance_at: float | None = None
    last_signature: str | None = None
    last_change_at = started
    last_response = _read_document_response(response)

    def _finish(cleared: bool, reason: str) -> dict[str, Any]:
        return _clearance_summary(last, cleared, reason, started, handoffs=handoffs, response=last_response)

    while True:
        last = await _read_state_async(page, url)
        challenging = is_challenge_status(last.get("status"))
        has_cookie = CLEARANCE_COOKIE in last["cookies"]
        if has_cookie and first_clearance_at is None:
            first_clearance_at = time.monotonic()
        signature = f"{last.get('status')}|{last.get('title')}|{last.get('finalUrl')}"
        if signature != last_signature:
            last_signature = signature
            last_change_at = time.monotonic()
        challenge = await read_challenge_state_async(page) if challenging else None
        if callable(on_observation):
            try:
                observed = on_observation({
                    "at": int(time.time() * 1000),
                    "url": url or last.get("finalUrl"),
                    "state": last,
                    "challenge": challenge,
                    "clearanceAgeMs": None if first_clearance_at is None else (time.monotonic() - first_clearance_at) * 1000,
                    "handoffs": handoffs,
                })
                if hasattr(observed, "__await__"):
                    await observed
            except BaseException:
                pass

        if (has_cookie or not require_cookie) and looks_cleared(last):
            return _finish(True, _cleared_reason(last, has_cookie))

        if time.monotonic() >= deadline:
            break

        now = time.monotonic()
        idle = (now - last_change_at) * 1000 >= handoff_idle_ms
        settled_enough = first_clearance_at is not None and (now - first_clearance_at) * 1000 >= handoff_grace_ms
        if has_cookie and challenging and handoffs < max_handoffs and settled_enough and idle and _challenge_quiet(challenge):
            handoffs += 1
            budget = max(5000, min(20000, (deadline - now) * 1000 or 5000))
            try:
                if callable(getattr(page, "reload", None)):
                    reloaded = await page.reload(wait_until="domcontentloaded", timeout=budget)
                else:
                    reloaded = await page.goto(url or last.get("finalUrl"), wait_until="domcontentloaded", timeout=budget)
                last_response = _read_document_response(reloaded) or last_response
            except BaseException:
                pass
            last_change_at = time.monotonic()
            continue

        await asyncio.sleep(min(poll_interval_ms, max(50, (deadline - time.monotonic()) * 1000)) / 1000)
    return _finish(False, "timed out waiting for cf_clearance and a non-interstitial page")


def _visible_box(element: Any) -> dict[str, float] | None:
    try:
        if element.is_visible() is False:
            return None
        return element.bounding_box()
    except BaseException:
        return None


def _not_found() -> dict[str, Any]:
    return {"found": False, "kind": None, "interactive": False, "selector": None, "box": None, "point": None}


def locate_turnstile(page: Any) -> dict[str, Any]:
    """Locate the Turnstile control (main-document checkbox first, then the challenge iframe).

    ``interactive`` means "this is something a person can click": a real checkbox, or the widget iframe
    whose left gutter holds the checkbox. A bare widget *container* is reported as ``kind: "container"`` /
    ``interactive: False`` — during the non-interactive "Performing security verification" stage that
    container is on screen but there is nothing to click, and clicking it is exactly the blind interaction
    that cancels the challenge's own verification.
    """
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
                "interactive": True,
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + min(14, box["width"] / 2), "y": box["y"] + box["height"] / 2},
            }
    # The widget iframe's left gutter holds the checkbox, so an iframe is a clickable control.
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
                "interactive": True,
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + inset_x, "y": box["y"] + box["height"] / 2},
            }
    # A bare container is on screen during the non-interactive stage; it is reported but never clicked.
    for selector in WIDGET_CONTAINER_SELECTORS:
        try:
            handles = page.query_selector_all(selector)
        except BaseException:
            handles = []
        for handle in handles:
            try:
                box = handle.bounding_box()
            except BaseException:
                box = None
            if not box or box["width"] < 20 or box["height"] < 12:
                continue
            return {
                "found": True,
                "kind": "container",
                "interactive": False,
                "selector": selector,
                "box": box,
                "point": None,
                "reason": "the Turnstile container is on screen but holds no checkbox or widget iframe yet",
            }
    return _not_found()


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
                "interactive": True,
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
                "interactive": True,
                "selector": selector,
                "box": box,
                "point": {"x": box["x"] + inset_x, "y": box["y"] + box["height"] / 2},
            }
    for selector in WIDGET_CONTAINER_SELECTORS:
        try:
            handles = await page.query_selector_all(selector)
        except BaseException:
            handles = []
        for handle in handles:
            try:
                box = await handle.bounding_box()
            except BaseException:
                box = None
            if not box or box["width"] < 20 or box["height"] < 12:
                continue
            return {
                "found": True,
                "kind": "container",
                "interactive": False,
                "selector": selector,
                "box": box,
                "point": None,
                "reason": "the Turnstile container is on screen but holds no checkbox or widget iframe yet",
            }
    return _not_found()


def _same_widget(left: dict[str, Any] | None, right: dict[str, Any] | None) -> bool:
    if not left or not right:
        return False
    if left.get("selector") != right.get("selector") or left.get("kind") != right.get("kind"):
        return False
    first, second = left.get("box"), right.get("box")
    if not first or not second:
        return False
    keys = ("x", "y", "width", "height")
    return all(abs(float(first.get(key, 0)) - float(second.get(key, 0))) <= 2 for key in keys)


def wait_for_stable_widget(
    page: Any,
    *,
    timeout_ms: float = 8000,
    poll_interval_ms: float = 120,
    stable_ms: float = WIDGET_STABLE_MS,
    min_delay_ms: float = MIN_INTERACTION_DELAY_MS,
) -> dict[str, Any]:
    """Wait until a *clickable* control has held the same position for ``stable_ms``."""
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    candidate: dict[str, Any] | None = None
    stable_since: float | None = None
    last_located: dict[str, Any] = _not_found()
    while True:
        located = locate_turnstile(page)
        last_located = located
        now = time.monotonic()
        if located.get("found") and located.get("interactive"):
            if candidate and _same_widget(candidate, located):
                if stable_since is None:
                    stable_since = now
            else:
                candidate = located
                stable_since = now
            if stable_since is not None and (now - stable_since) * 1000 >= stable_ms and (now - started) * 1000 >= min_delay_ms:
                return {"located": located, "waitedMs": round((now - started) * 1000), "stable": True, "box": located.get("box")}
        else:
            candidate = None
            stable_since = None
        if time.monotonic() >= deadline:
            return {"located": last_located, "waitedMs": round((time.monotonic() - started) * 1000), "stable": False, "box": last_located.get("box")}
        _sleep(min(poll_interval_ms, max(30, (deadline - time.monotonic()) * 1000)))


async def wait_for_stable_widget_async(
    page: Any,
    *,
    timeout_ms: float = 8000,
    poll_interval_ms: float = 120,
    stable_ms: float = WIDGET_STABLE_MS,
    min_delay_ms: float = MIN_INTERACTION_DELAY_MS,
) -> dict[str, Any]:
    import asyncio

    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    candidate: dict[str, Any] | None = None
    stable_since: float | None = None
    last_located: dict[str, Any] = _not_found()
    while True:
        located = await locate_turnstile_async(page)
        last_located = located
        now = time.monotonic()
        if located.get("found") and located.get("interactive"):
            if candidate and _same_widget(candidate, located):
                if stable_since is None:
                    stable_since = now
            else:
                candidate = located
                stable_since = now
            if stable_since is not None and (now - stable_since) * 1000 >= stable_ms and (now - started) * 1000 >= min_delay_ms:
                return {"located": located, "waitedMs": round((now - started) * 1000), "stable": True, "box": located.get("box")}
        else:
            candidate = None
            stable_since = None
        if time.monotonic() >= deadline:
            return {"located": last_located, "waitedMs": round((time.monotonic() - started) * 1000), "stable": False, "box": last_located.get("box")}
        await asyncio.sleep(min(poll_interval_ms, max(30, (deadline - time.monotonic()) * 1000)) / 1000)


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
    challenge_age_ms: float = 0,
    max_handoffs: int = 1,
    handoff_grace_ms: float | None = None,
    on_observation: Callable[[dict[str, Any]], Any] | None = None,
    response: Any = None,
) -> dict[str, Any]:
    """Move to the control, hover, click once, then observe until release or timeout.

    Guarded on purpose: it waits for a real, stable control instead of clicking whatever is in the
    challenge area, never clicks once ``cf_clearance`` exists, and after the click only observes (plus at
    most one quiet hand-off reload) instead of retrying.
    """
    random = create_rng(rng)
    steps: list[dict[str, Any]] = []
    started = time.monotonic()
    budget = max(1000, timeout_ms)
    handoff_kwargs: dict[str, Any] = {"max_handoffs": max_handoffs}
    if handoff_grace_ms is not None:
        handoff_kwargs["handoff_grace_ms"] = handoff_grace_ms
    stable_wait_ms = min(8000, max(2000, round(budget / 6)))
    ready = wait_for_stable_widget(page, timeout_ms=stable_wait_ms, poll_interval_ms=max(60, min(poll_interval_ms, 200)))
    located = ready["located"]
    if not located.get("found"):
        # No control on screen does not mean "nothing to do": an auto-resolving Managed Challenge
        # ("Performing security verification") never renders a checkbox, and it still issues cf_clearance.
        # Keep observing passively for the rest of the budget instead of returning immediately.
        steps.append({"step": "not-found", "waitedMs": ready["waitedMs"]})
        result = wait_for_clearance(
            page,
            url=url,
            timeout_ms=max(1000, budget - (time.monotonic() - started) * 1000),
            poll_interval_ms=poll_interval_ms,
            require_cookie=require_cookie,
            on_observation=on_observation,
            response=response,
            **handoff_kwargs,
        )
        steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
        return {"attempted": False, "clicked": False, "cleared": result["cleared"], "steps": steps, "waitedMs": round((time.monotonic() - started) * 1000), "located": located, "result": result}
    if not located.get("interactive"):
        steps.append({"step": "not-interactive", "kind": located.get("kind"), "selector": located.get("selector"), "waitedMs": ready["waitedMs"]})
        result = wait_for_clearance(
            page,
            url=url,
            timeout_ms=max(1000, budget - (time.monotonic() - started) * 1000),
            poll_interval_ms=poll_interval_ms,
            require_cookie=require_cookie,
            on_observation=on_observation,
            response=response,
            **handoff_kwargs,
        )
        steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
        return {"attempted": False, "clicked": False, "cleared": result["cleared"], "steps": steps, "waitedMs": round((time.monotonic() - started) * 1000), "located": located, "result": result}

    # Never click once clearance exists: the platform is finalising and a click re-arms the widget.
    state = _read_state(page, url)
    if (state.get("clearance") or {}).get("present"):
        steps.append({"step": "skipped-click", "reason": "cf_clearance already present; letting the challenge finalise"})
        result = wait_for_clearance(
            page,
            url=url,
            timeout_ms=max(1000, budget - (time.monotonic() - started) * 1000),
            poll_interval_ms=poll_interval_ms,
            require_cookie=require_cookie,
            on_observation=on_observation,
            response=response,
            **handoff_kwargs,
        )
        steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
        return {"attempted": False, "clicked": False, "cleared": result["cleared"], "steps": steps, "waitedMs": round((time.monotonic() - started) * 1000), "located": located, "result": result}

    steps.append({"step": "located", "kind": located["kind"], "selector": located["selector"], "point": located["point"], "stable": ready["stable"], "waitedMs": ready["waitedMs"]})
    origin = {"x": round(20 + random() * 200), "y": round(20 + random() * 160)}
    move = human_mouse_move(page, located["point"], origin=origin, rng=random)
    steps.append({"step": "moved", "points": move["points"], "durationMs": move["durationMs"]})
    _sleep(60 + random() * 220)
    human_hover_jitter(page, located["point"], rng=random)
    steps.append({"step": "hovered"})
    _sleep(80 + random() * 200)
    clicked = False
    pressed = False
    try:
        page.mouse.down(button="left")
        pressed = True
        _sleep(55 + random() * 70)
        page.mouse.up(button="left")
        pressed = False
        clicked = True
        steps.append({"step": "clicked", "point": located["point"]})
    except BaseException as error:
        steps.append({"step": "click-failed", "error": str(error)})
    finally:
        # Never leave the button held down: a failed up() would keep every later click in drag state.
        if pressed:
            try:
                page.mouse.up(button="left")
            except BaseException:
                pass
    click_delay_ms = (
        max(0, round(challenge_age_ms + (time.monotonic() - started) * 1000)) if clicked else None
    )
    remaining = max(1000, budget - (time.monotonic() - started) * 1000)
    result = wait_for_clearance(
        page,
        url=url,
        timeout_ms=remaining,
        poll_interval_ms=poll_interval_ms,
        require_cookie=require_cookie,
        on_observation=on_observation,
        response=response,
        **handoff_kwargs,
    )
    steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
    return {
        "attempted": True,
        "clicked": clicked,
        "clickDelayMs": click_delay_ms,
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
    challenge_age_ms: float = 0,
    max_handoffs: int = 1,
    handoff_grace_ms: float | None = None,
    on_observation: Callable[[dict[str, Any]], Any] | None = None,
    response: Any = None,
) -> dict[str, Any]:
    import asyncio

    random = create_rng(rng)
    steps: list[dict[str, Any]] = []
    started = time.monotonic()
    budget = max(1000, timeout_ms)
    handoff_kwargs: dict[str, Any] = {"max_handoffs": max_handoffs}
    if handoff_grace_ms is not None:
        handoff_kwargs["handoff_grace_ms"] = handoff_grace_ms
    stable_wait_ms = min(8000, max(2000, round(budget / 6)))
    ready = await wait_for_stable_widget_async(page, timeout_ms=stable_wait_ms, poll_interval_ms=max(60, min(poll_interval_ms, 200)))
    located = ready["located"]
    if not located.get("found"):
        # Same as the sync path: an auto-resolving Managed Challenge renders no control but still clears.
        steps.append({"step": "not-found", "waitedMs": ready["waitedMs"]})
        result = await wait_for_clearance_async(
            page,
            url=url,
            timeout_ms=max(1000, budget - (time.monotonic() - started) * 1000),
            poll_interval_ms=poll_interval_ms,
            require_cookie=require_cookie,
            on_observation=on_observation,
            response=response,
            **handoff_kwargs,
        )
        steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
        return {"attempted": False, "clicked": False, "cleared": result["cleared"], "steps": steps, "waitedMs": round((time.monotonic() - started) * 1000), "located": located, "result": result}
    if not located.get("interactive"):
        steps.append({"step": "not-interactive", "kind": located.get("kind"), "selector": located.get("selector"), "waitedMs": ready["waitedMs"]})
        result = await wait_for_clearance_async(
            page,
            url=url,
            timeout_ms=max(1000, budget - (time.monotonic() - started) * 1000),
            poll_interval_ms=poll_interval_ms,
            require_cookie=require_cookie,
            on_observation=on_observation,
            response=response,
            **handoff_kwargs,
        )
        steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
        return {"attempted": False, "clicked": False, "cleared": result["cleared"], "steps": steps, "waitedMs": round((time.monotonic() - started) * 1000), "located": located, "result": result}

    state = await _read_state_async(page, url)
    if (state.get("clearance") or {}).get("present"):
        steps.append({"step": "skipped-click", "reason": "cf_clearance already present; letting the challenge finalise"})
        result = await wait_for_clearance_async(
            page,
            url=url,
            timeout_ms=max(1000, budget - (time.monotonic() - started) * 1000),
            poll_interval_ms=poll_interval_ms,
            require_cookie=require_cookie,
            on_observation=on_observation,
            response=response,
            **handoff_kwargs,
        )
        steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
        return {"attempted": False, "clicked": False, "cleared": result["cleared"], "steps": steps, "waitedMs": round((time.monotonic() - started) * 1000), "located": located, "result": result}

    steps.append({"step": "located", "kind": located["kind"], "selector": located["selector"], "point": located["point"], "stable": ready["stable"], "waitedMs": ready["waitedMs"]})
    origin = {"x": round(20 + random() * 200), "y": round(20 + random() * 160)}
    move = await human_mouse_move_async(page, located["point"], origin=origin, rng=random)
    steps.append({"step": "moved", "points": move["points"], "durationMs": move["durationMs"]})
    await asyncio.sleep((60 + random() * 220) / 1000)
    await human_hover_jitter_async(page, located["point"], rng=random)
    steps.append({"step": "hovered"})
    await asyncio.sleep((80 + random() * 200) / 1000)
    clicked = False
    pressed = False
    try:
        await page.mouse.down(button="left")
        pressed = True
        await asyncio.sleep((55 + random() * 70) / 1000)
        await page.mouse.up(button="left")
        pressed = False
        clicked = True
        steps.append({"step": "clicked", "point": located["point"]})
    except BaseException as error:
        steps.append({"step": "click-failed", "error": str(error)})
    finally:
        if pressed:
            try:
                await page.mouse.up(button="left")
            except BaseException:
                pass
    click_delay_ms = (
        max(0, round(challenge_age_ms + (time.monotonic() - started) * 1000)) if clicked else None
    )
    remaining = max(1000, budget - (time.monotonic() - started) * 1000)
    result = await wait_for_clearance_async(
        page,
        url=url,
        timeout_ms=remaining,
        poll_interval_ms=poll_interval_ms,
        require_cookie=require_cookie,
        on_observation=on_observation,
        response=response,
        **handoff_kwargs,
    )
    steps.append({"step": "settled", "cleared": result["cleared"], "reason": result["reason"], "waitedMs": result["waitedMs"], "handoffs": result.get("handoffs")})
    return {
        "attempted": True,
        "clicked": clicked,
        "clickDelayMs": click_delay_ms,
        "cleared": result["cleared"],
        "steps": steps,
        "waitedMs": round((time.monotonic() - started) * 1000),
        "located": located,
        "result": result,
    }
