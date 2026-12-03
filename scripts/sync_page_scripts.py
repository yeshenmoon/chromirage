#!/usr/bin/env python3
"""Vendor the JS page-side init scripts into the Python package (single source of truth).

The Python SDK must run exactly the same page patches as the JavaScript SDK. Instead of keeping a
hand-maintained copy, the JS module exports its init function source and this script copies it. A test
in the JS suite fails when the vendored copy no longer matches the JS source.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS_DIR = ROOT / "packages" / "standard-chromium-local"
OUT_DIR = ROOT / "python" / "src" / "local_chromium" / "_page_scripts"

TARGETS = {
    "stealth_init.js": ("stealth.js", "STEALTH_INIT_SOURCE"),
    "fingerprint_init.js": ("fingerprint.js", "FINGERPRINT_INIT_SOURCE"),
    "snapshot.js": ("consistency.js", "FINGERPRINT_SNAPSHOT_SOURCE"),
    "coherence.js": ("consistency.js", "FINGERPRINT_COHERENCE_SOURCE"),
    "challenge_state.js": ("clearance.js", "CHALLENGE_STATE_SOURCE"),
}

# Plain data the Python port must share with the JS implementation (JSON, not JS source).
DATA_EXPORTS = {
    "regions.json": ("consistency.js", "REGION_TIMEZONES"),
}


def extract(module: str, export: str) -> str:
    code = (
        "import(\"" + (JS_DIR / module).as_posix() + "\").then(function (m) {"
        "var value = m." + export + ";"
        "if (typeof value !== 'string' || !value) { throw new Error('missing export " + export + "'); }"
        "process.stdout.write(value);"
        "});"
    )
    result = subprocess.run(
        ["node", "--input-type=module", "-e", code],
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise SystemExit(f"node failed for {module}: {result.stderr.decode('utf-8', 'replace').strip()}")
    return result.stdout.decode("utf-8")


def extract_json(module: str, export: str) -> str:
    code = (
        "import(\"" + (JS_DIR / module).as_posix() + "\").then(function (m) {"
        "process.stdout.write(JSON.stringify(m." + export + ", null, 2) + String.fromCharCode(10));"
        "});"
    )
    result = subprocess.run(["node", "--input-type=module", "-e", code], capture_output=True, check=False)
    if result.returncode != 0:
        raise SystemExit(f"node failed for {module}: {result.stderr.decode('utf-8', 'replace').strip()}")
    return result.stdout.decode("utf-8")


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest = {"source": "packages/standard-chromium-local", "files": {}, "data": {}}
    for name, (module, export) in TARGETS.items():
        text = extract(module, export)
        target = OUT_DIR / name
        target.write_text(text, encoding="utf-8")
        manifest["files"][name] = {
            "module": module,
            "export": export,
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "bytes": len(text.encode("utf-8")),
        }
        print(f"{name}: {len(text)} chars from {module}:{export}")
    for name, (module, export) in DATA_EXPORTS.items():
        text = extract_json(module, export)
        (OUT_DIR / name).write_text(text, encoding="utf-8")
        manifest["data"][name] = {
            "module": module,
            "export": export,
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "bytes": len(text.encode("utf-8")),
        }
        print(f"{name}: {len(text)} chars from {module}:{export}")
    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
