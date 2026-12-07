import asyncio
import unittest
from unittest.mock import ANY, AsyncMock, Mock, patch

import local_chromium as client


class SyncContexts(unittest.TestCase):
    def setUp(self):
        p = patch.object(client, "sync_playwright")
        self.addCleanup(p.stop)
        self.factory = p.start()
        self.driver = self.factory.return_value.start.return_value

    def test_ephemeral_context_closes_dedicated_browser(self):
        browser = self.driver.chromium.launch.return_value
        with client.launch_context(timezone="Europe/Paris", timezone_id="UTC", viewport=None, locale="fr-FR") as ctx:
            self.assertIs(ctx.new_page(), browser.new_context.return_value.new_page.return_value)
            browser.new_context.assert_called_once_with(timezone_id="Europe/Paris", no_viewport=True, locale="fr-FR")
        browser.new_context.return_value.close.assert_called_once()
        browser.close.assert_called_once()
        self.driver.stop.assert_called_once()

    def test_context_creation_failure_does_not_close_sibling(self):
        existing, failing = Mock(), Mock()
        self.driver.chromium.launch.side_effect = [existing, failing]
        failing.new_context.side_effect = ValueError("bad state")
        with client.launch():
            with self.assertRaisesRegex(ValueError, "bad state"):
                client.launch_context(storage_state="missing.json")
            failing.close.assert_called_once()
            existing.close.assert_not_called()
            self.driver.stop.assert_not_called()
        self.driver.stop.assert_called_once()

    def test_persistent_failure_releases_last_driver_then_retry_succeeds(self):
        method = self.driver.chromium.launch_persistent_context
        method.side_effect = [RuntimeError("locked"), Mock()]
        with self.assertRaisesRegex(RuntimeError, "locked"):
            client.launch_persistent_context("example")
        self.driver.stop.assert_called_once()
        with client.launch_persistent_context(user_data_dir="example"):
            pass
        self.assertEqual(self.driver.stop.call_count, 2)

    def test_unsupported_options_fail_before_start(self):
        with self.assertRaisesRegex(TypeError, "Unsupported"):
            client.launch_context(args=[])
        with self.assertRaisesRegex(TypeError, "user_data_dir"):
            client.launch_persistent_context("example", storage_state={})
        with self.assertRaisesRegex(TypeError, "headless"):
            client.launch(headless="yes")
        with self.assertRaisesRegex(TypeError, "timeout"):
            client.launch(timeout=-1)
        with self.assertRaisesRegex(TypeError, "timeout"):
            client.launch(timeout=True)
        with self.assertRaisesRegex(TypeError, "nonempty"):
            client.launch_persistent_context("   ")
        self.factory.assert_not_called()


class AsyncContexts(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        p = patch.object(client, "async_playwright")
        self.addCleanup(p.stop)
        self.driver = AsyncMock()
        self.factory = p.start()
        self.factory.return_value.start = AsyncMock(return_value=self.driver)

    async def test_persistent_concurrent_close_only_releases_driver_once(self):
        ctx = await client.launch_persistent_context_async("sample", timezone_id="UTC")
        await asyncio.gather(ctx.close(), ctx.close())
        self.driver.chromium.launch_persistent_context.assert_awaited_once_with(
            "sample", channel="chromium", headless=True, timezone_id="UTC",
            proxy=ANY,  # local telemetry proxy on an ephemeral port
        )
        self.driver.chromium.launch_persistent_context.return_value.close.assert_awaited_once()
        self.driver.stop.assert_awaited_once()

    async def test_ephemeral_close_error_releases_parent_and_driver(self):
        browser = self.driver.chromium.launch.return_value
        browser.new_context.return_value.close.side_effect = RuntimeError("close failed")
        ctx = await client.launch_context_async()
        with self.assertRaisesRegex(RuntimeError, "close failed"):
            await ctx.close()
        browser.close.assert_awaited_once()
        self.driver.stop.assert_awaited_once()

    async def test_context_creation_error_closes_browser_and_releases_driver(self):
        browser = self.driver.chromium.launch.return_value
        browser.new_context.side_effect = ValueError("bad state")
        with self.assertRaisesRegex(ValueError, "bad state"):
            await client.launch_context_async(storage_state="missing.json")
        browser.close.assert_awaited_once()
        self.driver.stop.assert_awaited_once()

    async def test_context_creation_failure_does_not_close_sibling(self):
        existing, failing = AsyncMock(), AsyncMock()
        self.driver.chromium.launch.side_effect = [existing, failing]
        failing.new_context.side_effect = ValueError("bad state")
        async with await client.launch_async():
            with self.assertRaisesRegex(ValueError, "bad state"):
                await client.launch_context_async(storage_state="missing.json")
            failing.close.assert_awaited_once()
            existing.close.assert_not_awaited()
            self.driver.stop.assert_not_awaited()
        self.driver.stop.assert_awaited_once()

    async def test_persistent_launch_error_releases_driver(self):
        self.driver.chromium.launch_persistent_context.side_effect = RuntimeError("locked")
        with self.assertRaisesRegex(RuntimeError, "locked"):
            await client.launch_persistent_context_async("example")
        self.driver.stop.assert_awaited_once()

    async def test_invalid_async_options_fail_before_start(self):
        with self.assertRaisesRegex(TypeError, "headless"):
            await client.launch_async(headless=1)
        with self.assertRaisesRegex(TypeError, "timeout"):
            await client.launch_context_async(timeout=float("nan"))
        with self.assertRaisesRegex(TypeError, "nonempty"):
            await client.launch_persistent_context_async("")
        self.factory.assert_not_called()
