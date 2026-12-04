"""Automation-signal concealment for the Python SDK.

The page-side init function is the exact source the JavaScript SDK uses (vendored by
scripts/sync_page_scripts.py); only option validation and config building live here, so both SDKs run
byte-identical page patches.
"""

from __future__ import annotations

import json
from functools import lru_cache
from importlib import resources
from typing import Any

STEALTH_FLAGS = (
    "webdriver",
    "chrome",
    "chromeRuntime",
    "plugins",
    "permissions",
    "webrtc",
    "patchIntegrity",
    "userAgentData",
    "deviceHints",
    "mediaDevices",
    "workers",
    "artifacts",
)

PLUGIN_DEFAULTS = (
    "PDF Viewer",
    "Chrome PDF Viewer",
    "Chromium PDF Viewer",
    "Microsoft Edge PDF Viewer",
    "WebKit built-in PDF",
)


@lru_cache(maxsize=1)
def _init_source() -> str:
    return (
        resources.files(__package__)
        .joinpath("_page_scripts", "stealth_init.js")
        .read_text(encoding="utf-8")
    )


def stealth_init_source() -> str:
    """The vendored page-side init function source."""
    return _init_source()


def resolve_stealth_option(value: Any) -> dict[str, Any] | None:
    """Validate the stealth option; returns None when the layer is off."""
    if value is None or value is False:
        return None
    settings = {flag: True for flag in STEALTH_FLAGS}
    if value is True:
        return {"enabled": True, "settings": settings, "plugins": list(PLUGIN_DEFAULTS)}
    if not isinstance(value, dict):
        raise TypeError("stealth must be a boolean or an object of per-layer booleans")
    for key, flag in value.items():
        if key not in STEALTH_FLAGS and key != "plugins":
            supported = ", ".join((*STEALTH_FLAGS, "plugins"))
            raise TypeError(f'stealth: unsupported option "{key}". Supported: {supported}.')
        if key == "plugins":
            # ``plugins: false`` turns the layer off; a list replaces the default plugin names.
            if flag is False:
                settings["plugins"] = False
                continue
            if (
                not isinstance(flag, (list, tuple))
                or not flag
                or not all(isinstance(name, str) and name.strip() for name in flag)
            ):
                raise TypeError("stealth.plugins must be False or a non-empty list of plugin names")
            continue
        if not isinstance(flag, bool):
            raise TypeError(f"stealth.{key} must be a boolean")
        settings[key] = flag
    plugins = (
        [name.strip() for name in value["plugins"]]
        if isinstance(value.get("plugins"), (list, tuple))
        else list(PLUGIN_DEFAULTS)
    )
    return {"enabled": True, "settings": settings, "plugins": plugins}


def notification_permission_from(permissions: Any) -> str:
    """Map Playwright's ordered permission list onto the notification permission a page reports."""
    if not isinstance(permissions, (list, tuple)):
        return "default"
    for entry in permissions:
        if not isinstance(entry, str):
            continue
        if entry == "notifications" or entry.startswith("notifications:"):
            parts = entry.split(":")
            return "denied" if len(parts) > 1 and parts[1] == "denied" else "granted"
    return "default"


def build_stealth_script(
    option: dict[str, Any] | None,
    *,
    permissions: Any = None,
    user_agent_data: dict[str, Any] | None = None,
    headless: bool = False,
    hardware_concurrency: int | None = None,
    device_memory: int | None = None,
    device_seed: int | None = None,
    platform: str | None = None,
    languages: list[str] | None = None,
    user_agent: str | None = None,
    webgl: dict[str, Any] | None = None,
) -> str | None:
    """Serialise the page-side init call for add_init_script."""
    if not option:
        return None
    webgl_cfg = (
        {"vendor": webgl["vendor"], "renderer": webgl["renderer"]}
        if isinstance(webgl, dict) and webgl.get("vendor") and webgl.get("renderer")
        else None
    )
    config = {
        "settings": dict(option["settings"]),
        "plugins": list(option["plugins"]),
        "notificationPermission": notification_permission_from(permissions),
        "grantedPermissions": list(permissions) if isinstance(permissions, (list, tuple)) else [],
        "uaMetadata": user_agent_data,
        "headless": bool(headless),
        "hardwareConcurrency": hardware_concurrency if isinstance(hardware_concurrency, int) else None,
        "deviceMemory": device_memory if isinstance(device_memory, int) else None,
        "deviceSeed": device_seed if isinstance(device_seed, int) else 1,
        "platform": platform,
        "languages": list(languages) if languages else None,
        "userAgent": user_agent,
        "webgl": webgl_cfg,
    }
    return "(" + _init_source() + ")(" + json.dumps(config, separators=(",", ":")) + ");"
