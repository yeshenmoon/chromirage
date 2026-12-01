import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { createProxyRouter } from "../index.js";

describe("health-scored proxy router with circuit breaker", () => {
  it("ranks proxies by latency, trips circuit breaker on repeated failures, and recovers after cooldown", async () => {
    let clock = 1000;
    const latencies = {
      "http://p1.example:8080": { reachable: true, latencyMs: 180, error: null },
      "http://p2.example:8080": { reachable: true, latencyMs: 45, error: null },
      "http://p3.example:8080": { reachable: false, latencyMs: 500, error: "ECONNREFUSED" },
    };

    const router = createProxyRouter({
      proxies: [
        "http://u:secret@p1.example:8080",
        "http://u:secret@p2.example:8080",
        "http://u:secret@p3.example:8080",
      ],
      strategy: "fastest",
      cooldownMs: 30000,
      failureThreshold: 2,
      now: () => clock,
      probeFn: async parsed => {
        const key = parsed.server;
        return { proxy: key, protocol: parsed.protocol, ...latencies[key] };
      },
    });

    const probed = await router.probeAll();
    assert.equal(probed[0].proxy, "http://p2.example:8080");
    assert.equal(router.select(), "http://u:secret@p2.example:8080");

    // Trip circuit breaker on p2 after 2 errors via onProxyError hook
    router.onProxyError({ proxy: "http://p2.example:8080", message: "ECONNRESET" });
    assert.equal(router.select(), "http://u:secret@p2.example:8080"); // 1 failure < threshold 2
    router.onProxyError({ proxy: "http://p2.example:8080", message: "ECONNRESET" });
    assert.equal(router.select(), "http://u:secret@p1.example:8080"); // p2 now benched

    const st = router.stats();
    assert.equal(st.find(s => s.proxy === "http://p2.example:8080").state, "open");
    assert.ok(!JSON.stringify(st).includes("secret"), "credentials must never appear in router stats");

    // After cooldown expires, p2 returns to rotation
    clock += 31000;
    assert.equal(router.select(), "http://u:secret@p2.example:8080");
  });

  it("supports round-robin and sticky session routing", () => {
    const rr = createProxyRouter({
      proxies: ["http://a.test:8080", "http://b.test:8080", "http://c.test:8080"],
      strategy: "round-robin",
    });
    assert.deepEqual([rr.select(), rr.select(), rr.select(), rr.select()], [
      "http://a.test:8080",
      "http://b.test:8080",
      "http://c.test:8080",
      "http://a.test:8080",
    ]);

    const sticky = createProxyRouter({
      proxies: ["http://a.test:8080", "http://b.test:8080", "http://c.test:8080"],
      strategy: "sticky",
    });
    const first = sticky.select("tenant-alpha");
    assert.equal(sticky.select("tenant-alpha"), first);
    assert.equal(sticky.launchOptions("tenant-alpha").proxy[0], first);
  });

  it("probes real local TCP endpoints using default probeProxyEndpoint", async () => {
    const server = net.createServer(sock => sock.end());
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const router = createProxyRouter({
        proxies: ["http://127.0.0.1:1", `http://127.0.0.1:${port}`],
        strategy: "fastest",
      });
      const results = await router.probeAll({ timeoutMs: 1500 });
      assert.equal(results[0].reachable, true);
      assert.equal(results[0].ok, true);
      assert.equal(results[0].proxy, `http://127.0.0.1:${port}`);
      assert.equal(results[1].reachable, false);
      assert.equal(router.select(), `http://127.0.0.1:${port}`);
    } finally {
      server.close();
    }
  });
});
