import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest

import local_chromium as client


class _FakeContext:
    def __init__(self, async_mode: bool = False) -> None:
        self.closed = False
        self._async = async_mode

    def close(self):
        if self._async:
            async def _coro():
                self.closed = True
            return _coro()
        self.closed = True
        return None


class ProfileManagerTests(unittest.TestCase):
    def test_ensure_lock_clone_and_delete(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                client.validate_profile_name("../bad")
            with self.assertRaises(ValueError):
                client.validate_profile_name("has space")

            calls = []

            def fake_launch(user_data_dir, **kwargs):
                calls.append((user_data_dir, kwargs))
                Path(user_data_dir, "state.dat").write_text("ok", encoding="utf-8")
                Path(user_data_dir, "SingletonLock").write_text("transient", encoding="utf-8")
                return _FakeContext()

            mgr = client.ProfileManager(tmp, sync_launcher=fake_launch)
            info = mgr.ensure("worker-us", region="US", notes="checkout", tags=["v1"])
            self.assertEqual(info["region"], "US")
            self.assertFalse(info["locked"])

            ctx = mgr.launch("worker-us", headless=True)
            self.assertEqual(calls[0][1]["region"], "US")
            self.assertTrue(mgr.get("worker-us")["locked"])

            with self.assertRaises(client.ProfileLockedError):
                mgr.launch("worker-us")
            with self.assertRaises(client.ProfileLockedError):
                mgr.delete("worker-us")
            with self.assertRaises(client.ProfileLockedError):
                mgr.clone("worker-us", "worker-us-2")

            ctx.close()
            self.assertFalse(mgr.get("worker-us")["locked"])
            self.assertIsNotNone(mgr.get("worker-us")["last_used_at"])

            cloned = mgr.clone("worker-us", "worker-us-2")
            self.assertEqual(cloned["cloned_from"], "worker-us")
            self.assertTrue((Path(cloned["user_data_dir"]) / "state.dat").exists())
            self.assertFalse((Path(cloned["user_data_dir"]) / "SingletonLock").exists())
            self.assertEqual([p["name"] for p in mgr.list()], ["worker-us", "worker-us-2"])
            self.assertTrue(mgr.delete("worker-us-2"))
            self.assertIsNone(mgr.get("worker-us-2"))

    def test_stale_lock_cleanup_and_async_launch(self):
        with tempfile.TemporaryDirectory() as tmp:
            async def fake_async_launch(user_data_dir, **kwargs):
                return _FakeContext(async_mode=True)

            mgr = client.ProfileManager(
                tmp,
                async_launcher=fake_async_launch,
                is_pid_alive=lambda pid: pid == os.getpid(),
            )
            info = mgr.ensure("dead-worker")
            (Path(info["base_dir"]) / "profile.lock").write_text(json.dumps({"pid": 999999}), encoding="utf-8")
            (Path(info["user_data_dir"]) / "SingletonLock").write_text("stale", encoding="utf-8")

            self.assertTrue(mgr.get("dead-worker")["stale"])
            cleaned = mgr.cleanup_stale_locks()
            self.assertEqual(cleaned, ["dead-worker"])
            self.assertFalse((Path(info["user_data_dir"]) / "SingletonLock").exists())

            async def _run():
                ctx = await mgr.launch_async("dead-worker")
                self.assertTrue(mgr.get("dead-worker")["locked"])
                await ctx.close()
                self.assertFalse(mgr.get("dead-worker")["locked"])

            asyncio.run(_run())
