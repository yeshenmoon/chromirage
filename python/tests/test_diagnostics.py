import asyncio
import unittest

import local_chromium as client


class _FakeResponse:
    def __init__(self, status: int, headers: dict[str, str]):
        self.status = status
        self.headers = headers

    def all_headers(self):
        return self.headers


class _FakeAsyncResponse:
    def __init__(self, status: int, headers: dict[str, str]):
        self.status = status
        self.headers = headers

    async def all_headers(self):
        return self.headers


class DiagnosticsTests(unittest.TestCase):
    def test_classify_page_observation(self):
        self.assertEqual(
            client.classify_page_observation(http_status=200, title="Example")["status"],
            "ok",
        )
        self.assertEqual(
            client.classify_page_observation(
                http_status=403,
                headers={"cf-mitigated": "challenge"},
                title="Just a moment...",
            )["status"],
            "interstitial",
        )
        self.assertEqual(
            client.classify_page_observation(
                http_status=403,
                title="Attention Required! | Cloudflare",
                html_snippet="Sorry, you have been blocked",
            )["status"],
            "blocked",
        )
        self.assertEqual(
            client.classify_page_observation(
                error_message="Page.goto: net::ERR_CONNECTION_CLOSED",
                proxy_diagnostics={"error_count": 1},
            )["status"],
            "proxy_error",
        )
        self.assertEqual(
            client.classify_page_observation(error_message="Page.goto: Timeout 10000ms exceeded")["status"],
            "timeout",
        )

    def test_diagnose_page_sync_and_async_interstitial_observation(self):
        class SyncClearingPage:
            def __init__(self):
                self.ticks = 0
                self.context = self

            @property
            def url(self):
                return "https://example.test/ok" if self.ticks >= 2 else "https://example.test/"

            def goto(self, url, **kwargs):
                return _FakeResponse(403, {"cf-mitigated": "challenge", "cf-ray": "ray-1"})

            def title(self):
                self.ticks += 1
                return "Loaded" if self.ticks >= 2 else "Just a moment..."

            def content(self):
                return "<html>ok</html>" if self.ticks >= 2 else "<html>cdn-cgi/challenge-platform</html>"

            def cookies(self, urls):
                return [{"name": "cf_clearance", "value": "x"}] if self.ticks >= 2 else []

        res = client.diagnose_page(SyncClearingPage(), "https://example.test/", settle_ms=600, poll_interval_ms=40)
        self.assertEqual(res["status"], "ok")
        self.assertTrue(res["cleared_interstitial"])
        self.assertEqual(res["cookies_present"], ["cf_clearance"])

        class AsyncStuckPage:
            def __init__(self):
                self.context = self
                self.url = "https://stuck.test/"

            async def goto(self, url, **kwargs):
                return _FakeAsyncResponse(403, {"cf-mitigated": "challenge"})

            async def title(self):
                return "Just a moment..."

            async def content(self):
                return "<html>_cf_chl_opt</html>"

            async def cookies(self, urls):
                return []

        stuck = asyncio.run(
            client.diagnose_page_async(AsyncStuckPage(), "https://stuck.test/", settle_ms=120, poll_interval_ms=40)
        )
        self.assertEqual(stuck["status"], "interstitial_timeout")
        self.assertFalse(stuck["cleared_interstitial"])

    def test_diagnose_page_captures_console_failed_requests_and_screenshot(self):
        listeners = {}
        saved = []

        class EventPage:
            url = "https://blocked.test/"
            context = None

            def on(self, ev, fn):
                listeners[ev] = fn

            def remove_listener(self, ev, fn):
                if listeners.get(ev) is fn:
                    listeners.pop(ev, None)

            def goto(self, url, **kwargs):
                listeners["console"](type("Msg", (), {"type": "error", "text": "js error"})())
                listeners["requestfailed"](
                    type(
                        "Req",
                        (),
                        {
                            "url": "https://cdn.test/a.js",
                            "method": "GET",
                            "resource_type": "script",
                            "failure": {"errorText": "net::ERR_FAILED"},
                        },
                    )()
                )
                return _FakeResponse(403, {"server": "nginx"})

            def title(self):
                return "403 Forbidden"

            def content(self):
                return "<html>Access Denied</html>"

            def screenshot(self, *, path, full_page=False):
                saved.append(path)

        res = client.diagnose_page(
            EventPage(),
            "https://blocked.test/",
            settle_ms=0,
            capture_console=True,
            capture_failed_requests=True,
            screenshot_on_failure_path="/tmp/py-blocked.png",
        )
        self.assertEqual(res["status"], "blocked")
        self.assertEqual(len(res["console_errors"]), 1)
        self.assertEqual(len(res["failed_requests"]), 1)
        self.assertEqual(res["screenshot_path"], "/tmp/py-blocked.png")
        self.assertEqual(saved, ["/tmp/py-blocked.png"])
        self.assertEqual(listeners, {})
