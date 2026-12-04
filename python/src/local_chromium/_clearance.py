"""Clearance observation for Cloudflare-style challenges (Python SDK).

Mirror of packages/standard-chromium-local/clearance.js. Two questions are answered here, and nothing more:

  1. What does the browser actually hold? :func:`describe_clearance` turns the cookie jar into a record that
     says whether a ``cf_clearance`` exists for the page's origin and, when it exists, whether a request to
     that URL would actually carry it (domain/path/Secure/expiry), which is the part a "cookie is present"
     check cannot tell you.
  2. When the site serves the challenge *again* after clearance was issued, what did it validate?
     :func:`attribute_clearance_rechallenge` is a pure rule set over the observations (the challenge page's
     own ``_cf_chl_opt`` state, the document response headers, the clearance cookie, and what the automation
     did to the page) that produces one stable attribution code plus the evidence it was derived from.

Everything in this module is observational and pure except :func:`read_challenge_state` /
:func:`read_challenge_state_async`, which are a single read-only ``page.evaluate`` of the probe vendored
from the JS SDK. No page patch, no click, no navigation, no retry.
"""

from __future__ import annotations

import re
import time
from functools import lru_cache
from importlib import resources
from typing import Any, Mapping
from urllib.parse import urlsplit

CLEARANCE_COOKIE = "cf_clearance"
CLEARANCE_BUNDLE_COOKIE = "__cf_bm"

#: Stable attribution code: clearance was issued, yet the site served the challenge again.
CLEARANCE_RECHALLENGE_CODE = "clearance-rechallenge"
#: Attribution bucket the doctor reports for this situation.
CLEARANCE_ATTRIBUTION = "clearance"

#: A clearance younger than this has not had time to finish the platform's own finalisation exchange.
FINALIZE_GRACE_MS = 2500
#: A human never clicks a challenge control less than this long after the challenge appeared.
MIN_INTERACTION_DELAY_MS = 1200
#: How long the challenge platform must be quiet before a hand-off navigation can be considered.
HANDOFF_IDLE_MS = 400
#: The control must keep the same box for this long before it counts as ready to click.
WIDGET_STABLE_MS = 500

CHALLENGE_STATUSES = ("interstitial", "interstitial_timeout")

#: Titles Cloudflare's interstitial actually uses. A real site can keep loading the challenge script on its
#: own pages (which makes an HTML heuristic report "interstitial"), so the title is the trustworthy signal
#: for "this is a challenge screen".
_INTERSTITIAL_TITLE = re.compile(
    r"just a moment|attention required|checking your browser|verifying|security verification|one more step"
    r"|please wait|security check|verify you are human|ddos-guard",
    re.IGNORECASE,
)


def looks_like_challenge_screen(title: Any) -> bool:
    """True when ``title`` is one of the known challenge/interstitial titles."""
    return bool(_INTERSTITIAL_TITLE.search(title if isinstance(title, str) else ""))


def challenge_platform_idle(state: Mapping[str, Any] | None) -> bool:
    """True when the challenge platform has stopped working on this page.

    ``#challenge-running`` is the old marker and modern Managed Challenge pages never render it, so "no
    spinner" alone is not evidence of anything. The trustworthy signals are the ones the platform produces
    when it is done: a Turnstile response token, the success marker, or no challenge DOM left at all.
    """
    if not isinstance(state, Mapping):
        return False
    if state.get("running") is True:
        return False
    if state.get("success") is True:
        return True
    token = state.get("turnstileTokenLength")
    if isinstance(token, (int, float)) and not isinstance(token, bool) and token > 0:
        return True
    if not any(
        (
            state.get("hasChallengeOpt"),
            state.get("challengeScriptLoaded"),
            state.get("stageText"),
            state.get("interactive"),
        )
    ):
        return True
    return False


_HTTP_URL = re.compile(r"^https?://", re.IGNORECASE)


def _is_http_url(value: Any) -> bool:
    return isinstance(value, str) and bool(_HTTP_URL.match(value.strip()))


def _parse_target(url: Any) -> dict[str, Any] | None:
    if not _is_http_url(url):
        return None
    try:
        parts = urlsplit(url.strip())
        hostname = (parts.hostname or "").lower()
    except ValueError:
        return None
    if not hostname:
        return None
    return {
        "hostname": hostname,
        "pathname": parts.path or "/",
        "secure": parts.scheme.lower() == "https",
    }


def _domain_matches(hostname: str, domain: str) -> bool:
    if not hostname or not domain:
        return False
    normalized = str(domain).lower()
    if normalized.startswith("."):
        bare = normalized[1:]
        return hostname == bare or hostname.endswith("." + bare)
    return hostname == normalized


def _path_matches(pathname: str, cookie_path: str) -> bool:
    target = pathname or "/"
    prefix = cookie_path if cookie_path else "/"
    if prefix == "/":
        return True
    if not target.startswith(prefix):
        return False
    # "/foo" matches "/foo" and "/foo/bar" but not "/foobar".
    return len(target) == len(prefix) or prefix.endswith("/") or target[len(prefix)] == "/"


def _cookie_record(cookie: Mapping[str, Any]) -> dict[str, Any]:
    expires = cookie.get("expires")
    try:
        expires = float(expires)
    except (TypeError, ValueError):
        expires = -1.0
    if expires != expires:  # NaN
        expires = -1.0
    value = cookie.get("value")
    return {
        "name": cookie.get("name") if isinstance(cookie.get("name"), str) else "",
        # The value itself is a credential; only its shape is kept so a reissued token can be detected.
        "valueFingerprint": f"{len(value)}:{value[:6]}" if isinstance(value, str) else None,
        "domain": cookie.get("domain") if isinstance(cookie.get("domain"), str) else "",
        "path": cookie.get("path") if isinstance(cookie.get("path"), str) else "/",
        "expires": expires,
        "secure": cookie.get("secure") is True,
        "httpOnly": cookie.get("httpOnly") is True,
        "sameSite": cookie.get("sameSite") if isinstance(cookie.get("sameSite"), str) else None,
    }


def describe_clearance(cookies: Any, url: Any, *, now: float | None = None) -> dict[str, Any]:
    """Describe the clearance the browser holds for ``url``.

    ``wouldSend`` answers "will the next request to this URL carry the cookie?" — computed from the cookie's
    own attributes, because a ``cf_clearance`` sitting in the jar for another host, another path, an expired
    lifetime or a non-Secure context never reaches the site and therefore cannot be the reason a challenge
    was re-served.
    """
    now_ms = time.time() * 1000 if now is None else now
    listed = [item for item in cookies if isinstance(item, Mapping)] if isinstance(cookies, (list, tuple)) else []
    target = _parse_target(url)
    candidates = [_cookie_record(c) for c in listed if c.get("name") == CLEARANCE_COOKIE]
    bundles = [_cookie_record(c) for c in listed if c.get("name") == CLEARANCE_BUNDLE_COOKIE]

    chosen: dict[str, Any] | None = None
    reason = "no-domain-match" if candidates else "absent"
    if target is not None:
        ordered = sorted(
            (c for c in candidates if _domain_matches(target["hostname"], c["domain"])),
            key=lambda c: len(str(c["domain"])),
            reverse=True,
        )
        for cookie in ordered:
            if not _path_matches(target["pathname"], cookie["path"]):
                if reason == "no-domain-match":
                    reason = "path-mismatch"
                continue
            if cookie["secure"] and not target["secure"]:
                reason = "secure-context-mismatch"
                continue
            if cookie["expires"] > 0 and cookie["expires"] * 1000 <= now_ms:
                reason = "expired"
                continue
            chosen = cookie
            reason = "would-send"
            break
    elif candidates:
        chosen = candidates[0]
        reason = "unknown-target"

    expires_in_ms = chosen["expires"] * 1000 - now_ms if chosen and chosen["expires"] > 0 else None
    return {
        "url": url if isinstance(url, str) else "",
        "present": bool(candidates),
        "wouldSend": chosen is not None,
        "reason": reason,
        "cookie": chosen,
        "cookies": candidates,
        "bundleCookie": bool(bundles),
        "expiresInMs": expires_in_ms,
    }


def _fingerprint_of(description: Mapping[str, Any] | None) -> str | None:
    if not description:
        return None
    cookie = description.get("cookie")
    if isinstance(cookie, Mapping) and cookie.get("valueFingerprint"):
        return str(cookie["valueFingerprint"])
    cookies = description.get("cookies")
    if isinstance(cookies, (list, tuple)) and cookies:
        first = cookies[0]
        if isinstance(first, Mapping) and first.get("valueFingerprint"):
            return str(first["valueFingerprint"])
    return None


def clearance_value_changed(before: Mapping[str, Any] | None, after: Mapping[str, Any] | None) -> bool | None:
    first = _fingerprint_of(before)
    second = _fingerprint_of(after)
    if not first or not second:
        return None
    return first != second


def _safe_text(value: Any, limit: int = 200) -> str | None:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)[:limit]
    if not isinstance(value, str):
        return None
    trimmed = re.sub(r"\s+", " ", value).strip()
    return trimmed[:limit] if trimmed else None


def challenge_stage_of(state: Mapping[str, Any] | None) -> str:
    """Classify the challenge page's own state: checkbox / solved / verifying / unknown."""
    if not isinstance(state, Mapping):
        return "unknown"
    if state.get("interactive") is True or (state.get("checkbox") and (state["checkbox"] or {}).get("selector")):
        return "checkbox"
    if state.get("success") is True:
        return "solved"
    if not state.get("hasChallengeOpt") and not state.get("running") and not state.get("challengeScriptLoaded") and not state.get("stageText"):
        return "solved"
    if state.get("hasChallengeOpt") or state.get("running") or state.get("challengeScriptLoaded"):
        return "verifying"
    return "unknown"


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    return None


def attribute_clearance_rechallenge(
    *,
    status: str | None = None,
    url: str | None = None,
    page_title: str | None = None,
    clearance: Mapping[str, Any] | None = None,
    issued_clearance: Mapping[str, Any] | None = None,
    clearance_age_ms: float | None = None,
    response: Mapping[str, Any] | None = None,
    challenge: Mapping[str, Any] | None = None,
    first_challenge: Mapping[str, Any] | None = None,
    interaction: Mapping[str, Any] | None = None,
    page_still_challenging: bool = False,
) -> dict[str, Any] | None:
    """One stable attribution record for "cf_clearance exists and the site still serves the challenge".

    Returns ``None`` when that is not the situation (page usable, or no clearance was ever seen).
    Pure data in, pure data out, so both SDKs run identical rules.
    """
    still_challenging = status in CHALLENGE_STATUSES or page_still_challenging is True
    if not still_challenging:
        return None

    # A real re-challenge is a challenge *screen*. A site that merely keeps loading the challenge script on
    # its own page is mislabelled "interstitial" by the HTML heuristic; reporting that as a rejection would
    # hide a working clearance behind a false attribution.
    if isinstance(page_title, str) and page_title and not looks_like_challenge_screen(page_title):
        return None

    seen_clearance = bool(
        (isinstance(clearance, Mapping) and clearance.get("present"))
        or (isinstance(issued_clearance, Mapping) and issued_clearance.get("present"))
    )
    if not seen_clearance:
        return None

    response = response or {}
    interaction = interaction or {}
    challenge = challenge if isinstance(challenge, Mapping) else None
    first = first_challenge if isinstance(first_challenge, Mapping) else None
    age_ms = clearance_age_ms if isinstance(clearance_age_ms, (int, float)) and not isinstance(clearance_age_ms, bool) else None
    target_url = url if isinstance(url, str) else (clearance or {}).get("url") or ""

    attached = bool(isinstance(clearance, Mapping) and clearance.get("wouldSend") is True)
    # Compare the *token* only when a token existed at all. When the widget never finished, a differing value
    # just means the orchestration script rewrote its own placeholder; that says nothing about acceptance.
    _token = _number(challenge.get("turnstileTokenLength")) if challenge else None
    _token_missing = _token is not None and _token == 0
    value_changed = None if _token_missing else clearance_value_changed(issued_clearance, clearance)
    current_ray = _safe_text(challenge.get("cRay"), 64) if challenge else None
    first_ray = _safe_text(first.get("cRay"), 64) if first else None
    ray_changed = bool(current_ray and first_ray and current_ray != first_ray)
    current_type = _safe_text(challenge.get("cType"), 64) if challenge else None
    first_type = _safe_text(first.get("cType"), 64) if first else None
    type_changed = bool(current_type and first_type and current_type != first_type)

    causes: list[dict[str, str]] = []

    if isinstance(clearance, Mapping) and clearance.get("present") and not attached:
        causes.append({
            "code": "clearance-not-attached",
            "detail": f"the stored {CLEARANCE_COOKIE} would not be sent to {target_url or 'the target'} "
                      f"({clearance.get('reason')})",
        })

    # The decisive signal on a Managed Challenge that never lets go: the cookie exists, the page is still a
    # challenge screen, and the widget never produced its response token. Such a clearance was issued by the
    # orchestration script but never finalised, so re-serving the challenge is correct, not a rejected token.
    if _token_missing and (challenge is None or challenge.get("success") is not True):
        causes.append({
            "code": "challenge-never-completed",
            "detail": "the Turnstile widget never produced a response token "
                      f"(the page is still at stage \"{challenge_stage_of(challenge)}\"), so the "
                      f"{CLEARANCE_COOKIE} that was issued was never finalised and the site is still inside "
                      "the challenge",
        })
        # Inside a challenge that never completes, distinguish the two shapes a caller can act on.
        # ``turnstileMounted`` comes from the Playwright frame tree: the widget's iframe sits in a closed shadow
        # root, so the page's own DOM walk cannot see it. Its body is always empty (Turnstile renders from <head>),
        # so the useful fact is whether a frame exists at all — absent means the widget never even mounted, which is
        # a different shape from a mounted widget that stalled.
        if challenge and challenge.get("challengeScriptLoaded") is True and challenge.get("turnstileMounted") is False:
            causes.append({
                "code": "widget-not-mounted",
                "detail": "the challenge script loaded but no Turnstile frame was found, so the challenge has no "
                          "control to complete and waiting longer cannot resolve it; this shape is decided by the "
                          "exit being challenged rather than by the page",
            })

    forced = _number(interaction.get("forcedNavigations"))
    if forced is not None and forced > 0:
        causes.append({
            "code": "navigation-interrupted-telemetry",
            "detail": f"{int(forced)} automation-driven navigation(s) were issued while the challenge was active; "
                      "the challenge platform finalises the clearance by posting its own telemetry before the page "
                      "reloads itself, and a navigation in that window cancels the exchange",
        })

    if interaction.get("clicked") is True and interaction.get("interactive") is False:
        causes.append({
            "code": "click-on-non-interactive-widget",
            "detail": "a click was sent to the challenge area although no interactive control (checkbox) was on screen",
        })

    click_delay = _number(interaction.get("clickDelayMs"))
    if click_delay is not None and 0 <= click_delay < MIN_INTERACTION_DELAY_MS:
        causes.append({
            "code": "interaction-too-fast",
            "detail": f"the control was clicked {int(click_delay)}ms after the challenge appeared "
                      f"(< {MIN_INTERACTION_DELAY_MS}ms)",
        })

    if interaction.get("pageFocused") is False:
        causes.append({"code": "page-not-focused", "detail": "document.hasFocus() was false when the challenge was handled"})

    if age_ms is not None and 0 <= age_ms < FINALIZE_GRACE_MS:
        causes.append({
            "code": "clearance-not-finalised",
            "detail": f"the re-challenge was answered {int(age_ms)}ms after {CLEARANCE_COOKIE} first appeared "
                      f"(< {FINALIZE_GRACE_MS}ms), so the challenge platform's own finalisation had not completed",
        })

    if value_changed is True:
        causes.append({
            "code": "clearance-reissued",
            "detail": f"the site issued a different {CLEARANCE_COOKIE} during the re-challenge, so the previous "
                      "token was replaced rather than accepted",
        })

    if (ray_changed or type_changed) and not _token_missing:
        causes.append({
            "code": "new-challenge-chain",
            "detail": f"the re-challenge is a new challenge ({first_ray or '?'} -> {current_ray or '?'}, "
                      f"{first_type or '?'} -> {current_type or '?'}) rather than the previous one continuing",
        })

    if not causes:
        if attached:
            mitigated = response.get("cfMitigated")
            detail = f"the {CLEARANCE_COOKIE} was sent on the document request and the site answered with a challenge again"
            if mitigated:
                detail += f" (cf-mitigated: {mitigated})"
        else:
            detail = f"no {CLEARANCE_COOKIE} would have been attached to the document request"
        causes.append({"code": "server-rejected-clearance", "detail": detail})

    indicators: list[str] = ["clearance-present", CLEARANCE_RECHALLENGE_CODE]
    if attached:
        indicators.append("clearance-attached")
    if isinstance(clearance, Mapping) and clearance.get("present") and not attached:
        indicators.append(f"clearance-not-attached:{clearance.get('reason')}")
    if isinstance(clearance, Mapping) and clearance.get("bundleCookie"):
        indicators.append("clearance-bundle-cookie-present")
    if response.get("cfMitigated"):
        indicators.append(f"header:cf-mitigated={response.get('cfMitigated')}")
    if current_type:
        indicators.append(f"challenge-type:{current_type}")
    if ray_changed:
        indicators.append("challenge-ray-changed")
    if value_changed is True:
        indicators.append("clearance-reissued")
    for cause in causes:
        tag = f"cause:{cause['code']}"
        if tag not in indicators:
            indicators.append(tag)

    stage = challenge_stage_of(challenge)
    evidence: list[str] = []
    evidence.append(
        f"{CLEARANCE_COOKIE} {'would be sent' if attached else 'would not be sent'} to {target_url or 'the target'}"
        + ("" if attached else f" ({(clearance or {}).get('reason') or 'absent'})")
    )
    status_value = response.get("status")
    if status_value is not None:
        evidence.append(f"document response status {status_value}")
    if response.get("cfMitigated"):
        evidence.append(f"document response header cf-mitigated: {response['cfMitigated']}")
    if response.get("cfRay"):
        evidence.append(f"document response cf-ray: {response['cfRay']}")
    if current_ray:
        evidence.append(f"challenge page cRay {current_ray}{' (new)' if ray_changed else ''}")
    if current_type:
        evidence.append(f"challenge page cType {current_type}")
    if challenge and challenge.get("cvId"):
        evidence.append(f"challenge version cvId {challenge['cvId']}")
    if stage != "unknown":
        suffix = f': "{challenge["stageText"]}"' if challenge and challenge.get("stageText") else ""
        evidence.append(f"challenge stage {stage}{suffix}")
    token_length = _number(challenge.get("turnstileTokenLength")) if challenge else None
    if token_length is not None:
        evidence.append(
            f"the Turnstile widget had produced a response token ({int(token_length)} chars)"
            if token_length > 0
            else "the Turnstile widget had not produced a response token"
        )
    pending = _number(interaction.get("pendingChallengeRequests"))
    if pending is not None and pending > 0:
        evidence.append(f"{int(pending)} challenge-platform request(s) were still in flight")
    if forced is not None:
        evidence.append(f"{int(forced)} forced navigation(s)")
    soft = _number(interaction.get("softReloads"))
    if soft is not None:
        evidence.append(f"{int(soft)} in-page reload(s)")

    primary = causes[0]
    clearance_values = clearance or issued_clearance or {}
    clearance_cookie = clearance_values.get("cookie") if isinstance(clearance_values, Mapping) else None
    clearance_cookie = clearance_cookie if isinstance(clearance_cookie, Mapping) else {}

    return {
        "code": CLEARANCE_RECHALLENGE_CODE,
        "attribution": CLEARANCE_ATTRIBUTION,
        "status": status,
        "url": target_url,
        "primaryCause": primary["code"],
        "causes": causes,
        "indicators": indicators,
        "evidence": evidence,
        "hint": (
            f"{CLEARANCE_COOKIE} is present but the site served the challenge again. "
            f"Most likely cause: {primary['code']} — {primary['detail']}. "
            "A clearance is only honoured after the challenge platform's own finalisation exchange completes, so the "
            "page must be allowed to reload itself; nothing here retries to force it through."
        ),
        "validated": {
            "response": {
                "status": status_value if isinstance(status_value, int) else None,
                "cfMitigated": _safe_text(response.get("cfMitigated"), 64),
                "cfRay": _safe_text(response.get("cfRay"), 64),
            },
            "challenge": {
                "type": current_type,
                "cvId": _safe_text(challenge.get("cvId"), 32) if challenge else None,
                "cRay": current_ray,
                "cNounce": _safe_text(challenge.get("cNounce"), 64) if challenge else None,
                "cITime": _safe_text(challenge.get("cITime"), 32) if challenge else None,
                "stage": stage,
                "stageText": _safe_text(challenge.get("stageText"), 200) if challenge else None,
                "interactive": bool(challenge and challenge.get("interactive") is True),
                "turnstileTokenLength": int(token_length) if token_length is not None else None,
                "challengeScriptLoaded": bool(challenge and challenge.get("challengeScriptLoaded") is True),
                "turnstileMounted": (
                    challenge.get("turnstileMounted") if challenge and isinstance(challenge.get("turnstileMounted"), bool) else None
                ),
                "challengeFrames": (
                    challenge.get("challengeFrames")
                    if challenge and isinstance(challenge.get("challengeFrames"), int) and not isinstance(challenge.get("challengeFrames"), bool)
                    else None
                ),
            },
            "clearance": {
                "present": bool(clearance_values.get("present") if isinstance(clearance_values, Mapping) else False),
                "wouldSend": attached,
                "reason": (clearance_values.get("reason") if isinstance(clearance_values, Mapping) else None) or "unknown",
                "domain": clearance_cookie.get("domain") or None,
                "path": clearance_cookie.get("path") or None,
                "secure": clearance_cookie.get("secure"),
                "httpOnly": clearance_cookie.get("httpOnly"),
                "sameSite": clearance_cookie.get("sameSite"),
                "expiresInMs": (clearance or {}).get("expiresInMs") if isinstance(clearance, Mapping) else None,
                "ageMs": age_ms,
                "valueChanged": value_changed,
                "bundleCookie": bool(isinstance(clearance, Mapping) and clearance.get("bundleCookie")),
            },
            "interaction": {
                "clicked": interaction.get("clicked") is True,
                "interactive": interaction.get("interactive") is True,
                "clickDelayMs": click_delay,
                "pageFocused": interaction.get("pageFocused") if isinstance(interaction.get("pageFocused"), bool) else None,
                "pointerSteps": _number(interaction.get("pointerSteps")),
                "forcedNavigations": forced,
                "softReloads": soft,
                "pendingChallengeRequests": pending,
            },
            "navigation": {
                "firstRay": first_ray,
                "currentRay": current_ray,
                "rayChanged": ray_changed,
                "firstType": first_type,
                "currentType": current_type,
                "typeChanged": type_changed,
            },
        },
    }


@lru_cache(maxsize=1)
def challenge_state_source() -> str:
    """The vendored page-side challenge-state probe (single source: clearance.js)."""
    return (
        resources.files(__package__)
        .joinpath("_page_scripts", "challenge_state.js")
        .read_text(encoding="utf-8")
    )


def challenge_state_script() -> str:
    """JavaScript expression that returns the probe result."""
    return "(" + challenge_state_source() + ")()"


def read_challenge_state(page: Any, *, source: Any = None) -> dict[str, Any] | None:
    """Read the challenge page's own state synchronously (read-only). Returns None when unavailable."""
    evaluate = getattr(page, "evaluate", None)
    if not callable(evaluate):
        return None
    try:
        state = evaluate(challenge_state_script() if source is None else source)
        return state if isinstance(state, dict) else None
    except BaseException:
        return None


async def read_challenge_state_async(page: Any, *, source: Any = None) -> dict[str, Any] | None:
    """Read the challenge page's own state asynchronously (read-only)."""
    evaluate = getattr(page, "evaluate", None)
    if not callable(evaluate):
        return None
    try:
        pending = evaluate(challenge_state_script() if source is None else source)
        state = await pending if hasattr(pending, "__await__") else pending
        return state if isinstance(state, dict) else None
    except BaseException:
        return None
