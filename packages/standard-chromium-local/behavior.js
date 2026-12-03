// Human-like input and challenge observation.
//
// The geometry and timing helpers are pure so they can be tested without a browser; the interaction
// helpers only use the public Playwright mouse/keyboard/wheel API. Nothing here patches the page or
// guesses at a solution: it moves, scrolls, pauses, watches for the clearance cookie and, when a
// Turnstile checkbox is actually on screen, moves to it and clicks it once.

import { classifyPageObservation } from "./diagnostics.js";

const CLEARANCE_COOKIE = "cf_clearance";
const POLL_DEFAULT_MS = 500;

/** Small deterministic PRNG (mulberry32); accepts a function, a number or nothing. */
export function createRng(source) {
  if (typeof source === "function") return source;
  let state = (typeof source === "number" ? source : Date.now() ^ (Math.random() * 0xffffffff)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const easeInOutQuad = t => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const easeOutCubic = t => 1 - Math.pow(1 - t, 3);

/**
 * Cubic Bezier path between two points with a modest curvature, ease-in/out timing and a little
 * per-step jitter. Pure: same rng sequence -> same path.
 */
export function bezierPath(from, to, { steps = 26, rng = createRng(), curvature = 0.18 } = {}) {
  if (!from || !to) throw new TypeError("bezierPath requires from and to points");
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 0.5) return [{ x: to.x, y: to.y, t: 1, delayMs: 0 }];
  const bow = Math.min(140, Math.max(8, distance * curvature));
  const normalX = distance === 0 ? 0 : -dy / distance;
  const normalY = distance === 0 ? 0 : dx / distance;
  const bend = (rng() - 0.5) * bow;
  const control1 = {
    x: from.x + dx * 0.3 + normalX * bend,
    y: from.y + dy * 0.3 + normalY * bend,
  };
  const control2 = {
    x: from.x + dx * 0.7 + normalX * bend * 0.6,
    y: from.y + dy * 0.7 + normalY * bend * 0.6,
  };
  const points = [];
  let previous = { x: from.x, y: from.y };
  for (let index = 1; index <= steps; index++) {
    const t = index / steps;
    const eased = easeInOutQuad(t);
    const inverse = 1 - eased;
    const x =
      inverse * inverse * inverse * from.x +
      3 * inverse * inverse * eased * control1.x +
      3 * inverse * eased * eased * control2.x +
      eased * eased * eased * to.x;
    const y =
      inverse * inverse * inverse * from.y +
      3 * inverse * inverse * eased * control1.y +
      3 * inverse * eased * eased * control2.y +
      eased * eased * eased * to.y;
    const jitterX = (rng() - 0.5) * Math.min(1.6, distance / 120);
    const jitterY = (rng() - 0.5) * Math.min(1.6, distance / 120);
    const point = { x: x + jitterX, y: y + jitterY };
    const stepDistance = Math.hypot(point.x - previous.x, point.y - previous.y);
    points.push({
      x: point.x,
      y: point.y,
      t,
      delayMs: Math.round(6 + stepDistance * 1.6 + rng() * 12),
    });
    previous = point;
  }
  return points;
}

/** Fitts-like duration estimate in milliseconds for a pointer trip. */
export function pointerDurationMs(from, to, { rng = createRng() } = {}) {
  const distance = Math.hypot((to.x ?? 0) - (from.x ?? 0), (to.y ?? 0) - (from.y ?? 0));
  const base = 180 + 260 * Math.log2(1 + distance / 30);
  return Math.round(base * (0.85 + rng() * 0.4));
}

/** Scroll deltas for one "flick": several decreasing wheel steps with uneven pauses. */
export function scrollPlan(totalDelta, { rng = createRng(), steps = 4 } = {}) {
  const count = Math.max(1, steps);
  const weights = Array.from({ length: count }, (_, index) => 1 / (index + 1));
  const sum = weights.reduce((total, value) => total + value, 0);
  let remaining = totalDelta;
  const plan = [];
  for (let index = 0; index < count; index++) {
    const share = index === count - 1 ? remaining : Math.round((totalDelta * weights[index]) / sum);
    remaining -= share;
    plan.push({
      deltaY: share,
      pauseMs: Math.round(70 + rng() * 260 + Math.abs(share) * 0.6),
    });
  }
  return plan;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

/** Move the pointer along a human path. Returns the trace (for doctor output and tests). */
export async function humanMouseMove(page, to, { from, rng: rngSource, steps = 26, settlePauseMs } = {}) {
  if (!page || typeof page.mouse !== "object") throw new TypeError("humanMouseMove requires a Playwright Page");
  const rng = createRng(rngSource);
  const origin = from || { x: Math.round(40 + rng() * 120), y: Math.round(40 + rng() * 120) };
  const path = bezierPath(origin, to, { steps, rng });
  const startedAt = Date.now();
  let last = origin;
  for (const point of path) {
    await page.mouse.move(point.x, point.y);
    last = point;
    if (point.delayMs) await sleep(point.delayMs);
  }
  const pause = settlePauseMs ?? Math.round(40 + rng() * 160);
  if (pause > 0) await sleep(pause);
  return {
    from: origin,
    to: { x: last.x, y: last.y },
    points: path.length,
    durationMs: Date.now() - startedAt,
    pausedMs: pause,
  };
}

/** A short natural overshoot-and-correct, useful right before clicking a control. */
export async function humanHoverJitter(page, point, { rng: rngSource } = {}) {
  const rng = createRng(rngSource);
  const wobble = 1 + rng() * 2.5;
  await page.mouse.move(point.x + wobble, point.y + wobble * 0.6);
  await sleep(20 + rng() * 40);
  await page.mouse.move(point.x, point.y);
  await sleep(30 + rng() * 90);
}

/** Natural scrolling: a few wheel bursts separated by pauses. */
export async function humanScroll(page, { deltaY = 400, rng: rngSource, steps = 4 } = {}) {
  if (typeof page.mouse?.wheel !== "function") return { bursts: [], scrolled: 0 };
  const rng = createRng(rngSource);
  const plan = scrollPlan(deltaY, { rng, steps });
  let scrolled = 0;
  for (const burst of plan) {
    await page.mouse.wheel(0, burst.deltaY);
    scrolled += burst.deltaY;
    await sleep(burst.pauseMs);
  }
  return { bursts: plan, scrolled };
}

/** Random think-time before the next action. */
export async function humanPause(rng = createRng(), { minMs = 400, maxMs = 1600 } = {}) {
  const duration = Math.round(minMs + rng() * Math.max(0, maxMs - minMs));
  await sleep(duration);
  return duration;
}

async function readPageState(page, url) {
  let title = "";
  let html = "";
  let finalUrl = "";
  try {
    finalUrl = page.url();
  } catch {
    /* closed */
  }
  try {
    title = await page.title();
  } catch {
    /* navigating */
  }
  try {
    html = String(await page.content()).slice(0, 16384);
  } catch {
    /* navigating */
  }
  const cookies = [];
  try {
    const context = typeof page.context === "function" ? page.context() : null;
    if (context && typeof context.cookies === "function") {
      const target = url || finalUrl;
      const list = target && /^https?:/i.test(target) ? await context.cookies([target]) : await context.cookies();
      for (const cookie of list) cookies.push(cookie.name);
    }
  } catch {
    /* cookie store unavailable */
  }
  const classification = classifyPageObservation({ title, htmlSnippet: html, finalUrl });
  return { title, finalUrl, cookies, status: classification.status, indicators: classification.indicators };
}

const INTERSTITIAL_TITLE = /just a moment|attention required|checking your browser|verifying|one more step|please wait|security check/i;

/** True when the visible document is one of the known challenge/interstitial screens. */
export function isChallengeStatus(status) {
  return status === "interstitial" || status === "interstitial_timeout";
}

/**
 * A site can keep loading the Turnstile script on its real pages, which makes the HTML heuristic report an
 * interstitial forever. Once the clearance cookie is there and the title is no longer a challenge title,
 * the page counts as cleared.
 */
export function looksCleared(state) {
  const status = state && state.status;
  if (status === "ok") return true;
  if (!isChallengeStatus(status)) return false;
  return !INTERSTITIAL_TITLE.test((state && state.title) || "");
}

/**
 * Poll until the clearance cookie appears and the page is no longer an interstitial.
 * Observational only: it never clicks anything.
 */
export async function waitForClearance(page, { url, timeoutMs = 60000, pollIntervalMs = POLL_DEFAULT_MS, requireCookie = true } = {}) {
  const startedAt = Date.now();
  let last = { cookies: [], status: "unknown", title: "", finalUrl: "" };
  const deadline = startedAt + timeoutMs;
  let reloads = 0;
  for (;;) {
    last = await readPageState(page, url);
    const hasCookie = last.cookies.includes(CLEARANCE_COOKIE);
    if (hasCookie && isChallengeStatus(last.status) && reloads < 2) {
      // A challenge that has already issued cf_clearance still serves its own interstitial until the next
      // request: reload once or twice instead of waiting for the page to reload itself.
      reloads += 1;
      try {
        await page.goto(url || last.finalUrl, { waitUntil: "domcontentloaded", timeout: Math.max(5000, Math.min(20000, timeoutMs)) });
      } catch {
        /* keep polling */
      }
      continue;
    }
    const challengeGone = looksCleared(last);
    if ((hasCookie || !requireCookie) && challengeGone) {
      return {
        cleared: true,
        reason: !hasCookie
          ? "the interstitial cleared without a cf_clearance cookie"
          : isChallengeStatus(last.status)
            ? "cf_clearance is set and the page is back to the site title"
            : "cf_clearance cookie present and the interstitial is gone",
        waitedMs: Date.now() - startedAt,
        cookieNames: last.cookies.filter(name => /^cf_clearance$|^__cf_bm$/.test(name)),
        status: last.status,
        title: last.title,
        finalUrl: last.finalUrl,
      };
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollIntervalMs, Math.max(50, deadline - Date.now())));
  }
  return {
    cleared: false,
    reason: "timed out waiting for cf_clearance and a non-interstitial page",
    waitedMs: Date.now() - startedAt,
    cookieNames: last.cookies.filter(name => /^cf_clearance$|^__cf_bm$/.test(name)),
    status: last.status,
    title: last.title,
    finalUrl: last.finalUrl,
  };
}

// Challenge-scoped selectors first: a bare input[type="checkbox"] also matches cookie-consent and
// subscribe boxes elsewhere on the interstitial, which must never be clicked before the real widget.
const CHECKBOX_SELECTORS = [
  "#challenge-stage input[type='checkbox']",
  ".cb-lb input[type='checkbox']",
  "label.cb-lb",
  ".cf-turnstile",
  "#turnstile-wrapper",
];
const TURNSTILE_IFRAME_SELECTORS = [
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[title*="Widget"]',
  'iframe[src*="turnstile"]',
];

/**
 * Locate the Turnstile control. A Turnstile checkbox normally lives inside the cross-origin
 * challenges.cloudflare.com iframe, so when only the iframe is visible the click point is derived
 * from its box (checkbox sits at the left, vertically centred).
 */
export async function locateTurnstile(page) {
  if (!page || typeof page.$$ !== "function") throw new TypeError("locateTurnstile requires a Playwright Page");

  for (const selector of CHECKBOX_SELECTORS) {
    let handles = [];
    try {
      handles = await page.$$(selector);
    } catch {
      handles = [];
    }
    for (const handle of handles) {
      let box = null;
      try {
        if ((await handle.isVisible?.()) === false) continue;
        box = await handle.boundingBox();
      } catch {
        box = null;
      }
      if (!box || box.width < 4 || box.height < 4) continue;
      return {
        found: true,
        kind: "checkbox",
        selector,
        box,
        point: { x: box.x + Math.min(14, box.width / 2), y: box.y + box.height / 2 },
      };
    }
  }

  for (const selector of TURNSTILE_IFRAME_SELECTORS) {
    let handles = [];
    try {
      handles = await page.$$(selector);
    } catch {
      handles = [];
    }
    for (const handle of handles) {
      let box = null;
      try {
        box = await handle.boundingBox();
      } catch {
        box = null;
      }
      if (!box || box.width < 30 || box.height < 20) continue;
      // The checkbox sits in the widget's left gutter, roughly vertically centred.
      const insetX = Math.min(30, Math.max(12, box.width * 0.06));
      return {
        found: true,
        kind: "iframe",
        selector,
        box,
        point: { x: box.x + insetX, y: box.y + box.height / 2 },
      };
    }
  }

  return { found: false, kind: null, selector: null, box: null, point: null };
}

/**
 * Move to the Turnstile control, hover, click once, then keep waiting until the challenge resolves
 * or the budget runs out. Returns a step-by-step trace so the doctor can show what happened.
 */
export async function solveTurnstile(page, { url, timeoutMs = 60000, pollIntervalMs = POLL_DEFAULT_MS, requireCookie = true, rng: rngSource } = {}) {
  const rng = createRng(rngSource);
  const steps = [];
  const startedAt = Date.now();
  const located = await locateTurnstile(page);
  if (!located.found) {
    return { attempted: false, clicked: false, cleared: false, steps, waitedMs: 0, located, result: null };
  }
  steps.push({ step: "located", kind: located.kind, selector: located.selector, point: located.point });

  const from = { x: Math.round(20 + rng() * 200), y: Math.round(20 + rng() * 160) };
  const move = await humanMouseMove(page, located.point, { from, rng });
  steps.push({ step: "moved", points: move.points, durationMs: move.durationMs });
  await sleep(Math.round(60 + rng() * 220));

  await humanHoverJitter(page, located.point, { rng });
  steps.push({ step: "hovered" });
  await sleep(Math.round(80 + rng() * 200));

  let clicked = false;
  let pressed = false;
  try {
    await page.mouse.down({ button: "left" });
    pressed = true;
    await sleep(Math.round(55 + rng() * 70));
    await page.mouse.up({ button: "left" });
    pressed = false;
    clicked = true;
    steps.push({ step: "clicked", point: located.point });
  } catch (error) {
    steps.push({ step: "click-failed", error: String(error && error.message ? error.message : error) });
  } finally {
    // Never leave the button held down: a failed up() would keep every later click in drag state.
    if (pressed) {
      try {
        await page.mouse.up({ button: "left" });
      } catch {
        /* best effort */
      }
    }
  }

  const result = await waitForClearance(page, { url, timeoutMs: Math.max(1000, timeoutMs - (Date.now() - startedAt)), pollIntervalMs, requireCookie });
  steps.push({ step: "settled", cleared: result.cleared, reason: result.reason, waitedMs: result.waitedMs });
  return { attempted: true, clicked, cleared: result.cleared, steps, waitedMs: Date.now() - startedAt, located, result };
}
