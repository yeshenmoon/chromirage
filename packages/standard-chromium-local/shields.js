// Shield (bot-management vendor) classification.
//
// One page observation in, one vendor verdict out. Pure and dependency-free so the benchmark, the
// diagnostics and both SDKs can share it, and so it can be unit-tested without a browser.
//
// Vendors are recognised by the artefacts each one leaves behind: response headers, cookie names, and
// script/iframe URLs inside the HTML. A site that merely loads a vendor script on its own pages (an
// embedded Turnstile form, a reCAPTCHA) is reported with low confidence and `embedded: true` so callers do
// not mistake a normal page for a challenge.

/** Every vendor this module can name, in declaration order. */
export const SHIELD_VENDORS = Object.freeze([
  "cloudflare",
  "datadome",
  "akamai",
  "kasada",
  "perimeterx",
  "imperva",
  "aws-waf",
  "sucuri",
  "bigip",
  "none",
]);

/**
 * Preference when several vendors match. Cloudflare is often only the fronting CDN: a DataDome-protected
 * site still gets `cf-ray` and `__cf_bm`, so Cloudflare must not mask the vendor that actually decides the
 * verdict. Lower wins.
 */
const VENDOR_PRIORITY = Object.freeze({
  datadome: 0,
  kasada: 1,
  perimeterx: 2,
  imperva: 3,
  "aws-waf": 4,
  akamai: 5,
  sucuri: 6,
  bigip: 7,
  cloudflare: 8,
  none: 99,
});

/**
 * Detection table. `strong` markers prove the vendor handled *this* response; `weak` markers only prove
 * the page references the vendor somewhere (an embedded widget).
 */
const SIGNATURES = [
  {
    vendor: "cloudflare",
    strong: {
      headers: ["cf-ray", "cf-mitigated"],
      cookies: [/^cf_clearance$/i, /^__cf_bm$/i, /^_cf_chl_/i, /^cf_chl_/i],
      // A challenge page always ships the orchestration script; `challenges.cloudflare.com` alone is
      // what a *normal* page loads for an embedded Turnstile form, so it belongs in the weak set.
      html: [/cdn-cgi\/challenge\-platform/i, /_cf_chl_opt/i],
      weight: { header: 2, cookie: 2, html: 1 },
    },
    weak: { cookies: [/^__cfduid$/i], html: [/challenges\.cloudflare\.com/i, /cdn-cgi\//i] },
  },
  {
    vendor: "datadome",
    strong: {
      headers: ["x-datadome"],
      cookies: [/^datadome$/i],
      html: [/captcha-delivery\.com/i, /geo\.captcha-delivery\.com/i],
      weight: { header: 2, cookie: 2, html: 2 },
    },
    weak: { html: [/datadome/i, /\bdd\.js\b/i] },
  },
  {
    vendor: "akamai",
    strong: {
      // `akamai-grn` and `akamai-cache-status` are emitted by every Akamai edge, and an
      // Akamai-fronted page may serve from cache without ever setting `_abck` (adobe.com does).
      headers: ["x-akamai", "x-akamai-transformed", "akamai-grn", "akamai-cache-status", { name: "server", value: /akamai/i }],
      cookies: [/^_abck$/i, /^bm_sz$/i, /^ak_bmsc$/i, /^bm_sv$/i, /^bm_mi$/i],
      // Akamai's challenge shell embeds a reference id and the sec-cpt iframe.
      html: [/sec-cpt/i, /Reference #\d+\.[0-9a-f]+/i, /_abck/i],
      weight: { header: 2, cookie: 2, html: 1 },
    },
    weak: { html: [/akamaihd\.net/i, /akstat\.io/i] },
  },
  {
    vendor: "kasada",
    strong: {
      // Kasada strong evidence must be STRUCTURAL: a response header, the `x-kpsdk-ct`/`x-kpsdk-cd`
      // marker, the vendor's script path, or the `kpsdk` global. A `KP_UIDz` cookie or a stray `kpsdk`
      // substring can linger (or belong to a CDN host), so the cookie weighs 1 (0.55 confidence alone,
      // below the old 0.7) and bare `kpsdk` text moved to the weak set.
      headers: ["x-kpsdk", "x-kasada", "x-kpsdk-ct", "x-kpsdk-cd"],
      cookies: [/^kp_uidz/i, /^x-kpsdk/i],
      html: [/x-kpsdk-(ct|cd)/i, /149e9513-01fa-4fb0-aad4-566afd725d1b/i, /kasada-config\.js/i],
      weight: { header: 2, cookie: 1, html: 2 },
    },
    weak: { html: [/kpsdk/i, /kasada/i] },
  },
  {
    vendor: "perimeterx",
    strong: {
      headers: ["x-px"],
      cookies: [/^_px\d*$/i, /^_pxhd$/i, /^pxcts$/i],
      html: [/px-captcha/i, /perimeterx/i, /_pxAppId/i, /human-challenge/i],
      weight: { header: 2, cookie: 2, html: 2 },
    },
    weak: { html: [/px\.cloudflare/i, /humansecurity/i] },
  },
  {
    vendor: "imperva",
    strong: {
      headers: ["x-iinfo", { name: "x-cdn", value: /incapsula/i }],
      cookies: [/^incap_ses_/i, /^visid_incap_/i, /^nlbi_/i],
      html: [/incapsula/i, /_Incapsula_Resource/i, /incap_ses/i],
      weight: { header: 2, cookie: 2, html: 1 },
    },
    weak: { html: [/imperva/i] },
  },
  {
    vendor: "aws-waf",
    strong: {
      headers: ["x-amzn-waf"],
      cookies: [/^aws-waf-token$/i],
      html: [/aws-waf-token/i, /awswaf\.com/i, /AWSWAFCAPTCHA/i],
      weight: { header: 2, cookie: 2, html: 2 },
    },
    weak: { headers: ["x-amz-cf"], cookies: [/^awsalb$/i], html: [/\bchallenge\.js\b/i] },
  },
  {
    vendor: "sucuri",
    strong: {
      headers: ["x-sucuri-id", "x-sucuri-cache"],
      cookies: [/^sucuri_cloudproxy_/i],
      html: [/sucuri_cloudproxy/i, /sucuri\.net\/cloudproxy/i],
      weight: { header: 2, cookie: 2, html: 1 },
    },
    weak: { html: [/sucuri/i] },
  },
  {
    vendor: "bigip",
    strong: {
      cookies: [/^bigipserver/i, /^ts01[0-9a-f]+$/i],
      html: [/BIG-IP/i, /the requested url was rejected/i],
      weight: { header: 2, cookie: 2, html: 2 },
    },
    weak: {},
  },
];

// Phrase markers are matched against the title and *visible text* only. Matching them against the raw
// HTML would flag a normal page whose scripts merely contain the words "captcha" or "verify".
const CHALLENGE_PHRASES = [
  /just a moment/i,
  /checking (if|your) (the site connection|browser)/i,
  /performing security verification/i,
  /verify(ing)? (that )?you are (a )?human/i,
  /are you a robot/i,
  /enable javascript and cookies to continue/i,
  /access to this page has been denied/i,
  /unusual traffic/i,
  /press (and|&) hold/i,
  /one more step/i,
  /please complete the security check/i,
  /request unsuccessful/i,
  // Imperva's interstitial names itself; the same words never appear in a healthy page's copy.
  /incapsula incident/i,
];

const BLOCK_PHRASES = [
  /access denied/i,
  /you have been blocked/i,
  /request (was )?blocked/i,
  /too many requests/i,
  /rate limit/i,
  /the requested url was rejected/i,
  /sorry, you have been blocked/i,
];

// Structural markers live in the HTML and are specific enough that a normal page never carries them.
const CHALLENGE_STRUCTURE = [
  /id=["']challenge-running["']/i,
  /id=["']challenge-stage["']/i,
  /_cf_chl_opt/i,
  /px-captcha/i,
  // The `_Incapsula_Resource` *script* is a sensor every Imperva page loads, healthy or not, so it cannot
  // mean "challenge" on its own. The interstitial loads the same resource as an **iframe**; match that.
  /<iframe[^>]+_Incapsula_Resource/i,
  /id=["']cf-challenge/i,
  /class=["'][^"']*\bcb-c\b/i,
];

function collectHeaders(input) {
  const headers = {};
  const raw = input && input.headers;
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) headers[String(raw[i]).toLowerCase()] = String(raw[i + 1]);
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) headers[String(key).toLowerCase()] = String(value);
  }
  return headers;
}

/** Accept cookies as an array of names, an array of `{name}`, or a single Cookie header string. */
function collectCookieNames(input) {
  const names = [];
  const raw = input && input.cookies;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") names.push(item);
      else if (item && typeof item === "object" && typeof item.name === "string") names.push(item.name);
    }
  } else if (typeof raw === "string") {
    for (const part of raw.split(";")) {
      const name = part.split("=")[0];
      if (name && name.trim()) names.push(name.trim());
    }
  }
  return names;
}

function matchesAny(value, patterns) {
  return Boolean(value) && patterns.some(pattern => pattern.test(value));
}

/**
 * Order two candidate vendors. A vendor with more evidence wins, except that a real anti-bot vendor beats
 * Cloudflare at equal-or-lower score, because `cf-ray` on a DataDome-protected site only proves Cloudflare
 * is the CDN in front of it.
 */
function isBetter(candidate, current) {
  if (!current) return true;
  const candidateRank = VENDOR_PRIORITY[candidate.vendor] ?? 50;
  const currentRank = VENDOR_PRIORITY[current.vendor] ?? 50;
  const candidateIsCdnOnly = candidate.vendor === "cloudflare";
  const currentIsCdnOnly = current.vendor === "cloudflare";
  if (candidateIsCdnOnly !== currentIsCdnOnly) {
    // Prefer the actual bot-management vendor over the CDN in front of it.
    return !candidateIsCdnOnly;
  }
  if (candidate.score !== current.score) return candidate.score > current.score;
  return candidateRank < currentRank;
}

function scoreVendor(signature, { headerNames, headerBlob, cookieNames, haystack, strong }) {
  const evidence = [];
  let score = 0;
  const table = strong ? signature.strong : signature.weak;
  const weight = signature.strong.weight || { header: 2, cookie: 2, html: 2 };
  // `headers` entries are either a bare header name (`"cf-ray"`, matched against the key list) or a
  // `{ name, value }` pair whose `value` regex is matched against that header's value.
  for (const entry of table.headers || []) {
    const spec = typeof entry === "string" ? { name: entry } : entry;
    const name = spec.name.toLowerCase();
    if (!headerNames.includes(name)) continue;
    if (spec.value && !spec.value.test(headerBlob)) continue;
    evidence.push(spec.value ? `header ${name} ~ ${spec.value}` : `header ${name}`);
    score += weight.header;
  }
  for (const name of cookieNames) {
    if (matchesAny(name, table.cookies || [])) {
      evidence.push(`cookie ${name}`);
      score += weight.cookie;
    }
  }
  for (const pattern of table.html || []) {
    if (pattern.test(haystack)) {
      evidence.push(`html ${String(pattern)}`);
      score += weight.html;
    }
  }
  return { score, evidence };
}

/**
 * Classify one page observation.
 *
 * @param {object} input
 * @param {string} [input.url]
 * @param {string} [input.title]
 * @param {string} [input.html]      document HTML (a truncated snippet is enough)
 * @param {number} [input.status]    HTTP status of the document response
 * @param {object|string[]} [input.headers] response headers (object or flat Playwright list)
 * @param {Array<string|{name:string}>|string} [input.cookies] cookie names or a Cookie header
 * @returns {{vendor:string, kind:string, confidence:number, embedded:boolean, evidence:string[], status:number|null}}
 */
export function classifyShield(input) {
  const source = input && typeof input === "object" ? input : {};
  const headers = collectHeaders(source);
  const headerNames = Object.keys(headers);
  const headerBlob = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n");
  const cookieNames = collectCookieNames(source);
  const html = typeof source.html === "string" ? source.html : "";
  const title = typeof source.title === "string" ? source.title : "";
  // Prefer real visible text; fall back to stripping the HTML so callers that only have markup still get
  // phrase-level detection instead of matching words inside `<script>` bodies.
  const text =
    typeof source.text === "string" && source.text.trim() ? source.text : visibleTextFromHtml(html);
  const status = Number.isFinite(source.status) ? source.status : null;
  const visibleText = `${title}\n${text}`;
  // `resources` carries subresource request URLs (Kasada's script path often appears only there, e.g.
  // twitch's k.twitchcdn.net/149e9513-.../p.js). They are structural evidence and safe to match against.
  const resources = typeof source.resources === "string" ? source.resources : Array.isArray(source.resources) ? source.resources.join("\n") : "";
  const haystack = `${title}\n${html}\n${resources}`;
  const ctx = { headerNames, headerBlob, cookieNames, haystack };

  let best = null;
  for (const signature of SIGNATURES) {
    const result = scoreVendor(signature, { ...ctx, strong: true });
    if (result.score <= 0) continue;
    if (!best || isBetter({ vendor: signature.vendor, score: result.score }, best)) {
      best = { vendor: signature.vendor, ...result };
    }
  }
  if (best) {
    return {
      vendor: best.vendor,
      kind: kindOf({ title, text, html, status }),
      confidence: Math.min(1, 0.4 + 0.15 * best.score),
      embedded: false,
      evidence: best.evidence,
      retryable: isRetryableText(visibleText),
      status,
    };
  }

  // No strong marker: name the vendor only if the page merely embeds it.
  let weakBest = null;
  for (const signature of SIGNATURES) {
    const result = scoreVendor(signature, { ...ctx, strong: false });
    if (result.score <= 0) continue;
    if (!weakBest || result.evidence.length > weakBest.evidence.length) {
      weakBest = { vendor: signature.vendor, ...result };
    }
  }
  if (weakBest) {
    return {
      vendor: weakBest.vendor,
      kind: kindOf({ title, text, html, status, embedded: true }),
      confidence: 0.2,
      embedded: true,
      evidence: weakBest.evidence,
      retryable: isRetryableText(visibleText),
      status,
    };
  }

  return { vendor: "none", kind: kindOf({ title, text, html, status }), confidence: 1, embedded: false, evidence: [], retryable: isRetryableText(visibleText), status };
}

/** A hard URL rejection ("The requested URL was rejected") is decided by a rule, not a challenge: no retry. */
function isRetryableText(visible) {
  return !/the requested url was rejected/i.test(visible || "");
}

/**
 * Strip tags and scripts so phrase markers match what a person would read, not markup. Callers that only
 * have an HTML snapshot still get phrase-level detection instead of matching words inside `<script>` bodies.
 */
function visibleTextFromHtml(html) {
  if (!html) return "";
  return html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);
}

function kindOf({ title, text, html, status, embedded = false }) {
  const visible = `${title}\n${text}`;
  if (status === 429) return "rate-limit";
  // Block wording only counts on an error status: ordinary pages say "access denied" in their own copy.
  if (status !== null && status >= 400 && BLOCK_PHRASES.some(re => re.test(visible))) return "block";
  // A 200 page that merely embeds a vendor widget (a Turnstile form, a CAPTCHA on the contact page) is
  // still a usable page.
  if (embedded && status === 200) return "ok";
  if (CHALLENGE_PHRASES.some(re => re.test(visible))) return "challenge";
  if (CHALLENGE_STRUCTURE.some(re => re.test(html))) return "challenge";
  // 405 is the status AWS WAF's challenge endpoint answers with; 403/503 are the usual interstitial codes.
  if (status === 403 || status === 405 || status === 503) return "challenge";
  return "ok";
}

/** True when the observation looks like the visitor still has to clear something. */
export function isShielded(verdict) {
  return Boolean(verdict) && (verdict.kind === "challenge" || verdict.kind === "block" || verdict.kind === "rate-limit");
}

/**
 * Whether a verdict warrants another attempt. A block whose evidence is a hard IP/ASN refusal does not;
 * a challenge does. Kept here so the benchmark and the caller agree on what "not worth retrying" means.
 */
export function isRetryableShield(verdict) {
  if (!verdict) return true;
  if (verdict.kind !== "block") return true;
  return verdict.retryable !== false;
}
