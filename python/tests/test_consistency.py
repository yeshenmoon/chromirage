import json
import unittest
from pathlib import Path

from local_chromium import launch_context
from local_chromium._consistency import (
    assert_fingerprint_coherence,
    collect_page_snapshot,
    failed_checks,
)

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "coherence.json"


def _browser_available() -> bool:
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as playwright:
            return Path(playwright.chromium.executable_path).exists()
    except Exception:  # pragma: no cover - environment probe
        return False


@unittest.skipUnless(_browser_available(), "Playwright Chromium is not installed")
class CoherenceFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = launch_context(headless=True)
        cls.page = cls.context.new_page()
        cls.page.goto("about:blank")

    @classmethod
    def tearDownClass(cls):
        cls.context.close()

    def test_reproduces_the_shared_cross_sdk_reports(self):
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(cases), 5)
        for item in cases:
            with self.subTest(case=item["name"]):
                options = item["options"]
                report = assert_fingerprint_coherence(
                    self.page,
                    item["snapshot"],
                    stealth=options.get("stealth", False),
                    fingerprint=options.get("fingerprint", False),
                    probe_fonts=options.get("probeFonts"),
                    aligned=options.get("aligned", False),
                )
                # JSON round-trip both sides so ints/keys compare identically.
                self.assertEqual(
                    json.loads(json.dumps(report)),
                    json.loads(json.dumps(item["report"])),
                    item["name"],
                )

    def test_coherent_snapshot_has_no_failures(self):
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))
        options = cases[0]["options"]
        report = assert_fingerprint_coherence(
            self.page,
            cases[0]["snapshot"],
            stealth=options["stealth"],
            fingerprint=options["fingerprint"],
            probe_fonts=options.get("probeFonts"),
            aligned=options.get("aligned", False),
        )
        self.assertEqual(report["summary"]["allConsistent"], True)
        self.assertEqual(failed_checks(report), [])


@unittest.skipUnless(_browser_available(), "Playwright Chromium is not installed")
class LiveSnapshotTests(unittest.TestCase):
    def test_stealth_launch_is_fully_coherent(self):
        import threading
        from http.server import BaseHTTPRequestHandler
        from socketserver import TCPServer

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - http.server API
                body = b"<!doctype html><title>coherence</title><p>x</p>"
                self.send_response(200)
                self.send_header("content-type", "text/html")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = TCPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = "http://127.0.0.1:%d/" % server.server_address[1]
        context = launch_context(
            headless=True, stealth=True, fingerprint="py-coherence", locale="ja-JP", region="JP"
        )
        try:
            page = context.new_page()
            page.goto(url, wait_until="domcontentloaded")
            info = context.fingerprint_info()
            raw = collect_page_snapshot(page, probe_fonts=info["fonts"][:4])
            report = assert_fingerprint_coherence(
                page, raw, stealth=True, fingerprint=True, probe_fonts=info["fonts"][:4], aligned=True
            )
            self.assertTrue(report["summary"]["allConsistent"], json.dumps(failed_checks(report))[:600])
            self.assertGreaterEqual(report["summary"]["assertions"], 20)
            self.assertEqual(raw["navigator.webdriver"], False)
            self.assertEqual(raw["worker"]["webdriver"], False)
        finally:
            context.close()
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
