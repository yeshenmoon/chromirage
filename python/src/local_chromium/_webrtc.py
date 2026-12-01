"""Chromium-native WebRTC IP handling policy (proxy privacy). Nothing is injected into page JavaScript."""
from __future__ import annotations

from typing import Any

_POLICIES = ("disable_non_proxied_udp", "default_public_interface_only")


def resolve_webrtc_policy(value: Any) -> str | None:
    """Validate ``webrtc_leak_prevention``; return the policy name, or None when the feature is off."""
    if value is None or value is False:
        return None
    if value is True:
        return "disable_non_proxied_udp"
    if isinstance(value, str) and value in _POLICIES:
        return value
    raise TypeError(
        'webrtc_leak_prevention must be False, True, "disable_non_proxied_udp" or '
        f'"default_public_interface_only" (got {value!r})'
    )


def chromium_webrtc_args(policy: str | None) -> list[str]:
    """Launch args for Chromium's ``--webrtc-ip-handling-policy`` switch.

    This is the spelling the Chromium 159 binary shipped by Playwright actually honors; the older
    ``--force-webrtc-ip-handling-policy`` is accepted but has no effect on that build.
    """
    if not policy:
        return []
    return [f"--webrtc-ip-handling-policy={policy}"]
