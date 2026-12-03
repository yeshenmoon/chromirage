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


class WebGLConsistencyTests(unittest.TestCase):
    def test_never_derives_software_renderer_and_matches_platform_and_uadata(self):
        import re

        software_re = re.compile(r"llvmpipe|swiftshader|software\s+(?:renderer|rasterizer)|microsoft\s+basic\s+render", re.I)
        for host in ("linux", "win32", "darwin"):
            for i in range(100):
                fp = derive_fingerprint(seed=f"py-gpu-{host}-{i}", platform=host, locale="en-US")
                self.assertIsNone(software_re.search(fp["webgl"]["renderer"]))
                if host == "darwin":
                    self.assertEqual(fp["platform"], "MacIntel")
                    self.assertEqual(fp["uaData"]["platform"], "macOS")
                    self.assertEqual(fp["uaData"]["architecture"], "arm")
                    self.assertRegex(fp["webgl"]["renderer"], r"Apple|Metal")
                elif host == "win32":
                    self.assertEqual(fp["platform"], "Win32")
                    self.assertEqual(fp["uaData"]["platform"], "Windows")
                    self.assertEqual(fp["uaData"]["architecture"], "x86")
                    self.assertRegex(fp["webgl"]["renderer"], r"Direct3D11")
                else:
                    self.assertEqual(fp["platform"], "Linux x86_64")
                    self.assertEqual(fp["uaData"]["platform"], "Linux")
                    self.assertEqual(fp["uaData"]["architecture"], "x86")
                    self.assertRegex(fp["webgl"]["renderer"], r"OpenGL")

    def test_heals_persisted_llvmpipe_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = resolve_fingerprint(
                user_data_dir=tmp,
                option=resolve_fingerprint_option("py-heal-seed"),
                platform="linux",
                locale="en-US",
            )
            legacy = dict(first["fingerprint"])
            legacy["webgl"] = {
                "vendor": "Google Inc. (Mesa)",
                "renderer": "ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits), OpenGL 4.5)",
            }
            Path(first["path"]).write_text(json.dumps(legacy, indent=2) + "\n", encoding="utf-8")

            healed = resolve_fingerprint(
                user_data_dir=tmp,
                option=resolve_fingerprint_option("py-heal-seed"),
                platform="linux",
                locale="en-US",
            )
            self.assertTrue(healed["reused"])
            self.assertNotIn("llvmpipe", healed["fingerprint"]["webgl"]["renderer"].lower())
            saved = json.loads(Path(first["path"]).read_text(encoding="utf-8"))
            self.assertEqual(saved["webgl"], healed["fingerprint"]["webgl"])

    def test_chromium_webgl_and_worker_match_profile(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading
        import local_chromium as client

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/worker.js":
                    body = b"""
                    self.onmessage = () => {
                      const read = (kind) => {
                        const c = new OffscreenCanvas(1, 1);
                        const gl = c.getContext(kind);
                        if (!gl) return null;
                        const ext = gl.getExtension("WEBGL_debug_renderer_info");
                        return ext ? {
                          vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
                          renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
                        } : null;
                      };
                      self.postMessage({ gl1: read("webgl"), gl2: read("webgl2") });
                    };
                    """
                    self.send_response(200)
                    self.send_header("Content-Type", "application/javascript")
                else:
                    body = b"<!doctype html><html><body>ok</body></html>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{srv.server_address[1]}/"
        try:
            with client.launch_context(
                proxy=None,
                headless=True,
                stealth=True,
                fingerprint={"seed": "py-webgl-surfaces"},
            ) as ctx:
                info = ctx.fingerprint_info()
                page = ctx.new_page()
                page.goto(url, wait_until="load")
                observed = page.evaluate("""async () => {
                    const read = (c, kind) => {
                      const gl = c.getContext(kind);
                      const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
                      return ext ? {
                        vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
                        renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
                      } : null;
                    };
                    const worker = await new Promise((resolve) => {
                      const w = new Worker("/worker.js");
                      w.onmessage = (e) => { w.terminate(); resolve(e.data); };
                      w.onerror = (e) => { w.terminate(); resolve({ error: e.message }); };
                      w.postMessage(0);
                    });
                    return {
                      gl1: read(document.createElement("canvas"), "webgl"),
                      gl2: read(document.createElement("canvas"), "webgl2"),
                      worker,
                    };
                }""")
                self.assertEqual(observed["gl1"], info["webgl"])
                self.assertEqual(observed["gl2"], info["webgl"])
                self.assertEqual(observed["worker"]["gl1"], info["webgl"])
                self.assertEqual(observed["worker"]["gl2"], info["webgl"])

            # Fingerprint without stealth still keeps platform/UA/userAgentData/WebGL coherent.
            with client.launch_context(
                proxy=None,
                headless=True,
                fingerprint={"seed": "py-win-only", "platform": "win32"},
            ) as ctx_win:
                info_win = ctx_win.fingerprint_info()
                page_win = ctx_win.new_page()
                page_win.goto(url, wait_until="load")
                out = page_win.evaluate("""async () => {
                    const gl = document.createElement("canvas").getContext("webgl");
                    const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
                    return {
                      platform: navigator.platform,
                      ua: navigator.userAgent,
                      uaDataPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
                      webgl: ext ? {
                        vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
                        renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
                      } : null,
                    };
                }""")
                self.assertEqual(out["platform"], "Win32")
                self.assertIn("Windows NT", out["ua"])
                self.assertEqual(out["uaDataPlatform"], "Windows")
                self.assertEqual(out["webgl"], info_win["webgl"])
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
