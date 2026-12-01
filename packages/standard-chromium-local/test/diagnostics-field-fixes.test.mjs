import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPageObservation, diagnosePage } from "../index.js";

function stuckPage(extra = {}) {
  return {
    goto: async () => ({
      status: () => 403,
      allHeaders: async () => ({ "cf-mitigated": "challenge" }),
    }),
    url: () => "https://stuck.test/",
    title: async () => "Just a moment...",
    content: async () => "<html>cdn-cgi/challenge-platform</html>",
    context: () => ({ cookies: async () => [] }),
    ...extra,
  };
}

function failingPage(message, context = {}) {
  return {
    goto: async () => {
      throw new Error(message);
    },
    url: () => "about:blank",
    context: () => context,
  };
}

const singleProxy = {
  upstreamCount: 1,
  httpsUpstreams: ["socks5://127.0.0.1:1"],
  httpUpstreams: ["socks5://127.0.0.1:1"],
  activeHttpsUpstream: "socks5://127.0.0.1:1",
  errorCount: 0,
  lastError: null,
  upstreamReachable: null,
};

describe("interstitial settle window", () => {
  it("defaults to a 30s passive budget with adaptive extension up to 45s unless settleMs is explicit", async () => {
    let polls = 0;
    const page = stuckPage({
      title: async () => {
        polls += 1;
        return "Just a moment...";
      },
    });
    const res = await diagnosePage(page, "https://stuck.test/", { settleMs: 80, pollIntervalMs: 20 });
    assert.equal(res.status, "interstitial_timeout");
    assert.equal(res.settleExtended, false, "explicit settleMs without maxSettleMs is respected exactly");
    assert.ok(res.settleBudgetMs >= 80 && res.settleBudgetMs < 400);
    assert.ok(polls >= 2);
  });

  it("extends adaptively up to maxSettleMs while an active challenge script is still present", async () => {
    const res = await diagnosePage(stuckPage(), "https://stuck.test/", {
      settleMs: 100,
      maxSettleMs: 400,
      pollIntervalMs: 20,
    });
    assert.equal(res.status, "interstitial_timeout");
    assert.equal(res.interstitialState, "still_challenging_at_deadline");
    assert.equal(res.settleExtended, true);
    assert.ok(res.settledAfterMs >= 380, `settled after ${res.settledAfterMs}`);
    assert.ok(res.settleBudgetMs >= 380 && res.settleBudgetMs <= 420);
    assert.match(res.hint, /never interacts/);
    assert.ok(res.indicators.includes("interstitial-timeout"));
  });

  it("reports a late auto-resolving page as settled/ok", async () => {
    const started = Date.now();
    const page = stuckPage({
      title: async () => (Date.now() - started > 150 ? "Welcome" : "Just a moment..."),
      content: async () => (Date.now() - started > 150 ? "<html>Welcome</html>" : "<html>cdn-cgi/challenge-platform</html>"),
    });
    const res = await diagnosePage(page, "https://stuck.test/", { settleMs: 1000, pollIntervalMs: 30 });
    assert.equal(res.status, "ok");
    assert.equal(res.interstitialState, "settled");
    assert.equal(res.clearedInterstitial, true);
  });

  it("rejects invalid settle/retry options", async () => {
    await assert.rejects(() => diagnosePage(stuckPage(), "https://x.test/", { settleMs: -1 }), TypeError);
    await assert.rejects(() => diagnosePage(stuckPage(), "https://x.test/", { retries: 1.5 }), TypeError);
  });
});

describe("TLS interception classification", () => {
  it("classifies ERR_CERT_AUTHORITY_INVALID as tls_error with an actionable hint", () => {
    const res = classifyPageObservation({ errorMessage: "page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://x/" });
    assert.equal(res.status, "tls_error");
    assert.ok(res.indicators.includes("tls-cert-authority-invalid"));
    assert.match(res.hint, /caCertPath/);
    assert.match(res.hint, /--ca-cert/);
    assert.match(res.hint, /ignoreHTTPSErrors/);
    assert.equal(res.attribution, "tls");
  });

  it("classifies other ERR_CERT_* errors and explains the pin limitation when caCertPath is already set", () => {
    const other = classifyPageObservation({ errorMessage: "net::ERR_CERT_COMMON_NAME_INVALID" });
    assert.equal(other.status, "tls_error");
    assert.ok(other.indicators.includes("tls-err-cert-common-name-invalid"));
    const configured = classifyPageObservation({
      errorMessage: "net::ERR_CERT_AUTHORITY_INVALID",
      caTrust: { path: "/etc/egress/ca.pem", certificateCount: 1 },
    });
    assert.equal(configured.status, "tls_error");
    assert.match(configured.hint, /even though caCertPath "\/etc\/egress\/ca\.pem"/);
    assert.match(configured.hint, /served in the TLS chain/);
  });

  it("diagnosePage surfaces tls_error and picks up the CA trust info from the context", async () => {
    const ctx = { caTrust: () => ({ path: "/x/ca.pem", certificateCount: 2 }) };
    const res = await diagnosePage(failingPage("page.goto: net::ERR_CERT_AUTHORITY_INVALID", ctx), "https://x.test/", { settleMs: 0 });
    assert.equal(res.status, "tls_error");
    assert.match(res.hint, /2 certificates/);
    assert.equal(res.attempts, 1);
  });
});

describe("mid-session proxy death attribution", () => {
  it("classifies a transport disconnect as proxy_error when a live probe says the single upstream is dead", () => {
    const res = classifyPageObservation({
      errorMessage: "page.goto: net::ERR_CONNECTION_CLOSED",
      proxyDiagnostics: singleProxy,
      proxyProbe: { allUnreachable: true, anyReachable: false },
    });
    assert.equal(res.status, "proxy_error");
    assert.ok(res.indicators.includes("proxy-mid-session-dead"));
    assert.ok(res.indicators.includes("single-proxy-no-fallback"));
    assert.match(res.hint, /became unreachable mid-session/);
    assert.match(res.hint, /no failover target/);
    assert.equal(res.attribution, "proxy");
  });

  it("describes configured failover when several proxies all failed", () => {
    const res = classifyPageObservation({
      errorMessage: "page.goto: net::ERR_CONNECTION_RESET",
      proxyDiagnostics: { ...singleProxy, upstreamCount: 2, httpsUpstreams: ["a", "b"] },
      proxyProbe: { allUnreachable: true, anyReachable: false },
    });
    assert.equal(res.status, "proxy_error");
    assert.ok(!res.indicators.includes("single-proxy-no-fallback"));
    assert.match(res.hint, /Failover was configured across 2 proxies/);
  });

  it("keeps network_error when the proxy is alive and recorded no errors during the navigation", () => {
    const res = classifyPageObservation({
      errorMessage: "page.goto: net::ERR_EMPTY_RESPONSE",
      proxyDiagnostics: { ...singleProxy, errorCount: 4, lastError: { message: "old" } },
      proxyProbe: { allUnreachable: false, anyReachable: true },
      proxyErrorDuringNavigation: false,
    });
    assert.equal(res.status, "network_error");
    assert.ok(res.indicators.includes("proxy-upstream-alive"));
  });

  it("diagnosePage reads proxyDiagnostics/proxyProbe from page.context() without explicit options", async () => {
    let probed = 0;
    const ctx = {
      proxyDiagnostics: () => singleProxy,
      proxyProbe: async ({ timeoutMs }) => {
        probed += 1;
        assert.equal(timeoutMs, 2000);
        return { allUnreachable: true, anyReachable: false, results: [] };
      },
    };
    const res = await diagnosePage(failingPage("page.goto: net::ERR_CONNECTION_CLOSED", ctx), "https://x.test/", { settleMs: 0 });
    assert.equal(probed, 1);
    assert.equal(res.status, "proxy_error");
    assert.ok(res.indicators.includes("proxy-mid-session-dead"));
    assert.ok(res.proxyProbe.allUnreachable);
    assert.ok(res.proxyDiagnostics);
  });

  it("attributes the disconnect to the bridge when it recorded a fresh error during navigation", async () => {
    let count = 0;
    const ctx = {
      proxyDiagnostics: () => ({ ...singleProxy, errorCount: count, lastError: count ? { message: "ECONNREFUSED", upstream: "socks5://127.0.0.1:1" } : null }),
    };
    const page = {
      goto: async () => {
        count += 1;
        throw new Error("page.goto: net::ERR_CONNECTION_CLOSED");
      },
      url: () => "about:blank",
      context: () => ctx,
    };
    const res = await diagnosePage(page, "https://x.test/", { settleMs: 0 });
    assert.equal(res.status, "proxy_error");
    assert.ok(res.indicators.includes("single-proxy-no-fallback"));
  });

  it("honors probeProxyOnDisconnect:false and proxyDiagnostics:false", async () => {
    let probed = 0;
    const ctx = {
      proxyDiagnostics: () => singleProxy,
      proxyProbe: async () => {
        probed += 1;
        return { allUnreachable: true };
      },
    };
    const noProbe = await diagnosePage(failingPage("net::ERR_CONNECTION_CLOSED", ctx), "https://x.test/", {
      settleMs: 0,
      probeProxyOnDisconnect: false,
    });
    assert.equal(probed, 0);
    assert.equal(noProbe.status, "network_error");
    const disabled = await diagnosePage(failingPage("net::ERR_CONNECTION_CLOSED", ctx), "https://x.test/", {
      settleMs: 0,
      proxyDiagnostics: false,
    });
    assert.equal(disabled.status, "network_error");
    assert.equal(disabled.proxyDiagnostics, null);
  });

  it("classifies ERR_TUNNEL_CONNECTION_FAILED as proxy_error and mentions the last bridge error", () => {
    const res = classifyPageObservation({
      errorMessage: "net::ERR_TUNNEL_CONNECTION_FAILED",
      proxyDiagnostics: { ...singleProxy, lastError: { message: "connect ECONNREFUSED", note: "single upstream proxy x" } },
    });
    assert.equal(res.status, "proxy_error");
    assert.match(res.hint, /connect ECONNREFUSED/);
    assert.ok(res.indicators.includes("single-proxy-no-fallback"));
  });
});

describe("transient network_error retries", () => {
  it("retries once on network_error and recovers with attempts/retried", async () => {
    let calls = 0;
    const page = {
      goto: async () => {
        calls += 1;
        if (calls === 1) throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED");
        return { status: () => 200, allHeaders: async () => ({}) };
      },
      url: () => "https://ok.test/",
      title: async () => "Fine",
      content: async () => "<html>fine</html>",
      context: () => ({ cookies: async () => [] }),
    };
    const res = await diagnosePage(page, "https://ok.test/", { settleMs: 0, retries: 1, retryDelayMs: 1 });
    assert.equal(res.status, "ok");
    assert.equal(res.attempts, 2);
    assert.equal(res.retried, true);
    assert.deepEqual(res.attemptHistory.map(item => item.status), ["network_error", "ok"]);
  });

  it("retries timeouts but never ok, blocked, tls_error, or proxy_error results", async () => {
    for (const [message, expected] of [
      ["page.goto: Timeout 100ms exceeded.", "timeout"],
      ["page.goto: net::ERR_CERT_AUTHORITY_INVALID", "tls_error"],
      ["page.goto: net::ERR_PROXY_CONNECTION_FAILED", "proxy_error"],
    ]) {
      let calls = 0;
      const page = {
        goto: async () => {
          calls += 1;
          throw new Error(message);
        },
        url: () => "about:blank",
        context: () => ({}),
      };
      const res = await diagnosePage(page, "https://x.test/", { settleMs: 0, retries: 2, retryDelayMs: 1 });
      assert.equal(res.status, expected);
      assert.equal(res.attempts, expected === "timeout" ? 3 : 1, message);
      assert.equal(calls, res.attempts);
      assert.equal(res.retried, expected === "timeout");
    }
    let blockedCalls = 0;
    const blocked = {
      goto: async () => {
        blockedCalls += 1;
        return { status: () => 403, allHeaders: async () => ({}) };
      },
      url: () => "https://b.test/",
      title: async () => "403 Forbidden",
      content: async () => "<html>Access Denied</html>",
      context: () => ({ cookies: async () => [] }),
    };
    const res = await diagnosePage(blocked, "https://b.test/", { settleMs: 0, retries: 3, retryDelayMs: 1 });
    assert.equal(res.status, "blocked");
    assert.equal(blockedCalls, 1);
    assert.equal(res.attempts, 1);
  });

  it("defaults to no retry", async () => {
    let calls = 0;
    const page = {
      goto: async () => {
        calls += 1;
        throw new Error("net::ERR_NAME_NOT_RESOLVED");
      },
      url: () => "about:blank",
      context: () => ({}),
    };
    const res = await diagnosePage(page, "https://x.test/", { settleMs: 0 });
    assert.equal(calls, 1);
    assert.equal(res.attempts, 1);
    assert.equal(res.retried, false);
  });
});
