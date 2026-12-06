"""Attach to a browser this SDK did not launch.

Mirrors the JavaScript `connect` / `launchDebugBrowser` / `connectViaSsh` surface:

* :func:`connect` attaches over CDP to a local desktop browser, the user's own Chrome, or a browser
  inside a VM. It reuses the existing context so cookies and a logged-in session survive.
* :func:`launch_debug_browser` starts a local Chromium with ``--remote-debugging-port`` on a free port
  using a real profile directory and returns a handle whose ``close()`` kills the child.
* :func:`connect_via_ssh` opens ``ssh -N -L local_port:127.0.0.1:remote_port user@host`` and drives a
  browser inside the VM through that forward; ``close()`` disconnects and tears the tunnel down.

Attach mode cannot pass launch arguments, so ``stealth`` / ``fingerprint`` are installed with
``context.add_init_script(...)``. Anything decided before that script runs (the browser's own
``navigator.webdriver`` from its launch flags, binary-level patches, the process command line, TLS/JA3,
the real GPU) is outside our control.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import math
import os
import socket
import subprocess
import time
import urllib.request
from typing import Any, Callable
from urllib.parse import urlsplit, urljoin

from ._fingerprint import resolve_fingerprint_option
from ._geoip import lookup_exit_geo, validate_geoip_option
from ._proxy import UNSET
from ._runtime import merge_headers, resolve_region_settings
from ._stealth import resolve_stealth_option

DEFAULT_CONNECT_TIMEOUT_MS = 15_000
DEFAULT_STARTUP_TIMEOUT_MS = 15_000
DEFAULT_PROBE_TIMEOUT_MS = 2_000
DEFAULT_TUNNEL_TIMEOUT_MS = 20_000

__all__ = [
    "AttachedContext",
    "AsyncAttachedContext",
    "DebugBrowser",
    "AsyncDebugBrowser",
    "connect",
    "connect_async",
    "connect_via_ssh",
    "connect_via_ssh_async",
    "launch_debug_browser",
    "launch_debug_browser_async",
    "resolve_cdp_endpoint",
    "get_free_port",
    "DEFAULT_CONNECT_TIMEOUT_MS",
    "DEFAULT_PROBE_TIMEOUT_MS",
    "DEFAULT_STARTUP_TIMEOUT_MS",
    "DEFAULT_TUNNEL_TIMEOUT_MS",
]


def _non_empty(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise TypeError(f"{label} must be a non-empty string")
    return value.strip()


def _port(value: Any, label: str, *, default: int | None = None) -> int:
    if value is None and default is not None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 65535:
        raise TypeError(f"{label} must be an integer between 1 and 65535")
    return value


def _timeout_ms(value: Any, label: str, fallback: int) -> int:
    if value is None:
        return fallback
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise TypeError(f"{label} must be a finite, nonnegative number in milliseconds")
    return int(value)


def _split_endpoint(endpoint: Any) -> tuple[str, Any]:
    raw = _non_empty(endpoint, "cdp_endpoint")
    if "://" not in raw:
        raw = "http://" + raw
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https", "ws", "wss"):
        raise TypeError("cdp_endpoint must be an http(s):// or ws(s):// URL")
    return raw, parts


def _http_origin(parts: Any) -> str:
    scheme = "https" if parts.scheme in ("https", "wss") else "http"
    return f"{scheme}://{parts.netloc}"


def _ws_origin(parts: Any) -> str:
    scheme = "wss" if parts.scheme in ("https", "wss") else "ws"
    return f"{scheme}://{parts.netloc}"


def _probe_json(url: str, timeout_ms: int = DEFAULT_PROBE_TIMEOUT_MS) -> dict[str, Any] | None:
    """GET a DevTools JSON endpoint. Injectable in tests; returns None for non-2xx or transport errors."""
    try:
        request = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=max(0.001, timeout_ms / 1000)) as response:
            status = getattr(response, "status", 200)
            if status >= 400:
                return None
            payload = json.loads(response.read().decode("utf-8"))
            return payload if isinstance(payload, dict) else None
    except Exception:
        return None


def resolve_cdp_endpoint(
    cdp_endpoint: str,
    *,
    timeout_ms: int = DEFAULT_PROBE_TIMEOUT_MS,
    probe: Callable[[str, int], dict[str, Any] | None] | None = None,
) -> str:
    """Resolve a bare http/ws endpoint through ``/json/version``; a full DevTools ws URL is returned as-is."""
    raw, parts = _split_endpoint(cdp_endpoint)
    if parts.scheme in ("ws", "wss") and "/devtools/browser/" in parts.path:
        return raw
    version_url = f"{_http_origin(parts)}/json/version"
    payload = (probe or _probe_json)(version_url, timeout_ms)
    if not isinstance(payload, dict):
        raise RuntimeError(f"cdp_endpoint {parts.netloc} returned no JSON from {version_url}")
    candidate = payload.get("webSocketDebuggerUrl") or payload.get("webSocketDebuggerURL")
    if not isinstance(candidate, str) or not candidate.strip():
        raise RuntimeError(f"cdp_endpoint {parts.netloc} did not expose webSocketDebuggerUrl at {version_url}")
    resolved = urljoin(_ws_origin(parts) + "/", candidate)
    if urlsplit(resolved).scheme not in ("ws", "wss"):
        raise RuntimeError(f"cdp_endpoint {parts.netloc} exposed a non-WebSocket webSocketDebuggerUrl: {candidate}")
    return resolved


def get_free_port() -> int:
    """Pick a free TCP port on 127.0.0.1 (never the hardcoded 9222)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _settings_for_attach(region: Any, geoip: Any) -> dict[str, Any]:
    settings: dict[str, Any] = {}
    defaults = resolve_region_settings(region)
    if defaults is not None:
        settings["locale"] = defaults["locale"]
        settings["timezone_id"] = defaults["timezone_id"]
        headers = merge_headers(defaults["extra_http_headers"], None)
        if headers:
            settings["extra_http_headers"] = headers
    config = validate_geoip_option(None if geoip is UNSET else geoip)
    if config is not None:
        geo = lookup_exit_geo(config)
        from . import _apply_geoip_defaults  # deferred: avoid a package import cycle

        _apply_geoip_defaults(settings, geo, config)
    return settings


def _prepare_identity(
    settings: dict[str, Any],
    *,
    stealth: Any,
    fingerprint: Any,
    profile: Any,
    headless: bool,
) -> dict[str, Any]:
    from . import _prepare_page_identity  # deferred: avoid a package import cycle

    if profile is not None:
        _non_empty(profile, "profile")
    prepared = _prepare_page_identity(
        settings=settings,
        stealth_option=resolve_stealth_option(stealth),
        fingerprint_option=resolve_fingerprint_option(fingerprint),
        user_data_dir=profile,
        headless=bool(headless),
    )
    return prepared


def _install_scripts_sync(context: Any, prepared: dict[str, Any]) -> None:
    from . import _attach_identity, _install_scripts

    _install_scripts(context, prepared.get("scripts") or [])
    _attach_identity(context, prepared)


async def _install_scripts_async(context: Any, prepared: dict[str, Any]) -> None:
    from . import _attach_identity, _install_scripts_async

    await _install_scripts_async(context, prepared.get("scripts") or [])
    _attach_identity(context, prepared)


def _call_close(resource: Any, reason: str | None) -> None:
    close = getattr(resource, "close", None)
    if not callable(close):
        return
    try:
        close(reason=reason)
    except TypeError:
        close()


class AttachedContext:
    """A Playwright context attached over CDP, with the same page/close surface as ``launch_context``.

    ``close()`` disconnects only: it never closes the user's browser or the reused context.
    """

    def __init__(
        self,
        context: Any,
        browser: Any,
        owner: Any,
        *,
        owns_context: bool = False,
        transport: str = "cdp",
        cdp_endpoint: str | None = None,
    ) -> None:
        self._context = context
        self._browser = browser
        self._owner = owner
        self._owns_context = owns_context
        self._closed = False
        self._close_hooks: list[Callable[[], Any]] = []
        self.transport = transport
        self.cdp_endpoint = cdp_endpoint
        self.tunnel: dict[str, Any] | None = None

    @property
    def browser(self) -> Any:
        return self._browser

    def add_close_hook(self, hook: Callable[[], Any]) -> None:
        self._close_hooks.append(hook)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._context, name)

    def new_page(self, **kwargs: Any) -> Any:
        return self._context.new_page(**kwargs)

    def __enter__(self) -> "AttachedContext":
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.close()

    def close(self, *, reason: str | None = None) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._owns_context:
                try:
                    _call_close(self._context, reason)
                except Exception:
                    pass
            try:
                _call_close(self._browser, reason)
            except Exception:
                pass
        finally:
            self._owner.release()
            for hook in self._close_hooks:
                try:
                    hook()
                except Exception:
                    pass


class AsyncAttachedContext:
    """Async counterpart of :class:`AttachedContext` for ``connect_async`` / ``connect_via_ssh_async``."""

    def __init__(
        self,
        context: Any,
        browser: Any,
        owner: Any,
        *,
        owns_context: bool = False,
        transport: str = "cdp",
        cdp_endpoint: str | None = None,
    ) -> None:
        self._context = context
        self._browser = browser
        self._owner = owner
        self._owns_context = owns_context
        self._closed = False
        self._close_hooks: list[Callable[[], Any]] = []
        self.transport = transport
        self.cdp_endpoint = cdp_endpoint
        self.tunnel: dict[str, Any] | None = None

    @property
    def browser(self) -> Any:
        return self._browser

    def add_close_hook(self, hook: Callable[[], Any]) -> None:
        self._close_hooks.append(hook)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._context, name)

    async def new_page(self, **kwargs: Any) -> Any:
        return await self._context.new_page(**kwargs)

    async def __aenter__(self) -> "AsyncAttachedContext":
        return self

    async def __aexit__(self, *exc_info: Any) -> None:
        await self.close()

    async def close(self, *, reason: str | None = None) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._owns_context:
                try:
                    await _maybe_await(self._context.close())
                except Exception:
                    pass
            try:
                await _maybe_await(self._browser.close())
            except Exception:
                pass
        finally:
            await self._owner.release()
            for hook in self._close_hooks:
                try:
                    result = hook()
                    if inspect.isawaitable(result):
                        await result
                except Exception:
                    pass


async def _maybe_await(value: Any) -> Any:
    if inspect.isawaitable(value):
        return await value
    return value


def connect(
    cdp_endpoint: str,
    *,
    stealth: Any = None,
    fingerprint: Any = None,
    profile: Any = None,
    region: Any = None,
    geoip: Any = UNSET,
    timeout: float | None = None,
    headless: bool = False,
) -> AttachedContext:
    """Attach to a running browser and return a managed :class:`AttachedContext`."""
    timeout_ms = _timeout_ms(timeout, "timeout", DEFAULT_CONNECT_TIMEOUT_MS)
    ws_endpoint = resolve_cdp_endpoint(
        cdp_endpoint, timeout_ms=max(1, min(timeout_ms or DEFAULT_PROBE_TIMEOUT_MS, 10_000))
    )

    from . import _SyncDriver

    owner = _SyncDriver.acquire()
    try:
        try:
            browser = owner.driver.chromium.connect_over_cdp(ws_endpoint, timeout=timeout_ms)
        except BaseException:
            owner.release()
            raise
        context = None
        owns_context = False
        try:
            contexts = browser.contexts
            if callable(contexts):
                contexts = contexts()
            contexts = list(contexts or [])
            context = contexts[0] if contexts else None
            if context is None:
                context = browser.new_context()
                owns_context = True
            prepared = _prepare_identity(
                _settings_for_attach(region, geoip),
                stealth=stealth,
                fingerprint=fingerprint,
                profile=profile,
                headless=bool(headless),
            )
            _install_scripts_sync(context, prepared)
        except BaseException:
            try:
                if owns_context and context is not None:
                    _call_close(context, None)
                _call_close(browser, None)
            finally:
                owner.release()
            raise
        handle = AttachedContext(
            context,
            browser,
            owner,
            owns_context=owns_context,
            transport="cdp",
            cdp_endpoint=ws_endpoint,
        )
        # Expose stealth_info / fingerprint_info on the wrapper as well as on the raw context.
        from . import _attach_identity

        _attach_identity(handle, prepared)
        return handle
    except BaseException:
        raise


async def connect_async(
    cdp_endpoint: str,
    *,
    stealth: Any = None,
    fingerprint: Any = None,
    profile: Any = None,
    region: Any = None,
    geoip: Any = UNSET,
    timeout: float | None = None,
    headless: bool = False,
) -> AsyncAttachedContext:
    """Async counterpart of :func:`connect`."""
    timeout_ms = _timeout_ms(timeout, "timeout", DEFAULT_CONNECT_TIMEOUT_MS)
    ws_endpoint = await asyncio.to_thread(
        resolve_cdp_endpoint,
        cdp_endpoint,
        timeout_ms=max(1, min(timeout_ms or DEFAULT_PROBE_TIMEOUT_MS, 10_000)),
    )

    from . import _AsyncDriver, _launch_resource

    owner = await _AsyncDriver.acquire()
    try:
        try:
            browser = await _launch_resource(owner.driver.chromium.connect_over_cdp(ws_endpoint, timeout=timeout_ms))
        except BaseException:
            await owner.release()
            raise
        context = None
        owns_context = False
        try:
            contexts = list(browser.contexts or [])
            context = contexts[0] if contexts else None
            if context is None:
                context = await browser.new_context()
                owns_context = True
            prepared = await asyncio.to_thread(
                _prepare_identity,
                _settings_for_attach(region, geoip),
                stealth=stealth,
                fingerprint=fingerprint,
                profile=profile,
                headless=bool(headless),
            )
            await _install_scripts_async(context, prepared)
        except BaseException:
            try:
                if owns_context and context is not None:
                    await _maybe_await(context.close())
                await _maybe_await(browser.close())
            finally:
                await owner.release()
            raise
        handle = AsyncAttachedContext(
            context,
            browser,
            owner,
            owns_context=owns_context,
            transport="cdp",
            cdp_endpoint=ws_endpoint,
        )
        from . import _attach_identity

        _attach_identity(handle, prepared)
        return handle
    except BaseException:
        raise


def _read_stderr(process: Any) -> str:
    try:
        _, err = process.communicate(timeout=1)
    except Exception:
        try:
            err = process.stderr.read() if process.stderr is not None else ""
        except Exception:
            err = ""
    if isinstance(err, bytes):
        err = err.decode("utf-8", "replace")
    return str(err or "").strip()[:2000]


def _terminate_process(process: Any) -> None:
    if process is None:
        return
    try:
        if process.poll() is not None:
            return
    except Exception:
        return
    try:
        process.terminate()
    except Exception:
        pass
    try:
        process.wait(timeout=1)
        return
    except Exception:
        pass
    try:
        process.kill()
        process.wait(timeout=1)
    except Exception:
        pass


async def _terminate_process_async(process: Any) -> None:
    if process is None:
        return
    if process.returncode is not None:
        return
    try:
        process.terminate()
    except Exception:
        pass
    try:
        await asyncio.wait_for(process.wait(), timeout=1)
        return
    except Exception:
        pass
    try:
        process.kill()
        await asyncio.wait_for(process.wait(), timeout=1)
    except Exception:
        pass


def _wait_for_version(
    endpoint: str,
    *,
    timeout_ms: int,
    process: Any = None,
    probe: Callable[[str, int], dict[str, Any] | None] | None = None,
    what: str = "browser",
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_ms / 1000
    url = endpoint.rstrip("/") + "/json/version"
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if process is not None:
            try:
                code = process.poll()
            except Exception:
                code = None
            if code is not None:
                raise RuntimeError(f"{what} exited before it became ready (code {code}): {_read_stderr(process)}")
        try:
            version = (probe or _probe_json)(url, max(1, int(min(DEFAULT_PROBE_TIMEOUT_MS, (deadline - time.monotonic()) * 1000))))
            if isinstance(version, dict):
                return version
        except Exception as error:  # pragma: no cover - probes normally return None
            last_error = error
        time.sleep(0.1)
    suffix = f": {last_error}" if last_error else ""
    raise RuntimeError(f"{what} did not answer {url} within {timeout_ms}ms{suffix}")


class DebugBrowser:
    """Handle returned by :func:`launch_debug_browser`; ``close()`` disconnects and kills the child."""

    def __init__(self, browser: Any, cdp_endpoint: str, port: int, context: Any, owner: Any, process: Any) -> None:
        self.browser = browser
        self.cdp_endpoint = cdp_endpoint
        self.port = port
        self.context = context
        self._owner = owner
        self._process = process
        self._closed = False

    def close(self, *, reason: str | None = None) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            _call_close(self.browser, reason)
        except Exception:
            pass
        finally:
            _terminate_process(self._process)
            self._owner.release()


class AsyncDebugBrowser:
    """Async handle returned by :func:`launch_debug_browser_async`."""

    def __init__(self, browser: Any, cdp_endpoint: str, port: int, context: Any, owner: Any, process: Any) -> None:
        self.browser = browser
        self.cdp_endpoint = cdp_endpoint
        self.port = port
        self.context = context
        self._owner = owner
        self._process = process
        self._closed = False

    async def close(self, *, reason: str | None = None) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await _maybe_await(self.browser.close())
        except Exception:
            pass
        finally:
            await _terminate_process_async(self._process)
            await self._owner.release()


def _debug_arguments(user_data_dir: str, port: int, headless: bool, extra: list[str] | None) -> list[str]:
    args = [
        f"--remote-debugging-port={port}",
        "--remote-debugging-address=127.0.0.1",
        f"--user-data-dir={user_data_dir}",
        "--no-first-run",
        "--no-default-browser-check",
    ]
    if headless:
        args.append("--headless=new")
    args.extend(extra or [])
    return args


def launch_debug_browser(
    user_data_dir: str | os.PathLike[str],
    *,
    port: int | None = None,
    headless: bool = False,
    executable_path: str | os.PathLike[str] | None = None,
    args: list[str] | None = None,
    timeout: float | None = None,
    startup_timeout: float | None = None,
) -> DebugBrowser:
    """Start a local Chromium with ``--remote-debugging-port`` on a free port using ``user_data_dir``."""
    if isinstance(user_data_dir, os.PathLike):
        user_data_dir = os.fspath(user_data_dir)
    profile = _non_empty(user_data_dir, "user_data_dir")
    if args is not None and (not isinstance(args, list) or not all(isinstance(item, str) for item in args)):
        raise TypeError("args must be a list of strings")
    startup_ms = _timeout_ms(startup_timeout, "startup_timeout", DEFAULT_STARTUP_TIMEOUT_MS)
    connect_ms = _timeout_ms(timeout, "timeout", DEFAULT_CONNECT_TIMEOUT_MS)
    chosen_port = _port(port, "port") if port is not None else get_free_port()

    from . import _SyncDriver

    owner = _SyncDriver.acquire()
    try:
        executable = os.fspath(executable_path) if executable_path is not None else owner.driver.chromium.executable_path
        command_args = _debug_arguments(profile, chosen_port, bool(headless), args)
        try:
            process = subprocess.Popen(  # noqa: S603 - explicit local binary path
                [executable, *command_args],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
        except FileNotFoundError as error:
            owner.release()
            raise RuntimeError(f"launch_debug_browser: Chromium not found at {executable}: {error}") from error
        endpoint = f"http://127.0.0.1:{chosen_port}"
        try:
            _wait_for_version(endpoint, timeout_ms=startup_ms, process=process, what="Chromium debug browser")
            browser = owner.driver.chromium.connect_over_cdp(endpoint, timeout=connect_ms)
        except BaseException:
            _terminate_process(process)
            owner.release()
            raise
        contexts = browser.contexts
        if callable(contexts):
            contexts = contexts()
        contexts = list(contexts or [])
        return DebugBrowser(browser, endpoint, chosen_port, contexts[0] if contexts else None, owner, process)
    except BaseException:
        raise


async def launch_debug_browser_async(
    user_data_dir: str | os.PathLike[str],
    *,
    port: int | None = None,
    headless: bool = False,
    executable_path: str | os.PathLike[str] | None = None,
    args: list[str] | None = None,
    timeout: float | None = None,
    startup_timeout: float | None = None,
) -> AsyncDebugBrowser:
    """Async counterpart of :func:`launch_debug_browser`."""
    if isinstance(user_data_dir, os.PathLike):
        user_data_dir = os.fspath(user_data_dir)
    profile = _non_empty(user_data_dir, "user_data_dir")
    if args is not None and (not isinstance(args, list) or not all(isinstance(item, str) for item in args)):
        raise TypeError("args must be a list of strings")
    startup_ms = _timeout_ms(startup_timeout, "startup_timeout", DEFAULT_STARTUP_TIMEOUT_MS)
    connect_ms = _timeout_ms(timeout, "timeout", DEFAULT_CONNECT_TIMEOUT_MS)
    chosen_port = _port(port, "port") if port is not None else await asyncio.to_thread(get_free_port)

    from . import _AsyncDriver, _launch_resource

    owner = await _AsyncDriver.acquire()
    try:
        executable = (
            os.fspath(executable_path)
            if executable_path is not None
            else owner.driver.chromium.executable_path
        )
        command_args = _debug_arguments(profile, chosen_port, bool(headless), args)
        try:
            process = await asyncio.create_subprocess_exec(
                executable,
                *command_args,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError as error:
            await owner.release()
            raise RuntimeError(f"launch_debug_browser: Chromium not found at {executable}: {error}") from error
        endpoint = f"http://127.0.0.1:{chosen_port}"
        try:
            await asyncio.to_thread(
                _wait_for_version, endpoint, timeout_ms=startup_ms, process=process, what="Chromium debug browser"
            )
            browser = await _launch_resource(owner.driver.chromium.connect_over_cdp(endpoint, timeout=connect_ms))
        except BaseException:
            await _terminate_process_async(process)
            await owner.release()
            raise
        contexts = list(browser.contexts or [])
        return AsyncDebugBrowser(browser, endpoint, chosen_port, contexts[0] if contexts else None, owner, process)
    except BaseException:
        raise


def _ssh_args(
    *,
    user: str,
    host: str,
    port: int,
    local_port: int,
    remote_port: int,
    identity_file: str | None,
    timeout_ms: int,
) -> list[str]:
    args = [
        "-N",
        "-L",
        f"{local_port}:127.0.0.1:{remote_port}",
        "-p",
        str(port),
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "BatchMode=yes",
        # BatchMode disables prompts, so accept-new trusts first contact while still refusing changed keys.
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        f"ConnectTimeout={max(1, math.ceil(timeout_ms / 1000))}",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
    ]
    if identity_file:
        args.extend(["-i", identity_file, "-o", "IdentitiesOnly=yes"])
    args.append(f"{user}@{host}")
    return args


def _normalize_cdp_path(cdp_path: Any) -> str:
    if cdp_path is None:
        return "/json/version"
    value = _non_empty(cdp_path, "cdp_path")
    return value if value.startswith("/") else "/" + value


def _ssh_exit_error(stderr: str, *, user: str, host: str, port: int, local_port: int, code: Any) -> RuntimeError:
    detail = stderr.strip() or "no stderr output"
    lowered = detail.lower()
    target = f"{user}@{host} (port {port})"
    if any(
        token in lowered
        for token in (
            "host key verification failed",
            "remote host identification has changed",
            "host key is known",
            "failed to add the host",
        )
    ):
        return RuntimeError(
            f"ssh host key verification failed for {target}: {detail}. "
            "A changed key in known_hosts is refused on purpose; verify the fingerprint and remove the stale "
            f"entry with `ssh-keygen -R [{host}]:{port}`."
        )
    if any(token in lowered for token in ("permission denied", "publickey", "authentication failed", "no supported authentication")):
        return RuntimeError(f"ssh authentication failed for {target}: {detail}")
    if "address already in use" in lowered or "cannot listen" in lowered or "forwarding failed" in lowered:
        return RuntimeError(f"ssh could not forward local port {local_port} (already in use?): {detail}")
    return RuntimeError(f"ssh exited ({code}) before the tunnel to {target} was ready (local port {local_port}): {detail}")


def connect_via_ssh(
    host: str,
    user: str,
    *,
    port: int | None = None,
    remote_port: int | None = None,
    local_port: int | None = None,
    identity_file: str | os.PathLike[str] | None = None,
    cdp_path: str | None = None,
    ssh_binary: str = "ssh",
    timeout: float | None = None,
    stealth: Any = None,
    fingerprint: Any = None,
    profile: Any = None,
    region: Any = None,
    geoip: Any = UNSET,
) -> AttachedContext:
    """Drive a browser inside a VM through an SSH local port-forward; ``close()`` tears it down."""
    host = _non_empty(host, "host")
    user = _non_empty(user, "user")
    ssh_port = _port(port, "port", default=22)
    remote = _port(remote_port, "remote_port", default=9222)
    tunnel_ms = _timeout_ms(timeout, "timeout", DEFAULT_TUNNEL_TIMEOUT_MS)
    identity = os.fspath(identity_file) if identity_file is not None else None
    if identity is not None:
        identity = _non_empty(identity, "identity_file")
    ssh_binary = _non_empty(ssh_binary, "ssh_binary")
    cdp_path = _normalize_cdp_path(cdp_path)
    local = _port(local_port, "local_port") if local_port is not None else get_free_port()
    args = _ssh_args(
        user=user,
        host=host,
        port=ssh_port,
        local_port=local,
        remote_port=remote,
        identity_file=identity,
        timeout_ms=tunnel_ms,
    )
    try:
        process = subprocess.Popen(  # noqa: S603 - explicit ssh binary
            [ssh_binary, *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
    except FileNotFoundError as error:
        raise RuntimeError(f"ssh binary not found ({ssh_binary}); install OpenSSH or pass ssh_binary") from error

    endpoint = f"http://127.0.0.1:{local}"
    try:
        deadline = time.monotonic() + tunnel_ms / 1000
        url = endpoint + cdp_path
        while True:
            code = process.poll()
            if code is not None:
                raise _ssh_exit_error(
                    _read_stderr(process),
                    user=user,
                    host=host,
                    port=ssh_port,
                    local_port=local,
                    code=code,
                )
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"remote browser at {host}:{remote} through the SSH tunnel on 127.0.0.1:{local} "
                    f"did not answer {url} within {tunnel_ms}ms"
                )
            payload = _probe_json(url, max(1, int(min(DEFAULT_PROBE_TIMEOUT_MS, (deadline - time.monotonic()) * 1000))))
            if isinstance(payload, dict):
                break
            time.sleep(0.1)
        context = connect(
            endpoint,
            stealth=stealth,
            fingerprint=fingerprint,
            profile=profile,
            region=region,
            geoip=geoip,
        )
    except BaseException:
        _terminate_process(process)
        raise

    context.transport = "ssh-cdp"
    context.cdp_endpoint = endpoint
    context.tunnel = {
        "pid": process.pid,
        "host": host,
        "user": user,
        "port": ssh_port,
        "local_port": local,
        "remote_port": remote,
    }
    context.add_close_hook(lambda: _terminate_process(process))
    return context


async def connect_via_ssh_async(
    host: str,
    user: str,
    *,
    port: int | None = None,
    remote_port: int | None = None,
    local_port: int | None = None,
    identity_file: str | os.PathLike[str] | None = None,
    cdp_path: str | None = None,
    ssh_binary: str = "ssh",
    timeout: float | None = None,
    stealth: Any = None,
    fingerprint: Any = None,
    profile: Any = None,
    region: Any = None,
    geoip: Any = UNSET,
) -> AsyncAttachedContext:
    """Async counterpart of :func:`connect_via_ssh`."""
    host = _non_empty(host, "host")
    user = _non_empty(user, "user")
    ssh_port = _port(port, "port", default=22)
    remote = _port(remote_port, "remote_port", default=9222)
    tunnel_ms = _timeout_ms(timeout, "timeout", DEFAULT_TUNNEL_TIMEOUT_MS)
    identity = os.fspath(identity_file) if identity_file is not None else None
    if identity is not None:
        identity = _non_empty(identity, "identity_file")
    ssh_binary = _non_empty(ssh_binary, "ssh_binary")
    cdp_path = _normalize_cdp_path(cdp_path)
    local = _port(local_port, "local_port") if local_port is not None else await asyncio.to_thread(get_free_port)
    args = _ssh_args(
        user=user,
        host=host,
        port=ssh_port,
        local_port=local,
        remote_port=remote,
        identity_file=identity,
        timeout_ms=tunnel_ms,
    )
    try:
        process = await asyncio.create_subprocess_exec(
            ssh_binary,
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError as error:
        raise RuntimeError(f"ssh binary not found ({ssh_binary}); install OpenSSH or pass ssh_binary") from error

    endpoint = f"http://127.0.0.1:{local}"
    try:
        deadline = time.monotonic() + tunnel_ms / 1000
        url = endpoint + cdp_path
        while True:
            if process.returncode is not None:
                stderr = ""
                if process.stderr is not None:
                    try:
                        stderr = (await process.stderr.read()).decode("utf-8", "replace")
                    except Exception:
                        stderr = ""
                raise _ssh_exit_error(
                    stderr, user=user, host=host, port=ssh_port, local_port=local, code=process.returncode
                )
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"remote browser at {host}:{remote} through the SSH tunnel on 127.0.0.1:{local} "
                    f"did not answer {url} within {tunnel_ms}ms"
                )
            payload = await asyncio.to_thread(
                _probe_json, url, max(1, int(min(DEFAULT_PROBE_TIMEOUT_MS, (deadline - time.monotonic()) * 1000)))
            )
            if isinstance(payload, dict):
                break
            await asyncio.sleep(0.1)
        context = await connect_async(
            endpoint,
            stealth=stealth,
            fingerprint=fingerprint,
            profile=profile,
            region=region,
            geoip=geoip,
        )
    except BaseException:
        await _terminate_process_async(process)
        raise

    context.transport = "ssh-cdp"
    context.cdp_endpoint = endpoint
    context.tunnel = {
        "pid": process.pid,
        "host": host,
        "user": user,
        "port": ssh_port,
        "local_port": local,
        "remote_port": remote,
    }
    context.add_close_hook(lambda: _terminate_process_async(process))
    return context
