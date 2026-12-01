import asyncio
import os
import socket
import struct
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import local_chromium as client
from local_chromium._proxy import LocalProxyBridge, check_proxy_health, resolve_proxy_plan
from local_chromium._tls_trust import chromium_trust_args, load_ca_certificates

FIXTURES = Path(__file__).resolve().parents[2] / "packages" / "standard-chromium-local" / "test" / "fixtures"
CA_PIN = "5DvfcDymBwLLoncU58dP7U2UihiKEy18+2rrSOgB1u0="
LEAF_PIN = "q/kjhr93NzFDzDKtoVh7bOIf59wv9lnnL0bb1NeLFNw="


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError
        buf.extend(chunk)
    return bytes(buf)


class Socks5Server:
    """Minimal unauthenticated SOCKS5 server. mode: relay | eof-after-data | reset-after-data."""

    def __init__(self, mode: str = "relay", host_map: dict | None = None):
        self.mode = mode
        self.host_map = host_map or {}
        self._server = socket.socket()
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(16)
        self.port = self._server.getsockname()[1]
        self.url = f"socks5://127.0.0.1:{self.port}"
        self._closed = False
        self._conns: list[socket.socket] = []
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while not self._closed:
            try:
                conn, _ = self._server.accept()
            except OSError:
                return
            self._conns.append(conn)
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        try:
            head = _recv_exact(conn, 2)
            _recv_exact(conn, head[1])
            conn.sendall(b"\x05\x00")
            req = _recv_exact(conn, 4)
            if req[3] == 1:
                host = socket.inet_ntoa(_recv_exact(conn, 4))
            elif req[3] == 3:
                host = _recv_exact(conn, _recv_exact(conn, 1)[0]).decode()
            else:
                conn.close()
                return
            port = struct.unpack("!H", _recv_exact(conn, 2))[0]
            upstream = socket.create_connection((self.host_map.get(host, host), port), timeout=5)
            conn.sendall(b"\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00")
            if self.mode == "relay":
                threading.Thread(target=self._pump, args=(upstream, conn), daemon=True).start()
                self._pump(conn, upstream)
                time.sleep(0.2)
                upstream.close()
                conn.close()
                return
            conn.recv(65536)
            if self.mode == "reset-after-data":
                conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
            conn.close()
            upstream.close()
        except (OSError, EOFError):
            try:
                conn.close()
            except OSError:
                pass

    @staticmethod
    def _pump(src: socket.socket, dst: socket.socket) -> None:
        try:
            while True:
                data = src.recv(65536)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        finally:
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    def close(self) -> None:
        self._closed = True
        try:
            self._server.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._server.close()
        except OSError:
            pass
        for conn in self._conns:
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


class EchoTarget:
    def __init__(self):
        self._server = socket.socket()
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(8)
        self.port = self._server.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while True:
            try:
                conn, _ = self._server.accept()
            except OSError:
                return
            threading.Thread(target=self._echo, args=(conn,), daemon=True).start()

    @staticmethod
    def _echo(conn: socket.socket) -> None:
        try:
            while True:
                data = conn.recv(4096)
                if not data:
                    break
                conn.sendall(data)
        except OSError:
            pass
        finally:
            conn.close()

    def close(self) -> None:
        try:
            self._server.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._server.close()


def _connect_through(bridge: LocalProxyBridge, target: str, payload: bytes | None = b"ping") -> bytes:
    with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
        s.settimeout(5)
        s.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = s.recv(4096)
            if not chunk:
                return resp
            resp += chunk
        if payload is not None and resp.startswith(b"HTTP/1.1 200"):
            s.sendall(payload)
            try:
                return resp + s.recv(4096)
            except OSError:
                return resp
        return resp


def _wait_for(predicate, timeout: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


SINGLE_PROXY = {
    "upstream_count": 1,
    "https_upstreams": ["socks5://127.0.0.1:1"],
    "http_upstreams": ["socks5://127.0.0.1:1"],
    "error_count": 0,
    "last_error": None,
    "upstream_reachable": None,
}


class _StuckPage:
    def __init__(self, title="Just a moment..."):
        self._title = title

    def goto(self, url, **kwargs):
        class R:
            status = 403

            def all_headers(self):
                return {"cf-mitigated": "challenge"}

        return R()

    url = "https://stuck.test/"

    def title(self):
        return self._title

    def content(self):
        return "<html>cdn-cgi/challenge-platform</html>"

    def context(self):
        raise RuntimeError("no context")


class _FailingPage:
    def __init__(self, message, context=None):
        self._message = message
        self._context = context
        self.url = "about:blank"

    def goto(self, url, **kwargs):
        raise RuntimeError(self._message)

    @property
    def context(self):
        return self._context


class _FlakyPage:
    def __init__(self, fail_times, message="Page.goto: net::ERR_EMPTY_RESPONSE at https://flaky.test/"):
        self.calls = 0
        self.fail_times = fail_times
        self.message = message
        self.url = "https://flaky.test/"

    def goto(self, url, **kwargs):
        self.calls += 1
        if self.calls <= self.fail_times:
            raise RuntimeError(self.message)

        class R:
            status = 200

            def all_headers(self):
                return {}

        return R()

    def title(self):
        return "Recovered"

    def content(self):
        return "<html>Recovered</html>"


class _ContextWithProbe:
    def __init__(self, diag, probe=None):
        self._lc_proxy_diagnostics = lambda: diag
        if probe is not None:
            self._lc_proxy_probe = probe


class SettleStateTests(unittest.TestCase):
    def test_default_is_30s_and_stuck_page_is_interstitial_timeout(self):
        res = client.diagnose_page(_StuckPage(), "https://stuck.test/", settle_ms=60, poll_interval_ms=20)
        self.assertEqual(res["status"], "interstitial_timeout")
        self.assertEqual(res["interstitial_state"], "still_challenging_at_deadline")
        self.assertFalse(res["settle_extended"])
        self.assertIn("interstitial_timeout", " ".join(res["indicators"]) + res["status"])

    def test_no_wait_keeps_plain_interstitial(self):
        res = client.diagnose_page(_StuckPage(), "https://stuck.test/", settle_ms=0)
        self.assertEqual(res["status"], "interstitial")
        self.assertEqual(res["interstitial_state"], "unsettled_no_wait")
        self.assertEqual(res["settled_after_ms"], 0)

    def test_extends_adaptively_up_to_max_settle(self):
        res = client.diagnose_page(
            _StuckPage(), "https://stuck.test/", settle_ms=100, max_settle_ms=400, poll_interval_ms=20
        )
        self.assertEqual(res["status"], "interstitial_timeout")
        self.assertTrue(res["settle_extended"])
        self.assertGreater(res["settle_budget_ms"], 100)
        self.assertLessEqual(res["settle_budget_ms"], 500)

    def test_settles_to_ok_when_challenge_clears_passively(self):
        class Clearing(_StuckPage):
            def __init__(self):
                super().__init__()
                self.n = 0

            def title(self):
                self.n += 1
                return "Welcome home" if self.n > 3 else "Just a moment..."

            def content(self):
                return "<html>welcome</html>" if self.n > 3 else "<html>cdn-cgi/challenge-platform</html>"

        res = client.diagnose_page(Clearing(), "https://stuck.test/", settle_ms=2000, poll_interval_ms=20)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["interstitial_state"], "settled")

    def test_async_stuck_page_is_interstitial_timeout(self):
        class AsyncStuck:
            url = "https://stuck.test/"

            async def goto(self, url, **kwargs):
                class R:
                    status = 403

                    async def all_headers(self):
                        return {"cf-mitigated": "challenge"}

                return R()

            async def title(self):
                return "Just a moment..."

            async def content(self):
                return "<html>cdn-cgi/challenge-platform</html>"

        res = asyncio.run(client.diagnose_page_async(AsyncStuck(), "https://stuck.test/", settle_ms=60, poll_interval_ms=20))
        self.assertEqual(res["status"], "interstitial_timeout")


class TlsClassificationTests(unittest.TestCase):
    def test_cert_errors_are_tls_error_with_actionable_hint(self):
        for code in ("ERR_CERT_AUTHORITY_INVALID", "ERR_CERT_DATE_INVALID", "ERR_CERT_COMMON_NAME_INVALID"):
            res = client.classify_page_observation(error_message=f"Page.goto: net::{code} at https://x.test/")
            self.assertEqual(res["status"], "tls_error", code)
            self.assertEqual(res["attribution"], "tls")
            self.assertTrue(res["hint"])
        res = client.classify_page_observation(error_message="Page.goto: net::ERR_CERT_AUTHORITY_INVALID")
        self.assertIn("ca_cert_path", res["hint"])
        res = client.classify_page_observation(error_message="Page.goto: net::ERR_CERT_AUTHORITY_INVALID")
        self.assertIn("tls-cert-authority-invalid", res["indicators"])

    def test_tls_error_is_not_retried(self):
        page = _FlakyPage(5, message="Page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://x.test/")
        res = client.diagnose_page(page, "https://x.test/", retries=2, retry_delay_ms=0)
        self.assertEqual(res["status"], "tls_error")
        self.assertEqual(res["attempts"], 1)
        self.assertFalse(res["retried"])
        self.assertEqual(page.calls, 1)

    def test_hint_changes_when_a_ca_is_already_configured(self):
        res = client.classify_page_observation(
            error_message="Page.goto: net::ERR_CERT_AUTHORITY_INVALID",
            ca_trust={"path": "/tmp/ca.pem", "spki_pins": [CA_PIN]},
        )
        self.assertEqual(res["status"], "tls_error")
        self.assertIn("/tmp/ca.pem", res["hint"])


class MidSessionProxyTests(unittest.TestCase):
    def test_auto_reads_context_diagnostics_and_classifies_disconnect_as_proxy_error(self):
        diag = dict(SINGLE_PROXY, error_count=1, success_count=3, last_error={"message": "connect ECONNREFUSED", "note": "single upstream"})
        probe = lambda timeout=2.0: {"all_unreachable": True, "any_reachable": False, "results": [], "upstream_count": 1}
        page = _FailingPage("Page.goto: net::ERR_CONNECTION_CLOSED at https://x.test/", _ContextWithProbe(diag, probe))
        res = client.diagnose_page(page, "https://x.test/", settle_ms=0)
        self.assertEqual(res["status"], "proxy_error")
        self.assertIn("proxy-mid-session-dead", res["indicators"])
        self.assertIn("single-proxy-no-fallback", res["indicators"])
        self.assertEqual(res["attribution"], "proxy")
        self.assertIn("only one proxy", res["hint"].lower())
        self.assertTrue(res["proxy_probe"]["all_unreachable"])

    def test_without_proxy_it_stays_network_error(self):
        page = _FailingPage("Page.goto: net::ERR_CONNECTION_CLOSED at https://x.test/")
        self.assertEqual(client.diagnose_page(page, "https://x.test/", settle_ms=0)["status"], "network_error")

    def test_probe_can_be_disabled(self):
        calls = []
        page = _FailingPage(
            "Page.goto: net::ERR_CONNECTION_CLOSED",
            _ContextWithProbe(dict(SINGLE_PROXY), lambda timeout=2.0: calls.append(timeout) or {"all_unreachable": True}),
        )
        res = client.diagnose_page(page, "https://x.test/", settle_ms=0, probe_proxy_on_disconnect=False)
        self.assertEqual(calls, [])
        self.assertEqual(res["status"], "network_error")
        disabled = client.diagnose_page(page, "https://x.test/", settle_ms=0, proxy_diagnostics=False)
        self.assertEqual(disabled["status"], "network_error")

    def test_async_variant_auto_reads_context(self):
        diag = dict(SINGLE_PROXY, error_count=1, success_count=1)
        probe = lambda timeout=2.0: {"all_unreachable": True, "any_reachable": False, "results": [], "upstream_count": 1}

        class AsyncFailing:
            url = "about:blank"

            def __init__(self):
                self.context = _ContextWithProbe(diag, probe)

            async def goto(self, url, **kwargs):
                raise RuntimeError("Page.goto: net::ERR_CONNECTION_RESET")

        res = asyncio.run(client.diagnose_page_async(AsyncFailing(), "https://x.test/", settle_ms=0))
        self.assertEqual(res["status"], "proxy_error")
        self.assertIn("proxy-mid-session-dead", res["indicators"])

    def test_tunnel_failed_with_dead_probe_carries_mid_session_indicator(self):
        diag = dict(SINGLE_PROXY, error_count=2, success_count=1)
        probe = lambda timeout=2.0: {"all_unreachable": True, "any_reachable": False, "results": [], "upstream_count": 1}
        page = _FailingPage("Page.goto: net::ERR_TUNNEL_CONNECTION_FAILED", _ContextWithProbe(diag, probe))
        res = client.diagnose_page(page, "https://x.test/", settle_ms=0)
        self.assertEqual(res["status"], "proxy_error")
        self.assertIn("proxy-mid-session-dead", res["indicators"])


class RetryTests(unittest.TestCase):
    def test_default_is_no_retry(self):
        page = _FlakyPage(1)
        res = client.diagnose_page(page, "https://flaky.test/", settle_ms=0)
        self.assertEqual(res["status"], "network_error")
        self.assertEqual(res["attempts"], 1)
        self.assertFalse(res["retried"])

    def test_retries_network_error_then_recovers(self):
        page = _FlakyPage(1)
        res = client.diagnose_page(page, "https://flaky.test/", settle_ms=0, retries=1, retry_delay_ms=0)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["attempts"], 2)
        self.assertTrue(res["retried"])

    def test_retries_timeout_but_not_proxy_error_or_blocked(self):
        timeouts = _FlakyPage(2, message="Page.goto: Timeout 1000ms exceeded.")
        res = client.diagnose_page(timeouts, "https://flaky.test/", settle_ms=0, retries=2, retry_delay_ms=0)
        self.assertEqual((res["status"], res["attempts"]), ("ok", 3))

        proxied = _FlakyPage(5, message="Page.goto: net::ERR_PROXY_CONNECTION_FAILED")
        res = client.diagnose_page(proxied, "https://flaky.test/", settle_ms=0, retries=3, retry_delay_ms=0)
        self.assertEqual((res["status"], res["attempts"], proxied.calls), ("proxy_error", 1, 1))

    def test_async_retries(self):
        class AsyncFlaky:
            url = "https://flaky.test/"

            def __init__(self):
                self.calls = 0

            async def goto(self, url, **kwargs):
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("Page.goto: net::ERR_EMPTY_RESPONSE")

                class R:
                    status = 200

                    async def all_headers(self):
                        return {}

                return R()

            async def title(self):
                return "ok"

            async def content(self):
                return "<html>ok</html>"

        page = AsyncFlaky()
        res = asyncio.run(client.diagnose_page_async(page, "https://flaky.test/", settle_ms=0, retries=1, retry_delay_ms=0))
        self.assertEqual((res["status"], res["attempts"], res["retried"]), ("ok", 2, True))

    def test_validates_retries(self):
        for bad in (-1, 1.5, True, "1"):
            with self.assertRaises(TypeError, msg=repr(bad)):
                client.diagnose_page(_FlakyPage(0), "https://flaky.test/", retries=bad)


class TlsTrustTests(unittest.TestCase):
    def test_pins_match_openssl_for_each_certificate(self):
        single = load_ca_certificates(FIXTURES / "ca.pem")
        self.assertEqual(single["spki_pins"], [CA_PIN])
        bundle = load_ca_certificates(str(FIXTURES / "bundle.pem"))
        self.assertEqual(bundle["spki_pins"], [LEAF_PIN, CA_PIN])
        self.assertEqual(chromium_trust_args(bundle), [f"--ignore-certificate-errors-spki-list={LEAF_PIN},{CA_PIN}"])
        self.assertEqual(chromium_trust_args(None), [])

    def test_validates_path_and_pem(self):
        with self.assertRaisesRegex(Exception, "non-empty path"):
            load_ca_certificates("")
        with self.assertRaisesRegex(Exception, "cannot read"):
            load_ca_certificates("/nonexistent/ca.pem")
        with self.assertRaisesRegex(Exception, "not a file"):
            load_ca_certificates(FIXTURES)
        with self.assertRaisesRegex(Exception, "no PEM certificates"):
            load_ca_certificates(FIXTURES / "not-a-cert.txt")
        with self.assertRaisesRegex(Exception, "not a valid X.509"):
            load_ca_certificates(FIXTURES / "malformed.pem")

    def test_launchers_validate_ca_cert_path_and_still_reject_raw_args(self):
        with self.assertRaisesRegex(Exception, "ca_cert_path"):
            client.launch(ca_cert_path="/nonexistent/ca.pem")
        with self.assertRaisesRegex(Exception, "no PEM certificates"):
            client.launch_context(ca_cert_path=str(FIXTURES / "not-a-cert.txt"))
        with self.assertRaisesRegex(TypeError, "Unsupported"):
            client.launch_context(args=["--ignore-certificate-errors"])
        with self.assertRaisesRegex(TypeError, "Unsupported"):
            client.launch(args=["--ignore-certificate-errors"])


class CheckProxyHealthSignatureTests(unittest.TestCase):
    def test_proxy_is_first_argument(self):
        live = Socks5Server()
        dead_port = _closed_port()
        try:
            ok = check_proxy_health(live.url, timeout=2.0)
            self.assertEqual((ok["mode"], ok["ok"], ok["healthy"]), ("bridge", True, [live.url]))
            dead = check_proxy_health(f"socks5://127.0.0.1:{dead_port}", timeout=1.0)
            self.assertFalse(dead["ok"])
            self.assertEqual(dead["healthy"], [])
            mixed = check_proxy_health([f"socks5://127.0.0.1:{dead_port}", live.url], timeout=1.0)
            self.assertTrue(mixed["ok"])
            self.assertEqual(mixed["healthy"], [live.url])
        finally:
            live.close()

    def test_rejects_options_mapping_as_first_argument(self):
        with self.assertRaisesRegex(TypeError, "first argument is the proxy itself"):
            check_proxy_health({"proxy": "socks5://127.0.0.1:1", "timeout": 1})


class BridgeDiagnosticsTests(unittest.TestCase):
    def _bridge(self, proxy, events=None):
        plan = resolve_proxy_plan(proxy, allow_env=False)
        return LocalProxyBridge(plan, on_proxy_error=events.append if events is not None else None)

    def test_single_proxy_connect_failure_is_recorded_with_no_failover(self):
        dead_port = _closed_port()
        events = []
        bridge = self._bridge(f"socks5://127.0.0.1:{dead_port}", events)
        try:
            before = bridge.get_diagnostics()
            self.assertEqual(before["error_count"], 0)
            self.assertIsNone(before["upstream_reachable"])
            self.assertEqual(before["upstream_count"], 1)
            self.assertFalse(before["failover_configured"])
            resp = _connect_through(bridge, "example.test:443")
            self.assertTrue(resp.startswith(b"HTTP/1.1 502"))
            diag = bridge.get_diagnostics()
            self.assertEqual(diag["error_count"], 1)
            self.assertEqual(diag["consecutive_upstream_errors"], 1)
            self.assertIs(diag["upstream_reachable"], False)
            self.assertIsNone(diag["last_error"]["failover_to"])
            self.assertTrue(diag["last_error"]["single_upstream"])
            self.assertIn("no backup proxy", diag["last_error"]["note"])
            self.assertEqual(len(diag["recent_errors"]), 1)
            self.assertEqual(len(events), 1)
        finally:
            bridge.close()

    def test_success_resets_consecutive_errors_and_marks_reachable(self):
        echo = EchoTarget()
        socks = Socks5Server()
        bridge = self._bridge(socks.url)
        try:
            resp = _connect_through(bridge, f"127.0.0.1:{echo.port}")
            self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
            self.assertTrue(resp.endswith(b"ping"))
            diag = bridge.get_diagnostics()
            self.assertEqual(diag["error_count"], 0)
            self.assertIs(diag["upstream_reachable"], True)
            self.assertGreaterEqual(diag["success_count"], 1)
        finally:
            bridge.close()
            socks.close()
            echo.close()

    def test_two_proxies_failover_records_target(self):
        echo = EchoTarget()
        live = Socks5Server()
        dead_port = _closed_port()
        bridge = self._bridge([f"socks5://127.0.0.1:{dead_port}", live.url])
        try:
            resp = _connect_through(bridge, f"127.0.0.1:{echo.port}")
            self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
            diag = bridge.get_diagnostics()
            self.assertTrue(diag["failover_configured"])
            self.assertEqual(diag["last_error"]["failover_to"], live.url)
            self.assertFalse(diag["last_error"]["single_upstream"])
        finally:
            bridge.close()
            live.close()
            echo.close()

    def test_upstream_eof_and_reset_after_tunnel_are_recorded(self):
        for mode in ("eof-after-data", "reset-after-data"):
            with self.subTest(mode=mode):
                echo = EchoTarget()
                socks = Socks5Server(mode)
                bridge = self._bridge(socks.url)
                try:
                    _connect_through(bridge, f"127.0.0.1:{echo.port}")
                    self.assertTrue(_wait_for(lambda: bridge.get_diagnostics()["error_count"] >= 1))
                    diag = bridge.get_diagnostics()
                    self.assertEqual(diag["last_error"]["kind"], "TUNNEL")
                    self.assertGreaterEqual(diag["consecutive_upstream_errors"], 1)
                finally:
                    bridge.close()
                    socks.close()
                    echo.close()

    def test_proxy_death_with_idle_tunnel_is_recorded_after_confirming_the_proxy_is_dead(self):
        echo = EchoTarget()
        socks = Socks5Server()
        bridge = self._bridge(socks.url)
        sock = socket.create_connection(("127.0.0.1", bridge.port), timeout=5)
        try:
            sock.sendall(f"CONNECT 127.0.0.1:{echo.port} HTTP/1.1\r\nHost: x\r\n\r\n".encode())
            self.assertTrue(sock.recv(4096).startswith(b"HTTP/1.1 200"))
            sock.sendall(b"hello")
            self.assertEqual(sock.recv(4096), b"hello")
            socks.close()
            self.assertTrue(_wait_for(lambda: bridge.get_diagnostics()["error_count"] >= 1, 5.0))
            diag = bridge.get_diagnostics()
            self.assertEqual(diag["last_error"]["kind"], "TUNNEL")
            self.assertIn("proxy died mid-session", diag["last_error"]["message"])
            self.assertIs(diag["upstream_reachable"], False)
        finally:
            sock.close()
            bridge.close()
            echo.close()

    def test_client_initiated_close_is_not_an_error(self):
        echo = EchoTarget()
        socks = Socks5Server()
        bridge = self._bridge(socks.url)
        try:
            _connect_through(bridge, f"127.0.0.1:{echo.port}")
            time.sleep(0.3)
            self.assertEqual(bridge.get_diagnostics()["error_count"], 0)
        finally:
            bridge.close()
            socks.close()
            echo.close()

    def test_probe_upstreams_reports_dead_proxy_within_timeout(self):
        socks = Socks5Server()
        bridge = self._bridge(socks.url)
        try:
            self.assertTrue(bridge.probe_upstreams(timeout=1.0)["any_reachable"])
            socks.close()
            started = time.monotonic()
            probe = bridge.probe_upstreams(timeout=1.0)
            self.assertLess(time.monotonic() - started, 2.5)
            self.assertTrue(probe["all_unreachable"])
            self.assertIs(bridge.get_diagnostics()["upstream_reachable"], False)
        finally:
            bridge.close()
            socks.close()


if __name__ == "__main__":
    unittest.main()
