// Cross-shield benchmark runner.
//
// One target per attempt: navigate, settle, observe, classify the shield, judge whether the page is
// usable. The default is one round: one visit per target (一个页面只访问一次), because a target that
// cannot pass its single attempt is recorded as blocked rather than retried — the run stays fast. Shield
// verdicts do swing with exit reputation and timing (the `nopecha` runs in this repo swing from 0/5 to
// 3/3 within minutes), so `--rounds N` remains available when stability data is wanted. Every pass rate
// is expressed against the rounds run.
//
// `runBenchmark()` is pure orchestration: the caller passes a `createPage` factory, so the same code
// drives the SDK, stock Playwright (a control), or a mock in tests.
//
// Results land in a snapshot file so a later run can be diffed against it:
//   { generatedAt, mode, rounds, egress, totals, vendors, targets }

import { classifyShield, isShielded } from "./shields.js";

export const DEFAULT_ROUNDS = 1;
export const DEFAULT_SETTLE_MS = 12_000;
export const DEFAULT_NAV_TIMEOUT_MS = 45_000;

const MIN_CONTENT_CHARS = 160;

/**
 * Read what the page is, then — when a shield is present — give it a chance to clear before judging.
 *
 * The benchmark measures "can this be automated through", not "does it look clear in the first second", so
 * a challenge is handed to `settleShield` (wait + vendor-specific interaction) and the page is judged on the
 * result. `autoSettle: false` keeps the raw first look, which is the right setting for a control run.
 */
export async function observeTarget(page, {
  settleMs = DEFAULT_SETTLE_MS,
  navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS,
  url,
  autoSettle = true,
  settle = null,
} = {}) {
  let status = null;
  let headers = {};
  let navigationError = null;
  // Kasada (and some others) only prove themselves in subresource requests, not in the document HTML:
  // twitch loads /149e9513-.../p.js from k.twitchcdn.net while the page body carries no marker. Watch
  // request URLs so the classifier sees the same structural evidence a human in DevTools would.
  const subresourceUrls = [];
  // #region agent log
  const dbgNet = [];
  const dbgReq = [];
  const dbgNav = [];
  const dbgCookieT = [];
  let dbgDocGen = 0;
  let dbgStop = false;
  // #endregion
  if (page && typeof page.on === "function") {
    try {
      page.on("request", request => {
        try {
          const href = request.url();
          // #region agent log
          if (dbgReq.length < 60) {
            // Headers are the only place a Kasada solution (x-kpsdk-cd) or a PX beacon payload shows up;
            // a URL-only record cannot distinguish "collector never ran" from "collector ran but was ignored".
            const rq = typeof request.headers === "function" ? request.headers() : {};
            dbgReq.push({
              m: request.method(), u: href.slice(0, 220), t: Date.now(),
              rt: typeof request.resourceType === "function" ? request.resourceType() : "",
              pd: typeof request.postData === "function" && request.postData() ? String(request.postData()).length : 0,
              kct: rq["x-kpsdk-ct"] ? 1 : 0, kcd: rq["x-kpsdk-cd"] ? 1 : 0,
            });
          }
          // #endregion
          if (subresourceUrls.length < 200 && !href.startsWith("data:") && !href.startsWith("blob:")) {
            subresourceUrls.push(href.slice(0, 300));
          }
        } catch {
          /* request object may be gone */
        }
      });
    } catch {
      /* page double without events */
    }
    // #region agent log
    try {
      page.on("response", res => {
        try {
          const req = res.request();
          const u = String(res.url()).slice(0, 220);
          const st = res.status();
          const rt = typeof req.resourceType === "function" ? req.resourceType() : "";
          // #region agent log
          // Record EVERY document navigation regardless of status: a successful 200 reload after a
          // challenge is the whole point of the exercise and must not be invisible.
          if (rt === "document" && dbgNav.length < 30) dbgNav.push({ u, st, t: Date.now() });
          // #endregion
          const interesting = /chl|kpsdk|ips\.js|px-captcha|px-client|px-cloud|collector|challenge|clearance|cdn-cgi/i.test(u);
          if (dbgNet.length < 60 && (st >= 400 || interesting)) {
            const h = typeof res.headers === "function" ? res.headers() : {};
            dbgNet.push({
              m: req.method(), u, st,
              mit: h["cf-mitigated"] || null, srv: h["server"] || null,
              kct: h["x-kpsdk-ct"] || null, kcd: h["x-kpsdk-cd"] || null, kr: h["x-kpsdk-r"] || null,
            });
          }
        } catch {
          /* response object may be gone */
        }
      });
    } catch {
      /* page double without events */
    }
    // #region agent log
    try {
      // Counts main-document replacements: if the pointer probe saw 0 events but the document was
      // replaced, the events landed on the PREVIOUS document and the empty result means nothing.
      page.on("framenavigated", frame => {
        try {
          if (frame === page.mainFrame()) dbgDocGen += 1;
        } catch {
          /* frame may be gone */
        }
      });
    } catch {
      /* page double without events */
    }
    try {
      // A shield cannot clear if its telemetry POST never lands. Failures here (premature EOF from the
      // tunnel) are invisible in the response log because no response is ever produced.
      page.on("requestfailed", req => {
        try {
          const u = String(req.url()).slice(0, 200);
          if (dbgNet.length < 60 && /collector|px-client|px-cloud|cdndex|kpsdk|challenges\.cloudflare/i.test(u)) {
            const err = typeof req.failure === "function" ? req.failure() : null;
            dbgNet.push({ m: req.method(), u, st: "FAILED", mit: null, srv: null, kct: null, kcd: null, kr: (err && err.errorText) || "unknown" });
          }
        } catch {
          /* request object may be gone */
        }
      });
    } catch {
      /* page double without events */
    }
    // #endregion
  }
  // #region agent log
  // Sample the cookie jar for the whole attempt: WHEN a clearance token appears is the difference
  // between "challenge never resolved" and "resolved but we stopped looking too early".
  const dbgSampler = (async () => {
    while (!dbgStop && dbgCookieT.length < 40) {
      try {
        const list = await page.context().cookies();
        dbgCookieT.push({
          t: Date.now(),
          names: list
            .filter(c => /^(cf_|__cf|_px|px|KP_|bm_|akaalb)/i.test(c.name))
            .map(c => `${c.name}:${String(c.value || "").length}`),
        });
      } catch {
        /* page/context may be gone */
      }
      await new Promise(resolve => setTimeout(resolve, 1_500));
    }
  })();
  // #endregion
  try {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: navTimeoutMs });
    if (response && typeof response.status === "function") {
      status = response.status();
      headers = (typeof response.headers === "function" ? response.headers() : {}) || {};
    }
  } catch (error) {
    navigationError = String((error && error.message) || error).slice(0, 300);
  }
  // #region agent log
  const dbgPtr = [];
  if (page && typeof page.evaluate === "function") {
    try {
      await page.evaluate(() => {
        if (window.__lcDbgPtr) return;
        const cap = [];
        window.__lcDbgPtr = cap;
        const pick = t => {
          const id = t && t.id ? "#" + t.id : "";
          const cls = t && t.className && typeof t.className === "string" ? "." + t.className.split(/\s+/).filter(Boolean).slice(0, 2).join(".") : "";
          return ((t && t.tagName ? t.tagName.toLowerCase() : "?") + id + cls).slice(0, 80);
        };
        for (const ev of ["pointerdown", "pointermove", "pointerup", "mousedown", "touchstart", "touchmove", "touchend"]) {
          window.addEventListener(ev, e => {
            // Moves matter only in aggregate. The discrete press/release events are what prove a hold
            // actually happened and where it landed, so keep every one of those and count the moves.
            if (ev === "pointermove" || ev === "touchmove") {
              cap.moves = (cap.moves || 0) + 1;
              return;
            }
            if (cap.length >= 60) return;
            const tgt = e.target;
            cap.push({ ev, tgt: pick(tgt), px: e.pointerType || "", b: e.buttons, x: Math.round(e.clientX), y: Math.round(e.clientY), t: Date.now() });
          }, true);
        }
        cap.moves = 0;
      });
    } catch {
      /* page may have closed */
    }
  }
  // #endregion
  if (settleMs > 0) {
    try {
      await page.waitForTimeout(settleMs);
    } catch {
      /* page may have closed */
    }
  }
  let snapshot = await readSnapshot(page);
  // The request-path evidence belongs to the observation; expose it as `html`-adjacent signal by folding
  // it into a `resources` field the classifier can match structurally.
  const resources = subresourceUrls.join("\n");

  // A visible challenge is not a verdict yet: try to clear it the way a real automation would.
  let settled = null;
  if (autoSettle && settle === null && navigationError === null) {
    const first = classifyShield({
      url: snapshot.url || url,
      title: snapshot.title,
      text: snapshot.text,
      html: snapshot.html,
      status,
      headers,
      cookies: await readCookieNames(page, snapshot.url || url),
      resources,
    });
    if (first.kind === "challenge" || first.kind === "rate-limit") {
      const { settleShield } = await import("./shield-wait.js");
      settled = await settleShield(page, { status, timeoutMs: 25_000, stallMs: 8_000 });
      snapshot = await readSnapshot(page);
    }
  } else if (typeof settle === "function") {
    settled = await settle(page, { status });
    snapshot = await readSnapshot(page);
  }

  const cookies = await readCookieNames(page, snapshot.url || url);
  // #region agent log
  const dbg = (hypothesisId, location, message, data) => {
    fetch("http://127.0.0.1:7431/ingest/ec018c0a-aa2b-467c-a56a-eda3b923d2f3", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "ba69ac" },
      body: JSON.stringify({ sessionId: "ba69ac", runId: "attack-2", hypothesisId, location, message, data, timestamp: Date.now() }),
    }).catch(() => {});
  };
  try {
    dbgStop = true;
    await dbgSampler.catch(() => {});
    let dbgPtrData = null;
    if (page && typeof page.evaluate === "function") {
      try {
        dbgPtrData = await page.evaluate(() => {
          const cap = window.__lcDbgPtr;
          if (!cap) return null;
          return { moves: cap.moves || 0, events: cap.slice(0, 60) };
        });
      } catch {
        dbgPtrData = null;
      }
    }
    let dbgKas = null;
    if (page && typeof page.evaluate === "function") {
      try {
        dbgKas = await page.evaluate(() => ({
          KPSDK: typeof window.KPSDK,
          ips: typeof window.__ipsLoaded !== "undefined" ? String(window.__ipsLoaded) : "n/a",
          keys: Object.keys(window).filter(k => /^kpsdk|^px|^_px/i.test(k)).slice(0, 12),
        }));
      } catch {
        dbgKas = null;
      }
    }
    const tail = (s) => String(s || "").slice(0, 200);
    // #region agent log
    dbg("A|B", "benchmark.js:observeTarget/net", "challenge-related + >=400 responses", { n: dbgNet.length, dbgNet });
    dbg("A|B", "benchmark.js:observeTarget/nav", "ALL document navigations (status + order)", { n: dbgNav.length, dbgNav });
    dbg("A|B", "benchmark.js:observeTarget/head", "final status + deny-layer headers", { status, cfMitigated: headers["cf-mitigated"] || null, server: headers["server"] || null, finalUrl: tail(snapshot.url), title: tail(snapshot.title), navErr: tail(navigationError) });
    dbg("D", "benchmark.js:observeTarget/cookie", "clearance-cookie timeline (1.5s samples)", { samples: dbgCookieT.length, first: dbgCookieT[0] || null, last: dbgCookieT[dbgCookieT.length - 1] || null, dbgCookieT: dbgCookieT.slice(0, 12) });
    dbg("C", "benchmark.js:observeTarget/ptr", "discrete press/release events + move count", { events: dbgPtrData ? dbgPtrData.events.length : 0, moves: dbgPtrData ? dbgPtrData.moves : 0, docGen: dbgDocGen, dbgPtrData: dbgPtrData ? dbgPtrData.events : null, text: tail(snapshot.text) });
    dbg("E", "benchmark.js:observeTarget/kas", "Kasada collector state + x-kpsdk-cd request", { kas: dbgKas, ipsRequested: (subresourceUrls || []).some(u => /ips\.js/i.test(u)), kpsdkReqs: dbgReq.filter(r => r.kct || r.kcd || /ips\.js/i.test(r.u)).map(r => ({ m: r.m, u: r.u.slice(-70), st: r.rt, pd: r.pd, kct: r.kct, kcd: r.kcd })) });
    // #endregion
  } catch {
    /* instrumentation must never break a run */
  }
  // #endregion
  return { status, headers, cookies, snapshot, navigationError, settled, resources };
}

async function readSnapshot(page) {
  try {
    return await page.evaluate(() => {
      const body = document.body;
      const text = body ? body.innerText || "" : "";
      const html = document.documentElement ? document.documentElement.outerHTML : "";
      return {
        title: document.title || "",
        html: html.slice(0, 200_000),
        text: text.slice(0, 4_000),
        url: String(location.href),
        visible: text.length,
      };
    });
  } catch {
    return { title: "", html: "", text: "", url: "", visible: 0 };
  }
}

async function readCookieNames(page, url = null) {
  try {
    const items = await page.context().cookies();
    // `context.cookies()` returns every cookie in the jar, including third-party ones set by embedded
    // widgets (a `__cf_bm` from a donation iframe is not the site's own shield). Keep only the cookies
    // scoped to the site being judged, so a vendor name never leaks in from a third party.
    let host = null;
    try {
      host = new URL(url || page.url()).hostname;
    } catch {
      host = null;
    }
    return items
      .filter(item => {
        if (!host) return true;
        const raw = String(item.domain || "");
        // A cookie record without a domain (some page doubles omit it) is kept; an explicit domain must
        // belong to the site under test so a third-party cookie cannot name the vendor.
        if (!raw) return true;
        const domain = raw.replace(/^\./, "");
        return domain === host || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`);
      })
      .map(item => item.name);
  } catch {
    return [];
  }
}

/**
 * Decide whether one observation counts as a pass.
 *
 * A pass means the site's own content is on screen: no challenge interstitial, no block page, and enough
 * rendered text. `expect: "status"` relaxes the content requirement for pages whose landing markup is not
 * stable across countries (SPA shells, consent walls).
 */
export function judgeObservation(observation, target) {
  const { status, headers, cookies, snapshot, navigationError, resources } = observation;
  const verdict = classifyShield({
    url: snapshot.url || target.url,
    title: snapshot.title,
    text: snapshot.text,
    html: snapshot.html,
    status,
    headers,
    cookies,
    resources,
  });
  const text = String(snapshot.text || "").trim();
  const contentOk = text.length >= MIN_CONTENT_CHARS;
  const shielded = isShielded(verdict) && !(verdict.vendor !== "none" && verdict.embedded === true && verdict.kind === "ok");
  const httpOk = status === null ? navigationError === null : status < 400;
  const passed =
    navigationError === null &&
    !shielded &&
    httpOk &&
    (target.expect === "status" ? true : contentOk);
  return {
    passed,
    verdict,
    observable: {
      status,
      chars: text.length,
      title: String(snapshot.title || "").slice(0, 120),
      finalUrl: String(snapshot.url || "").slice(0, 300),
      navigationError,
      contentOk,
      httpOk,
      shielded,
    },
  };
}
/**
 * Does this outcome look like the *exit* is the problem rather than the page?
 *
 * These are the shapes a different egress can fix: a rate limit, a transport failure (the origin closed or
 * refused the connection), an edge block with 403/429 where the site never even offered a challenge, or a
 * challenge that ran out of time without clearing. Measured on this repo, the same Cloudflare/Kasada/
 * DataDome interstitials clear immediately from a residential exit.
 *
 * `eligible` decides which targets are worth the second attempt at all: the documented blocked list (so the
 * list can be shrunk as targets recover), plus targets carrying `fallbackEgress: true` in their definition
 * (recorded when a target only passes through the residential exit, so trimming the blocked list does not
 * quietly turn the retry off).
 */
export function isEgressSuspect(outcome, { eligible = true } = {}) {
  const kind = outcome?.verdict?.kind;
  const observable = outcome?.observable || {};
  if (kind === "rate-limit") return true;
  if (observable.navigationError) return true;
  if (!eligible) return false;
  if (kind === "block" && [403, 429].includes(observable.status)) return true;
  if (kind === "challenge") return true;
  return false;
}

/** Compact per-egress record kept on an attempt so "which exit won" is in the JSON, not just the log. */
function attemptSummary(egress, outcome) {
  return {
    egress: egress ?? null,
    passed: Boolean(outcome?.passed),
    kind: outcome?.verdict?.kind ?? null,
    status: outcome?.observable?.status ?? null,
    navigationError: outcome?.observable?.navigationError ?? null,
  };
}

/**
 * The vendor most attempts agreed on. A single observation is not evidence (the same exit can name one
 * vendor on one visit and another on the next), so the snapshot records the dominant verdict and the CLI
 * compares that against the hand-written label. Ties break by first appearance, then by count.
 */
export function dominantVendor(attempts) {
  const counts = new Map();
  for (const attempt of attempts || []) {
    const vendor = attempt && attempt.vendor;
    if (!vendor) continue;
    counts.set(vendor, (counts.get(vendor) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [vendor, count] of counts) {
    if (count > bestCount) {
      best = vendor;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Run the benchmark.
 *
 * @param {object} options
 * @param {Array} options.targets            target list (defaults to the caller's own)
 * @param {() => Promise<object>} options.createPage  returns a page-like object; may be called per attempt
 * @param {() => Promise<object>} [options.createRetryPage]  fallback-egress factory; when set, an attempt that
 *   looks like the exit is the problem is repeated once through it
 * @param {(page:object) => Promise<void>} [options.closePage]  cleanup for a page/context created above
 * @param {number} [options.rounds]
 * @param {number} [options.settleMs]
 * @param {string} [options.mode]            label for the snapshot ("sdk" | "stock" | ...)
 * @param {string} [options.egress]          free-form egress label (proxy, IP, region)
 * @param {string} [options.retryEgress]     label for the fallback egress
 * @param {Set<string>} [options.blockedIds] ids documented as blocked (enables the block-with-403 retry)
 * @param {(event:object)=>void} [options.onResult] progress callback
 * @param {(ms:number)=>Promise<void>} [options.sleep]  injectable wait between attempts
 */
export async function runBenchmark({
  targets,
  createPage,
  createRetryPage = null,
  closePage,
  rounds = DEFAULT_ROUNDS,
  settleMs = DEFAULT_SETTLE_MS,
  navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS,
  mode = "sdk",
  transport = "launch",
  egress = null,
  retryEgress = "fallback",
  blockedIds = null,
  onResult,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  betweenAttemptsMs = 1_500,
  autoSettle = true,
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0) throw new TypeError("runBenchmark requires a non-empty targets list");
  if (typeof createPage !== "function") throw new TypeError("runBenchmark requires a createPage factory");
  if (!Number.isInteger(rounds) || rounds < 1) throw new TypeError("rounds must be a positive integer");

  const startedAt = new Date().toISOString();
  const blockSet = blockedIds instanceof Set ? blockedIds : Array.isArray(blockedIds) ? new Set(blockedIds) : null;
  const results = [];
  for (const target of targets) {
    const attempts = [];
    for (let round = 1; round <= rounds; round++) {
      const runOnce = async (factory, egressLabel) => {
        let page = null;
        try {
          page = await factory();
          const observation = await observeTarget(page, { settleMs, navTimeoutMs, url: target.url, autoSettle });
          const outcome = judgeObservation(observation, target);
          return { outcome, observation, egress: egressLabel };
        } catch (error) {
          return {
            outcome: {
              passed: false,
              verdict: { vendor: "none", kind: "error", confidence: 0, embedded: false, evidence: [], status: null },
              observable: { status: null, chars: 0, title: "", finalUrl: "", navigationError: String((error && error.message) || error).slice(0, 300), contentOk: false, httpOk: false, shielded: false },
            },
            observation: null,
            egress: egressLabel,
          };
        } finally {
          if (page && typeof closePage === "function") {
            try {
              await closePage(page);
            } catch {
              /* already gone */
            }
          }
        }
      };

      let first = await runOnce(createPage, egress || "direct");
      const egressAttempts = [attemptSummary(first.egress, first.outcome)];
      let final = first;
      const eligible = target.fallbackEgress === true || !blockSet || blockSet.has(target.id);
      if (typeof createRetryPage === "function" && isEgressSuspect(first.outcome, { eligible })) {
        first = await runOnce(createRetryPage, retryEgress || "fallback");
        egressAttempts.push(attemptSummary(first.egress, first.outcome));
        // A transport drop on the fallback (ERR_ABORTED / premature EOF from the proxy) is not a verdict
        // about the site; one more try is cheaper than recording a failure that came from the tunnel.
        if (first.outcome.observable.navigationError && !first.outcome.passed) {
          first = await runOnce(createRetryPage, retryEgress || "fallback");
          egressAttempts.push(attemptSummary(first.egress, first.outcome));
        }
        final = first;
      }

      const outcome = final.outcome;
      const observation = final.observation;
      const record = {
        round,
        passed: outcome.passed,
        vendor: outcome.verdict.vendor,
        kind: outcome.verdict.kind,
        expectedVendor: target.vendor,
        vendorMatched: outcome.verdict.vendor === target.vendor,
        confidence: outcome.verdict.confidence,
        evidence: outcome.verdict.evidence,
        egressUsed: final.egress,
        egressAttempts,
        settled: observation && observation.settled
          ? { cleared: observation.settled.cleared, reason: observation.settled.reason, actions: observation.settled.actions, waitedMs: observation.settled.waitedMs }
          : null,
        observable: outcome.observable,
      };
      attempts.push(record);
      if (typeof onResult === "function") {
        try {
          onResult({ target, round, record });
        } catch {
          /* progress callbacks must not break a run */
        }
      }
      if (betweenAttemptsMs > 0) await sleep(betweenAttemptsMs);
    }
    const passes = attempts.filter(item => item.passed).length;
    results.push({
      id: target.id,
      vendor: target.vendor,
      observedVendor: dominantVendor(attempts),
      url: target.url,
      expect: target.expect,
      attempts,
      passes,
      rounds,
      passRate: passes / rounds,
    });
  }

  return summarize({ results, startedAt, mode, transport, rounds, egress, retryEgress });
}

/** Aggregate per-target results into vendor and overall totals. */
export function summarize({ results, startedAt, mode, transport = "launch", rounds, egress, retryEgress = null }) {
  const vendors = {};
  for (const item of results) {
    const bucket = (vendors[item.vendor] ||= { targets: 0, attempts: 0, passes: 0, targetPasses: 0 });
    bucket.targets += 1;
    bucket.attempts += item.rounds;
    bucket.passes += item.passes;
    if (item.passes > 0) bucket.targetPasses += 1;
  }
  for (const bucket of Object.values(vendors)) {
    bucket.passRate = bucket.attempts ? bucket.passes / bucket.attempts : 0;
    bucket.targetPassRate = bucket.targets ? bucket.targetPasses / bucket.targets : 0;
  }
  const attempts = results.reduce((sum, item) => sum + item.rounds, 0);
  const passes = results.reduce((sum, item) => sum + item.passes, 0);
  const solvedTargets = results.filter(item => item.passes > 0).length;
  return {
    generatedAt: new Date().toISOString(),
    startedAt,
    mode,
    transport,
    rounds,
    egress,
    retryEgress,
    totals: {
      targets: results.length,
      attempts,
      passes,
      passRate: attempts ? passes / attempts : 0,
      solvedTargets,
      solvedTargetRate: results.length ? solvedTargets / results.length : 0,
    },
    vendors,
    targets: results,
    vendorDrift: vendorDrift(results),
  };
}

/**
 * Targets whose measured (dominant) vendor disagrees with the hand-written label. The label is a claim;
 * the classifier is an observation; when they part ways the table must say so instead of quietly
 * bucketing the target under a vendor it does not run. Pure, so the CLI and a test share it.
 */
export function vendorDrift(results) {
  const drift = [];
  for (const item of results || []) {
    if (!item || !item.observedVendor) continue;
    if (item.observedVendor === item.vendor) continue;
    drift.push({
      id: item.id,
      vendor: item.vendor,
      observedVendor: item.observedVendor,
      passes: item.passes,
      rounds: item.rounds,
    });
  }
  return drift;
}

/**
 * Format a snapshot as the CLI table. Pure (no I/O) so the drift warning can be tested without a browser.
 * `seen` is the measured vendor; `!` marks a target whose label and measurement disagree.
 */
export function formatSnapshotTable(snapshot) {
  const lines = [];
  const pad = (text, width) => String(text).padEnd(width);
  const driftIds = new Set((snapshot.vendorDrift || []).map(item => item.id));
  lines.push(`${pad("target", 22)} ${pad("vendor", 12)} ${pad("seen", 12)} ${pad("pass", 8)} ${pad("egress", 14)} ${pad("kinds", 30)} title`);
  for (const target of snapshot.targets) {
    const kinds = [...new Set(target.attempts.map(item => item.kind))].join("/");
    const egresses = [...new Set(target.attempts.map(item => item.egressUsed || "-").filter(Boolean))].join("/");
    const last = target.attempts[target.attempts.length - 1];
    const title = last ? last.observable.title : "";
    const seen = `${target.observedVendor || "-"}${driftIds.has(target.id) ? " !" : ""}`;
    lines.push(`${pad(target.id, 22)} ${pad(target.vendor, 12)} ${pad(seen, 12)} ${pad(`${target.passes}/${target.rounds}`, 8)} ${pad(egresses, 14)} ${pad(kinds, 30)} ${title}`);
  }
  const t = snapshot.totals;
  lines.push("");
  lines.push(`overall: ${t.solvedTargets}/${t.targets} targets solved, ${t.passes}/${t.attempts} attempts (${(t.passRate * 100).toFixed(0)}%)`);
  for (const [vendor, bucket] of Object.entries(snapshot.vendors)) {
    lines.push(`  ${pad(vendor, 12)} ${bucket.targetPasses}/${bucket.targets} targets, ${bucket.passes}/${bucket.attempts} attempts`);
  }
  if (snapshot.vendorDrift && snapshot.vendorDrift.length > 0) {
    lines.push("");
    lines.push("WARNING: label/observation drift (target `vendor` disagrees with the measured verdict):");
    for (const item of snapshot.vendorDrift) {
      lines.push(`  ${pad(item.id, 22)} labelled=${item.vendor} measured=${item.observedVendor} (${item.passes}/${item.rounds})`);
    }
  }
  return lines.join("\n");
}

/** Targets that never passed in this snapshot and never failed on a retryable condition. */
export function permanentlyBlocked(snapshot) {
  return snapshot.targets
    .filter(target => target.passes === 0)
    .map(target => {
      const kinds = [...new Set(target.attempts.map(item => item.kind))];
      const last = target.attempts[target.attempts.length - 1];
      return {
        id: target.id,
        vendor: target.vendor,
        url: target.url,
        kinds,
        status: last ? last.observable.status : null,
        title: last ? last.observable.title : "",
        evidence: last ? last.evidence : [],
      };
    });
}

/**
 * Split never-passed targets into "already documented as blocked" (expected, not a regression) and "new".
 *
 * `blockedTargets` is the `blocked-targets.json` list. Expected failures stay visible but do not fail a gate;
 * a target that starts passing is also reported so the list can be shrunk instead of quietly rotting.
 */
export function auditAgainstBlockedList(snapshot, blockedTargets = []) {
  const blockedById = new Map(blockedTargets.map(item => [item.id, item]));
  const failed = permanentlyBlocked(snapshot);
  const expected = [];
  const unexpected = [];
  for (const item of failed) {
    if (blockedById.has(item.id)) expected.push({ ...item, reason: blockedById.get(item.id).reason });
    else unexpected.push(item);
  }
  const nowPassing = [];
  for (const target of snapshot.targets) {
    if (target.passes > 0 && blockedById.has(target.id)) {
      nowPassing.push({ id: target.id, passRate: target.passRate, reason: blockedById.get(target.id).reason });
    }
  }
  return { expected, unexpected, nowPassing };
}

/** Diff two snapshots so a regression is visible per target instead of as one average. */
export function diffSnapshots(before, after) {
  const mapBefore = new Map((before?.targets || []).map(item => [item.id, item]));
  const changes = [];
  for (const target of after?.targets || []) {
    const prior = mapBefore.get(target.id);
    if (!prior) {
      changes.push({ id: target.id, change: "added", before: null, after: target.passRate });
      continue;
    }
    if (prior.passRate !== target.passRate) {
      changes.push({
        id: target.id,
        change: target.passRate > prior.passRate ? "improved" : "regressed",
        before: prior.passRate,
        after: target.passRate,
      });
    }
  }
  for (const [id, prior] of mapBefore) {
    if (!(after?.targets || []).some(item => item.id === id)) changes.push({ id, change: "removed", before: prior.passRate, after: null });
  }
  return {
    changed: changes.length > 0,
    changes,
    before: before?.totals || null,
    after: after?.totals || null,
  };
}
