"""Proxy parsing, environment resolution, and local forwarding bridge."""
from __future__ import annotations

import base64
import ipaddress
import math
import os
import socket
import ssl
import struct
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any
from urllib.parse import unquote, urlsplit

from ._tls_trust import load_ca_certificates

UNSET: Any = object()

_ALLOWED_PROXY_KEYS = frozenset({"server", "username", "password", "bypass"})
_SUPPORTED_PROTOCOLS = frozenset({"http", "https", "socks4", "socks4a", "socks5", "socks5h"})
_DEFAULT_PORTS = {
    "http": 80,
    "https": 443,
    "socks4": 1080,
    "socks4a": 1080,
    "socks5": 1080,
    "socks5h": 1080,
}
_MAX_HEADER_BYTES = 64 * 1024
_HANDSHAKE_TIMEOUT = 30.0
_UPSTREAM_DEAD_CHECK_INTERVAL = 0.25
_DEFAULT_HEALTH_CHECK_TIMEOUT = 5.0
_COPY_BUF_SIZE = 65536
_MAX_RECENT_ERRORS = 50
_WARN_DEDUP_WINDOW_SEC = 5.0


class ProxyUnreachableError(OSError):
    """Raised when pre-launch proxy health check finds no reachable upstream proxy."""

    def __init__(self, message: str, results: list[dict[str, Any]] | None = None):
        super().__init__(message)
        self.results: list[dict[str, Any]] = list(results or [])


@dataclass(frozen=True)
class ProxyEndpoint:
    protocol: str
    hostname: str
    port: int
    server: str
    username: str | None = None
    password: str | None = None
    bypass: str | None = None
    ca_pem: str | None = field(default=None, repr=False, compare=False)


@dataclass(frozen=True)
class ProxyPlan:
    mode: str  # "none" | "disabled" | "bridge"
    http_upstream: ProxyEndpoint | None = None
    https_upstream: ProxyEndpoint | None = None
    http_upstreams: tuple[ProxyEndpoint, ...] = ()
    https_upstreams: tuple[ProxyEndpoint, ...] = ()
    bypass_rules: tuple[str, ...] = ()
    chromium_bypass: str | None = None
    env_semantics: bool = False


def _has_control_chars(value: str) -> bool:
    return "\r" in value or "\n" in value or "\x00" in value


def _strip_brackets(host: str) -> str:
    if host.startswith("[") and host.endswith("]"):
        return host[1:-1]
    return host


def _format_authority(hostname: str, port: int) -> str:
    bare = _strip_brackets(hostname)
    return f"[{bare}]:{port}" if ":" in bare else f"{bare}:{port}"


def _validate_optional_str(value: Any, label: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or _has_control_chars(value):
        raise TypeError(f"{label} must be a string without control characters")
    return value


def _parse_proxy_url(raw: Any, label: str) -> ProxyEndpoint | None:
    if not isinstance(raw, str):
        raise TypeError(f"{label} must be a non-empty proxy URL string")
    trimmed = raw.strip()
    if not trimmed or _has_control_chars(trimmed):
        raise TypeError(f"{label} must be a valid non-empty proxy URL")
    lower = trimmed.lower()
    if lower in ("direct://", "direct:///"):
        return None
    if "://" not in trimmed:
        with_scheme = f"http://{trimmed}"
    else:
        with_scheme = trimmed
    parsed = urlsplit(with_scheme)
    protocol = parsed.scheme.lower()
    if protocol not in _SUPPORTED_PROTOCOLS:
        raise TypeError(f'{label}: unsupported proxy protocol "{protocol}"')
    hostname = parsed.hostname
    if not hostname:
        raise TypeError(f"{label}: proxy URL is missing a host")
    try:
        port = parsed.port if parsed.port is not None else _DEFAULT_PORTS[protocol]
    except ValueError as exc:
        raise TypeError(f'{label}: invalid proxy port in "{raw}"') from exc
    if not isinstance(port, int) or port <= 0 or port > 65535:
        raise TypeError(f'{label}: invalid proxy port in "{raw}"')
    has_embedded_auth = parsed.username is not None or parsed.password is not None
    username = unquote(parsed.username or "") if has_embedded_auth else None
    password = unquote(parsed.password or "") if has_embedded_auth else None
    return ProxyEndpoint(
        protocol=protocol,
        hostname=hostname,
        port=port,
        server=f"{protocol}://{_format_authority(hostname, port)}",
        username=username,
        password=password,
    )


def _split_bypass(raw: str | None) -> list[str]:
    if not raw:
        return []
    parts: list[str] = []
    for chunk in raw.replace(";", ",").split(","):
        item = chunk.strip()
        if item:
            parts.append(item)
    return parts


def _format_chromium_bypass(entries: list[str]) -> str | None:
    if not entries:
        return None
    seen: set[str] = set()
    unique: list[str] = []
    for entry in entries:
        if entry not in seen:
            seen.add(entry)
            unique.append(entry)
    return ",".join(unique)


def _normalize_single_proxy(
    proxy: Any, top_bypass: str | None, label: str, *, allow_disabled: bool = True
) -> ProxyEndpoint | str:
    bypass = top_bypass
    if isinstance(proxy, str):
        parsed = _parse_proxy_url(proxy, label)
        if parsed is None:
            if not allow_disabled:
                raise TypeError(f"{label}: direct:// cannot be mixed inside a proxy list")
            return "disabled"
    elif isinstance(proxy, Mapping):
        unknown = set(proxy.keys()) - _ALLOWED_PROXY_KEYS
        if unknown:
            raise TypeError(f"{label}: unsupported option(s): {', '.join(sorted(str(k) for k in unknown))}")
        if "server" not in proxy:
            raise TypeError(f"{label} mapping requires a 'server' key")
        parsed = _parse_proxy_url(proxy["server"], f"{label}.server")
        username = _validate_optional_str(proxy.get("username"), f"{label}.username")
        password = _validate_optional_str(proxy.get("password"), f"{label}.password")
        nested_bypass = _validate_optional_str(proxy.get("bypass"), f"{label}.bypass")
        if parsed is None:
            if not allow_disabled:
                raise TypeError(f"{label}: direct:// cannot be mixed inside a proxy list")
            if username is not None or password is not None:
                raise TypeError(f"{label}: direct:// does not accept credentials")
            return "disabled"
        parsed = ProxyEndpoint(
            protocol=parsed.protocol,
            hostname=parsed.hostname,
            port=parsed.port,
            server=parsed.server,
            username=username if username is not None else parsed.username,
            password=password if password is not None else parsed.password,
        )
        if nested_bypass is not None:
            bypass = nested_bypass
    else:
        raise TypeError(f"{label} must be a proxy URL string, a dict, a list of proxies, or None")

    if parsed.protocol in ("socks4", "socks4a") and (parsed.username or parsed.password):
        raise TypeError(f"{label}: {parsed.protocol} proxy protocol does not support authentication")
    if parsed.protocol in ("socks5", "socks5h"):
        if parsed.username and len(parsed.username.encode("utf-8")) > 255:
            raise TypeError(f"{label}.username exceeds SOCKS5 255-byte limit")
        if parsed.password and len(parsed.password.encode("utf-8")) > 255:
            raise TypeError(f"{label}.password exceeds SOCKS5 255-byte limit")

    return ProxyEndpoint(
        protocol=parsed.protocol,
        hostname=parsed.hostname,
        port=parsed.port,
        server=parsed.server,
        username=parsed.username,
        password=parsed.password,
        bypass=bypass,
    )


def _normalize_proxy_input(
    proxy: Any, proxy_bypass: str | None, label: str = "proxy"
) -> tuple[ProxyEndpoint, ...] | str | None:
    """Returns UNSET if omitted, 'disabled' if disabled, or tuple[ProxyEndpoint, ...]."""
    top_bypass = _validate_optional_str(proxy_bypass, "proxy_bypass")
    if proxy is UNSET:
        return UNSET
    if proxy is None:
        return "disabled"
    if isinstance(proxy, Sequence) and not isinstance(proxy, (str, bytes, bytearray)):
        if len(proxy) == 0:
            raise TypeError(f"{label} sequence must contain at least one proxy")
        items: list[ProxyEndpoint] = []
        bypass_parts = _split_bypass(top_bypass)
        for idx, entry in enumerate(proxy):
            normalized = _normalize_single_proxy(entry, None, f"{label}[{idx}]", allow_disabled=False)
            assert isinstance(normalized, ProxyEndpoint)
            if normalized.bypass:
                bypass_parts.extend(_split_bypass(normalized.bypass))
            items.append(normalized)
        merged_bypass = _format_chromium_bypass(bypass_parts)
        return tuple(
            ProxyEndpoint(
                protocol=ep.protocol,
                hostname=ep.hostname,
                port=ep.port,
                server=ep.server,
                username=ep.username,
                password=ep.password,
                bypass=merged_bypass,
            )
            for ep in items
        )
    single = _normalize_single_proxy(proxy, top_bypass, label, allow_disabled=True)
    if single == "disabled":
        return "disabled"
    assert isinstance(single, ProxyEndpoint)
    return (single,)


def _is_proxy_debug_enabled() -> bool:
    return os.environ.get("LOCAL_CHROMIUM_DEBUG_PROXY", "").lower() in ("1", "true", "yes")


def _is_silent_proxy_errors() -> bool:
    return os.environ.get("LOCAL_CHROMIUM_SILENT_PROXY_ERRORS", "").lower() in ("1", "true", "yes")


def _debug_proxy_log(message: str) -> None:
    if _is_proxy_debug_enabled():
        sys.stderr.write(f"[local-chromium proxy] {message}\n")
        sys.stderr.flush()


def _describe_upstream(upstream: ProxyEndpoint | None) -> str:
    if upstream is None:
        return "direct"
    auth_tag = " (with auth)" if (upstream.username is not None or upstream.password is not None) else ""
    return f"{upstream.server}{auth_tag}"


def _read_env_value(env: Mapping[str, str], lower: str, upper: str) -> str | None:
    for key in (lower, upper):
        value = env.get(key)
        if isinstance(value, str):
            trimmed = value.strip()
            if trimmed:
                return trimmed
    return None


def _try_parse_env_proxy(raw: str | None) -> ProxyEndpoint | None:
    if not raw:
        return None
    try:
        return _parse_proxy_url(raw, "environment proxy")
    except TypeError:
        return None


def resolve_proxy_plan(
    proxy: Any = UNSET,
    proxy_bypass: str | None = None,
    *,
    allow_env: bool = True,
    env: Mapping[str, str] | None = None,
    label: str = "proxy",
) -> ProxyPlan:
    normalized = _normalize_proxy_input(proxy, proxy_bypass, label)
    if normalized is not UNSET:
        if normalized == "disabled":
            return ProxyPlan(mode="disabled")
        assert isinstance(normalized, tuple)
        bypass_rules = _split_bypass(normalized[0].bypass)
        return ProxyPlan(
            mode="bridge",
            http_upstream=normalized[0],
            https_upstream=normalized[0],
            http_upstreams=normalized,
            https_upstreams=normalized,
            bypass_rules=tuple(bypass_rules),
            chromium_bypass=_format_chromium_bypass(bypass_rules),
            env_semantics=False,
        )

    if not allow_env:
        return ProxyPlan(mode="none")

    environ = os.environ if env is None else env
    raw_no_proxy = _read_env_value(environ, "no_proxy", "NO_PROXY")
    bypass_entries = _split_bypass(raw_no_proxy) + _split_bypass(proxy_bypass)

    http_proxy = _try_parse_env_proxy(_read_env_value(environ, "http_proxy", "HTTP_PROXY"))
    https_proxy = _try_parse_env_proxy(_read_env_value(environ, "https_proxy", "HTTPS_PROXY"))
    all_proxy = _try_parse_env_proxy(_read_env_value(environ, "all_proxy", "ALL_PROXY"))
    http_upstream = http_proxy or all_proxy
    https_upstream = https_proxy or all_proxy
    if http_upstream is None and https_upstream is None:
        return ProxyPlan(mode="none")
    if "*" in bypass_entries:
        return ProxyPlan(mode="disabled")

    has_loopback = any(
        entry.lower() in ("<-loopback>", "<loopback>", "localhost", "127.0.0.1", "::1", "[::1]")
        for entry in bypass_entries
    )
    chromium_entries = bypass_entries if has_loopback else ["localhost", "127.0.0.1", "::1", *bypass_entries]
    return ProxyPlan(
        mode="bridge",
        http_upstream=http_upstream,
        https_upstream=https_upstream,
        http_upstreams=(http_upstream,) if http_upstream is not None else (),
        https_upstreams=(https_upstream,) if https_upstream is not None else (),
        bypass_rules=tuple(bypass_entries),
        chromium_bypass=_format_chromium_bypass(chromium_entries),
        env_semantics=True,
    )


def _split_host_port_rule(rule: str) -> tuple[str, int | None]:
    if rule.startswith("["):
        end = rule.find("]")
        if end == -1:
            return rule, None
        host = rule[1:end]
        rest = rule[end + 1 :]
        if rest.startswith(":") and rest[1:].isdigit():
            return host, int(rest[1:])
        return host, None
    if rule.count(":") == 1:
        host, port_str = rule.split(":", 1)
        if port_str.isdigit():
            return host, int(port_str)
    return rule, None


def should_bypass_host(hostname: str, port: int, rules: tuple[str, ...], *, env_semantics: bool = False) -> bool:
    if not rules:
        return False
    target_host = _strip_brackets(hostname).lower()
    target_ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None = None
    try:
        target_ip = ipaddress.ip_address(target_host)
    except ValueError:
        pass

    for raw_rule in rules:
        rule = raw_rule.strip()
        if not rule:
            continue
        lower = rule.lower()
        if lower == "*":
            return True
        if lower == "<-loopback>":
            continue
        if lower == "<loopback>":
            if target_host == "localhost" or (target_ip is not None and target_ip.is_loopback):
                return True
            continue
        if lower == "<local>":
            if "." not in target_host and ":" not in target_host:
                return True
            continue
        if "/" in rule and target_ip is not None:
            try:
                if target_ip in ipaddress.ip_network(rule, strict=False):
                    return True
            except ValueError:
                pass
            continue

        rule_host, rule_port = _split_host_port_rule(lower)
        if rule_port is not None and rule_port != port:
            continue
        if not rule_host:
            continue
        if rule_host == "*":
            return True
        if rule_host.startswith("*."):
            suffix = rule_host[1:]  # ".example.com"
            if target_host.endswith(suffix) or (env_semantics and target_host == suffix[1:]):
                return True
            continue
        if rule_host.startswith("."):
            if target_host == rule_host[1:] or target_host.endswith(rule_host):
                return True
            continue
        if target_host == rule_host:
            return True
        if env_semantics and target_ip is None and target_host.endswith(f".{rule_host}"):
            return True
    return False


def _basic_auth_header(upstream: ProxyEndpoint) -> str | None:
    if upstream.username is None and upstream.password is None:
        return None
    raw = f"{upstream.username or ''}:{upstream.password or ''}".encode("utf-8")
    return f"Basic {base64.b64encode(raw).decode('ascii')}"


def _create_proxy_ssl_context(ca_pem: str | None = None) -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if ca_pem:
        ctx.load_verify_locations(cadata=ca_pem)
    try:
        ctx.set_alpn_protocols(["http/1.1"])
    except (NotImplementedError, ssl.SSLError):
        pass
    for env_key in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE"):
        ca_path = os.environ.get(env_key)
        if ca_path and os.path.isfile(ca_path):
            try:
                ctx.load_verify_locations(cafile=ca_path)
            except (OSError, ssl.SSLError):
                pass
    return ctx


def _is_valid_authority_host(host: str) -> bool:
    if not host or _has_control_chars(host):
        return False
    return not any(ch in host for ch in " \t@/?#\\")


def _parse_authority(authority: str, default_port: int = 443) -> tuple[str, int] | None:
    if not authority or _has_control_chars(authority):
        return None
    if authority.startswith("["):
        end = authority.find("]")
        if end == -1:
            return None
        host = authority[1:end]
        rest = authority[end + 1 :]
        if rest == "":
            port = default_port
        elif rest.startswith(":") and rest[1:].isdigit():
            port = int(rest[1:])
        else:
            return None
    elif ":" in authority:
        host, port_str = authority.rsplit(":", 1)
        if not port_str.isdigit():
            return None
        port = int(port_str)
    else:
        host, port = authority, default_port
    if not _is_valid_authority_host(host) or port <= 0 or port > 65535:
        return None
    return host, port


def _recv_exact(sock: socket.socket, count: int, buf: bytearray) -> bytes:
    while len(buf) < count:
        chunk = sock.recv(max(4096, count - len(buf)))
        if not chunk:
            raise EOFError("Unexpected EOF during proxy handshake")
        buf.extend(chunk)
    out = bytes(buf[:count])
    del buf[:count]
    return out


def _recv_until_header_end(sock: socket.socket, buf: bytearray) -> bytes:
    while True:
        idx = buf.find(b"\r\n\r\n")
        delim_len = 4
        if idx == -1:
            idx = buf.find(b"\n\n")
            delim_len = 2
        if idx != -1:
            headers = bytes(buf[:idx])
            del buf[: idx + delim_len]
            return headers
        if len(buf) > _MAX_HEADER_BYTES:
            raise ValueError("HTTP headers exceeded limit")
        chunk = sock.recv(4096)
        if not chunk:
            raise EOFError("Unexpected EOF reading HTTP headers")
        buf.extend(chunk)


class _ProxyHttpError(Exception):
    def __init__(self, status: int, reason: str):
        super().__init__(f"HTTP {status} {reason}")
        self.status = status
        self.reason = reason


def _is_retryable_proxy_error(exc: Exception) -> bool:
    if isinstance(exc, _ProxyHttpError):
        return exc.status == 407 or exc.status >= 500
    return True


def _endpoint_key(ep: ProxyEndpoint) -> tuple[str, str | None, str | None]:
    return (ep.server, ep.username, ep.password)


def validate_health_check_option(option: Any, label: str = "proxy_health_check") -> dict[str, Any] | None:
    if option is None or option is False:
        return None
    if option is True:
        return {"timeout": _DEFAULT_HEALTH_CHECK_TIMEOUT, "target": None}
    if isinstance(option, Mapping):
        allowed = {"timeout", "target"}
        unknown = set(option.keys()) - allowed
        if unknown:
            raise TypeError(f"{label}: unsupported option(s): {', '.join(sorted(str(k) for k in unknown))}")
        timeout = option.get("timeout", _DEFAULT_HEALTH_CHECK_TIMEOUT)
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise TypeError(f"{label}.timeout must be a positive finite number in seconds")
        target = _validate_optional_str(option.get("target"), f"{label}.target")
        if target is not None and _parse_authority(target, 443) is None:
            raise TypeError(f"{label}.target must be a valid host:port authority")
        return {"timeout": float(timeout), "target": target}
    raise TypeError(f"{label} must be a bool or dict with optional 'timeout' and 'target' keys")


def probe_proxy_endpoint(
    upstream: ProxyEndpoint, *, timeout: float = _DEFAULT_HEALTH_CHECK_TIMEOUT, target: str | None = None
) -> dict[str, Any]:
    start = time.monotonic()
    sock: socket.socket | None = None
    try:
        sock = socket.create_connection((upstream.hostname, upstream.port), timeout=timeout)
        sock.settimeout(timeout)
        if upstream.protocol == "https":
            ctx = _create_proxy_ssl_context(upstream.ca_pem)
            sock = ctx.wrap_socket(sock, server_hostname=upstream.hostname)
        if target is not None:
            parsed_target = _parse_authority(target, 443)
            if parsed_target is None:
                raise TypeError(f'Invalid health check target "{target}"')
            target_host, target_port = parsed_target
            if upstream.protocol in ("http", "https"):
                authority = _format_authority(target_host, target_port)
                lines = [f"CONNECT {authority} HTTP/1.1", f"Host: {authority}", "Proxy-Connection: keep-alive"]
                auth = _basic_auth_header(upstream)
                if auth:
                    lines.append(f"Proxy-Authorization: {auth}")
                sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin1"))
                buf = bytearray()
                while True:
                    hdr = _recv_until_header_end(sock, buf)
                    first_line = hdr.split(b"\n", 1)[0].strip(b"\r").decode("latin1", errors="replace")
                    parts = first_line.split(" ", 2)
                    if len(parts) < 2 or not parts[0].upper().startswith("HTTP/") or not parts[1].isdigit():
                        raise _ProxyHttpError(502, "Bad Gateway")
                    status = int(parts[1])
                    reason = parts[2].strip() if len(parts) > 2 and parts[2].strip() else "Proxy Error"
                    if 100 <= status < 200 and status != 101:
                        continue
                    if status < 200 or status >= 300:
                        raise _ProxyHttpError(status, reason)
                    break
            elif upstream.protocol in ("socks5", "socks5h"):
                buf = bytearray()
                has_auth = upstream.username is not None or upstream.password is not None
                sock.sendall(b"\x05\x02\x00\x02" if has_auth else b"\x05\x01\x00")
                reply = _recv_exact(sock, 2, buf)
                if reply[0] != 0x05:
                    raise _ProxyHttpError(502, "Bad Gateway")
                method = reply[1]
                if method == 0xFF:
                    raise _ProxyHttpError(407, "Proxy Authentication Required")
                if method == 0x02:
                    u = (upstream.username or "").encode("utf-8")
                    p = (upstream.password or "").encode("utf-8")
                    sock.sendall(bytes([0x01, len(u)]) + u + bytes([len(p)]) + p)
                    if _recv_exact(sock, 2, buf)[1] != 0x00:
                        raise _ProxyHttpError(407, "Proxy Authentication Required")
                elif method != 0x00:
                    raise _ProxyHttpError(502, "Bad Gateway")
                bare = _strip_brackets(target_host)
                try:
                    ip_obj = ipaddress.ip_address(bare)
                except ValueError:
                    ip_obj = None
                if isinstance(ip_obj, ipaddress.IPv4Address):
                    addr_part = b"\x01" + ip_obj.packed
                elif isinstance(ip_obj, ipaddress.IPv6Address):
                    addr_part = b"\x04" + ip_obj.packed
                else:
                    hb = bare.encode("utf-8")
                    addr_part = bytes([0x03, len(hb)]) + hb
                sock.sendall(b"\x05\x01\x00" + addr_part + struct.pack("!H", target_port))
                head = _recv_exact(sock, 4, buf)
                if head[0] != 0x05 or head[1] != 0x00:
                    raise _ProxyHttpError(403 if head[1] == 0x02 else 502, "SOCKS5 connect failed")
            elif upstream.protocol in ("socks4", "socks4a"):
                buf = bytearray()
                bare = _strip_brackets(target_host)
                try:
                    ip_obj = ipaddress.ip_address(bare)
                except ValueError:
                    ip_obj = None
                if isinstance(ip_obj, ipaddress.IPv4Address):
                    req = b"\x04\x01" + struct.pack("!H", target_port) + ip_obj.packed + b"\x00"
                else:
                    req = b"\x04\x01" + struct.pack("!H", target_port) + b"\x00\x00\x00\x01\x00" + bare.encode("utf-8") + b"\x00"
                sock.sendall(req)
                if _recv_exact(sock, 8, buf)[1] != 0x5A:
                    raise _ProxyHttpError(502, "SOCKS4 connect failed")
        elif upstream.protocol in ("socks5", "socks5h"):
            buf = bytearray()
            has_auth = upstream.username is not None or upstream.password is not None
            sock.sendall(b"\x05\x02\x00\x02" if has_auth else b"\x05\x01\x00")
            reply = _recv_exact(sock, 2, buf)
            if reply[0] != 0x05:
                raise _ProxyHttpError(502, "Bad Gateway")
            method = reply[1]
            if method == 0xFF:
                raise _ProxyHttpError(407, "Proxy Authentication Required")
            if method == 0x02:
                u = (upstream.username or "").encode("utf-8")
                p = (upstream.password or "").encode("utf-8")
                sock.sendall(bytes([0x01, len(u)]) + u + bytes([len(p)]) + p)
                if _recv_exact(sock, 2, buf)[1] != 0x00:
                    raise _ProxyHttpError(407, "Proxy Authentication Required")
            elif method != 0x00:
                raise _ProxyHttpError(502, "Bad Gateway")
        return {
            "server": upstream.server,
            "ok": True,
            "latency_ms": round((time.monotonic() - start) * 1000, 1),
        }
    except Exception as exc:
        out: dict[str, Any] = {
            "server": upstream.server,
            "ok": False,
            "latency_ms": round((time.monotonic() - start) * 1000, 1),
            "error": str(exc),
        }
        if isinstance(exc, _ProxyHttpError):
            out["status_code"] = exc.status
        return out
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def _annotate_plan_ca(plan: ProxyPlan, ca_pem: str | None) -> ProxyPlan:
    if not ca_pem or plan.mode != "bridge":
        return plan

    def tag(ep: ProxyEndpoint | None) -> ProxyEndpoint | None:
        return replace(ep, ca_pem=ca_pem) if ep is not None else None

    return replace(
        plan,
        http_upstream=tag(plan.http_upstream),
        https_upstream=tag(plan.https_upstream),
        http_upstreams=tuple(tag(ep) for ep in plan.http_upstreams),
        https_upstreams=tuple(tag(ep) for ep in plan.https_upstreams),
    )


def check_proxy_health(
    proxy: Any = UNSET,
    *,
    proxy_bypass: str | None = None,
    timeout: float = _DEFAULT_HEALTH_CHECK_TIMEOUT,
    target: str | None = None,
    env: Mapping[str, str] | None = None,
    ca_cert_path: str | os.PathLike | None = None,
) -> dict[str, Any]:
    """Probe configured upstream proxies. ``proxy`` is the proxy itself (str, dict with ``server``, or a list)."""
    if isinstance(proxy, Mapping) and ({"proxy", "timeout", "timeout_ms", "fail_on_unreachable"} & set(proxy)):
        raise TypeError(
            "check_proxy_health(proxy, *, timeout=...): the first argument is the proxy itself, not an options "
            "mapping. Use check_proxy_health(opts['proxy'], timeout=..., ca_cert_path=...)."
        )
    validated = validate_health_check_option({"timeout": timeout, "target": target}, "check_proxy_health")
    assert validated is not None
    ca_trust = load_ca_certificates(ca_cert_path, "ca_cert_path") if ca_cert_path is not None else None
    plan = _annotate_plan_ca(resolve_proxy_plan(proxy, proxy_bypass, env=env), ca_trust["pem"] if ca_trust else None)
    if plan.mode != "bridge":
        return {"mode": plan.mode, "ok": True, "healthy": [], "results": []}
    unique: list[ProxyEndpoint] = []
    seen: set[tuple[str, str | None, str | None]] = set()
    for ep in (*plan.https_upstreams, *plan.http_upstreams):
        key = _endpoint_key(ep)
        if key not in seen:
            seen.add(key)
            unique.append(ep)
    results = [probe_proxy_endpoint(ep, timeout=validated["timeout"], target=validated["target"]) for ep in unique]
    healthy = [item["server"] for item in results if item["ok"]]
    return {"mode": plan.mode, "ok": len(healthy) > 0, "healthy": healthy, "results": results}


class LocalProxyBridge:
    """Loopback HTTP/CONNECT proxy forwarding to HTTP, HTTPS, SOCKS5, or SOCKS4 upstreams with failover."""

    def __init__(
        self,
        plan: ProxyPlan,
        *,
        on_proxy_error: Callable[[dict[str, Any]], None] | None = None,
        ca_pem: str | None = None,
    ):
        self._plan = plan
        self._ca_pem = ca_pem
        self._on_proxy_error = on_proxy_error
        self._error_count = 0
        self._upstream_error_count = 0
        self._success_count = 0
        self._consecutive_upstream_errors = 0
        self._last_success_at: str | None = None
        self._last_error_at: str | None = None
        self._upstream_reachable: bool | None = None
        self._last_probe: dict[str, Any] | None = None
        self._http_list: list[ProxyEndpoint] = list(
            plan.http_upstreams or ((plan.http_upstream,) if plan.http_upstream is not None else ())
        )
        self._https_list: list[ProxyEndpoint] = list(
            plan.https_upstreams or ((plan.https_upstream,) if plan.https_upstream is not None else ())
        )
        self._active_http_idx = 0
        self._active_https_idx = 0
        self._failovers = 0
        self._recent_errors: deque[dict[str, Any]] = deque(maxlen=_MAX_RECENT_ERRORS)
        self._last_error: dict[str, Any] | None = None
        self._warn_timestamps: dict[str, float] = {}
        self._dead_check_at: dict[Any, float] = {}
        self._lock = threading.Lock()
        self._sockets: set[socket.socket] = set()
        self._closed = False
        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(128)
        self.port: int = self._server.getsockname()[1]
        self.url: str = f"http://127.0.0.1:{self.port}"
        self._accept_thread = threading.Thread(
            target=self._accept_loop, name="local-chromium-proxy-bridge", daemon=True
        )
        self._accept_thread.start()

    def get_diagnostics(self) -> dict[str, Any]:
        with self._lock:
            return {
                "url": self.url,
                "port": self.port,
                "active_http_upstream": self._http_list[self._active_http_idx].server if self._http_list else None,
                "active_https_upstream": self._https_list[self._active_https_idx].server if self._https_list else None,
                "http_upstreams": [ep.server for ep in self._http_list],
                "https_upstreams": [ep.server for ep in self._https_list],
                "failovers": self._failovers,
                "upstream_count": len({_endpoint_key(ep) for ep in (*self._https_list, *self._http_list)}),
                "failover_configured": max(len(self._http_list), len(self._https_list)) > 1,
                "error_count": self._error_count,
                "upstream_error_count": self._upstream_error_count,
                "success_count": self._success_count,
                "consecutive_upstream_errors": self._consecutive_upstream_errors,
                "upstream_reachable": self._upstream_reachable,
                "last_success_at": self._last_success_at,
                "last_error_at": self._last_error_at,
                "last_probe": dict(self._last_probe) if self._last_probe else None,
                "last_error": dict(self._last_error) if self._last_error else None,
                "recent_errors": [dict(e) for e in self._recent_errors],
            }

    def probe_upstreams(self, *, timeout: float = 2.0) -> dict[str, Any]:
        """Live-probe every configured upstream proxy (no traffic through the bridge)."""
        unique: list[ProxyEndpoint] = []
        seen: set[tuple[str, str | None, str | None]] = set()
        for ep in (*self._https_list, *self._http_list):
            key = _endpoint_key(ep)
            if key not in seen:
                seen.add(key)
                unique.append(ep)
        results = [probe_proxy_endpoint(ep, timeout=timeout) for ep in unique]
        reachable = [item["server"] for item in results if item["ok"]]
        probe = {
            "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "timeout": timeout,
            "upstream_count": len(unique),
            "results": results,
            "reachable": reachable,
            "any_reachable": bool(reachable),
            "all_unreachable": bool(unique) and not reachable,
        }
        if unique:
            with self._lock:
                self._upstream_reachable = probe["any_reachable"]
                self._last_probe = probe
        return probe

    def _mark_upstream_ok(self, upstream: ProxyEndpoint | None) -> None:
        if upstream is None:
            return
        with self._lock:
            self._success_count += 1
            self._consecutive_upstream_errors = 0
            self._upstream_reachable = True
            self._last_success_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    @staticmethod
    def _failover_note(upstream: ProxyEndpoint | None, failed_over_to: ProxyEndpoint | None, upstream_count: int) -> str:
        if upstream is None:
            return "direct connection (no upstream proxy involved); no failover applies"
        if failed_over_to is not None:
            return f"upstream {upstream.server} failed; failing over to {failed_over_to.server}"
        if upstream_count <= 1:
            return f"single upstream proxy {upstream.server} configured; no backup proxy, so no failover is possible"
        return (
            f"all {upstream_count} configured upstream proxies failed (last tried {upstream.server}); "
            "no failover remaining"
        )

    def _record_error(
        self,
        *,
        kind: str,
        target: str,
        upstream: ProxyEndpoint | None,
        exc: Exception,
        failed_over_to: ProxyEndpoint | None = None,
        upstream_count: int = 0,
    ) -> None:
        # Closing the bridge tears down every live tunnel by shutting its sockets down. Those closes
        # are our own doing (typically right after the browser they served has exited) and must not
        # be recorded as upstream failures — mirror of the `bridgeClosing` gate in proxy.js.
        with self._lock:
            if self._closed:
                return
        event: dict[str, Any] = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "kind": kind,
            "target": target,
            "upstream": upstream.server if upstream is not None else "direct",
            "status_code": exc.status if isinstance(exc, _ProxyHttpError) else None,
            "message": str(exc),
            "failed_over_to": failed_over_to.server if failed_over_to is not None else None,
            "failover_to": failed_over_to.server if failed_over_to is not None else None,
            "failover_configured": upstream_count > 1,
            "single_upstream": upstream is not None and upstream_count == 1,
            "note": self._failover_note(upstream, failed_over_to, upstream_count),
        }
        should_warn = False
        fail_note = f"; failing over to {_describe_upstream(failed_over_to)}" if failed_over_to is not None else ""
        log_line = f"{kind} {target} via {_describe_upstream(upstream)} failed: {exc}{fail_note}"
        with self._lock:
            self._last_error = event
            self._last_error_at = event["timestamp"]
            self._error_count += 1
            if upstream is not None:
                self._upstream_error_count += 1
                self._consecutive_upstream_errors += 1
                self._upstream_reachable = False
            self._recent_errors.append(event)
            if upstream is not None and not _is_proxy_debug_enabled() and not _is_silent_proxy_errors():
                key = f"{upstream.server}|{exc}|{failed_over_to.server if failed_over_to else ''}"
                now = time.monotonic()
                if now - self._warn_timestamps.get(key, 0.0) >= _WARN_DEDUP_WINDOW_SEC:
                    self._warn_timestamps[key] = now
                    should_warn = True
        if self._on_proxy_error is not None:
            try:
                self._on_proxy_error(dict(event))
            except Exception:
                pass
        if _is_proxy_debug_enabled():
            _debug_proxy_log(log_line)
        elif should_warn:
            sys.stderr.write(f"[local-chromium proxy] {log_line}\n")
            sys.stderr.flush()

    def _open_tunnel_with_failover(
        self,
        candidates: list[ProxyEndpoint],
        is_https: bool,
        kind: str,
        target_host: str,
        target_port: int,
    ) -> tuple[socket.socket, bytes, ProxyEndpoint | None]:
        if not candidates:
            try:
                sock, extra = self._open_tunnel(None, target_host, target_port)
            except Exception as exc:
                self._record_error(
                    kind=kind,
                    target=_format_authority(target_host, target_port),
                    upstream=None,
                    exc=exc,
                )
                raise
            return sock, extra, None
        with self._lock:
            start_idx = self._active_https_idx if is_https else self._active_http_idx
        last_exc: Exception | None = None
        for attempt in range(len(candidates)):
            idx = (start_idx + attempt) % len(candidates)
            ep = candidates[idx]
            try:
                result = self._open_tunnel(ep, target_host, target_port)
                if idx != start_idx:
                    with self._lock:
                        if is_https:
                            self._active_https_idx = idx
                        else:
                            self._active_http_idx = idx
                        self._failovers += 1
                self._mark_upstream_ok(ep)
                return result[0], result[1], ep
            except Exception as exc:
                last_exc = exc
                has_next = (attempt + 1 < len(candidates)) and _is_retryable_proxy_error(exc)
                next_ep = candidates[(start_idx + attempt + 1) % len(candidates)] if has_next else None
                self._record_error(
                    kind=kind,
                    target=_format_authority(target_host, target_port),
                    upstream=ep,
                    exc=exc,
                    failed_over_to=next_ep,
                    upstream_count=len(candidates),
                )
                if not has_next:
                    raise
        assert last_exc is not None
        raise last_exc

    def _track(self, sock: socket.socket) -> socket.socket:
        with self._lock:
            if self._closed:
                try:
                    sock.close()
                except OSError:
                    pass
                raise OSError("Proxy bridge closed")
            self._sockets.add(sock)
        return sock

    def _untrack(self, sock: socket.socket) -> None:
        with self._lock:
            self._sockets.discard(sock)
        try:
            sock.close()
        except OSError:
            pass

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            active = list(self._sockets)
            self._sockets.clear()
        try:
            self._server.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._server.close()
        except OSError:
            pass
        for sock in active:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass
        if threading.current_thread() is not self._accept_thread:
            self._accept_thread.join(timeout=1.0)

    def _accept_loop(self) -> None:
        while not self._closed:
            try:
                client, _ = self._server.accept()
            except OSError:
                break
            try:
                client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            try:
                self._track(client)
            except OSError:
                break
            thread = threading.Thread(target=self._handle_client, args=(client,), daemon=True)
            thread.start()

    def _connect_upstream_tcp(self, host: str, port: int) -> socket.socket:
        sock = socket.create_connection((host, port), timeout=_HANDSHAKE_TIMEOUT)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        return self._track(sock)

    def _connect_upstream_http(self, upstream: ProxyEndpoint) -> socket.socket:
        raw_sock = self._connect_upstream_tcp(upstream.hostname, upstream.port)
        if upstream.protocol != "https":
            return raw_sock
        ctx = _create_proxy_ssl_context(upstream.ca_pem)
        try:
            tls_sock = ctx.wrap_socket(raw_sock, server_hostname=upstream.hostname)
        except Exception:
            self._untrack(raw_sock)
            raise
        with self._lock:
            self._sockets.discard(raw_sock)
            if self._closed:
                try:
                    tls_sock.close()
                except OSError:
                    pass
                raise OSError("Proxy bridge closed")
            self._sockets.add(tls_sock)
        return tls_sock

    def _open_http_proxy_tunnel(
        self, upstream: ProxyEndpoint, target_host: str, target_port: int
    ) -> tuple[socket.socket, bytes]:
        sock = self._connect_upstream_http(upstream)
        try:
            authority = _format_authority(target_host, target_port)
            lines = [
                f"CONNECT {authority} HTTP/1.1",
                f"Host: {authority}",
                "Proxy-Connection: keep-alive",
            ]
            auth = _basic_auth_header(upstream)
            if auth:
                lines.append(f"Proxy-Authorization: {auth}")
            req_bytes = ("\r\n".join(lines) + "\r\n\r\n").encode("latin1")
            sock.sendall(req_bytes)

            buf = bytearray()
            while True:
                header_bytes = _recv_until_header_end(sock, buf)
                raw_lines = header_bytes.split(b"\n")
                first_line = raw_lines[0].strip(b"\r").decode("latin1", errors="replace")
                parts = first_line.split(" ", 2)
                if len(parts) < 2 or not parts[0].upper().startswith("HTTP/") or not parts[1].isdigit():
                    raise _ProxyHttpError(502, "Bad Gateway")
                status = int(parts[1])
                reason = parts[2].strip() if len(parts) > 2 and parts[2].strip() else "Proxy Error"
                if 100 <= status < 200 and status != 101:
                    continue
                break
            if status < 200 or status >= 300:
                auth_scheme = ""
                for raw_line in raw_lines[1:]:
                    line = raw_line.strip(b"\r").decode("latin1", errors="replace")
                    if line.lower().startswith("proxy-authenticate:"):
                        scheme_tokens = line.split(":", 1)[1].strip().split()
                        if scheme_tokens:
                            auth_scheme = f" (Proxy-Authenticate: {scheme_tokens[0]})"
                        break
                _debug_proxy_log(
                    f"CONNECT {authority} via {_describe_upstream(upstream)} rejected: HTTP {status} {reason}{auth_scheme}"
                )
                raise _ProxyHttpError(status, reason)
            sock.settimeout(None)
            return sock, bytes(buf)
        except Exception:
            self._untrack(sock)
            raise

    def _open_socks5_tunnel(
        self, upstream: ProxyEndpoint, target_host: str, target_port: int
    ) -> tuple[socket.socket, bytes]:
        sock = self._connect_upstream_tcp(upstream.hostname, upstream.port)
        try:
            buf = bytearray()
            has_auth = upstream.username is not None or upstream.password is not None
            sock.sendall(b"\x05\x02\x00\x02" if has_auth else b"\x05\x01\x00")
            reply = _recv_exact(sock, 2, buf)
            if reply[0] != 0x05:
                raise _ProxyHttpError(502, "Bad Gateway")
            method = reply[1]
            if method == 0xFF:
                raise _ProxyHttpError(407, "Proxy Authentication Required")
            if method == 0x02:
                user_b = (upstream.username or "").encode("utf-8")
                pass_b = (upstream.password or "").encode("utf-8")
                sock.sendall(bytes([0x01, len(user_b)]) + user_b + bytes([len(pass_b)]) + pass_b)
                auth_reply = _recv_exact(sock, 2, buf)
                if auth_reply[1] != 0x00:
                    raise _ProxyHttpError(407, "Proxy Authentication Required")
            elif method != 0x00:
                raise _ProxyHttpError(502, "Bad Gateway")

            bare_host = _strip_brackets(target_host)
            try:
                ip_obj = ipaddress.ip_address(bare_host)
            except ValueError:
                ip_obj = None
            if isinstance(ip_obj, ipaddress.IPv4Address):
                addr_part = b"\x01" + ip_obj.packed
            elif isinstance(ip_obj, ipaddress.IPv6Address):
                addr_part = b"\x04" + ip_obj.packed
            else:
                host_b = bare_host.encode("utf-8")
                if len(host_b) > 255:
                    raise _ProxyHttpError(400, "Bad Request")
                addr_part = bytes([0x03, len(host_b)]) + host_b
            sock.sendall(b"\x05\x01\x00" + addr_part + struct.pack("!H", target_port))

            resp_head = _recv_exact(sock, 4, buf)
            if resp_head[0] != 0x05:
                raise _ProxyHttpError(502, "Bad Gateway")
            if resp_head[1] != 0x00:
                raise _ProxyHttpError(403 if resp_head[1] == 0x02 else 502, "Forbidden" if resp_head[1] == 0x02 else "Bad Gateway")
            atyp = resp_head[3]
            if atyp == 0x01:
                _recv_exact(sock, 4 + 2, buf)
            elif atyp == 0x04:
                _recv_exact(sock, 16 + 2, buf)
            elif atyp == 0x03:
                dlen = _recv_exact(sock, 1, buf)[0]
                _recv_exact(sock, dlen + 2, buf)
            else:
                raise _ProxyHttpError(502, "Bad Gateway")

            sock.settimeout(None)
            return sock, bytes(buf)
        except Exception:
            self._untrack(sock)
            raise

    def _open_socks4_tunnel(
        self, upstream: ProxyEndpoint, target_host: str, target_port: int
    ) -> tuple[socket.socket, bytes]:
        sock = self._connect_upstream_tcp(upstream.hostname, upstream.port)
        try:
            buf = bytearray()
            bare_host = _strip_brackets(target_host)
            try:
                ip_obj = ipaddress.ip_address(bare_host)
            except ValueError:
                ip_obj = None
            if isinstance(ip_obj, ipaddress.IPv4Address):
                req = b"\x04\x01" + struct.pack("!H", target_port) + ip_obj.packed + b"\x00"
            else:
                req = b"\x04\x01" + struct.pack("!H", target_port) + b"\x00\x00\x00\x01\x00" + bare_host.encode("utf-8") + b"\x00"
            sock.sendall(req)
            reply = _recv_exact(sock, 8, buf)
            if reply[1] != 0x5A:
                raise _ProxyHttpError(502, "Bad Gateway")
            sock.settimeout(None)
            return sock, bytes(buf)
        except Exception:
            self._untrack(sock)
            raise

    def _open_tunnel(
        self, upstream: ProxyEndpoint | None, target_host: str, target_port: int
    ) -> tuple[socket.socket, bytes]:
        if upstream is None:
            sock = self._connect_upstream_tcp(target_host, target_port)
            sock.settimeout(None)
            return sock, b""
        if upstream.protocol in ("http", "https"):
            return self._open_http_proxy_tunnel(upstream, target_host, target_port)
        if upstream.protocol in ("socks5", "socks5h"):
            return self._open_socks5_tunnel(upstream, target_host, target_port)
        if upstream.protocol in ("socks4", "socks4a"):
            return self._open_socks4_tunnel(upstream, target_host, target_port)
        raise _ProxyHttpError(502, "Bad Gateway")

    def _relay(
        self,
        client: socket.socket,
        upstream: socket.socket,
        client_head: bytes,
        upstream_extra: bytes,
        on_upstream_failure: Callable[[Exception], None] | None = None,
        confirm_upstream_dead: Callable[[], bool] | None = None,
    ) -> None:
        state = {
            "client_bytes": len(client_head),
            "upstream_bytes": len(upstream_extra),
            "client_closed": False,
            "reported": False,
            "upstream_done": False,
            "awaiting_response": len(client_head) > 0 and len(upstream_extra) == 0,
        }

        def report(message: str, force: bool = False) -> None:
            if state["reported"] or (state["client_closed"] and not force) or on_upstream_failure is None:
                return
            state["reported"] = True
            try:
                on_upstream_failure(OSError(message))
            except Exception:
                pass

        if upstream_extra:
            client.sendall(upstream_extra)
        if client_head:
            upstream.sendall(client_head)

        def confirm_dead() -> None:
            try:
                if confirm_upstream_dead():
                    report(
                        "upstream closed the tunnel and no longer accepts new connections (proxy died mid-session)",
                        True,
                    )
            except Exception:
                pass

        def pump(src: socket.socket, dst: socket.socket, from_upstream: bool) -> None:
            try:
                while True:
                    try:
                        data = src.recv(_COPY_BUF_SIZE)
                    except OSError as exc:
                        if from_upstream:
                            state["upstream_done"] = True
                            # Trailing client bytes written into a finished upstream (TLS
                            # close_notify after a complete exchange) surface as EPIPE; only report
                            # failures that interrupted pending or unanswered work.
                            if state["awaiting_response"] or state["upstream_bytes"] == 0:
                                report(f"upstream connection reset mid-tunnel: {exc}")
                        else:
                            state["client_closed"] = True
                        break
                    if not data:
                        if from_upstream:
                            state["upstream_done"] = True
                            if state["client_bytes"] > 0 and state["upstream_bytes"] == 0:
                                report("upstream closed the tunnel before returning any data (premature EOF)")
                            elif state["awaiting_response"]:
                                report(
                                    "upstream closed the tunnel while a client request was awaiting a response "
                                    "(premature EOF)"
                                )
                            elif not state["client_closed"] and not state["reported"] and confirm_upstream_dead:
                                threading.Thread(
                                    target=confirm_dead, name="local-chromium-upstream-check", daemon=True
                                ).start()
                        else:
                            state["client_closed"] = True
                        break
                    state["upstream_bytes" if from_upstream else "client_bytes"] += len(data)
                    state["awaiting_response"] = not from_upstream
                    if state["upstream_done"] and not from_upstream:
                        # The upstream finished mid-forward; stop feeding it (mirror of the Node
                        # `clientSocket.unpipe(upstreamSocket)` on upstream end).
                        break
                    try:
                        dst.sendall(data)
                    except OSError as exc:
                        if not from_upstream and not state["upstream_done"] and (
                            state["awaiting_response"] or state["upstream_bytes"] == 0
                        ):
                            report(f"upstream connection broke while forwarding: {exc}")
                        break
            finally:
                try:
                    dst.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        t = threading.Thread(target=pump, args=(upstream, client, True), daemon=True)
        t.start()
        try:
            pump(client, upstream, False)
        finally:
            t.join()

    def _dead_checker(self, upstream: ProxyEndpoint | None) -> Callable[[], bool] | None:
        if upstream is None:
            return None
        key = _endpoint_key(upstream)

        def check() -> bool:
            now = time.monotonic()
            with self._lock:
                if now - self._dead_check_at.get(key, 0.0) < _UPSTREAM_DEAD_CHECK_INTERVAL:
                    return False
                self._dead_check_at[key] = now
            return not probe_proxy_endpoint(upstream, timeout=1.5)["ok"]

        return check

    def _tunnel_monitor(
        self, kind: str, host: str, port: int, upstream: ProxyEndpoint | None, upstream_count: int
    ) -> Callable[[Exception], None] | None:
        if upstream is None:
            return None
        return lambda exc: self._record_error(
            kind="TUNNEL" if kind == "CONNECT" else kind,
            target=_format_authority(host, port),
            upstream=upstream,
            exc=exc,
            upstream_count=upstream_count,
        )

    def _send_error(self, client: socket.socket, status: int, reason: str) -> None:
        try:
            client.sendall(
                f"HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode("latin1")
            )
        except OSError:
            pass

    def _handle_client(self, client: socket.socket) -> None:
        upstream: socket.socket | None = None
        try:
            client.settimeout(_HANDSHAKE_TIMEOUT)
            buf = bytearray()
            header_bytes = _recv_until_header_end(client, buf)
            raw_lines = header_bytes.split(b"\n")
            request_line = raw_lines[0].strip(b"\r").decode("latin1", errors="replace")
            parts = request_line.split(" ")
            if len(parts) != 3:
                self._send_error(client, 400, "Bad Request")
                return
            method, target, version = parts[0], parts[1], parts[2]
            if (
                not method
                or not all(c.isalnum() or c in "!#$%&'*+-.^_`|~" for c in method)
                or _has_control_chars(target)
                or version not in ("HTTP/1.0", "HTTP/1.1")
            ):
                self._send_error(client, 400, "Bad Request")
                return
            header_pairs: list[tuple[str, str]] = []
            host_header = ""
            is_upgrade = False
            for raw_line in raw_lines[1:]:
                line = raw_line.strip(b"\r").decode("latin1", errors="replace")
                if ":" not in line:
                    continue
                k, v = line.split(":", 1)
                k_clean = k.strip()
                v_clean = v.strip()
                if not k_clean or _has_control_chars(k_clean) or _has_control_chars(v_clean):
                    continue
                lower_k = k_clean.lower()
                if lower_k == "host":
                    host_header = v_clean
                elif lower_k == "upgrade":
                    is_upgrade = True
                header_pairs.append((k_clean, v_clean))

            if method.upper() == "CONNECT":
                parsed_target = _parse_authority(target, 443)
                if parsed_target is None:
                    self._send_error(client, 400, "Bad Request")
                    return
                target_host, target_port = parsed_target
                bypass = should_bypass_host(
                    target_host, target_port, self._plan.bypass_rules, env_semantics=self._plan.env_semantics
                )
                candidates = [] if bypass else self._https_list
                upstream, extra, used_ep = self._open_tunnel_with_failover(
                    candidates, True, "CONNECT", target_host, target_port
                )
                client.settimeout(None)
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                self._relay(
                    client,
                    upstream,
                    bytes(buf),
                    extra,
                    self._tunnel_monitor("CONNECT", target_host, target_port, used_ep, len(candidates)),
                    self._dead_checker(used_ep),
                )
                return

            # Plain HTTP request (or ws:// upgrade)
            is_https_target = False
            if target.lower().startswith(("http://", "https://")):
                parsed_url = urlsplit(target)
                is_https_target = parsed_url.scheme.lower() == "https"
                target_host = parsed_url.hostname or ""
                target_port = parsed_url.port or (443 if is_https_target else 80)
                if not _is_valid_authority_host(target_host):
                    self._send_error(client, 400, "Bad Request")
                    return
                origin_path = (parsed_url.path or "/") + (f"?{parsed_url.query}" if parsed_url.query else "")
                abs_url = target
                default_host_hdr = parsed_url.netloc
            elif host_header:
                parsed_auth = _parse_authority(host_header, 80)
                if parsed_auth is None:
                    self._send_error(client, 400, "Bad Request")
                    return
                target_host, target_port = parsed_auth
                origin_path = target or "/"
                abs_url = f"http://{host_header}{origin_path}"
                default_host_hdr = host_header
            else:
                self._send_error(client, 400, "Bad Request")
                return

            if not host_header:
                header_pairs.insert(0, ("Host", default_host_hdr))

            bypass = should_bypass_host(
                target_host, target_port, self._plan.bypass_rules, env_semantics=self._plan.env_semantics
            )
            candidates = [] if bypass else self._http_list

            if not candidates:
                upstream, extra = self._open_tunnel(None, target_host, target_port)
                if is_https_target and not is_upgrade:
                    ctx = _create_proxy_ssl_context(self._ca_pem)
                    tls_upstream = ctx.wrap_socket(upstream, server_hostname=target_host)
                    with self._lock:
                        self._sockets.discard(upstream)
                        if self._closed:
                            try:
                                tls_upstream.close()
                            except OSError:
                                pass
                            raise OSError("Proxy bridge closed")
                        self._sockets.add(tls_upstream)
                    upstream = tls_upstream
                client.settimeout(None)
                out_lines = [f"{method} {origin_path} {version}"]
                for k, v in header_pairs:
                    lk = k.lower()
                    if lk in ("proxy-connection", "proxy-authorization"):
                        continue
                    if not is_upgrade and lk == "connection":
                        continue
                    out_lines.append(f"{k}: {v}")
                if not is_upgrade:
                    out_lines.append("Connection: close")
                upstream.sendall(("\r\n".join(out_lines) + "\r\n\r\n").encode("latin1"))
                self._relay(client, upstream, bytes(buf), extra)
                return

            with self._lock:
                start_idx = self._active_http_idx
            chosen_ep: ProxyEndpoint | None = None
            extra = b""
            last_exc: Exception | None = None
            for attempt in range(len(candidates)):
                idx = (start_idx + attempt) % len(candidates)
                ep = candidates[idx]
                try:
                    if ep.protocol in ("http", "https") and not is_upgrade:
                        upstream = self._connect_upstream_http(ep)
                        extra = b""
                    else:
                        upstream, extra = self._open_tunnel(ep, target_host, target_port)
                    chosen_ep = ep
                    if idx != start_idx:
                        with self._lock:
                            self._active_http_idx = idx
                            self._failovers += 1
                    self._mark_upstream_ok(ep)
                    break
                except Exception as exc:
                    last_exc = exc
                    has_next = (attempt + 1 < len(candidates)) and _is_retryable_proxy_error(exc)
                    next_ep = candidates[(start_idx + attempt + 1) % len(candidates)] if has_next else None
                    self._record_error(
                        kind="UPGRADE" if is_upgrade else "HTTP",
                        target=default_host_hdr,
                        upstream=ep,
                        exc=exc,
                        failed_over_to=next_ep,
                        upstream_count=len(candidates),
                    )
                    if not has_next:
                        raise
            if chosen_ep is None or upstream is None:
                assert last_exc is not None
                raise last_exc

            if chosen_ep.protocol in ("http", "https") and not is_upgrade:
                upstream.settimeout(None)
                client.settimeout(None)
                auth = _basic_auth_header(chosen_ep)
                out_lines = [f"{method} {abs_url} {version}"]
                for k, v in header_pairs:
                    lk = k.lower()
                    if lk in ("proxy-connection", "connection"):
                        continue
                    if lk == "proxy-authorization" and auth:
                        continue
                    out_lines.append(f"{k}: {v}")
                if auth:
                    out_lines.append(f"Proxy-Authorization: {auth}")
                out_lines.append("Connection: close")
                out_lines.append("Proxy-Connection: close")
                upstream.sendall(("\r\n".join(out_lines) + "\r\n\r\n").encode("latin1"))
                self._relay(
                    client,
                    upstream,
                    bytes(buf),
                    b"",
                    self._tunnel_monitor("HTTP", target_host, target_port, chosen_ep, len(candidates)),
                    self._dead_checker(chosen_ep),
                )
                return

            if is_https_target and not is_upgrade:
                ctx = _create_proxy_ssl_context(self._ca_pem)
                tls_upstream = ctx.wrap_socket(upstream, server_hostname=target_host)
                with self._lock:
                    self._sockets.discard(upstream)
                    if self._closed:
                        try:
                            tls_upstream.close()
                        except OSError:
                            pass
                        raise OSError("Proxy bridge closed")
                    self._sockets.add(tls_upstream)
                upstream = tls_upstream
            client.settimeout(None)
            out_lines = [f"{method} {origin_path} {version}"]
            for k, v in header_pairs:
                lk = k.lower()
                if lk in ("proxy-connection", "proxy-authorization"):
                    continue
                if not is_upgrade and lk == "connection":
                    continue
                out_lines.append(f"{k}: {v}")
            if not is_upgrade:
                out_lines.append("Connection: close")
            upstream.sendall(("\r\n".join(out_lines) + "\r\n\r\n").encode("latin1"))
            self._relay(
                client,
                upstream,
                bytes(buf),
                extra,
                self._tunnel_monitor("UPGRADE" if is_upgrade else "HTTP", target_host, target_port, chosen_ep, len(candidates)),
                self._dead_checker(chosen_ep),
            )
        except _ProxyHttpError as exc:
            _debug_proxy_log(f"proxy request failed: {exc}")
            self._send_error(client, exc.status, exc.reason)
        except Exception as exc:
            _debug_proxy_log(f"proxy tunnel error: {exc}")
            self._send_error(client, 502, "Bad Gateway")
        finally:
            if upstream is not None:
                self._untrack(upstream)
            self._untrack(client)


def _reorder_by_health(
    candidates: tuple[ProxyEndpoint, ...], health_map: dict[tuple[str, str | None, str | None], dict[str, Any]]
) -> tuple[list[ProxyEndpoint], tuple[ProxyEndpoint, ...]]:
    healthy = [ep for ep in candidates if health_map.get(_endpoint_key(ep), {}).get("ok")]
    unhealthy = [ep for ep in candidates if not health_map.get(_endpoint_key(ep), {}).get("ok")]
    return healthy, tuple([*healthy, *unhealthy])


def activate_proxy_plan(
    plan: ProxyPlan,
    *,
    for_context: bool = False,
    health_check: Any = False,
    on_proxy_error: Callable[[dict[str, Any]], None] | None = None,
    ca_trust: Mapping[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any] | None, LocalProxyBridge | None]:
    ca_pem = ca_trust["pem"] if ca_trust else None
    plan = _annotate_plan_ca(plan, ca_pem)
    if plan.mode == "none":
        return {}, None, None
    if plan.mode == "disabled":
        ctx_proxy = {"server": "http://127.0.0.1:1", "bypass": "*"} if for_context else None
        return {"args": ["--no-proxy-server"]}, ctx_proxy, None

    effective_plan = plan
    hc_opts = validate_health_check_option(health_check)
    if hc_opts is not None:
        http_list = plan.http_upstreams or ((plan.http_upstream,) if plan.http_upstream is not None else ())
        https_list = plan.https_upstreams or ((plan.https_upstream,) if plan.https_upstream is not None else ())
        unique: list[ProxyEndpoint] = []
        seen: set[tuple[str, str | None, str | None]] = set()
        for ep in (*https_list, *http_list):
            key = _endpoint_key(ep)
            if key not in seen:
                seen.add(key)
                unique.append(ep)
        probe_results = [
            probe_proxy_endpoint(ep, timeout=hc_opts["timeout"], target=hc_opts["target"]) for ep in unique
        ]
        health_map = {_endpoint_key(ep): res for ep, res in zip(unique, probe_results)}
        healthy_http, ordered_http = _reorder_by_health(http_list, health_map)
        healthy_https, ordered_https = _reorder_by_health(https_list, health_map)
        if (http_list and not healthy_http) or (https_list and not healthy_https):
            summary = "; ".join(
                f"{item['server']} ({item.get('error', 'unreachable')})"
                for item in probe_results
                if not item["ok"]
            )
            raise ProxyUnreachableError(f"Proxy unreachable: {summary}", probe_results)
        effective_plan = ProxyPlan(
            mode="bridge",
            http_upstream=ordered_http[0] if ordered_http else None,
            https_upstream=ordered_https[0] if ordered_https else None,
            http_upstreams=ordered_http,
            https_upstreams=ordered_https,
            bypass_rules=plan.bypass_rules,
            chromium_bypass=plan.chromium_bypass,
            env_semantics=plan.env_semantics,
        )

    bridge = LocalProxyBridge(effective_plan, on_proxy_error=on_proxy_error, ca_pem=ca_pem)
    _debug_proxy_log(
        f"bridge listening on {bridge.url} "
        f"(http={_describe_upstream(effective_plan.http_upstream)}, "
        f"https={_describe_upstream(effective_plan.https_upstream)}, "
        f"bypass={effective_plan.chromium_bypass or '<none>'})"
    )
    proxy_settings: dict[str, Any] = {"server": bridge.url}
    if effective_plan.chromium_bypass:
        proxy_settings["bypass"] = effective_plan.chromium_bypass
    return {"proxy": proxy_settings}, proxy_settings, bridge
