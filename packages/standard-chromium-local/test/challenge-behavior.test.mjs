import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { chromium } from "playwright";
import { createProfileManager, launchContext } from "../index.js";
import {
  bezierPath,
  createRng,
  holdDurationMs,
  humanScroll,
  locateTurnstile,
  microHoldPlan,
  pointerDurationMs,
  pressAndHoldSustain,
  scrollPlan,
  solveTurnstile,
  waitForClearance,
} from "../behavior.js";
import {
  challengeLayer,
  challengePreset,
  rememberClearance,
  reuseClearance,
  visitWithChallenge,
} from "../challenge.js";

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

/**
 * The `nowsecure.nl` shape: the *real* site page keeps loading `turnstile/v0/api.js`, so the HTML heuristic
 * reports "interstitial" even though the browser is looking at the site itself. A clearance here must be
 * reported as cleared, not as a re-challenge.
 */
function startScriptTaggingSite() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const cleared = /cf_clearance=/.test(req.headers.cookie || "");
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/target" && cleared) {
      res.writeHead(200);
      res.end(
        "<!doctype html><html><head><title>Protected site</title></head><body><h1>NOWSECURE</h1>" +
          "<script src=\"/cdn-cgi/challenge-platform/scripts/turnstile/v0/api.js\"></script>" +
          "</body></html>"
      );
      return;
    }
    if (req.url === "/target") {
      // The challenge resolves itself, exactly like the non-interactive "Performing security verification".
      res.writeHead(403);
      res.end(
        "<!doctype html><html><head><title>Just a moment...</title></head><body>" +
          "<div id=\"challenge-stage\"><div class=\"cf-turnstile\"></div></div>" +
          "<script>setTimeout(function () { document.cookie = 'cf_clearance=self-token; path=/';" +
          " location.reload(); }, 900);</script>" +
          "<script src=\"/cdn-cgi/challenge-platform/scripts/turnstile/v0/api.js\"></script>" +
          "</body></html>"
      );
      return;
    }
    res.writeHead(200);
    res.end("<!doctype html><html><head><title>Home</title></head><body><h1>home</h1></body></html>");
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, hits, base: "http://127.0.0.1:" + server.address().port })
    );
  });
}

function startChallengeSite() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const cleared = /cf_clearance=/.test(req.headers.cookie || "");
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/") {
      res.writeHead(200);
      res.end("<!doctype html><html><head><title>Home</title></head><body><h1>home</h1><p>warm up</p></body></html>");
      return;
    }
    if (req.url === "/target" && cleared) {
      res.writeHead(200);
      res.end("<!doctype html><html><head><title>Target page</title></head><body><h1>target</h1></body></html>");
      return;
    }
    res.writeHead(403);
    res.end(
      "<!doctype html><html><head><title>Just a moment...</title></head><body>" +
        "<p>Checking if the site connection is secure</p>" +
        "<div id=\"challenge-stage\"><div class=\"cf-turnstile\">" +
        "<input type=\"checkbox\" id=\"cb\" style=\"width:24px;height:24px\">" +
        "</div></div>" +
        "<script>document.getElementById('cb').addEventListener('click', function () {" +
        "document.cookie = 'cf_clearance=test-token; path=/'; location.reload();});</script>" +
        "<script src=\"/cdn-cgi/challenge-platform/scripts/turnstile/v0/api.js\"></script>" +
        "</body></html>"
    );
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, hits, base: "http://127.0.0.1:" + server.address().port })
    );
  });
}

describe("human input model (pure)", () => {
  it("produces a curved path that lands on the target and is reproducible per seed", () => {
    const from = { x: 10, y: 20 };
    const to = { x: 400, y: 260 };
    const first = bezierPath(from, to, { steps: 20, rng: createRng(42) });
    const second = bezierPath(from, to, { steps: 20, rng: createRng(42) });
    assert.equal(first.length, 20);
    assert.deepEqual(first, second);
    const last = first[first.length - 1];
    assert.ok(Math.abs(last.x - to.x) < 3, "ends near the target x");
    assert.ok(Math.abs(last.y - to.y) < 3, "ends near the target y");
    assert.ok(first.every(point => point.delayMs >= 0));
    assert.ok(first.some(point => Math.abs(point.y - (from.y + (to.y - from.y) * point.t)) > 0.5), "path bows away from the straight line");

    const tiny = bezierPath({ x: 5, y: 5 }, { x: 5.1, y: 5.1 }, { steps: 10, rng: createRng(1) });
    assert.deepEqual(tiny, [{ x: 5.1, y: 5.1, t: 1, delayMs: 0 }]);
    assert.throws(() => bezierPath(null, to), /requires from and to/);
  });

  it("estimates a Fitts-like duration and splits scrolling into uneven bursts", () => {
    const near = pointerDurationMs({ x: 0, y: 0 }, { x: 20, y: 0 }, { rng: createRng(1) });
    const far = pointerDurationMs({ x: 0, y: 0 }, { x: 900, y: 0 }, { rng: createRng(1) });
    assert.ok(far > near);
    const plan = scrollPlan(600, { rng: createRng(7), steps: 4 });
    assert.equal(plan.length, 4);
    assert.equal(plan.reduce((total, burst) => total + burst.deltaY, 0), 600);
    assert.ok(plan.every(burst => burst.pauseMs > 0));
    assert.ok(plan[0].deltaY > plan[plan.length - 1].deltaY, "first burst is the largest");
  });

  it("seeds the PRNG deterministically", () => {
    const a = createRng(123);
    const b = createRng(123);
    for (let index = 0; index < 5; index++) assert.equal(a(), b());
  });

  it("picks a hold duration inside the requested window", () => {
    for (let seed = 0; seed < 20; seed++) {
      const value = holdDurationMs({ minMs: 8_000, maxMs: 15_000, rng: createRng(seed) });
      assert.ok(value >= 8_000 && value <= 15_000, `duration ${value} out of range`);
    }
    assert.deepEqual(
      holdDurationMs({ minMs: 8_000, maxMs: 15_000, rng: createRng(9) }),
      holdDurationMs({ minMs: 8_000, maxMs: 15_000, rng: createRng(9) })
    );
  });

  it("plans micro-moves that stay on the control and breathe", () => {
    const plan = microHoldPlan({ durationMs: 4_000, rng: createRng(21), maxDrift: 2 });
    assert.ok(plan.length > 4, `expected several moves, got ${plan.length}`);
    for (const step of plan) {
      assert.ok(Math.hypot(step.dx, step.dy) <= 2.0001, `drift ${Math.hypot(step.dx, step.dy)} over cap`);
      assert.ok(step.delayMs >= 16);
    }
    const total = plan.reduce((sum, step) => sum + step.delayMs, 0);
    assert.ok(total >= 4_000 - 900, `plan covers the hold (${total}ms)`);
    const gaps = plan.map(step => step.delayMs);
    assert.ok(Math.max(...gaps) - Math.min(...gaps) > 60, "gaps vary with the breathing rhythm");
    assert.deepEqual(plan, microHoldPlan({ durationMs: 4_000, rng: createRng(21), maxDrift: 2 }));
  });

  it("presses, streams micro-moves with the button held, and releases last", async () => {
    const events = [];
    const sleep = async ms => {
      clock += ms;
      events.push(`sleep:${ms}`);
    };
    let clock = 0;
    const page = {
      mouse: {
        move: async (x, y) => events.push(`move:${x.toFixed(2)},${y.toFixed(2)}`),
        down: async () => events.push("down"),
        up: async () => events.push("up"),
      },
    };
    const trace = await pressAndHoldSustain(page, { x: 100, y: 50 }, {
      durationMs: 3_000,
      rng: createRng(5),
      sleep,
      now: () => clock,
      approach: async () => events.push("move:100.00,50.00"),
    });
    const downIndex = events.indexOf("down");
    const upIndex = events.indexOf("up");
    assert.ok(downIndex > 0, "moved onto the control before pressing");
    assert.equal(upIndex, events.length - 1, "released last");
    const movesWhileDown = events.slice(downIndex + 1, upIndex).filter(item => item.startsWith("move:"));
    assert.ok(movesWhileDown.length >= 3, `expected micro-moves while held, got ${movesWhileDown.length}`);
    assert.ok(movesWhileDown.some(item => !item.endsWith("100.00,50.00")), "pointer is not frozen at the centre");
    assert.ok(trace.moves >= 3);
    assert.equal(trace.durationMs, clock);
  });
});

describe("challenge preset", () => {
  it("defaults to headful + Xvfb + stealth and labels where a page is stuck", () => {
    const preset = challengePreset();
    assert.equal(preset.headless, false);
    assert.equal(preset.xvfb, "auto");
    assert.equal(preset.stealth, true);
    assert.equal(preset.fingerprint, true);
    assert.equal(preset.webrtcLeakPrevention, true);
    assert.equal(challengePreset({ headless: true }).headless, true);
    assert.equal(challengeLayer({ status: "ok" }), "ok");
    assert.equal(challengeLayer({ status: "interstitial" }), "challenge");
    assert.equal(challengeLayer({ status: "interstitial_timeout" }), "challenge");
    assert.equal(challengeLayer({ status: "blocked" }), "fingerprint");
    assert.equal(challengeLayer({ status: "tls_error" }), "tls");
    assert.equal(challengeLayer({ status: "proxy_error" }), "proxy");
    assert.equal(challengeLayer({ status: "network_error" }), "transport");
    assert.equal(challengeLayer(null), "unknown");
  });

  it("keeps a clearance binding and purges it when the exit changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-clearance-"));
    try {
      const manager = createProfileManager({ rootDir: dir });
      manager.ensure("profile-a");
      rememberClearance(manager, "profile-a", { exitIp: "203.0.113.7", userAgent: "UA/1" });
      const same = reuseClearance(manager, "profile-a", { exitIp: "203.0.113.7", userAgent: "UA/1" });
      assert.equal(same.bound, true);
      assert.equal(same.matches, true);
      assert.equal(same.purged, false);

      const changedUserAgent = reuseClearance(manager, "profile-a", { exitIp: "203.0.113.7", userAgent: "UA/2" });
      assert.equal(changedUserAgent.matches, false);

      rememberClearance(manager, "profile-a", { exitIp: "203.0.113.7", userAgent: "UA/1" });
      const changedIp = reuseClearance(manager, "profile-a", { exitIp: "198.51.100.9", userAgent: "UA/1" });
      assert.equal(changedIp.purged, true);
      assert.equal(manager.getClearanceBinding("profile-a"), null);

      const unbound = reuseClearance(manager, "profile-a", { exitIp: "198.51.100.9" });
      assert.equal(unbound.bound, false);
      assert.equal(unbound.purged, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("does not treat a hard block with a stale cookie as cleared", async () => {
    const page = {
      url: () => "https://example.com/",
      title: async () => "Access denied",
      content: async () => "<!doctype html><title>Access denied</title>",
      context: () => ({ cookies: async () => [{ name: "cf_clearance" }] }),
    };
    const result = await waitForClearance(page, { url: "https://example.com/", timeoutMs: 5, pollIntervalMs: 1 });
    assert.equal(result.cleared, false);
    assert.equal(result.status, "blocked");
  });
});

describe("challenge flow against a local Turnstile-shaped page", { skip: !hasChromium }, () => {  it("warms up on the home page, clicks the checkbox and keeps the clearance cookie", async () => {
    const site = await startChallengeSite();
    const ctx = await launchContext({ proxy: null, headless: true, stealth: true, fingerprint: true });
    try {
      const page = await ctx.newPage();
      const located = await (async () => {
        await page.goto(site.base + "/target", { waitUntil: "domcontentloaded" });
        return locateTurnstile(page);
      })();
      assert.equal(located.found, true);
      assert.equal(located.kind, "checkbox");
      assert.ok(located.point.x > 0 && located.point.y > 0);

      const hitsBefore = site.hits.length;
      const result = await visitWithChallenge(page, site.base + "/target", {
        warmUp: true,
        timeoutMs: 15000,
        challengeTimeoutMs: 15000,
        pollIntervalMs: 150,
        rng: 99,
      });
      assert.equal(result.warmup.url, site.base + "/");
      assert.equal(result.initial.status, "interstitial");
      assert.equal(result.challenge.detected, true);
      assert.equal(result.challenge.attempted, true);
      assert.equal(result.challenge.clicked, true);
      assert.equal(result.challenge.cleared, true);
      assert.equal(result.cleared, true);
      assert.ok(result.clearanceCookies.some(cookie => cookie.name === "cf_clearance"));
      assert.equal(result.layer, "ok");
      const challengeHits = site.hits.slice(hitsBefore);
      assert.equal(challengeHits[0], "/", "the home page is visited before the target");
      assert.ok(challengeHits.includes("/target"));
      assert.ok(result.challenge.steps.length >= 4, JSON.stringify(result.challenge.steps));
      assert.ok(result.challenge.steps.some(step => step.step === "clicked"));
    } finally {
      await ctx.close();
      site.server.close();
    }
  });

  it("reports a timeout instead of pretending the challenge cleared", async () => {
    const site = await startChallengeSite();
    const ctx = await launchContext({ proxy: null, headless: true });
    try {
      const page = await ctx.newPage();
      await page.goto(site.base + "/target", { waitUntil: "domcontentloaded" });
      const timedOut = await waitForClearance(page, { url: site.base + "/target", timeoutMs: 900, pollIntervalMs: 150 });
      assert.equal(timedOut.cleared, false);
      assert.match(timedOut.reason, /timed out/);
      assert.equal(timedOut.status, "interstitial");

      const solved = await solveTurnstile(page, { url: site.base + "/target", timeoutMs: 5000, pollIntervalMs: 120, rng: 5 });
      assert.equal(solved.attempted, true);
      assert.equal(solved.cleared, true);
      assert.ok(solved.steps.some(step => step.step === "clicked"));
    } finally {
      await ctx.close();
      site.server.close();
    }
  });

  it("treats a site page that loads the challenge script as cleared, not re-challenged", async () => {
    const site = await startScriptTaggingSite();
    const ctx = await launchContext({ proxy: null, headless: true, stealth: true, fingerprint: true });
    try {
      const page = await ctx.newPage();
      const result = await visitWithChallenge(page, site.base + "/target", {
        warmUp: false,
        timeoutMs: 15000,
        challengeTimeoutMs: 15000,
        pollIntervalMs: 150,
        rng: 7,
      });
      assert.equal(result.initial.status, "interstitial");
      assert.equal(result.challenge.detected, true);
      assert.equal(result.cleared, true);
      assert.equal(result.layer, "ok");
      // The HTML heuristic still says "interstitial" because the site loads the script on its own page;
      // that is exactly the false positive, and it must be labelled instead of being called a rejection.
      assert.equal(result.final.status, "interstitial");
      assert.equal(result.interstitialFalsePositive, true);
      assert.equal(result.rechallenge, null);
      assert.ok(result.clearanceCookies.some(cookie => cookie.name === "cf_clearance"));
    } finally {
      await ctx.close();
      site.server.close();
    }
  });

  it("scrolls naturally with wheel bursts and pauses", async () => {
    const site = await startChallengeSite();
    const ctx = await launchContext({ proxy: null, headless: true });
    try {
      const page = await ctx.newPage();
      await page.goto(site.base + "/", { waitUntil: "domcontentloaded" });
      await page.evaluate(() => {
        document.body.style.height = "4000px";
      });
      const result = await humanScroll(page, { deltaY: 700, rng: 11, steps: 4 });
      assert.equal(result.scrolled, 700);
      assert.equal(result.bursts.length, 4);
    } finally {
      await ctx.close();
      site.server.close();
    }
  });
});
