import json
import sqlite3
import tempfile
import unittest
import warnings
from pathlib import Path

import local_chromium as client
from local_chromium._profiles import ClearanceBindingWarning

UA = "Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0 Safari/537.36"


class _Ctx:
    def close(self):
        return None


def _write_store(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL)")
    conn.executemany("INSERT INTO cookies VALUES (?, ?, ?)", rows)
    conn.commit()
    conn.close()


def _names(path: Path):
    conn = sqlite3.connect(str(path))
    try:
        return [r[0] for r in conn.execute("SELECT name FROM cookies ORDER BY name")]
    finally:
        conn.close()


class ClearanceBindingTests(unittest.TestCase):
    def test_record_check_and_survives_metadata_rewrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = []

            def launcher(user_data_dir, **kwargs):
                seen.append(kwargs)
                return _Ctx()

            mgr = client.ProfileManager(tmp, sync_launcher=launcher)
            self.assertEqual(
                mgr.check_clearance_binding("ghost", exit_ip="1.2.3.4"),
                {"bound": False, "matches": False, "reason": "profile does not exist", "stored": None},
            )
            with self.assertRaises(FileNotFoundError):
                mgr.record_clearance_binding("ghost", exit_ip="1.2.3.4", user_agent=UA)
            mgr.ensure("acct")
            mgr.launch("acct").close()
            self.assertIsNone(mgr.get_clearance_binding("acct"))
            meta = json.loads(Path(tmp, "acct", "metadata.json").read_text())
            self.assertNotIn("clearance_binding", meta)
            with self.assertRaises(TypeError):
                mgr.record_clearance_binding("acct", exit_ip="", user_agent=UA)

            stored = mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)
            self.assertEqual(set(stored), {"exit_ip", "user_agent", "captured_at"})
            self.assertEqual(mgr.get_clearance_binding("acct"), stored)
            self.assertTrue(mgr.check_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)["matches"])
            moved = mgr.check_clearance_binding("acct", exit_ip="198.51.100.9", user_agent=UA)
            self.assertFalse(moved["matches"])
            self.assertIn("exit IP changed (recorded 203.0.113.7, current 198.51.100.9)", moved["reason"])
            self.assertIn("User-Agent changed", mgr.check_clearance_binding("acct", user_agent="Other/1.0")["reason"])
            self.assertIn("cannot compare", mgr.check_clearance_binding("acct")["reason"])

            mgr.ensure("acct", notes="n")
            mgr.launch("acct").close()
            self.assertEqual(mgr.get_clearance_binding("acct"), stored)
            mgr.clone("acct", "acct-copy")
            self.assertEqual(mgr.get_clearance_binding("acct-copy"), stored)
            self.assertTrue(all("on_exit_change" not in k and "exit_ip" not in k for k in seen))

    def test_purge_is_a_noop_without_profile_or_store_and_edits_only_clearance_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            mgr = client.ProfileManager(tmp)
            self.assertEqual(
                mgr.purge_clearance("missing"),
                {"profile": "missing", "exists": False, "purged": 0, "stores": [], "binding_cleared": False},
            )
            mgr.ensure("acct")
            mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)
            result = mgr.purge_clearance("acct")
            self.assertEqual((result["purged"], result["stores"]), (0, []))
            self.assertIsNone(mgr.get_clearance_binding("acct"))

            store = Path(tmp, "acct", "user-data", "Default", "Network", "Cookies")
            legacy = Path(tmp, "acct", "user-data", "Default", "Cookies")
            _write_store(store, [
                (".example.com", "cf_clearance", "a"), (".example.com", "__cf_bm", "b"),
                (".other.org", "cf_clearance", "c"), (".example.com", "session", "keep"),
            ])
            _write_store(legacy, [(".example.com", "cf_clearance", "old"), (".example.com", "pref", "keep")])
            mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)

            mgr.acquire_lock("acct")
            with self.assertRaises(client.ProfileLockedError):
                mgr.purge_clearance("acct")
            mgr.release_lock("acct")
            self.assertEqual(len(_names(store)), 4)

            result = mgr.purge_clearance("acct")
            self.assertEqual(result["purged"], 4)
            self.assertEqual([s["deleted"] for s in result["stores"]], [3, 1])
            self.assertTrue(result["binding_cleared"])
            self.assertEqual(_names(store), ["session"])
            self.assertEqual(_names(legacy), ["pref"])
            self.assertIsNone(mgr.get_clearance_binding("acct"))
            self.assertFalse(mgr.get("acct")["locked"])

    def test_launch_is_unchanged_by_default_and_acts_only_on_explicit_on_exit_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = []

            def launcher(user_data_dir, **kwargs):
                seen.append(kwargs)
                return _Ctx()

            mgr = client.ProfileManager(tmp, sync_launcher=launcher)
            mgr.ensure("acct")
            store = Path(tmp, "acct", "user-data", "Default", "Network", "Cookies")
            _write_store(store, [(".example.com", "cf_clearance", "a"), (".example.com", "session", "keep")])
            mgr.record_clearance_binding("acct", exit_ip="203.0.113.7", user_agent=UA)

            with warnings.catch_warnings():
                warnings.simplefilter("error")
                ctx = mgr.launch("acct", headless=True, user_agent="Other/1.0")
                ctx.close()
                self.assertEqual(seen[-1], {"headless": True, "user_agent": "Other/1.0"})
                self.assertFalse(hasattr(ctx, "clearance_check"))
                mgr.launch("acct", on_exit_change="ignore", exit_ip="198.51.100.9").close()
                self.assertEqual(seen[-1], {})
                matching = mgr.launch("acct", on_exit_change="warn", exit_ip="203.0.113.7")
                matching.close()
                self.assertTrue(matching.clearance_check["matches"])
            self.assertEqual(_names(store), ["cf_clearance", "session"])

            with self.assertRaises(TypeError):
                mgr.launch("acct", on_exit_change="nuke")
            with self.assertRaises(TypeError):
                mgr.launch("acct", on_exit_change="warn")
            self.assertFalse(mgr.get("acct")["locked"])

            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                warned = mgr.launch("acct", on_exit_change="warn", exit_ip="198.51.100.9")
                warned.close()
            self.assertTrue(any(issubclass(w.category, ClearanceBindingWarning) for w in caught))
            self.assertEqual(seen[-1], {})
            self.assertEqual(_names(store), ["cf_clearance", "session"])
            self.assertIsNotNone(mgr.get_clearance_binding("acct"))

            purged = mgr.launch("acct", on_exit_change="purge", exit_ip="198.51.100.9")
            purged.close()
            self.assertEqual(purged.clearance_check["purge"]["purged"], 1)
            self.assertEqual(_names(store), ["session"])
            self.assertIsNone(mgr.get_clearance_binding("acct"))


NOW = 1764763200000  # 2026-12-03T12:00:00Z, mirroring the JS clearance tests


def _cookie(**overrides):
    base = {
        "name": "cf_clearance",
        "value": "token-value-abc",
        "domain": ".example.com",
        "path": "/",
        "secure": True,
        "httpOnly": True,
        "sameSite": "None",
        "expires": NOW / 1000 + 3600,
    }
    base.update(overrides)
    return base


class ClearanceDiagnosisTests(unittest.TestCase):
    def test_describes_whether_the_browser_would_send_the_cookie(self):
        described = client.describe_clearance([_cookie()], "https://www.example.com/path", now=NOW)
        self.assertTrue(described["present"])
        self.assertTrue(described["wouldSend"])
        self.assertEqual(described["reason"], "would-send")
        self.assertEqual(described["cookie"]["domain"], ".example.com")
        self.assertTrue(described["cookie"]["secure"])
        self.assertGreater(described["expiresInMs"], 0)
        self.assertNotIn("token-value-abc", json.dumps(described))
        self.assertEqual(described["cookie"]["valueFingerprint"], "15:token-")

        absent = client.describe_clearance([], "https://example.com/", now=NOW)
        self.assertFalse(absent["present"])
        self.assertEqual(absent["reason"], "absent")

    def test_distinguishes_absent_from_present_but_unusable(self):
        wrong_host = client.describe_clearance([_cookie(domain=".other.org")], "https://example.com/", now=NOW)
        self.assertTrue(wrong_host["present"])
        self.assertFalse(wrong_host["wouldSend"])
        self.assertEqual(wrong_host["reason"], "no-domain-match")

        wrong_path = client.describe_clearance([_cookie(path="/admin")], "https://example.com/shop", now=NOW)
        self.assertEqual(wrong_path["reason"], "path-mismatch")

        expired = client.describe_clearance([_cookie(expires=NOW / 1000 - 10)], "https://example.com/", now=NOW)
        self.assertEqual(expired["reason"], "expired")

        insecure = client.describe_clearance([_cookie()], "http://example.com/", now=NOW)
        self.assertEqual(insecure["reason"], "secure-context-mismatch")

    def test_detects_a_reissued_token_without_exposing_values(self):
        before = client.describe_clearance([_cookie(value="first-token")], "https://example.com/", now=NOW)
        after = client.describe_clearance([_cookie(value="second-token-longer")], "https://example.com/", now=NOW)
        self.assertTrue(client.clearance_value_changed(before, after))
        self.assertFalse(client.clearance_value_changed(before, before))
        self.assertIsNone(client.clearance_value_changed(None, after))

    def test_attributes_a_rechallenge_to_the_clearance_layer(self):
        clearance = client.describe_clearance([_cookie()], "https://example.com/", now=NOW)
        report = client.attribute_clearance_rechallenge(
            status="interstitial_timeout",
            url="https://example.com/",
            clearance=clearance,
            interaction={"forcedNavigations": 2},
        )
        self.assertEqual(report["code"], "clearance-rechallenge")
        self.assertEqual(report["attribution"], "clearance")
        self.assertEqual(report["primaryCause"], "navigation-interrupted-telemetry")
        self.assertIn("clearance-rechallenge", report["indicators"])
        self.assertIn("clearance-attached", report["indicators"])
        self.assertTrue(report["validated"]["clearance"]["wouldSend"])
        self.assertEqual(client.challenge_layer({"status": "interstitial_timeout", "rechallenge": report}), "clearance")
        self.assertEqual(client.challenge_layer({"status": "interstitial_timeout"}), "challenge")

    def test_attributes_the_specific_causes(self):
        clearance = client.describe_clearance([_cookie()], "https://example.com/", now=NOW)
        not_attached = client.describe_clearance([_cookie(domain=".other.org")], "https://example.com/", now=NOW)
        self.assertEqual(
            client.attribute_clearance_rechallenge(
                status="interstitial", url="https://example.com/", clearance=not_attached
            )["primaryCause"],
            "clearance-not-attached",
        )

        clicked = client.attribute_clearance_rechallenge(
            status="interstitial_timeout",
            url="https://example.com/",
            clearance=clearance,
            interaction={"clicked": True, "interactive": False, "clickDelayMs": 120},
        )
        codes = [cause["code"] for cause in clicked["causes"]]
        self.assertIn("click-on-non-interactive-widget", codes)
        self.assertIn("interaction-too-fast", codes)

        early = client.attribute_clearance_rechallenge(
            status="interstitial_timeout",
            url="https://example.com/",
            clearance=clearance,
            clearance_age_ms=client.FINALIZE_GRACE_MS - 1,
        )
        self.assertEqual(early["primaryCause"], "clearance-not-finalised")

        chained = client.attribute_clearance_rechallenge(
            status="interstitial_timeout",
            url="https://example.com/",
            clearance=client.describe_clearance([_cookie(value="replacement")], "https://example.com/", now=NOW),
            issued_clearance=clearance,
            clearance_age_ms=20000,
            first_challenge={"cRay": "ray-one", "cType": "managed"},
            # A response token exists, so "was our token accepted?" is a real question.
            challenge={"cRay": "ray-two", "cType": "managed", "turnstileTokenLength": 1024, "challengeScriptLoaded": True},
        )
        chained_codes = [cause["code"] for cause in chained["causes"]]
        self.assertIn("clearance-reissued", chained_codes)
        self.assertIn("new-challenge-chain", chained_codes)
        self.assertTrue(chained["validated"]["navigation"]["rayChanged"])

        rejected = client.attribute_clearance_rechallenge(
            status="interstitial_timeout",
            url="https://example.com/",
            clearance=clearance,
            response={"status": 403, "cfMitigated": "challenge", "cfRay": "8c1"},
        )
        self.assertEqual(rejected["primaryCause"], "server-rejected-clearance")
        self.assertIn("header:cf-mitigated=challenge", rejected["indicators"])

    def test_names_the_decisive_cause_when_the_widget_never_completed(self):
        # The live nopecha signature: cookie carried, still a challenge screen, no response token.
        report = client.attribute_clearance_rechallenge(
            status="interstitial_timeout",
            url="https://nopecha.com/demo/cloudflare",
            page_title="Just a moment...",
            clearance=client.describe_clearance(
                [_cookie(domain=".nopecha.com", value="later-value")], "https://nopecha.com/demo/cloudflare", now=NOW
            ),
            issued_clearance=client.describe_clearance(
                [_cookie(domain=".nopecha.com", value="early-value")], "https://nopecha.com/demo/cloudflare", now=NOW
            ),
            clearance_age_ms=40000,
            response={"status": 403, "cfMitigated": "challenge", "cfRay": "a642fe558f685f2c-SIN"},
            challenge={"turnstileTokenLength": 0, "challengeScriptLoaded": True, "interactive": False},
            first_challenge={"cRay": "a642fc91cf3887dd"},
            interaction={"clicked": False, "forcedNavigations": 0, "softReloads": 0},
        )
        self.assertEqual(report["primaryCause"], "challenge-never-completed")
        codes = [cause["code"] for cause in report["causes"]]
        self.assertNotIn("clearance-reissued", codes)
        self.assertNotIn("new-challenge-chain", codes)
        self.assertIsNone(report["validated"]["clearance"]["valueChanged"])
        self.assertIn("clearance-attached", report["indicators"])

    def test_stays_silent_without_a_clearance_or_a_challenge(self):
        self.assertIsNone(
            client.attribute_clearance_rechallenge(
                status="interstitial_timeout",
                url="https://example.com/",
                clearance=client.describe_clearance([], "https://example.com/", now=NOW),
            )
        )
        self.assertIsNone(
            client.attribute_clearance_rechallenge(
                status="ok",
                url="https://example.com/",
                clearance=client.describe_clearance([_cookie()], "https://example.com/", now=NOW),
            )
        )

    def test_a_site_loading_the_challenge_script_is_not_a_rechallenge(self):
        # Regression: the HTML heuristic calls a site page "interstitial" when it loads turnstile/v0/api.js.
        self.assertIsNone(
            client.attribute_clearance_rechallenge(
                status="interstitial",
                url="https://nowsecure.nl/",
                page_title="nowsecure.nl",
                clearance=client.describe_clearance(
                    [_cookie(domain=".nowsecure.nl")], "https://nowsecure.nl/", now=NOW
                ),
                challenge={"challengeScriptLoaded": True, "turnstileTokenLength": 0},
            )
        )

    def test_a_real_challenge_screen_is_still_attributed(self):
        for title in ("Just a moment...", "Performing security verification", "Attention Required! | Cloudflare"):
            report = client.attribute_clearance_rechallenge(
                status="interstitial_timeout",
                url="https://example.com/",
                page_title=title,
                clearance=client.describe_clearance([_cookie()], "https://example.com/", now=NOW),
            )
            self.assertIsNotNone(report, title)
            self.assertEqual(report["code"], client.CLEARANCE_RECHALLENGE_CODE)
            self.assertEqual(report["attribution"], client.CLEARANCE_ATTRIBUTION)

    def test_challenge_stage_classification(self):
        self.assertEqual(client.challenge_stage_of(None), "unknown")
        self.assertEqual(client.challenge_stage_of({"interactive": True}), "checkbox")
        self.assertEqual(client.challenge_stage_of({"success": True}), "solved")
        self.assertEqual(client.challenge_stage_of({"hasChallengeOpt": True}), "verifying")

    def test_vendored_probe_matches_the_js_source(self):
        source = client.challenge_state_source()
        self.assertTrue(source.startswith("function"))
        self.assertEqual(client.challenge_state_script(), f"({source})()")
        for field in ("_cf_chl_opt", "cRay", "cType", "cvId", "cf-turnstile-response", "hasFocus"):
            self.assertIn(field, source)

    def test_read_challenge_state_is_observational_and_safe(self):
        class FakePage:
            def __init__(self, payload=None, explode=False):
                self.payload = payload
                self.explode = explode

            def evaluate(self, script):
                if self.explode:
                    raise RuntimeError("page gone")
                return self.payload

        self.assertEqual(client.read_challenge_state(FakePage({"cRay": "r1"})), {"cRay": "r1"})
        self.assertIsNone(client.read_challenge_state(FakePage(explode=True)))
        self.assertIsNone(client.read_challenge_state(object()))


if __name__ == "__main__":
    unittest.main()
