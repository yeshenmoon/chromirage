// Challenge preset: the launch defaults and page flow used for sites that sit behind a challenge.
//
// "Challenged site" means a site that answered with an interstitial (Cloudflare "Just a moment...",
// Turnstile, DDoS-Guard, ...). For those the preset runs headful under Xvfb, warms the session up on
// the site's own home page, then opens the target and lets the behaviour engine wait for (and, when a
// Turnstile checkbox is visible, click) the challenge. Once clearance is there it is kept by the
// profile: Profiles.recordClearanceBinding ties it to the exit IP + User-Agent, and a later launch
// from a different exit purges it instead of reusing a cookie the site will reject.

import { classifyPageObservation } from "./diagnostics.js";
import {
  createRng,
  humanPause,
  humanScroll,
  isChallengeStatus,
  solveTurnstile,
} from "./behavior.js";

/** Launch defaults for a challenged site: real (headful) window, virtual display on Linux, full stealth. */
export function challengePreset(overrides = {}) {
  return {
    headless: false,
    xvfb: "auto",
    stealth: true,
    fingerprint: true,
    webrtcLeakPrevention: true,
    ...overrides,
  };
}

/** Where a page is stuck, as one word the doctor can group by. */
export function challengeLayer(result) {
  if (!result || !result.status) return "unknown";
  switch (result.status) {
    case "ok":
      return "ok";
    case "interstitial":
    case "interstitial_timeout":
      return "challenge";
    case "blocked":
      return "fingerprint";
    case "tls_error":
      return "tls";
    case "proxy_error":
      return "proxy";
    case "network_error":
    case "timeout":
      return "transport";
    default:
      return "other";
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

async function navigate(page, url, timeoutMs) {
  let response = null;
  let error = null;
  try {
    response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  } catch (caught) {
    error = caught;
  }
  let title = "";
  let html = "";
  try {
    title = await page.title();
  } catch {
    /* still navigating */
  }
  try {
    html = String(await page.content()).slice(0, 16384);
  } catch {
    /* still navigating */
  }
  let finalUrl = "";
  try {
    finalUrl = page.url();
  } catch {
    /* closed */
  }
  const httpStatus = response ? response.status() : null;
  const classification = classifyPageObservation({
    httpStatus,
    title,
    htmlSnippet: html,
    finalUrl,
    errorMessage: error ? error.message || String(error) : null,
  });
  return {
    status: classification.status,
    httpStatus,
    title,
    finalUrl,
    indicators: classification.indicators,
    hint: classification.hint ?? null,
    error: error ? error.message || String(error) : null,
  };
}

/**
 * Warm the session up on the site's home page, open the target, and handle a challenge if one appears.
 *
 * options:
 *   warmUp            - visit the origin root first (default true)
 *   timeoutMs         - navigation timeout (default 30000)
 *   challengeTimeoutMs- budget for the challenge to clear (default 90000)
 *   pollIntervalMs    - clearance poll interval (default 500)
 *   rng               - seed or PRNG for the input model
 *   expectClearance   - after clearing, keep the cookie requirement (default true)
 */
export async function visitWithChallenge(page, url, options = {}) {
  if (!page || typeof page.goto !== "function") throw new TypeError("visitWithChallenge requires a Playwright Page");
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new TypeError("visitWithChallenge requires an http(s) URL");
  const {
    warmUp = true,
    timeoutMs = 30000,
    challengeTimeoutMs = 90000,
    pollIntervalMs = 500,
    rng: rngSource,
    expectClearance = true,
  } = options;
  const rng = createRng(rngSource);
  const target = new URL(url);
  const origin = target.origin + "/";
  const startedAt = Date.now();
  const steps = [];

  let warmup = null;
  if (warmUp) {
    const warm = await navigate(page, origin, timeoutMs);
    steps.push({ step: "warmup", url: origin, status: warm.status, httpStatus: warm.httpStatus });
    await humanPause(rng, { minMs: 600, maxMs: 1800 });
    if (warm.status === "ok") {
      await humanScroll(page, { deltaY: Math.round(200 + rng() * 350), rng, steps: 3 });
      await humanPause(rng, { minMs: 500, maxMs: 1500 });
      await humanScroll(page, { deltaY: -Math.round(80 + rng() * 140), rng, steps: 2 });
      await humanPause(rng, { minMs: 300, maxMs: 900 });
    }
    warmup = { url: origin, status: warm.status, elapsedMs: Date.now() - startedAt };
  }

  const initial = await navigate(page, url, timeoutMs);
  steps.push({ step: "target", url, status: initial.status, httpStatus: initial.httpStatus });

  let challenge = {
    detected: isChallengeStatus(initial.status),
    attempted: false,
    clicked: false,
    cleared: initial.status === "ok",
    waitedMs: 0,
    reason: initial.status === "ok" ? "the target rendered without an interstitial" : null,
    steps: [],
  };

  if (challenge.detected) {
    // Give an auto-resolving interstitial a moment before touching anything.
    await sleep(Math.min(2000, 1500 + rng() * 800));
    const after = await navigate(page, page.url() || url, timeoutMs).catch(() => initial);
    if (after.status !== "interstitial" && after.status !== "interstitial_timeout") {
      challenge = { ...challenge, cleared: after.status === "ok", waitedMs: Date.now() - startedAt, reason: "the interstitial resolved on its own" };
    } else {
      const solved = await solveTurnstile(page, {
        url,
        timeoutMs: challengeTimeoutMs,
        pollIntervalMs,
        rng,
      });
      challenge = {
        detected: true,
        attempted: solved.attempted,
        clicked: solved.clicked,
        cleared: solved.cleared,
        waitedMs: solved.waitedMs,
        reason: solved.result ? solved.result.reason : solved.located && solved.located.found ? "no result" : "no Turnstile checkbox on screen",
        steps: solved.steps,
      };
    }
  } else if (initial.status === "blocked") {
    challenge.reason = "hard block: no interstitial, the site refused the request";
  }

  const finalState = await navigate(page, page.url() || url, timeoutMs).catch(() => initial);
  const finalCookies = await (async () => {
    try {
      const context = page.context();
      const list = await context.cookies([url]);
      return list.filter(cookie => /^(cf_clearance|__cf_bm)$/.test(cookie.name)).map(cookie => ({
        name: cookie.name,
        domain: cookie.domain,
        expires: cookie.expires,
      }));
    } catch {
      return [];
    }
  })();

  const cleared = challenge.cleared || finalState.status === "ok";
  return {
    url,
    elapsedMs: Date.now() - startedAt,
    warmup,
    initial,
    challenge,
    final: finalState,
    cleared,
    clearanceCookies: finalCookies,
    layer: cleared ? "ok" : challengeLayer(finalState),
    steps,
  };
}

/**
 * Compare the clearance the profile stored with the exit it is being used from.
 * A different exit IP (or User-Agent) purges the stored cf_clearance/__cf_bm cookies.
 */
export function reuseClearance(manager, profileName, { exitIp, userAgent, autoPurge = true } = {}) {
  if (!manager || typeof manager.getClearanceBinding !== "function") {
    throw new TypeError("reuseClearance requires a ProfileManager");
  }
  const binding = manager.getClearanceBinding(profileName);
  if (!binding) {
    return { profile: profileName, bound: false, matches: false, purged: false, reason: "no clearance binding recorded" };
  }
  const check = manager.checkClearanceBinding(profileName, { exitIp, userAgent });
  if (check.matches) {
    return { profile: profileName, bound: true, matches: true, purged: false, reason: check.reason };
  }
  if (!autoPurge || !check.bound) {
    return { profile: profileName, bound: Boolean(check.bound), matches: Boolean(check.matches), purged: false, reason: check.reason };
  }
  const purge = manager.purgeClearance(profileName);
  return {
    profile: profileName,
    bound: true,
    matches: false,
    purged: true,
    purgedCookies: purge.purged,
    reason: check.reason,
  };
}

/** Store the exit IP + User-Agent the clearance in this profile was obtained with. */
export function rememberClearance(manager, profileName, { exitIp, userAgent } = {}) {
  if (!manager || typeof manager.recordClearanceBinding !== "function") {
    throw new TypeError("rememberClearance requires a ProfileManager");
  }
  return manager.recordClearanceBinding(profileName, { exitIp, userAgent });
}

/**
 * Read the exit IP the browser is actually using. Uses the geoip record the launcher attached when
 * geoip was enabled; otherwise asks the page for one of the public echo endpoints through the same
 * proxy the browser uses.
 */
export async function currentExitIp(page, { geoip, timeoutMs = 5000 } = {}) {
  if (geoip && typeof geoip === "object" && typeof geoip.ip === "string") return geoip.ip;
  const endpoints = ["https://api.ipify.org?format=json", "https://ipwho.is/"];
  for (const endpoint of endpoints) {
    try {
      const response = await page.evaluate(
        async ({ url, timeoutMs: budget }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), budget);
          try {
            const res = await fetch(url, { signal: controller.signal, credentials: "omit" });
            if (!res.ok) return null;
            const text = await res.text();
            try {
              const parsed = JSON.parse(text);
              return parsed && typeof parsed.ip === "string" ? parsed.ip : null;
            } catch {
              return text.trim() || null;
            }
          } finally {
            clearTimeout(timer);
          }
        },
        { url: endpoint, timeoutMs }
      );
      if (typeof response === "string" && response) return response;
    } catch {
      /* try the next endpoint */
    }
  }
  return null;
}
