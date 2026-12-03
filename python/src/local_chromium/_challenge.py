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
from ._clearance import (
    CLEARANCE_COOKIE,
    attribute_clearance_rechallenge,
    describe_clearance,
    read_challenge_state,
    read_challenge_state_async,
)
from ._diagnostics import classify_page_observation
from ._profiles import ProfileLockedError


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


def _jar(page: Any, url: str) -> list[dict[str, Any]]:
    """Every cookie in the jar for ``url`` (needed to describe clearance scoping, not just its name)."""
    context = getattr(page, "context", None)
    if context is None:
        return []
    try:
        return [dict(cookie) for cookie in context.cookies([url])]
    except BaseException:
        return []


async def _jar_async(page: Any, url: str) -> list[dict[str, Any]]:
    context = getattr(page, "context", None)
    if context is None:
        return []
    try:
        return [dict(cookie) for cookie in await context.cookies([url])]
    except BaseException:
        return []


def _read_live(page: Any, url: str) -> dict[str, Any]:
    """Read the visible document without navigating: title, URL, classification, clearance."""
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
    try:
        final_url = page.url
    except BaseException:
        final_url = ""
    jar = _jar(page, url)
    classification = classify_page_observation(title=title, html_snippet=html, final_url=final_url)
    return {
        "status": classification["status"],
        "title": title,
        "finalUrl": final_url,
        "indicators": classification["indicators"],
        "clearance": describe_clearance(jar, url or final_url),
    }


async def _read_live_async(page: Any, url: str) -> dict[str, Any]:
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
    try:
        final_url = page.url
    except BaseException:
        final_url = ""
    context = getattr(page, "context", None)
    jar: list[dict[str, Any]] = []
    if context is not None:
        try:
            jar = [dict(cookie) for cookie in await context.cookies([url])]
        except BaseException:
            jar = []
    classification = classify_page_observation(title=title, html_snippet=html, final_url=final_url)
    return {
        "status": classification["status"],
        "title": title,
        "finalUrl": final_url,
        "indicators": classification["indicators"],
        "clearance": describe_clearance(jar, url or final_url),
    }


def _response_summary(response: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(response, dict):
        return {"status": None, "cfMitigated": None, "cfRay": None}
    return response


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
    settle_ms: float | None = None,
    handoff_grace_ms: float | None = None,
) -> dict[str, Any]:
    """Warm the session up on the origin, open the target and handle an interstitial if one appears.

    The post-interstitial handling is observational: it never reloads the page while the challenge
    platform is still running (that cancels the telemetry/token exchange that makes the clearance
    usable) and it never clicks once ``cf_clearance`` exists. When clearance is present but the page is
    still challenged, the result carries a ``rechallenge`` record (code ``clearance-rechallenge``,
    attribution ``clearance``) describing what the site actually validated.
    """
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
        "layer": None,
        "clickDelayMs": None,
        "interactive": False,
        "locatedKind": None,
    }
    final_state: dict[str, Any] = {
        "status": initial["status"],
        "title": initial["title"],
        "finalUrl": initial["finalUrl"],
        "response": _response_summary(initial.get("response")),
    }
    first_challenge: dict[str, Any] | None = None
    first_clearance: dict[str, Any] | None = None
    first_clearance_at: float | None = None
    last_challenge: dict[str, Any] | None = None
    handoffs = 0

    if challenge["detected"]:
        first_challenge = read_challenge_state(page)
        initial_clearance = describe_clearance(_jar(page, url), url)
        if initial_clearance.get("present"):
            first_clearance = initial_clearance
            first_clearance_at = time.monotonic()

        # A passive settle budget, not a navigation: "Performing security verification" usually finishes on
        # its own, and reloading while the platform is running the challenge cancels its exchange.
        settle_budget = round(1500 + random() * 800) if settle_ms is None else max(0, settle_ms)
        time.sleep(settle_budget / 1000)
        live = _read_live(page, url)
        final_state = {
            "status": live["status"],
            "title": live["title"],
            "finalUrl": live["finalUrl"],
            "response": _response_summary(initial.get("response")),
            "clearance": live["clearance"],
        }
        last_challenge = read_challenge_state(page) or last_challenge

        def _observe(observation: dict[str, Any]) -> None:
            nonlocal first_clearance, first_clearance_at, last_challenge, handoffs
            if observation.get("challenge"):
                last_challenge = observation["challenge"]
            state_clearance = (observation.get("state") or {}).get("clearance") or {}
            if state_clearance.get("present") and first_clearance_at is None:
                first_clearance_at = time.monotonic()
                first_clearance = state_clearance
            handoffs = max(handoffs, int(observation.get("handoffs") or 0))

        if is_challenge_status(live["status"]):
            solved = solve_turnstile(
                page,
                url=url,
                timeout_ms=challenge_timeout_ms,
                poll_interval_ms=poll_interval_ms,
                require_cookie=expect_clearance,
                rng=random,
                challenge_age_ms=(time.monotonic() - started) * 1000,
                handoff_grace_ms=handoff_grace_ms,
                on_observation=_observe,
                response=initial.get("response"),
            )
            challenge.update({
                "attempted": solved["attempted"],
                "clicked": solved["clicked"],
                "cleared": solved["cleared"],
                "waitedMs": solved["waitedMs"],
                "reason": solved["result"]["reason"]
                if solved["result"]
                else ("no result" if solved["located"].get("found") else "no Turnstile control on screen"),
                "steps": solved["steps"],
                "clickDelayMs": solved.get("clickDelayMs"),
                "interactive": bool(solved["located"].get("interactive")),
                "locatedKind": solved["located"].get("kind"),
            })
            if solved["result"]:
                result = solved["result"]
                challenge["layer"] = challenge_layer(result)
                final_state = {
                    "status": result["status"],
                    "title": result["title"],
                    "finalUrl": result["finalUrl"],
                    "response": _response_summary(result.get("response")),
                }
        else:
            challenge.update({
                "cleared": live["status"] == "ok",
                "waitedMs": round((time.monotonic() - started) * 1000),
                "reason": "the interstitial resolved on its own",
            })

        if not first_clearance:
            seen = describe_clearance(_jar(page, url), url)
            if seen.get("present"):
                first_clearance = seen
                if first_clearance_at is None:
                    first_clearance_at = time.monotonic()

        # One last observational read — deliberately not a navigation. Forcing a reload right after clearance
        # is what makes the platform's finalisation miss, and is why a fresh cookie can still be challenged.
        observed = _read_live(page, url)
        if observed["status"] != "unknown":
            final_state = {
                "status": observed["status"],
                "title": observed["title"],
                "finalUrl": observed["finalUrl"],
                "response": final_state.get("response"),
                "clearance": observed["clearance"],
            }
        if is_challenge_status(final_state["status"]):
            last_challenge = read_challenge_state(page) or last_challenge
    elif initial["status"] == "blocked":
        challenge["reason"] = "hard block: no interstitial, the site refused the request"

    jar = _jar(page, url)
    cookies = [
        {"name": cookie.get("name"), "domain": cookie.get("domain"), "expires": cookie.get("expires")}
        for cookie in jar
        if cookie.get("name") in ("cf_clearance", "__cf_bm")
    ]
    final_clearance = describe_clearance(jar, url)
    has_clearance_cookie = any(cookie.get("name") == CLEARANCE_COOKIE for cookie in jar)

    cleared = bool(
        (
            (challenge["cleared"] or (looks_cleared(final_state) and (final_clearance.get("wouldSend") or not expect_clearance)))
            and looks_cleared(final_state)
            and (has_clearance_cookie or not expect_clearance)
        )
        if challenge["detected"]
        else final_state["status"] == "ok"
    )
    # `looks_cleared` is the verdict, not a raw status check: real sites keep loading the challenge script
    # on their own pages, which makes the HTML heuristic say "interstitial" on a page that is the site.
    interstitial_false_positive = bool(cleared and is_challenge_status(final_state["status"]))

    rechallenge = None
    if not cleared:
        rechallenge = attribute_clearance_rechallenge(
            status=final_state["status"],
            url=url,
            page_title=final_state.get("title"),
            clearance=final_clearance,
            issued_clearance=first_clearance,
            clearance_age_ms=None if first_clearance_at is None else (time.monotonic() - first_clearance_at) * 1000,
            response=final_state.get("response"),
            challenge=last_challenge,
            first_challenge=first_challenge,
            interaction={
                "clicked": challenge["clicked"] is True,
                "interactive": challenge["interactive"] is not False,
                "clickDelayMs": challenge.get("clickDelayMs"),
                "pageFocused": (last_challenge or {}).get("focused") if last_challenge else None,
                "forcedNavigations": 0,
                "softReloads": handoffs,
                "pendingChallengeRequests": 0,
            },
        )

    layer_target = {**final_state, "rechallenge": rechallenge}
    if rechallenge:
        layer_target["attribution"] = rechallenge["attribution"]
    return {
        "url": url,
        "elapsedMs": round((time.monotonic() - started) * 1000),
        "warmup": warmup,
        "initial": initial,
        "challenge": challenge,
        "final": final_state,
        "cleared": cleared,
        "interstitialFalsePositive": interstitial_false_positive,
        "clearanceCookies": cookies,
        "layer": "ok" if cleared else challenge_layer(layer_target),
        "rechallenge": rechallenge,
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
    settle_ms: float | None = None,
    handoff_grace_ms: float | None = None,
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
        "layer": None,
        "clickDelayMs": None,
        "interactive": False,
        "locatedKind": None,
    }
    final_state: dict[str, Any] = {
        "status": initial["status"],
        "title": initial["title"],
        "finalUrl": initial["finalUrl"],
        "response": _response_summary(initial.get("response")),
    }
    first_challenge: dict[str, Any] | None = None
    first_clearance: dict[str, Any] | None = None
    first_clearance_at: float | None = None
    last_challenge: dict[str, Any] | None = None
    handoffs = 0

    if challenge["detected"]:
        first_challenge = await read_challenge_state_async(page)
        initial_clearance = describe_clearance(await _jar_async(page, url), url)
        if initial_clearance.get("present"):
            first_clearance = initial_clearance
            first_clearance_at = time.monotonic()

        settle_budget = round(1500 + random() * 800) if settle_ms is None else max(0, settle_ms)
        await asyncio.sleep(settle_budget / 1000)
        live = await _read_live_async(page, url)
        final_state = {
            "status": live["status"],
            "title": live["title"],
            "finalUrl": live["finalUrl"],
            "response": _response_summary(initial.get("response")),
            "clearance": live["clearance"],
        }
        last_challenge = await read_challenge_state_async(page) or last_challenge

        def _observe(observation: dict[str, Any]) -> None:
            nonlocal first_clearance, first_clearance_at, last_challenge, handoffs
            if observation.get("challenge"):
                last_challenge = observation["challenge"]
            state_clearance = (observation.get("state") or {}).get("clearance") or {}
            if state_clearance.get("present") and first_clearance_at is None:
                first_clearance_at = time.monotonic()
                first_clearance = state_clearance
            handoffs = max(handoffs, int(observation.get("handoffs") or 0))

        if is_challenge_status(live["status"]):
            solved = await solve_turnstile_async(
                page,
                url=url,
                timeout_ms=challenge_timeout_ms,
                poll_interval_ms=poll_interval_ms,
                require_cookie=expect_clearance,
                rng=random,
                challenge_age_ms=(time.monotonic() - started) * 1000,
                handoff_grace_ms=handoff_grace_ms,
                on_observation=_observe,
                response=initial.get("response"),
            )
            challenge.update({
                "attempted": solved["attempted"],
                "clicked": solved["clicked"],
                "cleared": solved["cleared"],
                "waitedMs": solved["waitedMs"],
                "reason": solved["result"]["reason"]
                if solved["result"]
                else ("no result" if solved["located"].get("found") else "no Turnstile control on screen"),
                "steps": solved["steps"],
                "clickDelayMs": solved.get("clickDelayMs"),
                "interactive": bool(solved["located"].get("interactive")),
                "locatedKind": solved["located"].get("kind"),
            })
            if solved["result"]:
                result = solved["result"]
                challenge["layer"] = challenge_layer(result)
                final_state = {
                    "status": result["status"],
                    "title": result["title"],
                    "finalUrl": result["finalUrl"],
                    "response": _response_summary(result.get("response")),
                }
        else:
            challenge.update({
                "cleared": live["status"] == "ok",
                "waitedMs": round((time.monotonic() - started) * 1000),
                "reason": "the interstitial resolved on its own",
            })

        if not first_clearance:
            seen = describe_clearance(await _jar_async(page, url), url)
            if seen.get("present"):
                first_clearance = seen
                if first_clearance_at is None:
                    first_clearance_at = time.monotonic()

        observed = await _read_live_async(page, url)
        if observed["status"] != "unknown":
            final_state = {
                "status": observed["status"],
                "title": observed["title"],
                "finalUrl": observed["finalUrl"],
                "response": final_state.get("response"),
                "clearance": observed["clearance"],
            }
        if is_challenge_status(final_state["status"]):
            last_challenge = await read_challenge_state_async(page) or last_challenge
    elif initial["status"] == "blocked":
        challenge["reason"] = "hard block: no interstitial, the site refused the request"

    jar = await _jar_async(page, url)
    cookies = [
        {"name": cookie.get("name"), "domain": cookie.get("domain"), "expires": cookie.get("expires")}
        for cookie in jar
        if cookie.get("name") in ("cf_clearance", "__cf_bm")
    ]
    final_clearance = describe_clearance(jar, url)
    has_clearance_cookie = any(cookie.get("name") == CLEARANCE_COOKIE for cookie in jar)

    cleared = bool(
        (
            (challenge["cleared"] or (looks_cleared(final_state) and (final_clearance.get("wouldSend") or not expect_clearance)))
            and looks_cleared(final_state)
            and (has_clearance_cookie or not expect_clearance)
        )
        if challenge["detected"]
        else final_state["status"] == "ok"
    )
    # `looks_cleared` is the verdict, not a raw status check: real sites keep loading the challenge script
    # on their own pages, which makes the HTML heuristic say "interstitial" on a page that is the site.
    interstitial_false_positive = bool(cleared and is_challenge_status(final_state["status"]))

    rechallenge = None
    if not cleared:
        rechallenge = attribute_clearance_rechallenge(
            status=final_state["status"],
            url=url,
            page_title=final_state.get("title"),
            clearance=final_clearance,
            issued_clearance=first_clearance,
            clearance_age_ms=None if first_clearance_at is None else (time.monotonic() - first_clearance_at) * 1000,
            response=final_state.get("response"),
            challenge=last_challenge,
            first_challenge=first_challenge,
            interaction={
                "clicked": challenge["clicked"] is True,
                "interactive": challenge["interactive"] is not False,
                "clickDelayMs": challenge.get("clickDelayMs"),
                "pageFocused": (last_challenge or {}).get("focused") if last_challenge else None,
                "forcedNavigations": 0,
                "softReloads": handoffs,
                "pendingChallengeRequests": 0,
            },
        )

    layer_target = {**final_state, "rechallenge": rechallenge}
    if rechallenge:
        layer_target["attribution"] = rechallenge["attribution"]
    return {
        "url": url,
        "elapsedMs": round((time.monotonic() - started) * 1000),
        "warmup": warmup,
        "initial": initial,
        "challenge": challenge,
        "final": final_state,
        "cleared": cleared,
        "interstitialFalsePositive": interstitial_false_positive,
        "clearanceCookies": cookies,
        "layer": "ok" if cleared else challenge_layer(layer_target),
        "rechallenge": rechallenge,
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
