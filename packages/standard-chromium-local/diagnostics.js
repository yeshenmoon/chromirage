import {
  CLEARANCE_RECHALLENGE_CODE,
  attributeClearanceRechallenge,
  describeClearance,
  readChallengeState,
} from "./clearance.js";
import { classifyShield } from "./shields.js";

const INTERSTITIAL_TITLE_PATTERNS = [
  /just a moment/i,
  /attention required/i,
  /checking your browser/i,
  /please wait.*redirected/i,
  /one more step/i,
  /verify you are human/i,
  /security check/i,
  /ddos-guard/i,
];

const INTERSTITIAL_BODY_PATTERNS = [
  /cdn-cgi\/challenge-platform/i,
  /cf-browser-verification/i,
  /_cf_chl_opt/i,
  /challenge-running/i,
  /turnstile\/v0\/api\.js/i,
  /checking if the site connection is secure/i,
  /enable javascript and cookies to continue/i,
  /ray id:/i,
];

const BLOCKED_TITLE_PATTERNS = [
  /access denied/i,
  /you have been blocked/i,
  /403 forbidden/i,
  /request blocked/i,
  /error 1020/i,
  /error 1015/i,
];

const BLOCKED_BODY_PATTERNS = [
  /sorry,\s*you have been blocked/i,
  /you are unable to access/i,
  /access to this page has been denied/i,
  /automated access/i,
  /error 1020/i,
];

const PROXY_ERROR_PATTERNS = [
  /ERR_PROXY_/i,
  /ERR_TUNNEL_CONNECTION_FAILED/i,
  /ERR_NO_SUPPORTED_PROXIES/i,
  /ERR_SOCKS_CONNECTION_FAILED/i,
  /ERR_UNEXPECTED_PROXY_AUTH/i,
  /ProxyUnreachableError/i,
];

const TRANSPORT_DISCONNECT_PATTERNS = [
  /ERR_CONNECTION_CLOSED/i,
  /ERR_CONNECTION_RESET/i,
  /ERR_EMPTY_RESPONSE/i,
  /ERR_CONNECTION_ABORTED/i,
  /ERR_TUNNEL_CONNECTION_FAILED/i,
];

const TLS_CERT_ERROR_PATTERN = /\b(ERR_CERT_[A-Z0-9_]+)\b/;

const ACTIVE_CHALLENGE_PATTERNS = [
  /cdn-cgi\/challenge-platform/i,
  /_cf_chl_opt/i,
  /challenge-running/i,
  /turnstile\/v0\/api\.js/i,
  /checking if the site connection is secure/i,
];

export const DEFAULT_SETTLE_MS = 30_000;
export const DEFAULT_MAX_SETTLE_MS = 45_000;
export const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 2_000;
export const RETRYABLE_STATUSES = Object.freeze(["network_error", "timeout"]);

const TIMEOUT_PATTERNS = [
  /Timeout \d+ms exceeded/i,
  /ERR_TIMED_OUT/i,
  /ERR_CONNECTION_TIMED_OUT/i,
  /Navigation timeout/i,
];

function normalizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [key, value] of Object.entries(headers)) {
    out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

function summarizeHeaders(lowerHeaders) {
  const summary = {};
  if (lowerHeaders.server) summary.server = lowerHeaders.server;
  if (lowerHeaders["cf-ray"]) summary.cfRay = lowerHeaders["cf-ray"];
  if (lowerHeaders["cf-mitigated"]) summary.cfMitigated = lowerHeaders["cf-mitigated"];
  if (lowerHeaders["content-type"]) summary.contentType = lowerHeaders["content-type"];
  return summary;
}

/**
 * Pure classification helper for observed navigation state.
 * Strictly observational: reports what the browser received without performing any bypass or interaction.
 */
export function classifyPageObservation(input = {}) {
  const classification = { hint: null, attribution: null, ...classifyInner(input) };
  // Cross-vendor shield identity, independent of the Cloudflare-centric interstitial rules above: it names
  // which bot-management product handled the response (DataDome, Akamai, Kasada, ...) and whether the page
  // is a solvable challenge or a hard block, so callers can decide to wait rather than retry blindly.
  classification.shield = classifyShield({
    url: input.finalUrl,
    title: input.title,
    text: input.text,
    html: input.htmlSnippet,
    status: input.httpStatus,
    headers: input.headers,
    cookies: input.cookies,
  });
  return classification;
}

function proxyUpstreamCount(proxyDiagnostics) {
  if (!proxyDiagnostics) return 0;
  if (Number.isFinite(proxyDiagnostics.upstreamCount)) return proxyDiagnostics.upstreamCount;
  const lists = [proxyDiagnostics.httpsUpstreams, proxyDiagnostics.httpUpstreams].filter(Array.isArray);
  return Math.max(0, ...lists.map(list => new Set(list).size));
}

function describeCaTrustForHint(caTrust) {
  const count = caTrust?.certificateCount ?? caTrust?.certificates?.length ?? 0;
  return `caCertPath ${caTrust?.path ? `"${caTrust.path}" ` : ""}(${count} certificate${count === 1 ? "" : "s"})`;
}

function classifyTlsError(code, caTrust) {
  const indicators = ["tls-error"];
  indicators.push(code === "ERR_CERT_AUTHORITY_INVALID" ? "tls-cert-authority-invalid" : `tls-${code.toLowerCase().replace(/_/g, "-")}`);
  let hint;
  if (code === "ERR_CERT_AUTHORITY_INVALID") {
    if (caTrust) {
      hint =
        `Chromium rejected the certificate chain (${code}) even though ${describeCaTrustForHint(caTrust)} is configured. ` +
        "Chromium only matches the pinned SPKI hashes against certificates actually served in the TLS chain, and servers or " +
        "TLS-inspecting proxies normally do not send their root CA. Add the presented leaf or intermediate certificate to the PEM " +
        "bundle, or use ignoreHTTPSErrors: true as a last resort.";
    } else {
      hint =
        `The target, or a TLS-inspecting egress proxy, presented a certificate issued by a CA that Chromium does not trust (${code}). ` +
        "If a sandbox egress proxy re-signs HTTPS traffic, pass its CA PEM via caCertPath (JS) / ca_cert_path (Python) / --ca-cert <pem> " +
        "(network-doctor); that trusts only the supplied CA's public key. ignoreHTTPSErrors: true disables verification entirely and is not recommended.";
    }
  } else {
    hint =
      `Chromium rejected the server certificate (${code}). Check the system clock, the hostname, and whether a TLS-inspecting proxy ` +
      "is re-signing traffic; ignoreHTTPSErrors: true skips verification but is not recommended.";
  }
  return { status: "tls_error", indicators, hint, attribution: "tls" };
}

function classifyTransportDisconnect(msg, proxyDiagnostics, proxyProbe, proxyErrorDuringNavigation) {
  const indicators = [];
  const upstreamCount = proxyUpstreamCount(proxyDiagnostics);
  const single = upstreamCount <= 1;
  const lifetimeFailure = Boolean(
    proxyDiagnostics && (proxyDiagnostics.errorCount > 0 || proxyDiagnostics.lastError)
  );
  const freshFailure = proxyErrorDuringNavigation === undefined ? lifetimeFailure : Boolean(proxyErrorDuringNavigation);
  const probeDead = proxyProbe?.allUnreachable === true;
  const probeAlive = proxyProbe?.anyReachable === true;
  const lastErr = proxyDiagnostics?.lastError || null;
  const server = lastErr?.upstream && lastErr.upstream !== "direct"
    ? lastErr.upstream
    : (proxyDiagnostics?.activeHttpsUpstream || proxyDiagnostics?.activeHttpUpstream || "the upstream proxy");

  if (probeDead || freshFailure) {
    indicators.push("proxy-upstream-disconnect");
    if (probeAlive) {
      indicators.push("proxy-transient-failure");
    } else {
      indicators.push("proxy-mid-session-dead");
    }
    if (single) indicators.push("single-proxy-no-fallback");
    const failoverText = single
      ? "Only one proxy was configured, so there was no failover target; configure several proxies (proxy: [a, b]) to survive a proxy death."
      : `Failover was configured across ${upstreamCount} proxies, but none of them accepted connections.`;
    const state = probeDead
      ? "a live probe confirms it is no longer reachable"
      : (probeAlive
        ? "it answers probes again, so the outage may have been transient"
        : "the local bridge recorded upstream connect/reset errors during this navigation");
    return {
      status: "proxy_error",
      indicators,
      attribution: "proxy",
      hint:
        `Chromium reported ${msg.match(/ERR_[A-Z_]+/)?.[0] || "a transport disconnect"}: ${server} became unreachable mid-session ` +
        `(${state}). ${failoverText}`,
    };
  }
  if (probeAlive && proxyErrorDuringNavigation === false) {
    indicators.push("navigation-error", "proxy-upstream-alive");
    return {
      status: "network_error",
      indicators,
      attribution: "target-or-network",
      hint: "The upstream proxy still answers probes and recorded no errors during this navigation, so the target or the network path beyond the proxy closed the connection.",
    };
  }
  return null;
}

function classifyInner({
  httpStatus = null,
  headers = {},
  title = "",
  htmlSnippet = "",
  finalUrl = "",
  errorMessage = null,
  proxyDiagnostics = null,
  proxyProbe = null,
  proxyErrorDuringNavigation = undefined,
  caTrust = null,
} = {}) {
  const lowerHeaders = normalizeHeaders(headers);
  const indicators = [];

  if (errorMessage) {
    const msg = String(errorMessage);
    if (PROXY_ERROR_PATTERNS.some(re => re.test(msg))) {
      indicators.push("proxy-transport-error");
      const upstreamCount = proxyUpstreamCount(proxyDiagnostics);
      const single = upstreamCount <= 1;
      if (proxyDiagnostics && single) indicators.push("single-proxy-no-fallback");
      const probeDead = proxyProbe?.allUnreachable === true;
      const everWorked = Number(proxyDiagnostics?.successCount) > 0;
      let hint =
        "Chromium could not establish a connection through the configured proxy. Verify the proxy is running, reachable, and accepts the supplied credentials.";
      if (probeDead && everWorked) {
        indicators.push("proxy-mid-session-dead");
        hint =
          `Chromium reported ${msg.match(/ERR_[A-Z_]+/)?.[0] || "a proxy error"}: the upstream proxy worked earlier in this session but is now unreachable (a live probe confirms it). ` +
          (single
            ? "Only one proxy was configured, so there was no failover target; configure several proxies (proxy: [a, b]) to survive a proxy death."
            : `Failover was configured across ${upstreamCount} proxies, but none of them accepted connections.`);
      } else if (probeDead) {
        indicators.push("proxy-unreachable");
      }
      if (proxyDiagnostics?.lastError) {
        hint += ` Last bridge error: ${proxyDiagnostics.lastError.message}${proxyDiagnostics.lastError.note ? ` (${proxyDiagnostics.lastError.note})` : ""}.`;
      }
      return { status: "proxy_error", indicators, attribution: "proxy", hint };
    }
    const tlsMatch = TLS_CERT_ERROR_PATTERN.exec(msg);
    if (tlsMatch) {
      return classifyTlsError(tlsMatch[1], caTrust);
    }
    if (proxyDiagnostics && TRANSPORT_DISCONNECT_PATTERNS.some(re => re.test(msg))) {
      const verdict = classifyTransportDisconnect(msg, proxyDiagnostics, proxyProbe, proxyErrorDuringNavigation);
      if (verdict) return verdict;
    }
    if (TIMEOUT_PATTERNS.some(re => re.test(msg))) {
      indicators.push("navigation-timeout");
      return { status: "timeout", indicators };
    }
    indicators.push("navigation-error");
    return { status: "network_error", indicators };
  }

  const cfMitigated = (lowerHeaders["cf-mitigated"] || "").toLowerCase();
  if (cfMitigated.includes("challenge")) indicators.push("header:cf-mitigated=challenge");
  if (/\/cdn-cgi\/challenge-platform/i.test(finalUrl || "")) indicators.push("url:cdn-cgi-challenge");

  const titleText = String(title || "");
  const bodyText = String(htmlSnippet || "");

  let hasInterstitialTitle = false;
  for (const re of INTERSTITIAL_TITLE_PATTERNS) {
    if (re.test(titleText)) {
      hasInterstitialTitle = true;
      indicators.push(`title:${re.source}`);
      break;
    }
  }
  let hasInterstitialBody = false;
  for (const re of INTERSTITIAL_BODY_PATTERNS) {
    if (re.test(bodyText)) {
      hasInterstitialBody = true;
      indicators.push(`html:${re.source}`);
      break;
    }
  }

  if (cfMitigated.includes("challenge") || hasInterstitialTitle || hasInterstitialBody) {
    // Distinguish hard block ("Attention Required!" with "you have been blocked") from interstitial wait.
    const isHardBlock =
      BLOCKED_TITLE_PATTERNS.some(re => re.test(titleText)) ||
      BLOCKED_BODY_PATTERNS.some(re => re.test(bodyText));
    if (isHardBlock && !cfMitigated.includes("challenge") && !/cdn-cgi\/challenge-platform|_cf_chl_opt/i.test(bodyText)) {
      indicators.push("hard-block-content");
      return { status: "blocked", indicators };
    }
    return { status: "interstitial", indicators };
  }

  if (
    BLOCKED_TITLE_PATTERNS.some(re => re.test(titleText)) ||
    BLOCKED_BODY_PATTERNS.some(re => re.test(bodyText))
  ) {
    indicators.push("blocked-page-marker");
    return { status: "blocked", indicators };
  }

  if (typeof httpStatus === "number") {
    if (httpStatus === 403 || httpStatus === 429 || httpStatus === 451) {
      indicators.push(`http:${httpStatus}`);
      return { status: "blocked", indicators };
    }
    if (httpStatus === 407 || httpStatus === 502 || httpStatus === 504) {
      if (proxyDiagnostics && (proxyDiagnostics.errorCount > 0 || proxyDiagnostics.lastError)) {
        indicators.push(`proxy-http:${httpStatus}`);
        return { status: "proxy_error", indicators };
      }
      indicators.push(`http:${httpStatus}`);
      return { status: "network_error", indicators };
    }
    if (httpStatus >= 500) {
      indicators.push(`http:${httpStatus}`);
      return { status: "network_error", indicators };
    }
  }

  return { status: "ok", indicators };
}

async function readPageSnapshot(page) {
  let title = "";
  let htmlSnippet = "";
  let finalUrl = "";
  try {
    finalUrl = page.url();
  } catch { /* ignore */ }
  try {
    title = await page.title();
  } catch { /* ignore */ }
  try {
    const content = await page.content();
    htmlSnippet = typeof content === "string" ? content.slice(0, 16384) : "";
  } catch { /* ignore */ }

  let cookiesPresent = [];
  let cookieList = [];
  try {
    const ctx = typeof page.context === "function" ? page.context() : null;
    if (ctx && typeof ctx.cookies === "function" && finalUrl && /^https?:\/\//i.test(finalUrl)) {
      const cookies = await ctx.cookies([finalUrl]);
      cookieList = Array.isArray(cookies) ? cookies : [];
      cookiesPresent = cookieList
        .map(c => c.name)
        .filter(name => /cf_clearance|__cf_bm|datadome|_abck/i.test(name));
    }
  } catch { /* ignore */ }

  return { title, htmlSnippet, finalUrl, cookiesPresent, cookieList };
}

function readSource(source) {
  if (!source) return null;
  if (typeof source === "function") {
    try {
      return source() ?? null;
    } catch {
      return null;
    }
  }
  return source;
}

function getProxySnapshot(proxyDiagnostics) {
  return readSource(proxyDiagnostics);
}

function contextOf(page) {
  try {
    return typeof page.context === "function" ? page.context() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve where proxy diagnostics / probes / CA trust info come from: explicit options win
 * (`false` disables), otherwise the helpers that `launch*` attach to the page's context or browser.
 */
function resolveBridgeHandle(page, optionValue, attachedName) {
  if (optionValue === false) return null;
  if (optionValue !== undefined && optionValue !== null) return optionValue;
  for (const holder of [page, contextOf(page)]) {
    if (holder && typeof holder[attachedName] === "function") {
      return holder[attachedName].bind(holder);
    }
  }
  return null;
}

function normalizeNonNegative(value, fallback, label) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a finite, non-negative number`);
  }
  return value;
}

function hasActiveChallengeMarkers(snap) {
  return ACTIVE_CHALLENGE_PATTERNS.some(re => re.test(snap.htmlSnippet || ""));
}

function snapshotSignature(snap) {
  return `${snap.finalUrl}|${snap.title}|${(snap.htmlSnippet || "").length}`;
}

async function diagnoseOnce(page, url, options, settings) {
  const { timeoutMs, settleMs, maxSettleMs, pollIntervalMs, waitUntil } = settings;
  const startedAt = Date.now();
  const consoleErrors = [];
  const failedRequests = [];
  const canListen = typeof page.on === "function" && typeof page.off === "function";
  const captureConsole = Boolean(options.captureConsole);
  const captureFailedRequests = Boolean(options.captureFailedRequests);
  const screenshotOnFailurePath = options.screenshotOnFailurePath || null;

  const onConsole = msg => {
    if (consoleErrors.length >= 50) return;
    try {
      const type = typeof msg.type === "function" ? msg.type() : msg.type;
      if (type === "error") {
        consoleErrors.push({
          type: "console.error",
          text: typeof msg.text === "function" ? msg.text() : String(msg.text || ""),
        });
      }
    } catch { /* ignore */ }
  };
  const onPageError = err => {
    if (consoleErrors.length >= 50) return;
    consoleErrors.push({
      type: "pageerror",
      text: err?.message || String(err),
    });
  };
  const onRequestFailed = req => {
    if (failedRequests.length >= 50) return;
    try {
      const failure = typeof req.failure === "function" ? req.failure() : req.failure;
      failedRequests.push({
        url: typeof req.url === "function" ? req.url() : String(req.url || ""),
        method: typeof req.method === "function" ? req.method() : String(req.method || ""),
        resourceType: typeof req.resourceType === "function" ? req.resourceType() : String(req.resourceType || ""),
        errorText: failure?.errorText || (typeof failure === "string" ? failure : null),
      });
    } catch { /* ignore */ }
  };

  if (canListen && captureConsole) {
    page.on("console", onConsole);
    page.on("pageerror", onPageError);
  }
  if (canListen && captureFailedRequests) {
    page.on("requestfailed", onRequestFailed);
  }

  async function maybeSaveFailureScreenshot(status) {
    if (!screenshotOnFailurePath || status === "ok" || typeof page.screenshot !== "function") {
      return null;
    }
    try {
      await page.screenshot({ path: screenshotOnFailurePath, fullPage: false });
      return screenshotOnFailurePath;
    } catch {
      return null;
    }
  }

  const proxySource = resolveBridgeHandle(page, options.proxyDiagnostics, "proxyDiagnostics");
  const probeSource = resolveBridgeHandle(page, options.proxyProbe, "proxyProbe");
  const caTrustSource = resolveBridgeHandle(page, options.caTrust, "caTrust");
  const caTrust = readSource(caTrustSource);
  const before = getProxySnapshot(proxySource);
  const errorCountBefore = Number.isFinite(before?.errorCount) ? before.errorCount : null;

  try {
    let response = null;
    let errorMessage = null;
    let httpStatus = null;
    let lowerHeaders = {};

    try {
      response = await page.goto(url, { waitUntil, timeout: timeoutMs });
      if (response) {
        httpStatus = response.status();
        try {
          lowerHeaders = normalizeHeaders(await response.allHeaders());
        } catch {
          lowerHeaders = normalizeHeaders(response.headers());
        }
      }
    } catch (err) {
      errorMessage = err?.message || String(err);
    }

    if (errorMessage) {
      const proxySnap = getProxySnapshot(proxySource);
      let proxyErrorDuringNavigation;
      if (proxySnap) {
        if (errorCountBefore !== null && Number.isFinite(proxySnap.errorCount)) {
          proxyErrorDuringNavigation = proxySnap.errorCount > errorCountBefore;
        } else if (proxySnap.lastError?.timestamp) {
          proxyErrorDuringNavigation = Date.parse(proxySnap.lastError.timestamp) >= startedAt - 5;
        }
      }

      let proxyProbe = null;
      const isDisconnect = TRANSPORT_DISCONNECT_PATTERNS.some(re => re.test(errorMessage));
      if (
        isDisconnect &&
        proxySnap &&
        proxyUpstreamCount(proxySnap) > 0 &&
        options.probeProxyOnDisconnect !== false &&
        typeof probeSource === "function"
      ) {
        try {
          proxyProbe = await probeSource({ timeoutMs: settings.proxyProbeTimeoutMs });
        } catch {
          proxyProbe = null;
        }
      }
      const refreshedProxySnap = proxyProbe ? (getProxySnapshot(proxySource) ?? proxySnap) : proxySnap;

      const classification = classifyPageObservation({
        httpStatus,
        headers: lowerHeaders,
        errorMessage,
        proxyDiagnostics: refreshedProxySnap,
        proxyProbe,
        proxyErrorDuringNavigation,
        caTrust,
      });
      const screenshotPath = await maybeSaveFailureScreenshot(classification.status);
      return {
        url,
        finalUrl: (() => { try { return page.url(); } catch { return ""; } })(),
        status: classification.status,
        httpStatus,
        title: "",
        elapsedMs: Date.now() - startedAt,
        settledAfterMs: 0,
        clearedInterstitial: false,
        interstitialState: null,
        settleBudgetMs: 0,
        settleExtended: false,
        indicators: classification.indicators,
        hint: classification.hint,
        attribution: classification.attribution,
        rechallenge: null,
        rechallengeCode: null,
        cookiesPresent: [],
        headers: summarizeHeaders(lowerHeaders),
        consoleErrors,
        failedRequests,
        screenshotPath,
        error: errorMessage,
        proxyDiagnostics: refreshedProxySnap,
        proxyProbe,
      };
    }

    let snap = await readPageSnapshot(page);
    let proxySnap = getProxySnapshot(proxySource);
    let classification = classifyPageObservation({
      httpStatus,
      headers: lowerHeaders,
      title: snap.title,
      htmlSnippet: snap.htmlSnippet,
      finalUrl: snap.finalUrl,
      proxyDiagnostics: proxySnap,
    });

    let settledAfterMs = 0;
    let clearedInterstitial = false;
    let interstitialState = null;
    let settleBudgetMs = 0;
    let settleExtended = false;
    let rechallenge = null;

    if (classification.status === "interstitial") {
      // A clearance the browser already holds changes what "still an interstitial" means: the site has
      // asked for the challenge again even though the cookie was issued, which is its own attribution.
      const firstClearance = describeClearance(snap.cookieList, url);
      const firstChallenge = await readChallengeState(page);
      if (settleMs <= 0) {
        interstitialState = "unsettled_no_wait";
      } else {
        const settleStart = Date.now();
        let deadline = settleStart + settleMs;
        const hardCap = settleStart + Math.max(maxSettleMs, settleMs);
        const extendWindowMs = Math.max(pollIntervalMs * 4, 3000);
        const extendStepMs = Math.max(pollIntervalMs * 4, 5000);
        let lastSignature = snapshotSignature(snap);
        let lastChangeAt = settleStart;
        let cleared = false;

        for (;;) {
          if (Date.now() >= deadline) {
            const canExtend = deadline < hardCap && classification.status === "interstitial" &&
              (hasActiveChallengeMarkers(snap) || Date.now() - lastChangeAt <= extendWindowMs);
            if (!canExtend) break;
            deadline = Math.min(deadline + extendStepMs, hardCap);
            settleExtended = true;
            continue;
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()))));
          snap = await readPageSnapshot(page);
          proxySnap = getProxySnapshot(proxySource);
          const signature = snapshotSignature(snap);
          if (signature !== lastSignature) {
            lastSignature = signature;
            lastChangeAt = Date.now();
          }
          // Once page navigates past the initial interstitial response, re-evaluate using the live DOM.
          const recheck = classifyPageObservation({
            httpStatus: snap.finalUrl !== url ? 200 : null,
            headers: {},
            title: snap.title,
            htmlSnippet: snap.htmlSnippet,
            finalUrl: snap.finalUrl,
            proxyDiagnostics: proxySnap,
          });
          if (recheck.status !== "interstitial") {
            classification = recheck;
            clearedInterstitial = recheck.status === "ok";
            cleared = true;
            break;
          }
        }
        settledAfterMs = Date.now() - settleStart;
        settleBudgetMs = deadline - settleStart;
        if (cleared) {
          interstitialState = "settled";
        } else {
          interstitialState = "still_challenging_at_deadline";
          const observedClearance = describeClearance(snap.cookieList, url);
          rechallenge = attributeClearanceRechallenge({
            status: "interstitial_timeout",
            pageTitle: snap.title,
            url,
            clearance: observedClearance,
            issuedClearance: firstClearance,
            clearanceAgeMs: firstClearance.present ? Date.now() - settleStart : null,
            response: { status: httpStatus, cfMitigated: summarizeHeaders(lowerHeaders).cfMitigated || null, cfRay: summarizeHeaders(lowerHeaders).cfRay || null },
            challenge: await readChallengeState(page),
            firstChallenge,
            interaction: { forcedNavigations: 0, softReloads: 0, clicked: false },
          });
          classification = {
            ...classification,
            status: "interstitial_timeout",
            indicators: [...classification.indicators, "interstitial-timeout", ...(rechallenge ? rechallenge.indicators : [])],
            hint: rechallenge
              ? rechallenge.hint
              : `The page was still showing an active interstitial after the passive ${settleBudgetMs}ms settle budget` +
                `${settleExtended ? " (adaptively extended)" : ""}. local-chromium only observes and never interacts with challenges; ` +
                "raise settleMs/maxSettleMs (CLI: --settle/--max-settle) if the site is known to auto-resolve more slowly.",
            attribution: rechallenge ? rechallenge.attribution : "target",
          };
        }
      }
      if (interstitialState === "unsettled_no_wait") {
        const observedClearance = describeClearance(snap.cookieList, url);
        rechallenge = attributeClearanceRechallenge({
          status: "interstitial",
          pageTitle: snap.title,
          url,
          clearance: observedClearance,
          issuedClearance: firstClearance,
          clearanceAgeMs: firstClearance.present ? 0 : null,
          response: { status: httpStatus, cfMitigated: summarizeHeaders(lowerHeaders).cfMitigated || null, cfRay: summarizeHeaders(lowerHeaders).cfRay || null },
          challenge: await readChallengeState(page),
          firstChallenge,
          interaction: { forcedNavigations: 0, softReloads: 0, clicked: false },
        });
        classification = {
          ...classification,
          indicators: [...classification.indicators, ...(rechallenge ? rechallenge.indicators : [])],
          hint: rechallenge
            ? rechallenge.hint
            : "An interstitial was observed and settleMs is 0, so no passive wait was performed; the page may still resolve on its own.",
          attribution: rechallenge ? rechallenge.attribution : "target",
        };
      }
    }

    const screenshotPath = await maybeSaveFailureScreenshot(classification.status);
    return {
      url,
      finalUrl: snap.finalUrl,
      status: classification.status,
      httpStatus,
      title: snap.title,
      elapsedMs: Date.now() - startedAt,
      settledAfterMs,
      clearedInterstitial,
      interstitialState,
      settleBudgetMs,
      settleExtended,
      indicators: classification.indicators,
      hint: classification.hint ?? null,
      attribution: classification.attribution ?? null,
      rechallenge,
      rechallengeCode: rechallenge ? CLEARANCE_RECHALLENGE_CODE : null,
      cookiesPresent: snap.cookiesPresent,
      headers: summarizeHeaders(lowerHeaders),
      consoleErrors,
      failedRequests,
      screenshotPath,
      error: null,
      proxyDiagnostics: proxySnap,
      proxyProbe: null,
    };
  } finally {
    if (canListen && captureConsole) {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
    }
    if (canListen && captureFailedRequests) {
      page.off("requestfailed", onRequestFailed);
    }
  }
}

/**
 * Navigate to `url` on an existing Playwright `page` and return a structured diagnostic record.
 *
 * Strictly observational. If an automatic interstitial is observed, waits passively (never clicks or
 * evades) for up to `settleMs` (default 30000); when a challenge script is still active or the page is
 * still changing at the deadline, the wait extends adaptively up to `maxSettleMs` (default 45000 when
 * `settleMs` is not given, otherwise `settleMs`). A page still challenging after a wait is reported as
 * `interstitial_timeout`; `interstitial` means no wait was performed (`settleMs: 0`).
 *
 * `retries` (default 0) re-runs the navigation after `retryDelayMs` (default 1000) only when the attempt
 * classified as `network_error` or `timeout`.
 */
export async function diagnosePage(page, url, options = {}) {
  if (!page || typeof page.goto !== "function") {
    throw new TypeError("diagnosePage requires a Playwright Page instance");
  }
  if (typeof url !== "string" || !url.trim()) {
    throw new TypeError("diagnosePage requires a non-empty URL string");
  }

  const settleMs = normalizeNonNegative(options.settleMs, DEFAULT_SETTLE_MS, "settleMs");
  const maxSettleMs = normalizeNonNegative(
    options.maxSettleMs,
    options.settleMs === undefined ? DEFAULT_MAX_SETTLE_MS : settleMs,
    "maxSettleMs"
  );
  const retries = normalizeNonNegative(options.retries, 0, "retries");
  if (!Number.isInteger(retries)) throw new TypeError("retries must be a non-negative integer");
  const settings = {
    timeoutMs: options.timeoutMs ?? 30000,
    settleMs,
    maxSettleMs: Math.max(maxSettleMs, settleMs),
    pollIntervalMs: options.pollIntervalMs ?? 500,
    waitUntil: options.waitUntil ?? "domcontentloaded",
    proxyProbeTimeoutMs: options.proxyProbeTimeoutMs ?? DEFAULT_PROXY_PROBE_TIMEOUT_MS,
  };
  const retryDelayMs = normalizeNonNegative(options.retryDelayMs, 1000, "retryDelayMs");

  const startedAt = Date.now();
  const history = [];
  let result;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    result = await diagnoseOnce(page, url, options, settings);
    history.push({ attempt, status: result.status, error: result.error });
    if (attempt > retries || !RETRYABLE_STATUSES.includes(result.status)) break;
    if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
  }
  return {
    ...result,
    elapsedMs: Date.now() - startedAt,
    attempts: history.length,
    retried: history.length > 1,
    attemptHistory: history,
  };
}
