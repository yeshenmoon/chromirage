import json
from pathlib import Path

import pytest

from local_chromium._shields import classify_shield, is_retryable_shield, is_shielded, SHIELD_VENDORS

def _find_fixture() -> Path:
    """Locate the shared fixture file from either the repo layout or an installed package."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "packages" / "standard-chromium-local" / "test" / "fixtures" / "shield-cases.json"
        if candidate.is_file():
            return candidate
    raise FileNotFoundError("shield-cases.json not found; run tests from the repository")


FIXTURES = json.loads(_find_fixture().read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", FIXTURES["cases"], ids=[case["name"] for case in FIXTURES["cases"]])
def test_shared_fixtures(case):
    verdict = classify_shield(case["input"])
    assert verdict["vendor"] == case["expect"]["vendor"]
    assert verdict["kind"] == case["expect"]["kind"]
    assert verdict["embedded"] == case["expect"]["embedded"]


def test_prefers_real_vendor_over_cdn():
    verdict = classify_shield(
        {
            "status": 200,
            "headers": {"cf-ray": "abc-SIN"},
            "cookies": ["__cf_bm", "datadome"],
            "title": "The official shop",
            "html": "<html>real content</html>",
            "text": "Real shop content",
        }
    )
    assert verdict["vendor"] == "datadome"
    assert verdict["kind"] == "ok"


def test_full_page_mentioning_captcha_is_not_a_challenge():
    verdict = classify_shield(
        {
            "status": 200,
            "title": "Discord Status",
            "text": "All Systems Operational. Uptime over the past 90 days.",
            "html": '<script>var t="captcha";var v="verify";</script><div>status</div>',
        }
    )
    assert verdict["kind"] == "ok"


def test_structural_marker_still_detected():
    verdict = classify_shield(
        {"status": 200, "title": "Please wait", "text": "Loading", "html": '<div id="challenge-stage"><div class="cb-c">x</div></div>'}
    )
    assert verdict["kind"] == "challenge"


def test_hard_block_is_not_retryable():
    blocked = classify_shield(
        {"status": 403, "text": "The requested URL was rejected. Please consult with your administrator.", "html": "<html></html>"}
    )
    assert blocked["kind"] == "block"
    assert is_shielded(blocked) is True
    assert is_retryable_shield(blocked) is False
    assert is_retryable_shield(classify_shield({"status": 403, "title": "Just a moment..."})) is True


def test_junk_input_never_throws():
    for junk in (None, {}, {"headers": None}, {"cookies": 5}, {"html": 42}, {"status": "x"}, ["weird"]):
        verdict = classify_shield(junk)  # type: ignore[arg-type]
        assert verdict["vendor"] in SHIELD_VENDORS
        assert isinstance(verdict["kind"], str)
