"""Shield (bot-management vendor) classification (Python SDK).

Mirror of ``packages/standard-chromium-local/shields.js``. One page observation in, one vendor verdict out:
which bot-management product handled the response, whether the page is a challenge / block / bare rate
limit, and the evidence the verdict was derived from.

Pure data in, pure data out, so both SDKs run identical rules and the test suites can compare them on the
same fixtures without a browser.
"""

from __future__ import annotations

import re
from typing import Any, Mapping

SHIELD_VENDORS = (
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
)

#: Preference when several vendors match. Cloudflare is often only the fronting CDN: a DataDome-protected
#: site still gets ``cf-ray`` and ``__cf_bm``, so Cloudflare must not mask the vendor that decides the
#: verdict. Lower wins.
VENDOR_PRIORITY = {
    "datadome": 0,
    "kasada": 1,
    "perimeterx": 2,
    "imperva": 3,
    "aws-waf": 4,
    "akamai": 5,
    "sucuri": 6,
    "bigip": 7,
    "cloudflare": 8,
    "none": 99,
}

# Each vendor: strong markers (this response was handled by the vendor) and weak ones (the page merely
# references it). ``headers`` entries are a bare header name, or ``(name, value_regex)``.
SIGNATURES: tuple[dict[str, Any], ...] = (
    {
        "vendor": "cloudflare",
        "strong": {
            "headers": ("cf-ray", "cf-mitigated"),
            "cookies": (r"^cf_clearance$", r"^__cf_bm$", r"^_cf_chl_", r"^cf_chl_"),
            "html": (r"cdn-cgi/challenge-platform", r"_cf_chl_opt"),
            "weight": (2, 2, 1),
        },
        "weak": {"cookies": (r"^__cfduid$",), "html": (r"challenges\.cloudflare\.com", r"cdn-cgi/")},
    },
    {
        "vendor": "datadome",
        "strong": {
            "headers": ("x-datadome",),
            "cookies": (r"^datadome$",),
            "html": (r"captcha-delivery\.com", r"geo\.captcha-delivery\.com"),
            "weight": (2, 2, 2),
        },
        "weak": {"html": (r"datadome", r"\bdd\.js\b")},
    },
    {
        "vendor": "akamai",
        "strong": {
            # ``akamai-grn`` and ``akamai-cache-status`` are emitted by every Akamai edge, and an
            # Akamai-fronted page may serve from cache without ever setting ``_abck`` (adobe.com does).
            "headers": ("x-akamai", "x-akamai-transformed", "akamai-grn", "akamai-cache-status", ("server", r"akamai")),
            "cookies": (r"^_abck$", r"^bm_sz$", r"^ak_bmsc$", r"^bm_sv$", r"^bm_mi$"),
            "html": (r"sec-cpt", r"Reference #\d+\.[0-9a-f]+", r"_abck"),
            "weight": (2, 2, 1),
        },
        "weak": {"html": (r"akamaihd\.net", r"akstat\.io")},
    },
    {
        "vendor": "kasada",
        "strong": {
            # Strong evidence must be STRUCTURAL: a header, the ``x-kpsdk-ct``/``x-kpsdk-cd`` marker,
            # or the vendor script path. A lone ``KP_UIDz`` cookie or bare ``kpsdk`` substring can linger,
            # so the cookie weighs 1 (0.55 confidence alone) and bare ``kpsdk`` is weak.
            "headers": ("x-kpsdk", "x-kasada", "x-kpsdk-ct", "x-kpsdk-cd"),
            "cookies": (r"^kp_uidz", r"^x-kpsdk"),
            "html": (r"x-kpsdk-(ct|cd)", r"149e9513-01fa-4fb0-aad4-566afd725d1b", r"kasada-config\.js"),
            "weight": (2, 1, 2),
        },
        "weak": {"html": (r"kpsdk", r"kasada")},
    },
    {
        "vendor": "perimeterx",
        "strong": {
            "headers": ("x-px",),
            "cookies": (r"^_px\d*$", r"^_pxhd$", r"^pxcts$"),
            "html": (r"px-captcha", r"perimeterx", r"_pxAppId", r"human-challenge"),
            "weight": (2, 2, 2),
        },
        "weak": {"html": (r"px\.cloudflare", r"humansecurity")},
    },
    {
        "vendor": "imperva",
        "strong": {
            "headers": ("x-iinfo", ("x-cdn", r"incapsula")),
            "cookies": (r"^incap_ses_", r"^visid_incap_", r"^nlbi_"),
            "html": (r"incapsula", r"_Incapsula_Resource", r"incap_ses"),
            "weight": (2, 2, 1),
        },
        "weak": {"html": (r"imperva",)},
    },
    {
        "vendor": "aws-waf",
        "strong": {
            "headers": ("x-amzn-waf",),
            "cookies": (r"^aws-waf-token$",),
            "html": (r"aws-waf-token", r"awswaf\.com", r"AWSWAFCAPTCHA"),
            "weight": (2, 2, 2),
        },
        "weak": {"headers": ("x-amz-cf",), "cookies": (r"^awsalb$",), "html": (r"\bchallenge\.js\b",)},
    },
    {
        "vendor": "sucuri",
        "strong": {
            "headers": ("x-sucuri-id", "x-sucuri-cache"),
            "cookies": (r"^sucuri_cloudproxy_",),
            "html": (r"sucuri_cloudproxy", r"sucuri\.net/cloudproxy"),
            "weight": (2, 2, 1),
        },
        "weak": {"html": (r"sucuri",)},
    },
    {
        "vendor": "bigip",
        "strong": {
            "headers": (),
            "cookies": (r"^bigipserver", r"^ts01[0-9a-f]+$"),
            "html": (r"BIG-IP", r"the requested url was rejected"),
            "weight": (2, 2, 2),
        },
        "weak": {},
    },
)

# Phrase markers are matched against the title and *visible text* only. Matching them against the raw HTML
# would flag a normal page whose scripts merely contain the words "captcha" or "verify".
CHALLENGE_PHRASES = (
    r"just a moment",
    r"checking (if|your) (the site connection|browser)",
    r"performing security verification",
    r"verify(ing)? (that )?you are (a )?human",
    r"are you a robot",
    r"enable javascript and cookies to continue",
    r"access to this page has been denied",
    r"unusual traffic",
    r"press (and|&) hold",
    r"one more step",
    r"please complete the security check",
    r"request unsuccessful",
    # Imperva's interstitial names itself; the same words never appear in a healthy page's copy.
    r"incapsula incident",
)

BLOCK_PHRASES = (
    r"access denied",
    r"you have been blocked",
    r"request (was )?blocked",
    r"too many requests",
    r"rate limit",
    r"the requested url was rejected",
    r"sorry, you have been blocked",
)

# Structural markers live in the HTML and are specific enough that a normal page never carries them.
CHALLENGE_STRUCTURE = (
    r"id=[\"']challenge-running[\"']",
    r"id=[\"']challenge-stage[\"']",
    r"_cf_chl_opt",
    r"px-captcha",
    # The ``_Incapsula_Resource`` *script* is a sensor every Imperva page loads, healthy or not, so it
    # cannot mean "challenge" on its own. The interstitial loads it as an **iframe**; match that.
    r"<iframe[^>]+_Incapsula_Resource",
    r"id=[\"']cf-challenge",
    r"class=[\"'][^\"']*\bcb-c\b",
)


def _collect_headers(source: Mapping[str, Any]) -> dict[str, str]:
    headers: dict[str, str] = {}
    raw = source.get("headers")
    if isinstance(raw, (list, tuple)):
        for index in range(0, len(raw) - 1, 2):
            headers[str(raw[index]).lower()] = str(raw[index + 1])
    elif isinstance(raw, Mapping):
        for key, value in raw.items():
            headers[str(key).lower()] = str(value)
    return headers


def _collect_cookie_names(source: Mapping[str, Any]) -> list[str]:
    names: list[str] = []
    raw = source.get("cookies")
    if isinstance(raw, (list, tuple)):
        for item in raw:
            if isinstance(item, str):
                names.append(item)
            elif isinstance(item, Mapping) and isinstance(item.get("name"), str):
                names.append(item["name"])
    elif isinstance(raw, str):
        for part in raw.split(";"):
            name = part.split("=")[0]
            if name.strip():
                names.append(name.strip())
    return names


def _matches_any(value: str, patterns) -> bool:
    return bool(value) and any(re.search(pattern, value, re.IGNORECASE) for pattern in patterns)


def _score(signature: Mapping[str, Any], *, header_names, header_blob, cookie_names, haystack, strong: bool):
    evidence: list[str] = []
    score = 0
    table = signature["strong"] if strong else signature["weak"]
    weight = signature["strong"].get("weight", (2, 2, 2))
    for entry in table.get("headers", ()):
        name, value = (entry, None) if isinstance(entry, str) else entry
        name = name.lower()
        if name not in header_names:
            continue
        if value is not None and not re.search(value, header_blob, re.IGNORECASE):
            continue
        evidence.append(f"header {name}")
        score += weight[0]
    for name in cookie_names:
        if _matches_any(name, table.get("cookies", ())):
            evidence.append(f"cookie {name}")
            score += weight[1]
    for pattern in table.get("html", ()):
        if re.search(pattern, haystack, re.IGNORECASE):
            evidence.append(f"html {pattern}")
            score += weight[2]
    return score, evidence


def _is_retryable_text(visible: str) -> bool:
    """A hard URL rejection ("The requested URL was rejected") is decided by a rule, not a challenge."""
    return not re.search(r"the requested url was rejected", visible or "", re.IGNORECASE)


def _visible_text_from_html(html: str) -> str:
    """Strip tags and scripts so phrase markers match what a person would read, not markup."""
    if not html:
        return ""
    text = re.sub(r"<(script|style|noscript)\b[^>]*>.*?</\1>", " ", html, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"&[a-z#0-9]+;", " ", text, flags=re.IGNORECASE)
    return re.sub(r"\s+", " ", text).strip()[:4000]


def _is_better(candidate: Mapping[str, Any], current: Mapping[str, Any] | None) -> bool:
    if current is None:
        return True
    candidate_cdn = candidate["vendor"] == "cloudflare"
    current_cdn = current["vendor"] == "cloudflare"
    if candidate_cdn != current_cdn:
        return not candidate_cdn
    if candidate["score"] != current["score"]:
        return candidate["score"] > current["score"]
    return VENDOR_PRIORITY.get(candidate["vendor"], 50) < VENDOR_PRIORITY.get(current["vendor"], 50)


def _kind_of(title: str, text: str, html: str, status: int | None, *, embedded: bool = False) -> str:
    visible = f"{title}\n{text}"
    if status == 429:
        return "rate-limit"
    # Block wording only counts on an error status: ordinary pages say "access denied" in their own copy.
    if status is not None and status >= 400 and any(re.search(p, visible, re.IGNORECASE) for p in BLOCK_PHRASES):
        return "block"
    # A 200 page that merely embeds a vendor widget is still a usable page.
    if embedded and status == 200:
        return "ok"
    if any(re.search(p, visible, re.IGNORECASE) for p in CHALLENGE_PHRASES):
        return "challenge"
    if any(re.search(p, html, re.IGNORECASE) for p in CHALLENGE_STRUCTURE):
        return "challenge"
    # 405 is the status AWS WAF's challenge endpoint answers with; 403/503 are the usual interstitial codes.
    if status in (403, 405, 503):
        return "challenge"
    return "ok"


def classify_shield(input: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Classify one page observation.

    ``input`` keys: ``url``, ``title``, ``html``, ``status``, ``headers`` (mapping or flat list),
    ``cookies`` (names, ``{name}`` mappings, or a Cookie header string).
    """
    source = input if isinstance(input, Mapping) else {}
    headers = _collect_headers(source)
    header_names = set(headers)
    header_blob = "\n".join(f"{k}: {v}" for k, v in headers.items())
    cookie_names = _collect_cookie_names(source)
    html = source.get("html") if isinstance(source.get("html"), str) else ""
    title = source.get("title") if isinstance(source.get("title"), str) else ""
    # Prefer real visible text; fall back to stripping the HTML so callers that only have markup still get
    # phrase-level detection instead of matching words inside ``<script>`` bodies.
    if isinstance(source.get("text"), str) and source["text"].strip():
        text = source["text"]
    else:
        text = _visible_text_from_html(html)
    status = source.get("status")
    status = status if isinstance(status, int) and not isinstance(status, bool) else None
    visible_text = f"{title}\n{text}"
    # ``resources`` carries subresource request URLs (Kasada's script path often appears only there).
    raw_resources = source.get("resources")
    if isinstance(raw_resources, str):
        resources = raw_resources
    elif isinstance(raw_resources, (list, tuple)):
        resources = "\n".join(str(item) for item in raw_resources)
    else:
        resources = ""
    haystack = f"{title}\n{html}\n{resources}"

    best: dict[str, Any] | None = None
    for signature in SIGNATURES:
        score, evidence = _score(
            signature, header_names=header_names, header_blob=header_blob, cookie_names=cookie_names, haystack=haystack, strong=True
        )
        if score <= 0:
            continue
        candidate = {"vendor": signature["vendor"], "score": score, "evidence": evidence}
        if _is_better(candidate, best):
            best = candidate
    if best is not None:
        return {
            "vendor": best["vendor"],
            "kind": _kind_of(title, text, html, status),
            "confidence": min(1.0, 0.4 + 0.15 * best["score"]),
            "embedded": False,
            "evidence": best["evidence"],
            "retryable": _is_retryable_text(visible_text),
            "status": status,
        }

    weak_best: dict[str, Any] | None = None
    for signature in SIGNATURES:
        score, evidence = _score(
            signature, header_names=header_names, header_blob=header_blob, cookie_names=cookie_names, haystack=haystack, strong=False
        )
        if score <= 0:
            continue
        if weak_best is None or len(evidence) > len(weak_best["evidence"]):
            weak_best = {"vendor": signature["vendor"], "score": score, "evidence": evidence}
    if weak_best is not None:
        return {
            "vendor": weak_best["vendor"],
            "kind": _kind_of(title, text, html, status, embedded=True),
            "confidence": 0.2,
            "embedded": True,
            "evidence": weak_best["evidence"],
            "retryable": _is_retryable_text(visible_text),
            "status": status,
        }

    return {
        "vendor": "none",
        "kind": _kind_of(title, text, html, status),
        "confidence": 1.0,
        "embedded": False,
        "evidence": [],
        "retryable": _is_retryable_text(visible_text),
        "status": status,
    }


def is_shielded(verdict: Mapping[str, Any] | None) -> bool:
    """True when the observation looks like the visitor still has to clear something."""
    return bool(verdict) and verdict.get("kind") in ("challenge", "block", "rate-limit")


def is_retryable_shield(verdict: Mapping[str, Any] | None) -> bool:
    """Whether a verdict warrants another attempt (a hard URL rejection does not)."""
    if not verdict:
        return True
    if verdict.get("kind") != "block":
        return True
    return verdict.get("retryable", True) is not False
