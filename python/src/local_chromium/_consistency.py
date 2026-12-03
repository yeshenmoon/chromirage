"""Fingerprint snapshot collection and cross-field assertions for the Python SDK.

Both pieces are the JavaScript implementation evaluated inside the page (the engine is pure JS with no Node
APIs), vendored word for word by scripts/sync_page_scripts.py, so the Python and JS SDKs cannot disagree.
"""

from __future__ import annotations

import json
from functools import lru_cache
from importlib import resources
from typing import Any


@lru_cache(maxsize=1)
def _snapshot_source() -> str:
    return (
        resources.files(__package__)
        .joinpath("_page_scripts", "snapshot.js")
        .read_text(encoding="utf-8")
    )


@lru_cache(maxsize=1)
def _coherence_source() -> str:
    return (
        resources.files(__package__)
        .joinpath("_page_scripts", "coherence.js")
        .read_text(encoding="utf-8")
    )


def snapshot_source() -> str:
    """The vendored page-side reader source."""
    return _snapshot_source()


def coherence_source() -> str:
    """The vendored assertion engine source."""
    return _coherence_source()


REGION_TIMEZONES: dict[str, list[str]] = json.loads(
    resources.files(__package__).joinpath("_page_scripts", "regions.json").read_text(encoding="utf-8")
)


def snapshot_script(*, timezone: str | None = None, probe_fonts: list[str] | None = None, capture: bool = False) -> str:
    """JavaScript expression that returns the raw snapshot."""
    options = {
        "timezone": timezone,
        "probeFonts": list(probe_fonts or []),
        "capture": capture is True,
    }
    return "(" + _snapshot_source() + ")(" + json.dumps(options) + ")"


def coherence_script(raw: dict[str, Any], **options: Any) -> str:
    """JavaScript expression that runs the assertion engine over a snapshot."""
    payload = {
        "stealth": bool(options.get("stealth")),
        "fingerprint": bool(options.get("fingerprint")),
        "probeFonts": list(options.get("probe_fonts") or []),
        "aligned": bool(options.get("aligned")),
    }
    return "(" + _coherence_source() + ")(" + json.dumps(raw) + "," + json.dumps(payload) + ")"


def collect_page_snapshot(
    page: Any,
    *,
    timezone: str | None = None,
    probe_fonts: list[str] | None = None,
    capture: bool = False,
) -> dict[str, Any]:
    """Read every fingerprint surface from the page (read-only)."""
    return page.evaluate(snapshot_script(timezone=timezone, probe_fonts=probe_fonts, capture=capture))


async def collect_page_snapshot_async(
    page: Any,
    *,
    timezone: str | None = None,
    probe_fonts: list[str] | None = None,
    capture: bool = False,
) -> dict[str, Any]:
    return await page.evaluate(snapshot_script(timezone=timezone, probe_fonts=probe_fonts, capture=capture))


def assert_fingerprint_coherence(
    page: Any,
    raw: dict[str, Any],
    *,
    stealth: bool = False,
    fingerprint: bool = False,
    probe_fonts: list[str] | None = None,
    aligned: bool = False,
) -> dict[str, Any]:
    """Assert that every fingerprint field agrees with every other one."""
    return page.evaluate(
        coherence_script(
            raw, stealth=stealth, fingerprint=fingerprint, probe_fonts=probe_fonts, aligned=aligned
        )
    )


async def assert_fingerprint_coherence_async(
    page: Any,
    raw: dict[str, Any],
    *,
    stealth: bool = False,
    fingerprint: bool = False,
    probe_fonts: list[str] | None = None,
    aligned: bool = False,
) -> dict[str, Any]:
    return await page.evaluate(
        coherence_script(
            raw, stealth=stealth, fingerprint=fingerprint, probe_fonts=probe_fonts, aligned=aligned
        )
    )


def failed_checks(report: dict[str, Any]) -> list[dict[str, Any]]:
    """Convenience: the checks that failed."""
    return [item for item in report.get("checks", []) if item.get("consistent") is False]
