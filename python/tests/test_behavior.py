import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import TCPServer

from local_chromium import launch_context
from local_chromium._behavior import (
    bezier_path,
    challenge_layer,
    create_rng,
    human_scroll,
    locate_turnstile,
    pointer_duration_ms,
    scroll_plan,
    solve_turnstile,
    wait_for_clearance,
)
from local_chromium._challenge import _looks_like_ip, _origin_of, remember_clearance, reuse_clearance, visit_with_challenge
from local_chromium._profiles import ProfileManager


def _browser_available() -> bool:
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as playwright:
            return Path(playwright.chromium.executable_path).exists()
    except Exception:  # pragma: no cover - environment probe
        return False


class PureHelpersTests(unittest.TestCase):
    def test_bezier_is_deterministic_and_lands_on_target(self):
        origin = {"x": 10, "y": 20}
        target = {"x": 400, "y": 260}
        first = bezier_path(origin, target, steps=20, rng=create_rng(42))
        second = bezier_path(origin, target, steps=20, rng=create_rng(42))
        self.assertEqual(first, second)
        self.assertEqual(len(first), 20)
        self.assertLess(abs(first[-1]["x"] - target["x"]), 3)
        self.assertLess(abs(first[-1]["y"] - target["y"]), 3)
        self.assertTrue(all(point["delayMs"] >= 0 for point in first))
        self.assertTrue(any(abs(point["y"] - (origin["y"] + 240 * point["t"])) > 0.5 for point in first))

        tiny = bezier_path({"x": 5, "y": 5}, {"x": 5.1, "y": 5.1}, steps=10, rng=create_rng(1))
        self.assertEqual(tiny, [{"x": 5.1, "y": 5.1, "t": 1.0, "delayMs": 0.0}])

    def test_timing_and_scroll_plan(self):
        near = pointer_duration_ms({"x": 0, "y": 0}, {"x": 20, "y": 0}, rng=create_rng(1))
        far = pointer_duration_ms({"x": 0, "y": 0}, {"x": 900, "y": 0}, rng=create_rng(1))
        self.assertGreater(far, near)
        plan = scroll_plan(600, rng=create_rng(7), steps=4)
        self.assertEqual(len(plan), 4)
        self.assertEqual(sum(burst["deltaY"] for burst in plan), 600)
        self.assertTrue(all(burst["pauseMs"] > 0 for burst in plan))
        self.assertGreater(plan[0]["deltaY"], plan[-1]["deltaY"])

    def test_rng_is_reproducible_and_layers_map(self):
        first = create_rng(123)
        second = create_rng(123)
        self.assertEqual([first() for _ in range(5)], [second() for _ in range(5)])
        self.assertEqual(challenge_layer({"status": "ok"}), "ok")
        self.assertEqual(challenge_layer({"status": "interstitial_timeout"}), "challenge")
        self.assertEqual(challenge_layer({"status": "blocked"}), "fingerprint")
        self.assertEqual(challenge_layer({"status": "tls_error"}), "tls")
        self.assertEqual(challenge_layer({"status": "proxy_error"}), "proxy")
        self.assertEqual(challenge_layer(None), "unknown")


class ClearanceReuseTests(unittest.TestCase):
    def test_purges_when_the_exit_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = ProfileManager(root_dir=directory)
            manager.ensure("profile-a")
            remember_clearance(manager, "profile-a", exit_ip="203.0.113.7", user_agent="UA/1")
            same = reuse_clearance(manager, "profile-a", exit_ip="203.0.113.7", user_agent="UA/1")
            self.assertTrue(same["matches"])
            self.assertFalse(same["purged"])
            changed = reuse_clearance(manager, "profile-a", exit_ip="198.51.100.9", user_agent="UA/1")
            self.assertTrue(changed["purged"])
            self.assertIsNone(manager.get_clearance_binding("profile-a"))
            unbound = reuse_clearance(manager, "profile-a", exit_ip="198.51.100.9")
            self.assertFalse(unbound["bound"])
            self.assertFalse(unbound["purged"])


class ClearanceStateTests(unittest.TestCase):
    def test_blocked_page_with_stale_cookie_is_not_cleared(self):
        class BlockedPage:
            url = "https://example.com/"

            def title(self):
                return "Access denied"

            def content(self):
                return "<!doctype html><title>Access denied</title>"

            def context(self):
                return self

            def cookies(self, urls=None):
                return [{"name": "cf_clearance"}]

        result = wait_for_clearance(BlockedPage(), url="https://example.com/", timeout_ms=5, poll_interval_ms=1)
        self.assertFalse(result["cleared"])
        self.assertEqual(result["status"], "blocked")

    def test_ipv6_origins_and_ip_payloads_are_validated(self):
        self.assertEqual(_origin_of("http://[::1]:8080/a"), "http://[::1]:8080/")
        self.assertEqual(_origin_of("https://Example.COM:443/a"), "https://example.com/")
        self.assertTrue(_looks_like_ip("203.0.113.7"))
        self.assertTrue(_looks_like_ip("2001:db8::1"))
        self.assertFalse(_looks_like_ip("999.999.999.999"))
        self.assertFalse(_looks_like_ip(":"))


class _ChallengeSite:
    def __init__(self) -> None:
        self.hits: list[str] = []
        site = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - http.server API
                site.hits.append(self.path)
                cleared = "cf_clearance=" in (self.headers.get("cookie") or "")
                if self.path == "/":
                    body = b"<!doctype html><title>Home</title><h1>home</h1>"
                    self.send_response(200)
                elif self.path == "/target" and cleared:
                    body = b"<!doctype html><title>Target page</title><h1>target</h1>"
                    self.send_response(200)
                else:
                    body = (
                        b"<!doctype html><html><head><title>Just a moment...</title></head><body>"
                        b"<p>Checking if the site connection is secure</p>"
                        b'<div id="challenge-stage"><div class="cf-turnstile">'
                        b'<input type="checkbox" id="cb" style="width:24px;height:24px">'
                        b"</div></div>"
                        b"<script>document.getElementById('cb').addEventListener('click', function () {"
                        b"document.cookie = 'cf_clearance=test-token; path=/'; location.reload();});</script>"
                        b'<script src="/cdn-cgi/challenge-platform/scripts/turnstile/v0/api.js"></script>'
                        b"</body></html>"
                    )
                    self.send_response(403)
                self.send_header("content-type", "text/html; charset=utf-8")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = TCPServer(("127.0.0.1", 0), Handler)
        self.base = "http://127.0.0.1:%d" % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@unittest.skipUnless(_browser_available(), "Playwright Chromium is not installed")
class ChallengeFlowTests(unittest.TestCase):
    def test_warms_up_clicks_and_keeps_the_cookie(self):
        site = _ChallengeSite()
        context = launch_context(headless=True, stealth=True, fingerprint=True)
        try:
            page = context.new_page()
            page.goto(site.base + "/target", wait_until="domcontentloaded")
            located = locate_turnstile(page)
            self.assertTrue(located["found"])
            self.assertEqual(located["kind"], "checkbox")

            before = len(site.hits)
            result = visit_with_challenge(
                page,
                site.base + "/target",
                warm_up=True,
                timeout_ms=15000,
                challenge_timeout_ms=15000,
                poll_interval_ms=150,
                rng=99,
            )
            self.assertEqual(result["warmup"]["url"], site.base + "/")
            self.assertEqual(result["initial"]["status"], "interstitial")
            self.assertTrue(result["challenge"]["detected"])
            self.assertTrue(result["challenge"]["attempted"])
            self.assertTrue(result["challenge"]["clicked"])
            self.assertTrue(result["challenge"]["cleared"])
            self.assertTrue(result["cleared"])
            self.assertEqual(result["layer"], "ok")
            self.assertTrue(any(cookie["name"] == "cf_clearance" for cookie in result["clearanceCookies"]))
            self.assertEqual(site.hits[before], "/")
            self.assertIn("/target", site.hits[before:])
            self.assertGreaterEqual(len(result["challenge"]["steps"]), 4)
        finally:
            context.close()
            site.close()

    def test_reports_a_timeout_instead_of_pretending_success(self):
        site = _ChallengeSite()
        context = launch_context(headless=True)
        try:
            page = context.new_page()
            page.goto(site.base + "/target", wait_until="domcontentloaded")
            timed_out = wait_for_clearance(page, url=site.base + "/target", timeout_ms=900, poll_interval_ms=150)
            self.assertFalse(timed_out["cleared"])
            self.assertIn("timed out", timed_out["reason"])
            self.assertEqual(timed_out["status"], "interstitial")

            solved = solve_turnstile(page, url=site.base + "/target", timeout_ms=5000, poll_interval_ms=120, rng=5)
            self.assertTrue(solved["attempted"])
            self.assertTrue(solved["cleared"])
            self.assertTrue(any(step["step"] == "clicked" for step in solved["steps"]))
        finally:
            context.close()
            site.close()

    def test_async_variant_clears_the_same_flow(self):
        import asyncio

        from local_chromium import launch_context_async
        from local_chromium._challenge import visit_with_challenge_async

        site = _ChallengeSite()

        async def run():
            context = await launch_context_async(headless=True, stealth=True)
            try:
                page = await context.new_page()
                await page.goto(site.base + "/target", wait_until="domcontentloaded")
                return await visit_with_challenge_async(
                    page,
                    site.base + "/target",
                    timeout_ms=15000,
                    challenge_timeout_ms=15000,
                    poll_interval_ms=150,
                    rng=7,
                )
            finally:
                await context.close()

        try:
            result = asyncio.run(run())
            self.assertTrue(result["cleared"])
            self.assertEqual(result["layer"], "ok")
            self.assertTrue(result["challenge"]["clicked"])
        finally:
            site.close()

    def test_scrolls_with_wheel_bursts(self):
        site = _ChallengeSite()
        context = launch_context(headless=True)
        try:
            page = context.new_page()
            page.goto(site.base + "/", wait_until="domcontentloaded")
            page.evaluate("document.body.style.height = '4000px'")
            result = human_scroll(page, delta_y=700, rng=11, steps=4)
            self.assertEqual(result["scrolled"], 700)
            self.assertEqual(len(result["bursts"]), 4)
        finally:
            context.close()
            site.close()


if __name__ == "__main__":
    unittest.main()
