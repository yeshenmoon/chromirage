"""Standard Playwright region presets (locale/timezone/Accept-Language) and Linux Xvfb display helpers."""
from __future__ import annotations

import os
import random
import secrets
import shutil
import socket
import struct
import subprocess
import tempfile
import sys
import time
from collections.abc import Mapping
from typing import Any

_REGION_PRESETS: dict[str, dict[str, str]] = {
    "US": {"locale": "en-US", "timezone_id": "America/New_York", "accept_language": "en-US,en;q=0.9"},
    "GB": {"locale": "en-GB", "timezone_id": "Europe/London", "accept_language": "en-GB,en;q=0.9"},
    "UK": {"locale": "en-GB", "timezone_id": "Europe/London", "accept_language": "en-GB,en;q=0.9"},
    "CA": {"locale": "en-CA", "timezone_id": "America/Toronto", "accept_language": "en-CA,en;q=0.9,fr-CA;q=0.8"},
    "AU": {"locale": "en-AU", "timezone_id": "Australia/Sydney", "accept_language": "en-AU,en;q=0.9"},
    "MX": {"locale": "es-MX", "timezone_id": "America/Mexico_City", "accept_language": "es-MX,es;q=0.9,en;q=0.8"},
    "BR": {"locale": "pt-BR", "timezone_id": "America/Sao_Paulo", "accept_language": "pt-BR,pt;q=0.9,en;q=0.8"},
    "DE": {"locale": "de-DE", "timezone_id": "Europe/Berlin", "accept_language": "de-DE,de;q=0.9,en;q=0.8"},
    "FR": {"locale": "fr-FR", "timezone_id": "Europe/Paris", "accept_language": "fr-FR,fr;q=0.9,en;q=0.8"},
    "NL": {"locale": "nl-NL", "timezone_id": "Europe/Amsterdam", "accept_language": "nl-NL,nl;q=0.9,en;q=0.8"},
    "ES": {"locale": "es-ES", "timezone_id": "Europe/Madrid", "accept_language": "es-ES,es;q=0.9,en;q=0.8"},
    "IT": {"locale": "it-IT", "timezone_id": "Europe/Rome", "accept_language": "it-IT,it;q=0.9,en;q=0.8"},
    "SE": {"locale": "sv-SE", "timezone_id": "Europe/Stockholm", "accept_language": "sv-SE,sv;q=0.9,en;q=0.8"},
    "CH": {"locale": "de-CH", "timezone_id": "Europe/Zurich", "accept_language": "de-CH,de;q=0.9,fr-CH;q=0.8,en;q=0.7"},
    "JP": {"locale": "ja-JP", "timezone_id": "Asia/Tokyo", "accept_language": "ja-JP,ja;q=0.9,en;q=0.8"},
    "KR": {"locale": "ko-KR", "timezone_id": "Asia/Seoul", "accept_language": "ko-KR,ko;q=0.9,en;q=0.8"},
    "TW": {"locale": "zh-TW", "timezone_id": "Asia/Taipei", "accept_language": "zh-TW,zh;q=0.9,en;q=0.8"},
    "HK": {"locale": "zh-HK", "timezone_id": "Asia/Hong_Kong", "accept_language": "zh-HK,zh;q=0.9,en;q=0.8"},
    "SG": {"locale": "en-SG", "timezone_id": "Asia/Singapore", "accept_language": "en-SG,en;q=0.9,zh-SG;q=0.8"},
    "CN": {"locale": "zh-CN", "timezone_id": "Asia/Shanghai", "accept_language": "zh-CN,zh;q=0.9,en;q=0.8"},
    "IN": {"locale": "en-IN", "timezone_id": "Asia/Kolkata", "accept_language": "en-IN,en;q=0.9,hi;q=0.8"},
}

SUPPORTED_REGIONS: tuple[str, ...] = tuple(_REGION_PRESETS.keys())
_VALID_DEPTHS = frozenset({8, 16, 24, 32})


def resolve_region_settings(region: str | None) -> dict[str, Any] | None:
    if region is None:
        return None
    if not isinstance(region, str) or not region.strip():
        raise TypeError(f"region must be a non-empty country code (supported: {', '.join(SUPPORTED_REGIONS)})")
    code = region.strip().upper()
    preset = _REGION_PRESETS.get(code)
    if preset is None:
        raise TypeError(f'Unsupported region "{region}". Supported: {", ".join(SUPPORTED_REGIONS)}.')
    return {
        "region": "GB" if code == "UK" else code,
        "locale": preset["locale"],
        "timezone_id": preset["timezone_id"],
        "extra_http_headers": {"Accept-Language": preset["accept_language"]},
    }


def validate_extra_http_headers(headers: Any, label: str = "extra_http_headers") -> dict[str, str] | None:
    if headers is None:
        return None
    if not isinstance(headers, Mapping):
        raise TypeError(f"{label} must be a mapping of header names to strings")
    clean: dict[str, str] = {}
    for key, value in headers.items():
        if not isinstance(key, str) or not key.strip() or any(ch in key for ch in "\r\n\x00"):
            raise TypeError(f'{label}: invalid header name "{key}"')
        if not isinstance(value, str) or any(ch in value for ch in "\r\n\x00"):
            raise TypeError(f'{label}["{key}"] must be a string without control characters')
        clean[key] = value
    return clean


def merge_headers(
    base_headers: Mapping[str, str] | None, override_headers: Mapping[str, str] | None
) -> dict[str, str] | None:
    if not base_headers and not override_headers:
        return None
    out: dict[str, str] = {}
    lower_to_key: dict[str, str] = {}
    for source in (base_headers, override_headers):
        if not source:
            continue
        for key, value in source.items():
            lower = key.lower()
            if lower in lower_to_key:
                del out[lower_to_key[lower]]
            lower_to_key[lower] = key
            out[key] = value
    return out


def headful_preset() -> dict[str, Any]:
    """Opt-in "headful under a virtual display" preset: ``launch(**headful_preset())``. Never applied implicitly."""
    return {"headless": False, "xvfb": "auto"}


def validate_xvfb_option(
    xvfb: Any,
    *,
    headless: bool = True,
    platform: str | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, int] | None:
    plat = sys.platform if platform is None else platform
    environ = os.environ if env is None else env
    if xvfb is None or xvfb is False:
        return None
    if xvfb == "auto":
        if headless is not False or not plat.startswith("linux") or environ.get("DISPLAY"):
            return None
        return {"width": 1280, "height": 720, "depth": 24}
    if xvfb is True:
        cfg = {"width": 1280, "height": 720, "depth": 24}
    elif isinstance(xvfb, Mapping):
        allowed = {"width", "height", "depth"}
        unknown = set(xvfb.keys()) - allowed
        if unknown:
            raise TypeError(f"xvfb: unsupported option(s): {', '.join(sorted(str(k) for k in unknown))}")
        width = xvfb.get("width", 1280)
        height = xvfb.get("height", 720)
        depth = xvfb.get("depth", 24)
        if isinstance(width, bool) or not isinstance(width, int) or width <= 0:
            raise TypeError("xvfb.width must be a positive integer")
        if isinstance(height, bool) or not isinstance(height, int) or height <= 0:
            raise TypeError("xvfb.height must be a positive integer")
        if isinstance(depth, bool) or not isinstance(depth, int) or depth not in _VALID_DEPTHS:
            raise TypeError("xvfb.depth must be one of 8, 16, 24, or 32")
        cfg = {"width": width, "height": height, "depth": depth}
    else:
        raise TypeError('xvfb must be a bool, "auto", or dict with optional width, height, depth')
    if not plat.startswith("linux"):
        raise RuntimeError(f"xvfb is only supported on Linux (current platform: {plat})")
    return cfg


def _find_free_display() -> int:
    start = 99 + random.randint(0, 399)
    for offset in range(500):
        candidate = 99 + ((start - 99 + offset) % 800)
        if not os.path.exists(f"/tmp/.X11-unix/X{candidate}") and not os.path.exists(f"/tmp/.X{candidate}-lock"):
            return candidate
    raise RuntimeError("Could not find a free X11 display number for Xvfb")


class XvfbSession:
    """Manages an isolated Xvfb virtual display for headful Chromium on Linux."""

    def __init__(self, config: dict[str, int]):
        binary = shutil.which("Xvfb")
        if not binary:
            raise RuntimeError(
                "Xvfb is required for headful mode without DISPLAY. "
                "Install it on Debian/Ubuntu with: sudo apt-get install -y xvfb"
            )
        display_num = _find_free_display()
        self.display = f":{display_num}"
        screen_spec = f"{config['width']}x{config['height']}x{config['depth']}"
        self._xauth_dir = tempfile.mkdtemp(prefix="lc-xauth-")
        os.chmod(self._xauth_dir, 0o700)
        self.xauth_path = os.path.join(self._xauth_dir, "Xauthority")
        host_b = socket.gethostname().encode("utf-8")
        num_b = str(display_num).encode("utf-8")
        name_b = b"MIT-MAGIC-COOKIE-1"
        cookie_b = secrets.token_bytes(16)
        xauth_blob = (
            struct.pack("!H", 256)
            + struct.pack("!H", len(host_b)) + host_b
            + struct.pack("!H", len(num_b)) + num_b
            + struct.pack("!H", len(name_b)) + name_b
            + struct.pack("!H", len(cookie_b)) + cookie_b
        )
        fd = os.open(self.xauth_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            os.write(fd, xauth_blob)
        finally:
            os.close(fd)
        self._proc = subprocess.Popen(
            [binary, self.display, "-screen", "0", screen_spec, "-nolisten", "tcp", "-auth", self.xauth_path],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        self.pid = self._proc.pid
        self._closed = False
        socket_path = f"/tmp/.X11-unix/X{display_num}"
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            ret = self._proc.poll()
            if ret is not None:
                err_out = ""
                if self._proc.stderr is not None:
                    err_out = self._proc.stderr.read().decode("utf-8", errors="replace").strip()
                    self._proc.stderr.close()
                shutil.rmtree(self._xauth_dir, ignore_errors=True)
                raise RuntimeError(f"Xvfb exited early (code {ret}): {err_out or 'unknown error'}")
            if os.path.exists(socket_path):
                return
            time.sleep(0.05)
        self.close()
        raise RuntimeError(f"Timed out waiting for Xvfb display {self.display} to become ready")

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
                    self._proc.wait(timeout=1.0)
        finally:
            if self._proc.stderr is not None:
                try:
                    self._proc.stderr.close()
                except OSError:
                    pass
            if getattr(self, "_xauth_dir", None):
                shutil.rmtree(self._xauth_dir, ignore_errors=True)
