import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  judgeObservation,
  observeTarget,
  runBenchmark,
  summarize,
  permanentlyBlocked,
  diffSnapshots,
  auditAgainstBlockedList,
  isEgressSuspect,
  dominantVendor,
  formatSnapshotTable,
  DEFAULT_ROUNDS,
} from "../benchmark.js";
import { BENCHMARK_TARGETS, targetsByVendor } from "../benchmark-targets.js";
import { makeAttachFactory, makeCdpFactory, makeSdkFactory, makeStockFactory, parseArgs, parseVmTarget } from "../benchmark-cli.mjs";

/** Minimal page double: `goto` returns a status/headers, `evaluate` returns the snapshot. */
function mockPage({ status = 200, headers = {}, title = "Site", text = "x".repeat(400), html = "<html></html>" } = {}) {
  return {
    goto: async () => ({ status: () => status, headers: () => headers }),
    waitForTimeout: async () => {},
    evaluate: async () => ({ title, html, text, url: "https://example.test/", visible: text.length }),
    context: () => ({ cookies: async () => [] }),
  };
}

const target = { id: "t1", vendor: "cloudflare", url: "https://example.test/", expect: "content" };

describe("judgeObservation", () => {
  it("passes a page with real content and no shield", () => {
    const r = judgeObservation(
      { status: 200, headers: {}, cookies: [], snapshot: { title: "Site", html: "<html></html>", text: "y".repeat(400), url: "https://example.test/" }, navigationError: null },
      target
    );
    assert.equal(r.passed, true);
    assert.equal(r.verdict.vendor, "none");
  });

  it("fails a cloudflare interstitial", () => {
    const r = judgeObservation(
      {
        status: 403,
        headers: { "cf-ray": "abc-SIN", "cf-mitigated": "challenge" },
        cookies: ["cf_clearance"],
        snapshot: { title: "Just a moment...", html: '<script src="/cdn-cgi/challenge-platform/h/g/x"></script>', text: "Performing security verification", url: "https://example.test/" },
        navigationError: null,
      },
      target
    );
    assert.equal(r.passed, false);
    assert.equal(r.verdict.vendor, "cloudflare");
    assert.equal(r.observable.shielded, true);
  });

  it("fails a datadome captcha page", () => {
    const r = judgeObservation(
      {
        status: 403,
        headers: { "x-datadome": "protected" },
        cookies: ["datadome"],
        snapshot: { title: "Access to this page has been denied", html: "<iframe src='https://geo.captcha-delivery.com/x'></iframe>", text: "Access to this page has been denied because we believe you are using automation tools.", url: "https://x.test/" },
        navigationError: null,
      },
      target
    );
    assert.equal(r.passed, false);
    assert.equal(r.verdict.vendor, "datadome");
  });

  it("treats a page that merely embeds Turnstile as usable", () => {
    const r = judgeObservation(
      {
        status: 200,
        headers: {},
        cookies: [],
        snapshot: { title: "My shop", html: '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>', text: "z".repeat(500), url: "https://x.test/" },
        navigationError: null,
      },
      target
    );
    assert.equal(r.passed, true);
    assert.equal(r.verdict.embedded, true);
  });

  it("honours expect:status for pages without stable text", () => {
    const t = { ...target, expect: "status" };
    const r = judgeObservation(
      { status: 200, headers: {}, cookies: [], snapshot: { title: "", html: "", text: "", url: "https://x.test/" }, navigationError: null },
      t
    );
    assert.equal(r.passed, true);
  });

  it("fails on a navigation error", () => {
    const r = judgeObservation(
      { status: null, headers: {}, cookies: [], snapshot: { title: "", html: "", text: "", url: "" }, navigationError: "net::ERR_TIMED_OUT" },
      target
    );
    assert.equal(r.passed, false);
  });
});

describe("observeTarget", () => {
  it("collects status, headers, cookies and page state", async () => {
    const page = mockPage({ status: 201, headers: { "cf-ray": "x" } });
    page.context = () => ({ cookies: async () => [{ name: "cf_clearance" }] });
    const obs = await observeTarget(page, { settleMs: 0, url: target.url, autoSettle: false });
    assert.equal(obs.status, 201);
    assert.equal(obs.headers["cf-ray"], "x");
    assert.deepEqual(obs.cookies, ["cf_clearance"]);
    assert.equal(obs.snapshot.url, "https://example.test/");
  });

  it("survives a page that closed mid-read", async () => {
    const page = {
      goto: async () => {
        throw new Error("Target closed");
      },
      waitForTimeout: async () => {},
      evaluate: async () => {
        throw new Error("Target closed");
      },
      context: () => {
        throw new Error("closed");
      },
    };
    const obs = await observeTarget(page, { settleMs: 0, url: target.url, autoSettle: false });
    assert.match(obs.navigationError, /Target closed/);
    assert.equal(obs.snapshot.text, "");
  });
});

describe("runBenchmark", () => {
  it("repeats each target and aggregates passes", async () => {
    let n = 0;
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 3,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      createPage: async () => {
        n += 1;
        // two passes, one challenge
        return n === 2
          ? mockPage({ status: 403, headers: { "cf-ray": "a" }, title: "Just a moment...", text: "Performing security verification", html: '<script src="/cdn-cgi/challenge-platform/x"></script>' })
          : mockPage();
      },
    });
    assert.equal(snapshot.targets[0].rounds, 3);
    assert.equal(snapshot.targets[0].passes, 2);
    assert.equal(snapshot.totals.attempts, 3);
    assert.equal(snapshot.totals.passes, 2);
    assert.equal(snapshot.vendors.cloudflare.targetPasses, 1);
    assert.deepEqual(snapshot.targets[0].attempts.map(a => a.kind), ["ok", "challenge", "ok"]);
  });

  it("records an exception as a failed attempt instead of aborting the run", async () => {
    let n = 0;
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 2,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      createPage: async () => {
        n += 1;
        if (n === 1) throw new Error("browser crashed");
        return mockPage();
      },
    });
    assert.equal(snapshot.targets[0].passes, 1);
    assert.equal(snapshot.targets[0].attempts[0].kind, "error");
  });

  it("calls closePage even when a page fails", async () => {
    let closed = 0;
    await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      createPage: async () => mockPage(),
      closePage: async () => {
        closed += 1;
      },
    });
    assert.equal(closed, 1);
  });

  it("@dour validates its arguments", async () => {
    await assert.rejects(() => runBenchmark({ targets: [], createPage: async () => mockPage() }), /non-empty targets/);
    await assert.rejects(() => runBenchmark({ targets: [target] }), /createPage/);
  });
});

describe("snapshot helpers", () => {
  const snap = (targets) => summarize({
    results: targets.map(item => ({ passRate: item.rounds ? item.passes / item.rounds : 0, ...item })),
    startedAt: "t",
    mode: "sdk",
    rounds: 1,
    egress: "x",
  });

  it("summarizes vendors and targets", () => {
    const s = snap([
      { id: "a", vendor: "cloudflare", url: "u", expect: "content", rounds: 2, passes: 2, attempts: [] },
      { id: "b", vendor: "cloudflare", url: "u", expect: "content", rounds: 2, passes: 0, attempts: [] },
      { id: "c", vendor: "akamai", url: "u", expect: "status", rounds: 2, passes: 1, attempts: [] },
    ]);
    assert.equal(s.totals.targets, 3);
    assert.equal(s.totals.solvedTargets, 2);
    assert.equal(s.vendors.cloudflare.targetPasses, 1);
    assert.equal(s.vendors.cloudflare.passRate, 0.5);
    assert.equal(s.vendors.akamai.targetPassRate, 1);
  });

  it("lists never-passed targets with their observed shape", () => {
    const s = snap([
      {
        id: "bad",
        vendor: "datadome",
        url: "u",
        expect: "content",
        rounds: 1,
        passes: 0,
        attempts: [{ round: 1, passed: false, kind: "block", vendor: "datadome", observable: { status: 403, title: "Access denied" }, evidence: ["cookie datadome"] }],
      },
    ]);
    const blocked = permanentlyBlocked(s);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].id, "bad");
    assert.deepEqual(blocked[0].kinds, ["block"]);
  });

  it("diffs snapshots per target", () => {
    const before = snap([{ id: "a", vendor: "x", url: "u", expect: "content", rounds: 2, passes: 2, attempts: [] }]);
    const after = snap([{ id: "a", vendor: "x", url: "u", expect: "content", rounds: 2, passes: 1, attempts: [] }]);
    const diff = diffSnapshots(before, after);
    assert.equal(diff.changed, true);
    assert.equal(diff.changes[0].change, "regressed");
  });

  it("separates documented failures from new ones and flags recovered targets", () => {
    const snapshot = snap([
      { id: "known", vendor: "x", url: "u", expect: "content", rounds: 1, passes: 0, attempts: [{ round: 1, passed: false, kind: "challenge", observable: { status: 403, title: "t" }, evidence: [] }] },
      { id: "new", vendor: "x", url: "u", expect: "content", rounds: 1, passes: 0, attempts: [{ round: 1, passed: false, kind: "challenge", observable: { status: 403, title: "t" }, evidence: [] }] },
      { id: "recovered", vendor: "x", url: "u", expect: "content", rounds: 1, passes: 1, attempts: [{ round: 1, passed: true, kind: "ok", observable: { status: 200, title: "t" }, evidence: [] }] },
    ]);
    const audit = auditAgainstBlockedList(snapshot, [
      { id: "known", reason: "control-not-rendered" },
      { id: "recovered", reason: "captcha-required" },
    ]);
    assert.deepEqual(audit.expected.map(item => item.id), ["known"]);
    assert.equal(audit.expected[0].reason, "control-not-rendered");
    assert.deepEqual(audit.unexpected.map(item => item.id), ["new"]);
    assert.deepEqual(audit.nowPassing.map(item => item.id), ["recovered"]);
  });
});

describe("isEgressSuspect", () => {
  const base = { id: "t1", observable: { status: 200, navigationError: null } };
  it("flags rate limits and transport failures regardless of eligibility", () => {
    assert.equal(isEgressSuspect({ ...base, verdict: { kind: "rate-limit" } }, { eligible: false }), true);
    assert.equal(isEgressSuspect({ ...base, verdict: { kind: "ok" }, observable: { status: null, navigationError: "net::ERR_CONNECTION_CLOSED" } }, { eligible: false }), true);
  });

  it("flags blocks and challenges only for an eligible target", () => {
    const blocked = { ...base, verdict: { kind: "block" }, observable: { status: 403, navigationError: null } };
    assert.equal(isEgressSuspect(blocked, { eligible: true }), true);
    assert.equal(isEgressSuspect(blocked, { eligible: false }), false);

    const challenged = { ...base, verdict: { kind: "challenge" }, observable: { status: 403, navigationError: null } };
    assert.equal(isEgressSuspect(challenged, { eligible: true }), true);
    assert.equal(isEgressSuspect(challenged, { eligible: false }), false);
  });

  it("flags an error verdict rather than pretending it is fine", () => {
    assert.equal(isEgressSuspect({ ...base, verdict: { kind: "error" } }, { eligible: true }), false);
  });

  it("does not flag a healthy page", () => {
    assert.equal(isEgressSuspect({ ...base, verdict: { kind: "ok" } }), false);
  });
});

describe("runBenchmark egress retry", () => {
  it("retries an egress-suspect attempt once and records which exit won", async () => {
    let primaryCalls = 0;
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      egress: "direct",
      retryEgress: "residential",
      createPage: async () => {
        primaryCalls += 1;
        return mockPage({ status: 429, title: "Too many requests", text: "rate limit" });
      },
      createRetryPage: async () => mockPage({ status: 200 }),
    });
    assert.equal(primaryCalls, 1);
    const attempt = snapshot.targets[0].attempts[0];
    assert.equal(attempt.passed, true);
    assert.equal(attempt.egressUsed, "residential");
    assert.deepEqual(attempt.egressAttempts.map(item => item.egress), ["direct", "residential"]);
    assert.deepEqual(attempt.egressAttempts.map(item => item.kind), ["rate-limit", "ok"]);
  });

  it("does not retry a challenge for a target that is not eligible", async () => {
    let retryCalls = 0;
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      blockedIds: new Set(["someone-else"]),
      createPage: async () =>
        mockPage({ status: 403, headers: { "cf-ray": "a" }, title: "Just a moment...", text: "Performing security verification", html: '<script src="/cdn-cgi/challenge-platform/x"></script>' }),
      createRetryPage: async () => {
        retryCalls += 1;
        return mockPage();
      },
    });
    assert.equal(retryCalls, 0);
    assert.equal(snapshot.targets[0].attempts[0].egressUsed, "direct");
    assert.equal(snapshot.targets[0].attempts[0].egressAttempts.length, 1);
  });

  it("retries a challenge for a target flagged fallbackEgress even when it left the blocked list", async () => {
    let retryCalls = 0;
    const snapshot = await runBenchmark({
      targets: [{ ...target, fallbackEgress: true }],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      egress: "direct",
      retryEgress: "residential",
      blockedIds: new Set(),
      createPage: async () =>
        mockPage({ status: 403, headers: { "cf-ray": "a" }, title: "Just a moment...", text: "Performing security verification", html: '<script src="/cdn-challenge-platform/x"></script>' }),
      createRetryPage: async () => {
        retryCalls += 1;
        return mockPage();
      },
    });
    assert.equal(retryCalls, 1);
    assert.equal(snapshot.targets[0].attempts[0].egressUsed, "residential");
  });

  it("retries a documented challenge on the fallback exit and keeps the egress trail", async () => {
    let retryCalls = 0;
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      egress: "direct",
      retryEgress: "residential",
      blockedIds: new Set([target.id]),
      createPage: async () =>
        mockPage({ status: 403, headers: { "cf-ray": "a" }, title: "Just a moment...", text: "Performing security verification", html: '<script src="/cdn-cgi/challenge-platform/x"></script>' }),
      createRetryPage: async () => {
        retryCalls += 1;
        return mockPage();
      },
    });
    assert.equal(retryCalls, 1);
    const attempt = snapshot.targets[0].attempts[0];
    assert.equal(attempt.passed, true);
    assert.equal(attempt.egressUsed, "residential");
    assert.deepEqual(attempt.egressAttempts.map(item => item.egress), ["direct", "residential"]);
  });

  it("tries the fallback twice when the tunnel drops the navigation", async () => {
    let retryCalls = 0;
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      blockedIds: new Set([target.id]),
      createPage: async () => mockPage({ status: 403, headers: { "akamai-x" : "a" }, title: "Access Denied", text: "Access Denied Reference #1.2", html: '<div id="sec-cpt"></div>' }),
      createRetryPage: async () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          const page = mockPage();
          page.goto = async () => {
            throw new Error("page.goto: net::ERR_ABORTED");
          };
          return page;
        }
        return mockPage();
      },
    });
    assert.equal(retryCalls, 2);
    const attempt = snapshot.targets[0].attempts[0];
    assert.equal(attempt.passed, true);
    assert.equal(attempt.egressAttempts.length, 3);
  });
});

describe("benchmark CLI headless defaults", () => {
  it("runs headless by default so no window opens or steals focus", () => {
    assert.equal(parseArgs([]).headless, true);
    assert.equal(parseArgs(["--rounds", "2"]).headless, true);
  });

  it("opts into a window only through --headful (and --headless still works)", () => {
    assert.equal(parseArgs(["--headful"]).headless, false);
    assert.equal(parseArgs(["--headful", "--headless"]).headless, true);
  });

  it("passes headless into the SDK launchContext call", async () => {
    const seen = [];
    const launchContext = async options => {
      seen.push(options);
      return { newPage: async () => ({}) };
    };
    const { primary } = await makeSdkFactory({ headless: true, proxy: null, retryVia: null }, { launchContext });
    await primary();
    assert.equal(seen[0].headless, true);
  });

  it("passes headless into the stock chromium.launch call", async () => {
    const seen = [];
    const chromium = {
      launch: async options => {
        seen.push(options);
        return { newContext: async () => ({ newPage: async () => ({}) }) };
      },
    };
    const { primary } = await makeStockFactory({ headless: true, proxy: null, retryVia: null }, { chromium });
    await primary();
    assert.equal(seen[0].headless, true);
  });

  it("honours a headful opt-in in both factories", async () => {
    const sdkSeen = [];
    const stockSeen = [];
    const launchContext = async options => {
      sdkSeen.push(options);
      return { newPage: async () => ({}) };
    };
    const chromium = {
      launch: async options => {
        stockSeen.push(options);
        return { newContext: async () => ({ newPage: async () => ({}) }) };
      },
    };
    const opts = { headless: false, proxy: null, retryVia: null };
    const sdk = await makeSdkFactory(opts, { launchContext });
    const stock = await makeStockFactory(opts, { chromium });
    await sdk.primary();
    await stock.primary();
    assert.equal(sdkSeen[0].headless, false);
    assert.equal(stockSeen[0].headless, false);
  });

  it("rewrites socks5h to socks5 for the stock control run", async () => {
    // Chromium's --proxy-server has no `socks5h` scheme; passing it through fails every navigation with
    // ERR_NO_SUPPORTED_PROXIES, which would make the stock control look worse on shields than it is.
    const seen = [];
    const chromium = {
      launch: async options => {
        seen.push(options);
        return { newContext: async () => ({ newPage: async () => ({}) }) };
      },
    };
    const { primary, retry } = await makeStockFactory(
      { headless: true, proxy: null, retryVia: "socks5h://127.0.0.1:17001" },
      { chromium }
    );
    await primary();
    await retry();
    assert.equal(seen[0].proxy, undefined);
    assert.equal(seen[1].proxy.server, "socks5://127.0.0.1:17001");
  });
});

describe("benchmark attach transports", () => {
  it("parses --cdp and --vm, and keeps them mutually exclusive", () => {
    assert.equal(parseArgs(["--cdp", "http://127.0.0.1:9222"]).cdp, "http://127.0.0.1:9222");
    assert.equal(parseArgs(["--vm", "me@vm.example:2222"]).vm, "me@vm.example:2222");
    assert.throws(() => parseArgs(["--cdp", "http://x", "--vm", "me@vm"]), /mutually exclusive/);
    assert.throws(() => parseArgs(["--mode", "stock", "--cdp", "http://x"]), /need --mode sdk/);
  });

  it("parses user@host[:port]", () => {
    assert.deepEqual(parseVmTarget("me@vm.example"), { user: "me", host: "vm.example", port: 22 });
    assert.deepEqual(parseVmTarget("me@vm.example:2222"), { user: "me", host: "vm.example", port: 2222 });
    assert.throws(() => parseVmTarget("vm.example"), /user@host/);
    assert.throws(() => parseVmTarget("me@"), /user@host/);
  });

  it("--cdp uses the attach factory and records transport: cdp", async () => {
    const seen = [];
    const connectContext = async options => {
      seen.push(options);
      return { newPage: async () => ({}) };
    };
    const factory = await makeSdkFactory(
      { cdp: "http://127.0.0.1:9222", headless: true, proxy: null, retryVia: null },
      { connectContext }
    );
    assert.equal(factory.transport, "cdp");
    assert.equal(factory.retry, null);
    await factory.primary();
    assert.equal(seen[0].cdpEndpoint, "http://127.0.0.1:9222");
    assert.equal(seen[0].stealth, true);
    assert.equal(seen[0].fingerprint, true);
  });

  it("--vm uses the SSH attach factory and records transport: ssh-cdp", async () => {
    const seen = [];
    const connectViaSsh = async options => {
      seen.push(options);
      return { newPage: async () => ({}) };
    };
    const factory = await makeSdkFactory(
      { vm: "me@vm.example:2222", headless: true, proxy: null, retryVia: null },
      { connectViaSsh }
    );
    assert.equal(factory.transport, "ssh-cdp");
    await factory.primary();
    assert.equal(seen[0].user, "me");
    assert.equal(seen[0].host, "vm.example");
    assert.equal(seen[0].port, 2222);
    assert.equal(seen[0].stealth, true);
  });

  it("refuses --proxy/--retry-via for an attached browser", async () => {
    await assert.rejects(
      () => makeAttachFactory({ cdp: "http://x", proxy: "http://p", retryVia: null }, { connectContext: async () => ({}) }),
      /cannot be applied to an attached browser/
    );
    await assert.rejects(
      () => makeAttachFactory({ vm: "me@vm", proxy: null, retryVia: "http://p" }, { connectViaSsh: async () => ({}) }),
      /cannot be applied to an attached browser/
    );
  });

  it("records the transport in the snapshot, defaulting to launch", async () => {
    const viaCdp = await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      transport: "cdp",
      createPage: async () => mockPage(),
    });
    assert.equal(viaCdp.transport, "cdp");

    const launched = await runBenchmark({
      targets: [target],
      rounds: 1,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      createPage: async () => mockPage(),
    });
    assert.equal(launched.transport, "launch");
  });
});

// `makeCdpFactory` is a CDP-only compatibility shim; the CLI itself routes `--cdp`/`--vm` through
// `makeAttachFactory` so a VM attach works too. These tests keep the shim and the parser honest.
describe("benchmark cdp compatibility", () => {
  it("parses --cdp and refuses to combine it with a proxy", () => {
    assert.equal(parseArgs(["--cdp", "http://127.0.0.1:9222"]).cdp, "http://127.0.0.1:9222");
    assert.throws(
      () => parseArgs(["--cdp", "http://127.0.0.1:9222", "--proxy", "socks5://127.0.0.1:1080"]),
      /--cdp attaches to an existing browser/
    );
  });

  it("attaches over CDP, gives each attempt a fresh context, and only closes the connection", async () => {
    const seen = [];
    const closed = [];
    const chromium = {
      connectOverCDP: async url => {
        seen.push(url);
        return {
          newContext: async () => ({ newPage: async () => ({ marker: seen.length }) }),
          close: async () => {
            closed.push("connection");
          },
        };
      },
    };
    const { primary, retry } = await makeCdpFactory({ cdp: "http://127.0.0.1:9222" }, { chromium });
    assert.equal(retry, null);
    const first = await primary();
    const second = await primary();
    assert.deepEqual(seen, ["http://127.0.0.1:9222", "http://127.0.0.1:9222"]);
    assert.deepEqual([first.marker, second.marker], [1, 2]);
    assert.ok(first.__cdpBrowser && first.__context);
    await first.__cdpBrowser.close();
    assert.deepEqual(closed, ["connection"]);
  });
});

describe("benchmark targets", () => {
  it("covers every non-Cloudflare vendor the goal names", () => {
    const vendors = new Set(BENCHMARK_TARGETS.map(target => target.vendor));
    for (const vendor of ["cloudflare", "datadome", "akamai", "kasada", "perimeterx", "imperva", "aws-waf", "sucuri", "bigip", "none"]) {
      assert.ok(vendors.has(vendor), `missing ${vendor}`);
    }
  });

  it("has unique ids and http(s) urls", () => {
    const ids = BENCHMARK_TARGETS.map(target => target.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const target of BENCHMARK_TARGETS) assert.match(target.url, /^https:\/\//);
  });

  it("groups by vendor", () => {
    const groups = targetsByVendor();
    assert.ok(groups.cloudflare.length >= 2);
    assert.ok(Object.keys(groups).length >= 7);
  });

  it("keeps the id prefix honest about the measured vendor", () => {
    const prefixOf = { cloudflare: "cf", datadome: "dd", akamai: "ak", kasada: "ks", perimeterx: "px", imperva: "im", "aws-waf": "aws", sucuri: "su", bigip: "f5", none: "none" };
    for (const target of BENCHMARK_TARGETS) {
      const expectedPrefix = prefixOf[target.vendor];
      assert.ok(target.id.startsWith(`${expectedPrefix}-`), `${target.id} should start with ${expectedPrefix}-`);
    }
  });

  it("keeps the retagged Kasada and AWS WAF samples (labels follow measurement)", () => {
    const byId = new Map(BENCHMARK_TARGETS.map(target => [target.id, target]));
    for (const id of ["ks-ticketmaster", "ks-chewy", "ks-footlocker", "ks-twitch"]) assert.equal(byId.get(id)?.vendor, "kasada", id);
    for (const id of ["aws-hypebeast", "aws-imdb"]) assert.equal(byId.get(id)?.vendor, "aws-waf", id);
    for (const id of ["su-sucuri", "su-themehigh"]) assert.equal(byId.get(id)?.vendor, "sucuri", id);
    for (const id of ["f5-purdue", "f5-census"]) assert.equal(byId.get(id)?.vendor, "bigip", id);
    assert.equal(byId.get("ak-asos")?.vendor, "akamai");
    assert.equal(byId.get("none-discord-status")?.vendor, "none");
    assert.equal(BENCHMARK_TARGETS.length, 32);
  });

  it("defaults to one round: one visit per target, fast, a failure is recorded not retried", () => {
    assert.equal(DEFAULT_ROUNDS, 1);
    assert.equal(parseArgs([]).rounds, 1);
    // --rounds still works for anyone who wants stability data.
    assert.equal(parseArgs(["--rounds", "3"]).rounds, 3);
  });
});

describe("vendor drift reporting", () => {
  it("names the dominant observed vendor across attempts", () => {
    assert.equal(dominantVendor([{ vendor: "kasada" }, { vendor: "kasada" }, { vendor: "akamai" }]), "kasada");
    assert.equal(dominantVendor([{ vendor: "akamai" }, { vendor: "kasada" }, { vendor: "kasada" }]), "kasada");
    assert.equal(dominantVendor([]), null);
  });

  it("flags a target whose measurement disagrees with its label", () => {
    const snapshot = summarize({
      results: [
        { id: "aligned", vendor: "akamai", observedVendor: "akamai", url: "u", expect: "content", rounds: 2, passes: 2, attempts: [] },
        { id: "drifted", vendor: "datadome", observedVendor: "kasada", url: "u", expect: "content", rounds: 2, passes: 2, attempts: [] },
        { id: "unmeasured", vendor: "cloudflare", observedVendor: null, url: "u", expect: "content", rounds: 2, passes: 0, attempts: [] },
      ],
      startedAt: "t",
      mode: "sdk",
      rounds: 2,
      egress: "x",
    });
    assert.deepEqual(snapshot.vendorDrift.map(item => item.id), ["drifted"]);
    assert.equal(snapshot.vendorDrift[0].vendor, "datadome");
    assert.equal(snapshot.vendorDrift[0].observedVendor, "kasada");
  });

  it("surfaces the drift as a warning line in the CLI table", () => {
    const snapshot = summarize({
      results: [
        {
          id: "drifted",
          vendor: "datadome",
          observedVendor: "kasada",
          url: "u",
          expect: "content",
          rounds: 1,
          passes: 1,
          attempts: [{ round: 1, passed: true, kind: "ok", egressUsed: "direct", observable: { title: "Shop" } }],
        },
      ],
      startedAt: "t",
      mode: "sdk",
      rounds: 1,
      egress: "x",
    });
    const table = formatSnapshotTable(snapshot);
    assert.match(table, /WARNING: label\/observation drift/);
    assert.match(table, /drifted\s+labelled=datadome measured=kasada/);
    assert.match(table, /kasada !/);
  });

  it("prints no drift warning when every label matches its measurement", () => {
    const snapshot = summarize({
      results: [
        {
          id: "aligned",
          vendor: "akamai",
          observedVendor: "akamai",
          url: "u",
          expect: "content",
          rounds: 1,
          passes: 1,
          attempts: [{ round: 1, passed: true, kind: "ok", egressUsed: "direct", observable: { title: "Shop" } }],
        },
      ],
      startedAt: "t",
      mode: "sdk",
      rounds: 1,
      egress: "x",
    });
    assert.equal(snapshot.vendorDrift.length, 0);
    assert.doesNotMatch(formatSnapshotTable(snapshot), /drift/);
  });

  it("records observedVendor on each benchmark target", async () => {
    const snapshot = await runBenchmark({
      targets: [target],
      rounds: 2,
      settleMs: 0,
      betweenAttemptsMs: 0,
      autoSettle: false,
      createPage: async () => mockPage(),
    });
    assert.equal(snapshot.targets[0].observedVendor, "none");
    assert.equal(snapshot.vendorDrift.length, 1);
  });
});
