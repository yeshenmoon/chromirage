import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { classifyPageObservation, classifyShield, isRetryableShield, isShielded, SHIELD_VENDORS } from "../index.js";

describe("classifyPageObservation.shield", () => {
  it("names DataDome even though Cloudflare fronts the site", () => {
    const c = classifyPageObservation({
      httpStatus: 200,
      title: "The official shop",
      htmlSnippet: "<html><body><h1>Real shop content</h1></body></html>",
      headers: { "cf-ray": "abc-SIN" },
      cookies: ["__cf_bm", "datadome"],
    });
    assert.equal(c.shield.vendor, "datadome");
    assert.equal(c.shield.kind, "ok");
    assert.equal(c.status, "ok");
  });

  it("does not mistake a normal full page for a challenge because its script says captcha", () => {
    const html = "<html><head><script>var s='captcha';var v='verify you are human';</script></head><body><main>Status dashboard: all systems operational</main></body></html>";
    const c = classifyPageObservation({ httpStatus: 200, title: "Discord Status", htmlSnippet: html });
    assert.equal(c.status, "ok");
    assert.equal(c.shield.kind, "ok");
  });

  it("detects a real interstitial from stripped visible text", () => {
    const html = "<html><body><h1>Just a moment...</h1><p>Performing security verification</p></body></html>";
    const c = classifyPageObservation({ httpStatus: 403, title: "Just a moment...", htmlSnippet: html });
    assert.equal(c.shield.kind, "challenge");
    assert.equal(isShielded(c.shield), true);
  });

  it("recognises an Akamai denial as a hard block", () => {
    const c = classifyPageObservation({
      httpStatus: 403,
      title: "Access Denied",
      htmlSnippet: "<html><body>Reference #18.3f2a1b4c.1733270000.1a2b3c4d</body></html>",
      cookies: ["_abck", "bm_sz"],
    });
    assert.equal(c.shield.vendor, "akamai");
    // Akamai's "Access Denied" + Reference # is an edge refusal of this request, not a solvable challenge.
    assert.equal(c.shield.kind, "block");
    assert.equal(isShielded(c.shield), true);
  });

  it("keeps the Cloudflare-specific classification alongside the shield identity", () => {
    const c = classifyPageObservation({
      httpStatus: 403,
      title: "Just a moment...",
      htmlSnippet: '<html><body><script src="/cdn-cgi/challenge-platform/h/g/x"></script></body></html>',
      headers: { "cf-mitigated": "challenge" },
    });
    assert.equal(c.status, "interstitial");
    assert.equal(c.shield.vendor, "cloudflare");
  });

  it("is stable on empty input", () => {
    const c = classifyPageObservation({});
    assert.equal(c.shield.vendor, "none");
    assert.ok(SHIELD_VENDORS.includes(c.shield.vendor));
  });
});

describe("shield surface exports", () => {
  it("exports the classifier and retryability helper", () => {
    assert.equal(typeof classifyShield, "function");
    assert.equal(typeof isShielded, "function");
    assert.equal(isRetryableShield({ kind: "block", retryable: false }), false);
    assert.equal(isRetryableShield({ kind: "challenge" }), true);
  });
});
