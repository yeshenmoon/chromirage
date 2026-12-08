#!/usr/bin/env python3
"""Build the Linux ZIP from the local SDKs and their locked npm dependencies."""

import argparse
import json
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
SDK = ROOT / "packages" / "standard-chromium-local"
COMPAT = ROOT / "packages" / "cloakbrowser-compat"
BUNDLE = "Muse-Local-Chromium"
LINUX_FILES = (
    "LINUX-INSTALL.md", "README-MUSE.md", "check-profiles.mjs", "doctor.sh",
    "fingerprint-check.mjs", "install.sh", "network-doctor.mjs", "run.sh", "runtime-common.sh", "smoke.mjs",
)


def add_sdk(files, source):
    manifest = json.loads((source / "package.json").read_text(encoding="utf-8"))
    prefix = f"node_modules/{manifest['name']}"
    for name in ["package.json", "README.md", *manifest["files"]]:
        entry = source / name
        # A manifest entry may be a directory ("cli/"); expand it recursively so the
        # archive gets the real files rather than failing on read_bytes() below.
        if entry.is_dir():
            for child in sorted(entry.rglob("*")):
                if child.is_file() and not child.is_symlink():
                    files[f"{prefix}/{child.relative_to(source).as_posix()}"] = child
            continue
        if entry.is_symlink():
            raise ValueError(f"Unexpected SDK symlink: {name}")
        if entry.is_file():
            files[f"{prefix}/{name}"] = entry


def write_zip(output, files):
    output.parent.mkdir(parents=True, exist_ok=True)
    # Work beside the target so a failed or interrupted build leaves the old ZIP intact.
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        staged = Path(temporary) / "release.zip"
        with ZipFile(staged, "w") as archive:
            for name, source in sorted(files.items()):
                entry = ZipInfo(f"{BUNDLE}/{name}", date_time=(1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                mode = 0o755 if source.stat().st_mode & 0o111 else 0o644
                entry.external_attr = (stat.S_IFREG | mode) << 16
                archive.writestr(entry, source.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)
        staged.replace(output)


def main():
    version = json.loads((SDK / "package.json").read_text(encoding="utf-8"))["version"]
    release = version.removesuffix(".0")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-o", "--output", type=Path,
                        default=ROOT / "dist" / f"Muse-Local-Chromium-{release}-Linux.zip")
    parser.add_argument("--offline", action="store_true",
                        help="Use only npm's local cache of locked dependencies.")
    args = parser.parse_args()
    npm = shutil.which("npm")
    if npm is None:
        parser.exit(1, "npm is required to install the locked Playwright packages.\n")
    files = {name: ROOT / "linux" / name for name in LINUX_FILES}
    files["CHANGELOG.md"] = ROOT / "CHANGELOG.md"
    files["LICENSE"] = ROOT / "LICENSE"
    files["NOTICE"] = ROOT / "NOTICE"
    add_sdk(files, SDK)
    add_sdk(files, COMPAT)
    with tempfile.TemporaryDirectory(prefix="local-chromium-npm-") as temporary:
        install = Path(temporary)
        for name in ("package.json", "npm-shrinkwrap.json"):
            shutil.copyfile(SDK / name, install / name)
        command = [npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
        if args.offline:
            command.append("--offline")
        subprocess.run(command, cwd=install, check=True)
        modules = install / "node_modules"
        for source in modules.rglob("*"):
            relative = source.relative_to(install)
            if ".bin" in relative.parts or relative.name == ".package-lock.json":
                continue
            if source.is_symlink():
                raise ValueError(f"Unexpected dependency symlink: {relative}")
            if source.is_file():
                files[relative.as_posix()] = source
        write_zip(args.output, files)
    print(f"Built {args.output} ({len(files)} files)")


if __name__ == "__main__":
    main()
