import asyncio
import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import local_chromium as client
from local_chromium._webrtc import chromium_webrtc_args, resolve_webrtc_policy

PROXY_ENV_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy")
FLAG = "--webrtc-ip-handling-policy=disable_non_proxied_udp"


class WebrtcPolicyTests(unittest.TestCase):
    def test_validation_and_mapping(self):
        self.assertIsNone(resolve_webrtc_policy(None))
        self.assertIsNone(resolve_webrtc_policy(False))
        self.assertEqual(resolve_webrtc_policy(True), "disable_non_proxied_udp")
        self.assertEqual(resolve_webrtc_policy("disable_non_proxied_udp"), "disable_non_proxied_udp")
        self.assertEqual(resolve_webrtc_policy("default_public_interface_only"), "default_public_interface_only")
        for bad in (0, 1, "", "default", "DISABLE_NON_PROXIED_UDP", {}, []):
            with self.assertRaises(TypeError, msg=repr(bad)):
                resolve_webrtc_policy(bad)
        self.assertEqual(chromium_webrtc_args(None), [])
        self.assertEqual(chromium_webrtc_args("disable_non_proxied_udp"), [FLAG])


class WebrtcLaunchArgsTests(unittest.TestCase):
    def setUp(self):
        self._saved_env = {k: os.environ.pop(k, None) for k in PROXY_ENV_KEYS}
        self.addCleanup(self._restore_env)
        p = patch.object(client, "sync_playwright")
        self.addCleanup(p.stop)
        self.driver = p.start().return_value.start.return_value

    def _restore_env(self):
        for k, v in self._saved_env.items():
            if v is not None:
                os.environ[k] = v

    def test_flag_present_only_when_requested(self):
        with client.launch(proxy=None):
            self.assertEqual(self.driver.chromium.launch.call_args.kwargs["args"], ["--no-proxy-server"])
        with client.launch(proxy=None, webrtc_leak_prevention=False):
            self.assertEqual(self.driver.chromium.launch.call_args.kwargs["args"], ["--no-proxy-server"])
        with client.launch(proxy=None, webrtc_leak_prevention=True):
            self.assertEqual(self.driver.chromium.launch.call_args.kwargs["args"], ["--no-proxy-server", FLAG])
        with client.launch_context(proxy=None, webrtc_leak_prevention="default_public_interface_only"):
            self.assertEqual(
                self.driver.chromium.launch.call_args.kwargs["args"],
                ["--no-proxy-server", "--webrtc-ip-handling-policy=default_public_interface_only"],
            )
        with client.launch_context(proxy=None):
            self.assertEqual(self.driver.chromium.launch.call_args.kwargs["args"], ["--no-proxy-server"])
        with tempfile.TemporaryDirectory() as tmp:
            with client.launch_persistent_context(tmp, proxy=None):
                self.assertEqual(self.driver.chromium.launch_persistent_context.call_args.kwargs["args"], ["--no-proxy-server"])
            with client.launch_persistent_context(tmp, proxy=None, webrtc_leak_prevention=True):
                self.assertEqual(
                    self.driver.chromium.launch_persistent_context.call_args.kwargs["args"], ["--no-proxy-server", FLAG]
                )

    def test_explicit_false_beats_proxy_auto_policy(self):
        # Under proxy + stealth the automatic WebRTC policy engages only when the option is absent;
        # an explicit False must win (parity with the JS SDK's webrtcLeakPrevention: false).
        with client.launch(proxy="http://127.0.0.1:9", stealth=True):
            self.assertIn(FLAG, self.driver.chromium.launch.call_args.kwargs.get("args", []))
        with client.launch(proxy="http://127.0.0.1:9", stealth=True, webrtc_leak_prevention=False):
            self.assertNotIn(FLAG, self.driver.chromium.launch.call_args.kwargs.get("args", []))
        with client.launch(proxy="http://127.0.0.1:9", stealth=True, webrtc_leak_prevention=True):
            self.assertIn(FLAG, self.driver.chromium.launch.call_args.kwargs.get("args", []))

    def test_invalid_value_and_raw_args_rejected(self):
        self.driver.chromium.launch.reset_mock()
        with self.assertRaises(TypeError):
            client.launch(webrtc_leak_prevention="yes")
        with self.assertRaises(TypeError):
            client.launch_context(webrtc_leak_prevention=1)
        with self.assertRaises(TypeError):
            client.launch_persistent_context("/tmp/lc-unused", webrtc_leak_prevention="nope")
        self.driver.chromium.launch.assert_not_called()
        self.driver.chromium.launch_persistent_context.assert_not_called()
        with self.assertRaises(TypeError):
            client.launch(args=["--webrtc-ip-handling-policy=default"])
        with self.assertRaises(TypeError):
            client.launch_context(args=[])
        with self.assertRaises(TypeError):
            client.launch_persistent_context("/tmp/lc-unused", args=[])


class WebrtcAsyncLaunchArgsTests(unittest.IsolatedAsyncioTestCase):
    async def test_async_launchers_inject_flag(self):
        saved = {k: os.environ.pop(k, None) for k in PROXY_ENV_KEYS}
        try:
            with patch.object(client, "async_playwright") as factory:
                driver = factory.return_value.start = AsyncMock()
                chromium = driver.return_value.chromium
                chromium.launch = AsyncMock()
                chromium.launch_persistent_context = AsyncMock()
                browser = await client.launch_async(proxy=None, webrtc_leak_prevention=True)
                self.assertEqual(chromium.launch.call_args.kwargs["args"], ["--no-proxy-server", FLAG])
                await browser.close()
                browser = await client.launch_async(proxy=None)
                self.assertEqual(chromium.launch.call_args.kwargs["args"], ["--no-proxy-server"])
                await browser.close()
        finally:
            for k, v in saved.items():
                if v is not None:
                    os.environ[k] = v


if __name__ == "__main__":
    unittest.main()
