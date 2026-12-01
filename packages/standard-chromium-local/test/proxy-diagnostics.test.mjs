import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { checkProxyHealth } from "../index.js";
import { resolveProxyPlan, startProxyBridge } from "../proxy.js";
import { closedPort, connectThroughBridge, startSocks5 } from "./helpers/socks5.mjs";

function startEchoTarget() {
  return new Promise(resolve => {
    const server = net.createServer(socket => {
      socket.on("error", () => {});
      socket.on("data", chunk => socket.write(chunk));
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function bridgeFor(proxy) {
  const plan = resolveProxyPlan(proxy, undefined, { allowEnv: false });
  return startProxyBridge({ ...plan });
}

describe("checkProxyHealth signature (field issue: network-doctor --proxy)", () => {
  it("takes the proxy as the first argument and options as the second", async () => {
    const live = await startSocks5();
    const deadPort = await closedPort();
    try {
      const ok = await checkProxyHealth(live.url, { timeoutMs: 2000 });
      assert.equal(ok.mode, "bridge");
      assert.equal(ok.ok, true);
      assert.deepEqual(ok.healthy, [live.url]);

      const dead = await checkProxyHealth(`socks5://127.0.0.1:${deadPort}`, { timeoutMs: 1000 });
      assert.equal(dead.ok, false);
      assert.deepEqual(dead.healthy, []);
      assert.match(dead.results[0].error, /ECONNREFUSED/);

      const mixed = await checkProxyHealth([`socks5://127.0.0.1:${deadPort}`, live.url], { timeoutMs: 1000 });
      assert.equal(mixed.ok, true, "failover list is healthy when any upstream is reachable");
      assert.deepEqual(mixed.healthy, [live.url]);
    } finally {
      await live.close();
    }
  });

  it("rejects the old broken call shape with a clear message instead of 'unsupported option proxy'", async () => {
    await assert.rejects(
      () => checkProxyHealth({ proxy: "socks5://127.0.0.1:11090", timeoutMs: 1000, failOnUnreachable: true }),
      error => error instanceof TypeError && /first argument is the proxy itself/.test(error.message) && !/unsupported option/.test(error.message)
    );
  });
});

describe("proxy bridge error tracking and upstream state", () => {
  it("records connect failures for a single proxy with failoverTo null and an explicit no-backup note", async () => {
    const deadPort = await closedPort();
    const bridge = await bridgeFor(`socks5://127.0.0.1:${deadPort}`);
    const events = [];
    try {
      const before = bridge.getDiagnostics();
      assert.equal(before.errorCount, 0);
      assert.equal(before.upstreamReachable, null);
      assert.equal(before.upstreamCount, 1);
      assert.equal(before.failoverConfigured, false);

      const res = await connectThroughBridge(bridge.port, "example.test:443");
      assert.match(res.response, /^HTTP\/1\.1 502/);
      const diag = bridge.getDiagnostics();
      events.push(diag.lastError);
      assert.equal(diag.errorCount, 1);
      assert.equal(diag.upstreamErrorCount, 1);
      assert.equal(diag.consecutiveUpstreamErrors, 1);
      assert.equal(diag.upstreamReachable, false);
      assert.ok(diag.lastErrorAt);
      assert.equal(diag.lastError.failoverTo, null);
      assert.equal(diag.lastError.failedOverTo, null);
      assert.equal(diag.lastError.singleUpstream, true);
      assert.equal(diag.lastError.failoverConfigured, false);
      assert.match(diag.lastError.note, /single upstream proxy .* no backup proxy/);
      assert.equal(diag.recentErrors.length, 1);
    } finally {
      await bridge.close();
    }
  });

  it("records failover chains and the exhausted-failover note for multiple proxies", async () => {
    const a = await closedPort();
    const b = await closedPort();
    const bridge = await bridgeFor([`socks5://127.0.0.1:${a}`, `socks5://127.0.0.1:${b}`]);
    try {
      await connectThroughBridge(bridge.port, "example.test:443");
      const diag = bridge.getDiagnostics();
      assert.equal(diag.errorCount, 2);
      assert.equal(diag.failoverConfigured, true);
      assert.equal(diag.recentErrors[0].failoverTo, `socks5://127.0.0.1:${b}`);
      assert.equal(diag.recentErrors[0].singleUpstream, false);
      assert.equal(diag.recentErrors[1].failoverTo, null);
      assert.match(diag.recentErrors[1].note, /all 2 configured upstream proxies failed/);
    } finally {
      await bridge.close();
    }
  });

  it("tracks success, then death of a single proxy mid-session, and confirms it with a live probe", async () => {
    const target = await startEchoTarget();
    const socks = await startSocks5();
    const bridge = await bridgeFor(socks.url);
    try {
      const ok = await connectThroughBridge(bridge.port, `127.0.0.1:${target.port}`, "ping");
      assert.equal(ok.established, true);
      let diag = bridge.getDiagnostics();
      assert.equal(diag.successCount, 1);
      assert.equal(diag.upstreamReachable, true);
      assert.equal(diag.consecutiveUpstreamErrors, 0);
      assert.equal(diag.errorCount, 0);

      const live = await bridge.probeUpstreams({ timeoutMs: 1000 });
      assert.equal(live.anyReachable, true);
      assert.equal(live.allUnreachable, false);

      await socks.close();
      const after = await connectThroughBridge(bridge.port, `127.0.0.1:${target.port}`, "ping");
      assert.match(after.response, /^HTTP\/1\.1 502/);
      diag = bridge.getDiagnostics();
      assert.equal(diag.errorCount, 1);
      assert.equal(diag.consecutiveUpstreamErrors, 1);
      assert.equal(diag.upstreamReachable, false);

      const dead = await bridge.probeUpstreams({ timeoutMs: 1000 });
      assert.equal(dead.allUnreachable, true);
      assert.equal(dead.anyReachable, false);
      assert.equal(dead.upstreamCount, 1);
      assert.equal(bridge.getDiagnostics().lastProbe.allUnreachable, true);
    } finally {
      await bridge.close();
      await socks.close();
      target.server.close();
    }
  });

  it("records premature EOF and mid-tunnel resets from the upstream, but not client-initiated closes", async () => {
    const eofProxy = await startSocks5({ mode: "eof-after-data" });
    const resetProxy = await startSocks5({ mode: "reset-after-data" });
    const relayProxy = await startSocks5();
    const target = await startEchoTarget();
    try {
      const eofBridge = await bridgeFor(eofProxy.url);
      await connectThroughBridge(eofBridge.port, "example.test:443", "client hello");
      let diag = eofBridge.getDiagnostics();
      assert.equal(diag.lastError?.kind, "TUNNEL");
      assert.match(diag.lastError.message, /premature EOF/);
      assert.equal(diag.errorCount, 1);
      assert.equal(diag.upstreamReachable, false);
      await eofBridge.close();

      const resetBridge = await bridgeFor(resetProxy.url);
      await connectThroughBridge(resetBridge.port, "example.test:443", "client hello");
      diag = resetBridge.getDiagnostics();
      assert.equal(diag.lastError?.kind, "TUNNEL");
      assert.match(diag.lastError.message, /premature EOF|reset mid-tunnel/);
      await resetBridge.close();

      const cleanBridge = await bridgeFor(relayProxy.url);
      await connectThroughBridge(cleanBridge.port, `127.0.0.1:${target.port}`, "hello");
      diag = cleanBridge.getDiagnostics();
      assert.equal(diag.errorCount, 0, "a client-initiated close after a successful exchange is not an upstream error");
      await cleanBridge.close();
    } finally {
      await eofProxy.close();
      await resetProxy.close();
      await relayProxy.close();
      target.server.close();
    }
  });
  it("records a proxy that dies while a tunnel is idle once a live probe confirms it is gone", async () => {
    const socks = await startSocks5();
    const target = await startEchoTarget();
    const bridge = await bridgeFor(socks.url);
    const client = net.connect(bridge.port, "127.0.0.1");
    client.on("error", () => {});
    try {
      await new Promise(resolve => {
        let stage = 0;
        client.on("data", chunk => {
          if (stage === 0 && /^HTTP\/1\.1 200/.test(chunk.toString("latin1"))) {
            stage = 1;
            client.write("hello");
          } else if (stage === 1) {
            stage = 2;
            resolve();
          }
        });
        client.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: x\r\n\r\n`);
      });
      await socks.close();
      const deadline = Date.now() + 5000;
      while (bridge.getDiagnostics().errorCount === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const diag = bridge.getDiagnostics();
      assert.equal(diag.lastError?.kind, "TUNNEL");
      assert.match(diag.lastError.message, /proxy died mid-session/);
      assert.equal(diag.upstreamReachable, false);
    } finally {
      client.destroy();
      await bridge.close();
      target.server.close();
    }
  });
});
