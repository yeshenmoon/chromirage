import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { headfulPreset } from "../index.js";
import { validateXvfbOption } from "../runtime.js";

const doctorUrl = pathToFileURL(fileURLToPath(new URL("../../../linux/network-doctor.mjs", import.meta.url))).href;
const { parseArgs } = await import(doctorUrl);

describe("headful + Xvfb preset (opt-in)", () => {
  it("--headful sets headless:false and xvfb:'auto'; defaults are unchanged", () => {
    const off = parseArgs([]);
    assert.equal(off.headless, undefined);
    assert.equal(off.xvfb, false);
    assert.equal(off.webrtc, false);

    const on = parseArgs(["--headful", "https://example.com/"]);
    assert.equal(on.headless, false);
    assert.equal(on.xvfb, "auto");
    assert.deepEqual(on.urls, ["https://example.com/"]);
  });

  it("keeps the existing --xvfb flag and the --webrtc option", () => {
    const xvfb = parseArgs(["--xvfb"]);
    assert.equal(xvfb.xvfb, true);
    assert.equal(xvfb.headless, undefined);
    assert.equal(parseArgs(["--webrtc"]).webrtc, true);
    const withUrl = parseArgs(["--webrtc", "https://example.com/"]);
    assert.equal(withUrl.webrtc, true);
    assert.deepEqual(withUrl.urls, ["https://example.com/"]);
    assert.equal(parseArgs(["--webrtc", "default_public_interface_only"]).webrtc, "default_public_interface_only");
  });

  it("headfulPreset() and validateXvfbOption('auto') resolve to a virtual display on Linux without DISPLAY", () => {
    assert.deepEqual(headfulPreset(), { headless: false, xvfb: "auto" });
    assert.deepEqual(validateXvfbOption("auto", { headless: false, platform: "linux", env: {} }), {
      width: 1280,
      height: 720,
      depth: 24,
    });
    assert.equal(validateXvfbOption("auto", { headless: false, platform: "linux", env: { DISPLAY: ":0" } }), null);
    assert.equal(validateXvfbOption("auto", { headless: true, platform: "linux", env: {} }), null);
    assert.equal(validateXvfbOption("auto", { headless: false, platform: "darwin", env: {} }), null);
  });
});
