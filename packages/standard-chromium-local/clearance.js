// Clearance observation for Cloudflare-style challenges.
//
// Two questions are answered here, and nothing more:
//
//   1. What does the browser actually hold? `describeClearance()` turns the cookie jar into a record that
//      says whether a `cf_clearance` exists for the page's origin and, when it exists, whether a request to
//      that URL would actually carry it (domain/path/Secure/expiry), which is the part a "cookie is present"
//      check cannot tell you.
//   2. When the site serves the challenge *again* after clearance was issued, what did it validate?
//      `attributeClearanceRechallenge()` is a pure rule set over the observations (the challenge page's own
//      `_cf_chl_opt` state, the document response headers, the clearance cookie, and what the automation did
//      to the page) that produces one stable attribution code plus the evidence it was derived from.
//
// Everything in this file is observational and pure except `readChallengeState()`, which is a single
// read-only `page.evaluate` of the probe below. No page patch, no click, no navigation, no retry.

export const CLEARANCE_COOKIE = "cf_clearance";
export const CLEARANCE_BUNDLE_COOKIE = "__cf_bm";

/** Stable attribution code: clearance was issued, yet the site served the challenge again. */
export const CLEARANCE_RECHALLENGE_CODE = "clearance-rechallenge";
/** Attribution bucket the doctor reports for this situation. */
export const CLEARANCE_ATTRIBUTION = "clearance";

/**
 * A clearance that appeared less than this long before the next request was answered with a challenge has
 * not had time to finish the challenge platform's own finalisation (the token exchange happens before the
 * page reloads itself), so a re-challenge right then says nothing about whether the cookie would be accepted.
 */
export const FINALIZE_GRACE_MS = 2500;
/** A human never clicks a challenge control less than this long after the challenge appeared. */
export const MIN_INTERACTION_DELAY_MS = 1200;
/** How long the challenge platform must be quiet before a hand-off navigation can be considered. */
export const HANDOFF_IDLE_MS = 400;
/** The control must keep the same box for this long before it counts as ready to click. */
export const WIDGET_STABLE_MS = 500;

const CHALLENGE_STATUSES = new Set(["interstitial", "interstitial_timeout"]);

/**
 * Titles Cloudflare's interstitial actually uses. A real site can keep loading the challenge script on its
 * own pages (which makes an HTML heuristic report "interstitial"), so the *title* is the trustworthy signal
 * for "this is a challenge screen" and everything that decides "cleared or re-challenged" keys off it.
 */
const INTERSTITIAL_TITLE = /just a moment|attention required|checking your browser|verifying|security verification|one more step|please wait|security check|verify you are human|ddos-guard/i;

/** True when `title` is one of the known challenge/interstitial titles. */
export function looksLikeChallengeScreen(title) {
  return INTERSTITIAL_TITLE.test(typeof title === "string" ? title : "");
}

/**
 * True when the challenge platform has stopped working on this page.
 *
 * `#challenge-running` is the old marker and modern Managed Challenge pages never render it, so "no
 * spinner" alone is not evidence of anything. The trustworthy signals are the ones the platform produces
 * when it is done: a Turnstile response token, the success marker, or no challenge DOM left at all. A page
 * that merely has `_cf_chl_opt`/the challenge script but is still on a challenge screen is *working*.
 */
export function challengePlatformIdle(state) {
  if (!state || typeof state !== "object") return false;
  if (state.running === true) return false;
  if (state.success === true) return true;
  if (Number.isFinite(state.turnstileTokenLength) && state.turnstileTokenLength > 0) return true;
  // Nothing from the challenge platform is on the page any more.
  if (!state.hasChallengeOpt && !state.challengeScriptLoaded && !state.stageText && !state.interactive) return true;
  return false;
}


function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

function parseTarget(url) {
  if (!isHttpUrl(url)) return null;
  try {
    const parsed = new URL(url);
    return {
      hostname: parsed.hostname.toLowerCase(),
      pathname: parsed.pathname || "/",
      secure: parsed.protocol === "https:",
    };
  } catch {
    return null;
  }
}

function domainMatches(hostname, domain) {
  if (!hostname || !domain) return false;
  const normalized = String(domain).toLowerCase();
  if (normalized.startsWith(".")) {
    const bare = normalized.slice(1);
    return hostname === bare || hostname.endsWith("." + bare);
  }
  return hostname === normalized;
}

function pathMatches(pathname, cookiePath) {
  const target = pathname || "/";
  const prefix = !cookiePath || cookiePath === "" ? "/" : String(cookiePath);
  if (prefix === "/") return true;
  if (!target.startsWith(prefix)) return false;
  // "/foo" matches "/foo" and "/foo/bar" but not "/foobar".
  return target.length === prefix.length || prefix.endsWith("/") || target[prefix.length] === "/";
}

function cookieRecord(cookie) {
  const expires = Number(cookie?.expires);
  return {
    name: typeof cookie?.name === "string" ? cookie.name : "",
    // The value itself is a credential; only its shape is kept so a reissued token can be detected.
    valueFingerprint: typeof cookie?.value === "string" ? `${cookie.value.length}:${cookie.value.slice(0, 6)}` : null,
    domain: typeof cookie?.domain === "string" ? cookie.domain : "",
    path: typeof cookie?.path === "string" ? cookie.path : "/",
    expires: Number.isFinite(expires) ? expires : -1,
    secure: cookie?.secure === true,
    httpOnly: cookie?.httpOnly === true,
    sameSite: typeof cookie?.sameSite === "string" ? cookie.sameSite : null,
  };
}

/**
 * Describe the clearance the browser holds for `url`.
 *
 * `wouldSend` is the answer to "will the next request to this URL carry the cookie?" — computed from the
 * cookie's own attributes, because a `cf_clearance` sitting in the jar for another host, another path, an
 * expired lifetime or a non-Secure context never reaches the site and therefore cannot be the reason a
 * challenge was re-served.
 */
export function describeClearance(cookies, url, { now = Date.now() } = {}) {
  const list = Array.isArray(cookies) ? cookies.filter(item => item && typeof item === "object") : [];
  const target = parseTarget(url);
  const candidates = list.filter(cookie => cookie.name === CLEARANCE_COOKIE).map(cookieRecord);
  const bundles = list.filter(cookie => cookie.name === CLEARANCE_BUNDLE_COOKIE).map(cookieRecord);

  let chosen = null;
  let reason = candidates.length ? "no-domain-match" : "absent";
  if (target) {
    const ordered = candidates
      .filter(cookie => domainMatches(target.hostname, cookie.domain))
      .sort((left, right) => String(right.domain).length - String(left.domain).length);
    for (const cookie of ordered) {
      if (!pathMatches(target.pathname, cookie.path)) {
        if (reason === "no-domain-match") reason = "path-mismatch";
        continue;
      }
      if (cookie.secure && !target.secure) {
        reason = "secure-context-mismatch";
        continue;
      }
      if (cookie.expires > 0 && cookie.expires * 1000 <= now) {
        reason = "expired";
        continue;
      }
      chosen = cookie;
      reason = "would-send";
      break;
    }
  } else if (candidates.length) {
    chosen = candidates[0];
    reason = "unknown-target";
  }

  const expiresInMs = chosen && chosen.expires > 0 ? chosen.expires * 1000 - now : null;
  return {
    url: typeof url === "string" ? url : "",
    present: candidates.length > 0,
    wouldSend: Boolean(chosen),
    reason,
    cookie: chosen,
    cookies: candidates,
    bundleCookie: bundles.length > 0,
    expiresInMs,
  };
}

export function clearanceValueChanged(before, after) {
  const first = before?.cookie?.valueFingerprint ?? before?.cookies?.[0]?.valueFingerprint ?? null;
  const second = after?.cookie?.valueFingerprint ?? after?.cookies?.[0]?.valueFingerprint ?? null;
  if (!first || !second) return null;
  return first !== second;
}

function uniquePush(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

function safeText(value, limit = 200) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value).slice(0, limit);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

/**
 * Classify the challenge page's own state into one word: "checkbox" when a real control is on screen,
 * "solved" once the platform has finished, "verifying" while its script/state is still active.
 */
export function challengeStageOf(state) {
  if (!state || typeof state !== "object") return "unknown";
  if (state.interactive === true || (state.checkbox && state.checkbox.selector)) return "checkbox";
  if (state.success === true) return "solved";
  if (!state.hasChallengeOpt && !state.running && !state.challengeScriptLoaded && !state.stageText) return "solved";
  if (state.hasChallengeOpt || state.running || state.challengeScriptLoaded) return "verifying";
  return "unknown";
}

/**
 * One stable attribution record for "cf_clearance was issued (or already held) and the site still serves the
 * challenge", or `null` when that is not the situation.
 *
 * Inputs are plain data so both SDKs run identical rules; the caller fills what it observed:
 *   status            final page status ("interstitial" / "interstitial_timeout")
 *   pageTitle         the final page title; when it is not a challenge title this returns null (a site that
 *                     loads the challenge script on its own page is not a re-challenge)
 *   clearance         describeClearance() at the re-challenge
 *   issuedClearance   describeClearance() when the clearance was first seen (before the re-challenge)
 *   clearanceAgeMs    how long the clearance had existed when the re-challenge was observed (null: unknown)
 *   response          { status, cfMitigated, cfRay } of the document that re-served the challenge
 *   challenge         readChallengeState() at the re-challenge
 *   firstChallenge    readChallengeState() of the first challenge in this visit
 *   interaction       { clicked, interactive, clickDelayMs, pageFocused, pointerSteps,
 *                       forcedNavigations, softReloads, pendingChallengeRequests }
 */
export function attributeClearanceRechallenge(input = {}) {
  const status = input.status ?? null;
  const stillChallenging = CHALLENGE_STATUSES.has(status) || input.pageStillChallenging === true;
  if (!stillChallenging) return null;
  // A real re-challenge is a challenge *screen*. A site that merely keeps loading the challenge script on
  // its own page is mislabelled "interstitial" by the HTML heuristic — that is not a rejection, and
  // reporting it as one would hide a working clearance behind a false attribution.
  if (typeof input.pageTitle === "string" && input.pageTitle && !looksLikeChallengeScreen(input.pageTitle)) return null;

  const clearance = input.clearance || null;
  const issued = input.issuedClearance || null;
  const sawClearance = Boolean((clearance && clearance.present) || (issued && issued.present));
  // Without a clearance this is a plain challenge: nothing to attribute here.
  if (!sawClearance) return null;

  const response = input.response || {};
  const interaction = input.interaction || {};
  const challenge = input.challenge || null;
  const first = input.firstChallenge || null;
  const ageMs = Number.isFinite(input.clearanceAgeMs) ? input.clearanceAgeMs : null;
  const url = typeof input.url === "string" ? input.url : clearance?.url || "";

  const attached = clearance ? clearance.wouldSend === true : false;
  // Compare the *token* only when both observations saw one. A reissued cookie is only meaningful if a
  // token existed at all; when the widget never finished, a differing value just means the orchestration
  // script rewrote its own placeholder, which says nothing about acceptance.
  const valueChanged = (challenge && Number.isFinite(challenge.turnstileTokenLength) && challenge.turnstileTokenLength === 0)
    ? null
    : clearanceValueChanged(issued, clearance);
  const currentRay = safeText(challenge?.cRay, 64);
  const firstRay = safeText(first?.cRay, 64);
  const rayChanged = Boolean(currentRay && firstRay && currentRay !== firstRay);
  const currentType = safeText(challenge?.cType, 64);
  const firstType = safeText(first?.cType, 64);
  const typeChanged = Boolean(currentType && firstType && currentType !== firstType);

  const causes = [];
  const addCause = (code, detail) => causes.push({ code, detail });

  if (clearance && clearance.present && !attached) {
    addCause(
      "clearance-not-attached",
      `the stored ${CLEARANCE_COOKIE} would not be sent to ${url || "the target"} (${clearance.reason})`
    );
  }
  // The decisive signal on a Managed Challenge that never lets go: the cookie exists, the page is still a
  // challenge screen, and the widget never produced its response token. A clearance in that state was
  // issued by the orchestration script but never finalised, so re-serving the challenge is correct
  // behaviour from the site's side rather than a rejection of a valid token.
  const tokenMissing = challenge && Number.isFinite(challenge.turnstileTokenLength) && challenge.turnstileTokenLength === 0;
  const stillOnChallengeScreen = !challenge || challenge.success !== true;
  if (tokenMissing && stillOnChallengeScreen) {
    addCause(
      "challenge-never-completed",
      `the Turnstile widget never produced a response token (the page is still at stage "${challengeStageOf(challenge)}"), ` +
        `so the ${CLEARANCE_COOKIE} that was issued was never finalised and the site is still inside the challenge`
    );
    // Inside a challenge that never completes, distinguish the two shapes a caller can act on. `turnstileMounted`
    // comes from the Playwright frame tree: the widget's iframe sits in a closed shadow root, so the page's own DOM
    // walk cannot see it. Its body is always empty (Turnstile renders from <head>), so the useful fact is whether a
    // frame exists at all — absent means the widget never even mounted, which is a different shape from a mounted
    // widget that stalled. This cause therefore only fires on a positive "no frame" observation.
    if (challenge.turnstileMounted === false && challenge.challengeScriptLoaded === true) {
      addCause(
        "widget-not-mounted",
        "the challenge script loaded but no Turnstile frame was found, so the challenge has no control to " +
          "complete and waiting longer cannot resolve it; this shape is decided by the exit being challenged " +
          "rather than by the page"
      );
    }
  }
  if (Number.isFinite(interaction.forcedNavigations) && interaction.forcedNavigations > 0) {
    addCause(
      "navigation-interrupted-telemetry",
      `${interaction.forcedNavigations} automation-driven navigation(s) were issued while the challenge was active; ` +
        "the challenge platform finalises the clearance by posting its own telemetry before the page reloads itself, " +
        "and a navigation in that window cancels the exchange"
    );
  }
  if (interaction.clicked === true && interaction.interactive === false) {
    addCause(
      "click-on-non-interactive-widget",
      "a click was sent to the challenge area although no interactive control (checkbox) was on screen"
    );
  }
  if (Number.isFinite(interaction.clickDelayMs) && interaction.clickDelayMs >= 0 && interaction.clickDelayMs < MIN_INTERACTION_DELAY_MS) {
    addCause(
      "interaction-too-fast",
      `the control was clicked ${interaction.clickDelayMs}ms after the challenge appeared (< ${MIN_INTERACTION_DELAY_MS}ms)`
    );
  }
  if (interaction.pageFocused === false) {
    addCause("page-not-focused", "document.hasFocus() was false when the challenge was handled");
  }
  if (ageMs !== null && ageMs >= 0 && ageMs < FINALIZE_GRACE_MS) {
    addCause(
      "clearance-not-finalised",
      `the re-challenge was answered ${ageMs}ms after ${CLEARANCE_COOKIE} first appeared (< ${FINALIZE_GRACE_MS}ms), ` +
        "so the challenge platform's own finalisation had not completed"
    );
  }
  if (valueChanged === true) {
    addCause(
      "clearance-reissued",
      `the site issued a different ${CLEARANCE_COOKIE} during the re-challenge, so the previous token was replaced rather than accepted`
    );
  }
  if (rayChanged && !tokenMissing) {
    addCause(
      "new-challenge-chain",
      `the re-challenge is a new challenge (${firstRay || "?"} -> ${currentRay || "?"}, ` +
        `${firstType || "?"} -> ${currentType || "?"}) rather than the previous one continuing`
    );
  }
  if (!causes.length) {
    addCause(
      "server-rejected-clearance",
      attached
        ? `the ${CLEARANCE_COOKIE} was sent on the document request and the site answered with a challenge again` +
          (response.cfMitigated ? ` (cf-mitigated: ${response.cfMitigated})` : "")
        : `no ${CLEARANCE_COOKIE} would have been attached to the document request`
    );
  }

  const indicators = ["clearance-present", CLEARANCE_RECHALLENGE_CODE];
  if (attached) indicators.push("clearance-attached");
  if (clearance && clearance.present && !attached) indicators.push(`clearance-not-attached:${clearance.reason}`);
  if (clearance?.bundleCookie) indicators.push("clearance-bundle-cookie-present");
  if (response.cfMitigated) indicators.push(`header:cf-mitigated=${response.cfMitigated}`);
  if (currentType) indicators.push(`challenge-type:${currentType}`);
  if (rayChanged) indicators.push("challenge-ray-changed");
  if (valueChanged === true) indicators.push("clearance-reissued");
  for (const cause of causes) uniquePush(indicators, `cause:${cause.code}`);

  const stage = challengeStageOf(challenge);
  const evidence = [];
  evidence.push(
    `${CLEARANCE_COOKIE} ${attached ? "would be sent" : `would not be sent (${clearance?.reason || "absent"})`} to ${url || "the target"}`
  );
  if (response.status !== undefined && response.status !== null) evidence.push(`document response status ${response.status}`);
  if (response.cfMitigated) evidence.push(`document response header cf-mitigated: ${response.cfMitigated}`);
  if (response.cfRay) evidence.push(`document response cf-ray: ${response.cfRay}`);
  if (currentRay) evidence.push(`challenge page cRay ${currentRay}${rayChanged ? " (new)" : ""}`);
  if (currentType) evidence.push(`challenge page cType ${currentType}`);
  if (challenge?.cvId) evidence.push(`challenge version cvId ${challenge.cvId}`);
  if (stage !== "unknown") evidence.push(`challenge stage ${stage}${challenge?.stageText ? `: "${challenge.stageText}"` : ""}`);
  if (challenge && Number.isFinite(challenge.turnstileTokenLength)) {
    evidence.push(
      challenge.turnstileTokenLength > 0
        ? `the Turnstile widget had produced a response token (${challenge.turnstileTokenLength} chars)`
        : "the Turnstile widget had not produced a response token"
    );
  }
  if (Number.isFinite(interaction.pendingChallengeRequests) && interaction.pendingChallengeRequests > 0) {
    evidence.push(`${interaction.pendingChallengeRequests} challenge-platform request(s) were still in flight`);
  }
  if (Number.isFinite(interaction.forcedNavigations)) evidence.push(`${interaction.forcedNavigations} forced navigation(s)`);
  if (Number.isFinite(interaction.softReloads)) evidence.push(`${interaction.softReloads} in-page reload(s)`);

  const primary = causes[0];
  return {
    code: CLEARANCE_RECHALLENGE_CODE,
    attribution: CLEARANCE_ATTRIBUTION,
    status,
    url,
    primaryCause: primary.code,
    causes,
    indicators,
    evidence,
    hint:
      `${CLEARANCE_COOKIE} is present but the site served the challenge again. ` +
      `Most likely cause: ${primary.code} — ${primary.detail}. ` +
      "A clearance is only honoured after the challenge platform's own finalisation exchange completes, so the page " +
      "must be allowed to reload itself; nothing here retries to force it through.",
    validated: {
      response: {
        status: Number.isFinite(response.status) ? response.status : null,
        cfMitigated: safeText(response.cfMitigated, 64),
        cfRay: safeText(response.cfRay, 64),
      },
      challenge: {
        type: currentType,
        cvId: safeText(challenge?.cvId, 32),
        cRay: currentRay,
        cNounce: safeText(challenge?.cNounce, 64),
        cITime: safeText(challenge?.cITime, 32),
        stage,
        stageText: safeText(challenge?.stageText, 200),
        interactive: challenge?.interactive === true,
        turnstileTokenLength: Number.isFinite(challenge?.turnstileTokenLength) ? challenge.turnstileTokenLength : null,
        challengeScriptLoaded: challenge?.challengeScriptLoaded === true,
        // True when a Turnstile frame existed at all (read from the Playwright frame tree, since the widget
        // lives in a closed shadow root). Null means "not observed", not "absent".
        turnstileMounted: typeof challenge?.turnstileMounted === "boolean" ? challenge.turnstileMounted : null,
        challengeFrames: Number.isFinite(challenge?.challengeFrames) ? challenge.challengeFrames : null,
      },
      clearance: {
        present: Boolean(clearance?.present ?? issued?.present),
        wouldSend: attached,
        reason: clearance?.reason ?? issued?.reason ?? "unknown",
        domain: clearance?.cookie?.domain ?? issued?.cookie?.domain ?? null,
        path: clearance?.cookie?.path ?? issued?.cookie?.path ?? null,
        secure: clearance?.cookie?.secure ?? issued?.cookie?.secure ?? null,
        httpOnly: clearance?.cookie?.httpOnly ?? issued?.cookie?.httpOnly ?? null,
        sameSite: clearance?.cookie?.sameSite ?? issued?.cookie?.sameSite ?? null,
        expiresInMs: clearance?.expiresInMs ?? null,
        ageMs,
        valueChanged,
        bundleCookie: Boolean(clearance?.bundleCookie),
      },
      interaction: {
        clicked: interaction.clicked === true,
        interactive: interaction.interactive === true,
        clickDelayMs: Number.isFinite(interaction.clickDelayMs) ? interaction.clickDelayMs : null,
        pageFocused: typeof interaction.pageFocused === "boolean" ? interaction.pageFocused : null,
        pointerSteps: Number.isFinite(interaction.pointerSteps) ? interaction.pointerSteps : null,
        forcedNavigations: Number.isFinite(interaction.forcedNavigations) ? interaction.forcedNavigations : null,
        softReloads: Number.isFinite(interaction.softReloads) ? interaction.softReloads : null,
        pendingChallengeRequests: Number.isFinite(interaction.pendingChallengeRequests) ? interaction.pendingChallengeRequests : null,
      },
      navigation: { firstRay, currentRay, rayChanged, firstType, currentType, typeChanged },
    },
  };
}

/**
 * Read-only page probe: what the challenge page itself reports about the challenge it is running.
 * Serialised by `CHALLENGE_STATE_SOURCE` and vendored into the Python SDK, so both SDKs read the same fields.
 */
function challengeStateProbe() {
  const pick = value => (typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null);
  const doc = typeof document !== "undefined" ? document : null;
  const query = selector => {
    if (!doc) return null;
    try {
      return doc.querySelector(selector);
    } catch (error) {
      return null;
    }
  };
  const textOf = element => {
    if (!element || typeof element.textContent !== "string") return null;
    const text = element.textContent.replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 200) : null;
  };
  const opt = typeof window !== "undefined" && window._cf_chl_opt ? window._cf_chl_opt : null;
  const interactiveSelectors = [
    "#challenge-stage input[type='checkbox']",
    ".cb-lb input[type='checkbox']",
    ".cf-turnstile input[type='checkbox']",
    "#turnstile-wrapper input[type='checkbox']",
    "label.cb-lb",
  ];
  let checkbox = null;
  for (const selector of interactiveSelectors) {
    const element = query(selector);
    if (!element) continue;
    let box = null;
    try {
      const rect = element.getBoundingClientRect();
      box = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    } catch (error) {
      box = null;
    }
    if (box && box.width >= 4 && box.height >= 4) {
      checkbox = { selector, box };
      break;
    }
  }
  let tokenLength = 0;
  try {
    const input = query("[name='cf-turnstile-response']");
    tokenLength = input && typeof input.value === "string" ? input.value.length : 0;
  } catch (error) {
    tokenLength = 0;
  }
  let scriptLoaded = false;
  try {
    scriptLoaded = Array.from((doc && doc.scripts) || []).some(script =>
      /cdn-cgi\/challenge-platform|challenges\.cloudflare\.com/.test(String(script.src || ""))
    );
  } catch (error) {
    scriptLoaded = false;
  }
  // The Turnstile widget renders inside a cross-origin iframe, so its DOM cannot be read from here.
  // What can be observed is whether that frame exists at all and how large it is. A frame that is
  // attached but zero-sized, or absent while the challenge script has loaded, means the widget never
  // mounted — the challenge cannot finish however long the caller waits, and the exit is being
  // challenged without ever being offered a control. That is a property of the exit, not of the page.
  let turnstileFrame = null;
  try {
    const frames = Array.from((doc && doc.querySelectorAll("iframe")) || []);
    for (const frame of frames) {
      const src = String(frame.getAttribute("src") || frame.src || "");
      if (!/challenges\.cloudflare\.com|challenge-platform/.test(src)) continue;
      let box = null;
      try {
        const rect = frame.getBoundingClientRect();
        box = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
      } catch (error) {
        box = null;
      }
      turnstileFrame = { src: src.slice(0, 200), box };
      break;
    }
  } catch (error) {
    turnstileFrame = null;
  }
  // A frame is "mounted" only when it has a usable box; a detached or zero-sized frame cannot host a
  // control the visitor could ever click.
  const turnstileMounted = Boolean(turnstileFrame && turnstileFrame.box && turnstileFrame.box.width >= 4 && turnstileFrame.box.height >= 4);
  const stageText =
    textOf(query("#challenge-stage")) ||
    textOf(query("#challenge-body-text")) ||
    textOf(query(".cb-c")) ||
    null;
  return {
    href: typeof location !== "undefined" ? String(location.href) : "",
    title: doc && doc.title ? String(doc.title).slice(0, 200) : "",
    readyState: doc ? String(doc.readyState) : "",
    visibility: doc && doc.visibilityState ? String(doc.visibilityState) : null,
    focused: doc && typeof doc.hasFocus === "function" ? doc.hasFocus() : null,
    hasChallengeOpt: Boolean(opt && Object.keys(opt).length),
    cType: opt ? pick(opt.cType) : null,
    cvId: opt ? pick(opt.cvId) : null,
    cRay: opt ? pick(opt.cRay) : null,
    cNounce: opt ? pick(opt.cNounce) : null,
    cITime: opt ? pick(opt.cITime) : null,
    cZone: opt ? pick(opt.cZone) : null,
    chlApiWidgetId: opt ? pick(opt.chlApiWidgetId) : null,
    stageText,
    running: Boolean(query("#challenge-running")),
    success: Boolean(query("#challenge-success")),
    checkbox,
    interactive: Boolean(checkbox),
    turnstileTokenLength: tokenLength,
    challengeScriptLoaded: scriptLoaded,
    turnstileFrame,
    turnstileMounted,
  };
}

/** Page-side probe source. The Python SDK vendors this exact string (scripts/sync_page_scripts.py). */
export const CHALLENGE_STATE_SOURCE = challengeStateProbe.toString();

/** JavaScript expression that returns the probe result. */
export function challengeStateScript() {
  return "(" + CHALLENGE_STATE_SOURCE + ")()";
}

/** Read the challenge page's own state (read-only). Returns null when the page cannot be queried. */
export async function readChallengeState(page) {
  if (!page || typeof page.evaluate !== "function") return null;
  try {
    const state = await page.evaluate(challengeStateScript());
    if (!state || typeof state !== "object") return null;
    // Turnstile puts its iframe inside a closed shadow root, so the page's own DOM walk cannot see it and
    // `window.length` is 0 there too. Playwright's frame tree can, so it is the authority on whether the
    // widget's frame exists at all. Without this, "no usable frame" would be reported for healthy pages.
    return attachFrameFacts(state, page);
  } catch (error) {
    return null;
  }
}

/**
 * Merge Playwright's frame tree into a page-probe result.
 *
 * Turnstile puts its iframe inside a closed shadow root, so the page's own DOM walk cannot see it and
 * `window.length` is 0 there. Playwright's frame tree can, and that is the only reliable way to tell whether
 * the widget mounted at all. Whether such a frame *rendered* anything is deliberately not reported: Turnstile
 * builds its UI from `<head>`, so a healthy widget and a stalled one both show an empty body.
 */
export function attachFrameFacts(state, page) {
  let frames = [];
  try {
    frames = typeof page.frames === "function" ? page.frames() : [];
  } catch (error) {
    frames = [];
  }
  const hosted = frames.filter(frame => /challenges\.cloudflare\.com|challenge-platform/.test(String((frame && frame.url && frame.url()) || "")));
  return {
    ...state,
    challengeFrames: hosted.length || null,
    turnstileMounted: Boolean(state.turnstileMounted) || hosted.length > 0,
  };
}
