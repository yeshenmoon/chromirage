import asyncio
import os
import sys
import threading
import time
import unittest

import local_chromium as client


class _FakeProcess:
    def __init__(self, pid: int):
        self.pid = pid


class _FakeBrowser:
    def __init__(self, pid: int = 0):
        self.closed = False
        self._proc = _FakeProcess(pid) if pid else None

    def process(self):
        return self._proc

    def close(self):
        self.closed = True


class _FakeAsyncBrowser:
    def __init__(self, pid: int = 0):
        self.closed = False
        self._proc = _FakeProcess(pid) if pid else None

    def process(self):
        return self._proc

    async def close(self):
        self.closed = True


class BrowserPoolTests(unittest.TestCase):
    def test_get_process_tree_rss_mb_on_linux(self):
        if not sys.platform.startswith("linux"):
            self.skipTest("Linux /proc only")
        rss = client.get_process_tree_rss_mb(os.getpid())
        self.assertIsNotNone(rss)
        self.assertGreater(rss, 0)

    def test_sync_pool_concurrency_and_watchdog(self):
        active_now = 0
        peak = 0
        lock = threading.Lock()
        pool = client.BrowserPool(
            max_concurrent=2,
            launcher=lambda **kw: _FakeBrowser(),
        )

        def worker():
            nonlocal active_now, peak
            with pool.acquire():
                with lock:
                    active_now += 1
                    peak = max(peak, active_now)
                time.sleep(0.04)
                with lock:
                    active_now -= 1

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(peak, 2)
        self.assertEqual(pool.stats()["active"], 0)
        self.assertEqual(pool.stats()["total_launched"], 4)
        pool.close()

        # Watchdog memory limit
        events = []
        fake = _FakeBrowser(pid=999998)
        wd_pool = client.BrowserPool(
            max_concurrent=2,
            max_memory_mb=400,
            check_interval_s=60,
            launcher=lambda **kw: fake,
            measure_rss_mb=lambda pid: 650.0,
            on_memory_exceeded=lambda ev: events.append(ev),
        )
        with wd_pool.acquire():
            wd_pool.run_watchdog_tick()
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["rss_mb"], 650.0)
            self.assertTrue(fake.closed)
            self.assertEqual(wd_pool.stats()["memory_kills"], 1)
        wd_pool.close()

    def test_async_pool_concurrency_and_watchdog(self):
        async def scenario():
            active_now = 0
            peak = 0
            pool = client.AsyncBrowserPool(
                max_concurrent=2,
                launcher=self._make_async_launcher,
            )

            async def worker():
                nonlocal active_now, peak
                async with pool.acquire():
                    active_now += 1
                    peak = max(peak, active_now)
                    await asyncio.sleep(0.03)
                    active_now -= 1

            await asyncio.gather(*(worker() for _ in range(4)))
            self.assertEqual(peak, 2)
            self.assertEqual(pool.stats()["total_launched"], 4)
            await pool.aclose()

            events = []
            fake = _FakeAsyncBrowser(pid=999997)

            async def single_launcher(**kw):
                return fake

            wd_pool = client.AsyncBrowserPool(
                max_concurrent=1,
                max_memory_mb=256,
                check_interval_s=60,
                launcher=single_launcher,
                measure_rss_mb=lambda pid: 512.0,
                on_memory_exceeded=lambda ev: events.append(ev),
            )
            async with wd_pool.acquire():
                await wd_pool.run_watchdog_tick()
                self.assertEqual(len(events), 1)
                self.assertTrue(fake.closed)
                self.assertEqual(wd_pool.stats()["memory_kills"], 1)
            await wd_pool.aclose()

        asyncio.run(scenario())

    async def _make_async_launcher(self, **kw):
        return _FakeAsyncBrowser()

    def test_sync_pool_close_during_launch_closes_browser(self):
        gate = threading.Event()
        browser = _FakeBrowser()

        def launcher(**kw):
            gate.wait(5)
            return browser

        pool = client.BrowserPool(max_concurrent=1, launcher=launcher)
        outcome = {}

        def worker():
            try:
                with pool.acquire():
                    outcome["ok"] = True
            except RuntimeError as exc:
                outcome["err"] = str(exc)

        thread = threading.Thread(target=worker)
        thread.start()
        time.sleep(0.05)  # acquire is now blocked inside the launcher
        pool.close()
        gate.set()
        thread.join(5)
        self.assertIn("closed", outcome.get("err", ""))
        self.assertTrue(browser.closed)
        self.assertEqual(pool.stats()["active"], 0)
        self.assertEqual(pool.stats()["total_launched"], 0)

    def test_async_pool_close_during_launch_closes_browser(self):
        async def scenario():
            gate = asyncio.Event()
            browser = _FakeAsyncBrowser()

            async def launcher(**kw):
                await gate.wait()
                return browser

            pool = client.AsyncBrowserPool(max_concurrent=1, launcher=launcher)

            async def worker():
                async with pool.acquire():
                    return "ok"

            task = asyncio.create_task(worker())
            await asyncio.sleep(0.05)
            await pool.aclose()
            gate.set()
            with self.assertRaises(RuntimeError):
                await task
            self.assertTrue(browser.closed)
            self.assertEqual(pool.stats()["active"], 0)
            self.assertEqual(pool.stats()["total_launched"], 0)

        asyncio.run(scenario())
