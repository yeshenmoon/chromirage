// Cross-shield benchmark runner.
//
// One target per attempt: navigate, settle, observe, classify the shield, judge whether the page is
// usable. Repeats each target `rounds` times because shield verdicts swing with exit reputation and
// timing (the `nopecha` runs in this repo swing from 0/5 to 3/3 within minutes), so a single run must
// never be read as a pass rate.
//
// `runBenchmark()` is pure orchestration: the caller passes a `createPage` factory, so the same code
// drives the SDK, stock Playwright (a control), or a mock in tests.
//
// Results land in a snapshot file so a later run can be diffed against it:
//   { generatedAt, mode, rounds, egress, totals, vendors, targets }

import { classifyShield, isShielded } from "./shields.js";

export const DEFAULT_ROUNDS = 2;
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
  try {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: navTimeoutMs });
    if (response && typeof response.status === "function") {
      status = response.status();
      headers = (typeof response.headers === "function" ? response.headers() : {}) || {};
    }
  } catch (error) {
    navigationError = String((error && error.message) || error).slice(0, 300);
  }
  if (settleMs > 0) {
    try {
      await page.waitForTimeout(settleMs);
    } catch {
      /* page may have closed */
    }
  }
  let snapshot = await readSnapshot(page);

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
      cookies: await readCookieNames(page),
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

  const cookies = await readCookieNames(page);
  return { status, headers, cookies, snapshot, navigationError, settled };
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

async function readCookieNames(page) {
  try {
    return (await page.context().cookies()).map(item => item.name);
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
  const { status, headers, cookies, snapshot, navigationError } = observation;
  const verdict = classifyShield({
    url: snapshot.url || target.url,
    title: snapshot.title,
    text: snapshot.text,
    html: snapshot.html,
    status,
    headers,
    cookies,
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
 * Run the benchmark.
 *
 * @param {object} options
 * @param {Array} options.targets            target list (defaults to the caller's own)
 * @param {() => Promise<object>} options.createPage  returns a page-like object; may be called per attempt
 * @param {(page:object) => Promise<void>} [options.closePage]  cleanup for a page/context created above
 * @param {number} [options.rounds]
 * @param {number} [options.settleMs]
 * @param {string} [options.mode]            label for the snapshot ("sdk" | "stock" | ...)
 * @param {string} [options.egress]          free-form egress label (proxy, IP, region)
 * @param {(event:object)=>void} [options.onResult] progress callback
 * @param {(ms:number)=>Promise<void>} [options.sleep]  injectable wait between attempts
 */
export async function runBenchmark({
  targets,
  createPage,
  closePage,
  rounds = DEFAULT_ROUNDS,
  settleMs = DEFAULT_SETTLE_MS,
  navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS,
  mode = "sdk",
  egress = null,
  onResult,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  betweenAttemptsMs = 1_500,
  autoSettle = true,
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0) throw new TypeError("runBenchmark requires a non-empty targets list");
  if (typeof createPage !== "function") throw new TypeError("runBenchmark requires a createPage factory");
  if (!Number.isInteger(rounds) || rounds < 1) throw new TypeError("rounds must be a positive integer");

  const startedAt = new Date().toISOString();
  const results = [];
  for (const target of targets) {
    const attempts = [];
    for (let round = 1; round <= rounds; round++) {
      let page = null;
      let outcome;
      let observation = null;
      try {
        page = await createPage();
        observation = await observeTarget(page, { settleMs, navTimeoutMs, url: target.url, autoSettle });
        outcome = judgeObservation(observation, target);
      } catch (error) {
        outcome = {
          passed: false,
          verdict: { vendor: "none", kind: "error", confidence: 0, embedded: false, evidence: [], status: null },
          observable: { status: null, chars: 0, title: "", finalUrl: "", navigationError: String((error && error.message) || error).slice(0, 300), contentOk: false, httpOk: false, shielded: false },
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
      const record = {
        round,
        passed: outcome.passed,
        vendor: outcome.verdict.vendor,
        kind: outcome.verdict.kind,
        expectedVendor: target.vendor,
        vendorMatched: outcome.verdict.vendor === target.vendor,
        confidence: outcome.verdict.confidence,
        evidence: outcome.verdict.evidence,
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
      url: target.url,
      expect: target.expect,
      attempts,
      passes,
      rounds,
      passRate: passes / rounds,
    });
  }

  return summarize({ results, startedAt, mode, rounds, egress });
}

/** Aggregate per-target results into vendor and overall totals. */
export function summarize({ results, startedAt, mode, rounds, egress }) {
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
    rounds,
    egress,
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
  };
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
