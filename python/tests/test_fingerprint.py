import json
import tempfile
import unittest
from pathlib import Path

from local_chromium._fingerprint import (
    FINGERPRINT_VERSION,
    derive_fingerprint,
    fingerprint_file_path,
    load_fingerprint,
    resolve_fingerprint,
    resolve_fingerprint_option,
    seed_for_profile,
    summarize_fingerprint,
    user_agent_for,
    build_fingerprint_script,
)

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "fingerprints.json"


def _derive(options):
    return derive_fingerprint(
        seed=options["seed"],
        platform=options.get("platform"),
        locale=options.get("locale", "en-US"),
        accept_language=options.get("acceptLanguage"),
        user_agent=options.get("userAgent"),
        overrides=options.get("overrides"),
    )


class FingerprintParityTests(unittest.TestCase):
    def test_matches_the_javascript_fixture(self):
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(cases), 3)
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(_derive(case["options"]), case["fingerprint"])

    def test_is_deterministic_and_differs_across_seeds(self):
        first = _derive({"seed": "alpha", "platform": "darwin", "locale": "ja-JP"})
        second = _derive({"seed": "alpha", "platform": "darwin", "locale": "ja-JP"})
        other = _derive({"seed": "beta", "platform": "darwin", "locale": "ja-JP"})
        self.assertEqual(first, second)
        self.assertNotEqual(first["canvasSeed"], other["canvasSeed"])
        self.assertNotEqual(first["audioSeed"], other["audioSeed"])
        self.assertEqual(first["version"], FINGERPRINT_VERSION)
        self.assertLessEqual(first["screen"]["availHeight"], first["screen"]["height"])
        self.assertTrue(first["speechVoices"])
        self.assertTrue(first["webgl"]["renderer"].startswith("ANGLE"))


class FingerprintOptionTests(unittest.TestCase):
    def test_validation(self):
        self.assertIsNone(resolve_fingerprint_option(None))
        self.assertIsNone(resolve_fingerprint_option(False))
        self.assertEqual(resolve_fingerprint_option(True)["seed"], None)
        self.assertEqual(resolve_fingerprint_option("abc")["seed"], "abc")
        configured = resolve_fingerprint_option(
            {"seed": "s", "platform": "Windows", "hardwareConcurrency": 12, "deviceMemory": 16, "fonts": ["Arial"]}
        )
        self.assertEqual(configured["platform"], "win32")
        self.assertEqual(configured["overrides"]["hardwareConcurrency"], 12)
        with self.assertRaisesRegex(TypeError, "non-empty string"):
            resolve_fingerprint_option("  ")
        with self.assertRaisesRegex(TypeError, "platform must be one of"):
            resolve_fingerprint_option({"platform": "beos"})
        with self.assertRaisesRegex(TypeError, "between 1 and 64"):
            resolve_fingerprint_option({"hardwareConcurrency": 0})
        with self.assertRaisesRegex(TypeError, "deviceMemory must be"):
            resolve_fingerprint_option({"deviceMemory": 3})
        with self.assertRaisesRegex(TypeError, "non-empty array"):
            resolve_fingerprint_option({"fonts": []})
        with self.assertRaisesRegex(TypeError, 'unsupported option "nope"'):
            resolve_fingerprint_option({"nope": 1})

    def test_seed_and_ua_helpers(self):
        self.assertEqual(seed_for_profile("/tmp/profile-a"), seed_for_profile("/tmp/profile-a"))
        self.assertNotEqual(seed_for_profile("/tmp/profile-a"), seed_for_profile("/tmp/profile-b"))
        self.assertEqual(seed_for_profile("/tmp/profile-a", "explicit"), "explicit")
        self.assertIn("Windows NT", user_agent_for(platform="win32"))


class FingerprintPersistenceTests(unittest.TestCase):
    def test_persists_and_reuses_one_identity(self):
        option = resolve_fingerprint_option(True)
        with tempfile.TemporaryDirectory() as directory:
            first = resolve_fingerprint(user_data_dir=directory, option=option, platform="darwin", locale="de-DE")
            self.assertFalse(first["reused"])
            self.assertTrue(Path(fingerprint_file_path(directory)).exists())
            second = resolve_fingerprint(user_data_dir=directory, option=option, platform="darwin", locale="de-DE")
            self.assertTrue(second["reused"])
            self.assertEqual(second["fingerprint"]["canvasSeed"], first["fingerprint"]["canvasSeed"])
            self.assertEqual(load_fingerprint(directory, "other-seed"), None)

            summary = summarize_fingerprint(first["fingerprint"])
            self.assertEqual(summary["seed"], first["seed"])
            self.assertEqual(summary["fontCount"], len(summary["fonts"]))

            script = build_fingerprint_script(first["fingerprint"])
            self.assertIn("[native code]", script)
            self.assertIn('"canvasSeed"', script)


if __name__ == "__main__":
    unittest.main()
