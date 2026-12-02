import os
import shutil
import sys
import unittest
from unittest.mock import patch

import local_chromium as client
from local_chromium._runtime import XvfbSession, validate_xvfb_option


class RegionAndXvfbTests(unittest.TestCase):
    def test_region_presets_and_header_overrides(self):
        self.assertIn("MX", client.SUPPORTED_REGIONS)
        mx = client.resolve_region_settings("mx")
        self.assertEqual(mx["locale"], "es-MX")
        self.assertEqual(mx["timezone_id"], "America/Mexico_City")
        self.assertIn("es-MX", mx["extra_http_headers"]["Accept-Language"])
        self.assertEqual(client.resolve_region_settings("uk")["region"], "GB")

        with self.assertRaises(TypeError):
            client.resolve_region_settings("ZZ")

        with patch.object(client, "sync_playwright") as factory:
            driver = factory.return_value.start.return_value
            with client.launch_context(
                region="JP",
                timezone="Asia/Osaka",
                extra_http_headers={"X-Custom": "ok"},
                proxy=None,
            ):
                ctx_kwargs = driver.chromium.launch.return_value.new_context.call_args.kwargs
                self.assertEqual(ctx_kwargs["locale"], "ja-JP")
                self.assertEqual(ctx_kwargs["timezone_id"], "Asia/Osaka")
                self.assertEqual(ctx_kwargs["extra_http_headers"]["Accept-Language"], "ja-JP,ja;q=0.9,en;q=0.8")
                self.assertEqual(ctx_kwargs["extra_http_headers"]["X-Custom"], "ok")

    def test_validates_headers_and_xvfb_before_driver_start(self):
        with patch.object(client, "sync_playwright") as factory:
            with self.assertRaises(TypeError):
                client.launch(extra_http_headers={"Bad\r\n": "1"})
            with self.assertRaises(TypeError):
                client.launch(xvfb={"width": 0})
            with self.assertRaises(TypeError):
                client.launch(xvfb={"depth": 15})
            with self.assertRaises(TypeError):
                client.launch(xvfb="unknown")
            factory.assert_not_called()

        self.assertIsNone(validate_xvfb_option("auto", headless=True, platform="linux", env={}))
        self.assertIsNone(validate_xvfb_option("auto", headless=False, platform="linux", env={"DISPLAY": ":0"}))
        self.assertEqual(
            validate_xvfb_option("auto", headless=False, platform="linux", env={}),
            {"width": 1280, "height": 720, "depth": 24},
        )
        with self.assertRaises(RuntimeError):
            validate_xvfb_option(True, headless=False, platform="darwin", env={})

    def test_xvfb_session_lifecycle_on_linux(self):
        if not sys.platform.startswith("linux") or not shutil.which("Xvfb"):
            self.skipTest("Xvfb not available")
        session = XvfbSession({"width": 1024, "height": 768, "depth": 24})
        display_num = session.display[1:]
        self.assertTrue(os.path.exists(f"/tmp/.X11-unix/X{display_num}"))
        session.close()

        with patch.object(client, "sync_playwright") as factory:
            driver = factory.return_value.start.return_value
            with client.launch(xvfb=True, proxy=None):
                kwargs = driver.chromium.launch.call_args.kwargs
                self.assertIs(kwargs["headless"], False)
                self.assertRegex(kwargs["env"]["DISPLAY"], r"^:\d+$")


class HeadfulPresetTests(unittest.TestCase):
    def test_preset_is_headful_with_auto_xvfb_and_off_by_default(self):
        self.assertEqual(client.headful_preset(), {"headless": False, "xvfb": "auto"})
        self.assertEqual(
            validate_xvfb_option("auto", headless=False, platform="linux", env={}),
            {"width": 1280, "height": 720, "depth": 24},
        )
        self.assertIsNone(validate_xvfb_option("auto", headless=False, platform="linux", env={"DISPLAY": ":0"}))
        self.assertIsNone(validate_xvfb_option("auto", headless=True, platform="linux", env={}))
        with patch.object(client, "sync_playwright") as factory, patch.object(client, "XvfbSession") as session:
            session.return_value.display = ":123"
            driver = factory.return_value.start.return_value
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("DISPLAY", None)
                with client.launch(proxy=None, **client.headful_preset()):
                    kwargs = driver.chromium.launch.call_args.kwargs
                    self.assertIs(kwargs["headless"], False)
                    if sys.platform == "linux":
                        # Xvfb only starts on Linux; elsewhere the headful preset runs without a display.
                        self.assertEqual(kwargs["env"]["DISPLAY"], ":123")
                    else:
                        self.assertNotIn("env", kwargs)
