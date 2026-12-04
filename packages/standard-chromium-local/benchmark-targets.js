// Cross-shield benchmark targets.
//
// One entry per vendor, each with a stable public landing page. `vendor` is what the site is *expected*
// to run; the benchmark records what was actually observed, so a vendor being replaced upstream shows up
// as a mismatch instead of silently passing. `expect` narrows how a pass is judged:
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
  { id: "ks-ticketmaster", vendor: "kasada", url: "https://www.ticketmaster.com/", expect: "status", fallbackEgress: true },
  { id: "ks-etsy-adjacent", vendor: "kasada", url: "https://www.asos.com/", expect: "status" },
  { id: "ks-chewy", vendor: "kasada", url: "https://www.chewy.com/", expect: "status", fallbackEgress: true },
  { id: "cf-sneakernews", vendor: "cloudflare", url: "https://sneakernews.com/", expect: "content", fallbackEgress: true },
  { id: "cf-discord-status", vendor: "cloudflare", url: "https://discordstatus.com/", expect: "content" },

  // --- DataDome ---
  { id: "dd-hermes", vendor: "datadome", url: "https://www.hermes.com/us/en/", expect: "content" },
  { id: "dd-vinted", vendor: "datadome", url: "https://www.vinted.com/", expect: "content" },
  { id: "dd-footlocker", vendor: "datadome", url: "https://www.footlocker.com/", expect: "status", fallbackEgress: true },

  // --- Akamai Bot Manager ---
  { id: "ak-aircanada", vendor: "akamai", url: "https://www.aircanada.com/", expect: "status" },
  { id: "ak-bestbuy", vendor: "akamai", url: "https://www.bestbuy.com/", expect: "status" },
  { id: "ak-adobe", vendor: "akamai", url: "https://www.adobe.com/", expect: "status" },

  // --- Kasada ---
  { id: "ak-nike", vendor: "akamai", url: "https://www.nike.com/", expect: "status" },
  { id: "ak-staples", vendor: "akamai", url: "https://www.staples.com/", expect: "status", fallbackEgress: true },
  { id: "cf-fanatical", vendor: "cloudflare", url: "https://www.fanatical.com/", expect: "content" },
  { id: "aws-hypebeast", vendor: "aws-waf", url: "https://hypebeast.com/", expect: "status" },

  // --- PerimeterX / HUMAN ---
  { id: "px-walmart", vendor: "perimeterx", url: "https://www.walmart.com/", expect: "status" },
  { id: "px-zillow", vendor: "perimeterx", url: "https://www.zillow.com/", expect: "status", fallbackEgress: true },
  { id: "dd-etsy", vendor: "datadome", url: "https://www.etsy.com/", expect: "status", fallbackEgress: true },

  // --- Imperva / Incapsula ---
  { id: "cf-upwork", vendor: "cloudflare", url: "https://www.upwork.com/", expect: "status" },
  { id: "px-fiverr", vendor: "perimeterx", url: "https://www.fiverr.com/", expect: "status", fallbackEgress: true },
  // im-imdb is kept for history but is the weakest sample: IMDb answers 403/202 with no Imperva marker,
  // so the vendor never matches. These three carry real Incapsula headers, cookies and the sensor script.
  { id: "im-imdb", vendor: "imperva", url: "https://www.imdb.com/", expect: "status" },
  { id: "im-imperva", vendor: "imperva", url: "https://www.imperva.com/", expect: "content" },
  { id: "im-experian", vendor: "imperva", url: "https://www.experian.com/", expect: "content" },
  { id: "im-epson", vendor: "imperva", url: "https://www.epson.com/", expect: "content" },

  // --- AWS WAF ---
  { id: "plain-scratch", vendor: "none", url: "https://scratch.mit.edu/", expect: "content" },
  { id: "aws-twitch", vendor: "aws-waf", url: "https://www.twitch.tv/", expect: "status" },
]);

/** Group targets by vendor for reporting. */
export function targetsByVendor(targets = BENCHMARK_TARGETS) {
  const out = {};
  for (const target of targets) {
    (out[target.vendor] ||= []).push(target);
  }
  return out;
}
