"""Bounded concurrency pools, per-browser RSS watchdog, and orphan process cleanup."""

from __future__ import annotations

import asyncio
import atexit
import os
import re
import signal
import sys
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from typing import Any, Callable


def _read_proc_snapshot() -> tuple[dict[int, list[int]], dict[int, int]] | None:
    if not sys.platform.startswith("linux"):
        return None
    children: dict[int, list[int]] = {}
    rss_kb: dict[int, int] = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return None
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        try:
            with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="ignore") as f:
                status = f.read()
        except OSError:
            continue
        ppid_m = re.search(r"^PPid:\s+(\d+)", status, re.M)
        rss_m = re.search(r"^VmRSS:\s+(\d+)\s+kB", status, re.M)
        ppid = int(ppid_m.group(1)) if ppid_m else 0
        rss = int(rss_m.group(1)) if rss_m else 0
        rss_kb[pid] = rss
        children.setdefault(ppid, []).append(pid)
    return children, rss_kb


def _collect_tree_pids(root_pid: int, snapshot: tuple[dict[int, list[int]], dict[int, int]] | None) -> list[int]:
    if snapshot is None:
        return []
    children, rss_kb = snapshot
    if root_pid not in rss_kb:
        return []
    ordered: list[int] = []
    queue = [root_pid]
    seen = {root_pid}
    while queue:
        pid = queue.pop(0)
        ordered.append(pid)
        for child in children.get(pid, ()):
            if child not in seen:
                seen.add(child)
                queue.append(child)
    return ordered


def get_process_tree_rss_mb(root_pid: int | None) -> float | None:
    """Return total resident set size (MiB) of `root_pid` and its Linux descendants."""
    if not isinstance(root_pid, int) or root_pid <= 0:
        return None
    snap = _read_proc_snapshot()
    if snap is None or root_pid not in snap[1]:
        return None
    pids = _collect_tree_pids(root_pid, snap)
    total_kb = sum(snap[1].get(pid, 0) for pid in pids)
    return round(total_kb / 1024.0, 2)


def kill_process_tree(root_pid: int | None, *, force: bool = False) -> int:
    """Terminate `root_pid` and all Linux descendants (children first)."""
    if not isinstance(root_pid, int) or root_pid <= 0:
        return 0
    snap = _read_proc_snapshot()
    pids = list(reversed(_collect_tree_pids(root_pid, snap))) if snap and root_pid in snap[1] else [root_pid]
    sig = signal.SIGKILL if force else signal.SIGTERM
    signaled = 0
    for pid in pids:
        try:
            os.kill(pid, sig)
            signaled += 1
        except OSError:
            pass
    return signaled


def _extract_browser_pid_sync(browser: Any) -> int | None:
    for attr in ("process", "_process"):
        val = getattr(browser, attr, None)
        proc = val() if callable(val) else val
        pid = getattr(proc, "pid", None)
        if isinstance(pid, int) and pid > 0:
            return pid
    new_cdp = getattr(browser, "new_browser_cdp_session", None)
    if callable(new_cdp):
        cdp = None
        try:
            cdp = new_cdp()
            info = cdp.send("SystemInfo.getProcessInfo")
            for item in info.get("processInfo", ()):
                if item.get("type") == "browser" and isinstance(item.get("id"), int) and item["id"] > 0:
                    return item["id"]
        except Exception:
            return None
        finally:
            if cdp is not None:
                try:
                    cdp.detach()
                except Exception:
                    pass
    return None


async def _extract_browser_pid_async(browser: Any) -> int | None:
    for attr in ("process", "_process"):
        val = getattr(browser, attr, None)
        proc = val() if callable(val) else val
        pid = getattr(proc, "pid", None)
        if isinstance(pid, int) and pid > 0:
            return pid
    new_cdp = getattr(browser, "new_browser_cdp_session", None)
    if callable(new_cdp):
        cdp = None
        try:
            cdp = await new_cdp()
            info = await cdp.send("SystemInfo.getProcessInfo")
            for item in info.get("processInfo", ()):
                if item.get("type") == "browser" and isinstance(item.get("id"), int) and item["id"] > 0:
                    return item["id"]
        except Exception:
            return None
        finally:
            if cdp is not None:
                try:
                    await cdp.detach()
                except Exception:
                    pass
    return None


def available_memory_mb(
    *,
    platform: str | None = None,
    read_linux_meminfo: Callable[[], str] | None = None,
    read_darwin_vm_stat: Callable[[], str] | None = None,
    freemem_mb: Callable[[], float] | None = None,
) -> float | None:
    """Memory available to new processes in MiB, or None when it cannot be read.

    Linux reports ``MemAvailable`` (already accounts for reclaimable page cache),
    which is what the OOM killer effectively has to work with -- and Linux is where
    Muse runs.

    ``os.freemem()`` is deliberately not used for sizing on macOS: it counts only
    untouched pages and reports ~1.1 GiB free on a 24 GiB machine whose real headroom
    is far larger, so sizing on it would recommend 1 browser on a desktop. macOS gets
    ``vm_stat`` instead, summing free + inactive + speculative + purgeable.

    All readers are injectable so the arithmetic is testable offline on any platform.
    """
    plat = platform if platform is not None else sys.platform

    def _read_vm_stat() -> str:
        if read_darwin_vm_stat is not None:
            return read_darwin_vm_stat()
        import subprocess

        return subprocess.run(["vm_stat"], capture_output=True, text=True, check=True).stdout

    def _read_meminfo() -> str:
        if read_linux_meminfo is not None:
            return read_linux_meminfo()
        with open("/proc/meminfo", encoding="utf-8") as handle:
            return handle.read()

    if plat.startswith("linux"):
        try:
            info = _read_meminfo()
        except OSError:
            return None
        match = re.search(r"^MemAvailable:\s+(\d+)\s*kB", info, re.MULTILINE)
        if match:
            return int(match.group(1)) / 1024
        match = re.search(r"^MemFree:\s+(\d+)\s*kB", info, re.MULTILINE)
        if match:
            return int(match.group(1)) / 1024
        return None

    if plat == "darwin":
        try:
            vm_stat = _read_vm_stat()
        except Exception:
            return None
        page_size = re.search(r"page size of (\d+) bytes", vm_stat)
        page_bytes = int(page_size.group(1)) if page_size else 4096
        pages = 0
        for line in vm_stat.splitlines():
            if not re.match(r"^(Pages free|Pages inactive|Pages speculative|Pages purgeable):", line):
                continue
            count = re.search(r"(\d+)\s*\.\s*$", line.strip())
            if count:
                pages += int(count.group(1))
        return pages * page_bytes / 1024 / 1024 if pages else None

    try:
        if freemem_mb is not None:
            return float(freemem_mb())
        return float(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_AVPHYS_PAGES")) / 1024 / 1024
    except Exception:
        return None


def recommend_max_concurrent(
    *,
    memory_mb_per_browser: float = 1100.0,
    reserve_mb: float = 512.0,
    cap: int = 8,
    floor: int = 1,
    platform: str | None = None,
    read_linux_meminfo: Callable[[], str] | None = None,
    read_darwin_vm_stat: Callable[[], str] | None = None,
    freemem_mb: Callable[[], float] | None = None,
) -> int:
    """How many browsers fit in RAM right now, clamped to ``floor``..``cap``.

    Sizing is driven by the *target* machine. Two numbers are involved:

    - How much RAM is free: read live at call time (Linux ``MemAvailable``, macOS
      ``vm_stat``), so this always reflects whatever host Muse actually runs on.
    - How much a browser costs: the ``memory_mb_per_browser`` default of 1100 MiB.

    That cost is **measured on Muse's configuration**, which is what matters here:
    Linux x86_64, Node v24, Debian 12, chromium-1255. One page held **~1005 MiB** of
    process-tree RSS (1004.3 / 1008.8 across two runs), four concurrent browsers
    averaged **1030 MiB** each (1026-1032, total 4119 MiB), and a second page in the
    same browser added ~378 MiB (two pages: ~1383 MiB). Launch took 1.6-1.7s there.

    The same build measured much lower on macOS arm64 / Node v26.13.1 -- ~642 MiB for
    one page, 2541 MiB for four. Those numbers are the outlier and must not be used to
    size a Linux cloud box: doing so would request 5 browsers on a 4 GB machine and
    take it down with the OOM killer. 1100 leaves margin above the 1030 MiB measured.

    Caveat on provenance: the Linux figures come from x86_64 binaries running under
    Rosetta 2 translation on an aarch64 VM, the closest available to Muse's native
    x86_64 host. Native hardware may differ somewhat; re-measure on Muse if you need
    an exact budget rather than a safe ceiling.
    """
    for name, value in (
        ("memory_mb_per_browser", memory_mb_per_browser),
        ("reserve_mb", reserve_mb),
        ("cap", cap),
        ("floor", floor),
    ):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not value > 0:
            raise TypeError(f"recommend_max_concurrent: {name} must be a positive number")
    if floor > cap:
        raise TypeError("recommend_max_concurrent: floor must be <= cap")

    avail = available_memory_mb(
        platform=platform,
        read_linux_meminfo=read_linux_meminfo,
        read_darwin_vm_stat=read_darwin_vm_stat,
        freemem_mb=freemem_mb,
    )
    if avail is None:
        return min(cap, max(floor, 2))
    usable = avail - reserve_mb
    fit = int(usable // memory_mb_per_browser)
    return min(cap, max(floor, fit))


class BrowserPool:
    """Thread-safe bounded concurrency pool with optional RSS watchdog and orphan cleanup."""

    def __init__(
        self,
        *,
        launcher: Callable[..., Any],
        max_concurrent: int | str = 4,
        max_memory_mb: float | None = None,
        check_interval_s: float = 5.0,
        close_on_memory_exceeded: bool = True,
        on_memory_exceeded: Callable[[dict[str, Any]], Any] | None = None,
        launch_options: dict[str, Any] | None = None,
        measure_rss_mb: Callable[[int], float | None] = get_process_tree_rss_mb,
    ):
        # "auto" sizes concurrency from free RAM. Cloud VMs are small: the fixed
        # default of 4 browsers measured 2541 MiB, which OOMs a 2 GB box.
        if max_concurrent == "auto":
            max_concurrent = recommend_max_concurrent()
        if isinstance(max_concurrent, bool) or not isinstance(max_concurrent, int) or max_concurrent < 1:
            raise TypeError('max_concurrent must be an integer >= 1, or "auto"')
        if max_memory_mb is not None and (
            isinstance(max_memory_mb, bool) or not isinstance(max_memory_mb, (int, float)) or max_memory_mb <= 0
        ):
            raise TypeError("max_memory_mb must be a positive number or None")
        if not isinstance(check_interval_s, (int, float)) or check_interval_s < 0.05:
            raise TypeError("check_interval_s must be >= 0.05")
        if on_memory_exceeded is not None and not callable(on_memory_exceeded):
            raise TypeError("on_memory_exceeded must be callable")

        self._launcher = launcher
        self._max_concurrent = max_concurrent
        self._max_memory_mb = max_memory_mb
        self._check_interval_s = float(check_interval_s)
        self._close_on_memory_exceeded = bool(close_on_memory_exceeded)
        self._on_memory_exceeded = on_memory_exceeded
        self._launch_options = dict(launch_options or {})
        self._measure_rss_mb = measure_rss_mb

        self._sem = threading.BoundedSemaphore(max_concurrent)
        self._lock = threading.Lock()
        self._active: dict[int, dict[str, Any]] = {}
        self._closed = False
        self._total_launched = 0
        self._memory_kills = 0
        self._orphan_reaps = 0
        self._stop_event = threading.Event()
        self._watchdog_thread: threading.Thread | None = None

        atexit.register(self._cleanup_orphans_sync)

        if self._max_memory_mb is not None:
            self._watchdog_thread = threading.Thread(
                target=self._watchdog_loop,
                name="local-chromium-watchdog",
                daemon=True,
            )
            self._watchdog_thread.start()

    def _cleanup_orphans_sync(self) -> None:
        with self._lock:
            entries = list(self._active.values())
        for entry in entries:
            pid = entry.get("pid")
            if pid:
                kill_process_tree(pid, force=True)

    def _watchdog_loop(self) -> None:
        while not self._stop_event.wait(self._check_interval_s):
            self.run_watchdog_tick()

    def run_watchdog_tick(self) -> None:
        if self._closed or self._max_memory_mb is None:
            return
        with self._lock:
            entries = list(self._active.items())
        for key, entry in entries:
            pid = entry.get("pid")
            if not pid or entry.get("closing"):
                continue
            rss_mb = self._measure_rss_mb(pid)
            if rss_mb is None:
                continue
            if rss_mb > self._max_memory_mb:
                entry["closing"] = True
                with self._lock:
                    self._memory_kills += 1
                event = {
                    "pid": pid,
                    "rss_mb": rss_mb,
                    "max_memory_mb": self._max_memory_mb,
                    "browser": entry["browser"],
                }
                if self._on_memory_exceeded is not None:
                    try:
                        self._on_memory_exceeded(event)
                    except Exception:
                        pass
                else:
                    sys.stderr.write(
                        f"[local-chromium watchdog] Browser PID {pid} RSS {rss_mb} MiB exceeded limit "
                        f"{self._max_memory_mb} MiB{'; closing' if self._close_on_memory_exceeded else ''}\n"
                    )
                if self._close_on_memory_exceeded:
                    try:
                        entry["browser"].close()
                    except Exception:
                        pass
                    finally:
                        reaped = kill_process_tree(pid, force=True)
                        with self._lock:
                            self._orphan_reaps += reaped

    @contextmanager
    def acquire(self, **overrides: Any):
        if self._closed:
            raise RuntimeError("BrowserPool is closed")
        self._sem.acquire()
        if self._closed:
            self._sem.release()
            raise RuntimeError("BrowserPool is closed")
        opts = {**self._launch_options, **overrides}
        try:
            browser = self._launcher(**opts)
        except Exception:
            self._sem.release()
            raise
        pid = _extract_browser_pid_sync(browser)
        key = id(browser)
        with self._lock:
            self._total_launched += 1
            self._active[key] = {"browser": browser, "pid": pid, "closing": False}
        try:
            yield browser
        finally:
            with self._lock:
                entry = self._active.pop(key, None)
            try:
                browser.close()
            except Exception:
                pass
            if entry and entry.get("pid"):
                reaped = kill_process_tree(entry["pid"], force=False)
                if reaped:
                    with self._lock:
                        self._orphan_reaps += reaped
            self._sem.release()

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "max_concurrent": self._max_concurrent,
                "max_memory_mb": self._max_memory_mb,
                "active": len(self._active),
                "total_launched": self._total_launched,
                "memory_kills": self._memory_kills,
                "orphan_reaps": self._orphan_reaps,
                "closed": self._closed,
            }

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._stop_event.set()
        atexit.unregister(self._cleanup_orphans_sync)
        with self._lock:
            entries = list(self._active.values())
            self._active.clear()
        for entry in entries:
            try:
                entry["browser"].close()
            except Exception:
                pass
            if entry.get("pid"):
                kill_process_tree(entry["pid"], force=True)


class AsyncBrowserPool:
    """Asyncio bounded concurrency pool with optional RSS watchdog and orphan cleanup."""

    def __init__(
        self,
        *,
        launcher: Callable[..., Any],
        max_concurrent: int | str = 4,
        max_memory_mb: float | None = None,
        check_interval_s: float = 5.0,
        close_on_memory_exceeded: bool = True,
        on_memory_exceeded: Callable[[dict[str, Any]], Any] | None = None,
        launch_options: dict[str, Any] | None = None,
        measure_rss_mb: Callable[[int], float | None] = get_process_tree_rss_mb,
    ):
        # "auto" sizes concurrency from free RAM. Cloud VMs are small: the fixed
        # default of 4 browsers measured 2541 MiB, which OOMs a 2 GB box.
        if max_concurrent == "auto":
            max_concurrent = recommend_max_concurrent()
        if isinstance(max_concurrent, bool) or not isinstance(max_concurrent, int) or max_concurrent < 1:
            raise TypeError('max_concurrent must be an integer >= 1, or "auto"')
        if max_memory_mb is not None and (
            isinstance(max_memory_mb, bool) or not isinstance(max_memory_mb, (int, float)) or max_memory_mb <= 0
        ):
            raise TypeError("max_memory_mb must be a positive number or None")
        if not isinstance(check_interval_s, (int, float)) or check_interval_s < 0.05:
            raise TypeError("check_interval_s must be >= 0.05")
        if on_memory_exceeded is not None and not callable(on_memory_exceeded):
            raise TypeError("on_memory_exceeded must be callable")

        self._launcher = launcher
        self._max_concurrent = max_concurrent
        self._max_memory_mb = max_memory_mb
        self._check_interval_s = float(check_interval_s)
        self._close_on_memory_exceeded = bool(close_on_memory_exceeded)
        self._on_memory_exceeded = on_memory_exceeded
        self._launch_options = dict(launch_options or {})
        self._measure_rss_mb = measure_rss_mb

        self._sem = asyncio.Semaphore(max_concurrent)
        self._active: dict[int, dict[str, Any]] = {}
        self._closed = False
        self._total_launched = 0
        self._memory_kills = 0
        self._orphan_reaps = 0
        self._watchdog_task: asyncio.Task[Any] | None = None

        atexit.register(self._cleanup_orphans_sync)

    def _cleanup_orphans_sync(self) -> None:
        for entry in list(self._active.values()):
            pid = entry.get("pid")
            if pid:
                kill_process_tree(pid, force=True)

    def _ensure_watchdog(self) -> None:
        if self._max_memory_mb is None or self._watchdog_task is not None or self._closed:
            return
        self._watchdog_task = asyncio.create_task(self._watchdog_loop())

    async def _watchdog_loop(self) -> None:
        try:
            while not self._closed:
                await asyncio.sleep(self._check_interval_s)
                await self.run_watchdog_tick()
        except asyncio.CancelledError:
            pass

    async def run_watchdog_tick(self) -> None:
        if self._closed or self._max_memory_mb is None:
            return
        for entry in list(self._active.values()):
            pid = entry.get("pid")
            if not pid or entry.get("closing"):
                continue
            rss_mb = self._measure_rss_mb(pid)
            if rss_mb is None:
                continue
            if rss_mb > self._max_memory_mb:
                entry["closing"] = True
                self._memory_kills += 1
                event = {
                    "pid": pid,
                    "rss_mb": rss_mb,
                    "max_memory_mb": self._max_memory_mb,
                    "browser": entry["browser"],
                }
                if self._on_memory_exceeded is not None:
                    try:
                        self._on_memory_exceeded(event)
                    except Exception:
                        pass
                else:
                    sys.stderr.write(
                        f"[local-chromium watchdog] Browser PID {pid} RSS {rss_mb} MiB exceeded limit "
                        f"{self._max_memory_mb} MiB{'; closing' if self._close_on_memory_exceeded else ''}\n"
                    )
                if self._close_on_memory_exceeded:
                    try:
                        await entry["browser"].close()
                    except Exception:
                        pass
                    finally:
                        self._orphan_reaps += kill_process_tree(pid, force=True)

    @asynccontextmanager
    async def acquire(self, **overrides: Any):
        if self._closed:
            raise RuntimeError("AsyncBrowserPool is closed")
        self._ensure_watchdog()
        await self._sem.acquire()
        if self._closed:
            self._sem.release()
            raise RuntimeError("AsyncBrowserPool is closed")
        opts = {**self._launch_options, **overrides}
        try:
            browser = await self._launcher(**opts)
        except Exception:
            self._sem.release()
            raise
        pid = await _extract_browser_pid_async(browser)
        key = id(browser)
        self._total_launched += 1
        self._active[key] = {"browser": browser, "pid": pid, "closing": False}
        try:
            yield browser
        finally:
            entry = self._active.pop(key, None)
            try:
                await browser.close()
            except Exception:
                pass
            if entry and entry.get("pid"):
                self._orphan_reaps += kill_process_tree(entry["pid"], force=False)
            self._sem.release()

    def stats(self) -> dict[str, Any]:
        return {
            "max_concurrent": self._max_concurrent,
            "max_memory_mb": self._max_memory_mb,
            "active": len(self._active),
            "total_launched": self._total_launched,
            "memory_kills": self._memory_kills,
            "orphan_reaps": self._orphan_reaps,
            "closed": self._closed,
        }

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        atexit.unregister(self._cleanup_orphans_sync)
        if self._watchdog_task is not None:
            self._watchdog_task.cancel()
            try:
                await self._watchdog_task
            except asyncio.CancelledError:
                pass
            self._watchdog_task = None
        entries = list(self._active.values())
        self._active.clear()
        for entry in entries:
            try:
                await entry["browser"].close()
            except Exception:
                pass
            if entry.get("pid"):
                kill_process_tree(entry["pid"], force=True)
