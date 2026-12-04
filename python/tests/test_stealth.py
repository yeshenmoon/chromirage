import hashlib
import json
import sys
import unittest
from pathlib import Path

from local_chromium._stealth import (
    build_stealth_script,
    notification_permission_from,
    resolve_stealth_option,
)

PACKAGE = Path(__file__).resolve().parents[1] / "src" / "local_chromium"
PAGE_SCRIPTS = PACKAGE / "_page_scripts"


class StealthOptionTests(unittest.TestCase):
    def test_off_by_default_and_accepts_booleans_flags_and_plugins(self):
        self.assertIsNone(resolve_stealth_option(None))
        self.assertIsNone(resolve_stealth_option(False))
        everything = resolve_stealth_option(True)
        self.assertTrue(everything["settings"]["webdriver"])
        self.assertTrue(everything["settings"]["workers"])
        self.assertTrue(everything["settings"]["mediaDevices"])
        self.assertGreaterEqual(len(everything["plugins"]), 1)

        partial = resolve_stealth_option({"webrtc": False, "plugins": ["PDF Viewer", "Custom Viewer"]})
        self.assertFalse(partial["settings"]["webrtc"])
        self.assertTrue(partial["settings"]["webdriver"])
        self.assertEqual(partial["plugins"], ["PDF Viewer", "Custom Viewer"])

        with self.assertRaisesRegex(TypeError, "boolean or an object"):
            resolve_stealth_option("yes")
        with self.assertRaisesRegex(TypeError, 'unsupported option "bogus"'):
            resolve_stealth_option({"bogus": True})
        with self.assertRaisesRegex(TypeError, "stealth.webdriver must be a boolean"):
            resolve_stealth_option({"webdriver": 1})
        with self.assertRaisesRegex(TypeError, "non-empty list of plugin names"):
            resolve_stealth_option({"plugins": []})
        with self.assertRaisesRegex(TypeError, "non-empty list of plugin names"):
            resolve_stealth_option({"plugins": "PDF Viewer"})

        # ``plugins: False`` is documented as "turn the layer off" and must not be rejected. It is carried on
        # ``settings["plugins"]`` because every consumer guards the layer with ``settings["plugins"] is not False``.
        no_plugins = resolve_stealth_option({"plugins": False})
        self.assertIs(no_plugins["settings"]["plugins"], False)
        self.assertTrue(no_plugins["settings"]["webdriver"])

    def test_notification_permission_mapping(self):
        self.assertEqual(notification_permission_from(None), "default")
        self.assertEqual(notification_permission_from([]), "default")
        self.assertEqual(notification_permission_from(["geolocation"]), "default")
        self.assertEqual(notification_permission_from(["notifications"]), "granted")
        self.assertEqual(notification_permission_from(["notifications:denied"]), "denied")

    def test_script_is_the_vendored_js_source(self):
        option = resolve_stealth_option(True)
        script = build_stealth_script(
            option,
            permissions=["notifications", "camera"],
            headless=True,
            device_memory=8,
            platform="MacIntel",
            languages=["ja-JP", "ja", "en"],
            user_agent="UA",
        )
        vendored = (PAGE_SCRIPTS / "stealth_init.js").read_text(encoding="utf-8")
        self.assertTrue(script.startswith("(" + vendored + ")("))
        self.assertIn('"notificationPermission":"granted"', script)
        self.assertIn('"deviceMemory":8', script)
        self.assertIn("[native code]", script)
        self.assertIsNone(build_stealth_script(None))

    def test_vendored_copy_matches_the_manifest(self):
        manifest = json.loads((PAGE_SCRIPTS / "manifest.json").read_text(encoding="utf-8"))
        for name, entry in manifest["files"].items():
            digest = hashlib.sha256((PAGE_SCRIPTS / name).read_bytes()).hexdigest()
            self.assertEqual(digest, entry["sha256"], f"{name} drifted from the JS source; run scripts/sync_page_scripts.py")
            self.assertEqual(len((PAGE_SCRIPTS / name).read_bytes()), entry["bytes"])


def _browser_available() -> bool:
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as playwright:
            return Path(playwright.chromium.executable_path).exists()
    except Exception:  # pragma: no cover - environment probe
        return False


@unittest.skipUnless(_browser_available(), "Playwright Chromium is not installed")
class StealthBrowserTests(unittest.TestCase):
    def test_page_surfaces_and_worker_identity(self):
        import json
        import threading
        from http.server import BaseHTTPRequestHandler
        from socketserver import TCPServer

        from local_chromium import launch_context

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - http.server API
                if self.path.endswith(".mjs"):
                    body = (
                        "self.onmessage=function(){self.postMessage({webdriver:navigator.webdriver,"
                        "languages:Array.from(navigator.languages||[]),href:String(self.location.href)});};"
                    ).encode()
                    content_type = "text/javascript"
                else:
                    body = b"<!doctype html><title>stealth</title><body>ok</body>"
                    content_type = "text/html"
                self.send_response(200)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):  # keep the test output clean
                pass

        server = TCPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = "http://127.0.0.1:%d/" % server.server_address[1]
        context = launch_context(
            headless=True,
            stealth=True,
            fingerprint="py-browser-seed",
            locale="ja-JP",
            region="JP",
            permissions=["camera", "microphone"],
        )
        try:
            page = context.new_page()
            page.goto(url)
            result = page.evaluate(
                """async () => {
                  const gl = document.createElement('canvas').getContext('webgl');
                  const devices = await navigator.mediaDevices.enumerateDevices();
                  const worker = await new Promise((resolve) => {
                    const w = new Worker('/worker.mjs');
                    w.postMessage(0);
                    w.onmessage = (event) => resolve(event.data);
                    w.onerror = (event) => resolve({ error: String(event.message || event) });
                    setTimeout(() => resolve({ timeout: true }), 2500);
                  });
                  return {
                    webdriver: navigator.webdriver,
                    plugins: navigator.plugins.length,
                    mimes: navigator.mimeTypes.length,
                    languages: Array.from(navigator.languages),
                    cores: navigator.hardwareConcurrency,
                    memory: navigator.deviceMemory,
                    screen: [screen.width, screen.height, window.devicePixelRatio],
                    renderer: gl ? gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) : null,
                    deviceIds: devices.map((device) => device.deviceId.length),
                    chromeKeys: Object.keys(window.chrome || {}).sort(),
                    uaData: navigator.userAgentData ? navigator.userAgentData.platform : null,
                    pdf: navigator.pdfViewerEnabled,
                    toString: String(Function.prototype.toString),
                    worker,
                  };
                }"""
            )
            info = context.fingerprint_info()
            self.assertEqual(result["webdriver"], False)
            self.assertEqual(result["plugins"], 5)
            self.assertEqual(result["mimes"], 2)
            self.assertEqual(result["languages"], ["ja-JP", "ja", "en"])
            self.assertEqual(result["cores"], info["hardwareConcurrency"])
            self.assertEqual(result["memory"], info["deviceMemory"])
            self.assertEqual(result["screen"][0], info["screen"]["width"])
            self.assertEqual(result["screen"][2], info["screen"]["devicePixelRatio"])
            self.assertEqual(result["renderer"], info["webgl"]["renderer"])
            self.assertEqual(result["deviceIds"], [64, 64, 64])
            self.assertEqual(result["chromeKeys"], ["app", "csi", "loadTimes", "runtime"])
            expected_platform = (
                "macOS" if sys.platform == "darwin" else "Windows" if sys.platform in ("win32", "cygwin") else "Linux"
            )
            self.assertEqual(result["uaData"], expected_platform)
            self.assertEqual(result["pdf"], True)
            self.assertIn("[native code]", result["toString"])
            self.assertEqual(result["worker"]["webdriver"], False)
            self.assertRegex(result["worker"]["href"], r"/worker\.mjs$")
            self.assertEqual(context.stealth_info()["settings"]["workers"], True)
        finally:
            context.close()
            server.shutdown()


if __name__ == "__main__":
    unittest.main()
