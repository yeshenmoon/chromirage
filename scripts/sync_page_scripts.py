#!/usr/bin/env python3
"""Vendor the JS page-side init scripts into the Python package (single source of truth).

The Python SDK must run exactly the same page patches as the JavaScript SDK. Instead of keeping a
hand-maintained copy, the JS module exports its init function source and this script copies it. A test
in the JS suite fails when the vendored copy no longer matches the JS source.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS_DIR = ROOT / "packages" / "standard-chromium-local"
OUT_DIR = ROOT / "python" / "src" / "local_chromium" / "_page_scripts"

TARGETS = {
    "stealth_init.js": ("stealth.js", "STEALTH_INIT_SOURCE"),
    "fingerprint_init.js": ("fingerprint.js", "FINGERPRINT_INIT_SOURCE"),
    "snapshot.js": ("consistency.js", "FINGERPRINT_SNAPSHOT_SOURCE"),
    "coherence.js": ("consistency.js", "FINGERPRINT_COHERENCE_SOURCE"),
}

# Plain data the Python port must share with the JS implementation (JSON, not JS source).
DATA_EXPORTS = {
    "regions.json": ("consistency.js", "REGION_TIMEZONES"),
}


def extract(module: str, export: str) -> str:
    uri_lit = json.dumps((JS_DIR / module).resolve().as_uri())
    exp_lit = json.dumps(export)
    code = (
        f"import({uri_lit}).then(function (m) {{"
        f"var value = m[{exp_lit}];"
        f"if (typeof value !== 'string' || !value) {{ throw new Error('missing export ' + {exp_lit}); }}"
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
    uri_lit = json.dumps((JS_DIR / module).resolve().as_uri())
    exp_lit = json.dumps(export)
    code = (
        f"import({uri_lit}).then(function (m) {{"
        f"if (m[{exp_lit}] === undefined) {{ throw new Error('missing export ' + {exp_lit}); }}"
        f"process.stdout.write(JSON.stringify(m[{exp_lit}], null, 2) + String.fromCharCode(10));"
        "});"
    )
    result = subprocess.run(["node", "--input-type=module", "-e", code], capture_output=True, check=False)
    if result.returncode != 0:
        raise SystemExit(f"node failed for {module}: {result.stderr.decode('utf-8', 'replace').strip()}")
    return result.stdout.decode("utf-8")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Sync JS page scripts into Python _page_scripts/")
    parser.add_argument("--check", action="store_true", help="Verify files are up to date without modifying them")
    args = parser.parse_args(argv)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest = {"source": "packages/standard-chromium-local", "files": {}, "data": {}}
    drifted: list[str] = []

    for name, (module, export) in TARGETS.items():
        text = extract(module, export)
        target = OUT_DIR / name
        manifest["files"][name] = {
            "module": module,
            "export": export,
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "bytes": len(text.encode("utf-8")),
        }
        if args.check:
            if not target.exists() or target.read_text(encoding="utf-8") != text:
                drifted.append(name)
        else:
            target.write_text(text, encoding="utf-8")
            print(f"{name}: {len(text)} chars from {module}:{export}")

    for name, (module, export) in DATA_EXPORTS.items():
        text = extract_json(module, export)
        target = OUT_DIR / name
        manifest["data"][name] = {
            "module": module,
            "export": export,
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "bytes": len(text.encode("utf-8")),
        }
        if args.check:
            if not target.exists() or target.read_text(encoding="utf-8") != text:
                drifted.append(name)
        else:
            target.write_text(text, encoding="utf-8")
            print(f"{name}: {len(text)} chars from {module}:{export}")

    manifest_text = json.dumps(manifest, indent=2) + "\n"
    manifest_path = OUT_DIR / "manifest.json"
    if args.check:
        if not manifest_path.exists() or manifest_path.read_text(encoding="utf-8") != manifest_text:
            drifted.append("manifest.json")
        if drifted:
            print(f"Page scripts out of sync: {', '.join(drifted)}", file=sys.stderr)
            raise SystemExit(1)
        print("All page scripts are in sync.")
    else:
        manifest_path.write_text(manifest_text, encoding="utf-8")


if __name__ == "__main__":
    main()
