import json
import sqlite3
import tempfile
import unittest
import warnings
from pathlib import Path

import local_chromium as client
from local_chromium._profiles import ClearanceBindingWarning

UA = "Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0 Safari/537.36"


class _Ctx:
    def close(self):
        return None


def _write_store(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL)")
    conn.executemany("INSERT INTO cookies VALUES (?, ?, ?)", rows)
    conn.commit()
    conn.close()


def _names(path: Path):
    conn = sqlite3.connect(str(path))
    try:
        return [r[0] for r in conn.execute("SELECT name FROM cookies ORDER BY name")]
    finally:
        conn.close()


class ClearanceBindingTests(unittest.TestCase):
    def test_record_check_and_survives_metadata_rewrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = []

            def launcher(user_data_dir, **kwargs):
                seen.append(kwargs)
                return _Ctx()

            mgr = client.ProfileManager(tmp, sync_launcher=launcher)
            self.assertEqual(
                mgr.check_clearance_binding("ghost", exit_ip="1.2.3.4"),
                {"bound": False, "matches": False, "reason": "profile does not exist", "stored": None},
            )
            with self.assertRaises(FileNotFoundError):
                mgr.record_clearance_binding("ghost", exit_ip="1.2.3.4", user_agent=UA)
            mgr.ensure("acct")
            mgr.launch("acct").close()
            self.assertIsNone(mgr.get_clearance_binding("acct"))
            meta = json.loads(Path(tmp, "acct", "metadata.json").read_text())
            self.assertNotIn("clearance_binding", meta)
            with self.assertRaises(TypeError):
                mgr.record_clearance_binding("acct", exit_ip="", user_agent=UA)

            stored = mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)
            self.assertEqual(set(stored), {"exit_ip", "user_agent", "captured_at"})
            self.assertEqual(mgr.get_clearance_binding("acct"), stored)
            self.assertTrue(mgr.check_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)["matches"])
            moved = mgr.check_clearance_binding("acct", exit_ip="198.51.100.9", user_agent=UA)
            self.assertFalse(moved["matches"])
            self.assertIn("exit IP changed (recorded 203.0.113.7, current 198.51.100.9)", moved["reason"])
            self.assertIn("User-Agent changed", mgr.check_clearance_binding("acct", user_agent="Other/1.0")["reason"])
            self.assertIn("cannot compare", mgr.check_clearance_binding("acct")["reason"])

            mgr.ensure("acct", notes="n")
            mgr.launch("acct").close()
            self.assertEqual(mgr.get_clearance_binding("acct"), stored)
            mgr.clone("acct", "acct-copy")
            self.assertEqual(mgr.get_clearance_binding("acct-copy"), stored)
            self.assertTrue(all("on_exit_change" not in k and "exit_ip" not in k for k in seen))

    def test_purge_is_a_noop_without_profile_or_store_and_edits_only_clearance_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            mgr = client.ProfileManager(tmp)
            self.assertEqual(
                mgr.purge_clearance("missing"),
                {"profile": "missing", "exists": False, "purged": 0, "stores": [], "binding_cleared": False},
            )
            mgr.ensure("acct")
            mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)
            result = mgr.purge_clearance("acct")
            self.assertEqual((result["purged"], result["stores"]), (0, []))
            self.assertIsNone(mgr.get_clearance_binding("acct"))

            store = Path(tmp, "acct", "user-data", "Default", "Network", "Cookies")
            legacy = Path(tmp, "acct", "user-data", "Default", "Cookies")
            _write_store(store, [
                (".example.com", "cf_clearance", "a"), (".example.com", "__cf_bm", "b"),
                (".other.org", "cf_clearance", "c"), (".example.com", "session", "keep"),
            ])
            _write_store(legacy, [(".example.com", "cf_clearance", "old"), (".example.com", "pref", "keep")])
            mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)

            mgr.acquire_lock("acct")
            with self.assertRaises(client.ProfileLockedError):
                mgr.purge_clearance("acct")
            mgr.release_lock("acct")
            self.assertEqual(len(_names(store)), 4)

            result = mgr.purge_clearance("acct")
            self.assertEqual(result["purged"], 4)
            self.assertEqual([s["deleted"] for s in result["stores"]], [3, 1])
            self.assertTrue(result["binding_cleared"])
            self.assertEqual(_names(store), ["session"])
            self.assertEqual(_names(legacy), ["pref"])
            self.assertIsNone(mgr.get_clearance_binding("acct"))
            self.assertFalse(mgr.get("acct")["locked"])

    def test_launch_is_unchanged_by_default_and_acts_only_on_explicit_on_exit_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = []

            def launcher(user_data_dir, **kwargs):
                seen.append(kwargs)
                return _Ctx()

            mgr = client.ProfileManager(tmp, sync_launcher=launcher)
            mgr.ensure("acct")
            store = Path(tmp, "acct", "user-data", "Default", "Network", "Cookies")
            _write_store(store, [(".example.com", "cf_clearance", "a"), (".example.com", "session", "keep")])
            mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)

            with warnings.catch_warnings():
                warnings.simplefilter("error")
                ctx = mgr.launch("acct", headless=True, user_agent="Other/1.0")
                ctx.close()
                self.assertEqual(seen[-1], {"headless": True, "user_agent": "Other/1.0"})
                self.assertFalse(hasattr(ctx, "clearance_check"))
                mgr.launch("acct", on_exit_change="ignore", exit_ip="198.51.100.9").close()
                self.assertEqual(seen[-1], {})
                matching = mgr.launch("acct", on_exit_change="warn", exit_ip="203.0.113.7")
                matching.close()
                self.assertTrue(matching.clearance_check["matches"])
            self.assertEqual(_names(store), ["cf_clearance", "session"])

            with self.assertRaises(TypeError):
                mgr.launch("acct", on_exit_change="nuke")
            with self.assertRaises(TypeError):
                mgr.launch("acct", on_exit_change="warn")
            self.assertFalse(mgr.get("acct")["locked"])

            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                warned = mgr.launch("acct", on_exit_change="warn", exit_ip="198.51.100.9")
                warned.close()
            self.assertTrue(any(issubclass(w.category, ClearanceBindingWarning) for w in caught))
            self.assertEqual(seen[-1], {})
            self.assertEqual(_names(store), ["cf_clearance", "session"])
            self.assertIsNotNone(mgr.get_clearance_binding("acct"))

            purged = mgr.launch("acct", on_exit_change="purge", exit_ip="198.51.100.9")
            purged.close()
            self.assertEqual(purged.clearance_check["purge"]["purged"], 1)
            self.assertEqual(_names(store), ["session"])
            self.assertIsNone(mgr.get_clearance_binding("acct"))


if __name__ == "__main__":
    unittest.main()
