"""Managed synchronous and asynchronous contexts for standard Playwright Chromium."""
from __future__ import annotations

import asyncio
import inspect
import math
import os
import threading
from typing import Any
from weakref import WeakKeyDictionary

from playwright.async_api import async_playwright
from playwright.sync_api import sync_playwright

__all__ = [
    "Browser", "AsyncBrowser", "BrowserContext", "AsyncBrowserContext", "launch",
    "launch_async", "launch_context", "launch_context_async",
    "launch_persistent_context", "launch_persistent_context_async",
]

_thread = threading.local()
_CONTEXT_OPTIONS = frozenset({
    "accept_downloads", "base_url", "color_scheme", "locale", "no_viewport",
    "reduced_motion", "storage_state", "timezone", "timezone_id", "viewport",
})


def _context_options(options, *, persistent=False):
    options = dict(options)
    unknown = options.keys() - _CONTEXT_OPTIONS
    if unknown:
        raise TypeError(f"Unsupported context option: {', '.join(sorted(unknown))}")
    if persistent and "storage_state" in options:
        raise TypeError("Persistent contexts store state in user_data_dir")
    timezone = options.pop("timezone", None)
    if timezone is not None:
        options["timezone_id"] = timezone
    if "viewport" in options and options["viewport"] is None:
        del options["viewport"]
        options["no_viewport"] = True
    return options


def _launch_options(headless, timeout):
    if not isinstance(headless, bool):
        raise TypeError("headless must be a boolean")
    if timeout is not None:
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout < 0:
            raise TypeError("timeout must be a finite, nonnegative number in milliseconds")
    options = {"headless": headless, "channel": "chromium"}
    if timeout is not None:
        options["timeout"] = timeout
    return options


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


class _SyncHandle:
    def __init__(self, resource, owner, *, parent=None):
        self._resource = resource
        self._owner = owner
        self._parent = parent
        self._closed = False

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
                owner.release()
            raise
        owner.release()


class Browser(_SyncHandle):
    """A browser owned by the calling thread."""
    def __init__(self, resource, owner, defaults):
        super().__init__(resource, owner)
        self._defaults = defaults

    def _may_be_connected(self):
        return _is_connected(self._resource)

    def new_context(self, **options):
        return self._resource.new_context(**_with_defaults(self._defaults, options))

    def new_page(self, **options):
        return self._resource.new_page(**_with_defaults(self._defaults, options))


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
    def __init__(self, resource, owner: _AsyncDriver, *, parent=None):
        self._resource = resource
        self._owner = owner
        self._parent = parent
        self._loop = owner.loop
        self._closed = False
        self._close_task: asyncio.Task[None] | None = None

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
                await owner.release()
            raise
        self._closed = True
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
    def __init__(self, resource, owner: _AsyncDriver, defaults):
        super().__init__(resource, owner)
        self._defaults = defaults

    def _may_be_connected(self):
        return _is_connected(self._resource)

    async def new_context(self, **options):
        return await self._resource.new_context(**_with_defaults(self._defaults, options))

    async def new_page(self, **options):
        return await self._resource.new_page(**_with_defaults(self._defaults, options))


class AsyncBrowserContext(_AsyncHandle):
    """Closing this managed context also closes its dedicated browser."""
    def _may_be_connected(self):
        browser = self._parent or self._resource.browser
        return browser is None or _is_connected(browser)


def launch(headless: bool = True, *, timeout: float | None = None, **options: Any) -> Browser:
    """Start an independent browser. Context options become defaults for new pages/contexts."""
    launch_opts = _launch_options(headless, timeout)
    defaults = _context_options(options)
    owner = _SyncDriver.acquire()
    try:
        browser = owner.driver.chromium.launch(**launch_opts)
    except BaseException:
        owner.release()
        raise
    return Browser(browser, owner, defaults)


async def launch_async(headless: bool = True, *, timeout: float | None = None, **options: Any) -> AsyncBrowser:
    """Start an independent asynchronous browser."""
    launch_opts = _launch_options(headless, timeout)
    defaults = _context_options(options)
    owner = await _AsyncDriver.acquire()
    try:
        browser = await _launch_resource(owner.driver.chromium.launch(**launch_opts))
    except BaseException:
        await owner.release()
        raise
    return AsyncBrowser(browser, owner, defaults)


def launch_context(headless: bool = True, *, timeout: float | None = None, **options: Any) -> BrowserContext:
    """Open an ephemeral context in a dedicated browser."""
    launch_opts = _launch_options(headless, timeout)
    settings = _context_options(options)
    owner = _SyncDriver.acquire()
    try:
        browser = owner.driver.chromium.launch(**launch_opts)
        try:
            ctx = browser.new_context(**settings)
        except BaseException:
            browser.close()
            raise
    except BaseException:
        owner.release()
        raise
    return BrowserContext(ctx, owner, parent=browser)


async def launch_context_async(headless: bool = True, *, timeout: float | None = None, **options: Any) -> AsyncBrowserContext:
    """Open an asynchronous ephemeral context in a dedicated browser."""
    launch_opts = _launch_options(headless, timeout)
    settings = _context_options(options)
    owner = await _AsyncDriver.acquire()
    try:
        browser = await _launch_resource(owner.driver.chromium.launch(**launch_opts))
        try:
            ctx = await _launch_resource(browser.new_context(**settings))
        except BaseException:
            await _shield_close(browser)
            raise
    except BaseException:
        await owner.release()
        raise
    return AsyncBrowserContext(ctx, owner, parent=browser)


def launch_persistent_context(user_data_dir: str | os.PathLike, headless: bool = True, *,
                              timeout: float | None = None, **options: Any) -> BrowserContext:
    """Open Chromium using the given profile directory and let Chromium persist its state."""
    _check_user_data_dir(user_data_dir)
    launch_opts = _launch_options(headless, timeout)
    settings = _context_options(options, persistent=True)
    owner = _SyncDriver.acquire()
    try:
        ctx = owner.driver.chromium.launch_persistent_context(
            user_data_dir, **launch_opts, **settings,
        )
    except BaseException:
        owner.release()
        raise
    return BrowserContext(ctx, owner)


async def launch_persistent_context_async(user_data_dir: str | os.PathLike, headless: bool = True, *,
                                          timeout: float | None = None, **options: Any) -> AsyncBrowserContext:
    """Open an asynchronous Chromium context using the given profile directory."""
    _check_user_data_dir(user_data_dir)
    launch_opts = _launch_options(headless, timeout)
    settings = _context_options(options, persistent=True)
    owner = await _AsyncDriver.acquire()
    try:
        ctx = await _launch_resource(owner.driver.chromium.launch_persistent_context(
            user_data_dir, **launch_opts, **settings,
        ))
    except BaseException:
        await owner.release()
        raise
    return AsyncBrowserContext(ctx, owner)
