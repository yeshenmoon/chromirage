import json
import tempfile
import unittest
from pathlib import Path

from local_chromium._fingerprint import (
    FINGERPRINT_VERSION,
    derive_fingerprint,
    fingerprint_file_path,
    load_fingerprint,
    resolve_fingerprint,
    resolve_fingerprint_option,
    seed_for_profile,
    summarize_fingerprint,
    user_agent_for,
    build_fingerprint_script,
)

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "fingerprints.json"


def _derive(options):
    return derive_fingerprint(
        seed=options["seed"],
        platform=options.get("platform"),
        locale=options.get("locale", "en-US"),
        accept_language=options.get("acceptLanguage"),
        user_agent=options.get("userAgent"),
        overrides=options.get("overrides"),
    )


class FingerprintParityTests(unittest.TestCase):
    def test_matches_the_javascript_fixture(self):
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(cases), 3)
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(_derive(case["options"]), case["fingerprint"])

    def test_is_deterministic_and_differs_across_seeds(self):
        first = _derive({"seed": "alpha", "platform": "darwin", "locale": "ja-JP"})
        second = _derive({"seed": "alpha", "platform": "darwin", "locale": "ja-JP"})
        other = _derive({"seed": "beta", "platform": "darwin", "locale": "ja-JP"})
        self.assertEqual(first, second)
        self.assertNotEqual(first["canvasSeed"], other["canvasSeed"])
        self.assertNotEqual(first["audioSeed"], other["audioSeed"])
        self.assertEqual(first["version"], FINGERPRINT_VERSION)
        self.assertLessEqual(first["screen"]["availHeight"], first["screen"]["height"])
        self.assertTrue(first["speechVoices"])
        self.assertTrue(first["webgl"]["renderer"].startswith("ANGLE"))


class FingerprintOptionTests(unittest.TestCase):
    def test_validation(self):
        self.assertIsNone(resolve_fingerprint_option(None))
        self.assertIsNone(resolve_fingerprint_option(False))
        self.assertEqual(resolve_fingerprint_option(True)["seed"], None)
        self.assertEqual(resolve_fingerprint_option("abc")["seed"], "abc")
        configured = resolve_fingerprint_option(
            {"seed": "s", "platform": "Windows", "hardwareConcurrency": 12, "deviceMemory": 16, "fonts": ["Arial"]}
        )
        self.assertEqual(configured["platform"], "win32")
        self.assertEqual(configured["overrides"]["hardwareConcurrency"], 12)
        with self.assertRaisesRegex(TypeError, "non-empty string"):
            resolve_fingerprint_option("  ")
        with self.assertRaisesRegex(TypeError, "platform must be one of"):
            resolve_fingerprint_option({"platform": "beos"})
        with self.assertRaisesRegex(TypeError, "between 1 and 64"):
            resolve_fingerprint_option({"hardwareConcurrency": 0})
        with self.assertRaisesRegex(TypeError, "deviceMemory must be"):
            resolve_fingerprint_option({"deviceMemory": 3})
        with self.assertRaisesRegex(TypeError, "non-empty array"):
            resolve_fingerprint_option({"fonts": []})
        with self.assertRaisesRegex(TypeError, 'unsupported option "nope"'):
            resolve_fingerprint_option({"nope": 1})

    def test_seed_and_ua_helpers(self):
        self.assertEqual(seed_for_profile("/tmp/profile-a"), seed_for_profile("/tmp/profile-a"))
        self.assertNotEqual(seed_for_profile("/tmp/profile-a"), seed_for_profile("/tmp/profile-b"))
        self.assertEqual(seed_for_profile("/tmp/profile-a", "explicit"), "explicit")
        self.assertIn("Windows NT", user_agent_for(platform="win32"))


class FingerprintPersistenceTests(unittest.TestCase):
    def test_persists_and_reuses_one_identity(self):
        option = resolve_fingerprint_option(True)
        with tempfile.TemporaryDirectory() as directory:
            first = resolve_fingerprint(user_data_dir=directory, option=option, platform="darwin", locale="de-DE")
            self.assertFalse(first["reused"])
            self.assertTrue(Path(fingerprint_file_path(directory)).exists())
            second = resolve_fingerprint(user_data_dir=directory, option=option, platform="darwin", locale="de-DE")
            self.assertTrue(second["reused"])
            self.assertEqual(second["fingerprint"]["canvasSeed"], first["fingerprint"]["canvasSeed"])
            self.assertEqual(load_fingerprint(directory, "other-seed"), None)

            summary = summarize_fingerprint(first["fingerprint"])
            self.assertEqual(summary["seed"], first["seed"])
            self.assertEqual(summary["fontCount"], len(summary["fonts"]))

            script = build_fingerprint_script(first["fingerprint"])
            self.assertIn("[native code]", script)
            self.assertIn('"canvasSeed"', script)

    def test_geoip_priority_and_auto_geoip_under_proxy(self):
        import http.server
        import threading
        from unittest.mock import patch

        import local_chromium as client

        client.clear_geoip_cache()
        anchorage_seed = None
        for i in range(200):
            candidate = f"py-anchorage-{i}"
            if derive_fingerprint(seed=candidate, platform="linux", locale="en-US")["timezoneId"] == "America/Anchorage":
                anchorage_seed = candidate
                break
        self.assertIsNotNone(anchorage_seed)

        # Passing timezone_id overrides seed-random America/Anchorage while preserving downstream seed outputs.
        overridden = derive_fingerprint(seed=anchorage_seed, platform="linux", locale="en-US", timezone_id="America/New_York")
        self.assertEqual(overridden["timezoneId"], "America/New_York")

        class GeoHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                body = json.dumps({
                    "ip": "198.51.100.77",
                    "country_code": "US",
                    "timezone": "America/New_York",
                    "latitude": 40.7128,
                    "longitude": -74.006,
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), GeoHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with patch.object(client, "sync_playwright") as factory:
                driver = factory.return_value.start.return_value
                with client.launch_context(
                    proxy=None,
                    fingerprint=anchorage_seed,
                    geoip={"endpoint": f"http://127.0.0.1:{port}/geo", "timeout_ms": 2000},
                ) as ctx:
                    ctx_kw = driver.chromium.launch.return_value.new_context.call_args.kwargs
                    self.assertEqual(ctx_kw["timezone_id"], "America/New_York")
                    self.assertEqual(ctx_kw["locale"], "en-US")
                    self.assertEqual(ctx.fingerprint_info()["timezoneId"], "America/New_York")
                    self.assertEqual(ctx.fingerprint_info()["locale"], "en-US")

                # Explicit region beats auto-geoip.
                with client.launch_context(
                    proxy="http://127.0.0.1:1",
                    proxy_health_check=False,
                    fingerprint=anchorage_seed,
                    region="DE",
                ) as ctx_region:
                    self.assertIsNone(ctx_region.exit_geo())
                    self.assertEqual(ctx_region.fingerprint_info()["timezoneId"], "Europe/Berlin")

                # Explicit geoip=False disables auto-geoip.
                with client.launch_context(
                    proxy="http://127.0.0.1:1",
                    proxy_health_check=False,
                    fingerprint=anchorage_seed,
                    geoip=False,
                ) as ctx_off:
                    self.assertIsNone(ctx_off.exit_geo())

                # Fingerprint on + proxy active + region omitted auto-enables geoip.
                with client.launch_context(
                    proxy="http://127.0.0.1:1",
                    proxy_health_check=False,
                    fingerprint=anchorage_seed,
                ) as ctx_auto:
                    self.assertIsNotNone(ctx_auto.exit_geo())
                    self.assertEqual(ctx_auto.exit_geo()["source"], "unavailable")

                # Fingerprint off keeps 1.1 behavior (no auto-geoip).
                with client.launch_context(
                    proxy="http://127.0.0.1:1",
                    proxy_health_check=False,
                ) as ctx_plain:
                    self.assertIsNone(ctx_plain.exit_geo())
        finally:
            srv.shutdown()
            srv.server_close()
            client.clear_geoip_cache()


if __name__ == "__main__":
    unittest.main()
