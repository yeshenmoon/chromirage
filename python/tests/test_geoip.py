import http.server
import json
import threading
import unittest
from unittest.mock import patch

import local_chromium as client


class GeoipAndExtendedOptionsTests(unittest.TestCase):
    def tearDown(self):
        client.clear_geoip_cache()

    def test_geoip_alignment_caching_and_extended_options(self):
        hits = {"count": 0}

        class GeoHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                hits["count"] += 1
                body = json.dumps({
                    "ip": "198.51.100.42",
                    "country_code": "DE",
                    "timezone": "Europe/Berlin",
                    "latitude": 52.52,
                    "longitude": 13.405,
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
                    geoip={"endpoint": f"http://127.0.0.1:{port}/geo", "timeout_ms": 2000},
                    slow_mo=10,
                    user_agent="PyAgent/1.0",
                    record_har_path="/tmp/py.har",
                ) as ctx:
                    launch_kw = driver.chromium.launch.call_args.kwargs
                    ctx_kw = driver.chromium.launch.return_value.new_context.call_args.kwargs
                    self.assertIn("--no-proxy-server", launch_kw["args"])
                    self.assertEqual(launch_kw["slow_mo"], 10)
                    self.assertEqual(ctx_kw["locale"], "de-DE")
                    self.assertEqual(ctx_kw["timezone_id"], "Europe/Berlin")
                    self.assertEqual(ctx_kw["geolocation"], {"latitude": 52.52, "longitude": 13.405})
                    self.assertEqual(ctx_kw["user_agent"], "PyAgent/1.0")
                    self.assertEqual(ctx_kw["record_har_path"], "/tmp/py.har")
                    self.assertEqual(ctx.exit_geo()["ip"], "198.51.100.42")
                    self.assertFalse(ctx.exit_geo()["cached"])

                # Second call hits TTL cache
                with client.launch_context(
                    proxy=None,
                    geoip={"endpoint": f"http://127.0.0.1:{port}/geo", "timeout_ms": 2000},
                ) as ctx2:
                    self.assertTrue(ctx2.exit_geo()["cached"])
                self.assertEqual(hits["count"], 1)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_geoip_fallback_and_validation(self):
        with patch.object(client, "sync_playwright") as factory:
            driver = factory.return_value.start.return_value
            with client.launch_context(
                proxy=None,
                geoip={"endpoint": "http://127.0.0.1:1/dead", "timeout_ms": 300, "fallback_region": "TW"},
            ) as ctx:
                ctx_kw = driver.chromium.launch.return_value.new_context.call_args.kwargs
                self.assertEqual(ctx_kw["locale"], "zh-TW")
                self.assertEqual(ctx_kw["timezone_id"], "Asia/Taipei")
                self.assertEqual(ctx.exit_geo()["source"], "fallback:TW")

            with self.assertRaises(TypeError):
                client.launch(slow_mo=-1)
            with self.assertRaises(TypeError):
                client.launch(geolocation={"latitude": 999, "longitude": 0})
            with self.assertRaises(TypeError):
                client.launch(geoip={"endpoint": "ftp://bad"})
