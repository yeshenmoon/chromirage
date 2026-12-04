// Cross-shield settlement: wait out (and, where it is safe, interact with) non-Cloudflare bot challenges.
//
// Cloudflare is handled by `behavior.waitForClearance`, which knows about Turnstile and the clearance
// cookie. The other vendors present differently:
//
//   DataDome     - a `captcha-delivery.com` iframe, or an interstitial that clears itself
//   PerimeterX   - a "Press & Hold to confirm you are a human" button, or a `px-captcha` slider
//   Imperva      - a `_Incapsula_Resource` reload loop that clears after its JS runs
//   Kasada       - a script-driven challenge that clears after POSTing telemetry
//
// The common shape is that the page proves itself on its own within a few seconds, so the right default is
// to wait and re-observe, not to interact. Interaction is only attempted for shields that show a control,
// and always through user-like pointer movement.
//
// Observational: `settleShield` never navigates away. It gives up when the page stops changing so the caller
// gets a real verdict instead of spinning.

import { classifyShield } from "./shields.js";
import { createRng, humanMouseMove, humanPause, humanScroll } from "./behavior.js";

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
 * Find a press-and-hold control. Runs in the page. Returns a viewport point, or null when the control is
 * inside a cross-origin iframe whose interior cannot be measured (the frame's centre is used instead).
 */
function findPressAndHoldTarget() {
  const visible = element => {
    if (!element) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = element.getBoundingClientRect();
    return rect.width >= 20 && rect.height >= 10;
  };
  const pointOf = element => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };

  // PerimeterX renders a dedicated hold surface. Prefer it, then its inner iframe (a real button when it is
  // visible), then any element whose own text says "press & hold". `#px-captcha` itself stays 0-height in some
  // layouts, and the reference-id / message children carry the same words but are not clickable.
  const dedicated = Array.from(document.querySelectorAll("#px-captcha, [class~='px-captcha'], [class^='px-captcha-']"));
  for (const host of dedicated) {
    if (/refid|message/i.test(String(host.className || ""))) continue;
    const frame = host.querySelector("iframe");
    if (visible(frame)) return { ...pointOf(frame), label: "px-captcha-iframe", iframe: true };
    if (visible(host)) return { ...pointOf(host), label: String(host.className || host.id || "px-captcha").slice(0, 40), iframe: false };
  }

  const wantsHold = /press\s*(and|&)\s*hold/i;
  const candidates = [];
  for (const node of Array.from(document.querySelectorAll("div, button, [role=button], input[type=button]"))) {
    const cls = String(node.className || "");
    if (/refid|message/i.test(cls)) continue;
    const text = String(node.textContent || "").trim();
    if (!wantsHold.test(`${text} ${node.getAttribute("aria-label") || ""}`)) continue;
    if (!visible(node)) continue;
    const rect = node.getBoundingClientRect();
    candidates.push({ ...pointOf(node), area: rect.width * rect.height, label: cls.slice(0, 40) });
  }
  candidates.sort((a, b) => a.area - b.area);
  if (candidates.length) {
    const { x, y, label } = candidates[0];
    return { x, y, label, iframe: false };
  }

  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    if (!/captcha|px-captcha|pxchk|captcha-delivery/i.test(`${frame.src} ${frame.className} ${frame.id}`)) continue;
    if (visible(frame)) return { ...pointOf(frame), label: "captcha-frame", iframe: true };
  }
  return null;
}

/**
 * Perform a user-like press-and-hold at `point`. PerimeterX releases on pointer-down plus a sustained hold,
 * so the hold duration is the signal and the preceding move is what makes the press look human.
 */
export async function pressAndHold(page, point, { holdMs = 1_200, rng = createRng() } = {}) {
  await humanMouseMove(page, { x: point.x, y: point.y }, { rng });
  await page.mouse.down();
  await humanPause(rng, { minMs: holdMs, maxMs: holdMs + 400 });
  await page.mouse.up();
}

/** Actions worth trying for a given shield. An empty list means "waiting is the only lever". */
export function actionsForShield(verdict) {
  if (!verdict || verdict.kind !== "challenge") return [];
  switch (verdict.vendor) {
    case "perimeterx":
      return ["hold"];
    case "datadome":
    case "imperva":
      return ["scroll"];
    default:
      return ["nudge"];
  }
}

/**
 * Wait for a shield to clear, interacting only when the vendor shows a control.
 *
 * Returns `{ cleared, verdict, waitedMs, actions, reason }`. `cleared` means a later observation no longer
 * looks like a challenge or block. It stops early on a hard block (nothing to wait for) and once the page
 * has gone `stallMs * 2` without changing, so a stubborn page returns promptly with a clear verdict.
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
  let last = await readShieldObservation(page, { status });
  let lastSignature = signatureOf(last.verdict);
  let lastChangeAt = startedAt;
  const report = phase => onObservation && onObservation({ phase, ...last });

  report("initial");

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
      const next = actionsForShield(last.verdict).find(action => !performed.includes(action));
      if (next) {
        performed.push(next);
        await performAction(page, next, rng).catch(() => {});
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
    return { cleared, verdict: last.verdict, waitedMs: Date.now() - startedAt, actions: performed, reason };
  }
}

async function performAction(page, action, rng) {
  if (action === "hold") {
    const point = await page.evaluate(findPressAndHoldTarget).catch(() => null);
    if (point) await pressAndHold(page, point, { rng });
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
