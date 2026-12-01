"""Purely observational navigation diagnostics for standard Playwright pages."""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any, Callable, Mapping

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
)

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
) -> dict[str, Any]:
    """Pure observational classifier for a page navigation outcome."""
    lower_headers = _normalize_headers(headers)
    indicators: list[str] = []

    if error_message:
        msg = str(error_message)
        if any(p.search(msg) for p in _PROXY_ERROR_PATTERNS):
            indicators.append("proxy-transport-error")
            return {"status": "proxy_error", "indicators": indicators}
        proxy_had_failure = bool(
            proxy_diagnostics
            and (proxy_diagnostics.get("error_count", 0) > 0 or proxy_diagnostics.get("last_error"))
        )
        if proxy_had_failure and any(p.search(msg) for p in _TRANSPORT_DISCONNECT_PATTERNS):
            indicators.append("proxy-upstream-disconnect")
            return {"status": "proxy_error", "indicators": indicators}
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
            cookies_present = [c["name"] for c in cookies if _TRACKED_COOKIE_RE.search(c.get("name", ""))]
    except Exception:
        pass
    return {
        "final_url": final_url,
        "title": title,
        "html_snippet": html_snippet,
        "cookies_present": cookies_present,
    }


async def _read_snapshot_async(page: Any) -> dict[str, Any]:
    final_url = ""
    title = ""
    html_snippet = ""
    cookies_present: list[str] = []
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
            cookies_present = [c["name"] for c in cookies if _TRACKED_COOKIE_RE.search(c.get("name", ""))]
    except Exception:
        pass
    return {
        "final_url": final_url,
        "title": title,
        "html_snippet": html_snippet,
        "cookies_present": cookies_present,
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


def diagnose_page(
    page: Any,
    url: str,
    *,
    timeout_ms: int = 30000,
    settle_ms: int = 8000,
    poll_interval_ms: int = 500,
    wait_until: str = "domcontentloaded",
    proxy_diagnostics: Mapping[str, Any] | Callable[[], dict[str, Any]] | None = None,
    capture_console: bool = False,
    capture_failed_requests: bool = False,
    screenshot_on_failure_path: str | None = None,
) -> dict[str, Any]:
    """Navigate synchronously and return a structured observational diagnostic report."""
    if not hasattr(page, "goto"):
        raise TypeError("diagnose_page requires a Playwright Page instance")
    if not isinstance(url, str) or not url.strip():
        raise TypeError("diagnose_page requires a non-empty URL string")

    started = time.monotonic()
    http_status: int | None = None
    lower_headers: dict[str, str] = {}
    error_message: str | None = None
    console_errors, failed_requests, cleanup = _attach_page_observers(
        page,
        capture_console=capture_console,
        capture_failed_requests=capture_failed_requests,
    )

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
            proxy_snap = _get_proxy_snapshot(proxy_diagnostics)
            classification = classify_page_observation(
                http_status=http_status,
                headers=lower_headers,
                error_message=error_message,
                proxy_diagnostics=proxy_snap,
            )
            final_url = ""
            try:
                final_url = str(page.url)
            except Exception:
                pass
            screenshot_path = _maybe_screenshot(classification["status"])
            return {
                "url": url,
                "final_url": final_url,
                "status": classification["status"],
                "http_status": http_status,
                "title": "",
                "elapsed_ms": int((time.monotonic() - started) * 1000),
                "settled_after_ms": 0,
                "cleared_interstitial": False,
                "indicators": classification["indicators"],
                "cookies_present": [],
                "headers": _summarize_headers(lower_headers),
                "console_errors": console_errors,
                "failed_requests": failed_requests,
                "screenshot_path": screenshot_path,
                "error": error_message,
                "proxy_diagnostics": proxy_snap,
            }

        snap = _read_snapshot_sync(page)
        proxy_snap = _get_proxy_snapshot(proxy_diagnostics)
        classification = classify_page_observation(
            http_status=http_status,
            headers=lower_headers,
            title=snap["title"],
            html_snippet=snap["html_snippet"],
            final_url=snap["final_url"],
            proxy_diagnostics=proxy_snap,
        )

        settled_after_ms = 0
        cleared_interstitial = False
        if classification["status"] == "interstitial" and settle_ms > 0:
            settle_start = time.monotonic()
            deadline = settle_start + settle_ms / 1000.0
            while time.monotonic() < deadline:
                remaining = deadline - time.monotonic()
                time.sleep(min(poll_interval_ms / 1000.0, max(0.05, remaining)))
                snap = _read_snapshot_sync(page)
                proxy_snap = _get_proxy_snapshot(proxy_diagnostics)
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
                    settled_after_ms = int((time.monotonic() - settle_start) * 1000)
                    cleared_interstitial = recheck["status"] == "ok"
                    break
            if classification["status"] == "interstitial":
                settled_after_ms = int((time.monotonic() - settle_start) * 1000)

        screenshot_path = _maybe_screenshot(classification["status"])
        return {
            "url": url,
            "final_url": snap["final_url"],
            "status": classification["status"],
            "http_status": http_status,
            "title": snap["title"],
            "elapsed_ms": int((time.monotonic() - started) * 1000),
            "settled_after_ms": settled_after_ms,
            "cleared_interstitial": cleared_interstitial,
            "indicators": classification["indicators"],
            "cookies_present": snap["cookies_present"],
            "headers": _summarize_headers(lower_headers),
            "console_errors": console_errors,
            "failed_requests": failed_requests,
            "screenshot_path": screenshot_path,
            "error": None,
            "proxy_diagnostics": proxy_snap,
        }
    finally:
        cleanup()


async def diagnose_page_async(
    page: Any,
    url: str,
    *,
    timeout_ms: int = 30000,
    settle_ms: int = 8000,
    poll_interval_ms: int = 500,
    wait_until: str = "domcontentloaded",
    proxy_diagnostics: Mapping[str, Any] | Callable[[], dict[str, Any]] | None = None,
    capture_console: bool = False,
    capture_failed_requests: bool = False,
    screenshot_on_failure_path: str | None = None,
) -> dict[str, Any]:
    """Navigate asynchronously and return a structured observational diagnostic report."""
    if not hasattr(page, "goto"):
        raise TypeError("diagnose_page_async requires a Playwright async Page instance")
    if not isinstance(url, str) or not url.strip():
        raise TypeError("diagnose_page_async requires a non-empty URL string")

    started = time.monotonic()
    http_status: int | None = None
    lower_headers: dict[str, str] = {}
    error_message: str | None = None
    console_errors, failed_requests, cleanup = _attach_page_observers(
        page,
        capture_console=capture_console,
        capture_failed_requests=capture_failed_requests,
    )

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
            proxy_snap = _get_proxy_snapshot(proxy_diagnostics)
            classification = classify_page_observation(
                http_status=http_status,
                headers=lower_headers,
                error_message=error_message,
                proxy_diagnostics=proxy_snap,
            )
            final_url = ""
            try:
                final_url = str(page.url)
            except Exception:
                pass
            screenshot_path = await _maybe_screenshot(classification["status"])
            return {
                "url": url,
                "final_url": final_url,
                "status": classification["status"],
                "http_status": http_status,
                "title": "",
                "elapsed_ms": int((time.monotonic() - started) * 1000),
                "settled_after_ms": 0,
                "cleared_interstitial": False,
                "indicators": classification["indicators"],
                "cookies_present": [],
                "headers": _summarize_headers(lower_headers),
                "console_errors": console_errors,
                "failed_requests": failed_requests,
                "screenshot_path": screenshot_path,
                "error": error_message,
                "proxy_diagnostics": proxy_snap,
            }

        snap = await _read_snapshot_async(page)
        proxy_snap = _get_proxy_snapshot(proxy_diagnostics)
        classification = classify_page_observation(
            http_status=http_status,
            headers=lower_headers,
            title=snap["title"],
            html_snippet=snap["html_snippet"],
            final_url=snap["final_url"],
            proxy_diagnostics=proxy_snap,
        )

        settled_after_ms = 0
        cleared_interstitial = False
        if classification["status"] == "interstitial" and settle_ms > 0:
            settle_start = time.monotonic()
            deadline = settle_start + settle_ms / 1000.0
            while time.monotonic() < deadline:
                remaining = deadline - time.monotonic()
                await asyncio.sleep(min(poll_interval_ms / 1000.0, max(0.05, remaining)))
                snap = await _read_snapshot_async(page)
                proxy_snap = _get_proxy_snapshot(proxy_diagnostics)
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
                    settled_after_ms = int((time.monotonic() - settle_start) * 1000)
                    cleared_interstitial = recheck["status"] == "ok"
                    break
            if classification["status"] == "interstitial":
                settled_after_ms = int((time.monotonic() - settle_start) * 1000)

        screenshot_path = await _maybe_screenshot(classification["status"])
        return {
            "url": url,
            "final_url": snap["final_url"],
            "status": classification["status"],
            "http_status": http_status,
            "title": snap["title"],
            "elapsed_ms": int((time.monotonic() - started) * 1000),
            "settled_after_ms": settled_after_ms,
            "cleared_interstitial": cleared_interstitial,
            "indicators": classification["indicators"],
            "cookies_present": snap["cookies_present"],
            "headers": _summarize_headers(lower_headers),
            "console_errors": console_errors,
            "failed_requests": failed_requests,
            "screenshot_path": screenshot_path,
            "error": None,
            "proxy_diagnostics": proxy_snap,
        }
    finally:
        cleanup()
