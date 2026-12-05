import unittest
from unittest.mock import Mock, patch

import local_chromium as client
from local_chromium import _attach

WS = "ws://127.0.0.1:9222/devtools/browser/abc"


class FakeDriver:
    def __init__(self, browser):
        self.owner = Mock()
        self.owner.driver.chromium.connect_over_cdp = Mock(return_value=browser)
        self.owner.driver.chromium.executable_path = "/bin/chromium"
        self.owner.release = Mock()

    def acquire(self):
        return self.owner


def fake_context():
    ctx = Mock()
    ctx.add_init_script = Mock()
    ctx.new_page = Mock(return_value="page")
    ctx.close = Mock()
    return ctx


class ResolveEndpoint(unittest.TestCase):
    def test_bare_http_is_resolved_through_json_version(self):
        seen = []

        def probe(url, timeout_ms):
            seen.append(url)
            return {"webSocketDebuggerUrl": WS}

        self.assertEqual(_attach.resolve_cdp_endpoint("http://127.0.0.1:9222", probe=probe), WS)
        self.assertEqual(seen, ["http://127.0.0.1:9222/json/version"])

    def test_full_ws_endpoint_is_unchanged(self):
        self.assertEqual(_attach.resolve_cdp_endpoint(WS), WS)

    def test_missing_web_socket_url_is_a_clear_error(self):
        with self.assertRaisesRegex(RuntimeError, "did not expose webSocketDebuggerUrl"):
            _attach.resolve_cdp_endpoint("http://127.0.0.1:9222", probe=lambda url, t: {"Browser": "x"})


class Connect(unittest.TestCase):
    def test_reuses_existing_context_and_installs_scripts(self):
        ctx = fake_context()
        browser = Mock(contexts=[ctx], close=Mock())
        fake = FakeDriver(browser)
        with patch.object(client, "_SyncDriver", fake):
            handle = client.connect(WS, stealth=True, fingerprint=True)

        self.assertIsInstance(handle, client.AttachedContext)
        browser.new_context.assert_not_called()
        scripts = [call.args[0] for call in ctx.add_init_script.call_args_list]
        self.assertTrue(any("stealthInit" in script for script in scripts))
        self.assertTrue(any("fingerprintInit" in script for script in scripts))
        self.assertEqual(handle.transport, "cdp")
        self.assertEqual(handle.cdp_endpoint, WS)
        self.assertEqual(handle.new_page(), "page")

    def test_close_only_disconnects(self):
        ctx = fake_context()
        browser = Mock(contexts=[ctx], close=Mock())
        fake = FakeDriver(browser)
        with patch.object(client, "_SyncDriver", fake):
            handle = client.connect(WS)
        handle.close()
        ctx.close.assert_not_called()
        browser.close.assert_called_once()
        fake.owner.release.assert_called_once()

    def test_creates_a_context_only_when_none_exists(self):
        created = fake_context()
        browser = Mock(contexts=[], close=Mock())
        browser.new_context = Mock(return_value=created)
        fake = FakeDriver(browser)
        with patch.object(client, "_SyncDriver", fake):
            handle = client.connect(WS, stealth=True)
        browser.new_context.assert_called_once()
        self.assertEqual(handle._context, created)

    def test_rejects_unknown_kwargs(self):
        with self.assertRaises(TypeError):
            client.connect(WS, proxy="http://x")  # type: ignore[call-arg]


class LaunchDebugBrowser(unittest.TestCase):
    def _process(self):
        process = Mock()
        process.poll = Mock(return_value=None)
        process.pid = 4444
        process.terminate = Mock()
        process.wait = Mock(return_value=0)
        process.kill = Mock()
        process.communicate = Mock(return_value=(None, ""))
        return process

    def test_picks_a_free_port_and_kills_the_child_on_failure(self):
        process = self._process()
        fake = FakeDriver(Mock(contexts=[], close=Mock()))
        with patch.object(client, "_SyncDriver", fake), patch.object(
            _attach, "get_free_port", return_value=4567
        ), patch.object(_attach, "_probe_json", return_value=None), patch.object(
            _attach.subprocess, "Popen", return_value=process
        ) as popen:
            with self.assertRaisesRegex(RuntimeError, "did not answer"):
                client.launch_debug_browser("/tmp/profile", startup_timeout=50)

        args = popen.call_args.args[0]
        self.assertIn("--remote-debugging-port=4567", args)
        self.assertIn("--user-data-dir=/tmp/profile", args)
        process.terminate.assert_called()

    def test_taken_port_is_reported_from_stderr(self):
        process = self._process()
        process.poll = Mock(return_value=255)
        process.communicate = Mock(return_value=(None, "bind: Address already in use"))
        fake = FakeDriver(Mock(contexts=[], close=Mock()))
        with patch.object(client, "_SyncDriver", fake), patch.object(
            _attach.subprocess, "Popen", return_value=process
        ):
            with self.assertRaisesRegex(RuntimeError, "exited before it became ready"):
                client.launch_debug_browser("/tmp/profile")


class FakeAttached:
    def __init__(self):
        self.transport = "cdp"
        self.cdp_endpoint = None
        self.tunnel = None
        self.closed = 0
        self.hooks = []
        self.new_page = Mock(return_value="page")

    def add_close_hook(self, hook):
        self.hooks.append(hook)

    def close(self):
        self.closed += 1
        for hook in self.hooks:
            hook()


class ConnectViaSsh(unittest.TestCase):
    def _process(self):
        process = Mock()
        process.poll = Mock(return_value=None)
        process.pid = 5555
        process.terminate = Mock()
        process.wait = Mock(return_value=0)
        process.kill = Mock()
        process.communicate = Mock(return_value=(None, ""))
        return process

    def test_builds_the_forward_and_tears_it_down_on_close(self):
        process = self._process()
        attached = FakeAttached()
        seen = []

        def probe(url, timeout_ms):
            seen.append(url)
            return {"webSocketDebuggerUrl": WS}

        with patch.object(_attach.subprocess, "Popen", return_value=process) as popen, patch.object(
            _attach, "_probe_json", side_effect=probe
        ), patch.object(_attach, "connect", return_value=attached) as connect:
            handle = client.connect_via_ssh(
                "vm.example", "me", port=2222, local_port=5555, cdp_path="json/custom", stealth=True
            )

        args = popen.call_args.args[0]
        self.assertEqual(args[:3], ["ssh", "-N", "-L"])
        self.assertEqual(args[3], "5555:127.0.0.1:9222")
        self.assertEqual(args[args.index("-p") + 1], "2222")
        self.assertEqual(args[-1], "me@vm.example")
        self.assertEqual(seen, ["http://127.0.0.1:5555/json/custom"])
        connect.assert_called_once()
        self.assertEqual(connect.call_args.args[0], "http://127.0.0.1:5555")
        self.assertEqual(handle.transport, "ssh-cdp")
        self.assertEqual(handle.tunnel["local_port"], 5555)
        self.assertEqual(handle.tunnel["remote_port"], 9222)

        handle.close()
        self.assertEqual(handle.closed, 1)
        process.terminate.assert_called()

    def test_missing_ssh_binary_is_a_clear_error(self):
        with patch.object(_attach.subprocess, "Popen", side_effect=FileNotFoundError("ssh")):
            with self.assertRaisesRegex(RuntimeError, "ssh binary not found"):
                client.connect_via_ssh("vm", "me")

    def test_authentication_failure_does_not_hang(self):
        process = self._process()
        process.poll = Mock(return_value=255)
        process.communicate = Mock(return_value=(None, "Permission denied (publickey)."))
        with patch.object(_attach.subprocess, "Popen", return_value=process):
            with self.assertRaisesRegex(RuntimeError, "ssh authentication failed"):
                client.connect_via_ssh("vm", "me")

    def test_remote_browser_not_listening_times_out_and_kills_ssh(self):
        process = self._process()
        with patch.object(_attach.subprocess, "Popen", return_value=process), patch.object(
            _attach, "_probe_json", return_value=None
        ):
            with self.assertRaisesRegex(RuntimeError, "did not answer"):
                client.connect_via_ssh("vm", "me", timeout=50)
        process.terminate.assert_called()


if __name__ == "__main__":
    unittest.main()
