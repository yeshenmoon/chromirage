import asyncio
import threading
import unittest
from unittest.mock import ANY, AsyncMock, Mock, patch

import local_chromium as client


class SyncLifecycle(unittest.TestCase):
    def setUp(self):
        self.factory = self.enter_patch("sync_playwright")
        self.driver = self.factory.return_value.start.return_value

    def enter_patch(self, name):
        target = patch.object(client, name)
        self.addCleanup(target.stop)
        return target.start()

    def test_shared_driver_and_out_of_order_close(self):
        first, second = Mock(), Mock()
        self.driver.chromium.launch.side_effect = [first, second]
        a = client.launch()
        with client.launch(headless=False) as b:
            self.factory.assert_called_once()
            a.close(reason="done")
            a.close()
            self.driver.stop.assert_not_called()
            self.assertIs(b.new_page(), second.new_page.return_value)
        self.driver.stop.assert_called_once()
        first.close.assert_called_once_with(reason="done")
        second.close.assert_called_once_with(reason=None)
        # Each launch injects the local telemetry proxy on an ephemeral port.
        actual = [dict(call.kwargs) for call in self.driver.chromium.launch.call_args_list]
        for kwargs in actual:
            proxy = kwargs.pop("proxy", None)
            self.assertEqual(
                (proxy or {}).get("bypass"), "localhost,127.0.0.1,::1"
            )
            self.assertTrue((proxy or {}).get("server", "").startswith("http://127.0.0.1:"))
        self.assertEqual(actual, [
            {"channel": "chromium", "headless": True},
            {"channel": "chromium", "headless": False},
        ])

    def test_failed_first_launch_releases_driver_and_allows_next_launch(self):
        self.driver.chromium.launch.side_effect = [RuntimeError("launch failed"), Mock()]
        with self.assertRaisesRegex(RuntimeError, "launch failed"):
            client.launch()
        self.driver.stop.assert_called_once()
        with client.launch():
            self.assertEqual(self.factory.call_count, 2)
        self.assertEqual(self.driver.stop.call_count, 2)

    def test_failed_second_launch_preserves_existing_browser(self):
        self.driver.chromium.launch.side_effect = [Mock(), RuntimeError("launch failed")]
        with client.launch():
            with self.assertRaisesRegex(RuntimeError, "launch failed"):
                client.launch()
            self.driver.stop.assert_not_called()
        self.driver.stop.assert_called_once()

    def test_error_closing_last_browser_still_stops_driver(self):
        self.driver.chromium.launch.return_value.close.side_effect = RuntimeError("close failed")
        browser = client.launch()
        with self.assertRaisesRegex(RuntimeError, "close failed"):
            browser.close()
        browser.close()
        self.driver.stop.assert_called_once()

    def test_failed_close_with_sibling_can_be_retried(self):
        first, second = Mock(), Mock()
        self.driver.chromium.launch.side_effect = [first, second]
        first.close.side_effect = [RuntimeError("still open"), None]
        first.is_connected.return_value = True
        a, b = client.launch(), client.launch()
        with self.assertRaisesRegex(RuntimeError, "still open"):
            a.close()
        b.close()
        self.driver.stop.assert_not_called()
        a.close()
        self.driver.stop.assert_called_once()

    def test_other_thread_cannot_close_and_steal_ownership(self):
        errors = []
        with client.launch() as b:
            def close_elsewhere():
                try:
                    b.close()
                except RuntimeError as exc:
                    errors.append(str(exc))
            thread = threading.Thread(target=close_elsewhere)
            thread.start()
            thread.join()
            self.assertEqual(len(errors), 1)
            self.driver.stop.assert_not_called()
        self.driver.stop.assert_called_once()


class AsyncLifecycle(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        patcher = patch.object(client, "async_playwright")
        self.addCleanup(patcher.stop)
        self.factory = patcher.start()
        self.manager = self.factory.return_value
        self.driver = AsyncMock()
        self.manager.start = AsyncMock(return_value=self.driver)
        self.driver.chromium.launch.return_value = AsyncMock()

    async def test_parallel_close_releases_driver_once(self):
        browser = await client.launch_async(headless=False)
        # The SDK injects the local telemetry proxy; the port is ephemeral.
        self.driver.chromium.launch.assert_awaited_once_with(
            channel="chromium", headless=False, proxy=ANY
        )
        await asyncio.gather(browser.close(), browser.close())
        self.driver.chromium.launch.return_value.close.assert_awaited_once()
        self.driver.stop.assert_awaited_once()

    async def test_shared_driver_and_unlimited_concurrent_launches(self):
        count = 64
        mocks = [AsyncMock() for _ in range(count)]
        self.driver.chromium.launch.side_effect = mocks
        browsers = await asyncio.gather(*(client.launch_async() for _ in range(count)))
        self.factory.assert_called_once()
        self.manager.start.assert_awaited_once()
        self.assertEqual(self.driver.chromium.launch.await_count, count)
        await browsers[0].close(reason="first")
        await browsers[0].close()
        self.driver.stop.assert_not_awaited()
        await asyncio.gather(*(b.close() for b in reversed(browsers[1:])))
        self.driver.stop.assert_awaited_once()
        mocks[0].close.assert_awaited_once_with(reason="first")

    async def test_failed_close_with_sibling_can_be_retried(self):
        first, second = AsyncMock(), AsyncMock()
        self.driver.chromium.launch.side_effect = [first, second]
        first.close.side_effect = [RuntimeError("still open"), None]
        first.is_connected = Mock(return_value=True)
        a, b = await asyncio.gather(client.launch_async(), client.launch_async())
        with self.assertRaisesRegex(RuntimeError, "still open"):
            await a.close()
        await b.close()
        self.driver.stop.assert_not_awaited()
        await a.close()
        self.driver.stop.assert_awaited_once()

    async def test_launch_failure_releases_driver_only_when_no_sibling(self):
        first = AsyncMock()
        self.driver.chromium.launch.side_effect = [RuntimeError("launch failed"), first, RuntimeError("second failed")]
        with self.assertRaisesRegex(RuntimeError, "launch failed"):
            await client.launch_async()
        self.driver.stop.assert_awaited_once()
        async with await client.launch_async():
            with self.assertRaisesRegex(RuntimeError, "second failed"):
                await client.launch_async()
            self.assertEqual(self.driver.stop.await_count, 1)
        self.assertEqual(self.driver.stop.await_count, 2)

    async def test_close_failure_releases_driver(self):
        self.driver.chromium.launch.return_value.close.side_effect = RuntimeError("close failed")
        browser = await client.launch_async()
        with self.assertRaisesRegex(RuntimeError, "close failed"):
            await browser.close()
        await browser.close()
        self.driver.stop.assert_awaited_once()

    async def test_cancellation_during_driver_start_releases_driver(self):
        entered = asyncio.Event()
        finish = asyncio.Event()
        async def start():
            entered.set()
            await finish.wait()
            return self.driver
        self.manager.start.side_effect = start
        task = asyncio.create_task(client.launch_async())
        await entered.wait()
        task.cancel()
        finish.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.driver.stop.assert_awaited_once()

    async def test_partial_cancellation_during_shared_driver_start_preserves_survivor(self):
        entered = asyncio.Event()
        finish = asyncio.Event()
        survivor_mock = AsyncMock()
        self.driver.chromium.launch.return_value = survivor_mock
        async def start():
            entered.set()
            await finish.wait()
            return self.driver
        self.manager.start.side_effect = start
        cancelled_task = asyncio.create_task(client.launch_async())
        survivor_task = asyncio.create_task(client.launch_async())
        await entered.wait()
        await asyncio.sleep(0)
        cancelled_task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await cancelled_task
        self.driver.stop.assert_not_awaited()
        finish.set()
        survivor = await survivor_task
        self.manager.start.assert_awaited_once()
        self.driver.stop.assert_not_awaited()
        await survivor.close()
        self.driver.stop.assert_awaited_once()

    async def test_cancellation_during_browser_launch_releases_driver(self):
        entered = asyncio.Event()
        async def wait_forever(**kwargs):
            entered.set()
            await asyncio.Event().wait()
        self.driver.chromium.launch.side_effect = wait_forever
        task = asyncio.create_task(client.launch_async())
        await entered.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.driver.stop.assert_awaited_once()

    async def test_other_event_loop_cannot_close(self):
        browser = await client.launch_async()
        errors = []
        def close_in_other_loop():
            try:
                asyncio.run(browser.close())
            except RuntimeError as exc:
                errors.append(str(exc))
        thread = threading.Thread(target=close_in_other_loop)
        thread.start()
        thread.join()
        self.assertEqual(len(errors), 1)
        self.driver.stop.assert_not_awaited()
        await browser.close()
        self.driver.stop.assert_awaited_once()
