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
  CLEARANCE_COOKIE,
  attributeClearanceRechallenge,
  describeClearance,
  readChallengeState,
} from "./clearance.js";
import {
  createRng,
  humanPause,
  humanScroll,
  isChallengeStatus,
  looksCleared,
  solveTurnstile,
} from "./behavior.js";

/** Read the visible document state (title, url, cookie jar, clearance view) without navigating. */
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
  let cookieList = [];
  try {
    const context = typeof page.context === "function" ? page.context() : null;
    if (context && typeof context.cookies === "function") {
      const target = url || finalUrl;
      const list = target && /^https?:/i.test(target) ? await context.cookies([target]) : await context.cookies();
      cookieList = Array.isArray(list) ? list : [];
    }
  } catch {
    /* cookie store unavailable */
  }
  const classification = classifyPageObservation({ title, htmlSnippet: html, finalUrl });
  return {
    title,
    finalUrl,
    cookieList,
    clearance: describeClearance(cookieList, url || finalUrl),
    status: classification.status,
    indicators: classification.indicators,
  };
}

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
      // A page that has (or had) cf_clearance but is challenged again is not a plain challenge: it never
      // even reached the challenge verdict, so it gets its own layer instead of being lumped in.
      if (result.rechallenge || result.attribution === "clearance") return "clearance";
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
  let headers = {};
  try {
    headers = response && typeof response.headers === "function" ? response.headers() : {};
  } catch {
    headers = {};
  }
  const lower = {};
  for (const [key, value] of Object.entries(headers || {})) lower[String(key).toLowerCase()] = String(value);
  const classification = classifyPageObservation({
    httpStatus,
    headers: lower,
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
    response: {
      status: httpStatus,
      cfMitigated: lower["cf-mitigated"] || null,
      cfRay: lower["cf-ray"] || null,
    },
  };
}

async function readClearanceCookies(page, url) {
  try {
    const context = page.context();
    const list = await context.cookies([url]);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function summarizeClearanceCookies(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter(cookie => /^(cf_clearance|__cf_bm)$/.test(cookie.name))
    .map(cookie => ({ name: cookie.name, domain: cookie.domain, expires: cookie.expires }));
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
 *   settleMs          - quiet time before the first look at an interstitial (default 1500-2300ms)
 *   handoffGraceMs    - minimum age of the clearance before any hand-off reload (default 2500)
 *
 * `rechallenge` is the independent attribution record for "cf_clearance exists yet the site still serves
 * the challenge": its `code` is stable ("clearance-rechallenge"), `primaryCause` names what the site most
 * likely rejected, and `validated` lists what was actually observed at the point of re-challenge.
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
    settleMs = null,
    handoffGraceMs,
  } = options;
  const rng = createRng(rngSource);
  const target = new URL(url);
  const origin = target.origin + "/";
  const startedAt = Date.now();
  const steps = [];
  let firstChallenge = null;
  let firstClearance = null;
  let firstClearanceAt = null;
  let lastChallenge = null;
  let handoffs = 0;
  let forcedNavigations = 0;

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
  const challengeSeenAt = Date.now();

  let challenge = {
    detected: isChallengeStatus(initial.status),
    attempted: false,
    clicked: false,
    cleared: initial.status === "ok",
    waitedMs: 0,
    reason: initial.status === "ok" ? "the target rendered without an interstitial" : null,
    steps: [],
    layer: null,
  };

  let finalState = {
    status: initial.status,
    title: initial.title,
    finalUrl: initial.finalUrl,
    response: initial.response,
  };

  if (challenge.detected) {
    firstChallenge = await readChallengeState(page);
    const initialClearance = describeClearance(await readClearanceCookies(page, url), url);
    if (initialClearance.present) {
      firstClearance = initialClearance;
      firstClearanceAt = Date.now();
    }
    // Give an auto-resolving interstitial a moment before touching anything: "Performing security
    // verification" usually finishes on its own, and an interaction before it does only hurts. This is a
    // passive wait plus one read of the live DOM — not a navigation, because reloading while the platform
    // is still running the challenge cancels the exchange that produces the clearance.
    const settleBudget = settleMs === null ? Math.round(1500 + rng() * 800) : Math.max(0, settleMs);
    await sleep(settleBudget);
    finalState = await readPageState(page, url);
    lastChallenge = (await readChallengeState(page)) || lastChallenge;

    if (isChallengeStatus(finalState.status)) {
      const solved = await solveTurnstile(page, {
        url,
        timeoutMs: challengeTimeoutMs,
        pollIntervalMs,
        requireCookie: expectClearance,
        rng,
        response: initial.response,
        challengeAgeMs: Date.now() - challengeSeenAt,
        ...(Number.isFinite(handoffGraceMs) ? { handoffGraceMs } : {}),
        onObservation: observation => {
          if (observation.challenge) lastChallenge = observation.challenge;
          if (observation.state?.clearance?.present && firstClearanceAt === null) {
            firstClearanceAt = observation.at;
            firstClearance = observation.state.clearance;
          }
          handoffs = Math.max(handoffs, observation.handoffs || 0);
        },
      });
      challenge = {
        detected: true,
        attempted: solved.attempted,
        clicked: solved.clicked,
        cleared: solved.cleared,
        waitedMs: solved.waitedMs,
        reason: solved.result
          ? solved.result.reason
          : solved.located && solved.located.found
            ? "no result"
            : "no Turnstile control on screen",
        steps: solved.steps,
        layer: solved.result && solved.result.status ? challengeLayer(solved.result) : null,
        clickDelayMs: Number.isFinite(solved.clickDelayMs) ? solved.clickDelayMs : null,
        interactive: Boolean(solved.located && solved.located.interactive),
        locatedKind: solved.located ? solved.located.kind : null,
      };
      finalState = solved.result
        ? {
          status: solved.result.status,
          title: solved.result.title,
          finalUrl: solved.result.finalUrl,
          response: solved.result.response || initial.response,
        }
        : finalState;
    } else {
      challenge = {
        ...challenge,
        cleared: finalState.status === "ok",
        waitedMs: Date.now() - startedAt,
        reason: "the interstitial resolved on its own",
      };
    }

    if (!firstClearance) {
      const seen = describeClearance(await readClearanceCookies(page, url), url);
      if (seen.present) {
        firstClearance = seen;
        if (firstClearanceAt === null) firstClearanceAt = Date.now();
      }
    }

    // One last observational read — deliberately not a navigation. A forced reload right after clearance
    // is exactly what makes the platform's finalisation exchange miss, and is the reason a fresh cookie
    // can still be answered with a challenge.
    const observed = await readPageState(page, url);
    if (observed.status !== "unknown") {
      finalState = {
        status: observed.status,
        title: observed.title,
        finalUrl: observed.finalUrl,
        response: finalState.response,
        clearance: observed.clearance,
      };
    }
    if (isChallengeStatus(finalState.status)) {
      lastChallenge = (await readChallengeState(page)) || lastChallenge;
    }
  } else if (initial.status === "blocked") {
    challenge.reason = "hard block: no interstitial, the site refused the request";
  }

  const finalCookieList = await readClearanceCookies(page, url);
  const finalCookies = summarizeClearanceCookies(finalCookieList);
  const finalClearance = describeClearance(finalCookieList, url);

  // A detected challenge is cleared only when the page itself is usable, the configured cookie
  // requirement is satisfied, and no re-challenge was observed on the final read.
  //
  // `looksCleared()` is the verdict, not a raw status check: real sites (nowsecure.nl is the canonical
  // example) keep loading `turnstile/v0/api.js`, which makes the HTML heuristic say "interstitial" on the
  // *site's own* page. That helper accepts any non-challenge title, so a genuine re-challenge (whose title
  // is "Just a moment…" / "Performing security verification") still fails it, while a false positive passes.
  const hasClearanceCookie = finalCookies.some(cookie => cookie.name === CLEARANCE_COOKIE);
  // `challenge.cleared` is the challenge flow's own verdict, but a challenge that resolved without ever
  // showing a control never gets to set it. The final observable state is authoritative, so accept either:
  // a cleared flow, or a live page whose clearance is actually carried and whose title is no longer a
  // challenge title.
  const flowCleared = challenge.cleared === true;
  const liveAndUsable = looksCleared(finalState) && (finalClearance.wouldSend || !expectClearance);
  const cleared = challenge.detected
    ? (flowCleared || liveAndUsable) && looksCleared(finalState) && (hasClearanceCookie || !expectClearance)
    : finalState.status === "ok";
  // Record when the "interstitial" label came from script presence rather than a real challenge screen.
  const interstitialFalsePositive = cleared && isChallengeStatus(finalState.status);

  const rechallenge = cleared
    ? null
    : attributeClearanceRechallenge({
      status: finalState.status,
      pageTitle: finalState.title,
      url,
      clearance: finalClearance,
      issuedClearance: firstClearance,
      clearanceAgeMs: firstClearanceAt === null ? null : Date.now() - firstClearanceAt,
      response: finalState.response,
      challenge: lastChallenge,
      firstChallenge,
      interaction: {
        clicked: challenge.clicked === true,
        interactive: challenge.interactive !== false,
        clickDelayMs: Number.isFinite(challenge.clickDelayMs) ? challenge.clickDelayMs : null,
        pageFocused: lastChallenge ? lastChallenge.focused : null,
        forcedNavigations,
        softReloads: handoffs,
        pendingChallengeRequests: 0,
      },
    });

  return {
    url,
    elapsedMs: Date.now() - startedAt,
    warmup,
    initial,
    challenge,
    final: finalState,
    cleared,
    interstitialFalsePositive,
    clearanceCookies: finalCookies,
    layer: cleared ? "ok" : challengeLayer({ ...finalState, rechallenge }),
    rechallenge,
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
  const hasIp = exitIp !== undefined && exitIp !== null;
  const hasUa = userAgent !== undefined && userAgent !== null;
  // "Only the fields supplied are compared": with nothing supplied there is no evidence of a changed
  // exit, so the stored clearance must be kept, not purged.
  if (!hasIp && !hasUa) {
    return {
      profile: profileName,
      bound: true,
      matches: null,
      purged: false,
      reason: "no current exitIp/userAgent provided; keeping the stored clearance (nothing to compare)",
    };
  }
  const check = manager.checkClearanceBinding(profileName, { exitIp, userAgent });
  if (check.matches) {
    return { profile: profileName, bound: true, matches: true, purged: false, reason: check.reason };
  }
  if (!autoPurge || !check.bound) {
    return { profile: profileName, bound: Boolean(check.bound), matches: Boolean(check.matches), purged: false, reason: check.reason };
  }
  let purge;
  try {
    purge = manager.purgeClearance(profileName);
  } catch (error) {
    // A running (locked) profile owns its Cookies store; report the mismatch instead of throwing so
    // the caller can decide to close the profile first and retry.
    if (error && (error.code === "PROFILE_LOCKED" || error.name === "ProfileLockedError")) {
      return {
        profile: profileName,
        bound: true,
        matches: false,
        purged: false,
        reason: `${check.reason}; profile is locked (running), clearance kept until it is closed`,
      };
    }
    throw error;
  }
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
            // Only accept something that actually looks like an IP address: an HTML error page or a
            // captive-portal redirect must never be stored as the exit binding.
            const looksLikeIp = value => {
              if (typeof value !== "string" || value.length >= 64) return false;
              if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
                return value.split(".").every(part => Number(part) >= 0 && Number(part) <= 255);
              }
              if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return false;
              try {
                new URL(`http://[${value}]/`);
                return true;
              } catch {
                return false;
              }
            };
            try {
              const parsed = JSON.parse(text);
              return parsed && looksLikeIp(parsed.ip) ? parsed.ip : null;
            } catch {
              const trimmed = text.trim();
              return looksLikeIp(trimmed) ? trimmed : null;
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
