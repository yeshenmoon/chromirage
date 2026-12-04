"""Health-scored proxy router with circuit breaker cooldown and routing strategies."""

from __future__ import annotations

import concurrent.futures
import threading
import time
from typing import Any, Callable, Sequence

from ._proxy import _normalize_single_proxy, probe_proxy_endpoint

_VALID_STRATEGIES = frozenset({"failover", "fastest", "round-robin", "sticky"})


def _redact_endpoint(ep: Any) -> str:
    return ep.server


def _hash_string(text: str) -> int:
    h = 2166136261
    for ch in text:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return h


class ProxyRouter:
    """Latency-aware proxy pool with circuit breaker and failover/fastest/round-robin/sticky routing."""

    def __init__(
        self,
        proxies: Sequence[Any],
        *,
        strategy: str = "fastest",
        cooldown_ms: float = 60000,
        failure_threshold: int = 2,
        probe_timeout_ms: float = 5000,
        now_ms: Callable[[], float] | None = None,
        probe_fn: Callable[..., dict[str, Any]] | None = None,
    ):
        if not isinstance(proxies, (list, tuple)) or not proxies:
            raise TypeError("ProxyRouter requires a non-empty sequence of proxies")
        if strategy not in _VALID_STRATEGIES:
            raise TypeError(f"Unsupported strategy {strategy!r}; expected one of {sorted(_VALID_STRATEGIES)}")
        if isinstance(cooldown_ms, bool) or not isinstance(cooldown_ms, (int, float)) or cooldown_ms < 0:
            raise TypeError("cooldown_ms must be a non-negative number")
        if isinstance(failure_threshold, bool) or not isinstance(failure_threshold, int) or failure_threshold < 1:
            raise TypeError("failure_threshold must be an integer >= 1")
        if isinstance(probe_timeout_ms, bool) or not isinstance(probe_timeout_ms, (int, float)) or probe_timeout_ms <= 0:
            raise TypeError("probe_timeout_ms must be a positive number")

        self.strategy = strategy
        self._cooldown_ms = float(cooldown_ms)
        self._failure_threshold = failure_threshold
        self._probe_timeout_ms = float(probe_timeout_ms)
        self._now_ms = now_ms or (lambda: time.monotonic() * 1000.0)
        self._probe_fn = probe_fn or (
            lambda parsed, *, timeout_ms=5000: probe_proxy_endpoint(parsed, timeout=max(0.05, float(timeout_ms) / 1000.0))
        )
        self._lock = threading.Lock()
        self._rr_cursor = 0
        self._nodes: list[dict[str, Any]] = []

        for idx, raw in enumerate(proxies):
            parsed = _normalize_single_proxy(raw, None, f"proxies[{idx}]", allow_disabled=False)
            if parsed is None:
                raise TypeError(f"proxies[{idx}] cannot be None or direct:// in ProxyRouter")
            self._nodes.append(
                {
                    "index": idx,
                    "raw": raw,
                    "parsed": parsed,
                    "redacted": _redact_endpoint(parsed),
                    "ewma_latency_ms": None,
                    "last_latency_ms": None,
                    "success_count": 0,
                    "failure_count": 0,
                    "consecutive_failures": 0,
                    "open_until": 0.0,
                    "last_error": None,
                }
            )

    def _find_node(self, proxy_ref: Any) -> dict[str, Any] | None:
        if not isinstance(proxy_ref, str):
            for n in self._nodes:
                if n["raw"] == proxy_ref:
                    return n
            return None
        clean = proxy_ref.strip()
        for n in self._nodes:
            if n["redacted"] == clean or n["raw"] == clean:
                return n
            if isinstance(n["raw"], dict) and n["raw"].get("server") == clean:
                return n
        return None

    def _record_node_success(self, node: dict[str, Any] | None, latency_ms: float | None = None) -> None:
        if node is None:
            return
        node["success_count"] += 1
        node["consecutive_failures"] = 0
        node["open_until"] = 0.0
        node["last_error"] = None
        if isinstance(latency_ms, (int, float)) and not isinstance(latency_ms, bool) and latency_ms >= 0:
            node["last_latency_ms"] = float(latency_ms)
            prev = node["ewma_latency_ms"]
            node["ewma_latency_ms"] = (
                float(latency_ms) if prev is None else round(0.35 * float(latency_ms) + 0.65 * prev, 2)
            )

    def _record_node_failure(self, node: dict[str, Any] | None, error_message: str | None = None) -> None:
        if node is None:
            return
        node["failure_count"] += 1
        node["consecutive_failures"] += 1
        node["last_error"] = str(error_message) if error_message else "proxy error"
        if node["consecutive_failures"] >= self._failure_threshold and self._cooldown_ms > 0:
            node["open_until"] = self._now_ms() + self._cooldown_ms

    def record_success(self, proxy_ref: Any, latency_ms: float | None = None) -> None:
        with self._lock:
            self._record_node_success(self._find_node(proxy_ref), latency_ms)

    def record_failure(self, proxy_ref: Any, error_message: str | None = None) -> None:
        with self._lock:
            self._record_node_failure(self._find_node(proxy_ref), error_message)

    def probe_all(self, *, timeout_ms: float | None = None) -> list[dict[str, Any]]:
        t_ms = self._probe_timeout_ms if timeout_ms is None else float(timeout_ms)

        def _probe_one(node: dict[str, Any]) -> dict[str, Any]:
            raw = self._probe_fn(node["parsed"], timeout_ms=t_ms)
            reachable = bool(raw.get("reachable") if "reachable" in raw else raw.get("ok"))
            latency_ms = float(raw.get("latency_ms", 0.0))
            error = raw.get("error")
            normalized = {
                "proxy": raw.get("proxy") or raw.get("server") or node["redacted"],
                "server": raw.get("server") or raw.get("proxy") or node["redacted"],
                "protocol": raw.get("protocol") or node["parsed"].protocol,
                "reachable": reachable,
                "ok": reachable,
                "latency_ms": latency_ms,
                "error": error,
            }
            with self._lock:
                if reachable:
                    self._record_node_success(node, latency_ms)
                else:
                    self._record_node_failure(node, error)
            return normalized

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(len(self._nodes), 16)) as ex:
            results = list(ex.map(_probe_one, self._nodes))
        results.sort(key=lambda r: (0 if r["reachable"] else 1, r["latency_ms"]))
        return results

    def _order_nodes(self, session_key: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            ts = self._now_ms()
            healthy = [n for n in self._nodes if n["open_until"] <= ts]
            benched = sorted((n for n in self._nodes if n["open_until"] > ts), key=lambda n: n["open_until"])
            if self.strategy == "failover":
                ordered = list(healthy)
            elif self.strategy == "fastest":
                ordered = sorted(
                    healthy,
                    key=lambda n: (
                        float("inf") if n["ewma_latency_ms"] is None else n["ewma_latency_ms"],
                        n["index"],
                    ),
                )
            elif self.strategy == "round-robin":
                if len(healthy) <= 1:
                    ordered = list(healthy)
                else:
                    offset = self._rr_cursor % len(healthy)
                    self._rr_cursor = (self._rr_cursor + 1) % 1_000_000_000
                    ordered = healthy[offset:] + healthy[:offset]
            else:
                if len(healthy) <= 1 or not session_key:
                    ordered = list(healthy)
                else:
                    start = _hash_string(str(session_key)) % len(healthy)
                    ordered = healthy[start:] + healthy[:start]
            return ordered + benched

    def get_ordered_proxies(self, session_key: str | None = None) -> list[Any]:
        return [n["raw"] for n in self._order_nodes(session_key)]

    def select(self, session_key: str | None = None) -> Any:
        return self.get_ordered_proxies(session_key)[0]

    def on_proxy_error(self, event: dict[str, Any]) -> None:
        if not isinstance(event, dict):
            return
        proxy_ref = event.get("upstream") or event.get("proxy")
        if proxy_ref and proxy_ref != "direct":
            self.record_failure(proxy_ref, event.get("message") or event.get("code") or "upstream error")

    def launch_options(self, session_key: str | None = None) -> dict[str, Any]:
        return {
            "proxy": self.get_ordered_proxies(session_key),
            "on_proxy_error": self.on_proxy_error,
        }

    def stats(self) -> list[dict[str, Any]]:
        with self._lock:
            ts = self._now_ms()
            return [
                {
                    "proxy": n["redacted"],
                    "state": "open" if n["open_until"] > ts else "closed",
                    "latency_ms": n["ewma_latency_ms"],
                    "last_latency_ms": n["last_latency_ms"],
                    "success_count": n["success_count"],
                    "failure_count": n["failure_count"],
                    "consecutive_failures": n["consecutive_failures"],
                    "cooldown_remaining_ms": max(0.0, round(n["open_until"] - ts, 2)),
                    "last_error": n["last_error"],
                }
                for n in self._nodes
            ]
