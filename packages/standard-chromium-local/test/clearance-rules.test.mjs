// Clearance diagnosis: pure rules over cookie jars, challenge state and interaction telemetry.
//
// These tests need no browser. They pin the two things the post-clearance layer must answer:
//   1. would the stored cf_clearance actually be sent to this URL, and
//   2. when the site re-serves the challenge, what did it validate and which cause is reported.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CHALLENGE_STATE_SOURCE,
  CLEARANCE_ATTRIBUTION,
  CLEARANCE_RECHALLENGE_CODE,
  FINALIZE_GRACE_MS,
  MIN_INTERACTION_DELAY_MS,
  attributeClearanceRechallenge,
  challengeStageOf,
  challengeStateScript,
  clearanceValueChanged,
  describeClearance,
  looksLikeChallengeScreen,
} from "../clearance.js";
import { challengeLayer } from "../challenge.js";

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const cookie = (overrides = {}) => ({
  name: "cf_clearance",
  value: "token-value-abc",
  domain: ".example.com",
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "None",
  expires: Math.floor(NOW / 1000) + 3600,
  ...overrides,
});

describe("describeClearance (cookie carriage)", () => {
  it("reports a clearance the browser would actually send", () => {
    const described = describeClearance([cookie()], "https://www.example.com/path", { now: NOW });
    assert.equal(described.present, true);
    assert.equal(described.wouldSend, true);
    assert.equal(described.reason, "would-send");
    assert.equal(described.cookie.domain, ".example.com");
    assert.equal(described.cookie.secure, true);
    assert.ok(described.expiresInMs > 0);
    // The credential itself never leaves the jar: only its shape is exposed.
    assert.equal(JSON.stringify(described).includes("token-value-abc"), false);
    assert.equal(described.cookie.valueFingerprint, `${"token-value-abc".length}:token-`);
  });

  it("distinguishes present-but-unusable from absent", () => {
    const absent = describeClearance([], "https://example.com/", { now: NOW });
    assert.equal(absent.present, false);
    assert.equal(absent.wouldSend, false);
    assert.equal(absent.reason, "absent");

    const wrongHost = describeClearance([cookie({ domain: ".other.org" })], "https://example.com/", { now: NOW });
    assert.equal(wrongHost.present, true);
    assert.equal(wrongHost.wouldSend, false);
    assert.equal(wrongHost.reason, "no-domain-match");

    const wrongPath = describeClearance([cookie({ path: "/admin" })], "https://example.com/shop", { now: NOW });
    assert.equal(wrongPath.wouldSend, false);
    assert.equal(wrongPath.reason, "path-mismatch");

    const expired = describeClearance(
      [cookie({ expires: Math.floor(NOW / 1000) - 10 })],
      "https://example.com/",
      { now: NOW }
    );
    assert.equal(expired.wouldSend, false);
    assert.equal(expired.reason, "expired");
  });

  it("requires a secure context for a Secure cookie and prefers the most specific domain", () => {
    const insecure = describeClearance([cookie()], "http://example.com/", { now: NOW });
    assert.equal(insecure.wouldSend, false);
    assert.equal(insecure.reason, "secure-context-mismatch");

    const specific = describeClearance(
      [cookie({ domain: ".example.com" }), cookie({ domain: "www.example.com", value: "specific-token" })],
      "https://www.example.com/",
      { now: NOW }
    );
    assert.equal(specific.cookie.domain, "www.example.com");
    assert.equal(specific.cookies.length, 2);
  });

  it("matches a cookie path the way a browser does", () => {
    const onPrefix = describeClearance([cookie({ path: "/foo" })], "https://example.com/foo/bar", { now: NOW });
    assert.equal(onPrefix.wouldSend, true);
    const onLookalike = describeClearance([cookie({ path: "/foo" })], "https://example.com/foobar", { now: NOW });
    assert.equal(onLookalike.wouldSend, false);
  });

  it("treats a session cookie (no expiry) as sendable", () => {
    const described = describeClearance([cookie({ expires: -1 })], "https://example.com/", { now: NOW });
    assert.equal(described.wouldSend, true);
    assert.equal(described.expiresInMs, null);
  });

  it("detects a reissued token without exposing either value", () => {
    const before = describeClearance([cookie({ value: "first-token" })], "https://example.com/", { now: NOW });
    const after = describeClearance([cookie({ value: "second-token-longer" })], "https://example.com/", { now: NOW });
    assert.equal(clearanceValueChanged(before, after), true);
    assert.equal(clearanceValueChanged(before, before), false);
    assert.equal(clearanceValueChanged(null, after), null);
  });
});

describe("challengeStageOf", () => {
  it("separates a real control from a platform that is still verifying", () => {
    assert.equal(challengeStageOf(null), "unknown");
    assert.equal(challengeStageOf({ interactive: true }), "checkbox");
    assert.equal(challengeStageOf({ success: true }), "solved");
    assert.equal(challengeStageOf({ hasChallengeOpt: true }), "verifying");
    assert.equal(challengeStageOf({ running: true }), "verifying");
    assert.equal(challengeStageOf({ challengeScriptLoaded: true }), "verifying");
    assert.equal(challengeStageOf({ hasChallengeOpt: false, running: false }), "solved");
  });
});

describe("attributeClearanceRechallenge", () => {
  const clearance = describeClearance([cookie()], "https://example.com/", { now: NOW });

  it("stays silent when the page is not challenged or no clearance was ever seen", () => {
    assert.equal(attributeClearanceRechallenge({ status: "ok", clearance }), null);
    assert.equal(
      attributeClearanceRechallenge({
        status: "interstitial_timeout",
        clearance: describeClearance([], "https://example.com/", { now: NOW }),
      }),
      null
    );
  });

  it("emits the independent code and the clearance layer", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      url: "https://example.com/",
      clearance,
      interaction: { forcedNavigations: 2 },
    });
    assert.equal(report.code, CLEARANCE_RECHALLENGE_CODE);
    assert.equal(report.attribution, CLEARANCE_ATTRIBUTION);
    assert.equal(report.primaryCause, "navigation-interrupted-telemetry");
    assert.ok(report.indicators.includes(CLEARANCE_RECHALLENGE_CODE));
    assert.ok(report.indicators.includes("clearance-attached"));
    assert.ok(report.validated.clearance.wouldSend);
    assert.ok(report.evidence.some(line => /forced navigation/.test(line)));
    assert.ok(report.causes.length >= 1);
  });

  it("names a clearance that would not have been carried", () => {
    const unusable = describeClearance([cookie({ domain: ".other.org" })], "https://example.com/", { now: NOW });
    const report = attributeClearanceRechallenge({ status: "interstitial", url: "https://example.com/", clearance: unusable });
    assert.equal(report.primaryCause, "clearance-not-attached");
    assert.ok(report.indicators.includes("clearance-not-attached:no-domain-match"));
    assert.equal(report.validated.clearance.wouldSend, false);
  });

  it("flags a click fired at a non-interactive widget, too early", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      url: "https://example.com/",
      clearance,
      interaction: { clicked: true, interactive: false, clickDelayMs: 120 },
    });
    const codes = report.causes.map(cause => cause.code);
    assert.ok(codes.includes("click-on-non-interactive-widget"));
    assert.ok(codes.includes("interaction-too-fast"));
    assert.equal(report.validated.interaction.interactive, false);
    assert.ok(MIN_INTERACTION_DELAY_MS > 120);
  });

  it("flags a re-challenge answered before finalisation", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      url: "https://example.com/",
      clearance,
      clearanceAgeMs: FINALIZE_GRACE_MS - 1,
    });
    assert.equal(report.primaryCause, "clearance-not-finalised");
    assert.ok(report.evidence.some(line => /would be sent/.test(line)));
  });

  it("flags a new challenge chain and a reissued token once a token existed", () => {
    const reissued = describeClearance([cookie({ value: "replacement-token" })], "https://example.com/", { now: NOW });
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      pageTitle: "Just a moment...",
      url: "https://example.com/",
      clearance: reissued,
      issuedClearance: clearance,
      clearanceAgeMs: 20000,
      firstChallenge: { cRay: "ray-one", cType: "managed" },
      // A response token exists, so "did the site accept our token?" is a real question.
      challenge: { cRay: "ray-two", cType: "managed", turnstileTokenLength: 1024, challengeScriptLoaded: true },
    });
    const codes = report.causes.map(cause => cause.code);
    assert.ok(codes.includes("clearance-reissued"));
    assert.ok(codes.includes("new-challenge-chain"));
    assert.equal(report.validated.navigation.rayChanged, true);
    assert.equal(report.validated.challenge.turnstileTokenLength, 1024);
    assert.ok(report.evidence.some(line => /produced a response token/.test(line)));
  });

  it("falls back to server-rejected-clearance when the cookie was carried", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      url: "https://example.com/",
      clearance,
      response: { status: 403, cfMitigated: "challenge", cfRay: "8c1" },
      challenge: { cType: "managed", cvId: "v3", cRay: "8c1" },
      interaction: { clicked: false },
    });
    assert.equal(report.primaryCause, "server-rejected-clearance");
    assert.ok(report.indicators.includes("header:cf-mitigated=challenge"));
    assert.equal(report.validated.response.cfMitigated, "challenge");
    assert.equal(report.validated.response.cfRay, "8c1");
    assert.match(report.hint, /finalisation/);
  });

  it("reports focus loss as its own cause", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      url: "https://example.com/",
      clearance,
      interaction: { pageFocused: false },
    });
    assert.ok(report.causes.some(cause => cause.code === "page-not-focused"));
  });

  it("maps the layer to clearance, not challenge", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      url: "https://example.com/",
      clearance,
    });
    assert.equal(challengeLayer({ status: "interstitial_timeout", rechallenge: report }), "clearance");
    assert.equal(challengeLayer({ status: "interstitial_timeout", attribution: "clearance" }), "clearance");
    assert.equal(challengeLayer({ status: "interstitial_timeout" }), "challenge");
  });

  // Regression: a site that keeps loading turnstile/v0/api.js on its *own* page is mislabelled
  // "interstitial" by the HTML heuristic. That must not be reported as a rejection of a valid clearance.
  it("does not attribute a re-challenge to a site page that merely loads the challenge script", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial",
      pageTitle: "nowsecure.nl",
      url: "https://nowsecure.nl/",
      clearance: describeClearance([cookie({ domain: ".nowsecure.nl" })], "https://nowsecure.nl/", { now: NOW }),
      challenge: { challengeScriptLoaded: true, turnstileTokenLength: 0, cType: "managed" },
      interaction: { clicked: false },
    });
    assert.equal(report, null);
  });

  it("still attributes a real challenge screen with a clearance in the jar", () => {
    for (const title of ["Just a moment...", "Performing security verification", "Attention Required! | Cloudflare"]) {
      const report = attributeClearanceRechallenge({
        status: "interstitial_timeout",
        pageTitle: title,
        url: "https://example.com/",
        clearance,
      });
      assert.ok(report, `"${title}" is a challenge screen`);
      assert.equal(report.code, CLEARANCE_RECHALLENGE_CODE);
      assert.equal(report.attribution, CLEARANCE_ATTRIBUTION);
    }
  });

  // The live nopecha signature: the cookie is carried, the page stays on the challenge screen and the
  // widget never produced a token. "reissued"/"new chain" would be noise there; this is the real cause.
  it("names the decisive cause when the widget never completed", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      pageTitle: "Just a moment...",
      url: "https://nopecha.com/demo/cloudflare",
      clearance: describeClearance([cookie({ domain: ".nopecha.com", value: "later-value" })], "https://nopecha.com/demo/cloudflare", { now: NOW }),
      issuedClearance: describeClearance([cookie({ domain: ".nopecha.com", value: "early-value" })], "https://nopecha.com/demo/cloudflare", { now: NOW }),
      clearanceAgeMs: 40000,
      response: { status: 403, cfMitigated: "challenge", cfRay: "a642fe558f685f2c-SIN" },
      challenge: { turnstileTokenLength: 0, challengeScriptLoaded: true, interactive: false },
      firstChallenge: { cRay: "a642fc91cf3887dd" },
      interaction: { clicked: false, forcedNavigations: 0, softReloads: 0 },
    });
    assert.equal(report.primaryCause, "challenge-never-completed");
    const codes = report.causes.map(cause => cause.code);
    // A placeholder rewrite in that state is not "the site replaced our token".
    assert.equal(codes.includes("clearance-reissued"), false);
    assert.equal(codes.includes("new-challenge-chain"), false);
    assert.equal(report.validated.clearance.valueChanged, null);
    assert.ok(report.indicators.includes("clearance-attached"));
  });

  it("reports a carried clearance the site actually rejected as server-rejected", () => {
    const report = attributeClearanceRechallenge({
      status: "interstitial_timeout",
      pageTitle: "Just a moment...",
      url: "https://example.com/",
      clearance,
      response: { status: 403, cfMitigated: "challenge" },
      // The widget did finish here (a token exists), so acceptance is genuinely in question.
      challenge: { turnstileTokenLength: 1200, success: false },
    });
    assert.equal(report.primaryCause, "server-rejected-clearance");
  });

  // The shape this exit produces: no Turnstile frame was ever mounted, so there is no control to complete.
  // Waiting longer cannot help; the caller needs to know it is the exit.
  it("distinguishes a widget that never mounted from one that mounted but stalled", () => {
    const base = {
      status: "interstitial_timeout",
      pageTitle: "Just a moment...",
      url: "https://nopecha.com/demo/cloudflare",
      clearance: describeClearance([cookie({ domain: ".nopecha.com", value: "v" })], "https://nopecha.com/demo/cloudflare", { now: NOW }),
      clearanceAgeMs: 30000,
      response: { status: 403, cfMitigated: "challenge" },
    };
    const unmounted = attributeClearanceRechallenge({
      ...base,
      challenge: { turnstileTokenLength: 0, challengeScriptLoaded: true, turnstileMounted: false, interactive: false },
    });
    assert.equal(unmounted.primaryCause, "challenge-never-completed");
    assert.ok(unmounted.causes.some(cause => cause.code === "widget-not-mounted"));

    const stalled = attributeClearanceRechallenge({
      ...base,
      challenge: { turnstileTokenLength: 0, challengeScriptLoaded: true, turnstileMounted: true, interactive: true },
    });
    assert.equal(stalled.causes.some(cause => cause.code === "widget-not-mounted"), false);

    // Unobserved must stay silent rather than claim "not mounted".
    const unobserved = attributeClearanceRechallenge({
      ...base,
      challenge: { turnstileTokenLength: 0, challengeScriptLoaded: true, interactive: false },
    });
    assert.equal(unobserved.causes.some(cause => cause.code === "widget-not-mounted"), false);
  });
});

describe("challenge state probe", () => {
  it("is a self-contained function body with no Node dependencies", () => {
    assert.equal(typeof CHALLENGE_STATE_SOURCE, "string");
    assert.ok(CHALLENGE_STATE_SOURCE.startsWith("function"));
    assert.equal(challengeStateScript(), `(${CHALLENGE_STATE_SOURCE})()`);
    assert.equal(/require\(|import\s|process\./.test(CHALLENGE_STATE_SOURCE), false);
    // Reads the fields the attribution depends on.
    for (const field of ["_cf_chl_opt", "cRay", "cType", "cvId", "cf-turnstile-response", "hasFocus", "turnstileMounted", "turnstileFrame"]) {
      assert.ok(CHALLENGE_STATE_SOURCE.includes(field), `probe should read ${field}`);
    }
  });

  it("runs standalone in a blank page context", () => {
    const run = new Function(`return (${CHALLENGE_STATE_SOURCE})();`);
    const state = run();
    assert.equal(typeof state, "object");
    assert.equal(state.hasChallengeOpt, false);
    assert.equal(state.interactive, false);
    assert.equal(typeof state.turnstileTokenLength, "number");
  });
});
