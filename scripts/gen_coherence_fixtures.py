#!/usr/bin/env python3
"""Generate the cross-SDK coherence fixture from the JavaScript assertion engine.

Both suites assert that their own engine reproduces these reports exactly, so a rule change that only
lands on one SDK fails immediately.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS = ROOT / "packages" / "standard-chromium-local" / "consistency.js"
OUT = ROOT / "python" / "tests" / "fixtures" / "coherence.json"

NATIVE = "function name() { [native code] }"

BASE = {
    "navigator.webdriver": False,
    "navigator.userAgent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    "navigator.platform": "MacIntel",
    "navigator.language": "ja-JP",
    "navigator.languages": ["ja-JP", "ja", "en"],
    "navigator.hardwareConcurrency": 8,
    "navigator.deviceMemory": 16,
    "navigator.plugins.length": 5,
    "navigator.mimeTypes.length": 2,
    "navigator.pdfViewerEnabled": True,
    "Intl.locale": "ja-JP",
    "Intl.timeZone": "Asia/Tokyo",
    "screen.width": 1512,
    "screen.height": 982,
    "screen.availWidth": 1512,
    "screen.availHeight": 957,
    "screen.colorDepth": 24,
    "screen.pixelDepth": 24,
    "screen.edges": {"availLeft": 0, "availTop": 0},
    "window.devicePixelRatio": 2,
    "window.innerWidth": 1400,
    "window.innerHeight": 820,
    "window.frame": {"innerWidth": 1400, "innerHeight": 820, "outerWidth": 1400, "outerHeight": 907},
    "window.isSecureContext": True,
    "webgl": {
        "available": True,
        "vendor": "Google Inc. (Apple)",
        "renderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
    },
    "webgl.debugExtension": {"available": True, "supported": True, "extension": True, "vendor": "Google Inc. (Apple)"},
    "userAgentData": {
        "present": True,
        "platform": "macOS",
        "mobile": False,
        "brands": [{"brand": "Chromium", "version": "159"}, {"brand": "Google Chrome", "version": "159"}],
    },
    "permissions.notifications": {"notificationPermission": "default", "queryState": "prompt", "error": None},
    "navigator.connection": {"present": True, "effectiveType": "4g", "rtt": 50, "downlink": 10},
    "navigator.battery": {"available": True},
    "performance.memory": {"present": True, "jsHeapSizeLimit": 4294705152},
    "mediaDevices.devices": {"count": 3, "kinds": ["audioinput", "audiooutput", "videoinput"], "idLengths": [64, 64, 64]},
    "mediaDevices.capture": {"resolved": True, "tracks": ["audioinput", "videoinput"], "active": True},
    "worker": {
        "webdriver": False,
        "cores": 8,
        "memory": 16,
        "platform": "MacIntel",
        "languages": ["ja-JP", "ja", "en"],
        "href": "https://example.test/worker.js",
    },
    "artifacts": {"present": []},
    "speechSynthesis.voices": 4,
    "speechSynthesis.firstVoice": {"name": "Kyoko", "lang": "ja-JP"},
    "plugins.instanceofPluginArray": True,
    "plugins.toStringTag": "[object PluginArray]",
    "mimeTypes.instanceofMimeTypeArray": True,
    "mimeTypes.first": {"sameAsFirstPlugin": True},
    "canvas.first": {"dataURL": "aaaa", "imageData": "bbbb"},
    "canvas.second": {"dataURL": "aaaa", "imageData": "bbbb"},
    "canvas.sameObject.twice": {"sameDataURL": True, "sameImageData": True},
    "audio.first": "cccc",
    "audio.second": "cccc",
    "integrity.webdriver": {
        "kind": "accessor",
        "enumerable": True,
        "configurable": True,
        "hasSetter": False,
        "getterSource": NATIVE,
    },
    "integrity.plugins": {"kind": "accessor", "enumerable": True, "configurable": True, "hasSetter": False},
    "integrity.functionToString": {"kind": "data", "enumerable": False, "configurable": True, "writable": True, "hasSetter": False},
    "integrity.functionToString.source": NATIVE,
    "integrity.canvas.toDataURL": NATIVE,
    "integrity.canvas.getImageData": NATIVE,
    "integrity.canvas.measureText": NATIVE,
    "integrity.permissions.query": NATIVE,
    "integrity.rtc.createOffer": NATIVE,
    "integrity.speech.getVoices": NATIVE,
    "integrity.notification.permission": {"kind": "accessor", "enumerable": True, "configurable": True, "hasSetter": False, "getterSource": NATIVE},
    "fonts.probe": {"baseline": 371.04, "widths": {"Arial": 365.97}, "checked": {"Arial": True}},
}

STEALTH = {"stealth": True, "fingerprint": True, "probeFonts": ["Arial", "Helvetica"], "aligned": True}


def snapshot(**overrides):
    data = json.loads(json.dumps(BASE))
    data.update(overrides)
    return data


CASES = [
    {"name": "coherent", "snapshot": snapshot(), "options": STEALTH},
    {
        "name": "ua-platform-mismatch",
        "snapshot": snapshot(
            **{
                "navigator.userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
                "userAgentData": {"present": True, "platform": "Windows", "mobile": False, "brands": [{"brand": "Chromium", "version": "158"}]},
            }
        ),
        "options": STEALTH,
    },
    {
        "name": "webgl-mismatch",
        "snapshot": snapshot(
            webgl={
                "available": True,
                "vendor": "Google Inc. (NVIDIA)",
                "renderer": "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)",
            }
        ),
        "options": STEALTH,
    },
    {
        "name": "screen-and-timezone",
        "snapshot": snapshot(
            **{
                "screen.availWidth": 2000,
                "screen.colorDepth": 30,
                "Intl.timeZone": "America/New_York",
            }
        ),
        "options": STEALTH,
    },
    {
        "name": "device-and-worker",
        "snapshot": snapshot(
            **{
                "window.frame": {"innerWidth": 1400, "innerHeight": 820, "outerWidth": 1400, "outerHeight": 820},
                "mediaDevices.devices": {"count": 1, "kinds": ["audioinput"], "idLengths": [0]},
                "worker": {"webdriver": True, "cores": 4, "memory": 8, "languages": ["en-US"]},
                "artifacts": {"present": ["callPhantom"]},
                "navigator.pdfViewerEnabled": False,
            }
        ),
        "options": STEALTH,
    },
    {
        "name": "coherent-no-layers",
        "snapshot": snapshot(**{"navigator.webdriver": True}),
        "options": {"stealth": False, "fingerprint": False, "probeFonts": [], "aligned": False},
    },
]


def main() -> None:
    script = (
        "import(" + json.dumps(JS.as_posix()) + ").then(function (m) {"
        "var cases = " + json.dumps(CASES) + ";"
        "var out = cases.map(function (item) {"
        "  return { name: item.name, snapshot: item.snapshot, options: item.options,"
        "           report: m.assertFingerprintCoherence(item.snapshot, item.options) };"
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
