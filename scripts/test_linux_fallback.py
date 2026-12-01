#!/usr/bin/env python3
"""Real-network regression tests for the Linux Chromium download fallback in linux/runtime-common.sh.

A local HTTP server serves a mock Chrome-for-Testing ZIP with Range support, mid-download disconnects, servers
that ignore Range, 404 mirrors and corrupt payloads. runtime-common.sh runs unmodified against a fake bundle whose
``playwright/cli.js`` prints the real ``install --dry-run`` format. Run: python3 scripts/test_linux_fallback.py
"""

import hashlib
import http.server
import io
import os
import shutil
import socketserver
import stat
import subprocess
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMMON = ROOT / "linux" / "runtime-common.sh"
NODE = shutil.which("node")
REVISION = "chromium-1255"
CFT_PATH = "/mock/chromium-linux64.zip"

REAL_DRY_RUN = """Chrome for Testing 159.0.8154.6 (playwright chromium v1255)
  Install location:    {browsers}/chromium-1255
  Download url:        https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip

FFmpeg (playwright ffmpeg v1013)
  Install location:    {browsers}/ffmpeg-1013
  Download url:        https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/1013/ffmpeg-linux.zip
  Download fallback 1: https://playwright.download.prss.microsoft.com/dbazure/download/playwright/builds/ffmpeg/1013/ffmpeg-linux.zip
  Download fallback 2: https://cdn.playwright.dev/builds/ffmpeg/1013/ffmpeg-linux.zip

"""

HEADLESS_FIRST = """Chrome Headless Shell 159.0.8154.6 (playwright chromium-headless-shell v1255)
  Install location:    {browsers}/chromium_headless_shell-1255
  Download url:        https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux64/chrome-headless-shell-linux64.zip

Chrome for Testing 159.0.8154.6 (playwright chromium v1255)
  Install location:    {browsers}/chromium-1255
  Download url:        https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip
  Download fallback 1: https://playwright.download.prss.microsoft.com/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip
"""

FAKE_CLI = r"""
const args = process.argv.slice(2);
if (args[0] === "install" && args.includes("--dry-run")) {
  process.stdout.write(process.env.FAKE_DRY_RUN || "");
  process.exit(0);
}
process.stderr.write("fake playwright: download failed\n");
process.exit(1);
"""

FAKE_INDEX = r"""
const path = require("path");
exports.chromium = {
  executablePath: () => path.join(process.env.PLAYWRIGHT_BROWSERS_PATH, "chromium-1255", "chrome-linux64", "chrome"),
};
"""


def make_zip(entries=None, payload_size=3 * 1024 * 1024):
    buffer = io.BytesIO()
    entries = entries if entries is not None else {"chrome-linux64/chrome": (b"#!/bin/sh\necho mock-chromium\n", 0o755)}
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
        for name, (data, mode) in entries.items():
            info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.external_attr = (stat.S_IFREG | mode) << 16
            archive.writestr(info, data)
        info = zipfile.ZipInfo("chrome-linux64/payload.bin", date_time=(2020, 1, 1, 0, 0, 0))
        info.external_attr = (stat.S_IFREG | 0o644) << 16
        archive.writestr(info, os.urandom(payload_size))
    return buffer.getvalue()


class MirrorServer:
    """Serves one body at CFT_PATH. mode: ok | drop-once | no-range | always-drop | drop-without-range."""

    def __init__(self, body, mode="ok", path=CFT_PATH):
        self.body = body
        self.mode = mode
        self.path = path
        self.requests = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.requests.append({"path": self.path, "range": self.headers.get("Range")})
                if self.path != outer.path:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                data = outer.body
                start = 0
                rng = self.headers.get("Range")
                supports_range = outer.mode != "no-range"
                if rng and supports_range:
                    start = int(rng.split("=")[1].split("-")[0])
                    if start >= len(data):
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{len(data)}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
                else:
                    self.send_response(200)
                chunk = data[start:]
                self.send_header("Content-Length", str(len(chunk)))
                self.send_header("Accept-Ranges", "bytes" if supports_range else "none")
                self.end_headers()
                drop = (
                    outer.mode == "always-drop"
                    or (outer.mode == "drop-once" and len(outer.requests) == 1)
                    or (outer.mode == "drop-without-range" and not rng)
                )
                try:
                    if drop:
                        self.wfile.write(chunk[: len(chunk) // 2])
                        self.wfile.flush()
                        self.close_connection = True
                        self.connection.shutdown(2)
                        return
                    self.wfile.write(chunk)
                except OSError:
                    pass

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self.httpd = Server(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}{self.path}"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@unittest.skipUnless(NODE and shutil.which("bash") and shutil.which("curl"), "needs node, bash and curl")
class LinuxFallbackTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="lc-fallback-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.bundle = self.tmp / "bundle"
        (self.bundle / "node_modules" / "playwright").mkdir(parents=True)
        (self.bundle / "node_modules" / "playwright" / "cli.js").write_text(FAKE_CLI)
        (self.bundle / "node_modules" / "playwright" / "index.js").write_text(FAKE_INDEX)
        (self.bundle / "node_modules" / "playwright" / "package.json").write_text('{"name":"playwright","main":"index.js"}')
        shutil.copy(COMMON, self.bundle / "runtime-common.sh")
        self.browsers = self.bundle / ".runtime" / "browsers"
        self.target = self.browsers / REVISION

    def run_bash(self, script, *, urls=None, dry_run=None, extra_env=None, timeout=120):
        urls = urls or []
        if dry_run is None:
            lines = [f"Chrome for Testing 159.0.8154.6 (playwright chromium v1255)",
                     f"  Install location:    {self.browsers}/{REVISION}"]
            for index, url in enumerate(urls):
                lines.append(f"  Download {'url:        ' if index == 0 else f'fallback {index}: '}{url}")
            dry_run = "\n".join(lines) + "\n\nFFmpeg (playwright ffmpeg v1013)\n  Install location:    x\n  Download url: https://cdn.playwright.dev/ffmpeg.zip\n"
        env = {
            **os.environ,
            "FAKE_DRY_RUN": dry_run,
            "LOCAL_CHROMIUM_ALLOW_HTTP": "1",
            "LOCAL_CHROMIUM_DOWNLOAD_RETRY_DELAY": "0",
            **(extra_env or {}),
        }
        env.pop("PLAYWRIGHT_BROWSERS_PATH", None)
        command = f'set -euo pipefail; source "{self.bundle}/runtime-common.sh"; NODE="{NODE}"; mkdir -p "$RUNTIME"; {script}'
        return subprocess.run(["bash", "-c", command], env=env, capture_output=True, text=True, timeout=timeout)

    def assert_installed(self):
        chrome = self.target / "chrome-linux64" / "chrome"
        self.assertTrue(chrome.is_file(), "chrome missing")
        self.assertTrue(os.access(chrome, os.X_OK), "chrome not executable")
        self.assertTrue((self.target / "INSTALLATION_COMPLETE").is_file())
        self.assertEqual(oct(self.target.stat().st_mode & 0o777)[-3:], oct(0o777 & ~self.umask())[-3:])
        self.assertEqual(list(self.browsers.glob(".chromium-stage.*")), [])
        self.assertEqual(list(self.browsers.glob("*.old.*")), [])

    @staticmethod
    def umask():
        current = os.umask(0)
        os.umask(current)
        return current

    def archive_leftover(self):
        return sorted((self.bundle / ".runtime" / ".downloads").glob("*")) if (self.bundle / ".runtime" / ".downloads").exists() else []

    def test_plan_parses_real_dry_run_output_and_appends_gcs_mirror(self):
        dry = REAL_DRY_RUN.format(browsers=self.browsers)
        result = self.run_bash("resolve_chromium_download_plan", dry_run=dry)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines(),
            [
                f"DIR={self.browsers}/{REVISION}",
                "URL=https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip",
                "URL=https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.6/linux64/chrome-linux64.zip",
            ],
        )

    def test_plan_ignores_headless_shell_block_and_keeps_playwright_fallbacks(self):
        dry = HEADLESS_FIRST.format(browsers=self.browsers)
        result = self.run_bash("resolve_chromium_download_plan", dry_run=dry)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[0], f"DIR={self.browsers}/{REVISION}")
        self.assertEqual(
            lines[1:],
            [
                "URL=https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip",
                "URL=https://playwright.download.prss.microsoft.com/builds/cft/159.0.8154.6/linux64/chrome-linux64.zip",
                "URL=https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.6/linux64/chrome-linux64.zip",
            ],
        )

    def test_plan_fails_cleanly_when_dry_run_has_no_chromium(self):
        result = self.run_bash("resolve_chromium_download_plan", dry_run="FFmpeg (playwright ffmpeg v1013)\n  Install location: x\n")
        self.assertNotEqual(result.returncode, 0)

    def test_downloads_installs_and_logs_sha256(self):
        body = make_zip()
        server = MirrorServer(body)
        self.addCleanup(server.close)
        result = self.run_bash("install_chromium_fallback", urls=[server.url])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertIn(hashlib.sha256(body).hexdigest(), result.stdout)
        self.assertEqual(self.archive_leftover(), [])
        self.assertEqual(
            subprocess.run([str(self.target / "chrome-linux64" / "chrome")], capture_output=True, text=True).stdout.strip(),
            "mock-chromium",
        )

    def test_resumes_after_mid_download_disconnect_with_range_206(self):
        body = make_zip()
        server = MirrorServer(body, "drop-once")
        self.addCleanup(server.close)
        result = self.run_bash("install_chromium_fallback", urls=[server.url])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertGreaterEqual(len(server.requests), 2)
        self.assertIsNone(server.requests[0]["range"])
        self.assertRegex(server.requests[1]["range"], r"^bytes=\d+-$")
        resumed_from = int(server.requests[1]["range"].split("=")[1].rstrip("-"))
        self.assertGreater(resumed_from, 0)
        self.assertLess(resumed_from, len(body))
        installed = (self.target / "chrome-linux64" / "payload.bin").read_bytes()
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertEqual(installed, archive.read("chrome-linux64/payload.bin"))
        self.assertIn("断点续传", result.stdout)

    def test_builtin_style_full_downloads_fail_but_range_resume_completes(self):
        body = make_zip()
        server = MirrorServer(body, "drop-without-range")
        self.addCleanup(server.close)
        result = self.run_bash("install_chromium_fallback", urls=[server.url])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertIsNone(server.requests[0]["range"])
        self.assertTrue(any(req["range"] for req in server.requests[1:]))

    def test_restarts_when_server_ignores_range(self):
        body = make_zip()
        server = MirrorServer(body, "no-range")
        self.addCleanup(server.close)
        partial_dir = self.bundle / ".runtime" / ".downloads"
        partial_dir.mkdir(parents=True)
        (partial_dir / f"{REVISION}-chromium-linux64.zip").write_bytes(body[: len(body) // 3])
        result = self.run_bash("install_chromium_fallback", urls=[server.url])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertIn("不支持续传", result.stderr)

    def test_complete_partial_file_is_accepted_after_416(self):
        body = make_zip()
        server = MirrorServer(body)
        self.addCleanup(server.close)
        partial_dir = self.bundle / ".runtime" / ".downloads"
        partial_dir.mkdir(parents=True)
        (partial_dir / f"{REVISION}-chromium-linux64.zip").write_bytes(body)
        result = self.run_bash("install_chromium_fallback", urls=[server.url])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()

    def test_falls_back_to_next_mirror_after_404(self):
        body = make_zip()
        dead = MirrorServer(body, path="/other")
        good = MirrorServer(body)
        self.addCleanup(dead.close)
        self.addCleanup(good.close)
        result = self.run_bash("install_chromium_fallback", urls=[f"http://127.0.0.1:{dead.port}{CFT_PATH}", good.url])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertEqual(len(dead.requests), 1, "a 404 must not be retried")

    def test_retries_a_server_that_always_drops_then_switches_mirror_and_keeps_resumable_partial(self):
        body = make_zip()
        flaky = MirrorServer(body, "always-drop")
        good = MirrorServer(body)
        self.addCleanup(flaky.close)
        self.addCleanup(good.close)
        result = self.run_bash(
            "install_chromium_fallback",
            urls=[flaky.url, good.url],
            extra_env={"LOCAL_CHROMIUM_DOWNLOAD_RETRIES": "3"},
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertEqual(len(flaky.requests), 3)
        self.assertTrue(any(req["range"] for req in good.requests), "second mirror resumed the partial file")

    def test_expected_sha256_is_enforced_and_corrupt_partial_is_removed(self):
        body = make_zip()
        server = MirrorServer(body)
        self.addCleanup(server.close)
        bad = self.run_bash("install_chromium_fallback", urls=[server.url], extra_env={"LOCAL_CHROMIUM_ARCHIVE_SHA256": "0" * 64})
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn("SHA-256 校验失败", bad.stdout + bad.stderr)
        self.assertFalse(self.target.exists())
        self.assertEqual(self.archive_leftover(), [])
        good = self.run_bash(
            "install_chromium_fallback",
            urls=[server.url],
            extra_env={"LOCAL_CHROMIUM_ARCHIVE_SHA256": hashlib.sha256(body).hexdigest().upper()},
        )
        self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
        self.assert_installed()

    def test_truncated_zip_fails_integrity_and_does_not_install(self):
        body = make_zip()
        server = MirrorServer(body[: len(body) - 4096])
        self.addCleanup(server.close)
        result = self.run_bash("install_chromium_fallback", urls=[server.url])
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.target.exists())
        self.assertEqual(self.archive_leftover(), [])

    def test_archive_without_chrome_binary_never_replaces_an_existing_install(self):
        old = self.target / "chrome-linux64"
        old.mkdir(parents=True)
        (old / "chrome").write_text("#!/bin/sh\necho old\n")
        (old / "chrome").chmod(0o755)
        (self.target / "INSTALLATION_COMPLETE").write_text("")
        archive = self.tmp / "wrong.zip"
        archive.write_bytes(make_zip({"chrome-linux64/not-chrome": (b"x", 0o644)}, payload_size=1024))
        result = self.run_bash(f'place_chromium_archive "{archive}" "{self.target}"')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("缺少 chrome-linux64/chrome", result.stderr)
        self.assertEqual((old / "chrome").read_text(), "#!/bin/sh\necho old\n")
        self.assertEqual(list(self.browsers.glob(".chromium-stage.*")), [])

    def test_offline_archive_replaces_existing_install_atomically_and_fixes_missing_exec_bit(self):
        old = self.target / "chrome-linux64"
        old.mkdir(parents=True)
        (old / "chrome").write_text("#!/bin/sh\necho old\n")
        archive = self.tmp / "ok.zip"
        archive.write_bytes(make_zip({"chrome-linux64/chrome": (b"#!/bin/sh\necho new\n", 0o644)}, payload_size=1024))
        result = self.run_bash(f'place_chromium_archive "{archive}" "{self.target}"')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_installed()
        self.assertEqual(
            subprocess.run([str(self.target / "chrome-linux64" / "chrome")], capture_output=True, text=True).stdout.strip(),
            "new",
        )

    def test_does_not_depend_on_curl_retry_all_errors(self):
        code = "\n".join(line for line in COMMON.read_text().splitlines() if not line.lstrip().startswith("#"))
        self.assertNotIn("--retry-all-errors", code)


if __name__ == "__main__":
    unittest.main(verbosity=2)
