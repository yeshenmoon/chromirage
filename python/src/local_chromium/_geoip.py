"""Exit-aware GeoIP lookup for standard Playwright locale/timezone/geolocation alignment."""

from __future__ import annotations

import http.client
import json
import re
import threading
import re
import time

_MAX_GEOIP_RESPONSE_BYTES = 256 * 1024
_MAX_GEOIP_CACHE_ENTRIES = 512
_BCP47_LOCALE_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
from typing import Any, Mapping
from urllib.parse import urlsplit

from ._runtime import resolve_region_settings
from ._tls_trust import ssl_context_with_ca

DEFAULT_GEOIP_ENDPOINTS = (
    "https://ipwho.is/",
    "https://ipapi.co/json/",
)

_CACHE_LOCK = threading.Lock()
_GEOIP_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def clear_geoip_cache() -> None:
    with _CACHE_LOCK:
        _GEOIP_CACHE.clear()


def validate_geoip_option(value: Any) -> dict[str, Any] | None:
    if value is None or value is False:
        return None
    if value is True:
        return {
            "endpoints": list(DEFAULT_GEOIP_ENDPOINTS),
            "timeout_ms": 5000,
            "cache_ttl_ms": 300000,
            "fallback_region": None,
            "set_geolocation": True,
            "strict": False,
        }
    if not isinstance(value, Mapping):
        raise TypeError("geoip must be a bool or mapping")
    allowed = {
        "endpoint",
        "endpoints",
        "timeout_ms",
        "cache_ttl_ms",
        "fallback_region",
        "set_geolocation",
        "strict",
    }
    unknown = set(value) - allowed
    if unknown:
        raise TypeError(f"Unsupported geoip option(s): {', '.join(sorted(unknown))}")

    endpoints = list(DEFAULT_GEOIP_ENDPOINTS)
    if "endpoint" in value and value["endpoint"] is not None:
        ep = value["endpoint"]
        if not isinstance(ep, str) or not re.match(r"^https?://", ep.strip(), re.I):
            raise TypeError("geoip.endpoint must be an http:// or https:// URL")
        endpoints = [ep.strip()]
    elif "endpoints" in value and value["endpoints"] is not None:
        eps = value["endpoints"]
        if (
            not isinstance(eps, (list, tuple))
            or not eps
            or not all(isinstance(u, str) and re.match(r"^https?://", u.strip(), re.I) for u in eps)
        ):
            raise TypeError("geoip.endpoints must be a non-empty list of http:// or https:// URLs")
        endpoints = [u.strip() for u in eps]

    timeout_ms = value.get("timeout_ms", 5000)
    if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, (int, float)) or timeout_ms <= 0:
        raise TypeError("geoip.timeout_ms must be a positive number")
    cache_ttl_ms = value.get("cache_ttl_ms", 300000)
    if isinstance(cache_ttl_ms, bool) or not isinstance(cache_ttl_ms, (int, float)) or cache_ttl_ms < 0:
        raise TypeError("geoip.cache_ttl_ms must be a non-negative number")
    fallback_region = value.get("fallback_region")
    if fallback_region is not None:
        resolve_region_settings(fallback_region)
    set_geolocation = value.get("set_geolocation", True)
    if not isinstance(set_geolocation, bool):
        raise TypeError("geoip.set_geolocation must be a bool")
    strict = value.get("strict", False)
    if not isinstance(strict, bool):
        raise TypeError("geoip.strict must be a bool")

    return {
        "endpoints": endpoints,
        "timeout_ms": float(timeout_ms),
        "cache_ttl_ms": float(cache_ttl_ms),
        "fallback_region": fallback_region,
        "set_geolocation": set_geolocation,
        "strict": strict,
    }


def parse_geoip_payload(data: Any, source: str = "") -> dict[str, Any]:
    if not isinstance(data, Mapping):
        raise ValueError("GeoIP response is not a JSON object")
    if data.get("success") is False or data.get("status") == "fail" or data.get("error") is True:
        raise ValueError(str(data.get("message") or data.get("reason") or "GeoIP provider error"))

    ip = data.get("ip") if isinstance(data.get("ip"), str) else (data.get("query") if isinstance(data.get("query"), str) else None)
    raw_country = data.get("country_code") or data.get("countryCode") or data.get("country")
    country = raw_country.strip().upper() if isinstance(raw_country, str) and re.fullmatch(r"[a-zA-Z]{2}", raw_country.strip()) else None

    timezone_id = None
    tz_val = data.get("timezone")
    if isinstance(tz_val, str) and tz_val.strip():
        timezone_id = tz_val.strip()
    elif isinstance(tz_val, Mapping) and isinstance(tz_val.get("id"), str) and tz_val["id"].strip():
        timezone_id = tz_val["id"].strip()
    elif isinstance(data.get("timezone_id"), str) and data["timezone_id"].strip():
        timezone_id = data["timezone_id"].strip()

    latitude = None
    longitude = None
    raw_lat = data.get("latitude", data.get("lat"))
    raw_lon = data.get("longitude", data.get("lon", data.get("lng")))
    if isinstance(raw_lat, (int, float)) and not isinstance(raw_lat, bool) and isinstance(raw_lon, (int, float)) and not isinstance(raw_lon, bool):
        latitude = float(raw_lat)
        longitude = float(raw_lon)
    elif isinstance(data.get("loc"), str) and "," in data["loc"]:
        parts = data["loc"].split(",", 1)
        try:
            latitude = float(parts[0].strip())
            longitude = float(parts[1].strip())
        except ValueError:
            pass

    preset = None
    if country:
        try:
            preset = resolve_region_settings(country)
        except TypeError:
            preset = None

    raw_locale = data.get("locale")
    explicit_locale = raw_locale.strip() if isinstance(raw_locale, str) and raw_locale.strip() else None
    locale = explicit_locale or (preset["locale"] if preset else "en-US")
    final_tz = timezone_id or (preset["timezone_id"] if preset else None)
    primary_lang = re.split(r"[-_]", locale)[0].lower()
    fallback_accept = (
        f"{locale},en;q=0.9"
        if primary_lang == "en"
        else f"{locale},{primary_lang};q=0.9,en;q=0.8"
    )
    accept_lang = (
        preset["extra_http_headers"]["Accept-Language"]
        if preset and (not explicit_locale or preset["locale"].lower() == explicit_locale.lower())
        else fallback_accept
    )

    if not country and not final_tz and not ip:
        raise ValueError("GeoIP response missing country, timezone, and ip fields")

    return {
        "ip": ip,
        "country": country,
        "locale": locale,
        "timezone_id": final_tz,
        "latitude": latitude,
        "longitude": longitude,
        "extra_http_headers": {"Accept-Language": accept_lang},
        "source": source,
        "cached": False,
        "error": None,
    }


def _fetch_json(url: str, *, bridge_url: str | None, timeout_s: float, ca_trust: Any = None) -> Any:
    parsed = urlsplit(url)
    host = parsed.hostname
    if not host:
        raise ValueError(f"Invalid GeoIP URL: {url}")
    is_https = parsed.scheme.lower() == "https"
    port = parsed.port or (443 if is_https else 80)
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    headers = {
        "Accept": "application/json",
        "User-Agent": "local-chromium-geoip/1.1",
        "Connection": "close",
    }

    conn: http.client.HTTPConnection
    if bridge_url:
        bp = urlsplit(bridge_url)
        b_host = bp.hostname or "127.0.0.1"
        b_port = bp.port or 80
        if is_https:
            conn = http.client.HTTPSConnection(b_host, b_port, timeout=timeout_s, context=ssl_context_with_ca(ca_trust))
            conn.set_tunnel(host, port)
            req_path = path
        else:
            conn = http.client.HTTPConnection(b_host, b_port, timeout=timeout_s)
            req_path = url
    else:
        if is_https:
            conn = http.client.HTTPSConnection(host, port, timeout=timeout_s, context=ssl_context_with_ca(ca_trust))
        else:
            conn = http.client.HTTPConnection(host, port, timeout=timeout_s)
        req_path = path

    try:
        conn.request("GET", req_path, headers=headers)
        resp = conn.getresponse()
        body = resp.read(_MAX_GEOIP_RESPONSE_BYTES + 1)
        if len(body) > _MAX_GEOIP_RESPONSE_BYTES:
            raise ValueError(f"GeoIP response exceeded {_MAX_GEOIP_RESPONSE_BYTES} bytes")
        if resp.status < 200 or resp.status >= 300:
            raise RuntimeError(f"HTTP {resp.status} from {url}")
        return json.loads(body.decode("utf-8"))
    finally:
        conn.close()


def lookup_exit_geo(
    geoip_config: dict[str, Any] | None,
    *,
    bridge: Any = None,
    cache_key: str = "direct",
    ca_trust: Any = None,
) -> dict[str, Any] | None:
    if not geoip_config:
        return None
    full_key = f"{cache_key}|{','.join(geoip_config['endpoints'])}"
    now = time.monotonic()
    ttl_s = geoip_config["cache_ttl_ms"] / 1000.0
    if ttl_s > 0:
        with _CACHE_LOCK:
            cached = _GEOIP_CACHE.get(full_key)
            if cached and now < cached[0]:
                out = dict(cached[1])
                out["extra_http_headers"] = dict(out["extra_http_headers"])
                out["cached"] = True
                return out

    bridge_url = getattr(bridge, "url", None) if bridge is not None else None
    timeout_s = geoip_config["timeout_ms"] / 1000.0
    last_error: Exception | None = None
    for ep in geoip_config["endpoints"]:
        try:
            payload = _fetch_json(ep, bridge_url=bridge_url, timeout_s=timeout_s, ca_trust=ca_trust)
            parsed = parse_geoip_payload(payload, source=ep)
            if ttl_s > 0:
                with _CACHE_LOCK:
                    if len(_GEOIP_CACHE) >= _MAX_GEOIP_CACHE_ENTRIES:
                        expired = [k for k, (exp, _) in _GEOIP_CACHE.items() if now >= exp]
                        for k in expired:
                            _GEOIP_CACHE.pop(k, None)
                        while len(_GEOIP_CACHE) >= _MAX_GEOIP_CACHE_ENTRIES:
                            _GEOIP_CACHE.pop(next(iter(_GEOIP_CACHE)))
                    _GEOIP_CACHE[full_key] = (now + ttl_s, parsed)
            return parsed
        except Exception as exc:
            last_error = exc

    if geoip_config.get("fallback_region"):
        fb = resolve_region_settings(geoip_config["fallback_region"])
        return {
            "ip": None,
            "country": fb["region"],
            "locale": fb["locale"],
            "timezone_id": fb["timezone_id"],
            "latitude": None,
            "longitude": None,
            "extra_http_headers": dict(fb["extra_http_headers"]),
            "source": f"fallback:{fb['region']}",
            "cached": False,
            "error": str(last_error) if last_error else "GeoIP lookup failed",
        }

    if geoip_config.get("strict"):
        raise RuntimeError(f"GeoIP lookup failed: {last_error}")

    return {
        "ip": None,
        "country": None,
        "locale": None,
        "timezone_id": None,
        "latitude": None,
        "longitude": None,
        "extra_http_headers": {},
        "source": "unavailable",
        "cached": False,
        "error": str(last_error) if last_error else "GeoIP lookup failed",
    }
