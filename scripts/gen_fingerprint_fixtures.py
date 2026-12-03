#!/usr/bin/env python3
"""Generate the cross-SDK fingerprint fixture from the JavaScript implementation.

python/tests/fixtures/fingerprints.json is asserted by both test suites, so a change to either derivation
that breaks parity fails on both sides.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS_DIR = ROOT / "packages" / "standard-chromium-local"
OUT = ROOT / "python" / "tests" / "fixtures" / "fingerprints.json"

CASES = [
    {
        "name": "darwin-ja",
        "options": {"seed": "alpha", "platform": "darwin", "locale": "ja-JP", "acceptLanguage": "ja-JP,ja;q=0.9,en;q=0.8"},
    },
    {"name": "win32-en", "options": {"seed": "beta", "platform": "win32", "locale": "en-US"}},
    {
        "name": "linux-de",
        "options": {"seed": "gamma", "platform": "linux", "locale": "de-DE", "acceptLanguage": "de-DE,de;q=0.9,en;q=0.8"},
    },
    {
        "name": "darwin-overrides",
        "options": {
            "seed": "delta",
            "platform": "darwin",
            "locale": "fr-FR",
            "overrides": {"hardwareConcurrency": 16, "deviceMemory": 32, "fonts": ["Arial", "Menlo"]},
        },
    },
    {
        "name": "darwin-custom-ua",
        "options": {
            "seed": "epsilon",
            "platform": "darwin",
            "locale": "zh-TW",
            "acceptLanguage": "zh-TW,zh;q=0.9,en;q=0.8",
            "userAgent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
        },
    },
]


def main() -> None:
    script = (
        "import(" + json.dumps((JS_DIR / "fingerprint.js").as_posix()) + ").then(function (m) {"
        "var cases = " + json.dumps(CASES) + ";"
        "var out = cases.map(function (item) {"
        "  return { name: item.name, options: item.options, fingerprint: m.deriveFingerprint(item.options) };"
        "});"
        "process.stdout.write(JSON.stringify(out, null, 2) + String.fromCharCode(10));"
        "});"
    )
    result = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, check=False)
    if result.returncode != 0:
        raise SystemExit(result.stderr.decode("utf-8", "replace"))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(result.stdout.decode("utf-8"), encoding="utf-8")
    print(f"wrote {OUT} ({len(CASES)} cases)")


if __name__ == "__main__":
    main()
