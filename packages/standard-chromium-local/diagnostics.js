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
];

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
export function classifyPageObservation({
  httpStatus = null,
  headers = {},
  title = "",
  htmlSnippet = "",
  finalUrl = "",
  errorMessage = null,
  proxyDiagnostics = null,
} = {}) {
  const lowerHeaders = normalizeHeaders(headers);
  const indicators = [];

  if (errorMessage) {
    const msg = String(errorMessage);
    if (PROXY_ERROR_PATTERNS.some(re => re.test(msg))) {
      indicators.push("proxy-transport-error");
      return { status: "proxy_error", indicators };
    }
    const proxyHadFailure = Boolean(
      proxyDiagnostics &&
      (proxyDiagnostics.errorCount > 0 || proxyDiagnostics.lastError)
    );
    if (proxyHadFailure && TRANSPORT_DISCONNECT_PATTERNS.some(re => re.test(msg))) {
      indicators.push("proxy-upstream-disconnect");
      return { status: "proxy_error", indicators };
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
  try {
    const ctx = typeof page.context === "function" ? page.context() : null;
    if (ctx && typeof ctx.cookies === "function" && finalUrl && /^https?:\/\//i.test(finalUrl)) {
      const cookies = await ctx.cookies([finalUrl]);
      cookiesPresent = cookies
        .map(c => c.name)
        .filter(name => /cf_clearance|__cf_bm|datadome|_abck/i.test(name));
    }
  } catch { /* ignore */ }

  return { title, htmlSnippet, finalUrl, cookiesPresent };
}

function getProxySnapshot(proxyDiagnostics) {
  if (!proxyDiagnostics) return null;
  if (typeof proxyDiagnostics === "function") {
    try {
      return proxyDiagnostics();
    } catch {
      return null;
    }
  }
  return proxyDiagnostics;
}

/**
 * Navigate to `url` on an existing Playwright `page` and return a structured diagnostic record.
 * If an automatic interstitial is observed, optionally waits passively up to `settleMs` to observe
 * whether the page transitions on its own (without clicking or attempting any evasion).
 */
export async function diagnosePage(page, url, options = {}) {
  if (!page || typeof page.goto !== "function") {
    throw new TypeError("diagnosePage requires a Playwright Page instance");
  }
  if (typeof url !== "string" || !url.trim()) {
    throw new TypeError("diagnosePage requires a non-empty URL string");
  }

  const timeoutMs = options.timeoutMs ?? 30000;
  const settleMs = options.settleMs ?? 8000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const waitUntil = options.waitUntil ?? "domcontentloaded";
  const captureConsole = Boolean(options.captureConsole);
  const captureFailedRequests = Boolean(options.captureFailedRequests);
  const screenshotOnFailurePath = options.screenshotOnFailurePath || null;
  const startedAt = Date.now();

  const consoleErrors = [];
  const failedRequests = [];
  const canListen = typeof page.on === "function" && typeof page.off === "function";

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
      const proxySnap = getProxySnapshot(options.proxyDiagnostics);
      const classification = classifyPageObservation({
        httpStatus,
        headers: lowerHeaders,
        errorMessage,
        proxyDiagnostics: proxySnap,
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
        indicators: classification.indicators,
        cookiesPresent: [],
        headers: summarizeHeaders(lowerHeaders),
        consoleErrors,
        failedRequests,
        screenshotPath,
        error: errorMessage,
        proxyDiagnostics: proxySnap,
      };
    }

    let snap = await readPageSnapshot(page);
    let proxySnap = getProxySnapshot(options.proxyDiagnostics);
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

    if (classification.status === "interstitial" && settleMs > 0) {
      const settleStart = Date.now();
      const deadline = settleStart + settleMs;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()))));
        snap = await readPageSnapshot(page);
        proxySnap = getProxySnapshot(options.proxyDiagnostics);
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
          settledAfterMs = Date.now() - settleStart;
          clearedInterstitial = recheck.status === "ok";
          break;
        }
      }
      if (classification.status === "interstitial") {
        settledAfterMs = Date.now() - settleStart;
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
      indicators: classification.indicators,
      cookiesPresent: snap.cookiesPresent,
      headers: summarizeHeaders(lowerHeaders),
      consoleErrors,
      failedRequests,
      screenshotPath,
      error: null,
      proxyDiagnostics: proxySnap,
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
