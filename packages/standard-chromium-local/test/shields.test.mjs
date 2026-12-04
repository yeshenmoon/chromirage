import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { classifyShield, isShielded, isRetryableShield, SHIELD_VENDORS } from "../shields.js";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/shield-cases.json", import.meta.url), "utf8"));

describe("classifyShield (shared fixtures)", () => {
  for (const testCase of fixtures.cases) {
    it(testCase.name, () => {
      const verdict = classifyShield(testCase.input);
      assert.equal(verdict.vendor, testCase.expect.vendor, "vendor");
      assert.equal(verdict.kind, testCase.expect.kind, "kind");
      assert.equal(verdict.embedded, testCase.expect.embedded, "embedded");
    });
  }
});

describe("classifyShield", () => {
  it("keeps Cloudflare evidence but names the vendor that actually decides the verdict", () => {
    const v = classifyShield({
      status: 200,
      headers: { "cf-ray": "abc-SIN" },
      cookies: ["__cf_bm", "datadome"],
      title: "The official shop",
      html: "<html>real content</html>",
      text: "Real shop content",
    });
    assert.equal(v.vendor, "datadome");
    assert.equal(v.kind, "ok");
  });

  it("does not call a full page a challenge because its markup mentions captcha", () => {
    const v = classifyShield({
      status: 200,
      title: "Discord Status",
      text: "All Systems Operational. Uptime over the past 90 days.",
      html: '<script>var t="captcha";var v="verify";</script><div>status</div>',
    });
    assert.equal(v.kind, "ok");
  });

  it("still sees a real challenge through its structural markers", () => {
    const v = classifyShield({
      status: 200,
      title: "Please wait",
      text: "Loading",
      html: '<div id="challenge-stage"><div class="cb-c">x</div></div>',
    });
    assert.equal(v.kind, "challenge");
  });

  it("separates a hard block from a solvable challenge", () => {
    const blocked = classifyShield({
      status: 403,
      text: "The requested URL was rejected. Please consult with your administrator.",
      html: "<html></html>",
    });
    assert.equal(blocked.kind, "block");
    assert.equal(isShielded(blocked), true);
    assert.equal(isRetryableShield(blocked), false);
    assert.equal(isRetryableShield(classifyShield({ status: 403, title: "Just a moment..." })), true);
  });

  it("never throws on junk input", () => {
    for (const input of [undefined, null, {}, { headers: null }, { cookies: 5 }, { html: 42 }, { status: NaN }]) {
      const v = classifyShield(input);
      assert.ok(SHIELD_VENDORS.includes(v.vendor));
      assert.equal(typeof v.kind, "string");
    }
  });

  it("reports a plain page as none", () => {
    const v = classifyShield({ status: 200, title: "Example Domain", html: "<h1>Example Domain</h1>", text: "Example Domain" });
    assert.equal(v.vendor, "none");
    assert.equal(v.kind, "ok");
    assert.equal(isShielded(v), false);
  });
});
