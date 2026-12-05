// Human-like input and challenge observation.
//
// The geometry and timing helpers are pure so they can be tested without a browser; the interaction
// helpers only use the public Playwright mouse/keyboard/wheel API. Nothing here patches the page or
// guesses at a solution: it moves, scrolls, pauses, watches for the clearance cookie and, when a
// Turnstile checkbox is actually on screen, moves to it and clicks it once.

import { classifyPageObservation } from "./diagnostics.js";
import {
  CLEARANCE_COOKIE,
  FINALIZE_GRACE_MS,
  HANDOFF_IDLE_MS,
  MIN_INTERACTION_DELAY_MS,
  WIDGET_STABLE_MS,
  challengePlatformIdle,
  describeClearance,
  looksLikeChallengeScreen,
  readChallengeState,
} from "./clearance.js";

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

/** Randomised press-and-hold duration (8-15s by default). Pure per rng. */
export function holdDurationMs({ minMs = 8_000, maxMs = 15_000, rng = createRng() } = {}) {
  const low = Math.max(0, Math.min(minMs, maxMs));
  const high = Math.max(low, Math.max(minMs, maxMs));
  return Math.round(low + rng() * (high - low));
}

/**
 * Plan the small pointer moves emitted while a "press & hold" button is down.
 *
 * A real held mouse is never perfectly still: the hand trembles by a pixel or two and the finger/wrist
 * settles in a slow breathing rhythm. A frozen cursor for the whole hold is one of the cheapest automation
 * tells, so this produces a deterministic (per rng) stream of sub-second `pointermove`s whose gaps and
 * radii pulse over a ~4.2s breath. Every offset is capped at `maxDrift` so the pointer stays on the
 * control. Pure: the same rng sequence yields the same plan.
 */
export function microHoldPlan({
  durationMs = 10_000,
  rng = createRng(),
  maxDrift = 2.4,
  minGapMs = 220,
  maxGapMs = 900,
  breathPeriodMs = 4_200,
} = {}) {
  const plan = [];
  const budget = Math.max(0, durationMs);
  const driftCap = Math.max(0, maxDrift);
  const low = Math.max(16, Math.min(minGapMs, maxGapMs));
  const high = Math.max(low, Math.max(minGapMs, maxGapMs));
  let elapsed = 0;
  let phase = rng() * Math.PI * 2;
  while (elapsed < budget && plan.length < 4096) {
    // 0 at the bottom of the breath, 1 at the top: gaps stretch and drift widens at the top.
    const breath = 0.5 + 0.5 * Math.sin(phase);
    const gap = Math.round(low + rng() * (high - low) * (1.15 - breath * 0.6));
    const angle = rng() * Math.PI * 2;
    const radius = Math.min(driftCap, 0.35 + rng() * (0.4 + breath * 1.4));
    plan.push({
      dx: Number((Math.cos(angle) * radius).toFixed(3)),
      dy: Number((Math.sin(angle) * radius).toFixed(3)),
      delayMs: Math.max(16, gap),
    });
    elapsed += Math.max(16, gap);
    phase += (Math.PI * 2 * Math.max(16, gap)) / Math.max(1, breathPeriodMs);
  }
  return plan;
}

/**
 * Press and hold on `point` while streaming biological micro-movement, then release.
 *
 * The move onto the control is the usual Bezier approach; once the button is down, `microHoldPlan` is
 * emitted through `page.mouse.move` (which keeps `buttons: 1`, i.e. a real drag-less hold) until
 * `durationMs` elapses. `sleep`/`now` are injectable so the executor can be asserted with fake timers.
 */
export async function pressAndHoldSustain(page, point, {
  durationMs = 10_000,
  rng: rngSource,
  maxDrift = 2.4,
  minGapMs = 220,
  maxGapMs = 900,
  sleep: sleepFn = sleep,
  now = Date.now,
  approach = humanMouseMove,
  onMove,
} = {}) {
  if (!page || typeof page.mouse !== "object" || typeof page.mouse.move !== "function") {
    throw new TypeError("pressAndHoldSustain requires a Playwright Page");
  }
  const rng = createRng(rngSource);
  const plan = microHoldPlan({ durationMs, rng, maxDrift, minGapMs, maxGapMs });
  await approach(page, { x: point.x, y: point.y }, { rng });
  const startedAt = now();
  await page.mouse.down();
  let moves = 0;
  try {
    for (const step of plan) {
      await page.mouse.move(point.x + step.dx, point.y + step.dy);
      moves += 1;
      if (typeof onMove === "function") onMove(step, moves);
      await sleepFn(step.delayMs);
    }
    const remaining = durationMs - (now() - startedAt);
    if (remaining > 0) await sleepFn(remaining);
  } finally {
    // Never leave the button held down: a failed up() would poison every later click with drag state.
    await page.mouse.up();
  }
  return { durationMs: now() - startedAt, plannedMs: plan.reduce((total, step) => total + step.delayMs, 0), moves };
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
  const cookieList = [];
  try {
    const context = typeof page.context === "function" ? page.context() : null;
    if (context && typeof context.cookies === "function") {
      const target = url || finalUrl;
      const list = target && /^https?:/i.test(target) ? await context.cookies([target]) : await context.cookies();
      for (const cookie of list) {
        cookies.push(cookie.name);
        cookieList.push(cookie);
      }
    }
  } catch {
    /* cookie store unavailable */
  }
  const classification = classifyPageObservation({ title, htmlSnippet: html, finalUrl });
  const effectiveUrl = url || finalUrl;
  return {
    title,
    finalUrl,
    cookies,
    cookieList,
    clearance: describeClearance(cookieList, effectiveUrl),
    status: classification.status,
    indicators: classification.indicators,
  };
}

/** True when the visible document is one of the known challenge/interstitial screens. */
export function isChallengeStatus(status) {
  return status === "interstitial" || status === "interstitial_timeout";
}

/**
 * A site can keep loading the Turnstile script on its real pages, which makes the HTML heuristic report an
 * interstitial forever. Once the clearance cookie is there and the title is no longer a challenge title,
 * the page counts as cleared. `looksLikeChallengeScreen` is shared with the attribution rules so the two can
 * never disagree about what a challenge screen is.
 */
export function looksCleared(state) {
  const status = state && state.status;
  if (status === "ok") return true;
  if (!isChallengeStatus(status)) return false;
  return !looksLikeChallengeScreen((state && state.title) || "");
}

/**
 * Poll until the clearance cookie appears and the page is no longer an interstitial.
 *
 * Observational by default: it never clicks anything. It will make at most `maxHandoffs` (default 1)
 * reloads, and only in the narrow case where the clearance is already present, the challenge platform has
 * finished and gone quiet, and the page has not reloaded itself for `handoffIdleMs`. An early reload is what
 * makes a clearance miss its finalisation: the challenge platform posts its telemetry and reloads the page
 * itself, and a competing navigation cancels that exchange, so the next request is challenged again.
 *
 * `onObservation` receives one record per poll (page state + challenge state), which is how the caller
 * builds the re-challenge attribution.
 */
export async function waitForClearance(page, {
  url,
  timeoutMs = 60000,
  pollIntervalMs = POLL_DEFAULT_MS,
  requireCookie = true,
  maxHandoffs = 1,
  handoffGraceMs = FINALIZE_GRACE_MS,
  handoffIdleMs = HANDOFF_IDLE_MS,
  onObservation,
  response: navigationResponse = null,
} = {}) {
  const startedAt = Date.now();
  let last = { cookies: [], cookieList: [], clearance: describeClearance([], url), status: "unknown", title: "", finalUrl: "" };
  const deadline = startedAt + timeoutMs;
  let handoffs = 0;
  let firstClearanceAt = null;
  let lastSignature = null;
  let lastChangeAt = startedAt;

  const readDocumentResponse = response => {
    if (!response || typeof response.status !== "function") return null;
    let headers = {};
    try {
      headers = response.headers ? response.headers() : {};
    } catch {
      headers = {};
    }
    const lower = {};
    for (const [key, value] of Object.entries(headers || {})) lower[String(key).toLowerCase()] = String(value);
    return {
      status: response.status(),
      cfMitigated: lower["cf-mitigated"] || null,
      cfRay: lower["cf-ray"] || null,
    };
  };
  let lastResponse = readDocumentResponse(navigationResponse);

  const finish = (cleared, reason) => ({
    cleared,
    reason,
    waitedMs: Date.now() - startedAt,
    cookieNames: last.cookies.filter(name => /^cf_clearance$|^__cf_bm$/.test(name)),
    status: last.status,
    title: last.title,
    finalUrl: last.finalUrl,
    clearance: last.clearance,
    handoffs,
    response: lastResponse,
  });

  for (;;) {
    last = await readPageState(page, url);
    const challenging = isChallengeStatus(last.status);
    const hasCookie = last.cookies.includes(CLEARANCE_COOKIE);
    if (hasCookie && firstClearanceAt === null) firstClearanceAt = Date.now();
    const signature = `${last.status}|${last.title}|${last.finalUrl}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      lastChangeAt = Date.now();
    }
    // Only read the challenge page's own state while it is a challenge: the probe is read-only but it
    // costs a round trip on every poll.
    const challenge = challenging ? await readChallengeState(page) : null;
    if (typeof onObservation === "function") {
      try {
        onObservation({
          at: Date.now(),
          url: url || last.finalUrl,
          state: last,
          challenge,
          clearanceAgeMs: firstClearanceAt === null ? null : Date.now() - firstClearanceAt,
          handoffs,
        });
      } catch {
        /* the caller's observer must never break the wait */
      }
    }

    const clearanceGone = looksCleared(last);
    if ((hasCookie || !requireCookie) && clearanceGone) {
      return finish(
        true,
        !hasCookie
          ? "the interstitial cleared without a cf_clearance cookie"
          : challenging
            ? "cf_clearance is set and the page is back to the site title"
            : "cf_clearance cookie present and the interstitial is gone"
      );
    }

    if (Date.now() >= deadline) break;

    // Hand-off only when nothing is happening any more: a live challenge must be left alone so it can
    // finish its own exchange. `challengePlatformIdle` is the real test — the absence of the old
    // `#challenge-running` spinner says nothing, because modern Managed Challenge pages never render it.
    const now = Date.now();
    const idle = now - lastChangeAt >= handoffIdleMs;
    const settledEnough = firstClearanceAt !== null && now - firstClearanceAt >= handoffGraceMs;
    const platformQuiet = challengePlatformIdle(challenge);
    if (
      hasCookie &&
      challenging &&
      handoffs < maxHandoffs &&
      settledEnough &&
      idle &&
      platformQuiet
    ) {
      handoffs += 1;
      try {
        let response = null;
        if (typeof page.reload === "function") {
          response = await page.reload({ waitUntil: "domcontentloaded", timeout: Math.max(5000, Math.min(20000, deadline - now || 5000)) });
        } else {
          response = await page.goto(url || last.finalUrl, { waitUntil: "domcontentloaded", timeout: Math.max(5000, Math.min(20000, deadline - now || 5000)) });
        }
        lastResponse = readDocumentResponse(response) || lastResponse;
      } catch {
        /* keep polling */
      }
      lastChangeAt = Date.now();
      continue;
    }

    await sleep(Math.min(pollIntervalMs, Math.max(50, deadline - Date.now())));
  }
  return finish(false, "timed out waiting for cf_clearance and a non-interstitial page");
}

// Challenge-scoped selectors first: a bare input[type="checkbox"] also matches cookie-consent and
// subscribe boxes elsewhere on the interstitial, which must never be clicked before the real widget.
const CHECKBOX_SELECTORS = [
  "#challenge-stage input[type='checkbox']",
  ".cb-lb input[type='checkbox']",
  "label.cb-lb",
];
// Containers are only clicked when they actually contain the widget; a container alone is not a control.
const WIDGET_CONTAINER_SELECTORS = [
  ".cf-turnstile",
  "#turnstile-wrapper",
];
const TURNSTILE_IFRAME_SELECTORS = [
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[title*="Widget"]',
  'iframe[src*="turnstile"]',
];
// The widget's frame is served from Cloudflare's challenge host. Turnstile mounts it inside a closed
// shadow root, so a light-DOM `iframe` query cannot see it, but `page.frames()` still can.
const TURNSTILE_FRAME_URL = /challenges\.cloudflare\.com|challenge-platform/i;
// Inside the pierced document the widget iframe keeps Cloudflare's fixed id prefix.
const CDP_WIDGET_SELECTOR = 'iframe[id^="cf-chl-widget-"]';

async function firstVisibleBox(page, selectors, { minWidth = 4, minHeight = 4, requireVisible = true } = {}) {
  for (const selector of selectors) {
    let handles = [];
    try {
      handles = await page.$$(selector);
    } catch {
      handles = [];
    }
    for (const handle of handles) {
      let box = null;
      try {
        if (requireVisible && (await handle.isVisible?.()) === false) continue;
        box = await handle.boundingBox();
      } catch {
        box = null;
      }
      if (!box || box.width < minWidth || box.height < minHeight) continue;
      return { selector, box };
    }
  }
  return null;
}

/**
 * Turn a CDP `DOM.getBoxModel` quad into a Playwright-shaped box (viewport CSS pixels).
 * The quad is `[x1, y1, x2, y2, x3, y3, x4, y4]`; the axis-aligned bounds are what a mouse click needs.
 */
function boxFromQuad(quad, model = null) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const height = Math.max(...ys) - y;
  if (![x, y, width, height].every(Number.isFinite)) return null;
  // `model.width`/`height` are the border-box size; prefer them when the quad is degenerate.
  const finalWidth = width >= 1 ? width : Number(model && model.width);
  const finalHeight = height >= 1 ? height : Number(model && model.height);
  if (!(finalWidth >= 4) || !(finalHeight >= 4)) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(finalWidth), height: Math.round(finalHeight) };
}

/**
 * A Turnstile frame found through the Playwright frame tree.
 *
 * Turnstile mounts its iframe inside a **closed** shadow root, so `querySelectorAll('iframe')` returns
 * nothing even though the widget is present and interactive. The frame tree is not affected by that, so
 * every frame whose URL is served by Cloudflare's challenge host is a candidate; its on-screen geometry
 * comes from `frame.frameElement().boundingBox()`. Only widget-sized frames are accepted, which keeps a
 * full-page challenge orchestration frame from being mistaken for the checkbox.
 */
async function locateTurnstileInFrameTree(page) {
  let frames = [];
  try {
    frames = typeof page.frames === "function" ? page.frames() : [];
  } catch {
    frames = [];
  }
  for (const frame of frames) {
    let frameUrl = "";
    try {
      frameUrl = String(typeof frame.url === "function" ? frame.url() : "");
    } catch {
      frameUrl = "";
    }
    if (!TURNSTILE_FRAME_URL.test(frameUrl)) continue;
    let element = null;
    let box = null;
    try {
      element = typeof frame.frameElement === "function" ? await frame.frameElement() : null;
      if (element && typeof element.boundingBox === "function") box = await element.boundingBox();
    } catch {
      box = null;
    } finally {
      try {
        if (element && typeof element.dispose === "function") await element.dispose();
      } catch {
        /* handle already gone */
      }
    }
    if (!box || box.width < 4 || box.height < 4) continue;
    // A checkbox widget is at most ~400x100; a full challenge orchestration frame is viewport-sized.
    if (box.width > 700 || box.height > 220) continue;
    const insetX = Math.min(30, Math.max(12, box.width * 0.06));
    return {
      found: true,
      kind: "iframe",
      interactive: true,
      // No light-DOM node backs this result; the frame URL is the identifying fact.
      selector: null,
      box,
      point: { x: box.x + insetX, y: box.y + box.height / 2 },
      via: "frame-tree",
      frameUrl: frameUrl.slice(0, 200),
    };
  }
  return null;
}

// One CDP session per page, reused across polls. `unavailable` is sticky so an attached browser that
// refuses the session is not retried on every `waitForStableWidget` poll.
const cdpSessions = new WeakMap();

async function cdpSessionFor(page) {
  if (!page || typeof page !== "object") return null;
  const cached = cdpSessions.get(page);
  if (cached) return cached.unavailable ? null : cached.session;
  const entry = { session: null, unavailable: false };
  cdpSessions.set(page, entry);
  try {
    const context = typeof page.context === "function" ? page.context() : null;
    if (!context || typeof context.newCDPSession !== "function") {
      entry.unavailable = true;
      return null;
    }
    const session = await context.newCDPSession(page);
    if (!session || typeof session.send !== "function") {
      entry.unavailable = true;
      return null;
    }
    entry.session = session;
    return session;
  } catch {
    // Attached browsers (`connectOverCDP`) and non-Chromium browsers can refuse this; the frame-tree
    // path still works, so a missing session is reported as "unavailable", never thrown.
    entry.unavailable = true;
    return null;
  }
}

function markCdpUnavailable(page) {
  if (!page || typeof page !== "object") return;
  const entry = cdpSessions.get(page);
  if (entry) {
    entry.unavailable = true;
    entry.session = null;
  } else {
    cdpSessions.set(page, { session: null, unavailable: true });
  }
}

function attributeOf(attributes, name) {
  if (!Array.isArray(attributes)) return null;
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    if (attributes[index] === name) return attributes[index + 1];
  }
  return null;
}

/** Collect every shadow root node in a pierced CDP document tree. */
function collectShadowRootNodeIds(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.shadowRootType === "string" && Number.isFinite(node.nodeId) && node.nodeId > 0) {
    out.push(node.nodeId);
  }
  for (const child of node.children || []) collectShadowRootNodeIds(child, out);
  for (const shadow of node.shadowRoots || []) collectShadowRootNodeIds(shadow, out);
  if (node.contentDocument) collectShadowRootNodeIds(node.contentDocument, out);
  return out;
}

/** Collect `iframe#cf-chl-widget-*` nodes directly from a pierced tree (fallback for querySelectorAll). */
function collectWidgetNodeIds(node, out = []) {
  if (!node || typeof node !== "object") return out;
  const id = attributeOf(node.attributes, "id");
  if (id && /^cf-chl-widget-/.test(id) && Number.isFinite(node.nodeId) && node.nodeId > 0) {
    out.push(node.nodeId);
  }
  for (const child of node.children || []) collectWidgetNodeIds(child, out);
  for (const shadow of node.shadowRoots || []) collectWidgetNodeIds(shadow, out);
  if (node.contentDocument) collectWidgetNodeIds(node.contentDocument, out);
  return out;
}

/**
 * Opt-in secondary discovery through a pierced CDP document.
 *
 * `querySelectorAll('iframe')` cannot see into a closed shadow root, and `page.frames()` does not expose
 * the node either. CDP can: `DOM.getDocument {pierce:true}` returns the shadow roots, `DOM.querySelectorAll`
 * run on each shadow root node finds `iframe#cf-chl-widget-*`, and `DOM.getBoxModel` gives its geometry.
 *
 * This is deliberately best-effort: a browser that refuses a CDP session (or a non-Chromium engine) yields
 * `null` instead of an exception. It is never the only way to find the widget.
 *
 * @returns {Promise<object|null>} the same shape as `locateTurnstile`'s success record, with `via:"cdp-pierce"`.
 */
export async function locateTurnstileViaCdpPierce(page) {
  const session = await cdpSessionFor(page);
  if (!session) return null;
  let documentTree = null;
  try {
    documentTree = await session.send("DOM.getDocument", { depth: -1, pierce: true });
  } catch {
    markCdpUnavailable(page);
    return null;
  }
  const root = documentTree && documentTree.root;
  if (!root) return null;

  const nodeIds = [];
  const remember = nodeId => {
    if (Number.isFinite(nodeId) && nodeId > 0 && !nodeIds.includes(nodeId)) nodeIds.push(nodeId);
  };
  for (const shadowRootId of collectShadowRootNodeIds(root)) {
    try {
      const result = await session.send("DOM.querySelectorAll", { nodeId: shadowRootId, selector: CDP_WIDGET_SELECTOR });
      for (const nodeId of (result && result.nodeIds) || []) remember(nodeId);
    } catch {
      /* this shadow root has no widget; try the next one */
    }
  }
  // Belt and braces: the pierced tree already carries the widget node, so use it if querySelectorAll failed.
  if (!nodeIds.length) for (const nodeId of collectWidgetNodeIds(root)) remember(nodeId);

  for (const nodeId of nodeIds) {
    let model = null;
    try {
      const boxModel = await session.send("DOM.getBoxModel", { nodeId });
      model = boxModel && boxModel.model;
    } catch {
      model = null;
    }
    const box = boxFromQuad(model && model.content, model) || (model ? boxFromQuad(unflatten(model), model) : null);
    if (!box) continue;
    const insetX = Math.min(30, Math.max(12, box.width * 0.06));
    return {
      found: true,
      kind: "iframe",
      interactive: true,
      selector: null,
      box,
      point: { x: box.x + insetX, y: box.y + box.height / 2 },
      via: "cdp-pierce",
      nodeId,
    };
  }
  return null;
}

/** Some CDP builds report the quad as four {x,y} corner objects instead of a flat array. */
function unflatten(model) {
  const quad = model && model.content;
  if (!Array.isArray(quad) || !quad.length || typeof quad[0] !== "object") return null;
  const flat = [];
  for (const corner of quad) {
    flat.push(corner.x, corner.y);
  }
  return flat.length >= 8 ? flat : null;
}

/**
 * Locate the Turnstile control.
 *
 * `interactive` means "this is something a person can click": a real checkbox, or the widget iframe whose
 * left gutter holds the checkbox. A bare widget *container* (`.cf-turnstile` / `#turnstile-wrapper`) is
 * reported as `kind: "container"` / `interactive: false` — during the non-interactive "Performing security
 * verification" stage that container is on screen but there is nothing to click, and clicking it is exactly
 * the blind interaction that cancels the challenge's own verification.
 *
 * Discovery order (the first hit wins):
 *   1. `light-dom`   — the cheap `querySelectorAll` path that works on ordinary pages.
 *   2. `frame-tree`  — `page.frames()` frames served by `challenges.cloudflare.com`, geometry from
 *                      `frame.frameElement().boundingBox()`. This is what sees a widget mounted in a
 *                      **closed** shadow root, where the light DOM is empty.
 *   3. `cdp-pierce`  — opt-out-able (`{ cdpPierce: false }`) CDP `DOM.getDocument {pierce:true}` walk of
 *                      closed shadow roots. Never throws; a browser without CDP simply skips it.
 *
 * The returned record keeps every field it had before and adds `via`
 * (`"light-dom" | "frame-tree" | "cdp-pierce"`, or `null` when nothing was found).
 */
export async function locateTurnstile(page, { cdpPierce = true } = {}) {
  if (!page || typeof page.$$ !== "function") throw new TypeError("locateTurnstile requires a Playwright Page");

  const checkbox = await firstVisibleBox(page, CHECKBOX_SELECTORS);
  if (checkbox) {
    return {
      found: true,
      kind: "checkbox",
      interactive: true,
      selector: checkbox.selector,
      box: checkbox.box,
      point: { x: checkbox.box.x + Math.min(14, checkbox.box.width / 2), y: checkbox.box.y + checkbox.box.height / 2 },
      via: "light-dom",
    };
  }

  // The widget iframe's left gutter holds the checkbox, so an iframe is a clickable control.
  const iframe = await firstVisibleBox(page, TURNSTILE_IFRAME_SELECTORS, { minWidth: 30, minHeight: 20, requireVisible: false });
  if (iframe) {
    const insetX = Math.min(30, Math.max(12, iframe.box.width * 0.06));
    return {
      found: true,
      kind: "iframe",
      interactive: true,
      selector: iframe.selector,
      box: iframe.box,
      point: { x: iframe.box.x + insetX, y: iframe.box.y + iframe.box.height / 2 },
      via: "light-dom",
    };
  }

  // A bare container is on screen during the non-interactive stage. Remember it, but prefer a real control
  // discovered by the frame tree or CDP, because the widget may be mounted in a closed shadow root.
  const container = await firstVisibleBox(page, WIDGET_CONTAINER_SELECTORS, { minWidth: 20, minHeight: 12, requireVisible: false });

  const viaFrameTree = await locateTurnstileInFrameTree(page);
  if (viaFrameTree) return viaFrameTree;

  if (cdpPierce) {
    const viaCdp = await locateTurnstileViaCdpPierce(page);
    if (viaCdp) return viaCdp;
  }

  // Never click a bare container: it may be wrapping a widget that is still verifying itself.
  if (container) {
    return {
      found: true,
      kind: "container",
      interactive: false,
      selector: container.selector,
      box: container.box,
      point: null,
      reason: "the Turnstile container is on screen but holds no checkbox or widget iframe yet",
      via: "light-dom",
    };
  }

  return { found: false, kind: null, interactive: false, selector: null, box: null, point: null, via: null };
}

function sameWidget(left, right) {
  if (!left || !right) return false;
  if (left.selector !== right.selector || left.kind !== right.kind) return false;
  if (!left.box || !right.box) return false;
  return (
    Math.abs(left.box.x - right.box.x) <= 2 &&
    Math.abs(left.box.y - right.box.y) <= 2 &&
    Math.abs(left.box.width - right.box.width) <= 2 &&
    Math.abs(left.box.height - right.box.height) <= 2
  );
}

/**
 * Wait until a *clickable* control has held the same position for `stableMs`.
 *
 * Clicking a control while the widget is still animating in, or while the page has not yet focused the
 * challenge, produces an interaction the challenge platform discards; waiting for a stable box is what makes
 * the click count. Returns `{ located, waitedMs, stable }`.
 */
export async function waitForStableWidget(page, {
  timeoutMs = 8000,
  pollIntervalMs = 120,
  stableMs = WIDGET_STABLE_MS,
  minDelayMs = MIN_INTERACTION_DELAY_MS,
} = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let candidate = null;
  let stableSince = null;
  let lastLocated = null;
  for (;;) {
    const located = await locateTurnstile(page);
    lastLocated = located;
    if (located.found && located.interactive) {
      if (candidate && sameWidget(candidate, located)) {
        if (stableSince === null) stableSince = Date.now();
      } else {
        candidate = located;
        stableSince = Date.now();
      }
      const now = Date.now();
      if (stableSince !== null && now - stableSince >= stableMs && now - startedAt >= minDelayMs) {
        return { located, waitedMs: now - startedAt, stable: true };
      }
    } else {
      candidate = null;
      stableSince = null;
    }
    if (Date.now() >= deadline) {
      return { located: lastLocated, waitedMs: Date.now() - startedAt, stable: false };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(30, deadline - Date.now())));
  }
}

/**
 * Move to the Turnstile control, hover, click once, then keep waiting until the challenge resolves
 * or the budget runs out. Returns a step-by-step trace so the doctor can show what happened.
 *
 * Guarded on purpose:
 *   - it waits for a real, stable control instead of clicking whatever is in the challenge area, so the
 *     non-interactive "Performing security verification" stage is never clicked;
 *   - it does not click at all once cf_clearance exists, because the challenge is already finishing and a
 *     click then re-arms it;
 *   - after the click it only observes (plus at most one quiet hand-off reload), never a retry loop.
 */
export async function solveTurnstile(page, {
  url,
  timeoutMs = 60000,
  pollIntervalMs = POLL_DEFAULT_MS,
  requireCookie = true,
  rng: rngSource,
  onObservation,
  challengeAgeMs = 0,
  maxHandoffs = 1,
  handoffGraceMs,
} = {}) {
  const rng = createRng(rngSource);
  const steps = [];
  const startedAt = Date.now();
  const budget = Math.max(1000, timeoutMs);
  const handoffOptions = {
    ...(Number.isFinite(maxHandoffs) ? { maxHandoffs } : {}),
    ...(Number.isFinite(handoffGraceMs) ? { handoffGraceMs } : {}),
  };
  const stableWaitMs = Math.min(8000, Math.max(2000, Math.round(budget / 6)));
  const ready = await waitForStableWidget(page, {
    timeoutMs: stableWaitMs,
    pollIntervalMs: Math.max(60, Math.min(pollIntervalMs, 200)),
  });
  const located = ready.located;
  if (!located || !located.found) {
    // No control on screen does not mean "nothing to do": an auto-resolving Managed Challenge
    // ("Performing security verification") never renders a checkbox, and it still issues cf_clearance.
    // Keep observing passively for the rest of the budget instead of returning immediately, which would
    // abandon the challenge halfway through its own verification.
    steps.push({ step: "not-found", waitedMs: ready.waitedMs });
    const result = await waitForClearance(page, {
      url,
      timeoutMs: Math.max(1000, budget - (Date.now() - startedAt)),
      pollIntervalMs,
      requireCookie,
      onObservation,
      ...handoffOptions,
    });
    steps.push({ step: "settled", cleared: result.cleared, reason: result.reason, waitedMs: result.waitedMs, handoffs: result.handoffs });
    return { attempted: false, clicked: false, cleared: result.cleared, steps, waitedMs: Date.now() - startedAt, located: located || { found: false }, result };
  }
  if (!located.interactive) {
    steps.push({ step: "not-interactive", kind: located.kind, selector: located.selector, waitedMs: ready.waitedMs });
    const result = await waitForClearance(page, {
      url,
      timeoutMs: Math.max(1000, budget - (Date.now() - startedAt)),
      pollIntervalMs,
      requireCookie,
      onObservation,
      ...handoffOptions,
    });
    steps.push({ step: "settled", cleared: result.cleared, reason: result.reason, waitedMs: result.waitedMs, handoffs: result.handoffs });
    return { attempted: false, clicked: false, cleared: result.cleared, steps, waitedMs: Date.now() - startedAt, located, result };
  }

  // Never click once clearance exists: the platform is finalising and a click re-arms the widget.
  const state = await readPageState(page, url);
  if (state.clearance?.present) {
    steps.push({ step: "skipped-click", reason: "cf_clearance already present; letting the challenge finalise" });
    const result = await waitForClearance(page, {
      url,
      timeoutMs: Math.max(1000, budget - (Date.now() - startedAt)),
      pollIntervalMs,
      requireCookie,
      onObservation,
      ...handoffOptions,
    });
    steps.push({ step: "settled", cleared: result.cleared, reason: result.reason, waitedMs: result.waitedMs, handoffs: result.handoffs });
    return { attempted: false, clicked: false, cleared: result.cleared, steps, waitedMs: Date.now() - startedAt, located, result };
  }

  steps.push({ step: "located", kind: located.kind, selector: located.selector, point: located.point, via: located.via, stable: ready.stable, waitedMs: ready.waitedMs });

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
  // How long the challenge had been on screen when the click landed; the attribution uses it to tell a
  // natural hand-off from an interaction fired at a challenge that had not even rendered its widget.
  const clickDelayMs = clicked ? Math.max(0, Math.round(challengeAgeMs + (Date.now() - startedAt))) : null;

  const result = await waitForClearance(page, {
    url,
    timeoutMs: Math.max(1000, budget - (Date.now() - startedAt)),
    pollIntervalMs,
    requireCookie,
    onObservation,
    ...handoffOptions,
  });
  steps.push({ step: "settled", cleared: result.cleared, reason: result.reason, waitedMs: result.waitedMs, handoffs: result.handoffs });
  return { attempted: true, clicked, clickDelayMs, cleared: result.cleared, steps, waitedMs: Date.now() - startedAt, located, result };
}
