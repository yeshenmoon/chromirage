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


class AutoSizingTests(unittest.TestCase):
    """Concurrency sized from free memory, mirroring the JS SDK.

    Sizes are measured on Muse's configuration: Linux x86_64 / Node v24 / Debian 12 /
    chromium-1255, where one page held ~1005 MiB and four concurrent browsers averaged
    1030 MiB each (total 4119 MiB). The 1100 MiB default budget sits above that mean.
    (The same build measured ~642 MiB on macOS arm64 / Node v26 -- the outlier, and the
    reason these defaults must not be derived from a desktop measurement.) These assert
    the arithmetic against injected memory readings so they run offline and identically
    on every platform (repo rule: no network, no browser).
    """

    LINUX_2G = dict(platform="linux", read_linux_meminfo=lambda: "MemTotal: 4194304 kB\nMemAvailable: 2097152 kB\n")
    LINUX_4G = dict(platform="linux", read_linux_meminfo=lambda: "MemAvailable: 4194304 kB\n")
    LINUX_8G = dict(platform="linux", read_linux_meminfo=lambda: "MemAvailable: 8388608 kB\n")
    LINUX_512M = dict(platform="linux", read_linux_meminfo=lambda: "MemAvailable: 524288 kB\n")

    def test_derives_concurrency_from_memavailable(self):
        # (2048 MiB - 512 reserve) / 1100 MiB per browser = 1
        self.assertEqual(client.recommend_max_concurrent(**self.LINUX_2G), 1)
        # (8192 - 512) / 1100 = 6
        self.assertEqual(client.recommend_max_concurrent(**self.LINUX_8G), 6)
        # (512 - 512) / 1100 = 0, clamped to floor
        self.assertEqual(client.recommend_max_concurrent(**self.LINUX_512M), 1)

    def test_keeps_a_small_cloud_box_inside_its_real_budget(self):
        # The regression that motivated this: sizing a Linux box from the ~642 MiB macOS
        # figure asked for 5 browsers on a 4 GB machine (5 * 1030 MiB = 5150 MiB) and OOMed
        # it. With the Linux-measured budget a 4 GB box gets 3, which fits.
        self.assertEqual(client.recommend_max_concurrent(**self.LINUX_4G), 3)
        self.assertEqual(client.recommend_max_concurrent(**self.LINUX_2G), 1)
        self.assertLess(3 * 1030, 4096 - 512)

    def test_never_sizes_a_cloud_box_past_its_real_measured_cost(self):
        """REQUIREMENT, not an implementation detail.

        If this fails, the per-browser budget no longer matches the Linux x86_64
        measurement in docs/verification/BROWSER-MEMORY.md. Do NOT "fix" this test to
        match a new default: a smaller budget re-opens the OOM failure, because it
        inflates the concurrency allowed on a small box past what the machine can
        actually hold.

        Measured (Linux x86_64 / Node v24 / Debian 12 / chromium-1255): one browser,
        one page = ~1005 MiB; four concurrent = mean 1030 MiB. The macOS figure
        (~642 MiB) is the outlier and must not be used here.
        """
        measured_mean_mb = 1030
        for box_mb in (2048, 4096, 8192):
            n = client.recommend_max_concurrent(
                platform="linux",
                read_linux_meminfo=lambda mb=box_mb: f"MemAvailable: {mb * 1024} kB\n",
            )
            projected = n * measured_mean_mb
            self.assertLessEqual(
                projected,
                box_mb - 512,
                f"a {box_mb} MiB box was allowed {n} browsers = {projected} MiB, "
                "which does not fit after the 512 MiB OS reserve",
            )
        # And the specific case that blew up: a 4 GiB box must not get 5.
        self.assertLess(client.recommend_max_concurrent(**self.LINUX_4G), 5)

    def test_honours_per_browser_cost_and_reserve(self):
        self.assertEqual(client.recommend_max_concurrent(memory_mb_per_browser=240, **self.LINUX_2G), 6)
        self.assertEqual(client.recommend_max_concurrent(reserve_mb=1536, **self.LINUX_2G), 1)

    def test_falls_back_to_two_when_memory_unreadable(self):
        def boom():
            raise OSError("no /proc")

        self.assertEqual(client.recommend_max_concurrent(platform="linux", read_linux_meminfo=boom), 2)

    def test_darwin_sums_vm_stat_pages_not_freemem(self):
        # os.freemem() reports ~1.1 GiB on a 24 GiB Mac because cache counts as used;
        # sizing on it would recommend 1 browser on a desktop. vm_stat sees the
        # reclaimable pages, so the same machine sizes far higher.
        vm_stat = "\n".join(
            [
                "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
                "Pages free:                              100000.",
                "Pages active:                            200000.",
                "Pages inactive:                          150000.",
                "Pages speculative:                        20000.",
                "Pages purgeable:                          10000.",
                "Pages wired down:                        100000.",
            ]
        )
        # (100000+150000+20000+10000) = 280000 pages * 16384 B = 4375 MiB
        mib = client.available_memory_mb(platform="darwin", read_darwin_vm_stat=lambda: vm_stat)
        self.assertAlmostEqual(mib, 4375, delta=2)
        self.assertEqual(
            client.recommend_max_concurrent(platform="darwin", read_darwin_vm_stat=lambda: vm_stat), 3
        )

    def test_reads_memavailable_ahead_of_memfree(self):
        info = "MemFree: 102400 kB\nMemAvailable: 2097152 kB\n"
        self.assertEqual(client.available_memory_mb(platform="linux", read_linux_meminfo=lambda: info), 2048)

    def test_pool_accepts_auto_and_rejects_bad_forms(self):
        pool = client.BrowserPool(launcher=lambda **kw: _FakeBrowser(), max_concurrent="auto", max_memory_mb=None)
        self.assertIsInstance(pool._max_concurrent, int)
        self.assertGreaterEqual(pool._max_concurrent, 1)
        with self.assertRaises(TypeError):
            client.BrowserPool(launcher=lambda **kw: _FakeBrowser(), max_concurrent=0)
        with self.assertRaises(TypeError):
            client.BrowserPool(launcher=lambda **kw: _FakeBrowser(), max_concurrent="many")

    def test_async_pool_accepts_auto(self):
        pool = client.AsyncBrowserPool(launcher=lambda **kw: _FakeAsyncBrowser(), max_concurrent="auto", max_memory_mb=None)
        self.assertIsInstance(pool._max_concurrent, int)
        self.assertGreaterEqual(pool._max_concurrent, 1)
        with self.assertRaises(TypeError):
            client.AsyncBrowserPool(launcher=lambda **kw: _FakeAsyncBrowser(), max_concurrent=0)
