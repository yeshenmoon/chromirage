// Behaviour-engine guards for the post-clearance path.
//
// These use a tiny fake Page, so they run everywhere (no Chromium download needed). They pin the three
// promises that keep a clearance valid:
//   1. a bare widget container is located but never clicked,
//   2. no click is sent once cf_clearance exists,
//   3. waitForClearance does not navigate early — only one quiet hand-off, after the grace period.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  locateTurnstile,
  solveTurnstile,
  waitForClearance,
  waitForStableWidget,
} from "../behavior.js";
import { FINALIZE_GRACE_MS, MIN_INTERACTION_DELAY_MS } from "../clearance.js";

const CLEARANCE_COOKIE = { name: "cf_clearance", value: "tok", domain: "example.com", path: "/", secure: true, expires: -1 };

/**
 * Minimal Playwright-shaped page: `elements` maps a selector to a box (or null when not present), and
 * `document` is the title/URL/HTML the classifier sees.
 */
function fakePage({
  elements = {},
  title = "Just a moment...",
  url = "https://example.com/target",
  html = '<html><head><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head>' +
    '<body><div id="challenge-stage">Performing security verification</div><script>window._cf_chl_opt = {};</script></body></html>',
  cookies = [],
  onNavigate,
  challengeState = { hasChallengeOpt: true, running: true, interactive: false, turnstileTokenLength: 0 },
} = {}) {
  const calls = { goto: 0, reload: 0, down: 0, up: 0, moves: 0 };
  const page = {
    calls,
    url: () => url,
    title: async () => title,
    content: async () => html,
    context: () => ({ cookies: async () => cookies }),
    $$: async selector => {
      if (!(selector in elements)) return [];
      const box = elements[selector];
      if (!box) return [];
      return [{
        isVisible: async () => true,
        boundingBox: async () => box,
      }];
    },
    mouse: {
      move: async () => { calls.moves += 1; },
      down: async () => { calls.down += 1; },
      up: async () => { calls.up += 1; },
      wheel: async () => {},
    },
    evaluate: async () => challengeState,
    goto: async () => { calls.goto += 1; if (onNavigate) return onNavigate(); return null; },
    reload: async () => { calls.reload += 1; if (onNavigate) return onNavigate(); return null; },
  };
  return page;
}

describe("locateTurnstile (control vs container)", () => {
  it("reports a bare widget container as found but not interactive", async () => {
    const page = fakePage({ elements: { ".cf-turnstile": { x: 100, y: 200, width: 300, height: 70 } } });
    const located = await locateTurnstile(page);
    assert.equal(located.found, true);
    assert.equal(located.kind, "container");
    assert.equal(located.interactive, false);
    assert.equal(located.point, null);
    assert.match(located.reason, /holds no checkbox/);
  });

  it("treats a real checkbox as the interactive control", async () => {
    const page = fakePage({
      elements: { "#challenge-stage input[type='checkbox']": { x: 100, y: 200, width: 24, height: 24 } },
    });
    const located = await locateTurnstile(page);
    assert.equal(located.kind, "checkbox");
    assert.equal(located.interactive, true);
    assert.ok(located.point.x > 0 && located.point.y > 0);
  });

  it("treats the widget iframe as interactive (its gutter holds the checkbox)", async () => {
    const page = fakePage({
      elements: { 'iframe[src*="challenges.cloudflare.com"]': { x: 50, y: 60, width: 300, height: 65 } },
    });
    const located = await locateTurnstile(page);
    assert.equal(located.kind, "iframe");
    assert.equal(located.interactive, true);
    assert.ok(located.point.x >= 62 && located.point.x <= 80);
  });
});

describe("waitForStableWidget", () => {
  it("never returns stable for a non-interactive container", async () => {
    const page = fakePage({ elements: { ".cf-turnstile": { x: 10, y: 10, width: 300, height: 70 } } });
    const ready = await waitForStableWidget(page, { timeoutMs: 300, pollIntervalMs: 40, stableMs: 50, minDelayMs: 0 });
    assert.equal(ready.stable, false);
    assert.equal(ready.located.interactive, false);
  });

  it("needs both a stable box and the minimum human delay", async () => {
    const page = fakePage({
      elements: { "#challenge-stage input[type='checkbox']": { x: 10, y: 10, width: 24, height: 24 } },
    });
    const started = Date.now();
    const ready = await waitForStableWidget(page, { timeoutMs: 4000, pollIntervalMs: 40, stableMs: 60 });
    assert.equal(ready.stable, true);
    assert.ok(Date.now() - started >= MIN_INTERACTION_DELAY_MS, "waits the human delay before a control counts as ready");
  });
});

describe("solveTurnstile guards", () => {
  it("does not click a non-interactive container and only observes", async () => {
    const page = fakePage({ elements: { ".cf-turnstile": { x: 10, y: 10, width: 300, height: 70 } } });
    const solved = await solveTurnstile(page, { timeoutMs: 500, pollIntervalMs: 40, rng: 7 });
    assert.equal(solved.attempted, false);
    assert.equal(solved.clicked, false);
    assert.equal(page.calls.down, 0);
    assert.ok(solved.steps.some(step => step.step === "not-interactive"));
  });

  it("does not click once cf_clearance is already present", async () => {
    const page = fakePage({
      elements: { "#challenge-stage input[type='checkbox']": { x: 10, y: 10, width: 24, height: 24 } },
      cookies: [CLEARANCE_COOKIE],
    });
    const solved = await solveTurnstile(page, { timeoutMs: 600, pollIntervalMs: 40, rng: 3 });
    assert.equal(solved.clicked, false);
    assert.equal(page.calls.down, 0);
    assert.ok(solved.steps.some(step => step.step === "skipped-click"));
  });

  it("keeps observing when no control is on screen, because those challenges clear on their own", async () => {
    const page = fakePage({ elements: {} });
    const solved = await solveTurnstile(page, { timeoutMs: 400, pollIntervalMs: 40, rng: 1 });
    assert.equal(solved.attempted, false);
    assert.equal(solved.clicked, false);
    assert.equal(solved.located.found, false);
    // It observed instead of giving up: an auto-resolving Managed Challenge never renders a control.
    assert.ok(solved.result, "the passive wait ran");
    assert.equal(solved.result.cleared, false);
    assert.match(solved.result.reason, /timed out/);
    assert.ok(solved.steps.some(step => step.step === "settled"));
  });
});

describe("waitForClearance (passive hand-off)", () => {
  it("does not navigate while the challenge platform is still working", async () => {
    // The live signature: no `#challenge-running` spinner at all (modern pages never render it), but the
    // challenge script is loaded and the widget has not produced a token yet. This is *working*, not idle.
    const page = fakePage({
      cookies: [CLEARANCE_COOKIE],
      challengeState: {
        hasChallengeOpt: true,
        running: false,
        interactive: false,
        challengeScriptLoaded: true,
        turnstileTokenLength: 0,
        stageText: null,
      },
    });
    const result = await waitForClearance(page, {
      url: "https://example.com/target",
      timeoutMs: 700,
      pollIntervalMs: 50,
      requireCookie: true,
      handoffGraceMs: 0,
      handoffIdleMs: 0,
      maxHandoffs: 3,
    });
    assert.equal(result.cleared, false);
    assert.equal(page.calls.goto, 0);
    assert.equal(page.calls.reload, 0, "a running challenge is left alone so it can finalise itself");
    assert.equal(result.handoffs, 0);
  });

  it("does not navigate while a Turnstile token is pending even without the old spinner", async () => {
    const page = fakePage({
      cookies: [CLEARANCE_COOKIE],
      challengeState: { hasChallengeOpt: true, running: false, turnstileTokenLength: 0, challengeScriptLoaded: false },
    });
    const result = await waitForClearance(page, {
      url: "https://example.com/target",
      timeoutMs: 600,
      pollIntervalMs: 50,
      handoffGraceMs: 0,
      handoffIdleMs: 0,
      maxHandoffs: 3,
    });
    assert.equal(page.calls.reload, 0);
    assert.equal(result.handoffs, 0);
  });

  it("does navigate once the platform has actually finished", async () => {
    let calls = 0;
    const page = fakePage({
      cookies: [CLEARANCE_COOKIE],
      title: "Verifying you are human",
      // The platform produced its token: this is the only state in which a hand-off is justified.
      challengeState: { hasChallengeOpt: true, running: false, turnstileTokenLength: 1024, challengeScriptLoaded: true },
    });
    page.evaluate = async () => ({ hasChallengeOpt: true, running: false, turnstileTokenLength: 1024, challengeScriptLoaded: true });
    page.reload = async () => {
      calls += 1;
      return { status: () => 403, headers: () => ({ "cf-mitigated": "challenge", "cf-ray": "abc" }) };
    };
    const result = await waitForClearance(page, {
      url: "https://example.com/target",
      timeoutMs: 900,
      pollIntervalMs: 50,
      requireCookie: true,
      handoffGraceMs: 0,
      handoffIdleMs: 0,
      maxHandoffs: 1,
    });
    assert.equal(calls, 1);
    assert.equal(page.calls.goto, 0);
    assert.equal(result.handoffs, 1);
    assert.equal(result.response.cfMitigated, "challenge");
    assert.equal(result.response.cfRay, "abc");
  });

  it("returns as cleared when the page leaves the interstitial with the cookie", async () => {
    const page = fakePage({ cookies: [CLEARANCE_COOKIE], title: "Target page", html: "<html><body>hello</body></html>" });
    const result = await waitForClearance(page, { url: "https://example.com/target", timeoutMs: 500, pollIntervalMs: 40 });
    assert.equal(result.cleared, true);
    assert.equal(result.handoffs, 0);
    assert.equal(page.calls.reload, 0);
    assert.equal(result.clearance.present, true);
    assert.equal(result.clearance.wouldSend, true);
  });

  it("honours a clearance that is present but would not be sent", async () => {
    const page = fakePage({
      cookies: [{ ...CLEARANCE_COOKIE, domain: ".other.org" }],
      title: "Target page",
      html: "<html><body>hello</body></html>",
    });
    const result = await waitForClearance(page, { url: "https://example.com/target", timeoutMs: 400, pollIntervalMs: 40 });
    assert.equal(result.clearance.present, true);
    assert.equal(result.clearance.wouldSend, false);
    assert.equal(result.clearance.reason, "no-domain-match");
  });

  it("keeps the finalisation grace period before offering a hand-off", async () => {
    const page = fakePage({ cookies: [CLEARANCE_COOKIE], title: "Verifying you are human" });
    page.evaluate = async () => ({ hasChallengeOpt: true, running: false, interactive: false, challengeScriptLoaded: true });
    const started = Date.now();
    const result = await waitForClearance(page, {
      url: "https://example.com/target",
      timeoutMs: 1200,
      pollIntervalMs: 50,
      requireCookie: true,
      handoffGraceMs: FINALIZE_GRACE_MS,
      handoffIdleMs: 0,
      maxHandoffs: 1,
    });
    // 1200ms budget < 2500ms grace: the platform gets its full finalisation window, no hand-off yet.
    assert.ok(Date.now() - started >= 1100);
    assert.equal(page.calls.reload, 0, "does not reload before the platform could have finalised");
    assert.equal(result.handoffs, 0);
  });
});
