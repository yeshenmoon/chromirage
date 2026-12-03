"""Purely observational navigation diagnostics for standard Playwright pages."""

from __future__ import annotations

import asyncio
import calendar
import inspect
import re
import time
from typing import Any, Callable, Mapping

from ._clearance import (
    CLEARANCE_RECHALLENGE_CODE,
    attribute_clearance_rechallenge,
    describe_clearance,
    read_challenge_state,
    read_challenge_state_async,
)

_INTERSTITIAL_TITLE_PATTERNS = (
    re.compile(r"just a moment", re.I),
    re.compile(r"attention required", re.I),
    re.compile(r"checking your browser", re.I),
    re.compile(r"please wait.*redirected", re.I),
    re.compile(r"one more step", re.I),
    re.compile(r"verify you are human", re.I),
    re.compile(r"security check", re.I),
    re.compile(r"ddos-guard", re.I),
)

_INTERSTITIAL_BODY_PATTERNS = (
    re.compile(r"cdn-cgi/challenge-platform", re.I),
    re.compile(r"cf-browser-verification", re.I),
    re.compile(r"_cf_chl_opt", re.I),
    re.compile(r"challenge-running", re.I),
    re.compile(r"turnstile/v0/api\.js", re.I),
    re.compile(r"checking if the site connection is secure", re.I),
    re.compile(r"enable javascript and cookies to continue", re.I),
    re.compile(r"ray id:", re.I),
)

_BLOCKED_TITLE_PATTERNS = (
    re.compile(r"access denied", re.I),
    re.compile(r"you have been blocked", re.I),
    re.compile(r"403 forbidden", re.I),
    re.compile(r"request blocked", re.I),
    re.compile(r"error 1020", re.I),
    re.compile(r"error 1015", re.I),
)

_BLOCKED_BODY_PATTERNS = (
    re.compile(r"sorry,\s*you have been blocked", re.I),
    re.compile(r"you are unable to access", re.I),
    re.compile(r"access to this page has been denied", re.I),
    re.compile(r"automated access", re.I),
    re.compile(r"error 1020", re.I),
)

_PROXY_ERROR_PATTERNS = (
    re.compile(r"ERR_PROXY_", re.I),
    re.compile(r"ERR_TUNNEL_CONNECTION_FAILED", re.I),
    re.compile(r"ERR_NO_SUPPORTED_PROXIES", re.I),
    re.compile(r"ERR_SOCKS_CONNECTION_FAILED", re.I),
    re.compile(r"ERR_UNEXPECTED_PROXY_AUTH", re.I),
    re.compile(r"ProxyUnreachableError", re.I),
)

_TRANSPORT_DISCONNECT_PATTERNS = (
    re.compile(r"ERR_CONNECTION_CLOSED", re.I),
    re.compile(r"ERR_CONNECTION_RESET", re.I),
    re.compile(r"ERR_EMPTY_RESPONSE", re.I),
    re.compile(r"ERR_CONNECTION_ABORTED", re.I),
    re.compile(r"ERR_TUNNEL_CONNECTION_FAILED", re.I),
)

_TLS_CERT_ERROR_RE = re.compile(r"\b(ERR_CERT_[A-Z0-9_]+)\b")

_ACTIVE_CHALLENGE_PATTERNS = (
    re.compile(r"cdn-cgi/challenge-platform", re.I),
    re.compile(r"_cf_chl_opt", re.I),
    re.compile(r"challenge-running", re.I),
    re.compile(r"turnstile/v0/api\.js", re.I),
    re.compile(r"checking if the site connection is secure", re.I),
)

DEFAULT_SETTLE_MS = 30_000
DEFAULT_MAX_SETTLE_MS = 45_000
DEFAULT_PROXY_PROBE_TIMEOUT_MS = 2_000
RETRYABLE_STATUSES = ("network_error", "timeout")

_TIMEOUT_PATTERNS = (
    re.compile(r"Timeout \d+ms exceeded", re.I),
    re.compile(r"ERR_TIMED_OUT", re.I),
    re.compile(r"ERR_CONNECTION_TIMED_OUT", re.I),
    re.compile(r"Navigation timeout", re.I),
)

_TRACKED_COOKIE_RE = re.compile(r"cf_clearance|__cf_bm|datadome|_abck", re.I)


def _normalize_headers(headers: Mapping[str, Any] | None) -> dict[str, str]:
    if not headers or not isinstance(headers, Mapping):
        return {}
    return {str(k).lower(): str(v) for k, v in headers.items()}


def _summarize_headers(lower_headers: dict[str, str]) -> dict[str, str]:
    out: dict[str, str] = {}
    if "server" in lower_headers:
        out["server"] = lower_headers["server"]
    if "cf-ray" in lower_headers:
        out["cf_ray"] = lower_headers["cf-ray"]
    if "cf-mitigated" in lower_headers:
        out["cf_mitigated"] = lower_headers["cf-mitigated"]
    if "content-type" in lower_headers:
        out["content_type"] = lower_headers["content-type"]
    return out


def _get_proxy_snapshot(proxy_diagnostics: Any) -> dict[str, Any] | None:
    if proxy_diagnostics is None:
        return None
    if callable(proxy_diagnostics):
        try:
            return proxy_diagnostics()
        except Exception:
            return None
    return proxy_diagnostics


def classify_page_observation(
    *,
    http_status: int | None = None,
    headers: Mapping[str, Any] | None = None,
    title: str = "",
    html_snippet: str = "",
    final_url: str = "",
    error_message: str | None = None,
    proxy_diagnostics: Mapping[str, Any] | None = None,
    proxy_probe: Mapping[str, Any] | None = None,
    proxy_error_during_navigation: bool | None = None,
    ca_trust: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Pure observational classifier for a page navigation outcome."""
    result = _classify(
        http_status=http_status,
        headers=headers,
        title=title,
        html_snippet=html_snippet,
        final_url=final_url,
        error_message=error_message,
        proxy_diagnostics=proxy_diagnostics,
        proxy_probe=proxy_probe,
        proxy_error_during_navigation=proxy_error_during_navigation,
        ca_trust=ca_trust,
    )
    return {"hint": None, "attribution": None, **result}


def _proxy_upstream_count(proxy_diagnostics: Mapping[str, Any] | None) -> int:
    if not proxy_diagnostics:
        return 0
    count = proxy_diagnostics.get("upstream_count")
    if isinstance(count, int) and not isinstance(count, bool):
        return count
    sizes = [
        len(set(proxy_diagnostics.get(key) or ()))
        for key in ("https_upstreams", "http_upstreams")
    ]
    return max(sizes or [0])


def _ca_trust_label(ca_trust: Mapping[str, Any] | None) -> str:
    count = 0
    path = ""
    if ca_trust:
        count = ca_trust.get("certificate_count") or len(ca_trust.get("certificates") or ())
        path = ca_trust.get("path") or ""
    plural = "" if count == 1 else "s"
    return f'ca_cert_path {f"{chr(34)}{path}{chr(34)} " if path else ""}({count} certificate{plural})'


def _classify_tls_error(code: str, ca_trust: Mapping[str, Any] | None) -> dict[str, Any]:
    indicators = ["tls-error"]
    indicators.append(
        "tls-cert-authority-invalid" if code == "ERR_CERT_AUTHORITY_INVALID" else f"tls-{code.lower().replace('_', '-')}"
    )
    if code == "ERR_CERT_AUTHORITY_INVALID":
        if ca_trust:
            hint = (
                f"Chromium rejected the certificate chain ({code}) even though {_ca_trust_label(ca_trust)} is configured. "
                "Chromium only matches the pinned SPKI hashes against certificates actually served in the TLS chain, and "
                "servers or TLS-inspecting proxies normally do not send their root CA. Add the presented leaf or "
                "intermediate certificate to the PEM bundle, or use ignore_https_errors=True as a last resort."
            )
        else:
            hint = (
                "The target, or a TLS-inspecting egress proxy, presented a certificate issued by a CA that Chromium does "
                f"not trust ({code}). If a sandbox egress proxy re-signs HTTPS traffic, pass its CA PEM via "
                "ca_cert_path (Python) / caCertPath (JS) / --ca-cert <pem> (network-doctor); that trusts only the "
                "supplied CA's public key. ignore_https_errors=True disables verification entirely and is not recommended."
            )
    else:
        hint = (
            f"Chromium rejected the server certificate ({code}). Check the system clock, the hostname, and whether a "
            "TLS-inspecting proxy is re-signing traffic; ignore_https_errors=True skips verification but is not recommended."
        )
    return {"status": "tls_error", "indicators": indicators, "hint": hint, "attribution": "tls"}


def _classify_transport_disconnect(
    msg: str,
    proxy_diagnostics: Mapping[str, Any],
    proxy_probe: Mapping[str, Any] | None,
    proxy_error_during_navigation: bool | None,
) -> dict[str, Any] | None:
    upstream_count = _proxy_upstream_count(proxy_diagnostics)
    single = upstream_count <= 1
    lifetime_failure = bool(proxy_diagnostics.get("error_count", 0) > 0 or proxy_diagnostics.get("last_error"))
    fresh_failure = lifetime_failure if proxy_error_during_navigation is None else bool(proxy_error_during_navigation)
    probe_dead = bool(proxy_probe and proxy_probe.get("all_unreachable") is True)
    probe_alive = bool(proxy_probe and proxy_probe.get("any_reachable") is True)
    last_err = proxy_diagnostics.get("last_error") or {}
    upstream = last_err.get("upstream")
    server = (
        upstream
        if upstream and upstream != "direct"
        else (
            proxy_diagnostics.get("active_https_upstream")
            or proxy_diagnostics.get("active_http_upstream")
            or "the upstream proxy"
        )
    )
    if probe_dead or fresh_failure:
        indicators = ["proxy-upstream-disconnect"]
        indicators.append("proxy-transient-failure" if probe_alive else "proxy-mid-session-dead")
        if single:
            indicators.append("single-proxy-no-fallback")
        if single:
            failover_text = (
                "Only one proxy was configured, so there was no failover target; configure several proxies "
                "(proxy=[a, b]) to survive a proxy death."
            )
        else:
            failover_text = f"Failover was configured across {upstream_count} proxies, but none of them accepted connections."
        if probe_dead:
            state = "a live probe confirms it is no longer reachable"
        elif probe_alive:
            state = "it answers probes again, so the outage may have been transient"
        else:
            state = "the local bridge recorded upstream connect/reset errors during this navigation"
        code_match = re.search(r"ERR_[A-Z_]+", msg)
        code = code_match.group(0) if code_match else "a transport disconnect"
        return {
            "status": "proxy_error",
            "indicators": indicators,
            "attribution": "proxy",
            "hint": f"Chromium reported {code}: {server} became unreachable mid-session ({state}). {failover_text}",
        }
    if probe_alive and proxy_error_during_navigation is False:
        return {
            "status": "network_error",
            "indicators": ["navigation-error", "proxy-upstream-alive"],
            "attribution": "target-or-network",
            "hint": (
                "The upstream proxy still answers probes and recorded no errors during this navigation, so the target "
                "or the network path beyond the proxy closed the connection."
            ),
        }
    return None


def _classify(
    *,
    http_status: int | None,
    headers: Mapping[str, Any] | None,
    title: str,
    html_snippet: str,
    final_url: str,
    error_message: str | None,
    proxy_diagnostics: Mapping[str, Any] | None,
    proxy_probe: Mapping[str, Any] | None,
    proxy_error_during_navigation: bool | None,
    ca_trust: Mapping[str, Any] | None,
) -> dict[str, Any]:
    lower_headers = _normalize_headers(headers)
    indicators: list[str] = []

    if error_message:
        msg = str(error_message)
        if any(p.search(msg) for p in _PROXY_ERROR_PATTERNS):
            indicators.append("proxy-transport-error")
            upstream_count = _proxy_upstream_count(proxy_diagnostics)
            single = upstream_count <= 1
            if proxy_diagnostics and single:
                indicators.append("single-proxy-no-fallback")
            probe_dead = bool(proxy_probe and proxy_probe.get("all_unreachable") is True)
            ever_worked = bool(proxy_diagnostics and (proxy_diagnostics.get("success_count") or 0) > 0)
            hint = (
                "Chromium could not establish a connection through the configured proxy. Verify the proxy is running, "
                "reachable, and accepts the supplied credentials."
            )
            if probe_dead and ever_worked:
                indicators.append("proxy-mid-session-dead")
                code_match = re.search(r"ERR_[A-Z_]+", msg)
                hint = (
                    f"Chromium reported {code_match.group(0) if code_match else 'a proxy error'}: the upstream proxy "
                    "worked earlier in this session but is now unreachable (a live probe confirms it). "
                )
                if single:
                    hint += (
                        "Only one proxy was configured, so there was no failover target; configure several proxies "
                        "(proxy=[a, b]) to survive a proxy death."
                    )
                else:
                    hint += f"Failover was configured across {upstream_count} proxies, but none of them accepted connections."
            elif probe_dead:
                indicators.append("proxy-unreachable")
            last_error = (proxy_diagnostics or {}).get("last_error")
            if last_error:
                note = f" ({last_error['note']})" if last_error.get("note") else ""
                hint += f" Last bridge error: {last_error.get('message')}{note}."
            return {"status": "proxy_error", "indicators": indicators, "attribution": "proxy", "hint": hint}
        tls_match = _TLS_CERT_ERROR_RE.search(msg)
        if tls_match:
            return _classify_tls_error(tls_match.group(1), ca_trust)
        if proxy_diagnostics and any(p.search(msg) for p in _TRANSPORT_DISCONNECT_PATTERNS):
            verdict = _classify_transport_disconnect(msg, proxy_diagnostics, proxy_probe, proxy_error_during_navigation)
            if verdict is not None:
                return verdict
        if any(p.search(msg) for p in _TIMEOUT_PATTERNS):
            indicators.append("navigation-timeout")
            return {"status": "timeout", "indicators": indicators}
        indicators.append("navigation-error")
        return {"status": "network_error", "indicators": indicators}

    cf_mitigated = lower_headers.get("cf-mitigated", "").lower()
    if "challenge" in cf_mitigated:
        indicators.append("header:cf-mitigated=challenge")
    if re.search(r"/cdn-cgi/challenge-platform", final_url or "", re.I):
        indicators.append("url:cdn-cgi-challenge")

    has_interstitial_title = False
    for p in _INTERSTITIAL_TITLE_PATTERNS:
        if p.search(title or ""):
            has_interstitial_title = True
            indicators.append(f"title:{p.pattern}")
            break

    has_interstitial_body = False
    for p in _INTERSTITIAL_BODY_PATTERNS:
        if p.search(html_snippet or ""):
            has_interstitial_body = True
            indicators.append(f"html:{p.pattern}")
            break

    if "challenge" in cf_mitigated or has_interstitial_title or has_interstitial_body:
        is_hard_block = any(p.search(title or "") for p in _BLOCKED_TITLE_PATTERNS) or any(
            p.search(html_snippet or "") for p in _BLOCKED_BODY_PATTERNS
        )
        if (
            is_hard_block
            and "challenge" not in cf_mitigated
            and not re.search(r"cdn-cgi/challenge-platform|_cf_chl_opt", html_snippet or "", re.I)
        ):
            indicators.append("hard-block-content")
            return {"status": "blocked", "indicators": indicators}
        return {"status": "interstitial", "indicators": indicators}

    if any(p.search(title or "") for p in _BLOCKED_TITLE_PATTERNS) or any(
        p.search(html_snippet or "") for p in _BLOCKED_BODY_PATTERNS
    ):
        indicators.append("blocked-page-marker")
        return {"status": "blocked", "indicators": indicators}

    if isinstance(http_status, int):
        if http_status in (403, 429, 451):
            indicators.append(f"http:{http_status}")
            return {"status": "blocked", "indicators": indicators}
        if http_status in (407, 502, 504):
            if proxy_diagnostics and (
                proxy_diagnostics.get("error_count", 0) > 0 or proxy_diagnostics.get("last_error")
            ):
                indicators.append(f"proxy-http:{http_status}")
                return {"status": "proxy_error", "indicators": indicators}
            indicators.append(f"http:{http_status}")
            return {"status": "network_error", "indicators": indicators}
        if http_status >= 500:
            indicators.append(f"http:{http_status}")
            return {"status": "network_error", "indicators": indicators}

    return {"status": "ok", "indicators": indicators}


def _read_snapshot_sync(page: Any) -> dict[str, Any]:
    final_url = ""
    title = ""
    html_snippet = ""
    cookies_present: list[str] = []
    cookie_list: list[dict[str, Any]] = []
    try:
        final_url = str(page.url)
    except Exception:
        pass
    try:
        title = str(page.title())
    except Exception:
        pass
    try:
        content = page.content()
        html_snippet = content[:16384] if isinstance(content, str) else ""
    except Exception:
        pass
    try:
        ctx = getattr(page, "context", None)
        if ctx is not None and final_url and re.match(r"^https?://", final_url, re.I):
            cookies = ctx.cookies([final_url])
            cookie_list = [dict(c) for c in cookies]
            cookies_present = [c["name"] for c in cookies if _TRACKED_COOKIE_RE.search(c.get("name", ""))]
    except Exception:
        pass
    return {
        "final_url": final_url,
        "title": title,
        "html_snippet": html_snippet,
        "cookies_present": cookies_present,
        "cookie_list": cookie_list,
    }


async def _read_snapshot_async(page: Any) -> dict[str, Any]:
    final_url = ""
    title = ""
    html_snippet = ""
    cookies_present: list[str] = []
    cookie_list: list[dict[str, Any]] = []
    try:
        final_url = str(page.url)
    except Exception:
        pass
    try:
        title = str(await page.title())
    except Exception:
        pass
    try:
        content = await page.content()
        html_snippet = content[:16384] if isinstance(content, str) else ""
    except Exception:
        pass
    try:
        ctx = getattr(page, "context", None)
        if ctx is not None and final_url and re.match(r"^https?://", final_url, re.I):
            cookies = await ctx.cookies([final_url])
            cookie_list = [dict(c) for c in cookies]
            cookies_present = [c["name"] for c in cookies if _TRACKED_COOKIE_RE.search(c.get("name", ""))]
    except Exception:
        pass
    return {
        "final_url": final_url,
        "title": title,
        "html_snippet": html_snippet,
        "cookies_present": cookies_present,
        "cookie_list": cookie_list,
    }


def _attach_page_observers(
    page: Any,
    *,
    capture_console: bool,
    capture_failed_requests: bool,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], Callable[[], None]]:
    console_errors: list[dict[str, Any]] = []
    failed_requests: list[dict[str, Any]] = []
    can_listen = callable(getattr(page, "on", None)) and callable(getattr(page, "remove_listener", None))

    def _on_console(msg: Any) -> None:
        if len(console_errors) >= 50:
            return
        try:
            msg_type = msg.type() if callable(getattr(msg, "type", None)) else getattr(msg, "type", None)
            if msg_type == "error":
                text = msg.text() if callable(getattr(msg, "text", None)) else str(getattr(msg, "text", ""))
                console_errors.append({"type": "console.error", "text": str(text)})
        except Exception:
            pass

    def _on_pageerror(err: Any) -> None:
        if len(console_errors) >= 50:
            return
        console_errors.append({"type": "pageerror", "text": str(err)})

    def _on_requestfailed(req: Any) -> None:
        if len(failed_requests) >= 50:
            return
        try:
            failure = getattr(req, "failure", None)
            if callable(failure):
                failure = failure()
            error_text = failure.get("errorText") if isinstance(failure, dict) else (str(failure) if failure else None)
            req_url = req.url() if callable(getattr(req, "url", None)) else getattr(req, "url", "")
            req_method = req.method() if callable(getattr(req, "method", None)) else getattr(req, "method", "")
            req_type = req.resource_type() if callable(getattr(req, "resource_type", None)) else getattr(req, "resource_type", "")
            failed_requests.append({
                "url": str(req_url),
                "method": str(req_method),
                "resource_type": str(req_type),
                "error_text": error_text,
            })
        except Exception:
            pass

    if can_listen and capture_console:
        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)
    if can_listen and capture_failed_requests:
        page.on("requestfailed", _on_requestfailed)

    def _cleanup() -> None:
        if can_listen and capture_console:
            try:
                page.remove_listener("console", _on_console)
                page.remove_listener("pageerror", _on_pageerror)
            except Exception:
                pass
        if can_listen and capture_failed_requests:
            try:
                page.remove_listener("requestfailed", _on_requestfailed)
            except Exception:
                pass

    return console_errors, failed_requests, _cleanup


def _read_source(source: Any) -> Any:
    if source is None or source is False:
        return None
    if callable(source):
        try:
            return source()
        except Exception:
            return None
    return source


def _holders(page: Any) -> list[Any]:
    holders = [page]
    try:
        ctx = getattr(page, "context", None)
    except Exception:
        ctx = None
    if ctx is not None and not callable(ctx):
        holders.append(ctx)
    return holders


def _resolve_handle(page: Any, option: Any, attached_name: str) -> Any:
    """Explicit option wins (False disables); otherwise use helpers attached by ``launch*``."""
    if option is False:
        return None
    if option is not None:
        return option
    for holder in _holders(page):
        try:
            fn = holder.__dict__.get(attached_name) if hasattr(holder, "__dict__") else None
        except Exception:
            fn = None
        if callable(fn):
            return fn
    return None


def _non_negative(value: Any, default: float, label: str) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0 or value != value or value == float("inf"):
        raise TypeError(f"{label} must be a finite, non-negative number")
    return value


def _has_active_challenge_markers(snap: Mapping[str, Any]) -> bool:
    body = snap.get("html_snippet") or ""
    return any(p.search(body) for p in _ACTIVE_CHALLENGE_PATTERNS)


def _snapshot_signature(snap: Mapping[str, Any]) -> str:
    return f"{snap['final_url']}|{snap['title']}|{len(snap['html_snippet'] or '')}"


def _proxy_error_during_navigation(
    before: Mapping[str, Any] | None, after: Mapping[str, Any] | None, started_wall: float
) -> bool | None:
    if not after:
        return None
    count_before = before.get("error_count") if before else None
    count_after = after.get("error_count")
    if isinstance(count_before, int) and isinstance(count_after, int):
        return count_after > count_before
    last_error = after.get("last_error")
    if last_error and last_error.get("timestamp"):
        try:
            stamp = calendar.timegm(time.strptime(last_error["timestamp"], "%Y-%m-%dT%H:%M:%SZ"))
        except ValueError:
            return None
        return stamp >= int(started_wall) - 1
    return None


class _Settle:
    """Passive settle bookkeeping: budget, adaptive extension, and final interstitial state."""

    def __init__(self, settle_ms: float, max_settle_ms: float, poll_interval_ms: float, snap: Mapping[str, Any]):
        self.start = time.monotonic()
        self.deadline = self.start + settle_ms / 1000.0
        self.hard_cap = self.start + max(max_settle_ms, settle_ms) / 1000.0
        self.extend_window = max(poll_interval_ms * 4, 3000) / 1000.0
        self.extend_step = max(poll_interval_ms * 4, 5000) / 1000.0
        self.last_signature = _snapshot_signature(snap)
        self.last_change = self.start
        self.extended = False

    def observe(self, snap: Mapping[str, Any]) -> None:
        signature = _snapshot_signature(snap)
        if signature != self.last_signature:
            self.last_signature = signature
            self.last_change = time.monotonic()

    def expired(self, snap: Mapping[str, Any]) -> bool:
        """True when the budget is exhausted and cannot be extended adaptively."""
        now = time.monotonic()
        if now < self.deadline:
            return False
        can_extend = self.deadline < self.hard_cap and (
            _has_active_challenge_markers(snap) or now - self.last_change <= self.extend_window
        )
        if not can_extend:
            return True
        self.deadline = min(self.deadline + self.extend_step, self.hard_cap)
        self.extended = True
        return False

    def sleep_seconds(self, poll_interval_ms: float) -> float:
        return min(poll_interval_ms / 1000.0, max(0.05, self.deadline - time.monotonic()))

    def elapsed_ms(self) -> int:
        return int((time.monotonic() - self.start) * 1000)

    def budget_ms(self) -> int:
        return int((self.deadline - self.start) * 1000)


def _timeout_classification(
    classification: dict[str, Any],
    settle: _Settle,
    rechallenge: dict[str, Any] | None = None,
) -> dict[str, Any]:
    extended = " (adaptively extended)" if settle.extended else ""
    if rechallenge:
        return {
            **classification,
            "status": "interstitial_timeout",
            "indicators": [*classification["indicators"], "interstitial-timeout", *rechallenge["indicators"]],
            "hint": rechallenge["hint"],
            "attribution": rechallenge["attribution"],
        }
    return {
        **classification,
        "status": "interstitial_timeout",
        "indicators": [*classification["indicators"], "interstitial-timeout"],
        "hint": (
            f"The page was still showing an active interstitial after the passive {settle.budget_ms()}ms settle budget"
            f"{extended}. local-chromium only observes and never interacts with challenges; raise "
            "settle_ms/max_settle_ms (CLI: --settle/--max-settle) if the site is known to auto-resolve more slowly."
        ),
        "attribution": "target",
    }


_NO_WAIT_HINT = (
    "An interstitial was observed and settle_ms is 0, so no passive wait was performed; "
    "the page may still resolve on its own."
)


def _error_result(
    url: str,
    final_url: str,
    classification: dict[str, Any],
    http_status: int | None,
    lower_headers: dict[str, str],
    started: float,
    console_errors: list[dict[str, Any]],
    failed_requests: list[dict[str, Any]],
    screenshot_path: str | None,
    error_message: str,
    proxy_snap: Any,
    proxy_probe: Any,
) -> dict[str, Any]:
    return {
        "url": url,
        "final_url": final_url,
        "status": classification["status"],
        "http_status": http_status,
        "title": "",
        "elapsed_ms": int((time.monotonic() - started) * 1000),
        "settled_after_ms": 0,
        "cleared_interstitial": False,
        "interstitial_state": None,
        "settle_budget_ms": 0,
        "settle_extended": False,
        "indicators": classification["indicators"],
        "hint": classification.get("hint"),
        "attribution": classification.get("attribution"),
        "rechallenge": None,
        "rechallenge_code": None,
        "cookies_present": [],
        "headers": _summarize_headers(lower_headers),
        "console_errors": console_errors,
        "failed_requests": failed_requests,
        "screenshot_path": screenshot_path,
        "error": error_message,
        "proxy_diagnostics": proxy_snap,
        "proxy_probe": proxy_probe,
    }


def _ok_result(
    url: str,
    snap: Mapping[str, Any],
    classification: dict[str, Any],
    http_status: int | None,
    lower_headers: dict[str, str],
    started: float,
    settled_after_ms: int,
    cleared: bool,
    interstitial_state: str | None,
    settle_budget_ms: int,
    settle_extended: bool,
    console_errors: list[dict[str, Any]],
    failed_requests: list[dict[str, Any]],
    screenshot_path: str | None,
    proxy_snap: Any,
    rechallenge: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "url": url,
        "final_url": snap["final_url"],
        "status": classification["status"],
        "http_status": http_status,
        "title": snap["title"],
        "elapsed_ms": int((time.monotonic() - started) * 1000),
        "settled_after_ms": settled_after_ms,
        "cleared_interstitial": cleared,
        "interstitial_state": interstitial_state,
        "settle_budget_ms": settle_budget_ms,
        "settle_extended": settle_extended,
        "indicators": classification["indicators"],
        "hint": classification.get("hint"),
        "attribution": classification.get("attribution"),
        "rechallenge": rechallenge,
        "rechallenge_code": "clearance-rechallenge" if rechallenge else None,
        "cookies_present": snap["cookies_present"],
        "headers": _summarize_headers(lower_headers),
        "console_errors": console_errors,
        "failed_requests": failed_requests,
        "screenshot_path": screenshot_path,
        "error": None,
        "proxy_diagnostics": proxy_snap,
        "proxy_probe": None,
    }


def _attribute_rechallenge(
    *,
    snapshot: Mapping[str, Any],
    url: str,
    status: str,
    http_status: int | None,
    lower_headers: Mapping[str, str],
    first_clearance: Mapping[str, Any] | None,
    first_challenge: Mapping[str, Any] | None,
    challenge: Mapping[str, Any] | None,
    age_ms: float | None,
) -> dict[str, Any] | None:
    """Build the ``clearance-rechallenge`` record for a still-challenging observation (or None)."""
    clearance = describe_clearance(snapshot.get("cookie_list") or [], url)
    summary = _summarize_headers(dict(lower_headers))
    return attribute_clearance_rechallenge(
        status=status,
        url=url,
        page_title=snapshot.get("title"),
        clearance=clearance,
        issued_clearance=first_clearance,
        clearance_age_ms=age_ms,
        response={
            "status": http_status,
            "cfMitigated": summary.get("cfMitigated"),
            "cfRay": summary.get("cfRay"),
        },
        challenge=challenge,
        first_challenge=first_challenge,
        interaction={"forcedNavigations": 0, "softReloads": 0, "clicked": False},
    )


def _validate_diagnose_args(
    fn_name: str,
    url: Any,
    settle_ms: Any,
    max_settle_ms: Any,
    retries: Any,
    retry_delay_ms: Any,
) -> tuple[float, float, int, float]:
    if not isinstance(url, str) or not url.strip():
        raise TypeError(f"{fn_name} requires a non-empty URL string")
    settle = _non_negative(settle_ms, DEFAULT_SETTLE_MS, "settle_ms")
    max_settle = _non_negative(
        max_settle_ms, DEFAULT_MAX_SETTLE_MS if settle_ms is None else settle, "max_settle_ms"
    )
    retry_count = _non_negative(retries, 0, "retries")
    if int(retry_count) != retry_count:
        raise TypeError("retries must be a non-negative integer")
    delay = _non_negative(retry_delay_ms, 1000, "retry_delay_ms")
    return settle, max(max_settle, settle), int(retry_count), delay


def _finalize(result: dict[str, Any], history: list[dict[str, Any]], started: float) -> dict[str, Any]:
    result["elapsed_ms"] = int((time.monotonic() - started) * 1000)
    result["attempts"] = len(history)
    result["retried"] = len(history) > 1
    result["attempt_history"] = history
    return result


def _diagnose_once_sync(
    page: Any,
    url: str,
    *,
    timeout_ms: float,
    settle_ms: float,
    max_settle_ms: float,
    poll_interval_ms: float,
    wait_until: str,
    proxy_diagnostics: Any,
    proxy_probe: Any,
    ca_trust: Any,
    probe_proxy_on_disconnect: bool,
    proxy_probe_timeout_ms: float,
    capture_console: bool,
    capture_failed_requests: bool,
    screenshot_on_failure_path: str | None,
) -> dict[str, Any]:
    started = time.monotonic()
    started_wall = time.time()
    http_status: int | None = None
    lower_headers: dict[str, str] = {}
    error_message: str | None = None
    console_errors, failed_requests, cleanup = _attach_page_observers(
        page,
        capture_console=capture_console,
        capture_failed_requests=capture_failed_requests,
    )
    proxy_source = _resolve_handle(page, proxy_diagnostics, "_lc_proxy_diagnostics")
    probe_source = _resolve_handle(page, proxy_probe, "_lc_proxy_probe")
    trust = _read_source(_resolve_handle(page, ca_trust, "_lc_ca_trust"))
    before = _read_source(proxy_source)

    def _maybe_screenshot(status: str) -> str | None:
        if not screenshot_on_failure_path or status == "ok" or not callable(getattr(page, "screenshot", None)):
            return None
        try:
            page.screenshot(path=screenshot_on_failure_path, full_page=False)
            return screenshot_on_failure_path
        except Exception:
            return None

    try:
        try:
            response = page.goto(url, wait_until=wait_until, timeout=timeout_ms)
            if response is not None:
                http_status = response.status
                try:
                    lower_headers = _normalize_headers(response.all_headers())
                except Exception:
                    lower_headers = _normalize_headers(getattr(response, "headers", None))
        except Exception as exc:
            error_message = str(exc)

        if error_message is not None:
            proxy_snap = _read_source(proxy_source)
            during = _proxy_error_during_navigation(before, proxy_snap, started_wall)
            probe_result = None
            if (
                proxy_snap
                and any(p.search(error_message) for p in _TRANSPORT_DISCONNECT_PATTERNS)
                and _proxy_upstream_count(proxy_snap) > 0
                and probe_proxy_on_disconnect
                and callable(probe_source)
            ):
                try:
                    probe_result = probe_source(timeout=proxy_probe_timeout_ms / 1000.0)
                except Exception:
                    probe_result = None
            if probe_result:
                proxy_snap = _read_source(proxy_source) or proxy_snap
            classification = classify_page_observation(
                http_status=http_status,
                headers=lower_headers,
                error_message=error_message,
                proxy_diagnostics=proxy_snap,
                proxy_probe=probe_result,
                proxy_error_during_navigation=during,
                ca_trust=trust,
            )
            final_url = ""
            try:
                final_url = str(page.url)
            except Exception:
                pass
            return _error_result(
                url, final_url, classification, http_status, lower_headers, started, console_errors,
                failed_requests, _maybe_screenshot(classification["status"]), error_message, proxy_snap, probe_result,
            )

        snap = _read_snapshot_sync(page)
        proxy_snap = _read_source(proxy_source)
        classification = classify_page_observation(
            http_status=http_status,
            headers=lower_headers,
            title=snap["title"],
            html_snippet=snap["html_snippet"],
            final_url=snap["final_url"],
            proxy_diagnostics=proxy_snap,
        )

        settled_after_ms = 0
        cleared = False
        interstitial_state: str | None = None
        settle_budget_ms = 0
        settle_extended = False
        rechallenge: dict[str, Any] | None = None
        if classification["status"] == "interstitial":
            # A clearance the browser already holds changes what "still an interstitial" means: the site has
            # asked for the challenge again even though the cookie was issued, which is its own attribution.
            first_clearance = describe_clearance(snap.get("cookie_list") or [], url)
            first_challenge = read_challenge_state(page)
            if settle_ms <= 0:
                interstitial_state = "unsettled_no_wait"
                rechallenge = _attribute_rechallenge(
                    snapshot=snap, url=url, status="interstitial", http_status=http_status,
                    lower_headers=lower_headers, first_clearance=first_clearance,
                    first_challenge=first_challenge, challenge=first_challenge, age_ms=0,
                )
                if rechallenge:
                    classification = {
                        **classification,
                        "indicators": [*classification["indicators"], *rechallenge["indicators"]],
                        "hint": rechallenge["hint"],
                        "attribution": rechallenge["attribution"],
                    }
                else:
                    classification = {**classification, "hint": _NO_WAIT_HINT, "attribution": "target"}
            else:
                settle = _Settle(settle_ms, max_settle_ms, poll_interval_ms, snap)
                resolved = False
                while True:
                    if settle.expired(snap):
                        break
                    time.sleep(settle.sleep_seconds(poll_interval_ms))
                    snap = _read_snapshot_sync(page)
                    proxy_snap = _read_source(proxy_source)
                    settle.observe(snap)
                    recheck = classify_page_observation(
                        http_status=200 if snap["final_url"] != url else None,
                        headers={},
                        title=snap["title"],
                        html_snippet=snap["html_snippet"],
                        final_url=snap["final_url"],
                        proxy_diagnostics=proxy_snap,
                    )
                    if recheck["status"] != "interstitial":
                        classification = recheck
                        cleared = recheck["status"] == "ok"
                        resolved = True
                        break
                settled_after_ms = settle.elapsed_ms()
                settle_budget_ms = settle.budget_ms()
                settle_extended = settle.extended
                if resolved:
                    interstitial_state = "settled"
                else:
                    interstitial_state = "still_challenging_at_deadline"
                    rechallenge = _attribute_rechallenge(
                        snapshot=snap, url=url, status="interstitial_timeout", http_status=http_status,
                        lower_headers=lower_headers, first_clearance=first_clearance,
                        first_challenge=first_challenge,
                        challenge=read_challenge_state(page),
                        age_ms=settled_after_ms if first_clearance.get("present") else None,
                    )
                    classification = _timeout_classification(classification, settle, rechallenge)

        return _ok_result(
            url, snap, classification, http_status, lower_headers, started, settled_after_ms, cleared,
            interstitial_state, settle_budget_ms, settle_extended, console_errors, failed_requests,
            _maybe_screenshot(classification["status"]), proxy_snap, rechallenge,
        )
    finally:
        cleanup()


async def _diagnose_once_async(
    page: Any,
    url: str,
    *,
    timeout_ms: float,
    settle_ms: float,
    max_settle_ms: float,
    poll_interval_ms: float,
    wait_until: str,
    proxy_diagnostics: Any,
    proxy_probe: Any,
    ca_trust: Any,
    probe_proxy_on_disconnect: bool,
    proxy_probe_timeout_ms: float,
    capture_console: bool,
    capture_failed_requests: bool,
    screenshot_on_failure_path: str | None,
) -> dict[str, Any]:
    started = time.monotonic()
    started_wall = time.time()
    http_status: int | None = None
    lower_headers: dict[str, str] = {}
    error_message: str | None = None
    console_errors, failed_requests, cleanup = _attach_page_observers(
        page,
        capture_console=capture_console,
        capture_failed_requests=capture_failed_requests,
    )
    proxy_source = _resolve_handle(page, proxy_diagnostics, "_lc_proxy_diagnostics")
    probe_source = _resolve_handle(page, proxy_probe, "_lc_proxy_probe")
    trust = _read_source(_resolve_handle(page, ca_trust, "_lc_ca_trust"))
    before = _read_source(proxy_source)

    async def _maybe_screenshot(status: str) -> str | None:
        if not screenshot_on_failure_path or status == "ok" or not callable(getattr(page, "screenshot", None)):
            return None
        try:
            await page.screenshot(path=screenshot_on_failure_path, full_page=False)
            return screenshot_on_failure_path
        except Exception:
            return None

    try:
        try:
            response = await page.goto(url, wait_until=wait_until, timeout=timeout_ms)
            if response is not None:
                http_status = response.status
                try:
                    lower_headers = _normalize_headers(await response.all_headers())
                except Exception:
                    lower_headers = _normalize_headers(getattr(response, "headers", None))
        except Exception as exc:
            error_message = str(exc)

        if error_message is not None:
            proxy_snap = _read_source(proxy_source)
            during = _proxy_error_during_navigation(before, proxy_snap, started_wall)
            probe_result = None
            if (
                proxy_snap
                and any(p.search(error_message) for p in _TRANSPORT_DISCONNECT_PATTERNS)
                and _proxy_upstream_count(proxy_snap) > 0
                and probe_proxy_on_disconnect
                and callable(probe_source)
            ):
                try:
                    if inspect.iscoroutinefunction(probe_source):
                        probe_result = await probe_source(timeout=proxy_probe_timeout_ms / 1000.0)
                    else:
                        probe_result = await asyncio.to_thread(
                            probe_source, timeout=proxy_probe_timeout_ms / 1000.0
                        )
                        if inspect.isawaitable(probe_result):
                            probe_result = await probe_result
                except Exception:
                    probe_result = None
            if probe_result:
                proxy_snap = _read_source(proxy_source) or proxy_snap
            classification = classify_page_observation(
                http_status=http_status,
                headers=lower_headers,
                error_message=error_message,
                proxy_diagnostics=proxy_snap,
                proxy_probe=probe_result,
                proxy_error_during_navigation=during,
                ca_trust=trust,
            )
            final_url = ""
            try:
                final_url = str(page.url)
            except Exception:
                pass
            return _error_result(
                url, final_url, classification, http_status, lower_headers, started, console_errors,
                failed_requests, await _maybe_screenshot(classification["status"]), error_message, proxy_snap,
                probe_result,
            )

        snap = await _read_snapshot_async(page)
        proxy_snap = _read_source(proxy_source)
        classification = classify_page_observation(
            http_status=http_status,
            headers=lower_headers,
            title=snap["title"],
            html_snippet=snap["html_snippet"],
            final_url=snap["final_url"],
            proxy_diagnostics=proxy_snap,
        )

        settled_after_ms = 0
        cleared = False
        interstitial_state: str | None = None
        settle_budget_ms = 0
        settle_extended = False
        rechallenge: dict[str, Any] | None = None
        if classification["status"] == "interstitial":
            first_clearance = describe_clearance(snap.get("cookie_list") or [], url)
            first_challenge = await read_challenge_state_async(page)
            if settle_ms <= 0:
                interstitial_state = "unsettled_no_wait"
                rechallenge = _attribute_rechallenge(
                    snapshot=snap, url=url, status="interstitial", http_status=http_status,
                    lower_headers=lower_headers, first_clearance=first_clearance,
                    first_challenge=first_challenge, challenge=first_challenge, age_ms=0,
                )
                if rechallenge:
                    classification = {
                        **classification,
                        "indicators": [*classification["indicators"], *rechallenge["indicators"]],
                        "hint": rechallenge["hint"],
                        "attribution": rechallenge["attribution"],
                    }
                else:
                    classification = {**classification, "hint": _NO_WAIT_HINT, "attribution": "target"}
            else:
                settle = _Settle(settle_ms, max_settle_ms, poll_interval_ms, snap)
                resolved = False
                while True:
                    if settle.expired(snap):
                        break
                    await asyncio.sleep(settle.sleep_seconds(poll_interval_ms))
                    snap = await _read_snapshot_async(page)
                    proxy_snap = _read_source(proxy_source)
                    settle.observe(snap)
                    recheck = classify_page_observation(
                        http_status=200 if snap["final_url"] != url else None,
                        headers={},
                        title=snap["title"],
                        html_snippet=snap["html_snippet"],
                        final_url=snap["final_url"],
                        proxy_diagnostics=proxy_snap,
                    )
                    if recheck["status"] != "interstitial":
                        classification = recheck
                        cleared = recheck["status"] == "ok"
                        resolved = True
                        break
                settled_after_ms = settle.elapsed_ms()
                settle_budget_ms = settle.budget_ms()
                settle_extended = settle.extended
                if resolved:
                    interstitial_state = "settled"
                else:
                    interstitial_state = "still_challenging_at_deadline"
                    rechallenge = _attribute_rechallenge(
                        snapshot=snap, url=url, status="interstitial_timeout", http_status=http_status,
                        lower_headers=lower_headers, first_clearance=first_clearance,
                        first_challenge=first_challenge,
                        challenge=await read_challenge_state_async(page),
                        age_ms=settled_after_ms if first_clearance.get("present") else None,
                    )
                    classification = _timeout_classification(classification, settle, rechallenge)

        return _ok_result(
            url, snap, classification, http_status, lower_headers, started, settled_after_ms, cleared,
            interstitial_state, settle_budget_ms, settle_extended, console_errors, failed_requests,
            await _maybe_screenshot(classification["status"]), proxy_snap, rechallenge,
        )
    finally:
        cleanup()


def diagnose_page(
    page: Any,
    url: str,
    *,
    timeout_ms: int = 30000,
    settle_ms: int | None = None,
    max_settle_ms: int | None = None,
    poll_interval_ms: int = 500,
    wait_until: str = "domcontentloaded",
    proxy_diagnostics: Mapping[str, Any] | Callable[[], dict[str, Any]] | bool | None = None,
    proxy_probe: Callable[..., dict[str, Any]] | bool | None = None,
    ca_trust: Mapping[str, Any] | Callable[[], dict[str, Any]] | bool | None = None,
    probe_proxy_on_disconnect: bool = True,
    proxy_probe_timeout_ms: int = DEFAULT_PROXY_PROBE_TIMEOUT_MS,
    retries: int = 0,
    retry_delay_ms: int = 1000,
    capture_console: bool = False,
    capture_failed_requests: bool = False,
    screenshot_on_failure_path: str | None = None,
) -> dict[str, Any]:
    """Navigate synchronously and return a structured observational diagnostic report.

    Strictly observational: ``settle_ms`` (default 30000) is a passive wait for an interstitial to resolve on
    its own, adaptively extended up to ``max_settle_ms`` (default 45000 when ``settle_ms`` is not given, else
    ``settle_ms``). ``interstitial_timeout`` means the page was still challenging at the deadline;
    ``interstitial`` means no wait was performed (``settle_ms=0``). ``retries`` re-runs the navigation only when
    an attempt classified as ``network_error`` or ``timeout``.
    """
    if not hasattr(page, "goto"):
        raise TypeError("diagnose_page requires a Playwright Page instance")
    settle, max_settle, retry_count, delay = _validate_diagnose_args(
        "diagnose_page", url, settle_ms, max_settle_ms, retries, retry_delay_ms
    )
    started = time.monotonic()
    history: list[dict[str, Any]] = []
    result: dict[str, Any] = {}
    for attempt in range(1, retry_count + 2):
        result = _diagnose_once_sync(
            page,
            url,
            timeout_ms=timeout_ms,
            settle_ms=settle,
            max_settle_ms=max_settle,
            poll_interval_ms=poll_interval_ms,
            wait_until=wait_until,
            proxy_diagnostics=proxy_diagnostics,
            proxy_probe=proxy_probe,
            ca_trust=ca_trust,
            probe_proxy_on_disconnect=probe_proxy_on_disconnect,
            proxy_probe_timeout_ms=proxy_probe_timeout_ms,
            capture_console=capture_console,
            capture_failed_requests=capture_failed_requests,
            screenshot_on_failure_path=screenshot_on_failure_path,
        )
        history.append({"attempt": attempt, "status": result["status"], "error": result["error"]})
        if attempt > retry_count or result["status"] not in RETRYABLE_STATUSES:
            break
        if delay > 0:
            time.sleep(delay / 1000.0)
    return _finalize(result, history, started)


async def diagnose_page_async(
    page: Any,
    url: str,
    *,
    timeout_ms: int = 30000,
    settle_ms: int | None = None,
    max_settle_ms: int | None = None,
    poll_interval_ms: int = 500,
    wait_until: str = "domcontentloaded",
    proxy_diagnostics: Mapping[str, Any] | Callable[[], dict[str, Any]] | bool | None = None,
    proxy_probe: Callable[..., Any] | bool | None = None,
    ca_trust: Mapping[str, Any] | Callable[[], dict[str, Any]] | bool | None = None,
    probe_proxy_on_disconnect: bool = True,
    proxy_probe_timeout_ms: int = DEFAULT_PROXY_PROBE_TIMEOUT_MS,
    retries: int = 0,
    retry_delay_ms: int = 1000,
    capture_console: bool = False,
    capture_failed_requests: bool = False,
    screenshot_on_failure_path: str | None = None,
) -> dict[str, Any]:
    """Navigate asynchronously and return a structured observational diagnostic report (see ``diagnose_page``)."""
    if not hasattr(page, "goto"):
        raise TypeError("diagnose_page_async requires a Playwright async Page instance")
    settle, max_settle, retry_count, delay = _validate_diagnose_args(
        "diagnose_page_async", url, settle_ms, max_settle_ms, retries, retry_delay_ms
    )
    started = time.monotonic()
    history: list[dict[str, Any]] = []
    result: dict[str, Any] = {}
    for attempt in range(1, retry_count + 2):
        result = await _diagnose_once_async(
            page,
            url,
            timeout_ms=timeout_ms,
            settle_ms=settle,
            max_settle_ms=max_settle,
            poll_interval_ms=poll_interval_ms,
            wait_until=wait_until,
            proxy_diagnostics=proxy_diagnostics,
            proxy_probe=proxy_probe,
            ca_trust=ca_trust,
            probe_proxy_on_disconnect=probe_proxy_on_disconnect,
            proxy_probe_timeout_ms=proxy_probe_timeout_ms,
            capture_console=capture_console,
            capture_failed_requests=capture_failed_requests,
            screenshot_on_failure_path=screenshot_on_failure_path,
        )
        history.append({"attempt": attempt, "status": result["status"], "error": result["error"]})
        if attempt > retry_count or result["status"] not in RETRYABLE_STATUSES:
            break
        if delay > 0:
            await asyncio.sleep(delay / 1000.0)
    return _finalize(result, history, started)
