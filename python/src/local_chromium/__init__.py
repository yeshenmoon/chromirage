"""Managed synchronous and asynchronous contexts for standard Playwright Chromium."""
from __future__ import annotations

import asyncio
import inspect
import math
import os
import sys
import threading
from typing import Any
from weakref import WeakKeyDictionary

from playwright.async_api import async_playwright
from playwright.sync_api import sync_playwright

from ._proxy import (
    LocalProxyBridge,
    ProxyUnreachableError,
    UNSET,
    activate_proxy_plan,
    check_proxy_health,
    resolve_proxy_plan,
    validate_health_check_option,
)
from ._runtime import (
    SUPPORTED_REGIONS,
    XvfbSession,
    headful_preset,
    merge_headers,
    resolve_region_settings,
    validate_extra_http_headers,
    validate_xvfb_option,
)

from ._diagnostics import (
    classify_page_observation,
    diagnose_page,
    diagnose_page_async,
)
from ._geoip import (
    clear_geoip_cache,
    lookup_exit_geo,
    validate_geoip_option,
)
from ._pool import (
    AsyncBrowserPool as _AsyncBrowserPool,
    BrowserPool as _BrowserPool,
    available_memory_mb,
    get_process_tree_rss_mb,
    kill_process_tree,
    recommend_max_concurrent,
)
from ._profiles import ClearanceBindingWarning, ProfileLockedError, ProfileManager, validate_profile_name
from ._proxy_router import ProxyRouter
from ._tls_trust import chromium_trust_args, describe_ca_trust, load_ca_certificates
from ._stealth import (
    STEALTH_FLAGS,
    build_stealth_script,
    notification_permission_from,
    resolve_stealth_option,
    stealth_init_source,
)
from ._fingerprint import (
    FINGERPRINT_VERSION,
    build_fingerprint_script,
    derive_fingerprint,
    fingerprint_file_path,
    load_fingerprint,
    resolve_fingerprint,
    resolve_fingerprint_option,
    save_fingerprint,
    seed_for_profile,
    fingerprint_init_source,
    summarize_fingerprint,
    user_agent_for,
)
from ._consistency import (
    REGION_TIMEZONES,
    assert_fingerprint_coherence,
    assert_fingerprint_coherence_async,
    coherence_script,
    collect_page_snapshot,
    coherence_source,
    collect_page_snapshot_async,
    failed_checks,
    snapshot_script,
    snapshot_source,
)
from ._behavior import (
    bezier_path,
    challenge_layer,
    create_rng,
    human_hover_jitter,
    human_hover_jitter_async,
    human_mouse_move,
    human_mouse_move_async,
    human_pause,
    human_pause_async,
    human_scroll,
    human_scroll_async,
    is_challenge_status,
    locate_turnstile,
    locate_turnstile_async,
    pointer_duration_ms,
    scroll_plan,
    solve_turnstile,
    solve_turnstile_async,
    wait_for_clearance,
    wait_for_clearance_async,
    wait_for_stable_widget,
    wait_for_stable_widget_async,
)
from ._clearance import (
    CHALLENGE_STATUSES,
    CLEARANCE_ATTRIBUTION,
    CLEARANCE_BUNDLE_COOKIE,
    CLEARANCE_COOKIE,
    CLEARANCE_RECHALLENGE_CODE,
    FINALIZE_GRACE_MS,
    HANDOFF_IDLE_MS,
    MIN_INTERACTION_DELAY_MS,
    WIDGET_STABLE_MS,
    attribute_clearance_rechallenge,
    challenge_stage_of,
    challenge_state_script,
    challenge_state_source,
    clearance_value_changed,
    describe_clearance,
    looks_like_challenge_screen,
    read_challenge_state,
    read_challenge_state_async,
)
from ._challenge import (
    challenge_preset,
    current_exit_ip,
    current_exit_ip_async,
    remember_clearance,
    reuse_clearance,
    visit_with_challenge,
    visit_with_challenge_async,
)
from ._attach import (
    DEFAULT_CONNECT_TIMEOUT_MS,
    DEFAULT_PROBE_TIMEOUT_MS,
    DEFAULT_STARTUP_TIMEOUT_MS,
    DEFAULT_TUNNEL_TIMEOUT_MS,
    AsyncAttachedContext,
    AsyncDebugBrowser,
    AttachedContext,
    DebugBrowser,
    connect,
    connect_async,
    connect_via_ssh,
    connect_via_ssh_async,
    get_free_port,
    launch_debug_browser,
    launch_debug_browser_async,
    resolve_cdp_endpoint,
)
from ._webrtc import chromium_webrtc_args, resolve_webrtc_policy
from ._shields import (
    SHIELD_VENDORS,
    classify_shield,
    is_retryable_shield,
    is_shielded,
)
from ._shield_wait import (
    DEFAULT_SHIELD_POLL_MS,
    DEFAULT_SHIELD_TIMEOUT_MS,
    actions_for_shield,
    read_shield_observation,
    read_shield_observation_async,
    settle_shield,
    settle_shield_async,
)
from .agent import (
    AGENT_COMMANDS,
    MAX_EVAL_BYTES,
    MAX_TEXT_CHARS,
    SNAPSHOT_MAX_BYTES,
    SNAPSHOT_MAX_NODES,
    AgentError,
    AgentSession,
    assert_headless_safe,
    cap_snapshot,
    create_agent_session,
    dispatch_command,
    get_capabilities,
    read_pinned_versions,
    resolve_headless_launch,
    run_line_protocol,
)

__all__ = [
    "Browser", "AsyncBrowser", "BrowserContext", "AsyncBrowserContext",
    "BrowserPool", "AsyncBrowserPool", "ClearanceBindingWarning", "ProfileLockedError", "ProfileManager", "ProxyRouter",
    "ProxyUnreachableError", "SUPPORTED_REGIONS",
    "check_proxy_health", "classify_page_observation", "clear_geoip_cache",
    "diagnose_page", "diagnose_page_async",
    "available_memory_mb", "recommend_max_concurrent",
    "get_process_tree_rss_mb", "headful_preset", "kill_process_tree",
    "load_ca_certificates", "lookup_exit_geo", "resolve_region_settings", "resolve_webrtc_policy",
    "validate_profile_name",
    # stealth / fingerprint surface
    "resolve_stealth_option", "resolve_fingerprint_option", "derive_fingerprint", "summarize_fingerprint",
    "build_stealth_script", "build_fingerprint_script", "notification_permission_from",
    "seed_for_profile", "fingerprint_file_path", "load_fingerprint", "save_fingerprint", "user_agent_for",
    # behaviour engine + challenge flow
    "challenge_preset", "challenge_layer", "create_rng", "bezier_path", "pointer_duration_ms", "scroll_plan",
    "human_mouse_move", "human_mouse_move_async", "human_hover_jitter", "human_hover_jitter_async",
    "human_scroll", "human_scroll_async", "human_pause", "human_pause_async", "is_challenge_status",
    "wait_for_clearance", "wait_for_clearance_async", "locate_turnstile", "locate_turnstile_async",
    "solve_turnstile", "solve_turnstile_async", "visit_with_challenge", "visit_with_challenge_async",
    "reuse_clearance", "remember_clearance", "current_exit_ip", "current_exit_ip_async",
    "wait_for_stable_widget", "wait_for_stable_widget_async",
    # cross-shield identification + settlement
    "SHIELD_VENDORS", "classify_shield", "is_shielded", "is_retryable_shield",
    "DEFAULT_SHIELD_TIMEOUT_MS", "DEFAULT_SHIELD_POLL_MS", "actions_for_shield",
    "read_shield_observation", "read_shield_observation_async", "settle_shield", "settle_shield_async",
    # clearance diagnosis (post-clearance re-challenge attribution)
    "CLEARANCE_COOKIE", "CLEARANCE_BUNDLE_COOKIE", "CLEARANCE_RECHALLENGE_CODE", "CLEARANCE_ATTRIBUTION",
    "FINALIZE_GRACE_MS", "MIN_INTERACTION_DELAY_MS", "HANDOFF_IDLE_MS", "WIDGET_STABLE_MS",
    "describe_clearance", "clearance_value_changed", "challenge_stage_of", "attribute_clearance_rechallenge",
    "looks_like_challenge_screen",
    "read_challenge_state", "read_challenge_state_async", "challenge_state_script", "challenge_state_source",
    # consistency self-check
    "collect_page_snapshot", "collect_page_snapshot_async", "assert_fingerprint_coherence",
    "assert_fingerprint_coherence_async", "failed_checks", "snapshot_script", "coherence_script",
    "REGION_TIMEZONES", "FINGERPRINT_VERSION", "STEALTH_FLAGS", "stealth_init_source",
    "fingerprint_init_source", "snapshot_source", "coherence_source",
    # machine-facing agent protocol (headless-only)
    "AGENT_COMMANDS", "AgentError", "AgentSession", "SNAPSHOT_MAX_NODES", "SNAPSHOT_MAX_BYTES",
    "MAX_TEXT_CHARS", "MAX_EVAL_BYTES", "assert_headless_safe", "resolve_headless_launch",
    "cap_snapshot", "create_agent_session", "dispatch_command", "get_capabilities",
    "read_pinned_versions", "run_line_protocol",
    "launch", "launch_async", "launch_context", "launch_context_async",
    "launch_persistent_context", "launch_persistent_context_async",
    # attach an existing browser over CDP (local desktop / user's Chrome / VM over SSH)
    "AttachedContext", "AsyncAttachedContext", "DebugBrowser", "AsyncDebugBrowser",
    "connect", "connect_async", "connect_via_ssh", "connect_via_ssh_async",
    "launch_debug_browser", "launch_debug_browser_async",
    "resolve_cdp_endpoint", "get_free_port",
    "DEFAULT_CONNECT_TIMEOUT_MS", "DEFAULT_PROBE_TIMEOUT_MS",
    "DEFAULT_STARTUP_TIMEOUT_MS", "DEFAULT_TUNNEL_TIMEOUT_MS",
]

_thread = threading.local()
_CONTEXT_OPTIONS = frozenset({
    "accept_downloads", "base_url", "color_scheme", "device_scale_factor",
    "extra_http_headers", "geolocation", "has_touch", "ignore_https_errors",
    "is_mobile", "locale", "no_viewport", "permissions", "record_har_path",
    "reduced_motion", "region", "storage_state", "timezone", "timezone_id",
    "user_agent", "viewport",
})


def _validate_geolocation(geo: Any) -> None:
    if not isinstance(geo, dict):
        raise TypeError("geolocation must be a dict with latitude and longitude")
    lat = geo.get("latitude")
    lon = geo.get("longitude")
    if isinstance(lat, bool) or not isinstance(lat, (int, float)) or not math.isfinite(lat) or not (-90 <= lat <= 90):
        raise TypeError("geolocation.latitude must be a finite number between -90 and 90")
    if isinstance(lon, bool) or not isinstance(lon, (int, float)) or not math.isfinite(lon) or not (-180 <= lon <= 180):
        raise TypeError("geolocation.longitude must be a finite number between -180 and 180")
    acc = geo.get("accuracy")
    if acc is not None and (isinstance(acc, bool) or not isinstance(acc, (int, float)) or not math.isfinite(acc) or acc < 0):
        raise TypeError("geolocation.accuracy must be a non-negative finite number")


def _context_options(options, *, persistent=False):
    options = dict(options)
    unknown = options.keys() - _CONTEXT_OPTIONS
    if unknown:
        raise TypeError(f"Unsupported context option: {', '.join(sorted(unknown))}")
    if persistent and "storage_state" in options:
        raise TypeError("Persistent contexts store state in user_data_dir")
    if "ignore_https_errors" in options and not isinstance(options["ignore_https_errors"], bool):
        raise TypeError("ignore_https_errors must be a boolean")
    if "user_agent" in options and (not isinstance(options["user_agent"], str) or not options["user_agent"].strip()):
        raise TypeError("user_agent must be a non-empty string")
    if "device_scale_factor" in options:
        dsf = options["device_scale_factor"]
        if isinstance(dsf, bool) or not isinstance(dsf, (int, float)) or not math.isfinite(dsf) or dsf <= 0:
            raise TypeError("device_scale_factor must be a positive finite number")
    for bool_key in ("is_mobile", "has_touch"):
        if bool_key in options and not isinstance(options[bool_key], bool):
            raise TypeError(f"{bool_key} must be a boolean")
    if "permissions" in options:
        perms = options["permissions"]
        if not isinstance(perms, (list, tuple)) or not all(isinstance(p, str) and p for p in perms):
            raise TypeError("permissions must be a list of non-empty strings")
    if "geolocation" in options and options["geolocation"] is not None:
        _validate_geolocation(options["geolocation"])
    if "record_har_path" in options and options["record_har_path"] is not None:
        har = options["record_har_path"]
        if isinstance(har, os.PathLike):
            har = os.fspath(har)
        if not isinstance(har, str) or not har.strip():
            raise TypeError("record_har_path must be a non-empty path string")
        options["record_har_path"] = har
    region = options.pop("region", None)
    region_defaults = resolve_region_settings(region)
    explicit_headers = None
    if "extra_http_headers" in options:
        explicit_headers = validate_extra_http_headers(options["extra_http_headers"])
    if region_defaults is not None:
        options.setdefault("locale", region_defaults["locale"])
        if "timezone" not in options and "timezone_id" not in options:
            options["timezone_id"] = region_defaults["timezone_id"]
        merged_headers = merge_headers(region_defaults["extra_http_headers"], explicit_headers)
        if merged_headers is not None:
            options["extra_http_headers"] = merged_headers
    elif explicit_headers is not None:
        options["extra_http_headers"] = explicit_headers
    timezone = options.pop("timezone", None)
    if timezone is not None:
        options["timezone_id"] = timezone
    if "viewport" in options and options["viewport"] is None:
        del options["viewport"]
        options["no_viewport"] = True
    return options


def _launch_options(headless, timeout, xvfb=False, *, slow_mo=None, downloads_path=None):
    explicit_xvfb = xvfb is True or isinstance(xvfb, dict)
    if headless is UNSET:
        effective_headless = False if explicit_xvfb else True
    else:
        if not isinstance(headless, bool):
            raise TypeError("headless must be a boolean")
        effective_headless = headless
    if timeout is not None:
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout < 0:
            raise TypeError("timeout must be a finite, nonnegative number in milliseconds")
    if slow_mo is not None:
        if isinstance(slow_mo, bool) or not isinstance(slow_mo, (int, float)) or not math.isfinite(slow_mo) or slow_mo < 0:
            raise TypeError("slow_mo must be a finite, nonnegative number in milliseconds")
    if downloads_path is not None:
        if isinstance(downloads_path, os.PathLike):
            downloads_path = os.fspath(downloads_path)
        if not isinstance(downloads_path, str) or not downloads_path.strip():
            raise TypeError("downloads_path must be a non-empty path string")
    xvfb_cfg = validate_xvfb_option(xvfb, headless=effective_headless)
    options: dict[str, Any] = {"headless": effective_headless, "channel": "chromium"}
    if timeout is not None:
        options["timeout"] = timeout
    if slow_mo is not None:
        options["slow_mo"] = slow_mo
    if downloads_path is not None:
        options["downloads_path"] = downloads_path
    return options, xvfb_cfg


def _merge_launch_kwargs(launch_opts: dict[str, Any], launch_patch: dict[str, Any]) -> dict[str, Any]:
    merged = {**launch_opts, **launch_patch}
    if "args" in launch_opts or "args" in launch_patch:
        merged["args"] = [*launch_opts.get("args", ()), *launch_patch.get("args", ())]
    return merged


def _proxy_cache_key(bridge: LocalProxyBridge | None, proxy_plan: Any) -> str:
    if bridge is not None:
        diag = bridge.get_diagnostics()
        active = diag.get("active_https_upstream") or diag.get("active_http_upstream")
        if active:
            return str(active)
    return str(getattr(proxy_plan, "mode", "direct"))


def _apply_geoip_defaults(settings: dict[str, Any], geo: dict[str, Any] | None, geoip_cfg: dict[str, Any] | None) -> None:
    if not geo:
        return
    if "locale" not in settings and geo.get("locale"):
        settings["locale"] = geo["locale"]
    if "timezone_id" not in settings and geo.get("timezone_id"):
        settings["timezone_id"] = geo["timezone_id"]
    if geo.get("extra_http_headers"):
        merged = merge_headers(geo["extra_http_headers"], settings.get("extra_http_headers"))
        if merged:
            settings["extra_http_headers"] = merged
    if (
        geoip_cfg
        and geoip_cfg.get("set_geolocation")
        and "geolocation" not in settings
        and isinstance(geo.get("latitude"), (int, float))
        and isinstance(geo.get("longitude"), (int, float))
    ):
        settings["geolocation"] = {"latitude": geo["latitude"], "longitude": geo["longitude"]}


def _check_user_data_dir(user_data_dir: str | os.PathLike) -> None:
    if isinstance(user_data_dir, os.PathLike):
        raw = os.fspath(user_data_dir)
    elif isinstance(user_data_dir, str):
        raw = user_data_dir
    else:
        raise TypeError("user_data_dir must be a string or PathLike")
    if not isinstance(raw, (str, bytes)) or not raw.strip():
        raise TypeError("user_data_dir requires a nonempty profile directory")


def _with_defaults(defaults, options):
    merged = defaults | options
    if "viewport" in options and "no_viewport" not in options:
        merged.pop("no_viewport", None)
    if options.get("no_viewport") and "viewport" not in options:
        merged.pop("viewport", None)
    return merged


def _close_bridges(
    bridge: LocalProxyBridge | None,
    child_bridges: set[LocalProxyBridge] | None,
    xvfb_session: XvfbSession | None = None,
) -> None:
    if child_bridges:
        for child in list(child_bridges):
            child.close()
        child_bridges.clear()
    if bridge is not None:
        bridge.close()
    if xvfb_session is not None:
        xvfb_session.close()


def _attach_child_bridge_close(resource: Any, bridge: LocalProxyBridge, child_bridges: set[LocalProxyBridge]) -> None:
    def _release(*_args: Any) -> None:
        child_bridges.discard(bridge)
        bridge.close()

    on_method = getattr(resource, "on", None)
    if callable(on_method):
        on_method("close", _release)


def _is_connected(browser: Any) -> bool:
    result = browser.is_connected()
    if inspect.iscoroutine(result):
        result.close()
        return True
    return bool(result)


def _ignore_task_error(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        task.exception()


async def _shield_close(resource: Any) -> None:
    close = asyncio.create_task(resource.close())
    try:
        await asyncio.shield(close)
    except asyncio.CancelledError:
        close.add_done_callback(_ignore_task_error)
        raise


async def _launch_resource(coro: Any) -> Any:
    task = asyncio.create_task(coro)
    try:
        return await task
    except asyncio.CancelledError:
        if task.done() and not task.cancelled() and task.exception() is None:
            await _shield_close(task.result())
        raise


class _SyncDriver:
    def __init__(self, driver):
        self.driver = driver
        self.thread = threading.current_thread()
        self.pid = os.getpid()
        self.users = 0

    @classmethod
    def acquire(cls):
        owner = getattr(_thread, "owner", None)
        if owner is None or owner.pid != os.getpid():
            _thread.owner = owner = cls(sync_playwright().start())
        owner.users += 1
        return owner

    def release(self):
        self.users -= 1
        if self.users == 0:
            if getattr(_thread, "owner", None) is self:
                del _thread.owner
            self.driver.stop()


def _resolve_ca_trust(ca_cert_path: Any) -> dict[str, Any] | None:
    if ca_cert_path is None:
        return None
    return load_ca_certificates(ca_cert_path, "ca_cert_path")


def _with_trust_args(
    launch_patch: dict[str, Any], ca_trust: dict[str, Any] | None, webrtc_policy: str | None = None
) -> dict[str, Any]:
    injected = [*chromium_trust_args(ca_trust), *chromium_webrtc_args(webrtc_policy)]
    if not injected:
        return launch_patch
    return {**launch_patch, "args": [*launch_patch.get("args", ()), *injected]}


def _install_hooks(resource: Any, bridge: LocalProxyBridge | None, ca_trust: dict[str, Any] | None) -> None:
    """Expose bridge diagnostics/probe/CA info on raw Playwright objects so diagnose_page can find them."""
    holders = [resource]
    try:
        ctx = getattr(resource, "context", None)
    except Exception:
        ctx = None
    if ctx is not None and not callable(ctx):
        holders.append(ctx)
    for holder in holders:
        try:
            if bridge is not None:
                holder._lc_proxy_diagnostics = bridge.get_diagnostics
                holder._lc_proxy_probe = bridge.probe_upstreams
            if ca_trust is not None:
                holder._lc_ca_trust = lambda trust=ca_trust: describe_ca_trust(trust)
        except Exception:
            pass


def _validate_proxy_callbacks(proxy_health_check: Any, on_proxy_error: Any) -> None:
    validate_health_check_option(proxy_health_check)
    if on_proxy_error is not None and not callable(on_proxy_error):
        raise TypeError("on_proxy_error must be callable")


class _SyncHandle:
    def __init__(
        self,
        resource,
        owner,
        *,
        parent=None,
        bridge: LocalProxyBridge | None = None,
        xvfb_session: XvfbSession | None = None,
        exit_geo: dict[str, Any] | None = None,
        ca_trust: dict[str, Any] | None = None,
    ):
        self._resource = resource
        self._owner = owner
        self._parent = parent
        self._bridge = bridge
        self._xvfb_session = xvfb_session
        self._exit_geo = exit_geo
        self._ca_trust = ca_trust
        _install_hooks(resource, bridge, ca_trust)
        if parent is not None:
            _install_hooks(parent, bridge, ca_trust)
        self._child_bridges: set[LocalProxyBridge] = set()
        self._closed = False

    def proxy_diagnostics(self) -> dict[str, Any] | None:
        return self._bridge.get_diagnostics() if self._bridge is not None else None

    def proxy_probe(self, *, timeout: float = 2.0) -> dict[str, Any] | None:
        return self._bridge.probe_upstreams(timeout=timeout) if self._bridge is not None else None

    def ca_trust(self) -> dict[str, Any] | None:
        return describe_ca_trust(self._ca_trust)

    def exit_geo(self) -> dict[str, Any] | None:
        if self._exit_geo is None:
            return None
        out = dict(self._exit_geo)
        out["extra_http_headers"] = dict(out.get("extra_http_headers") or {})
        return out

    def __getattr__(self, name):
        return getattr(self._resource, name)

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()

    def close(self, *, reason: str | None = None) -> None:
        if self._closed:
            return
        owner = self._owner
        if owner.thread is not threading.current_thread() or owner.pid != os.getpid():
            raise RuntimeError("Close the browser or context in its original thread and process")
        self._closed = True
        try:
            try:
                self._resource.close(reason=reason)
            finally:
                if self._parent is not None:
                    self._parent.close(reason=reason)
        except BaseException:
            # Preserve a usable handle if a close fails while another resource uses this driver.
            if owner.users > 1 and self._may_be_connected():
                self._closed = False
            else:
                _close_bridges(self._bridge, self._child_bridges, self._xvfb_session)
                owner.release()
            raise
        _close_bridges(self._bridge, self._child_bridges, self._xvfb_session)
        owner.release()


class Browser(_SyncHandle):
    """A browser owned by the calling thread."""
    def __init__(
        self,
        resource,
        owner,
        defaults,
        *,
        bridge: LocalProxyBridge | None = None,
        xvfb_session: XvfbSession | None = None,
        exit_geo: dict[str, Any] | None = None,
        proxy_health_check: Any = False,
        on_proxy_error: Any = None,
        ca_trust: dict[str, Any] | None = None,
        scripts: list[str] | None = None,
    ):
        super().__init__(
            resource, owner, bridge=bridge, xvfb_session=xvfb_session, exit_geo=exit_geo, ca_trust=ca_trust
        )
        self._defaults = defaults
        self._scripts = list(scripts or [])
        self._proxy_health_check = proxy_health_check
        self._on_proxy_error = on_proxy_error

    def _may_be_connected(self):
        return _is_connected(self._resource)

    def _prepare_context_call(self, options: dict[str, Any]) -> tuple[dict[str, Any], LocalProxyBridge | None]:
        merged = _with_defaults(self._defaults, options)
        if "proxy" not in options:
            return merged, None
        ctx_plan = resolve_proxy_plan(options["proxy"], None, allow_env=False)
        _, ctx_proxy, ctx_bridge = activate_proxy_plan(
            ctx_plan,
            for_context=True,
            health_check=self._proxy_health_check,
            on_proxy_error=self._on_proxy_error,
            ca_trust=self._ca_trust,
        )
        if ctx_proxy is not None:
            merged["proxy"] = ctx_proxy
        else:
            merged.pop("proxy", None)
        if ctx_bridge is not None:
            self._child_bridges.add(ctx_bridge)
        return merged, ctx_bridge

    def new_context(self, **options):
        merged, ctx_bridge = self._prepare_context_call(options)
        try:
            created = self._resource.new_context(**merged)
        except BaseException:
            if ctx_bridge is not None:
                self._child_bridges.discard(ctx_bridge)
                ctx_bridge.close()
            raise
        if ctx_bridge is not None:
            _attach_child_bridge_close(created, ctx_bridge, self._child_bridges)
        _install_hooks(created, ctx_bridge or self._bridge, self._ca_trust)
        _install_scripts(created, self._scripts)
        return created

    def new_page(self, **options):
        merged, ctx_bridge = self._prepare_context_call(options)
        try:
            created = self._resource.new_page(**merged)
        except BaseException:
            if ctx_bridge is not None:
                self._child_bridges.discard(ctx_bridge)
                ctx_bridge.close()
            raise
        if ctx_bridge is not None:
            _attach_child_bridge_close(created, ctx_bridge, self._child_bridges)
        _install_hooks(created, ctx_bridge or self._bridge, self._ca_trust)
        _install_scripts(created, self._scripts)
        return created


class BrowserContext(_SyncHandle):
    """Closing this managed context also closes its dedicated browser."""
    def _may_be_connected(self):
        browser = self._parent or self._resource.browser
        return browser is None or _is_connected(browser)


class _AsyncDriver:
    _owners: WeakKeyDictionary[asyncio.AbstractEventLoop, _AsyncDriver] = WeakKeyDictionary()

    def __init__(self, loop: asyncio.AbstractEventLoop):
        self.loop = loop
        self.pid = os.getpid()
        self.driver: Any = None
        self.users = 0
        self._dead = False
        self._start_task: asyncio.Task[Any] | None = None
        self._stop_task: asyncio.Task[None] | None = None

    @classmethod
    async def acquire(cls) -> _AsyncDriver:
        loop = asyncio.get_running_loop()
        owner = cls._owners.get(loop)
        if owner is None or owner.pid != os.getpid() or owner._dead:
            cls._owners[loop] = owner = cls(loop)
        owner.users += 1
        if owner.driver is not None:
            return owner
        if owner._start_task is None:
            owner._start_task = loop.create_task(async_playwright().start())
        try:
            owner.driver = await asyncio.shield(owner._start_task)
            return owner
        except BaseException:
            if (
                owner._start_task.done()
                and not owner._start_task.cancelled()
                and owner._start_task.exception() is not None
            ):
                owner._dead = True
                if cls._owners.get(loop) is owner:
                    del cls._owners[loop]
            await owner.release()
            raise

    async def _stop(self) -> None:
        driver = self.driver
        if driver is None and self._start_task is not None:
            try:
                driver = await self._start_task
            except BaseException:
                return
        if driver is not None:
            await driver.stop()

    async def release(self) -> None:
        self.users -= 1
        if self.users > 0:
            return
        self._dead = True
        if self._owners.get(self.loop) is self:
            del self._owners[self.loop]
        if self._stop_task is None:
            self._stop_task = self.loop.create_task(self._stop())
        try:
            await asyncio.shield(self._stop_task)
        except asyncio.CancelledError:
            self._stop_task.add_done_callback(_ignore_task_error)
            raise


class _AsyncHandle:
    def __init__(
        self,
        resource,
        owner: _AsyncDriver,
        *,
        parent=None,
        bridge: LocalProxyBridge | None = None,
        xvfb_session: XvfbSession | None = None,
        exit_geo: dict[str, Any] | None = None,
        ca_trust: dict[str, Any] | None = None,
    ):
        self._resource = resource
        self._owner = owner
        self._parent = parent
        self._bridge = bridge
        self._xvfb_session = xvfb_session
        self._exit_geo = exit_geo
        self._ca_trust = ca_trust
        _install_hooks(resource, bridge, ca_trust)
        if parent is not None:
            _install_hooks(parent, bridge, ca_trust)
        self._child_bridges: set[LocalProxyBridge] = set()
        self._loop = owner.loop
        self._closed = False
        self._close_task: asyncio.Task[None] | None = None

    def proxy_diagnostics(self) -> dict[str, Any] | None:
        return self._bridge.get_diagnostics() if self._bridge is not None else None

    def proxy_probe(self, *, timeout: float = 2.0) -> dict[str, Any] | None:
        return self._bridge.probe_upstreams(timeout=timeout) if self._bridge is not None else None

    def ca_trust(self) -> dict[str, Any] | None:
        return describe_ca_trust(self._ca_trust)

    def exit_geo(self) -> dict[str, Any] | None:
        if self._exit_geo is None:
            return None
        out = dict(self._exit_geo)
        out["extra_http_headers"] = dict(out.get("extra_http_headers") or {})
        return out

    def __getattr__(self, name):
        return getattr(self._resource, name)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        await self.close()

    async def _close(self, reason):
        owner = self._owner
        try:
            try:
                await self._resource.close(reason=reason)
            finally:
                if self._parent is not None:
                    await self._parent.close(reason=reason)
        except BaseException:
            # Preserve a usable handle if a close fails while another resource uses this driver.
            if owner.users > 1 and self._may_be_connected():
                self._close_task = None
            else:
                self._closed = True
                _close_bridges(self._bridge, self._child_bridges, self._xvfb_session)
                await owner.release()
            raise
        self._closed = True
        _close_bridges(self._bridge, self._child_bridges, self._xvfb_session)
        await owner.release()

    async def close(self, *, reason: str | None = None) -> None:
        if asyncio.get_running_loop() is not self._loop or self._owner.pid != os.getpid():
            raise RuntimeError("Close the browser or context in its original event loop and process")
        if self._closed:
            return
        if self._close_task is None:
            self._close_task = self._loop.create_task(self._close(reason))
        task = self._close_task
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            task.add_done_callback(_ignore_task_error)
            raise


class AsyncBrowser(_AsyncHandle):
    """A browser owned by its creating event loop."""
    def __init__(
        self,
        resource,
        owner: _AsyncDriver,
        defaults,
        *,
        bridge: LocalProxyBridge | None = None,
        xvfb_session: XvfbSession | None = None,
        exit_geo: dict[str, Any] | None = None,
        proxy_health_check: Any = False,
        on_proxy_error: Any = None,
        ca_trust: dict[str, Any] | None = None,
        scripts: list[str] | None = None,
    ):
        super().__init__(
            resource, owner, bridge=bridge, xvfb_session=xvfb_session, exit_geo=exit_geo, ca_trust=ca_trust
        )
        self._defaults = defaults
        self._scripts = list(scripts or [])
        self._proxy_health_check = proxy_health_check
        self._on_proxy_error = on_proxy_error

    def _may_be_connected(self):
        return _is_connected(self._resource)

    async def _prepare_context_call(self, options: dict[str, Any]) -> tuple[dict[str, Any], LocalProxyBridge | None]:
        merged = _with_defaults(self._defaults, options)
        if "proxy" not in options:
            return merged, None
        ctx_plan = resolve_proxy_plan(options["proxy"], None, allow_env=False)
        _, ctx_proxy, ctx_bridge = await _activate_proxy_plan_async(
            ctx_plan,
            for_context=True,
            health_check=self._proxy_health_check,
            on_proxy_error=self._on_proxy_error,
            ca_trust=self._ca_trust,
        )
        if ctx_proxy is not None:
            merged["proxy"] = ctx_proxy
        else:
            merged.pop("proxy", None)
        if ctx_bridge is not None:
            self._child_bridges.add(ctx_bridge)
        return merged, ctx_bridge

    async def new_context(self, **options):
        merged, ctx_bridge = await self._prepare_context_call(options)
        try:
            created = await self._resource.new_context(**merged)
        except BaseException:
            if ctx_bridge is not None:
                self._child_bridges.discard(ctx_bridge)
                ctx_bridge.close()
            raise
        if ctx_bridge is not None:
            _attach_child_bridge_close(created, ctx_bridge, self._child_bridges)
        _install_hooks(created, ctx_bridge or self._bridge, self._ca_trust)
        await _install_scripts_async(created, self._scripts)
        return created

    async def new_page(self, **options):
        merged, ctx_bridge = await self._prepare_context_call(options)
        try:
            created = await self._resource.new_page(**merged)
        except BaseException:
            if ctx_bridge is not None:
                self._child_bridges.discard(ctx_bridge)
                ctx_bridge.close()
            raise
        if ctx_bridge is not None:
            _attach_child_bridge_close(created, ctx_bridge, self._child_bridges)
        _install_hooks(created, ctx_bridge or self._bridge, self._ca_trust)
        await _install_scripts_async(created, self._scripts)
        return created


async def _activate_proxy_plan_async(
    proxy_plan: Any,
    *,
    for_context: bool = False,
    health_check: Any = False,
    on_proxy_error: Any = None,
    ca_trust: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any] | None, LocalProxyBridge | None]:
    if proxy_plan.mode != "bridge":
        return activate_proxy_plan(
            proxy_plan,
            for_context=for_context,
            health_check=health_check,
            on_proxy_error=on_proxy_error,
            ca_trust=ca_trust,
        )
    return await asyncio.to_thread(
        activate_proxy_plan,
        proxy_plan,
        for_context=for_context,
        health_check=health_check,
        on_proxy_error=on_proxy_error,
        ca_trust=ca_trust,
    )


class AsyncBrowserContext(_AsyncHandle):
    """Closing this managed context also closes its dedicated browser."""
    def _may_be_connected(self):
        browser = self._parent or self._resource.browser
        return browser is None or _is_connected(browser)


def _accept_language_of(headers: Any) -> str | None:
    if not isinstance(headers, dict):
        return None
    for key, value in headers.items():
        if str(key).lower() == "accept-language":
            return str(value)
    return None


def _accept_language_string(tags: list[str]) -> str:
    return ",".join(tag if index == 0 else f"{tag};q={max(0.1, 1 - 0.1 * index):.1f}" for index, tag in enumerate(tags))


def _de_headless_user_agent(user_agent: Any) -> Any:
    return user_agent.replace("HeadlessChrome", "Chrome") if isinstance(user_agent, str) else user_agent


def _host_platform() -> str:
    if sys.platform == "darwin":
        return "darwin"
    if sys.platform in ("win32", "cygwin"):
        return "win32"
    return "linux"


def _navigator_platform_for(host: str) -> str:
    if host == "darwin":
        return "MacIntel"
    if host == "win32":
        return "Win32"
    return "Linux x86_64"


def _languages_for_worker(settings: dict[str, Any]) -> list[str] | None:
    header = _accept_language_of(settings.get("extra_http_headers"))
    tags: list[str] = []
    if header:
        for part in header.split(","):
            tag = part.split(";")[0].strip()
            if tag and tag not in tags:
                tags.append(tag)
    locale = settings.get("locale")
    if locale and locale not in tags:
        tags.insert(0, locale)
    if not tags:
        return None
    primary = tags[0].replace("_", "-").split("-")[0]
    if primary and primary not in tags:
        tags.append(primary)
    if "en" not in tags and primary != "en":
        tags.append("en")
    return tags[:4]


def _user_agent_metadata_for(user_agent: Any, host: str) -> dict[str, Any]:
    major = "159"
    text = str(user_agent or "")
    if "Chrome/" in text:
        digits = ""
        for char in text.split("Chrome/", 1)[1]:
            if char.isdigit():
                digits += char
            else:
                break
        if digits:
            major = digits
    return {
        "brands": [["Chromium", major], ["Google Chrome", major], ["Not_A Brand", "99"]],
        "platform": "macOS" if host == "darwin" else "Windows" if host == "win32" else "Linux",
        "platformVersion": "14.5.0" if host == "darwin" else "10.0.0" if host == "win32" else "6.5.0",
        "mobile": False,
        "architecture": "arm" if host == "darwin" else "x86",
        "bitness": "64",
        "uaFullVersion": major + ".0.0.0",
    }


def _apply_fingerprint_settings(settings: dict[str, Any], fingerprint: dict[str, Any]) -> None:
    if not fingerprint:
        return
    viewport = settings.get("viewport")
    if viewport is None:
        settings["viewport"] = dict(fingerprint["viewport"])
        settings.pop("no_viewport", None)
    if "device_scale_factor" not in settings:
        settings["device_scale_factor"] = fingerprint["screen"]["devicePixelRatio"]
    if "user_agent" not in settings:
        settings["user_agent"] = fingerprint["userAgent"]
    if settings.get("locale") is None and fingerprint.get("locale"):
        settings["locale"] = fingerprint["locale"]
    if settings.get("timezone_id") is None and fingerprint.get("timezoneId"):
        settings["timezone_id"] = fingerprint["timezoneId"]
    if _accept_language_of(settings.get("extra_http_headers")) is None:
        headers = dict(settings.get("extra_http_headers") or {})
        headers["Accept-Language"] = _accept_language_string(fingerprint.get("languages") or [])
        settings["extra_http_headers"] = headers


def _prepare_page_identity(
    *,
    settings: dict[str, Any],
    stealth_option: dict[str, Any] | None,
    fingerprint_option: dict[str, Any] | None,
    user_data_dir: str | os.PathLike[str] | None,
    headless: bool,
) -> dict[str, Any]:
    """Mirror of the JS preparePageIdentity: mutate the context settings, return the init scripts."""
    host = _host_platform()
    fingerprint: dict[str, Any] | None = None
    if fingerprint_option:
        fingerprint = resolve_fingerprint(
            user_data_dir=user_data_dir,
            option=fingerprint_option,
            platform=host,
            locale=settings.get("locale"),
            timezone_id=settings.get("timezone_id"),
            accept_language=_accept_language_of(settings.get("extra_http_headers")),
            user_agent=settings.get("user_agent"),
        )
        _apply_fingerprint_settings(settings, fingerprint["fingerprint"])
    elif stealth_option and settings.get("user_agent") is None:
        settings["user_agent"] = user_agent_for(platform=host)
    if stealth_option and settings.get("user_agent") is not None:
        settings["user_agent"] = _de_headless_user_agent(settings.get("user_agent"))

    record = fingerprint["fingerprint"] if fingerprint else None
    user_agent_data = record["uaData"] if record else (_user_agent_metadata_for(settings.get("user_agent"), host) if stealth_option else None)
    scripts: list[str] = []
    stealth_script = build_stealth_script(
        stealth_option,
        permissions=settings.get("permissions"),
        user_agent_data=user_agent_data,
        headless=bool(headless),
        hardware_concurrency=record["hardwareConcurrency"] if record else None,
        device_memory=record["deviceMemory"] if record else 8,
        device_seed=record["canvasSeed"] if record else None,
        platform=record["platform"] if record else _navigator_platform_for(host),
        languages=record["languages"] if record else _languages_for_worker(settings),
        user_agent=settings.get("user_agent"),
        webgl=record["webgl"] if record else None,
    )
    if stealth_script:
        scripts.append(stealth_script)
    fingerprint_script = build_fingerprint_script(record)
    if fingerprint_script:
        scripts.append(fingerprint_script)
    return {
        "scripts": scripts,
        "stealth": stealth_option,
        "fingerprint": fingerprint,
        "webrtc_policy": None,
    }


def _auto_webrtc_policy(explicit: str | None, stealth_option: dict[str, Any] | None, bridge: Any) -> str | None:
    """Under a proxy the page-level filter alone is not enough; mirror the JS auto policy."""
    if explicit:
        return explicit
    stealth_webrtc = bool(stealth_option and stealth_option["settings"].get("webrtc", True))
    return "disable_non_proxied_udp" if bridge is not None and stealth_webrtc else None


def _auto_geoip_config(
    explicit_cfg: dict[str, Any] | None,
    fingerprint_option: dict[str, Any] | None,
    explicit_region: Any,
    bridge: Any,
    explicit_off: bool = False,
) -> dict[str, Any] | None:
    """Mirror the JS autoGeoipConfig: align locale/timezone/Accept-Language from proxy exit GeoIP."""
    if explicit_cfg is not None:
        return explicit_cfg
    if explicit_off:
        return None
    if not fingerprint_option or bridge is None or explicit_region is not None:
        return None
    return validate_geoip_option({"strict": False})


def _install_scripts(target: Any, scripts: list[str]) -> None:
    for script in scripts:
        try:
            target.add_init_script(script)
        except BaseException:
            break


async def _install_scripts_async(target: Any, scripts: list[str]) -> None:
    for script in scripts:
        try:
            pending = target.add_init_script(script)
            if inspect.isawaitable(pending):
                await pending
        except BaseException:
            break


def _attach_identity(target: Any, prepared: dict[str, Any] | None) -> None:
    if target is None or not prepared:
        return
    stealth = prepared.get("stealth")
    fingerprint = prepared.get("fingerprint")
    if stealth:
        def stealth_info() -> dict[str, Any]:
            return {
                "enabled": True,
                "settings": dict(stealth["settings"]),
                "plugins": list(stealth["plugins"]),
                "webrtcPolicy": prepared.get("webrtc_policy"),
            }
        try:
            target.stealth_info = stealth_info
        except BaseException:
            pass
    if fingerprint:
        def fingerprint_info() -> dict[str, Any] | None:
            return summarize_fingerprint(fingerprint["fingerprint"])
        try:
            target.fingerprint_info = fingerprint_info
        except BaseException:
            pass


def launch(
    headless: Any = UNSET,
    *,
    timeout: float | None = None,
    slow_mo: float | None = None,
    downloads_path: str | os.PathLike | None = None,
    geoip: Any = UNSET,
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    proxy_health_check: Any = False,
    on_proxy_error: Any = None,
    ca_cert_path: str | os.PathLike | None = None,
    xvfb: Any = False,
    webrtc_leak_prevention: Any = False,
    stealth: Any = None,
    fingerprint: Any = None,
    **options: Any,
) -> Browser:
    """Start an independent browser. Context options become defaults for new pages/contexts."""
    launch_opts, xvfb_cfg = _launch_options(
        headless, timeout, xvfb, slow_mo=slow_mo, downloads_path=downloads_path
    )
    explicit_region = options.get("region")
    defaults = _context_options(options)
    _identity_settings = defaults
    _identity_dir = None
    explicit_geoip_cfg = validate_geoip_option(None if geoip is UNSET else geoip)
    _validate_proxy_callbacks(proxy_health_check, on_proxy_error)
    explicit_webrtc_policy = resolve_webrtc_policy(webrtc_leak_prevention)
    stealth_option = resolve_stealth_option(stealth)
    fingerprint_option = resolve_fingerprint_option(fingerprint)
    ca_trust = _resolve_ca_trust(ca_cert_path)
    proxy_plan = resolve_proxy_plan(proxy, proxy_bypass)
    launch_patch, _, bridge = activate_proxy_plan(
        proxy_plan, health_check=proxy_health_check, on_proxy_error=on_proxy_error, ca_trust=ca_trust
    )
    geoip_cfg = _auto_geoip_config(explicit_geoip_cfg, fingerprint_option, explicit_region, bridge, geoip is False)
    webrtc_policy = _auto_webrtc_policy(explicit_webrtc_policy, stealth_option, bridge)
    launch_patch = _with_trust_args(launch_patch, ca_trust, webrtc_policy)
    xvfb_session: XvfbSession | None = None
    exit_geo: dict[str, Any] | None = None
    prepared: dict[str, Any] | None = None
    try:
        if geoip_cfg is not None:
            exit_geo = lookup_exit_geo(
                geoip_cfg, bridge=bridge, cache_key=_proxy_cache_key(bridge, proxy_plan), ca_trust=ca_trust
            )
            _apply_geoip_defaults(defaults, exit_geo, geoip_cfg)
        prepared = _prepare_page_identity(
            settings=_identity_settings,
            stealth_option=stealth_option,
            fingerprint_option=fingerprint_option,
            user_data_dir=_identity_dir,
            headless=bool(launch_opts.get("headless")),
        )
        prepared["webrtc_policy"] = webrtc_policy
        if xvfb_cfg is not None:
            xvfb_session = XvfbSession(xvfb_cfg)
            launch_opts = {**launch_opts, "env": {**os.environ, "DISPLAY": xvfb_session.display}}
        owner = _SyncDriver.acquire()
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        raise
    try:
        browser = owner.driver.chromium.launch(**_merge_launch_kwargs(launch_opts, launch_patch))
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        owner.release()
        raise
    wrapped = Browser(
        browser,
        owner,
        defaults,
        bridge=bridge,
        xvfb_session=xvfb_session,
        exit_geo=exit_geo,
        proxy_health_check=proxy_health_check,
        on_proxy_error=on_proxy_error,
        ca_trust=ca_trust,
        scripts=prepared["scripts"] if prepared else None,
    )
    _attach_identity(wrapped, prepared)
    return wrapped


async def launch_async(
    headless: Any = UNSET,
    *,
    timeout: float | None = None,
    slow_mo: float | None = None,
    downloads_path: str | os.PathLike | None = None,
    geoip: Any = UNSET,
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    proxy_health_check: Any = False,
    on_proxy_error: Any = None,
    ca_cert_path: str | os.PathLike | None = None,
    xvfb: Any = False,
    webrtc_leak_prevention: Any = False,
    stealth: Any = None,
    fingerprint: Any = None,
    **options: Any,
) -> AsyncBrowser:
    """Start an independent asynchronous browser."""
    launch_opts, xvfb_cfg = _launch_options(
        headless, timeout, xvfb, slow_mo=slow_mo, downloads_path=downloads_path
    )
    explicit_region = options.get("region")
    defaults = _context_options(options)
    _identity_settings = defaults
    _identity_dir = None
    explicit_geoip_cfg = validate_geoip_option(None if geoip is UNSET else geoip)
    _validate_proxy_callbacks(proxy_health_check, on_proxy_error)
    explicit_webrtc_policy = resolve_webrtc_policy(webrtc_leak_prevention)
    stealth_option = resolve_stealth_option(stealth)
    fingerprint_option = resolve_fingerprint_option(fingerprint)
    ca_trust = _resolve_ca_trust(ca_cert_path)
    proxy_plan = resolve_proxy_plan(proxy, proxy_bypass)
    launch_patch, _, bridge = await _activate_proxy_plan_async(
        proxy_plan, health_check=proxy_health_check, on_proxy_error=on_proxy_error, ca_trust=ca_trust
    )
    geoip_cfg = _auto_geoip_config(explicit_geoip_cfg, fingerprint_option, explicit_region, bridge, geoip is False)
    webrtc_policy = _auto_webrtc_policy(explicit_webrtc_policy, stealth_option, bridge)
    launch_patch = _with_trust_args(launch_patch, ca_trust, webrtc_policy)
    xvfb_session: XvfbSession | None = None
    exit_geo: dict[str, Any] | None = None
    prepared: dict[str, Any] | None = None
    try:
        if geoip_cfg is not None:
            exit_geo = await asyncio.to_thread(
                lookup_exit_geo,
                geoip_cfg,
                bridge=bridge,
                cache_key=_proxy_cache_key(bridge, proxy_plan),
                ca_trust=ca_trust,
            )
            _apply_geoip_defaults(defaults, exit_geo, geoip_cfg)
        prepared = _prepare_page_identity(
            settings=_identity_settings,
            stealth_option=stealth_option,
            fingerprint_option=fingerprint_option,
            user_data_dir=_identity_dir,
            headless=bool(launch_opts.get("headless")),
        )
        prepared["webrtc_policy"] = webrtc_policy
        if xvfb_cfg is not None:
            xvfb_session = await asyncio.to_thread(XvfbSession, xvfb_cfg)
            launch_opts = {**launch_opts, "env": {**os.environ, "DISPLAY": xvfb_session.display}}
        owner = await _AsyncDriver.acquire()
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        raise
    try:
        browser = await _launch_resource(owner.driver.chromium.launch(**_merge_launch_kwargs(launch_opts, launch_patch)))
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        await owner.release()
        raise
    wrapped = AsyncBrowser(
        browser,
        owner,
        defaults,
        bridge=bridge,
        xvfb_session=xvfb_session,
        exit_geo=exit_geo,
        proxy_health_check=proxy_health_check,
        on_proxy_error=on_proxy_error,
        ca_trust=ca_trust,
        scripts=prepared["scripts"] if prepared else None,
    )
    _attach_identity(wrapped, prepared)
    return wrapped


def launch_context(
    headless: Any = UNSET,
    *,
    timeout: float | None = None,
    slow_mo: float | None = None,
    downloads_path: str | os.PathLike | None = None,
    geoip: Any = UNSET,
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    proxy_health_check: Any = False,
    on_proxy_error: Any = None,
    ca_cert_path: str | os.PathLike | None = None,
    xvfb: Any = False,
    webrtc_leak_prevention: Any = False,
    stealth: Any = None,
    fingerprint: Any = None,
    **options: Any,
) -> BrowserContext:
    """Open an ephemeral context in a dedicated browser."""
    launch_opts, xvfb_cfg = _launch_options(
        headless, timeout, xvfb, slow_mo=slow_mo, downloads_path=downloads_path
    )
    explicit_region = options.get("region")
    settings = _context_options(options)
    _identity_settings = settings
    _identity_dir = None
    explicit_geoip_cfg = validate_geoip_option(None if geoip is UNSET else geoip)
    _validate_proxy_callbacks(proxy_health_check, on_proxy_error)
    explicit_webrtc_policy = resolve_webrtc_policy(webrtc_leak_prevention)
    stealth_option = resolve_stealth_option(stealth)
    fingerprint_option = resolve_fingerprint_option(fingerprint)
    ca_trust = _resolve_ca_trust(ca_cert_path)
    proxy_plan = resolve_proxy_plan(proxy, proxy_bypass)
    launch_patch, _, bridge = activate_proxy_plan(
        proxy_plan, health_check=proxy_health_check, on_proxy_error=on_proxy_error, ca_trust=ca_trust
    )
    geoip_cfg = _auto_geoip_config(explicit_geoip_cfg, fingerprint_option, explicit_region, bridge, geoip is False)
    webrtc_policy = _auto_webrtc_policy(explicit_webrtc_policy, stealth_option, bridge)
    launch_patch = _with_trust_args(launch_patch, ca_trust, webrtc_policy)
    xvfb_session: XvfbSession | None = None
    exit_geo: dict[str, Any] | None = None
    prepared: dict[str, Any] | None = None
    try:
        if geoip_cfg is not None:
            exit_geo = lookup_exit_geo(
                geoip_cfg, bridge=bridge, cache_key=_proxy_cache_key(bridge, proxy_plan), ca_trust=ca_trust
            )
            _apply_geoip_defaults(settings, exit_geo, geoip_cfg)
        prepared = _prepare_page_identity(
            settings=_identity_settings,
            stealth_option=stealth_option,
            fingerprint_option=fingerprint_option,
            user_data_dir=_identity_dir,
            headless=bool(launch_opts.get("headless")),
        )
        prepared["webrtc_policy"] = webrtc_policy
        if xvfb_cfg is not None:
            xvfb_session = XvfbSession(xvfb_cfg)
            launch_opts = {**launch_opts, "env": {**os.environ, "DISPLAY": xvfb_session.display}}
        owner = _SyncDriver.acquire()
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        raise
    try:
        browser = owner.driver.chromium.launch(**_merge_launch_kwargs(launch_opts, launch_patch))
        try:
            ctx = browser.new_context(**settings)
        except BaseException:
            browser.close()
            raise
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        owner.release()
        raise
    _install_scripts(ctx, prepared["scripts"] if prepared else [])
    _attach_identity(ctx, prepared)
    wrapped = BrowserContext(ctx, owner, parent=browser, bridge=bridge, xvfb_session=xvfb_session, exit_geo=exit_geo, ca_trust=ca_trust)
    _attach_identity(wrapped, prepared)
    return wrapped


async def launch_context_async(
    headless: Any = UNSET,
    *,
    timeout: float | None = None,
    slow_mo: float | None = None,
    downloads_path: str | os.PathLike | None = None,
    geoip: Any = UNSET,
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    proxy_health_check: Any = False,
    on_proxy_error: Any = None,
    ca_cert_path: str | os.PathLike | None = None,
    xvfb: Any = False,
    webrtc_leak_prevention: Any = False,
    stealth: Any = None,
    fingerprint: Any = None,
    **options: Any,
) -> AsyncBrowserContext:
    """Open an asynchronous ephemeral context in a dedicated browser."""
    launch_opts, xvfb_cfg = _launch_options(
        headless, timeout, xvfb, slow_mo=slow_mo, downloads_path=downloads_path
    )
    explicit_region = options.get("region")
    settings = _context_options(options)
    _identity_settings = settings
    _identity_dir = None
    explicit_geoip_cfg = validate_geoip_option(None if geoip is UNSET else geoip)
    _validate_proxy_callbacks(proxy_health_check, on_proxy_error)
    explicit_webrtc_policy = resolve_webrtc_policy(webrtc_leak_prevention)
    stealth_option = resolve_stealth_option(stealth)
    fingerprint_option = resolve_fingerprint_option(fingerprint)
    ca_trust = _resolve_ca_trust(ca_cert_path)
    proxy_plan = resolve_proxy_plan(proxy, proxy_bypass)
    launch_patch, _, bridge = await _activate_proxy_plan_async(
        proxy_plan, health_check=proxy_health_check, on_proxy_error=on_proxy_error, ca_trust=ca_trust
    )
    geoip_cfg = _auto_geoip_config(explicit_geoip_cfg, fingerprint_option, explicit_region, bridge, geoip is False)
    webrtc_policy = _auto_webrtc_policy(explicit_webrtc_policy, stealth_option, bridge)
    launch_patch = _with_trust_args(launch_patch, ca_trust, webrtc_policy)
    xvfb_session: XvfbSession | None = None
    exit_geo: dict[str, Any] | None = None
    prepared: dict[str, Any] | None = None
    try:
        if geoip_cfg is not None:
            exit_geo = await asyncio.to_thread(
                lookup_exit_geo,
                geoip_cfg,
                bridge=bridge,
                cache_key=_proxy_cache_key(bridge, proxy_plan),
                ca_trust=ca_trust,
            )
            _apply_geoip_defaults(settings, exit_geo, geoip_cfg)
        prepared = _prepare_page_identity(
            settings=_identity_settings,
            stealth_option=stealth_option,
            fingerprint_option=fingerprint_option,
            user_data_dir=_identity_dir,
            headless=bool(launch_opts.get("headless")),
        )
        prepared["webrtc_policy"] = webrtc_policy
        if xvfb_cfg is not None:
            xvfb_session = await asyncio.to_thread(XvfbSession, xvfb_cfg)
            launch_opts = {**launch_opts, "env": {**os.environ, "DISPLAY": xvfb_session.display}}
        owner = await _AsyncDriver.acquire()
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        raise
    try:
        browser = await _launch_resource(owner.driver.chromium.launch(**_merge_launch_kwargs(launch_opts, launch_patch)))
        try:
            ctx = await _launch_resource(browser.new_context(**settings))
        except BaseException:
            await _shield_close(browser)
            raise
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        await owner.release()
        raise
    await _install_scripts_async(ctx, prepared["scripts"] if prepared else [])
    _attach_identity(ctx, prepared)
    wrapped = AsyncBrowserContext(ctx, owner, parent=browser, bridge=bridge, xvfb_session=xvfb_session, exit_geo=exit_geo, ca_trust=ca_trust)
    _attach_identity(wrapped, prepared)
    return wrapped


def launch_persistent_context(
    user_data_dir: str | os.PathLike,
    headless: Any = UNSET,
    *,
    timeout: float | None = None,
    slow_mo: float | None = None,
    downloads_path: str | os.PathLike | None = None,
    geoip: Any = UNSET,
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    proxy_health_check: Any = False,
    on_proxy_error: Any = None,
    ca_cert_path: str | os.PathLike | None = None,
    xvfb: Any = False,
    webrtc_leak_prevention: Any = False,
    stealth: Any = None,
    fingerprint: Any = None,
    **options: Any,
) -> BrowserContext:
    """Open Chromium using the given profile directory and let Chromium persist its state."""
    _check_user_data_dir(user_data_dir)
    launch_opts, xvfb_cfg = _launch_options(
        headless, timeout, xvfb, slow_mo=slow_mo, downloads_path=downloads_path
    )
    explicit_region = options.get("region")
    settings = _context_options(options, persistent=True)
    _identity_settings = settings
    _identity_dir = user_data_dir
    explicit_geoip_cfg = validate_geoip_option(None if geoip is UNSET else geoip)
    _validate_proxy_callbacks(proxy_health_check, on_proxy_error)
    explicit_webrtc_policy = resolve_webrtc_policy(webrtc_leak_prevention)
    stealth_option = resolve_stealth_option(stealth)
    fingerprint_option = resolve_fingerprint_option(fingerprint)
    ca_trust = _resolve_ca_trust(ca_cert_path)
    proxy_plan = resolve_proxy_plan(proxy, proxy_bypass)
    launch_patch, _, bridge = activate_proxy_plan(
        proxy_plan, health_check=proxy_health_check, on_proxy_error=on_proxy_error, ca_trust=ca_trust
    )
    geoip_cfg = _auto_geoip_config(explicit_geoip_cfg, fingerprint_option, explicit_region, bridge, geoip is False)
    webrtc_policy = _auto_webrtc_policy(explicit_webrtc_policy, stealth_option, bridge)
    launch_patch = _with_trust_args(launch_patch, ca_trust, webrtc_policy)
    xvfb_session: XvfbSession | None = None
    exit_geo: dict[str, Any] | None = None
    prepared: dict[str, Any] | None = None
    try:
        if geoip_cfg is not None:
            exit_geo = lookup_exit_geo(
                geoip_cfg, bridge=bridge, cache_key=_proxy_cache_key(bridge, proxy_plan), ca_trust=ca_trust
            )
            _apply_geoip_defaults(settings, exit_geo, geoip_cfg)
        prepared = _prepare_page_identity(
            settings=_identity_settings,
            stealth_option=stealth_option,
            fingerprint_option=fingerprint_option,
            user_data_dir=_identity_dir,
            headless=bool(launch_opts.get("headless")),
        )
        prepared["webrtc_policy"] = webrtc_policy
        if xvfb_cfg is not None:
            xvfb_session = XvfbSession(xvfb_cfg)
            launch_opts = {**launch_opts, "env": {**os.environ, "DISPLAY": xvfb_session.display}}
        owner = _SyncDriver.acquire()
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        raise
    try:
        ctx = owner.driver.chromium.launch_persistent_context(
            user_data_dir, **_merge_launch_kwargs(launch_opts, launch_patch), **settings,
        )
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        owner.release()
        raise
    _install_scripts(ctx, prepared["scripts"] if prepared else [])
    _attach_identity(ctx, prepared)
    wrapped = BrowserContext(ctx, owner, bridge=bridge, xvfb_session=xvfb_session, exit_geo=exit_geo, ca_trust=ca_trust)
    _attach_identity(wrapped, prepared)
    return wrapped


async def launch_persistent_context_async(
    user_data_dir: str | os.PathLike,
    headless: Any = UNSET,
    *,
    timeout: float | None = None,
    slow_mo: float | None = None,
    downloads_path: str | os.PathLike | None = None,
    geoip: Any = UNSET,
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    proxy_health_check: Any = False,
    on_proxy_error: Any = None,
    ca_cert_path: str | os.PathLike | None = None,
    xvfb: Any = False,
    webrtc_leak_prevention: Any = False,
    stealth: Any = None,
    fingerprint: Any = None,
    **options: Any,
) -> AsyncBrowserContext:
    """Open an asynchronous Chromium context using the given profile directory."""
    _check_user_data_dir(user_data_dir)
    launch_opts, xvfb_cfg = _launch_options(
        headless, timeout, xvfb, slow_mo=slow_mo, downloads_path=downloads_path
    )
    explicit_region = options.get("region")
    settings = _context_options(options, persistent=True)
    _identity_settings = settings
    _identity_dir = user_data_dir
    explicit_geoip_cfg = validate_geoip_option(None if geoip is UNSET else geoip)
    _validate_proxy_callbacks(proxy_health_check, on_proxy_error)
    explicit_webrtc_policy = resolve_webrtc_policy(webrtc_leak_prevention)
    stealth_option = resolve_stealth_option(stealth)
    fingerprint_option = resolve_fingerprint_option(fingerprint)
    ca_trust = _resolve_ca_trust(ca_cert_path)
    proxy_plan = resolve_proxy_plan(proxy, proxy_bypass)
    launch_patch, _, bridge = await _activate_proxy_plan_async(
        proxy_plan, health_check=proxy_health_check, on_proxy_error=on_proxy_error, ca_trust=ca_trust
    )
    geoip_cfg = _auto_geoip_config(explicit_geoip_cfg, fingerprint_option, explicit_region, bridge, geoip is False)
    webrtc_policy = _auto_webrtc_policy(explicit_webrtc_policy, stealth_option, bridge)
    launch_patch = _with_trust_args(launch_patch, ca_trust, webrtc_policy)
    xvfb_session: XvfbSession | None = None
    exit_geo: dict[str, Any] | None = None
    prepared: dict[str, Any] | None = None
    try:
        if geoip_cfg is not None:
            exit_geo = await asyncio.to_thread(
                lookup_exit_geo,
                geoip_cfg,
                bridge=bridge,
                cache_key=_proxy_cache_key(bridge, proxy_plan),
                ca_trust=ca_trust,
            )
            _apply_geoip_defaults(settings, exit_geo, geoip_cfg)
        prepared = _prepare_page_identity(
            settings=_identity_settings,
            stealth_option=stealth_option,
            fingerprint_option=fingerprint_option,
            user_data_dir=_identity_dir,
            headless=bool(launch_opts.get("headless")),
        )
        prepared["webrtc_policy"] = webrtc_policy
        if xvfb_cfg is not None:
            xvfb_session = await asyncio.to_thread(XvfbSession, xvfb_cfg)
            launch_opts = {**launch_opts, "env": {**os.environ, "DISPLAY": xvfb_session.display}}
        owner = await _AsyncDriver.acquire()
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        raise
    try:
        ctx = await _launch_resource(owner.driver.chromium.launch_persistent_context(
            user_data_dir, **_merge_launch_kwargs(launch_opts, launch_patch), **settings,
        ))
    except BaseException:
        _close_bridges(bridge, None, xvfb_session)
        await owner.release()
        raise
    await _install_scripts_async(ctx, prepared["scripts"] if prepared else [])
    _attach_identity(ctx, prepared)
    wrapped = AsyncBrowserContext(ctx, owner, bridge=bridge, xvfb_session=xvfb_session, exit_geo=exit_geo, ca_trust=ca_trust)
    _attach_identity(wrapped, prepared)
    return wrapped


class BrowserPool(_BrowserPool):
    """Thread-safe concurrency pool + RSS watchdog defaulting to `local_chromium.launch`."""

    def __init__(self, *, launcher: Any = None, **kwargs: Any):
        super().__init__(launcher=launch if launcher is None else launcher, **kwargs)


class AsyncBrowserPool(_AsyncBrowserPool):
    """Asyncio concurrency pool + RSS watchdog defaulting to `local_chromium.launch_async`."""

    def __init__(self, *, launcher: Any = None, **kwargs: Any):
        super().__init__(launcher=launch_async if launcher is None else launcher, **kwargs)

