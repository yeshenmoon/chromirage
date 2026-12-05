// Cross-shield benchmark targets.
//
// One entry per vendor, each with a stable public landing page. `vendor` is the vendor the site was
// *measured* to run (retagged 2026-12-05 after loading every target 3x and reading its structural
// evidence: request paths, global objects, vendor cookies/headers). The benchmark re-measures it, so an
// upstream vendor swap surfaces as `vendorDrift` instead of silently passing. `expect` narrows how a pass
// is judged:
//   "content" - the page must render real site content (default)
//   "status"  - a 2xx/3xx with no challenge markers is enough (pages without stable text)
//
// `fallbackEgress: true` marks a target that only passes through a residential exit (measured: it fails
// from this machine's default egress). It keeps the benchmark's fallback-exit retry on even after the
// target leaves `bench/blocked-targets.json`, so the list can be trimmed without turning the retry off.
//
// Sites are picked for having no login wall on the landing page, so a run costs one navigation.

export const BENCHMARK_TARGETS = Object.freeze([
  // --- Cloudflare: Managed Challenge (Turnstile interstitial) ---
  { id: "cf-nowsecure", vendor: "cloudflare", url: "https://nowsecure.nl/", expect: "status" },
  { id: "cf-nopecha", vendor: "cloudflare", url: "https://nopecha.com/demo/cloudflare", expect: "status" },
  { id: "cf-sneakernews", vendor: "cloudflare", url: "https://sneakernews.com/", expect: "content", fallbackEgress: true },
  { id: "cf-fanatical", vendor: "cloudflare", url: "https://www.fanatical.com/", expect: "content" },
  { id: "cf-upwork", vendor: "cloudflare", url: "https://www.upwork.com/", expect: "status", fallbackEgress: true },

  // --- Kasada (all four load the /149e9513-.../p.js script and expose window.KPSDK) ---
  // Chewy is dual-layer: Akamai serves the edge and the branded 403 error page (`server: AkamaiNetStorage`,
  // Akamai reference id), while Kasada issues the actual 429 challenge (`x-kpsdk-ct`, `KP_UIDz`, ips.js).
  // The label is Kasada because that is the challenge the SDK must clear; a stock Playwright browser is
  // stopped at Akamai's edge before Kasada ever runs, which is why a stock-mode control can classify the
  // same target as Akamai. Re-verified 2026-12-05 on direct + residential with raw headers.
  { id: "ks-ticketmaster", vendor: "kasada", url: "https://www.ticketmaster.com/", expect: "status", fallbackEgress: true },
  { id: "ks-chewy", vendor: "kasada", url: "https://www.chewy.com/", expect: "status", fallbackEgress: true },
  { id: "ks-footlocker", vendor: "kasada", url: "https://www.footlocker.com/", expect: "status", fallbackEgress: true },
  { id: "ks-twitch", vendor: "kasada", url: "https://www.twitch.tv/", expect: "status" },

  // --- DataDome ---
  { id: "dd-hermes", vendor: "datadome", url: "https://www.hermes.com/us/en/", expect: "content" },
  { id: "dd-vinted", vendor: "datadome", url: "https://www.vinted.com/", expect: "content" },
  { id: "dd-etsy", vendor: "datadome", url: "https://www.etsy.com/", expect: "status", fallbackEgress: true },

  // --- Akamai Bot Manager ---
  // asos serves from Akamai (`server: ASOS`, `x-akamai-transformed`, `_abck`/`ak_bmsc`/`bm_sz`) and shows
  // no Kasada trace in any of three loads; nike mixes Akamai cookies with a Kasada script on api.nike.com,
  // and the classifier names Akamai there, so it stays an Akamai sample.
  { id: "ak-aircanada", vendor: "akamai", url: "https://www.aircanada.com/", expect: "status" },
  { id: "ak-bestbuy", vendor: "akamai", url: "https://www.bestbuy.com/", expect: "status" },
  { id: "ak-adobe", vendor: "akamai", url: "https://www.adobe.com/", expect: "status" },
  { id: "ak-asos", vendor: "akamai", url: "https://www.asos.com/", expect: "status" },
  { id: "ak-nike", vendor: "akamai", url: "https://www.nike.com/", expect: "status" },
  { id: "ak-staples", vendor: "akamai", url: "https://www.staples.com/", expect: "status", fallbackEgress: true },

  // --- PerimeterX / HUMAN ---
  { id: "px-walmart", vendor: "perimeterx", url: "https://www.walmart.com/", expect: "status" },
  { id: "px-zillow", vendor: "perimeterx", url: "https://www.zillow.com/", expect: "status", fallbackEgress: true },
  { id: "px-fiverr", vendor: "perimeterx", url: "https://www.fiverr.com/", expect: "status", fallbackEgress: true },

  // --- Imperva / Incapsula ---
  { id: "im-imperva", vendor: "imperva", url: "https://www.imperva.com/", expect: "content" },
  { id: "im-experian", vendor: "imperva", url: "https://www.experian.com/", expect: "content" },
  { id: "im-epson", vendor: "imperva", url: "https://www.epson.com/", expect: "content" },

  // --- AWS WAF ---
  // imdb answers 202 behind CloudFront with `aws-waf-token` and an awswaf.com challenge host; it used to be
  // mislabelled Imperva (it has no Incapsula marker at all).
  { id: "aws-hypebeast", vendor: "aws-waf", url: "https://hypebeast.com/", expect: "status" },
  { id: "aws-imdb", vendor: "aws-waf", url: "https://www.imdb.com/", expect: "status" },

  // --- Sucuri cloud proxy ---
  // Both answer 200 with `x-sucuri-id` / `x-sucuri-cache` and `server: Sucuri/Cloudproxy`, which the
  // classifier names as sucuri. Real live samples (previously this vendor had only a synthetic fixture).
  { id: "su-sucuri", vendor: "sucuri", url: "https://sucuri.net/", expect: "content" },
  { id: "su-themehigh", vendor: "sucuri", url: "https://www.themehigh.com/", expect: "content" },

  // --- F5 BIG-IP ASM ---
  // Not just load-balancer persistence cookies: both set the ASM/DOS sensor pair (`TS01*` + `BIGipServer`,
  // plus `TSPD_101` on purdue) and answer an ASM rejection page ("The requested URL was rejected", e.g.
  // https://www.purdue.edu/?x=%00 and https://www.census.gov/?x=%00). The classifier names bigip on the
  // landing page itself from the TS cookie.
  { id: "f5-purdue", vendor: "bigip", url: "https://www.purdue.edu/", expect: "content" },
  { id: "f5-census", vendor: "bigip", url: "https://www.census.gov/", expect: "content" },

  // --- No shield: controls (measured clean of every vendor marker, kept so coverage is not lost) ---
  { id: "none-discord-status", vendor: "none", url: "https://discordstatus.com/", expect: "content" },
  { id: "none-scratch", vendor: "none", url: "https://scratch.mit.edu/", expect: "content" },
]);

/** Group targets by vendor for reporting. */
export function targetsByVendor(targets = BENCHMARK_TARGETS) {
  const out = {};
  for (const target of targets) {
    (out[target.vendor] ||= []).push(target);
  }
  return out;
}
