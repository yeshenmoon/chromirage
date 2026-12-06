import asyncio
import base64
import os
import socket
import struct
import threading
import time
import unittest
from unittest.mock import AsyncMock, Mock, patch
from urllib.parse import urlsplit

import local_chromium as client
from local_chromium._proxy import (
    LocalProxyBridge,
    UNSET,
    resolve_proxy_plan,
    should_bypass_host,
)

PROXY_ENV_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)


def _port_is_closed(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1.0):
            return False
    except OSError:
        return True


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


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("unexpected EOF")
        buf.extend(chunk)
    return bytes(buf)


class ProxyParsingAndBypassTests(unittest.TestCase):
    def test_parses_strings_dicts_and_disabling(self):
        p1 = resolve_proxy_plan("http://user%40a:p%3Ass@proxy.example:8080/", allow_env=False)
        self.assertEqual(p1.mode, "bridge")
        self.assertEqual(p1.https_upstream.hostname, "proxy.example")
        self.assertEqual(p1.https_upstream.port, 8080)
        self.assertEqual(p1.https_upstream.username, "user@a")
        self.assertEqual(p1.https_upstream.password, "p:ss")

        p2 = resolve_proxy_plan("127.0.0.1:3128", "localhost,.internal", allow_env=False)
        self.assertEqual(p2.https_upstream.protocol, "http")
        self.assertEqual(p2.https_upstream.port, 3128)
        self.assertEqual(p2.chromium_bypass, "localhost,.internal")

        p3 = resolve_proxy_plan(
            {
                "server": "socks5://embedded:old@127.0.0.1:1080",
                "username": "explicit",
                "password": "new",
                "bypass": ".local",
            },
            allow_env=False,
        )
        self.assertEqual(p3.https_upstream.protocol, "socks5")
        self.assertEqual(p3.https_upstream.username, "explicit")
        self.assertEqual(p3.https_upstream.password, "new")
        self.assertEqual(p3.chromium_bypass, ".local")

        self.assertEqual(resolve_proxy_plan(None, allow_env=True).mode, "disabled")
        self.assertEqual(resolve_proxy_plan("direct://", allow_env=True).mode, "disabled")
        self.assertEqual(resolve_proxy_plan({"server": "direct://"}, allow_env=True).mode, "disabled")

    def test_rejects_invalid_proxy_inputs(self):
        for bad in (
            "",
            "   ",
            "ftp://proxy:21",
            "http://proxy:80\r\nX-Inject: 1",
            {"server": "http://proxy:80", "unknown": 1},
            {"server": "socks4://proxy:1080", "username": "u"},
            {"server": "direct://", "username": "u"},
            {"server": "socks5://proxy:1080", "username": "a" * 256},
            12345,
        ):
            with self.assertRaises(TypeError, msg=f"expected TypeError for {bad!r}"):
                resolve_proxy_plan(bad, allow_env=False)

    def test_resolves_env_precedence_and_bypass(self):
        plan = resolve_proxy_plan(
            UNSET,
            None,
            env={
                "HTTP_PROXY": "http://upper:1@10.0.0.1:8080",
                "http_proxy": "http://lower:2@10.0.0.2:8080",
                "HTTPS_PROXY": "https://sec:3@10.0.0.3:8443",
                "NO_PROXY": ".internal,10.0.0.0/8",
            },
        )
        self.assertEqual(plan.mode, "bridge")
        self.assertEqual(plan.http_upstream.hostname, "10.0.0.2")
        self.assertEqual(plan.http_upstream.username, "lower")
        self.assertEqual(plan.https_upstream.hostname, "10.0.0.3")
        self.assertEqual(plan.https_upstream.protocol, "https")
        self.assertEqual(plan.chromium_bypass, "localhost,127.0.0.1,::1,.internal,10.0.0.0/8")

        empty_lower = resolve_proxy_plan(
            UNSET,
            None,
            env={
                "https_proxy": "",
                "HTTPS_PROXY": "http://upper:ok@10.0.0.9:8080",
                "no_proxy": "   ",
                "NO_PROXY": ".internal",
            },
        )
        self.assertEqual(empty_lower.mode, "bridge")
        self.assertEqual(empty_lower.https_upstream.hostname, "10.0.0.9")
        self.assertEqual(empty_lower.chromium_bypass, "localhost,127.0.0.1,::1,.internal")

        star = resolve_proxy_plan(UNSET, None, env={"HTTPS_PROXY": "http://10.0.0.1:8080", "NO_PROXY": "*"})
        self.assertEqual(star.mode, "disabled")

        explicit_star = resolve_proxy_plan(UNSET, "*", env={"HTTPS_PROXY": "http://10.0.0.1:8080"})
        self.assertEqual(explicit_star.mode, "disabled")

        star_no_env = resolve_proxy_plan(UNSET, "*", env={})
        self.assertEqual(star_no_env.mode, "none")

    def test_should_bypass_host(self):
        rules = (".corp.test", "*.wild.test", "10.0.0.0/8", "exact.test:8443", "<local>")
        self.assertTrue(should_bypass_host("api.corp.test", 443, rules))
        self.assertTrue(should_bypass_host("corp.test", 443, rules))
        self.assertTrue(should_bypass_host("a.wild.test", 443, rules))
        self.assertTrue(should_bypass_host("10.12.34.56", 443, rules))
        self.assertFalse(should_bypass_host("192.168.1.1", 443, rules))
        self.assertTrue(should_bypass_host("fd12:3456::1", 443, ("fd00::/8",)))
        self.assertFalse(should_bypass_host("2001:db8::1", 443, ("fd00::/8",)))
        self.assertTrue(should_bypass_host("::1", 443, ("::1/128",)))
        self.assertTrue(should_bypass_host("exact.test", 8443, rules))
        self.assertFalse(should_bypass_host("exact.test", 443, rules))
        self.assertTrue(should_bypass_host("intranet", 80, rules))
        self.assertTrue(should_bypass_host("sub.domain.test", 443, ("domain.test",), env_semantics=True))
        self.assertFalse(should_bypass_host("sub.domain.test", 443, ("domain.test",), env_semantics=False))


class LocalProxyBridgeTests(unittest.TestCase):
    def test_preemptive_basic_auth_for_connect_and_http(self):
        expected_auth = "Basic " + base64.b64encode(b"agent:jwt-secret").decode()
        stop = threading.Event()
        seen: list[tuple[str, str, str | None]] = []

        # Local echo target
        echo_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        echo_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        echo_srv.bind(("127.0.0.1", 0))
        echo_srv.listen(8)
        echo_port = echo_srv.getsockname()[1]

        def serve_echo():
            while not stop.is_set():
                try:
                    c, _ = echo_srv.accept()
                except OSError:
                    break
                try:
                    data = c.recv(1024)
                    c.sendall(b"ECHO:" + data)
                finally:
                    c.close()

        threading.Thread(target=serve_echo, daemon=True).start()

        # Strict upstream HTTP proxy returning 403 if Proxy-Authorization is missing
        up_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        up_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        up_srv.bind(("127.0.0.1", 0))
        up_srv.listen(8)
        up_port = up_srv.getsockname()[1]

        def handle_up(c: socket.socket):
            try:
                data = b""
                while b"\r\n\r\n" not in data:
                    chunk = c.recv(4096)
                    if not chunk:
                        return
                    data += chunk
                head, rest = data.split(b"\r\n\r\n", 1)
                lines = head.decode("latin1").split("\r\n")
                method, target, _ = lines[0].split(" ", 2)
                headers = {k.lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:] if ":" in l)}
                auth = headers.get("proxy-authorization")
                seen.append((method, target, auth))
                if auth != expected_auth:
                    c.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    return
                if method == "CONNECT":
                    host, port = target.rsplit(":", 1)
                    dst = socket.create_connection((host, int(port)), timeout=5)
                    c.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    if rest:
                        dst.sendall(rest)
                    t1 = threading.Thread(target=_pump, args=(c, dst), daemon=True)
                    t2 = threading.Thread(target=_pump, args=(dst, c), daemon=True)
                    t1.start()
                    t2.start()
                    t1.join()
                    t2.join()
                    dst.close()
                else:
                    c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nHTTP-OK")
            finally:
                c.close()

        def accept_up():
            while not stop.is_set():
                try:
                    c, _ = up_srv.accept()
                    threading.Thread(target=handle_up, args=(c,), daemon=True).start()
                except OSError:
                    break

        threading.Thread(target=accept_up, daemon=True).start()

        plan = resolve_proxy_plan(f"http://agent:jwt-secret@127.0.0.1:{up_port}", allow_env=False)
        bridge = LocalProxyBridge(plan)
        try:
            # 1. CONNECT tunnel
            with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
                s.sendall(f"CONNECT 127.0.0.1:{echo_port} HTTP/1.1\r\nHost: 127.0.0.1:{echo_port}\r\n\r\n".encode())
                resp = b""
                while b"\r\n\r\n" not in resp:
                    resp += s.recv(4096)
                self.assertTrue(resp.startswith(b"HTTP/1.1 200 "))
                s.sendall(b"hello-py")
                self.assertEqual(s.recv(1024), b"ECHO:hello-py")

            # 2. Plain HTTP request
            with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
                s.sendall(b"GET http://example.invalid/ping HTTP/1.1\r\nHost: example.invalid\r\nConnection: close\r\n\r\n")
                resp = b""
                while True:
                    chunk = s.recv(4096)
                    if not chunk:
                        break
                    resp += chunk
                self.assertTrue(resp.endswith(b"HTTP-OK"))

            self.assertEqual(len(seen), 2)
            self.assertEqual(seen[0][2], expected_auth)
            self.assertEqual(seen[1][2], expected_auth)
        finally:
            bridge.close()
            stop.set()
            up_srv.close()
            echo_srv.close()

    def test_authenticated_socks5_bridge_with_remote_dns(self):
        stop = threading.Event()
        socks_seen: list[tuple[str, int, int]] = []

        # Local HTTP target
        http_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        http_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        http_srv.bind(("127.0.0.1", 0))
        http_srv.listen(8)
        http_port = http_srv.getsockname()[1]

        def serve_http():
            while not stop.is_set():
                try:
                    c, _ = http_srv.accept()
                except OSError:
                    break
                try:
                    data = b""
                    while b"\r\n\r\n" not in data:
                        chunk = c.recv(4096)
                        if not chunk:
                            break
                        data += chunk
                    path = data.split(b" ", 2)[1].decode("latin1")
                    body = f"TARGET:{path}".encode()
                    c.sendall(f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
                finally:
                    c.close()

        threading.Thread(target=serve_http, daemon=True).start()

        # Authenticated SOCKS5 server
        socks_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        socks_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        socks_srv.bind(("127.0.0.1", 0))
        socks_srv.listen(8)
        socks_port = socks_srv.getsockname()[1]

        def handle_socks(c: socket.socket):
            try:
                hdr = _recv_exact(c, 2)
                _recv_exact(c, hdr[1])
                c.sendall(b"\x05\x02")
                _, ulen = _recv_exact(c, 2)
                user = _recv_exact(c, ulen).decode()
                plen = _recv_exact(c, 1)[0]
                pwd = _recv_exact(c, plen).decode()
                if (user, pwd) != ("res", "p@ss"):
                    c.sendall(b"\x01\x01")
                    return
                c.sendall(b"\x01\x00")
                req = _recv_exact(c, 4)
                atyp = req[3]
                self.assertEqual(atyp, 0x03)
                dlen = _recv_exact(c, 1)[0]
                host = _recv_exact(c, dlen).decode()
                port = struct.unpack("!H", _recv_exact(c, 2))[0]
                socks_seen.append((host, port, atyp))
                dst = socket.create_connection(("127.0.0.1", http_port), timeout=5)
                c.sendall(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x00")
                t1 = threading.Thread(target=_pump, args=(c, dst), daemon=True)
                t2 = threading.Thread(target=_pump, args=(dst, c), daemon=True)
                t1.start()
                t2.start()
                t1.join()
                t2.join()
                dst.close()
            finally:
                c.close()

        def accept_socks():
            while not stop.is_set():
                try:
                    c, _ = socks_srv.accept()
                    threading.Thread(target=handle_socks, args=(c,), daemon=True).start()
                except OSError:
                    break

        threading.Thread(target=accept_socks, daemon=True).start()

        plan = resolve_proxy_plan(
            {"server": f"socks5://127.0.0.1:{socks_port}", "username": "res", "password": "p@ss"},
            allow_env=False,
        )
        bridge = LocalProxyBridge(plan)
        try:
            with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
                s.sendall(b"GET http://remote-only.example/check HTTP/1.1\r\nHost: remote-only.example\r\nConnection: close\r\n\r\n")
                resp = b""
                while True:
                    chunk = s.recv(4096)
                    if not chunk:
                        break
                    resp += chunk
                self.assertTrue(resp.endswith(b"TARGET:/check"))
            self.assertEqual(socks_seen, [("remote-only.example", 80, 0x03)])
        finally:
            bridge.close()
            stop.set()
            socks_srv.close()
            http_srv.close()

    def test_connect_100_continue_and_rejects_malformed_requests(self):
        echo_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        echo_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        echo_srv.bind(("127.0.0.1", 0))
        echo_srv.listen(8)
        echo_port = echo_srv.getsockname()[1]

        def echo_loop():
            while True:
                try:
                    c, _ = echo_srv.accept()
                except OSError:
                    break
                with c:
                    data = c.recv(4096)
                    if data:
                        c.sendall(data)

        threading.Thread(target=echo_loop, daemon=True).start()

        proxy_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        proxy_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        proxy_srv.bind(("127.0.0.1", 0))
        proxy_srv.listen(8)
        proxy_port = proxy_srv.getsockname()[1]

        def proxy_loop():
            while True:
                try:
                    c, _ = proxy_srv.accept()
                except OSError:
                    break

                def handle(sock):
                    with sock:
                        req = sock.recv(4096).decode("latin1")
                        target = req.split("\r\n", 1)[0].split(" ")[1]
                        h, p = target.rsplit(":", 1)
                        with socket.create_connection((h, int(p)), timeout=5) as up:
                            sock.sendall(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 Connection Established\r\n\r\n")
                            data = sock.recv(4096)
                            if data:
                                up.sendall(data)
                                sock.sendall(up.recv(4096))

                threading.Thread(target=handle, args=(c,), daemon=True).start()

        threading.Thread(target=proxy_loop, daemon=True).start()

        plan = resolve_proxy_plan(f"http://127.0.0.1:{proxy_port}", allow_env=False)
        bridge = LocalProxyBridge(plan)
        try:
            with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
                s.sendall(f"CONNECT 127.0.0.1:{echo_port} HTTP/1.1\r\nHost: 127.0.0.1:{echo_port}\r\n\r\n".encode())
                resp = s.recv(4096).decode("latin1")
                self.assertTrue(resp.startswith("HTTP/1.1 200 "))
                s.sendall(b"py-100-ok")
                self.assertEqual(s.recv(4096), b"py-100-ok")

            with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as bad:
                bad.sendall(b"CONNECT evil@host:443 HTTP/1.1\r\nHost: evil@host:443\r\n\r\n")
                resp = bad.recv(4096).decode("latin1")
                self.assertTrue(resp.startswith("HTTP/1.1 400 "))

            with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as bad2:
                bad2.sendall(b"BAD METHOD / HTTP/1.1\r\nHost: example.com\r\n\r\n")
                resp2 = bad2.recv(4096).decode("latin1")
                self.assertTrue(resp2.startswith("HTTP/1.1 400 "))
        finally:
            bridge.close()
            proxy_srv.close()
            echo_srv.close()


class SdkProxyLifecycleTests(unittest.TestCase):
    def setUp(self):
        self._saved_env = {k: os.environ.pop(k, None) for k in PROXY_ENV_KEYS}
        self.addCleanup(self._restore_env)
        p = patch.object(client, "sync_playwright")
        self.addCleanup(p.stop)
        self.factory = p.start()
        self.driver = self.factory.return_value.start.return_value

    def _restore_env(self):
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_sync_launch_proxy_lifecycle_and_env_inheritance(self):
        with client.launch(proxy="http://u:p@127.0.0.1:9999", proxy_bypass=".local", ignore_https_errors=True) as b:
            kwargs = self.driver.chromium.launch.call_args.kwargs
            self.assertEqual(kwargs["proxy"]["bypass"], ".local")
            port = urlsplit(kwargs["proxy"]["server"]).port
            self.assertFalse(_port_is_closed(port))
            b.new_context(proxy="socks5://u:p@127.0.0.1:1080")
            ctx_kwargs = b._resource.new_context.call_args.kwargs
            self.assertTrue(ctx_kwargs["ignore_https_errors"])
            ctx_port = urlsplit(ctx_kwargs["proxy"]["server"]).port
            self.assertNotEqual(ctx_port, port)
        self.assertTrue(_port_is_closed(port))
        self.assertTrue(_port_is_closed(ctx_port))

        os.environ["HTTPS_PROXY"] = "http://u:p@127.0.0.1:8888"
        with client.launch(proxy=None):
            kwargs = self.driver.chromium.launch.call_args.kwargs
            self.assertEqual(kwargs["args"], ["--no-proxy-server"])
            self.assertNotIn("proxy", kwargs)

        with client.launch():
            kwargs = self.driver.chromium.launch.call_args.kwargs
            self.assertEqual(kwargs["proxy"]["bypass"], "localhost,127.0.0.1,::1")
            env_port = urlsplit(kwargs["proxy"]["server"]).port
        self.assertTrue(_port_is_closed(env_port))

    def test_sync_validation_fails_before_driver_start(self):
        with self.assertRaises(TypeError):
            client.launch(proxy="")
        with self.assertRaises(TypeError):
            client.launch(ignore_https_errors="yes")
        with self.assertRaises(TypeError):
            client.launch(proxy={"server": "socks4://127.0.0.1:1080", "username": "u"})
        self.factory.assert_not_called()

    def test_bridge_closed_when_launch_fails(self):
        captured_ports = []

        def fail_launch(**kwargs):
            captured_ports.append(urlsplit(kwargs["proxy"]["server"]).port)
            raise RuntimeError("launch boom")

        self.driver.chromium.launch.side_effect = fail_launch
        with self.assertRaisesRegex(RuntimeError, "launch boom"):
            client.launch(proxy="http://u:p@127.0.0.1:9999")
        self.assertEqual(len(captured_ports), 1)
        self.assertTrue(_port_is_closed(captured_ports[0]))


class AsyncSdkProxyLifecycleTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._saved_env = {k: os.environ.pop(k, None) for k in PROXY_ENV_KEYS}
        self.addCleanup(self._restore_env)
        p = patch.object(client, "async_playwright")
        self.addCleanup(p.stop)
        self.driver = AsyncMock()
        self.factory = p.start()
        self.factory.return_value.start = AsyncMock(return_value=self.driver)

    def _restore_env(self):
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    async def test_async_launch_context_and_persistent_proxy_cleanup(self):
        async with await client.launch_context_async(proxy="http://u:p@127.0.0.1:9999", ignore_https_errors=True):
            kwargs = self.driver.chromium.launch.call_args.kwargs
            port = urlsplit(kwargs["proxy"]["server"]).port
            self.assertFalse(_port_is_closed(port))
        self.assertTrue(_port_is_closed(port))

        async with await client.launch_persistent_context_async("profile", proxy="socks5://u:p@127.0.0.1:1080"):
            kwargs = self.driver.chromium.launch_persistent_context.call_args.kwargs
            p_port = urlsplit(kwargs["proxy"]["server"]).port
            self.assertFalse(_port_is_closed(p_port))
        self.assertTrue(_port_is_closed(p_port))


class ProxyResilienceTests(unittest.TestCase):
    def test_health_check_and_live_failover_with_diagnostics(self):
        old_silent = os.environ.get("LOCAL_CHROMIUM_SILENT_PROXY_ERRORS")
        os.environ["LOCAL_CHROMIUM_SILENT_PROXY_ERRORS"] = "1"
        try:
            # Reserve and close a dead port
            dead_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            dead_sock.bind(("127.0.0.1", 0))
            dead_port = dead_sock.getsockname()[1]
            dead_sock.close()

            # Local echo target
            stop = threading.Event()
            echo_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            echo_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            echo_srv.bind(("127.0.0.1", 0))
            echo_srv.listen(8)
            echo_port = echo_srv.getsockname()[1]

            def serve_echo():
                while not stop.is_set():
                    try:
                        c, _ = echo_srv.accept()
                    except OSError:
                        break
                    with c:
                        data = c.recv(1024)
                        if data:
                            c.sendall(b"OK:" + data)

            threading.Thread(target=serve_echo, daemon=True).start()

            # Healthy backup proxy
            backup_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            backup_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            backup_srv.bind(("127.0.0.1", 0))
            backup_srv.listen(8)
            backup_port = backup_srv.getsockname()[1]

            def handle_backup(c: socket.socket):
                with c:
                    data = b""
                    while b"\r\n\r\n" not in data:
                        chunk = c.recv(4096)
                        if not chunk:
                            return
                        data += chunk
                    head, rest = data.split(b"\r\n\r\n", 1)
                    method, target, _ = head.decode("latin1").split("\r\n", 1)[0].split(" ", 2)
                    if method == "CONNECT":
                        h, p = target.rsplit(":", 1)
                        with socket.create_connection((h, int(p)), timeout=5) as up:
                            c.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                            if rest:
                                up.sendall(rest)
                            t1 = threading.Thread(target=_pump, args=(c, up), daemon=True)
                            t2 = threading.Thread(target=_pump, args=(up, c), daemon=True)
                            t1.start()
                            t2.start()
                            t1.join()
                            t2.join()
                    else:
                        c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nBACKUP-HTTP")

            def accept_backup():
                while not stop.is_set():
                    try:
                        c, _ = backup_srv.accept()
                        threading.Thread(target=handle_backup, args=(c,), daemon=True).start()
                    except OSError:
                        break

            threading.Thread(target=accept_backup, daemon=True).start()

            try:
                hc = client.check_proxy_health(
                    [f"http://127.0.0.1:{dead_port}", f"http://127.0.0.1:{backup_port}"],
                    timeout=2.0,
                )
                self.assertTrue(hc["ok"])
                self.assertEqual(hc["healthy"], [f"http://127.0.0.1:{backup_port}"])
                self.assertFalse(hc["results"][0]["ok"])
                self.assertTrue(hc["results"][1]["ok"])

                with patch.object(client, "sync_playwright") as factory:
                    with self.assertRaises(client.ProxyUnreachableError) as ctx:
                        client.launch(
                            proxy=f"http://u:mysecret@127.0.0.1:{dead_port}",
                            proxy_health_check={"timeout": 1.0},
                        )
                    self.assertIn(f"127.0.0.1:{dead_port}", str(ctx.exception))
                    self.assertNotIn("mysecret", str(ctx.exception))
                    factory.assert_not_called()

                events: list[dict] = []
                plan = resolve_proxy_plan(
                    [f"http://127.0.0.1:{dead_port}", f"http://127.0.0.1:{backup_port}"],
                    allow_env=False,
                )
                bridge = LocalProxyBridge(plan, on_proxy_error=events.append)
                try:
                    with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
                        s.sendall(
                            f"CONNECT 127.0.0.1:{echo_port} HTTP/1.1\r\nHost: 127.0.0.1:{echo_port}\r\n\r\n".encode()
                        )
                        resp = s.recv(4096)
                        self.assertTrue(resp.startswith(b"HTTP/1.1 200 "))
                        s.sendall(b"py-failover")
                        self.assertEqual(s.recv(1024), b"OK:py-failover")

                    with socket.create_connection(("127.0.0.1", bridge.port), timeout=5) as s:
                        s.sendall(b"GET http://example.invalid/hi HTTP/1.1\r\nHost: example.invalid\r\nConnection: close\r\n\r\n")
                        resp = b""
                        while True:
                            chunk = s.recv(4096)
                            if not chunk:
                                break
                            resp += chunk
                        self.assertTrue(resp.endswith(b"BACKUP-HTTP"))

                    diag = bridge.get_diagnostics()
                    self.assertEqual(diag["active_https_upstream"], f"http://127.0.0.1:{backup_port}")
                    self.assertEqual(diag["active_http_upstream"], f"http://127.0.0.1:{backup_port}")
                    self.assertEqual(diag["failovers"], 2)
                    self.assertGreaterEqual(len(events), 2)
                    self.assertEqual(events[0]["upstream"], f"http://127.0.0.1:{dead_port}")
                    self.assertEqual(events[0]["failed_over_to"], f"http://127.0.0.1:{backup_port}")
                finally:
                    bridge.close()
            finally:
                stop.set()
                backup_srv.close()
                echo_srv.close()
        finally:
            if old_silent is None:
                os.environ.pop("LOCAL_CHROMIUM_SILENT_PROXY_ERRORS", None)
            else:
                os.environ["LOCAL_CHROMIUM_SILENT_PROXY_ERRORS"] = old_silent

    def test_teardown_and_client_abort_are_not_upstream_failures(self):
        # Regression (mirror of test/proxy-diagnostics.test.mjs): closing the bridge while tunnels
        # are mid-exchange is our own teardown (the browser they served is already gone) and must
        # not fabricate "premature EOF" upstream failures; a client-side reset is a client-initiated
        # close, not an upstream drop.
        old_silent = os.environ.get("LOCAL_CHROMIUM_SILENT_PROXY_ERRORS")
        os.environ["LOCAL_CHROMIUM_SILENT_PROXY_ERRORS"] = "1"
        try:
            stop = threading.Event()

            # Silent target: accepts TCP and never answers, so the client stays awaiting a response.
            silent_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            silent_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            silent_srv.bind(("127.0.0.1", 0))
            silent_srv.listen(8)
            silent_port = silent_srv.getsockname()[1]
            held: list[socket.socket] = []

            def accept_silent():
                while not stop.is_set():
                    try:
                        conn, _ = silent_srv.accept()
                    except OSError:
                        break
                    held.append(conn)

            threading.Thread(target=accept_silent, daemon=True).start()

            # Minimal upstream HTTP proxy: CONNECT dials the silent target and relays bytes.
            proxy_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            proxy_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            proxy_srv.bind(("127.0.0.1", 0))
            proxy_srv.listen(8)
            proxy_port = proxy_srv.getsockname()[1]

            def handle_proxy(conn: socket.socket):
                with conn:
                    data = b""
                    while b"\r\n\r\n" not in data:
                        chunk = conn.recv(4096)
                        if not chunk:
                            return
                        data += chunk
                    conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    with socket.create_connection(("127.0.0.1", silent_port), timeout=5) as up:
                        t1 = threading.Thread(target=_pump, args=(conn, up), daemon=True)
                        t2 = threading.Thread(target=_pump, args=(up, conn), daemon=True)
                        t1.start()
                        t2.start()
                        t1.join()
                        t2.join()

            def accept_proxy():
                while not stop.is_set():
                    try:
                        conn, _ = proxy_srv.accept()
                    except OSError:
                        break
                    threading.Thread(target=handle_proxy, args=(conn,), daemon=True).start()

            threading.Thread(target=accept_proxy, daemon=True).start()

            events: list[dict] = []
            plan = resolve_proxy_plan([f"http://127.0.0.1:{proxy_port}"], allow_env=False)
            bridge = LocalProxyBridge(plan, on_proxy_error=events.append)

            def open_tunnel() -> socket.socket:
                sock = socket.create_connection(("127.0.0.1", bridge.port), timeout=5)
                sock.sendall(f"CONNECT 127.0.0.1:{silent_port} HTTP/1.1\r\nHost: x\r\n\r\n".encode())
                resp = sock.recv(4096)
                self.assertTrue(resp.startswith(b"HTTP/1.1 200 "))
                sock.sendall(b"hello")
                return sock

            try:
                # (a) the client aborts mid-request with a RST (browser died / request cancelled)
                first = open_tunnel()
                time.sleep(0.15)
                first.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                first.close()
                time.sleep(0.25)
                self.assertEqual(events, [], "a client-side reset is not an upstream tunnel failure")

                # (b) bridge.close() while another tunnel is mid-exchange: our own teardown
                second = open_tunnel()
                bridge.close()
                time.sleep(0.25)
                self.assertEqual(events, [], "closing the bridge must not fabricate premature-EOF errors")
                second.close()
            finally:
                bridge.close()
        finally:
            stop.set()
            for conn in held:
                try:
                    conn.close()
                except OSError:
                    pass
            silent_srv.close()
            proxy_srv.close()
            if old_silent is None:
                os.environ.pop("LOCAL_CHROMIUM_SILENT_PROXY_ERRORS", None)
            else:
                os.environ["LOCAL_CHROMIUM_SILENT_PROXY_ERRORS"] = old_silent
