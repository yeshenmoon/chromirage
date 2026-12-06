// Cross-shield settlement: wait out (and, where it is safe, interact with) non-Cloudflare bot challenges.
//
// Cloudflare is handled by `behavior.waitForClearance`, which knows about Turnstile and the clearance
// cookie. The other vendors present differently:
//
//   DataDome     - a `captcha-delivery.com` iframe, a slider puzzle, or an interstitial that clears itself
//   PerimeterX   - a "Press & Hold to confirm you are a human" button, or a `px-captcha` slider
//   Imperva      - a `_Incapsula_Resource` reload loop that clears after its JS runs
//   Kasada       - a script-driven challenge that clears after POSTing telemetry
//
// The common shape is that the page proves itself on its own within a few seconds, so the right default is
// to wait and re-observe, not to interact. Interaction is only attempted for shields that show a control,
// and always through user-like pointer movement. Pointer entropy matters to Cloudflare's risk score, so a
// live Managed Challenge also gets continuous, harmless mouse movement while it is being waited out.
//
// Observational: `settleShield` never navigates away. It gives up when the page stops changing so the caller
// gets a real verdict instead of spinning.

import { classifyShield } from "./shields.js";
import { createRng, holdDurationMs, humanHoverJitter, humanMouseMove, humanPause, humanScroll, locateTurnstile, pressAndHoldSustain } from "./behavior.js";

export const DEFAULT_SHIELD_TIMEOUT_MS = 25_000;
export const DEFAULT_SHIELD_POLL_MS = 1_000;

/** Read the page the way the classifier does: real visible text, plus the request status if known. */
export async function readShieldObservation(page, { status = null } = {}) {
  let snapshot = { title: "", text: "", html: "", url: "" };
  try {
    snapshot = await page.evaluate(() => ({
      title: document.title || "",
      text: (document.body && document.body.innerText) || "",
      html: document.documentElement ? document.documentElement.outerHTML.slice(0, 120_000) : "",
      url: String(location.href),
    }));
  } catch {
    /* detached frame */
  }
  let cookies = [];
  try {
    cookies = (await page.context().cookies()).map(cookie => cookie.name);
  } catch {
    /* no jar */
  }
  const verdict = classifyShield({
    url: snapshot.url,
    title: snapshot.title,
    text: snapshot.text,
    html: snapshot.html,
    status,
    cookies,
  });
  return { verdict, snapshot, cookies };
}

/**
 * Find a press-and-hold control. Runs in the page. Returns a viewport point, or null when no control can be
 * located.
 *
 * PerimeterX is not consistent about which node carries the control: some sites render a visible
 * `#px-captcha` with an iframe inside it, some keep the iframe `display:none` and paint the button in a
 * wrapper, and some only expose an `aria-label="Press & Hold"` element. A non-zero box is clickable even
 * when the node itself is not "visible" (the pixels come from a child or a sibling), so that is the last
 * resort instead of giving up.
 */
function findPressAndHoldTarget() {
  // `getBoundingClientRect()` is NOT guaranteed to return a box on this page: at least one node returns
  // `undefined` from it, which threw `TypeError ... reading 'width'` inside `visible()` and aborted the
  // whole search. Treat a missing box as "not laid out" instead of throwing, so one exotic node cannot
  // take the entire control search down with it.
  const rectOf = element => {
    if (!element || typeof element.getBoundingClientRect !== "function") return null;
    const rect = element.getBoundingClientRect();
    return rect && typeof rect === "object" ? rect : null;
  };
  const boxOf = element => {
    const rect = rectOf(element);
    if (!rect) return null;
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom };
  };
  const clickableBox = box => Boolean(box) && box.width >= 20 && box.height >= 10;
  const visible = element => {
    if (!element) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = rectOf(element);
    return Boolean(rect) && rect.width >= 20 && rect.height >= 10;
  };
  const pointOf = element => {
    const rect = rectOf(element) || { x: 0, y: 0, width: 0, height: 0 };
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };
  const fromBox = (box, label, extra = {}) => ({
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
    label,
    ...extra,
  });
  // 1. The dedicated hold surface.
  // Measured on the real page: `elementFromPoint` at the centre of the hold surface returns
  // `DIV#px-captcha` itself, so that exact id IS the control. Everything else matching `*px-captcha*`
  // is either the outer `.px-captcha-container` (its centre lands on `.px-captcha-message`) or pure
  // decoration such as `img.px-captcha-logo` — pressing either does nothing (`_px3` never changes).
  // Prefer the exact id before any class-based guessing.
  const isDecorNode = node => {
    if (!node) return true;
    const tag = String(node.tagName || "").toLowerCase();
    if (tag === "img" || tag === "svg" || tag === "picture" || tag === "canvas") return true;
    return /refid|message|logo/i.test(`${String(node.className || "")} ${String(node.id || "")}`);
  };
  const exact = document.getElementById("px-captcha");
  if (exact) {
    const rect = rectOf(exact);
    if (rect && rect.width >= 120 && rect.height >= 40) {
      return { ...pointOf(exact), label: "px-captcha", iframe: false };
    }
  }
  const dedicated = Array.from(
    document.querySelectorAll(
      "#px-captcha, [id*='px-captcha'], [class~='px-captcha'], [class^='px-captcha-'], [class*='px-captcha']"
    )
  );
  const holdCandidates = [];
  for (const host of dedicated) {
    if (isDecorNode(host)) continue;
    for (const node of [host, host.querySelector("iframe")]) {
      const rect = rectOf(node);
      // A real control is a substantial surface; the ~20x20 placeholder iframe is not.
      if (!rect || rect.width < 120 || rect.height < 40) continue;
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!hit || isDecorNode(hit)) continue;
      holdCandidates.push({ node, area: rect.width * rect.height, iframe: node !== host });
    }
  }
  if (holdCandidates.length > 0) {
    holdCandidates.sort((a, b) => a.area - b.area);
    const best = holdCandidates[0];
    return {
      ...pointOf(best.node),
      label: String(best.node.className || best.node.id || "px-captcha").slice(0, 40),
      iframe: best.iframe,
    };
  }
  // 1b. A non-zero box on the dedicated host is still a clickable target even when it reads as hidden.
  for (const host of dedicated) {
    if (/refid|message/i.test(String(host.className || ""))) continue;
    const box = boxOf(host);
    if (clickableBox(box)) {
      return fromBox(box, "px-captcha-box", { iframe: false, forced: true });
    }
  }

  // 2. Explicit wrappers / aria labels that carry the button in layouts without `#px-captcha`.
  const wrappers = Array.from(
    document.querySelectorAll(
      "[id*='px-captcha-wrapper'], [class*='px-captcha-wrapper'], [aria-label*='press & hold' i], [aria-label*='press and hold' i]"
    )
  );
  for (const node of wrappers) {
    if (visible(node)) return { ...pointOf(node), label: "px-captcha-wrapper", iframe: false };
  }
  for (const node of wrappers) {
    const box = boxOf(node);
    if (clickableBox(box)) return fromBox(box, "px-captcha-wrapper-box", { iframe: false, forced: true });
  }

  // 3. Any element whose own words say "press & hold" (or a bare "Hold" in a large hit area).
  const wantsHold = /press\s*(and|&)\s*hold/i;
  const bareHold = /^\s*(press\s*(and|&)\s*)?hold(\s+to\s+confirm)?\s*$/i;
  const candidates = [];
  for (const node of Array.from(document.querySelectorAll("div, button, [role=button], input[type=button], span"))) {
    const cls = String(node.className || "");
    if (/refid|message/i.test(cls)) continue;
    const text = String(node.textContent || "").trim();
    const label = String(node.getAttribute("aria-label") || "");
    const matches = wantsHold.test(`${text} ${label}`) || (bareHold.test(text) && text.length <= 40);
    if (!matches) continue;
    if (!visible(node)) continue;
    const rect = node.getBoundingClientRect();
    candidates.push({ ...pointOf(node), area: rect.width * rect.height, label: cls.slice(0, 40), width: rect.width, height: rect.height });
  }
  candidates.sort((a, b) => a.area - b.area);
  if (candidates.length) {
    const { x, y, label } = candidates[0];
    return { x, y, label, iframe: false };
  }

  // 4. A large "Hold" hit area that is not itself the wording (icon-only buttons).
  for (const node of Array.from(document.querySelectorAll("button, div, [role=button]"))) {
    const text = String(node.textContent || "").trim();
    if (!bareHold.test(text)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 40) continue;
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, label: "hold-hit-area", iframe: false };
  }

  // 5. Any captcha-ish iframe as the last resort.
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    if (!/captcha|px-captcha|pxchk|captcha-delivery/i.test(`${frame.src} ${frame.className} ${frame.id}`)) continue;
    if (visible(frame)) return { ...pointOf(frame), label: "captcha-frame", iframe: true };
  }
  return null;
}

/**
 * Find a PerimeterX slider handle and the track it runs along. Runs in the page.
 * Returns `{ from, to, track, label }` or null.
 */
function findPxDragTarget() {
  const visible = element => {
    if (!element) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = element.getBoundingClientRect();
    return rect.width >= 12 && rect.height >= 12;
  };
  const hosts = Array.from(
    document.querySelectorAll("#px-captcha, [id*='px-captcha'], [class*='px-captcha'], [aria-label*='press & hold' i]")
  );
  const handles = [
    "[class*='slider']",
    "[class*='handle']",
    "[class*='knob']",
    "[class*='drag']",
    "input[type='range']",
    "[role='slider']",
  ];
  for (const host of hosts) {
    const hostRect = host.getBoundingClientRect();
    if (hostRect.width < 60 || hostRect.height < 15) continue;
    for (const selector of handles) {
      for (const handle of Array.from(host.querySelectorAll(selector))) {
        if (!visible(handle)) continue;
        const h = handle.getBoundingClientRect();
        if (h.width >= hostRect.width * 0.9) continue; // the track itself, not the handle
        return {
          from: { x: h.x + h.width / 2, y: h.y + h.height / 2 },
          to: { x: hostRect.right - h.width / 2 - 2, y: h.y + h.height / 2 },
          track: { x: hostRect.x, y: hostRect.y, width: hostRect.width, height: hostRect.height },
          handle: { width: h.width, height: h.height },
          label: "px-slider",
        };
      }
    }
  }
  // A standalone slider next to the host (some PX layouts split them).
  for (const selector of ["[class*='px-slider']", "[id*='px-slider']", "[class*='slider-handle']"]) {
    const handle = document.querySelector(selector);
    if (!visible(handle)) continue;
    const h = handle.getBoundingClientRect();
    const parent = handle.parentElement;
    const track = parent ? parent.getBoundingClientRect() : h;
    if (track.width <= h.width) continue;
    return {
      from: { x: h.x + h.width / 2, y: h.y + h.height / 2 },
      to: { x: track.right - h.width / 2 - 2, y: h.y + h.height / 2 },
      track: { x: track.x, y: track.y, width: track.width, height: track.height },
      handle: { width: h.width, height: h.height },
      label: "px-slider-standalone",
    };
  }
  return null;
}

/**
 * Find the DataDome slider puzzle. Runs in the page.
 *
 * The puzzle lives inside a cross-origin `captcha-delivery.com` iframe, so its interior cannot be measured:
 * the iframe's box is the track and the handle is assumed at its left edge (the DataDome layout always puts
 * the grabber there). Returns `{ from, to, track, label }` or null.
 */
function findDataDomeDragTarget() {
  const isPuzzleFrame = element =>
    /captcha-delivery|captcha_delivery/i.test(
      `${element.src || ""} ${element.id || ""} ${String(element.className || "")}`
    );
  let host = document.querySelector("#captcha__puzzle, [id*='captcha__puzzle'], [class*='captcha__puzzle']");
  if (!host) {
    for (const frame of Array.from(document.querySelectorAll("iframe"))) {
      if (isPuzzleFrame(frame)) {
        host = frame;
        break;
      }
    }
  }
  if (!host) {
    host = document.querySelector(
      "[class*='slider'], [id*='slider'], [class*='puzzle'], [id*='puzzle'], [class*='captcha-delivery']"
    );
  }
  if (!host) return null;
  const rect = host.getBoundingClientRect();
  if (rect.width < 80 || rect.height < 18) return null;
  const handleWidth = Math.min(56, Math.max(24, rect.height * 0.9));
  const midY = rect.y + rect.height / 2;
  return {
    from: { x: rect.x + handleWidth / 2 + 2, y: midY },
    to: { x: rect.x + rect.width - handleWidth / 2 - 4, y: midY },
    track: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    handle: { width: handleWidth, height: rect.height },
    label: "datadome-slider",
  };
}

/**
 * Locate a Turnstile control in the main document. Runs in the page.
 *
 * Preference: a real checkbox (or its label), then the widget iframe (click ~30px in from its left edge,
 * where the checkbox sits), then the challenge container itself. The container is only a fallback so a
 * non-interactive "Performing security verification" stage is not blindly clicked when a widget exists.
 */
function findTurnstileTarget() {
  const visible = element => {
    if (!element) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = element.getBoundingClientRect();
    return rect.width >= 8 && rect.height >= 8;
  };
  const insideConsent = element => {
    let node = element;
    for (let depth = 0; node && depth < 6; depth++) {
      const blob = `${node.id || ""} ${String(node.className || "")}`;
      if (/cookie|consent|subscribe|newsletter|gdpr|privacy/i.test(blob)) return true;
      node = node.parentElement;
    }
    return false;
  };

  const checkboxSelectors = [
    "#challenge-stage input[type='checkbox']",
    ".cb-lb input[type='checkbox']",
    "label.cb-lb",
    "#cf-challenge-running input[type='checkbox']",
    "div[role='checkbox']",
    "input[type='checkbox']",
  ];
  for (const selector of checkboxSelectors) {
    for (const node of Array.from(document.querySelectorAll(selector))) {
      if (!visible(node)) continue;
      if (insideConsent(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width > 220 || rect.height > 90) continue;
      return {
        x: rect.x + Math.min(14, rect.width / 2),
        y: rect.y + rect.height / 2,
        label: selector,
        iframe: false,
        checkbox: true,
      };
    }
  }

  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    if (!/challenges\.cloudflare\.com|turnstile|cf-challenge/i.test(`${frame.src} ${frame.id} ${frame.title}`)) {
      continue;
    }
    const rect = frame.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 16) continue;
    // The checkbox sits near the left edge of the widget; 30px in is the centre of the box.
    return {
      x: rect.x + Math.min(30, rect.width / 2),
      y: rect.y + rect.height / 2,
      label: "challenge-iframe",
      iframe: true,
    };
  }

  const container = document.querySelector(
    "#challenge-stage, #cf-challenge-running, #challenge-running, .cf-turnstile, #turnstile-wrapper"
  );
  if (container) {
    const rect = container.getBoundingClientRect();
    if (rect.width >= 20 && rect.height >= 15) {
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, label: "challenge-stage", iframe: false };
    }
  }
  return null;
}

/**
 * Perform a user-like press-and-hold at `point`. PerimeterX releases on pointer-down plus a sustained hold,
 * so the hold duration is the signal and the preceding move is what makes the press look human.
 *
 * This delegates to `pressAndHoldSustain` — the 8-15s hold with a breathing micro-drift stream — which
 * is what a human actually does. A short static press is its own bot signal: measured on the real
 * widget, the target is correct and both the press and the telemetry reach PerimeterX (collector POSTs
 * return 200), yet `_px3` never changes when the hold is only ~1.2s and perfectly still.
 */
export async function pressAndHold(page, point, { holdMs = null, rng = createRng() } = {}) {
  // #region agent log
  const dbgPress = (stage, d) => {
    fetch("http://127.0.0.1:7431/ingest/ec018c0a-aa2b-467c-a56a-eda3b923d2f3", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "ba69ac" },
      body: JSON.stringify({ sessionId: "ba69ac", runId: "press-exec", hypothesisId: "N", location: "shield-wait.js:pressAndHold", message: stage, data: d, timestamp: Date.now() }),
    }).catch(() => {});
  };
  // #endregion
  const durationMs = Number.isFinite(holdMs) && holdMs > 0 ? holdMs : holdDurationMs({ rng: createRng(rng) });
  const result = await pressAndHoldSustain(page, point, { durationMs, rng });
  // #region agent log
  dbgPress("sustained hold complete", {
    durationMs: result.durationMs,
    moves: result.moves,
    x: Math.round(point.x),
    y: Math.round(point.y),
  });
  // #endregion
  return result;
}

/** Move to `point`, hover-correct, and click once. */
export async function clickPoint(page, point, { rng: rngSource } = {}) {
  const rng = createRng(rngSource);
  await humanMouseMove(page, { x: point.x, y: point.y }, { rng });
  await humanHoverJitter(page, { x: point.x, y: point.y }, { rng });
  await humanPause(rng, { minMs: 50, maxMs: 140 });
  await page.mouse.down();
  await humanPause(rng, { minMs: 35, maxMs: 90 });
  await page.mouse.up();
}

/**
 * Points for a human-like slider drag: eased horizontal travel (fast start, slow finish) with a couple of
 * pixels of vertical jitter so the trace is not a perfect line. Pure: same rng -> same path.
 */
export function sliderDragPath(from, to, { steps = 10, rng = createRng() } = {}) {
  if (!from || !to) throw new TypeError("sliderDragPath requires from and to points");
  const count = Math.max(2, Math.min(24, Math.round(steps)));
  const points = [];
  for (let index = 1; index <= count; index++) {
    const t = index / count;
    // Ease-out: cover most of the track early, then settle — the shape of a real slide.
    const eased = 1 - Math.pow(1 - t, 2.2);
    points.push({
      x: from.x + (to.x - from.x) * eased,
      y: from.y + (to.y - from.y) * eased + (rng() - 0.5) * 2.2,
      t,
    });
  }
  return points;
}

/** Drag from `from` to `to` with `sliderDragPath`; down, move, release. */
export async function dragSlider(page, { from, to }, { rng: rngSource, steps = 10 } = {}) {
  const rng = createRng(rngSource);
  await humanMouseMove(page, { x: from.x, y: from.y }, { rng });
  await humanPause(rng, { minMs: 70, maxMs: 180 });
  await page.mouse.down();
  await humanPause(rng, { minMs: 60, maxMs: 140 });
  for (const point of sliderDragPath(from, to, { steps, rng })) {
    await page.mouse.move(point.x, point.y);
    await sleep(10 + Math.round(rng() * 22));
  }
  await humanPause(rng, { minMs: 90, maxMs: 220 });
  await page.mouse.up();
}

/** A scatter of pointer positions across the viewport; pure so it can be asserted without a browser. */
export function entropyPlan({ width = 1280, height = 800, count = 10, rng = createRng() } = {}) {
  const points = [];
  for (let index = 0; index < Math.max(1, count); index++) {
    points.push({
      x: Math.round(width * (0.08 + rng() * 0.84)),
      y: Math.round(height * (0.08 + rng() * 0.84)),
      delayMs: Math.round(40 + rng() * 130),
    });
  }
  return points;
}

/**
 * Move the pointer around the viewport for up to `durationMs`. Cloudflare scores pointer entropy, and a
 * Managed Challenge that is merely watched looks less human than one that is watched by a moving cursor.
 */
export async function mouseEntropy(page, { rng: rngSource, durationMs = 1_200, count = 8, viewport = null } = {}) {
  if (!page || typeof page.mouse !== "object" || typeof page.mouse.move !== "function") return [];
  const rng = createRng(rngSource);
  let box = viewport;
  if (!box && typeof page.viewportSize === "function") {
    try {
      box = await page.viewportSize();
    } catch {
      box = null;
    }
  }
  if (!box || !box.width || !box.height) box = { width: 1280, height: 800 };
  const plan = entropyPlan({ width: box.width, height: box.height, count, rng });
  const startedAt = Date.now();
  const trace = [];
  for (const point of plan) {
    if (Date.now() - startedAt > durationMs) break;
    try {
      await page.mouse.move(point.x, point.y);
    } catch {
      break;
    }
    trace.push(point);
    await sleep(point.delayMs);
  }
  return trace;
}

/** `html` markers that mean a slider puzzle is on the page (DataDome / PerimeterX). */
function hasSliderMarker(html) {
  return /captcha__puzzle|captcha-delivery|class=["'][^"']*\bslider|id=["'][^"']*slider|\bpuzzle\b/i.test(String(html || ""));
}

/**
 * Actions worth trying for a given shield. An empty list means "waiting is the only lever".
 *
 * `html` is the observed document markup; it is only used to decide whether a vendor that can render either
 * a hold button or a slider puzzle is currently showing the slider. The plan is ordered: the first entry is
 * tried before the second, and an action that finds nothing is a harmless no-op.
 */
export function actionsForShield(verdict, { html = "" } = {}) {
  if (!verdict || verdict.kind !== "challenge") return [];
  switch (verdict.vendor) {
    case "cloudflare":
      return ["click", "nudge"];
    case "perimeterx":
      return ["hold", "drag"];
    case "datadome":
      return hasSliderMarker(html) ? ["drag", "scroll"] : ["scroll"];
    case "imperva":
      return ["scroll"];
    default:
      return ["nudge"];
  }
}

/**
 * Wait for a shield to clear, interacting only when the vendor shows a control.
 *
 * Returns `{ cleared, verdict, waitedMs, actions, reason, via }`. `cleared` means a later observation no
 * longer looks like a challenge or block. It stops early on a hard block (nothing to wait for) and once the
 * page has gone `stallMs * 2` without changing, so a stubborn page returns promptly with a clear verdict.
 * `via` is the discovery source that found the widget for the interaction that was actually attempted
 * (`"light-dom" | "frame-tree" | "cdp-pierce"`), or `null` when no control was needed/found. It is the
 * honest record of *how* the widget was located: on a Cloudflare page whose widget lives in a closed
 * shadow root, `"frame-tree"` is the expected value where the light DOM finds nothing.
 */
export async function settleShield(page, {
  status = null,
  timeoutMs = DEFAULT_SHIELD_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_SHIELD_POLL_MS,
  stallMs = 8_000,
  actionDelayMs = 2_500,
  maxActions = 2,
  rng = createRng(),
  onObservation,
} = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const performed = [];
  // Discovery source of the control that was actually used. Reported so a later run says which path found
  // the widget instead of re-deriving "nothing was there".
  let discoveryVia = null;
  let last = await readShieldObservation(page, { status });
  let lastSignature = signatureOf(last.verdict);
  let lastChangeAt = startedAt;
  const report = phase => onObservation && onObservation({ phase, ...last });

  report("initial");

  // Cloudflare weights pointer activity: seed the risk score with movement before and during the wait.
  const wantsEntropy = () => last.verdict.vendor === "cloudflare" && last.verdict.kind === "challenge";
  if (wantsEntropy()) {
    await mouseEntropy(page, { rng, durationMs: 1_400, count: 10 }).catch(() => {});
  }

  while (Date.now() < deadline) {
    if (last.verdict.kind === "ok") {
      return result(true, "ok");
    }
    if (last.verdict.kind === "block" && last.verdict.retryable === false) {
      return result(false, "hard-block");
    }

    // Let the page try to clear itself first; only touch it after it has had a fair chance and only for a
    // shield that actually renders a control.
    if (performed.length < maxActions && Date.now() - startedAt >= actionDelayMs) {
      const next = actionsForShield(last.verdict, { html: last.snapshot?.html }).find(action => !performed.includes(action));
      if (next) {
        performed.push(next);
        const actionResult = await performAction(page, next, rng, last.verdict).catch(() => null);
        if (actionResult && actionResult.via) discoveryVia = actionResult.via;
        last = await readShieldObservation(page, { status });
        report(`action:${next}`);
        lastSignature = signatureOf(last.verdict);
        lastChangeAt = Date.now();
        continue;
      }
    }

    await sleep(pollIntervalMs);
    last = await readShieldObservation(page, { status });
    report("poll");
    if (wantsEntropy()) {
      await mouseEntropy(page, { rng, durationMs: 550, count: 4 }).catch(() => {});
    }

    const signature = signatureOf(last.verdict);
    if (signature !== lastSignature) {
      lastSignature = signature;
      lastChangeAt = Date.now();
      continue;
    }
    if (Date.now() - lastChangeAt > stallMs * 2) {
      return result(last.verdict.kind === "ok", "stalled");
    }
  }

  return result(last.verdict.kind === "ok", "timeout");

  function result(cleared, reason) {
    return { cleared, verdict: last.verdict, waitedMs: Date.now() - startedAt, actions: performed, reason, via: discoveryVia };
  }
}

/**
 * Run one planned action. Returns `{ via }` when the action located a control, so the settle result can say
 * which discovery path found it.
 */
async function performAction(page, action, rng, verdict = null) {
  if (action === "click") {
    // Prefer the locator: it keeps the cheap light-DOM query first and only escalates to the frame tree /
    // pierced CDP when the DOM cannot see the widget (Cloudflare mounts Turnstile in a closed shadow root).
    let located = null;
    try {
      located = await locateTurnstile(page);
    } catch {
      located = null;
    }
    if (located && located.found) {
      // A found-but-not-interactive container is never clicked, exactly as before.
      if (located.interactive && located.point) {
        await clickPoint(page, located.point, { rng });
        return { via: located.via || "light-dom" };
      }
      return { via: located.via || null };
    }
    // Legacy in-page finder as a last resort: the locator reports "not found" but the page may still carry a
    // broad checkbox shape (`input[type=checkbox]`) that `locateTurnstile`'s narrower selectors reject.
    const point = await page.evaluate(findTurnstileTarget).catch(() => null);
    if (point && typeof point.x === "number" && typeof point.y === "number") {
      await clickPoint(page, point, { rng });
      return { via: "light-dom" };
    }
    return { via: null };
  }
  if (action === "hold") {
    // #region agent log
    let findErr = null;
    // #endregion
    const point = await page.evaluate(findPressAndHoldTarget).catch(e => {
      // #region agent log
      findErr = String(e && e.message ? e.message : e).slice(0, 200);
      // #endregion
      return null;
    });
    // #region agent log
    const dbgHold = (m, d) => {
      fetch("http://127.0.0.1:7431/ingest/ec018c0a-aa2b-467c-a56a-eda3b923d2f3", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "ba69ac" },
        body: JSON.stringify({ sessionId: "ba69ac", runId: "hold-probe", hypothesisId: "H|C", location: "shield-wait.js:hold", message: m, data: d, timestamp: Date.now() }),
      }).catch(() => {});
    };
    // `settled.actions` only records the PLAN. This is the only place that can prove whether the
    // hold was actually dispatched, at what point, into which document, and for how long.
    let hitAt = null;
    if (point && typeof point.x === "number") {
      hitAt = await page
        .evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          if (!el) return null;
          const cn = el.className && typeof el.className === "string" ? el.className : "";
          return (el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (cn ? "." + cn.split(/\s+/).filter(Boolean).join(".") : "")).slice(0, 80);
        }, { x: point.x, y: point.y })
        .catch(() => null);
    }
    dbgHold("px hold target resolution", {
      found: Boolean(point && typeof point.x === "number"),
      findErr,
      label: point && point.label ? String(point.label).slice(0, 40) : null,
      iframe: point ? Boolean(point.iframe) : null,
      x: point ? Math.round(point.x) : null,
      y: point ? Math.round(point.y) : null,
      hitAt,
      holdMsDefault: 1200,
    });
    // #endregion
    if (point && typeof point.x === "number" && typeof point.y === "number") await pressAndHold(page, point, { rng });
    return;
  }
  if (action === "drag") {
    const finder = verdict && verdict.vendor === "perimeterx" ? findPxDragTarget : findDataDomeDragTarget;
    let target = await page.evaluate(finder).catch(() => null);
    // A DataDome page can also carry a PX-style slider, and vice versa; try the other shape once.
    if (!target) {
      const other = finder === findPxDragTarget ? findDataDomeDragTarget : findPxDragTarget;
      target = await page.evaluate(other).catch(() => null);
    }
    if (target && target.from && target.to) await dragSlider(page, target, { rng });
    return;
  }
  if (action === "scroll") {
    await humanScroll(page, { deltaY: 120 + Math.floor(rng() * 180), rng });
    return;
  }
  // "nudge": a small pointer move somewhere plausible, which wakes interaction-gated challenge scripts.
  await humanMouseMove(page, { x: 120 + Math.floor(rng() * 400), y: 160 + Math.floor(rng() * 300) }, { rng });
}

function signatureOf(verdict) {
  return `${verdict?.vendor ?? ""}:${verdict?.kind ?? ""}:${verdict?.status ?? ""}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
