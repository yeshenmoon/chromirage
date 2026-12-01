import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPageObservation, diagnosePage } from "../index.js";

describe("structured page diagnostics", () => {
  it("classifies ok, interstitial, blocked, proxy_error, timeout, and network_error", () => {
    assert.equal(
      classifyPageObservation({ httpStatus: 200, title: "Example Domain", htmlSnippet: "<h1>Example</h1>" }).status,
      "ok"
    );

    assert.equal(
      classifyPageObservation({
        httpStatus: 403,
        headers: { "cf-mitigated": "challenge" },
        title: "Just a moment...",
        htmlSnippet: "<script src='/cdn-cgi/challenge-platform/h/b/orchestrate'></script>",
      }).status,
      "interstitial"
    );

    assert.equal(
      classifyPageObservation({
        httpStatus: 403,
        title: "Attention Required! | Cloudflare",
        htmlSnippet: "<h1>Sorry, you have been blocked</h1>",
      }).status,
      "blocked"
    );

    assert.equal(
      classifyPageObservation({ httpStatus: 429, title: "Too Many Requests" }).status,
      "blocked"
    );

    assert.equal(
      classifyPageObservation({ errorMessage: "page.goto: net::ERR_PROXY_CONNECTION_FAILED" }).status,
      "proxy_error"
    );

    assert.equal(
      classifyPageObservation({
        errorMessage: "page.goto: net::ERR_CONNECTION_CLOSED",
        proxyDiagnostics: { errorCount: 1, lastError: { message: "ECONNREFUSED" } },
      }).status,
      "proxy_error"
    );

    assert.equal(
      classifyPageObservation({ errorMessage: "page.goto: Timeout 15000ms exceeded." }).status,
      "timeout"
    );

    assert.equal(
      classifyPageObservation({ errorMessage: "page.goto: net::ERR_NAME_NOT_RESOLVED" }).status,
      "network_error"
    );
  });

  it("passively observes interstitial resolution or reports interstitial after settleMs", async () => {
    let ticks = 0;
    const clearingPage = {
      goto: async () => ({
        status: () => 403,
        allHeaders: async () => ({ "cf-mitigated": "challenge", "cf-ray": "abc123" }),
      }),
      url: () => (ticks >= 2 ? "https://example.test/home" : "https://example.test/"),
      title: async () => {
        ticks += 1;
        return ticks >= 2 ? "Welcome Home" : "Just a moment...";
      },
      content: async () => (ticks >= 2 ? "<html><body>Welcome</body></html>" : "<html>cdn-cgi/challenge-platform</html>"),
      context: () => ({
        cookies: async () => (ticks >= 2 ? [{ name: "cf_clearance", value: "tok" }] : []),
      }),
    };

    const cleared = await diagnosePage(clearingPage, "https://example.test/", {
      settleMs: 1000,
      pollIntervalMs: 50,
    });
    assert.equal(cleared.status, "ok");
    assert.equal(cleared.clearedInterstitial, true);
    assert.deepEqual(cleared.cookiesPresent, ["cf_clearance"]);
    assert.equal(cleared.headers.cfRay, "abc123");

    const stuckPage = {
      goto: async () => ({
        status: () => 403,
        allHeaders: async () => ({ "cf-mitigated": "challenge" }),
      }),
      url: () => "https://stuck.test/",
      title: async () => "Just a moment...",
      content: async () => "<html>cdn-cgi/challenge-platform</html>",
      context: () => ({ cookies: async () => [] }),
    };

    const stuck = await diagnosePage(stuckPage, "https://stuck.test/", {
      settleMs: 120,
      pollIntervalMs: 40,
    });
    assert.equal(stuck.status, "interstitial_timeout");
    assert.equal(stuck.interstitialState, "still_challenging_at_deadline");
    assert.equal(stuck.clearedInterstitial, false);
    assert.ok(stuck.settledAfterMs >= 100);
    assert.ok(stuck.settleBudgetMs >= 120);
    assert.equal(stuck.attempts, 1);
    assert.equal(stuck.retried, false);

    const noWait = await diagnosePage(stuckPage, "https://stuck.test/", { settleMs: 0 });
    assert.equal(noWait.status, "interstitial");
    assert.equal(noWait.interstitialState, "unsettled_no_wait");
    assert.equal(noWait.settleBudgetMs, 0);
    assert.equal(noWait.settledAfterMs, 0);
  });

  it("captures console errors, failed subresource requests, and failure screenshots cleanly", async () => {
    const listeners = new Map();
    const screenshots = [];
    const page = {
      on(ev, fn) {
        listeners.set(ev, fn);
      },
      off(ev, fn) {
        if (listeners.get(ev) === fn) listeners.delete(ev);
      },
      async goto() {
        listeners.get("console")?.({ type: () => "error", text: () => "boom console" });
        listeners.get("pageerror")?.(new Error("uncaught boom"));
        listeners.get("requestfailed")?.({
          url: () => "https://cdn.test/app.js",
          method: () => "GET",
          resourceType: () => "script",
          failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }),
        });
        return {
          status: () => 403,
          allHeaders: async () => ({ server: "nginx" }),
        };
      },
      url: () => "https://blocked.test/",
      title: async () => "403 Forbidden",
      content: async () => "<html><body>Access Denied</body></html>",
      context: () => ({ cookies: async () => [] }),
      async screenshot({ path }) {
        screenshots.push(path);
      },
    };

    const res = await diagnosePage(page, "https://blocked.test/", {
      settleMs: 0,
      captureConsole: true,
      captureFailedRequests: true,
      screenshotOnFailurePath: "/tmp/blocked-test.png",
    });

    assert.equal(res.status, "blocked");
    assert.equal(res.consoleErrors.length, 2);
    assert.equal(res.consoleErrors[0].text, "boom console");
    assert.equal(res.failedRequests.length, 1);
    assert.equal(res.failedRequests[0].errorText, "net::ERR_BLOCKED_BY_CLIENT");
    assert.equal(res.screenshotPath, "/tmp/blocked-test.png");
    assert.deepEqual(screenshots, ["/tmp/blocked-test.png"]);
    assert.equal(listeners.size, 0, "event listeners must be detached in finally");
  });
});
