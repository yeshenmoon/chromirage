import socket
import unittest

import local_chromium as client


class ProxyRouterTests(unittest.TestCase):
    def test_fastest_and_circuit_breaker_cooldown(self):
        clock = {"now": 1000.0}
        table = {
            "http://p1.example:8080": {"reachable": True, "latency_ms": 200.0, "error": None},
            "http://p2.example:8080": {"reachable": True, "latency_ms": 30.0, "error": None},
            "http://p3.example:8080": {"reachable": False, "latency_ms": 500.0, "error": "ECONNREFUSED"},
        }

        def fake_probe(parsed, *, timeout_ms=5000):
            key = parsed.server
            return {"proxy": key, "protocol": parsed.protocol, **table[key]}

        router = client.ProxyRouter(
            [
                "http://user:topsecret@p1.example:8080",
                "http://user:topsecret@p2.example:8080",
                "http://user:topsecret@p3.example:8080",
            ],
            strategy="fastest",
            cooldown_ms=30000,
            failure_threshold=2,
            now_ms=lambda: clock["now"],
            probe_fn=fake_probe,
        )

        probed = router.probe_all()
        self.assertEqual(probed[0]["proxy"], "http://p2.example:8080")
        self.assertEqual(router.select(), "http://user:topsecret@p2.example:8080")

        router.on_proxy_error({"proxy": "http://p2.example:8080", "message": "reset"})
        router.on_proxy_error({"proxy": "http://p2.example:8080", "message": "reset"})
        self.assertEqual(router.select(), "http://user:topsecret@p1.example:8080")
        self.assertNotIn("topsecret", str(router.stats()))

        clock["now"] += 31000.0
        self.assertEqual(router.select(), "http://user:topsecret@p2.example:8080")

    def test_round_robin_and_sticky(self):
        rr = client.ProxyRouter(["http://a:8080", "http://b:8080"], strategy="round-robin")
        self.assertEqual([rr.select(), rr.select(), rr.select()], ["http://a:8080", "http://b:8080", "http://a:8080"])

        sticky = client.ProxyRouter(["http://a:8080", "http://b:8080", "http://c:8080"], strategy="sticky")
        chosen = sticky.select("acct-42")
        self.assertEqual(sticky.select("acct-42"), chosen)
        self.assertEqual(sticky.launch_options("acct-42")["proxy"][0], chosen)

    def test_real_default_probe_against_local_socket(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(4)
        port = srv.getsockname()[1]
        try:
            router = client.ProxyRouter(["http://127.0.0.1:1", f"http://127.0.0.1:{port}"], strategy="fastest")
            results = router.probe_all(timeout_ms=1500)
            self.assertTrue(results[0]["reachable"])
            self.assertTrue(results[0]["ok"])
            self.assertEqual(results[0]["proxy"], f"http://127.0.0.1:{port}")
            self.assertFalse(results[1]["reachable"])
            self.assertEqual(router.select(), f"http://127.0.0.1:{port}")
        finally:
            srv.close()
