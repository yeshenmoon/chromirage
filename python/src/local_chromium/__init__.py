"""Managed synchronous and asynchronous contexts for standard Playwright Chromium."""
from __future__ import annotations

import asyncio
import os
import threading
from typing import Any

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
    options = {"headless": headless, "channel": "chromium"}
    if timeout is not None:
        options["timeout"] = timeout
    return options


def _with_defaults(defaults, options):
    merged = defaults | options
    if "viewport" in options and "no_viewport" not in options:
        merged.pop("no_viewport", None)
    if options.get("no_viewport") and "viewport" not in options:
        merged.pop("viewport", None)
    return merged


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
        return self._resource.is_connected()

    def new_context(self, **options):
        return self._resource.new_context(**_with_defaults(self._defaults, options))

    def new_page(self, **options):
        return self._resource.new_page(**_with_defaults(self._defaults, options))


class BrowserContext(_SyncHandle):
    """Closing this managed context also closes its dedicated browser."""
    def _may_be_connected(self):
        browser = self._parent or self._resource.browser
        return browser is None or browser.is_connected()


class _AsyncHandle:
    def __init__(self, resource, driver, *, parent=None):
        self._resource = resource
        self._driver = driver
        self._parent = parent
        self._loop = asyncio.get_running_loop()
        self._close_task: asyncio.Task[None] | None = None

    def __getattr__(self, name):
        return getattr(self._resource, name)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        await self.close()

    async def _close(self, reason):
        try:
            try:
                await self._resource.close(reason=reason)
            finally:
                if self._parent is not None:
                    await self._parent.close(reason=reason)
        finally:
            await self._driver.stop()

    async def close(self, *, reason: str | None = None) -> None:
        if asyncio.get_running_loop() is not self._loop:
            raise RuntimeError("Close the browser or context in its original event loop")
        if self._close_task is None:
            self._close_task = self._loop.create_task(self._close(reason))
        await asyncio.shield(self._close_task)


class AsyncBrowser(_AsyncHandle):
    """A browser owned by its creating event loop."""
    def __init__(self, resource, driver, defaults):
        super().__init__(resource, driver)
        self._defaults = defaults

    async def new_context(self, **options):
        return await self._resource.new_context(**_with_defaults(self._defaults, options))

    async def new_page(self, **options):
        return await self._resource.new_page(**_with_defaults(self._defaults, options))


class AsyncBrowserContext(_AsyncHandle):
    """Closing this managed context also closes its dedicated browser."""


async def _start_async_driver():
    start = asyncio.create_task(async_playwright().start())
    try:
        return await asyncio.shield(start)
    except asyncio.CancelledError:
        driver = await start
        await driver.stop()
        raise


def launch(headless: bool = True, *, timeout: float | None = None, **options: Any) -> Browser:
    """Start an independent browser. Context options become defaults for new pages/contexts."""
    defaults = _context_options(options)
    owner = _SyncDriver.acquire()
    try:
        browser = owner.driver.chromium.launch(**_launch_options(headless, timeout))
    except BaseException:
        owner.release()
        raise
    return Browser(browser, owner, defaults)


async def launch_async(headless: bool = True, *, timeout: float | None = None, **options: Any) -> AsyncBrowser:
    """Start an independent asynchronous browser."""
    defaults = _context_options(options)
    driver = await _start_async_driver()
    try:
        browser = await driver.chromium.launch(**_launch_options(headless, timeout))
    except BaseException:
        await driver.stop()
        raise
    return AsyncBrowser(browser, driver, defaults)


def launch_context(headless: bool = True, *, timeout: float | None = None, **options: Any) -> BrowserContext:
    """Open an ephemeral context in a dedicated browser."""
    settings = _context_options(options)
    owner = _SyncDriver.acquire()
    try:
        browser = owner.driver.chromium.launch(**_launch_options(headless, timeout))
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
    settings = _context_options(options)
    driver = await _start_async_driver()
    try:
        browser = await driver.chromium.launch(**_launch_options(headless, timeout))
        ctx = await browser.new_context(**settings)
    except BaseException:
        await driver.stop()
        raise
    return AsyncBrowserContext(ctx, driver, parent=browser)


def launch_persistent_context(user_data_dir: str | os.PathLike, headless: bool = True, *,
                              timeout: float | None = None, **options: Any) -> BrowserContext:
    """Open Chromium using the given profile directory and let Chromium persist its state."""
    settings = _context_options(options, persistent=True)
    owner = _SyncDriver.acquire()
    try:
        ctx = owner.driver.chromium.launch_persistent_context(
            user_data_dir, **_launch_options(headless, timeout), **settings,
        )
    except BaseException:
        owner.release()
        raise
    return BrowserContext(ctx, owner)


async def launch_persistent_context_async(user_data_dir: str | os.PathLike, headless: bool = True, *,
                                          timeout: float | None = None, **options: Any) -> AsyncBrowserContext:
    """Open an asynchronous Chromium context using the given profile directory."""
    settings = _context_options(options, persistent=True)
    driver = await _start_async_driver()
    try:
        ctx = await driver.chromium.launch_persistent_context(
            user_data_dir, **_launch_options(headless, timeout), **settings,
        )
    except BaseException:
        await driver.stop()
        raise
    return AsyncBrowserContext(ctx, driver)
