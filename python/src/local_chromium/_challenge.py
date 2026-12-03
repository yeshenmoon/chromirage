"""Challenge preset and page flow for challenged sites (Python SDK).

Mirror of challenge.js: headful + Xvfb defaults, a home-page warm-up before the target, the behaviour
engine's click/wait flow, and clearance reuse tied to the exit IP + User-Agent.
"""

from __future__ import annotations

import time
from typing import Any

from ._behavior import (
    challenge_layer,
    create_rng,
    human_pause,
    human_pause_async,
    human_scroll,
    human_scroll_async,
    is_challenge_status,
    looks_cleared,
    solve_turnstile,
    solve_turnstile_async,
    wait_for_clearance,
    wait_for_clearance_async,
)
from ._diagnostics import classify_page_observation
from ._profiles import ProfileLockedError

CLEARANCE_COOKIE = "cf_clearance"


def _origin_of(url: str) -> str:
    """Mirror `new URL(url).origin + "/"`: scheme/host lowercased, userinfo dropped, default port removed."""
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    hostname = (parts.hostname or "").lower()
    port = parts.port
    default_port = 443 if scheme == "https" else 80
    hostname = f"[{hostname}]" if ":" in hostname else hostname
    host = hostname if port is None or port == default_port else f"{hostname}:{port}"
    return f"{scheme}://{host}/"


def challenge_preset(**overrides: Any) -> dict[str, Any]:
    """Launch defaults for a challenged site: headful + Xvfb + stealth + fingerprint + WebRTC policy."""
    preset: dict[str, Any] = {
        "headless": False,
        "xvfb": "auto",
        "stealth": True,
        "fingerprint": True,
        "webrtc_leak_prevention": True,
    }
    preset.update(overrides)
    return preset


def _navigate(page: Any, url: str, timeout_ms: float) -> dict[str, Any]:
    response = None
    error: str | None = None
    try:
        response = page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
    except BaseException as caught:
        error = str(caught)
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
    final_url = ""
    try:
        final_url = page.url
    except BaseException:
        pass
    http_status = response.status if response is not None else None
    classification = classify_page_observation(
        http_status=http_status,
        title=title,
        html_snippet=html,
        final_url=final_url,
        error_message=error,
    )
    return {
        "status": classification["status"],
        "httpStatus": http_status,
        "title": title,
        "finalUrl": final_url,
        "indicators": classification["indicators"],
        "hint": classification.get("hint"),
        "error": error,
    }


async def _navigate_async(page: Any, url: str, timeout_ms: float) -> dict[str, Any]:
    response = None
    error: str | None = None
    try:
        response = await page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
    except BaseException as caught:
        error = str(caught)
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
    final_url = ""
    try:
        final_url = page.url
    except BaseException:
        pass
    http_status = response.status if response is not None else None
    classification = classify_page_observation(
        http_status=http_status,
        title=title,
        html_snippet=html,
        final_url=final_url,
        error_message=error,
    )
    return {
        "status": classification["status"],
        "httpStatus": http_status,
        "title": title,
        "finalUrl": final_url,
        "indicators": classification["indicators"],
        "hint": classification.get("hint"),
        "error": error,
    }


def _clearance_cookies(page: Any, url: str) -> list[dict[str, Any]]:
    context = getattr(page, "context", None)
    if context is None:
        return []
    try:
        listed = context.cookies([url])
    except BaseException:
        return []
    return [
        {"name": cookie.get("name"), "domain": cookie.get("domain"), "expires": cookie.get("expires")}
        for cookie in listed
        if cookie.get("name") in ("cf_clearance", "__cf_bm")
    ]


async def _clearance_cookies_async(page: Any, url: str) -> list[dict[str, Any]]:
    context = getattr(page, "context", None)
    if context is None:
        return []
    try:
        listed = await context.cookies([url])
    except BaseException:
        return []
    return [
        {"name": cookie.get("name"), "domain": cookie.get("domain"), "expires": cookie.get("expires")}
        for cookie in listed
        if cookie.get("name") in ("cf_clearance", "__cf_bm")
    ]


def visit_with_challenge(
    page: Any,
    url: str,
    *,
    warm_up: bool = True,
    timeout_ms: float = 30000,
    challenge_timeout_ms: float = 90000,
    poll_interval_ms: float = 500,
    rng: Any = None,
    expect_clearance: bool = True,
) -> dict[str, Any]:
    """Warm the session up on the origin, open the target and handle an interstitial if one appears."""
    if not url.startswith(("http://", "https://")):
        raise TypeError("visit_with_challenge requires an http(s) URL")
    random = create_rng(rng)
    origin = _origin_of(url)
    started = time.monotonic()
    steps: list[dict[str, Any]] = []

    warmup: dict[str, Any] | None = None
    if warm_up:
        warm = _navigate(page, origin, timeout_ms)
        steps.append({"step": "warmup", "url": origin, "status": warm["status"], "httpStatus": warm["httpStatus"]})
        human_pause(random, min_ms=600, max_ms=1800)
        if warm["status"] == "ok":
            human_scroll(page, delta_y=round(200 + random() * 350), rng=random, steps=3)
            human_pause(random, min_ms=500, max_ms=1500)
            human_scroll(page, delta_y=-round(80 + random() * 140), rng=random, steps=2)
            human_pause(random, min_ms=300, max_ms=900)
        warmup = {"url": origin, "status": warm["status"], "elapsedMs": round((time.monotonic() - started) * 1000)}

    initial = _navigate(page, url, timeout_ms)
    steps.append({"step": "target", "url": url, "status": initial["status"], "httpStatus": initial["httpStatus"]})

    challenge: dict[str, Any] = {
        "detected": is_challenge_status(initial["status"]),
        "attempted": False,
        "clicked": False,
        "cleared": initial["status"] == "ok",
        "waitedMs": 0,
        "reason": "the target rendered without an interstitial" if initial["status"] == "ok" else None,
        "steps": [],
    }

    if challenge["detected"]:
        time.sleep(min(2.0, 1.5 + random() * 0.8))
        after = _navigate(page, page.url or url, timeout_ms)
        if after["status"] not in ("interstitial", "interstitial_timeout"):
            challenge.update(
                {
                    "cleared": after["status"] == "ok",
                    "waitedMs": round((time.monotonic() - started) * 1000),
                    "reason": "the interstitial resolved on its own",
                }
            )
        else:
            solved = solve_turnstile(
                page,
                url=url,
                timeout_ms=challenge_timeout_ms,
                poll_interval_ms=poll_interval_ms,
                require_cookie=expect_clearance,
                rng=random,
            )
            challenge.update(
                {
                    "attempted": solved["attempted"],
                    "clicked": solved["clicked"],
                    "cleared": solved["cleared"],
                    "waitedMs": solved["waitedMs"],
                    "reason": solved["result"]["reason"]
                    if solved["result"]
                    else ("no Turnstile checkbox on screen" if not solved["located"]["found"] else "no result"),
                    "steps": solved["steps"],
                }
            )
    elif initial["status"] == "blocked":
        challenge["reason"] = "hard block: no interstitial, the site refused the request"

    final_state = _navigate(page, page.url or url, timeout_ms)
    cookies = _clearance_cookies(page, url)
    # A detected challenge must not count as cleared just because the final navigation looks "ok":
    # require the clearance cookie when expect_clearance is set (mirror of challenge.js).
    has_clearance_cookie = any(cookie.get("name") == CLEARANCE_COOKIE for cookie in cookies)
    cleared = bool(
        (challenge["cleared"] and looks_cleared(final_state) and (has_clearance_cookie or not expect_clearance))
        if challenge["detected"]
        else final_state["status"] == "ok"
    )
    return {
        "url": url,
        "elapsedMs": round((time.monotonic() - started) * 1000),
        "warmup": warmup,
        "initial": initial,
        "challenge": challenge,
        "final": final_state,
        "cleared": cleared,
        "clearanceCookies": cookies,
        "layer": "ok" if cleared else challenge_layer(final_state),
        "steps": steps,
    }


async def visit_with_challenge_async(
    page: Any,
    url: str,
    *,
    warm_up: bool = True,
    timeout_ms: float = 30000,
    challenge_timeout_ms: float = 90000,
    poll_interval_ms: float = 500,
    rng: Any = None,
    expect_clearance: bool = True,
) -> dict[str, Any]:
    import asyncio

    if not url.startswith(("http://", "https://")):
        raise TypeError("visit_with_challenge requires an http(s) URL")
    random = create_rng(rng)
    origin = _origin_of(url)
    started = time.monotonic()
    steps: list[dict[str, Any]] = []

    warmup: dict[str, Any] | None = None
    if warm_up:
        warm = await _navigate_async(page, origin, timeout_ms)
        steps.append({"step": "warmup", "url": origin, "status": warm["status"], "httpStatus": warm["httpStatus"]})
        await human_pause_async(random, min_ms=600, max_ms=1800)
        if warm["status"] == "ok":
            await human_scroll_async(page, delta_y=round(200 + random() * 350), rng=random, steps=3)
            await human_pause_async(random, min_ms=500, max_ms=1500)
            await human_scroll_async(page, delta_y=-round(80 + random() * 140), rng=random, steps=2)
            await human_pause_async(random, min_ms=300, max_ms=900)
        warmup = {"url": origin, "status": warm["status"], "elapsedMs": round((time.monotonic() - started) * 1000)}

    initial = await _navigate_async(page, url, timeout_ms)
    steps.append({"step": "target", "url": url, "status": initial["status"], "httpStatus": initial["httpStatus"]})

    challenge: dict[str, Any] = {
        "detected": is_challenge_status(initial["status"]),
        "attempted": False,
        "clicked": False,
        "cleared": initial["status"] == "ok",
        "waitedMs": 0,
        "reason": "the target rendered without an interstitial" if initial["status"] == "ok" else None,
        "steps": [],
    }

    if challenge["detected"]:
        await asyncio.sleep(min(2.0, 1.5 + random() * 0.8))
        after = await _navigate_async(page, page.url or url, timeout_ms)
        if after["status"] not in ("interstitial", "interstitial_timeout"):
            challenge.update(
                {
                    "cleared": after["status"] == "ok",
                    "waitedMs": round((time.monotonic() - started) * 1000),
                    "reason": "the interstitial resolved on its own",
                }
            )
        else:
            solved = await solve_turnstile_async(
                page,
                url=url,
                timeout_ms=challenge_timeout_ms,
                poll_interval_ms=poll_interval_ms,
                require_cookie=expect_clearance,
                rng=random,
            )
            challenge.update(
                {
                    "attempted": solved["attempted"],
                    "clicked": solved["clicked"],
                    "cleared": solved["cleared"],
                    "waitedMs": solved["waitedMs"],
                    "reason": solved["result"]["reason"]
                    if solved["result"]
                    else ("no Turnstile checkbox on screen" if not solved["located"]["found"] else "no result"),
                    "steps": solved["steps"],
                }
            )
    elif initial["status"] == "blocked":
        challenge["reason"] = "hard block: no interstitial, the site refused the request"

    final_state = await _navigate_async(page, page.url or url, timeout_ms)
    cookies = await _clearance_cookies_async(page, url)
    has_clearance_cookie = any(cookie.get("name") == CLEARANCE_COOKIE for cookie in cookies)
    cleared = bool(
        (challenge["cleared"] and looks_cleared(final_state) and (has_clearance_cookie or not expect_clearance))
        if challenge["detected"]
        else final_state["status"] == "ok"
    )
    return {
        "url": url,
        "elapsedMs": round((time.monotonic() - started) * 1000),
        "warmup": warmup,
        "initial": initial,
        "challenge": challenge,
        "final": final_state,
        "cleared": cleared,
        "clearanceCookies": cookies,
        "layer": "ok" if cleared else challenge_layer(final_state),
        "steps": steps,
    }


def reuse_clearance(
    manager: Any,
    profile: str,
    *,
    exit_ip: str | None = None,
    user_agent: str | None = None,
    auto_purge: bool = True,
) -> dict[str, Any]:
    """Purge a stored clearance when the exit IP or User-Agent no longer matches.

    Only the fields supplied are compared: with neither exit_ip nor user_agent there is no evidence
    of a changed exit, so the stored clearance is kept (matches=None), never purged.
    """
    if not hasattr(manager, "get_clearance_binding"):
        raise TypeError("reuse_clearance requires a ProfileManager")
    binding = manager.get_clearance_binding(profile)
    if not binding:
        return {"profile": profile, "bound": False, "matches": False, "purged": False, "reason": "no clearance binding recorded"}
    if exit_ip is None and user_agent is None:
        return {
            "profile": profile,
            "bound": True,
            "matches": None,
            "purged": False,
            "reason": "no current exitIp/userAgent provided; keeping the stored clearance (nothing to compare)",
        }
    check = manager.check_clearance_binding(profile, exit_ip=exit_ip, user_agent=user_agent)
    if check.get("matches"):
        return {"profile": profile, "bound": True, "matches": True, "purged": False, "reason": check.get("reason")}
    if not auto_purge or not check.get("bound"):
        return {
            "profile": profile,
            "bound": bool(check.get("bound")),
            "matches": bool(check.get("matches")),
            "purged": False,
            "reason": check.get("reason"),
        }
    try:
        purge = manager.purge_clearance(profile)
    except ProfileLockedError:
        # A running (locked) profile owns its Cookies store; report the mismatch instead of raising.
        return {
            "profile": profile,
            "bound": True,
            "matches": False,
            "purged": False,
            "reason": f"{check.get('reason')}; profile is locked (running), clearance kept until it is closed",
        }
    return {
        "profile": profile,
        "bound": True,
        "matches": False,
        "purged": True,
        "purgedCookies": purge.get("purged"),
        "reason": check.get("reason"),
    }


def remember_clearance(manager: Any, profile: str, *, exit_ip: str, user_agent: str) -> dict[str, Any]:
    return manager.record_clearance_binding(profile, exit_ip=exit_ip, user_agent=user_agent)


_EXIT_IP_ENDPOINTS = ("https://api.ipify.org?format=json", "https://ipwho.is/")


def _looks_like_ip(value: Any) -> bool:
    """Accept only addresses understood by the standard IP parser, never malformed error text."""
    import ipaddress

    if not isinstance(value, str) or len(value) >= 64:
        return False
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return False
    return True


def _ip_from_payload(text: str) -> str | None:
    text = text.strip()
    if not text:
        return None
    try:
        import json

        parsed = json.loads(text)
    except ValueError:
        return text if _looks_like_ip(text) else None
    if isinstance(parsed, dict) and _looks_like_ip(parsed.get("ip")):
        return parsed["ip"]
    return None


def current_exit_ip(page: Any, *, geoip: dict[str, Any] | None = None, timeout_ms: float = 5000) -> str | None:
    """Read the exit IP the browser is using, through the page (and therefore the proxy)."""
    if isinstance(geoip, dict) and isinstance(geoip.get("ip"), str):
        return geoip["ip"]
    for endpoint in _EXIT_IP_ENDPOINTS:
        try:
            text = page.evaluate(
                """async ({ url, budget }) => {
                  const controller = new AbortController();
                  const timer = setTimeout(() => controller.abort(), budget);
                  try {
                    const response = await fetch(url, { signal: controller.signal, credentials: "omit" });
                    if (!response.ok) return null;
                    return await response.text();
                  } finally {
                    clearTimeout(timer);
                  }
                }""",
                {"url": endpoint, "budget": timeout_ms},
            )
            value = _ip_from_payload(text or "")
            if value:
                return value
        except BaseException:
            continue
    return None


async def current_exit_ip_async(page: Any, *, geoip: dict[str, Any] | None = None, timeout_ms: float = 5000) -> str | None:
    if isinstance(geoip, dict) and isinstance(geoip.get("ip"), str):
        return geoip["ip"]
    for endpoint in _EXIT_IP_ENDPOINTS:
        try:
            text = await page.evaluate(
                """async ({ url, budget }) => {
                  const controller = new AbortController();
                  const timer = setTimeout(() => controller.abort(), budget);
                  try {
                    const response = await fetch(url, { signal: controller.signal, credentials: "omit" });
                    if (!response.ok) return null;
                    return await response.text();
                  } finally {
                    clearTimeout(timer);
                  }
                }""",
                {"url": endpoint, "budget": timeout_ms},
            )
            value = _ip_from_payload(text or "")
            if value:
                return value
        except BaseException:
            continue
    return None
