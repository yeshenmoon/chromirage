"""Per-profile fingerprint generation for the Python SDK.

Byte-for-byte the same algorithm and catalogues as packages/standard-chromium-local/fingerprint.js, so a
seed produces the same identity in both SDKs (tests/fixtures/fingerprints.json is generated from the JS
implementation and asserted on both sides).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
import time
from functools import lru_cache
from importlib import resources
from pathlib import Path
from typing import Any

FINGERPRINT_VERSION = 1

PLATFORM_ALIASES = {
    "darwin": "darwin",
    "mac": "darwin",
    "macos": "darwin",
    "macintel": "darwin",
    "win32": "win32",
    "windows": "win32",
    "win": "win32",
    "linux": "linux",
}

UA_TEMPLATES = {
    "darwin": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36",
    "win32": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36",
    "linux": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{version} Safari/537.36",
}

NAVIGATOR_PLATFORM = {"darwin": "MacIntel", "win32": "Win32", "linux": "Linux x86_64"}
UA_CH_PLATFORM = {"darwin": "macOS", "win32": "Windows", "linux": "Linux"}

HARDWARE = {
    "darwin": {
        "cores": [8, 10, 12],
        "memory": [8],
        "screens": [
            {"width": 1512, "height": 982, "dpr": 2, "reservedHeight": 25},
            {"width": 1440, "height": 900, "dpr": 2, "reservedHeight": 25},
            {"width": 1728, "height": 1117, "dpr": 2, "reservedHeight": 25},
            {"width": 1680, "height": 1050, "dpr": 2, "reservedHeight": 25},
            {"width": 2560, "height": 1440, "dpr": 2, "reservedHeight": 25},
        ],
        "gpus": [
            ["Google Inc. (Apple)", "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)"],
            ["Google Inc. (Apple)", "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)"],
            ["Google Inc. (Apple)", "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)"],
        ],
        "fonts": [
            "Helvetica", "Helvetica Neue", "Arial", "Times New Roman", "Courier New", "Verdana", "Georgia",
            "Trebuchet MS", "Monaco", "Menlo", "Arial Black", "Comic Sans MS", "Impact", "Tahoma", "Palatino",
        ],
    },
    "win32": {
        "cores": [4, 8, 12, 16],
        "memory": [4, 8],
        "screens": [
            {"width": 1920, "height": 1080, "dpr": 1, "reservedHeight": 40},
            {"width": 1536, "height": 864, "dpr": 1.25, "reservedHeight": 40},
            {"width": 2560, "height": 1440, "dpr": 1, "reservedHeight": 40},
            {"width": 1366, "height": 768, "dpr": 1, "reservedHeight": 40},
        ],
        "gpus": [
            ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)"],
            ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
            ["Google Inc. (AMD)", "ANGLE (AMD, AMD Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0, D3D11)"],
        ],
        "fonts": [
            "Arial", "Times New Roman", "Courier New", "Segoe UI", "Tahoma", "Verdana", "Georgia", "Calibri",
            "Cambria", "Consolas", "Microsoft Sans Serif", "Trebuchet MS", "Impact", "Comic Sans MS", "Palatino Linotype",
        ],
    },
    "linux": {
        "cores": [4, 8, 16],
        "memory": [4, 8],
        "screens": [
            {"width": 1920, "height": 1080, "dpr": 1, "reservedHeight": 0},
            {"width": 1600, "height": 900, "dpr": 1, "reservedHeight": 0},
            {"width": 2560, "height": 1440, "dpr": 1, "reservedHeight": 0},
        ],
        "gpus": [
            ["Google Inc. (Intel)", "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)"],
            ["Google Inc. (Intel)", "ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2), OpenGL 4.6)"],
            ["Google Inc. (AMD)", "ANGLE (AMD, Mesa AMD Radeon RX 6600 (radeonsi, navi23), OpenGL 4.6)"],
            ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.129.03)"],
        ],
        "fonts": [
            "DejaVu Sans", "DejaVu Serif", "DejaVu Sans Mono", "Liberation Sans", "Liberation Serif",
            "Liberation Mono", "Noto Sans", "Ubuntu", "Cantarell", "FreeSans", "Nimbus Sans",
        ],
    },
}

VOICE_TABLE = {
    "de": ["Anna", "Petra"],
    "en": ["Samantha", "Daniel", "Karen", "Alex"],
    "es": ["Monica", "Paulina"],
    "fr": ["Amelie", "Thomas"],
    "it": ["Alice", "Luca"],
    "ja": ["Kyoko", "Otoya"],
    "ko": ["Yuna", "Sora"],
    "nl": ["Xander", "Ellen"],
    "pt": ["Luciana", "Joana"],
    "sv": ["Alva", "Oskar"],
    "zh": ["Ting-Ting", "Mei-Jia"],
}

_MASK = 0xFFFFFFFF


def _host_platform() -> str:
    if sys.platform == "darwin":
        return "darwin"
    if sys.platform in ("win32", "cygwin"):
        return "win32"
    return "linux"


def _sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _seed_int(seed: str, salt: str) -> int:
    return int(_sha256_hex(seed + "\u0000" + salt)[:8], 16) & _MASK


class _Rng:
    """mulberry32, bit-identical to the JavaScript implementation."""

    def __init__(self, seed: int) -> None:
        self._state = seed & _MASK

    def __call__(self) -> float:
        self._state = (self._state + 0x6D2B79F5) & _MASK
        t = self._state
        t = ((t ^ (t >> 15)) * (t | 1)) & _MASK
        t = (t ^ (t + (((t ^ (t >> 7)) * (t | 61)) & _MASK))) & _MASK
        return ((t ^ (t >> 14)) & _MASK) / 4294967296


def _pick(rng: _Rng, items: list[Any]) -> Any:
    return items[int(rng() * len(items)) % len(items)]


def _normalize_platform(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    return PLATFORM_ALIASES.get(value.strip().lower())


def resolve_fingerprint_option(value: Any) -> dict[str, Any] | None:
    """Validate the fingerprint option; returns None when the layer is off."""
    if value is None or value is False:
        return None
    if value is True:
        return {"enabled": True, "seed": None, "platform": None, "overrides": {}}
    if isinstance(value, str):
        seed = value.strip()
        if not seed:
            raise TypeError("fingerprint seed must be a non-empty string")
        if len(seed) > 128:
            raise TypeError("fingerprint seed must be at most 128 characters")
        return {"enabled": True, "seed": seed, "platform": None, "overrides": {}}
    if not isinstance(value, dict):
        raise TypeError("fingerprint must be a boolean, a seed string, or an options object")
    allowed = {"seed", "platform", "hardwareConcurrency", "deviceMemory", "fonts"}
    for key in value:
        if key not in allowed:
            raise TypeError(f'fingerprint: unsupported option "{key}"')
    seed: str | None = None
    if value.get("seed") is not None:
        raw = value["seed"]
        if not isinstance(raw, str) or not raw.strip():
            raise TypeError("fingerprint.seed must be a non-empty string")
        seed = raw.strip()
        if len(seed) > 128:
            raise TypeError("fingerprint.seed must be at most 128 characters")
    platform: str | None = None
    if value.get("platform") is not None:
        platform = _normalize_platform(value["platform"])
        if platform is None:
            raise TypeError("fingerprint.platform must be one of darwin, win32, linux (or macOS, Windows, Linux)")
    overrides: dict[str, Any] = {}
    if value.get("hardwareConcurrency") is not None:
        cores = value["hardwareConcurrency"]
        if isinstance(cores, bool) or not isinstance(cores, int) or not (1 <= cores <= 64):
            raise TypeError("fingerprint.hardwareConcurrency must be an integer between 1 and 64")
        overrides["hardwareConcurrency"] = cores
    if value.get("deviceMemory") is not None:
        memory = value["deviceMemory"]
        if isinstance(memory, bool) or memory not in (0.25, 0.5, 1, 2, 4, 8):
            raise TypeError("fingerprint.deviceMemory must be one of 0.25, 0.5, 1, 2, 4, 8")
        overrides["deviceMemory"] = memory
    if value.get("fonts") is not None:
        fonts = value["fonts"]
        if not isinstance(fonts, (list, tuple)) or not fonts or not all(isinstance(f, str) and f.strip() for f in fonts):
            raise TypeError("fingerprint.fonts must be a non-empty array of font family names")
        overrides["fonts"] = [f.strip() for f in fonts]
    return {"enabled": True, "seed": seed, "platform": platform, "overrides": overrides}


def user_agent_for(*, platform: Any = None, version: str = "159.0.0.0") -> str:
    host = _normalize_platform(platform) or _host_platform()
    return UA_TEMPLATES[host].replace("{version}", version)


def seed_for_profile(profile_dir: str | os.PathLike[str], explicit_seed: str | None = None) -> str:
    if explicit_seed:
        return explicit_seed
    resolved = str(Path(profile_dir).resolve())
    return "profile:" + _sha256_hex(resolved)[:24]


def _languages_from_accept_language(accept_language: Any, locale: Any) -> list[str]:
    tags: list[str] = []
    if isinstance(accept_language, str):
        for part in accept_language.split(","):
            tag = part.split(";")[0].strip()
            if tag and tag not in tags:
                tags.append(tag)
    if locale and locale not in tags:
        tags.insert(0, locale)
    if not tags:
        tags = ["en-US", "en"]
    primary = str(tags[0] or "en-US").split("-")[0].split("_")[0]
    if primary and primary not in tags:
        tags.append(primary)
    if "en" not in tags and primary != "en":
        tags.append("en")
    return tags[:4]


DEFAULT_VOICE_REGION = {
    "de": "DE", "en": "US", "es": "ES", "fr": "FR", "it": "IT",
    "ja": "JP", "ko": "KR", "nl": "NL", "pt": "BR", "sv": "SE", "zh": "CN",
}


def _voices_for(locale: str, host: str, rng: _Rng) -> list[dict[str, Any]]:
    primary = str(locale or "en-US").split("-")[0].split("_")[0].lower()
    names = VOICE_TABLE.get(primary) or VOICE_TABLE["en"]
    default_region = DEFAULT_VOICE_REGION.get(primary) or primary.upper()
    voices: list[dict[str, Any]] = []
    desired = 2 + int(rng() * 3)
    count = min(desired, len(names))
    pool = list(names)
    for index in range(count):
        pick_idx = int(rng() * len(pool)) % len(pool)
        name = pool.pop(pick_idx)
        lang = (locale or "en-US") if index == 0 else primary + "-" + default_region
        voices.append({"name": name, "lang": lang, "voiceURI": name, "localService": True, "default": index == 0})
    voices.append({"name": "Google US English", "lang": "en-US", "voiceURI": "Google US English", "localService": False, "default": False})
    return voices


@lru_cache(maxsize=1)
def _region_timezones() -> dict[str, list[str]]:
    raw = (
        resources.files(__package__)
        .joinpath("_page_scripts", "regions.json")
        .read_text(encoding="utf-8")
    )
    return json.loads(raw)


def derive_fingerprint(
    *,
    seed: str,
    platform: Any = None,
    locale: str = "en-US",
    timezone_id: str | None = None,
    accept_language: Any = None,
    user_agent: str | None = None,
    chrome_version: str = "159.0.0.0",
    overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Derive a complete, internally consistent fingerprint. Same inputs -> same output as the JS SDK."""
    if not isinstance(seed, str) or not seed:
        raise TypeError("derive_fingerprint requires a seed string")
    host = _normalize_platform(platform) or _host_platform()
    catalogue = HARDWARE[host]
    rng = _Rng(_seed_int(seed, "base"))
    overrides = overrides or {}

    cores = overrides.get("hardwareConcurrency")
    if cores is None:
        cores = _pick(rng, catalogue["cores"])
    memory = overrides.get("deviceMemory")
    if memory is None:
        memory = _pick(rng, catalogue["memory"])
    screen_entry = _pick(rng, catalogue["screens"])
    gpu = _pick(rng, catalogue["gpus"])
    base_fonts = overrides.get("fonts") or catalogue["fonts"]

    reserved = screen_entry["reservedHeight"]
    avail_height = max(600, screen_entry["height"] - reserved)
    viewport_height = max(480, avail_height - 87)
    viewport_width = min(screen_entry["width"], 1920)

    resolved_user_agent = (
        user_agent.strip() if isinstance(user_agent, str) and user_agent.strip() else UA_TEMPLATES[host].replace("{version}", chrome_version)
    )
    major_version = chrome_version.split(".")[0]
    # Mirror fingerprint.js: /Chrome\/(\d+)/ — ASCII digits only, first match anywhere in the UA.
    version_match = re.search(r"Chrome/([0-9]+)", resolved_user_agent)
    if version_match:
        major_version = version_match.group(1)
    brand_brand = "Google Chrome"

    effective_locale = locale.strip() if isinstance(locale, str) and locale.strip() else "en-US"
    languages = _languages_from_accept_language(accept_language, effective_locale)
    region_match = re.match(r"^[A-Za-z]{2,3}(?:[-_][A-Za-z]{4})?[-_]([A-Za-z]{2})(?:$|[-_])", effective_locale)
    locale_region = region_match.group(1).upper() if region_match else ""
    timezone_options = _region_timezones().get(locale_region) or ["UTC"]
    seed_timezone_id = timezone_options[int(rng() * len(timezone_options)) % len(timezone_options)]
    resolved_timezone_id = timezone_id.strip() if isinstance(timezone_id, str) and timezone_id.strip() else seed_timezone_id

    return {
        "version": FINGERPRINT_VERSION,
        "seed": seed[:128],
        "platform": NAVIGATOR_PLATFORM[host],
        "platformName": UA_CH_PLATFORM[host],
        "host": host,
        "locale": effective_locale,
        "timezoneId": resolved_timezone_id,
        "languages": languages,
        "userAgent": resolved_user_agent,
        "chromeMajor": major_version,
        "hardwareConcurrency": cores,
        "deviceMemory": memory,
        "screen": {
            "width": screen_entry["width"],
            "height": screen_entry["height"],
            "availWidth": screen_entry["width"],
            "availHeight": avail_height,
            "colorDepth": 24,
            "pixelDepth": 24,
            "devicePixelRatio": screen_entry["dpr"],
        },
        "viewport": {"width": viewport_width, "height": viewport_height},
        "webgl": {"vendor": gpu[0], "renderer": gpu[1]},
        "canvasSeed": _seed_int(seed, "canvas"),
        "audioSeed": _seed_int(seed, "audio"),
        "fonts": list(base_fonts),
        "speechVoices": _voices_for(locale, host, rng),
        "uaData": {
            "brands": [["Chromium", major_version], [brand_brand, major_version], ["Not_A Brand", "99"]],
            "platform": UA_CH_PLATFORM[host],
            "platformVersion": "14.5.0" if host == "darwin" else "10.0.0" if host == "win32" else "6.5.0",
            "mobile": False,
            "architecture": "arm" if host == "darwin" else "x86",
            "bitness": "64",
            "uaFullVersion": major_version + ".0.0.0",
        },
    }


def fingerprint_file_path(user_data_dir: str | os.PathLike[str]) -> str:
    return str(Path(user_data_dir).resolve() / ".local-chromium" / "fingerprint.json")


def load_fingerprint(user_data_dir: str | os.PathLike[str] | None, seed: str | None = None) -> dict[str, Any] | None:
    if not user_data_dir:
        return None
    file = fingerprint_file_path(user_data_dir)
    try:
        parsed = json.loads(Path(file).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict) or parsed.get("version") != FINGERPRINT_VERSION:
        return None
    if seed and parsed.get("seed") != seed:
        return None
    if not parsed.get("screen") or not parsed.get("webgl"):
        return None
    return parsed


def save_fingerprint(user_data_dir: str | os.PathLike[str] | None, fingerprint: dict[str, Any]) -> str | None:
    if not user_data_dir:
        return None
    file = Path(fingerprint_file_path(user_data_dir))
    file.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=str(file.parent), prefix=file.name + ".", suffix=".tmp")
    with os.fdopen(handle, "w", encoding="utf-8") as stream:
        stream.write(json.dumps(fingerprint, indent=2) + "\n")
    os.replace(temporary, file)
    return str(file)


_SOFTWARE_RENDERER_RE = re.compile(
    r"llvmpipe|swiftshader|software\s+(?:renderer|rasterizer)|microsoft\s+basic\s+render",
    re.IGNORECASE,
)


def resolve_fingerprint(
    *,
    user_data_dir: str | os.PathLike[str] | None,
    option: dict[str, Any] | None,
    platform: Any = None,
    locale: str | None = None,
    timezone_id: str | None = None,
    accept_language: Any = None,
    user_agent: str | None = None,
) -> dict[str, Any] | None:
    """Reuse the identity the profile persisted, otherwise derive and persist it."""
    if not option:
        return None
    if option.get("seed"):
        seed = option["seed"]
    elif user_data_dir:
        seed = seed_for_profile(user_data_dir, None)
    else:
        seed = f"ephemeral:{int(time.time() * 1000)}:{int.from_bytes(os.urandom(4), 'big')}"
    persisted = load_fingerprint(user_data_dir, seed)
    if persisted:
        if locale:
            persisted["locale"] = locale
            persisted["languages"] = _languages_from_accept_language(accept_language, locale)
        elif accept_language:
            persisted["languages"] = _languages_from_accept_language(accept_language, persisted.get("locale"))
        if isinstance(timezone_id, str) and timezone_id.strip():
            persisted["timezoneId"] = timezone_id.strip()
        if user_agent:
            persisted["userAgent"] = user_agent
        webgl = persisted.get("webgl")
        if isinstance(webgl, dict) and _SOFTWARE_RENDERER_RE.search(str(webgl.get("renderer") or "")):
            host = _normalize_platform(persisted.get("host")) or _normalize_platform(platform) or _host_platform()
            gpu = _pick(_Rng(_seed_int(seed, "gpu-heal")), HARDWARE[host]["gpus"])
            persisted["webgl"] = {"vendor": gpu[0], "renderer": gpu[1]}
            if user_data_dir:
                save_fingerprint(user_data_dir, persisted)
        return {
            "fingerprint": persisted,
            "seed": seed,
            "path": fingerprint_file_path(user_data_dir) if user_data_dir else None,
            "reused": True,
        }
    fingerprint = derive_fingerprint(
        seed=seed,
        platform=option.get("platform") or platform,
        locale=locale,
        timezone_id=timezone_id,
        accept_language=accept_language,
        user_agent=user_agent,
        overrides=option.get("overrides"),
    )
    written = save_fingerprint(user_data_dir, fingerprint) if user_data_dir else None
    return {"fingerprint": fingerprint, "seed": seed, "path": written, "reused": False}


def summarize_fingerprint(fingerprint: dict[str, Any] | None) -> dict[str, Any] | None:
    if not fingerprint:
        return None
    fonts = list(fingerprint.get("fonts") or [])
    return {
        "seed": fingerprint.get("seed"),
        "platform": fingerprint.get("platform"),
        "locale": fingerprint.get("locale"),
        "timezoneId": fingerprint.get("timezoneId"),
        "userAgent": fingerprint.get("userAgent"),
        "hardwareConcurrency": fingerprint.get("hardwareConcurrency"),
        "deviceMemory": fingerprint.get("deviceMemory"),
        "screen": dict(fingerprint.get("screen") or {}),
        "viewport": dict(fingerprint.get("viewport") or {}),
        "webgl": dict(fingerprint.get("webgl") or {}),
        "fonts": fonts,
        "fontCount": len(fonts),
        "languages": list(fingerprint.get("languages") or []),
        "voiceCount": len(fingerprint.get("speechVoices") or []),
        "canvasSeed": fingerprint.get("canvasSeed"),
        "audioSeed": fingerprint.get("audioSeed"),
    }


@lru_cache(maxsize=1)
def _init_source() -> str:
    return (
        resources.files(__package__)
        .joinpath("_page_scripts", "fingerprint_init.js")
        .read_text(encoding="utf-8")
    )


def fingerprint_init_source() -> str:
    """The vendored page-side init function source."""
    return _init_source()


def build_fingerprint_script(fingerprint: dict[str, Any] | None) -> str | None:
    """Serialise the page-side init call for add_init_script."""
    if not fingerprint:
        return None
    config = {
        "hardwareConcurrency": fingerprint.get("hardwareConcurrency"),
        "deviceMemory": fingerprint.get("deviceMemory"),
        "platform": fingerprint.get("platform"),
        "languages": fingerprint.get("languages"),
        "uaData": fingerprint.get("uaData"),
        "screen": fingerprint.get("screen"),
        "webgl": fingerprint.get("webgl"),
        "canvasSeed": fingerprint.get("canvasSeed"),
        "audioSeed": fingerprint.get("audioSeed"),
        "fonts": fingerprint.get("fonts"),
        "voices": fingerprint.get("speechVoices"),
    }
    return "(" + _init_source() + ")(" + json.dumps(config, separators=(",", ":")) + ");"
