import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import {
  ProxyUnreachableError,
  checkProxyHealth,
  launch,
  launchContext,
  launchPersistentContext,
} from "../index.js";
import {
  normalizeProxyInput,
  resolveProxyPlan,
  shouldBypassHost,
  startProxyBridge,
} from "../proxy.js";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

function snapshotProxyEnv() {
  const saved = {};
  for (const key of PROXY_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const key of PROXY_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

let restoreEnv;

afterEach(() => {
  mock.restoreAll();
  if (restoreEnv) {
    restoreEnv();
    restoreEnv = undefined;
  }
});

function listenServer(server) {
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function connectAndSendConnect(proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, "127.0.0.1", () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        sock.off("data", onData);
        const header = buf.subarray(0, idx).toString("latin1");
        const rest = buf.subarray(idx + 4);
        resolve({ sock, header, rest });
      }
    };
    sock.on("data", onData);
    sock.once("error", reject);
  });
}

function checkPortClosed(port) {
  return new Promise(resolve => {
    const sock = net.connect(port, "127.0.0.1");
    sock.once("connect", () => {
      sock.destroy();
      resolve(false);
    });
    sock.once("error", () => {
      sock.destroy();
      resolve(true);
    });
  });
}

describe("proxy parsing, env resolution, and bypass rules", () => {
  it("parses string and object proxy specs including embedded credentials", () => {
    const s1 = normalizeProxyInput("http://user%40a:p%3Ass@proxy.example:8080/");
    assert.equal(s1.protocol, "http:");
    assert.equal(s1.hostname, "proxy.example");
    assert.equal(s1.port, 8080);
    assert.equal(s1.username, "user@a");
    assert.equal(s1.password, "p:ss");

    const s2 = normalizeProxyInput("127.0.0.1:3128", "localhost,.internal");
    assert.equal(s2.protocol, "http:");
    assert.equal(s2.port, 3128);
    assert.equal(s2.bypass, "localhost,.internal");

    const s3 = normalizeProxyInput({
      server: "socks5://embedded:old@127.0.0.1:1080",
      username: "explicit",
      password: "new",
      bypass: ".local",
    });
    assert.equal(s3.protocol, "socks5:");
    assert.equal(s3.username, "explicit");
    assert.equal(s3.password, "new");
    assert.equal(s3.bypass, ".local");

    const ipv6 = normalizeProxyInput("http://[::1]:8888");
    assert.equal(ipv6.hostname, "::1");
    assert.equal(ipv6.port, 8888);

    assert.deepEqual(normalizeProxyInput(null), { disabled: true });
    assert.deepEqual(normalizeProxyInput("direct://"), { disabled: true });
    assert.deepEqual(normalizeProxyInput({ server: "direct://" }), { disabled: true });
    assert.equal(normalizeProxyInput(undefined), undefined);
  });

  it("rejects malformed or unsupported proxy specs", () => {
    assert.throws(() => normalizeProxyInput(""), TypeError);
    assert.throws(() => normalizeProxyInput("   "), TypeError);
    assert.throws(() => normalizeProxyInput("ftp://proxy:21"), TypeError);
    assert.throws(() => normalizeProxyInput("http://proxy:80\r\nX-Bad: 1"), TypeError);
    assert.throws(() => normalizeProxyInput({ server: "http://proxy:80", extra: true }), TypeError);
    assert.throws(() => normalizeProxyInput({ server: "socks4://proxy:1080", username: "u" }), TypeError);
    assert.throws(() => normalizeProxyInput({ server: "direct://", username: "u" }), TypeError);
    assert.throws(
      () => normalizeProxyInput({ server: "socks5://proxy:1080", username: "a".repeat(256) }),
      TypeError
    );
    assert.throws(() => normalizeProxyInput("http://proxy:80", "ok\r\nbad"), TypeError);
  });

  it("resolves environment proxies with standard precedence and loopback bypass", () => {
    const plan = resolveProxyPlan(undefined, undefined, {
      env: {
        HTTP_PROXY: "http://upper:1@10.0.0.1:8080",
        http_proxy: "http://lower:2@10.0.0.2:8080",
        HTTPS_PROXY: "https://sec:3@10.0.0.3:8443",
        NO_PROXY: ".internal,10.0.0.0/8",
      },
    });
    assert.equal(plan.mode, "bridge");
    assert.equal(plan.httpUpstream.hostname, "10.0.0.2");
    assert.equal(plan.httpUpstream.username, "lower");
    assert.equal(plan.httpsUpstream.hostname, "10.0.0.3");
    assert.equal(plan.httpsUpstream.protocol, "https:");
    assert.equal(plan.chromiumBypass, "localhost,127.0.0.1,::1,.internal,10.0.0.0/8");

    const starBypass = resolveProxyPlan(undefined, undefined, {
      env: { HTTPS_PROXY: "http://10.0.0.1:8080", NO_PROXY: "*" },
    });
    assert.equal(starBypass.mode, "disabled");

    const explicitStarBypass = resolveProxyPlan(undefined, "*", {
      env: { HTTPS_PROXY: "http://10.0.0.1:8080" },
    });
    assert.equal(explicitStarBypass.mode, "disabled");

    const starBypassNoEnv = resolveProxyPlan(undefined, "*", { env: {} });
    assert.equal(starBypassNoEnv.mode, "none");

    const emptyLowerFallback = resolveProxyPlan(undefined, undefined, {
      env: {
        https_proxy: "",
        HTTPS_PROXY: "http://upper:ok@10.0.0.9:8080",
        no_proxy: "   ",
        NO_PROXY: ".internal",
      },
    });
    assert.equal(emptyLowerFallback.mode, "bridge");
    assert.equal(emptyLowerFallback.httpsUpstream.hostname, "10.0.0.9");
    assert.equal(emptyLowerFallback.chromiumBypass, "localhost,127.0.0.1,::1,.internal");

    const disabled = resolveProxyPlan(null, undefined, {
      env: { HTTPS_PROXY: "http://10.0.0.1:8080" },
    });
    assert.equal(disabled.mode, "disabled");
  });

  it("matches bypass rules including CIDR, leading dots, wildcards, and ports", () => {
    const rules = [".corp.test", "*.wild.test", "10.0.0.0/8", "exact.test:8443", "<local>"];
    assert.equal(shouldBypassHost("api.corp.test", 443, rules), true);
    assert.equal(shouldBypassHost("corp.test", 443, rules), true);
    assert.equal(shouldBypassHost("a.wild.test", 443, rules), true);
    assert.equal(shouldBypassHost("10.12.34.56", 443, rules), true);
    assert.equal(shouldBypassHost("192.168.1.1", 443, rules), false);
    assert.equal(shouldBypassHost("fd12:3456::1", 443, ["fd00::/8"]), true);
    assert.equal(shouldBypassHost("2001:db8::1", 443, ["fd00::/8"]), false);
    assert.equal(shouldBypassHost("::1", 443, ["::1/128"]), true);
    assert.equal(shouldBypassHost("exact.test", 8443, rules), true);
    assert.equal(shouldBypassHost("exact.test", 443, rules), false);
    assert.equal(shouldBypassHost("intranet", 80, rules), true);
    assert.equal(shouldBypassHost("sub.domain.test", 443, ["domain.test"], { envSemantics: true }), true);
    assert.equal(shouldBypassHost("sub.domain.test", 443, ["domain.test"], { envSemantics: false }), false);
  });

  it("classifies IPv6-mapped loopback so <loopback> and CIDR rules see its IPv4 form", () => {
    // Regression: <loopback> matched raw strings only, so ::ffff:127.0.0.1 fell
    // through the check and loopback traffic was routed to the upstream proxy.
    assert.equal(shouldBypassHost("::ffff:127.0.0.1", 443, ["<loopback>"]), true);
    assert.equal(shouldBypassHost("::ffff:127.5.5.5", 443, ["<loopback>"]), true);
    assert.equal(shouldBypassHost("::1", 443, ["<loopback>"]), true);
    assert.equal(shouldBypassHost("127.0.0.1", 443, ["<loopback>"]), true);
    assert.equal(shouldBypassHost("127.5.5.5", 443, ["<loopback>"]), true);
    assert.equal(shouldBypassHost("localhost", 443, ["<loopback>"]), true);
    assert.equal(shouldBypassHost("build.localhost", 443, ["<loopback>"]), true);

    // A mapped non-loopback address must not pass as loopback.
    assert.equal(shouldBypassHost("::ffff:8.8.8.8", 443, ["<loopback>"]), false);
    assert.equal(shouldBypassHost("::ffff:10.0.0.1", 443, ["<loopback>"]), false);
    assert.equal(shouldBypassHost("2001:db8::1", 443, ["<loopback>"]), false);
  });

  it("matches CIDR rules through the mapped IPv4 form of an IPv6 address", () => {
    // The mapped address is tested against the rule too, so an IPv6-mapped
    // host hits the same IPv4 range a literal IPv4 host would.
    assert.equal(shouldBypassHost("::ffff:127.5.5.5", 443, ["127.0.0.0/8"]), true);
    assert.equal(shouldBypassHost("::ffff:10.1.2.3", 443, ["10.0.0.0/8"]), true);
    assert.equal(shouldBypassHost("::ffff:192.168.1.1", 443, ["10.0.0.0/8"]), false);
    // Bracketed IPv6 literals are unwrapped before matching.
    assert.equal(shouldBypassHost("[::ffff:10.1.2.3]", 443, ["10.0.0.0/8"]), true);
  });
});

describe("local proxy bridge tunneling", () => {
  it("sends preemptive Proxy-Authorization on CONNECT and plain HTTP requests", async () => {
    const expectedAuth = `Basic ${Buffer.from("agent:secret-jwt").toString("base64")}`;

    // Local TCP echo target
    const echoServer = net.createServer(sock => {
      sock.on("data", chunk => sock.end(Buffer.concat([Buffer.from("ECHO:"), chunk])));
    });
    const echoPort = await listenServer(echoServer);

    // Strict upstream HTTP proxy requiring preemptive auth (403 otherwise)
    const seen = [];
    const upstreamProxy = http.createServer((req, res) => {
      seen.push({ type: "http", url: req.url, auth: req.headers["proxy-authorization"] });
      if (req.headers["proxy-authorization"] !== expectedAuth) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("HTTP-OK");
    });
    upstreamProxy.on("connect", (req, clientSock, head) => {
      seen.push({ type: "connect", url: req.url, auth: req.headers["proxy-authorization"] });
      if (req.headers["proxy-authorization"] !== expectedAuth) {
        clientSock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const [host, port] = req.url.split(":");
      const targetSock = net.connect(Number(port), host, () => {
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) targetSock.write(head);
        targetSock.pipe(clientSock);
        clientSock.pipe(targetSock);
      });
      targetSock.on("error", () => clientSock.destroy());
      clientSock.on("error", () => targetSock.destroy());
    });
    const upstreamPort = await listenServer(upstreamProxy);

    const plan = resolveProxyPlan(`http://agent:secret-jwt@127.0.0.1:${upstreamPort}`);
    const bridge = await startProxyBridge(plan);
    try {
      // 1. CONNECT tunnel
      const { sock, header, rest } = await connectAndSendConnect(bridge.port, `127.0.0.1:${echoPort}`);
      assert.match(header, /^HTTP\/1\.1 200 /);
      sock.write("hello-tunnel");
      const received = await new Promise(resolve => {
        const chunks = rest.length ? [rest] : [];
        sock.on("data", c => chunks.push(c));
        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      assert.equal(received, "ECHO:hello-tunnel");

      // 2. Plain HTTP request
      const body = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: bridge.port, method: "GET", path: "http://example.invalid/ping" },
          res => {
            const chunks = [];
            res.on("data", c => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.deepEqual(body, { status: 200, text: "HTTP-OK" });

      assert.equal(seen.length, 2);
      assert.equal(seen[0].auth, expectedAuth);
      assert.equal(seen[1].auth, expectedAuth);
    } finally {
      await bridge.close();
      upstreamProxy.close();
      echoServer.close();
    }
  });

  it("tunnels CONNECT and plain HTTP through an authenticated SOCKS5 proxy with remote DNS", async () => {
    const httpTarget = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`TARGET:${req.url}`);
    });
    const targetPort = await listenServer(httpTarget);

    const socksSeen = [];
    const socksServer = net.createServer(sock => {
      let stage = 0;
      let buf = Buffer.alloc(0);
      const onData = chunk => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0) {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          buf = buf.subarray(2 + n);
          sock.write(Buffer.from([0x05, 0x02]));
          stage = 1;
        }
        if (stage === 1) {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 3 + ulen) return;
          const user = buf.subarray(2, 2 + ulen).toString("utf8");
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
          buf = buf.subarray(3 + ulen + plen);
          if (user !== "res" || pass !== "p@ss") {
            sock.end(Buffer.from([0x01, 0x01]));
            return;
          }
          sock.write(Buffer.from([0x01, 0x00]));
          stage = 2;
        }
        if (stage === 2) {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let host, offset;
          if (atyp === 0x03) {
            if (buf.length < 5) return;
            const dlen = buf[4];
            if (buf.length < 5 + dlen + 2) return;
            host = buf.subarray(5, 5 + dlen).toString("utf8");
            offset = 5 + dlen;
          } else {
            return;
          }
          const port = buf.readUInt16BE(offset);
          const rest = buf.subarray(offset + 2);
          sock.off("data", onData);
          socksSeen.push({ host, port, atyp });
          // Route synthetic remote hostname to local httpTarget
          const up = net.connect(targetPort, "127.0.0.1", () => {
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length) up.write(rest);
            sock.pipe(up);
            up.pipe(sock);
          });
          up.on("error", () => sock.destroy());
          sock.on("error", () => up.destroy());
        }
      };
      sock.on("data", onData);
    });
    const socksPort = await listenServer(socksServer);

    const plan = resolveProxyPlan({
      server: `socks5://127.0.0.1:${socksPort}`,
      username: "res",
      password: "p@ss",
    });
    const bridge = await startProxyBridge(plan);
    try {
      const body = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: bridge.port, method: "GET", path: "http://remote-only.example/check" },
          res => {
            const chunks = [];
            res.on("data", c => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.deepEqual(body, { status: 200, text: "TARGET:/check" });
      assert.deepEqual(socksSeen, [{ host: "remote-only.example", port: 80, atyp: 0x03 }]);
    } finally {
      await bridge.close();
      socksServer.close();
      httpTarget.close();
    }
  });

  it("handles 100 Continue before 200 on CONNECT and rejects malformed authority", async () => {
    const echoServer = net.createServer(sock => sock.on("data", chunk => sock.write(chunk)));
    await new Promise(resolve => echoServer.listen(0, "127.0.0.1", resolve));
    const echoPort = echoServer.address().port;

    const proxyServer = net.createServer(clientSock => {
      let buf = "";
      clientSock.on("data", chunk => {
        buf += chunk.toString("latin1");
        if (!buf.includes("\r\n\r\n")) return;
        clientSock.removeAllListeners("data");
        const firstLine = buf.split("\r\n", 1)[0];
        const target = firstLine.split(" ")[1];
        const [host, port] = target.split(":");
        const up = net.connect(Number(port), host, () => {
          clientSock.write("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 Connection Established\r\n\r\n");
          clientSock.pipe(up);
          up.pipe(clientSock);
        });
        up.on("error", () => clientSock.destroy());
      });
    });
    await new Promise(resolve => proxyServer.listen(0, "127.0.0.1", resolve));
    const proxyPort = proxyServer.address().port;

    const plan = resolveProxyPlan(`http://127.0.0.1:${proxyPort}`, undefined, { allowEnv: false });
    const bridge = await startProxyBridge(plan);
    try {
      const sock = net.connect(bridge.port, "127.0.0.1");
      await new Promise(resolve => sock.once("connect", resolve));
      sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      const resp = await new Promise(resolve => sock.once("data", d => resolve(d.toString("latin1"))));
      assert.match(resp, /^HTTP\/1\.1 200 /);
      sock.write("ping-100");
      const echoed = await new Promise(resolve => sock.once("data", d => resolve(d.toString("utf8"))));
      assert.equal(echoed, "ping-100");
      sock.destroy();

      const badSock = net.connect(bridge.port, "127.0.0.1");
      await new Promise(resolve => badSock.once("connect", resolve));
      badSock.write("CONNECT evil@host:443 HTTP/1.1\r\nHost: evil@host:443\r\n\r\n");
      const badResp = await new Promise(resolve => badSock.once("data", d => resolve(d.toString("latin1"))));
      assert.match(badResp, /^HTTP\/1\.1 400 /);
      badSock.destroy();
    } finally {
      await bridge.close();
      await new Promise(resolve => proxyServer.close(resolve));
      await new Promise(resolve => echoServer.close(resolve));
    }
  });
});

describe("standard-chromium-local SDK proxy lifecycle integration", () => {
  it("starts and cleans up local bridge for launch, launchContext, launchPersistentContext, and per-context proxy", async () => {
    restoreEnv = snapshotProxyEnv();

    let capturedLaunchOpts;
    let capturedContextOpts;
    mock.method(chromium, "launch", async opts => {
      capturedLaunchOpts = opts;
      return {
        newContext: async ctxOpts => {
          capturedContextOpts = ctxOpts;
          return { close: async () => {} };
        },
        newPage: async pageOpts => ({ pageOpts, close: async () => {} }),
        close: async () => {},
      };
    });

    // 1. launch() with explicit authenticated proxy
    const browser = await launch({
      proxy: "http://user:pass@127.0.0.1:9999",
      proxyBypass: ".local",
      ignoreHTTPSErrors: true,
    });
    assert.match(capturedLaunchOpts.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(capturedLaunchOpts.proxy.bypass, ".local");
    const launchBridgePort = Number(new URL(capturedLaunchOpts.proxy.server).port);

    // Per-context override with authenticated SOCKS5
    const ctx = await browser.newContext({ proxy: "socks5://u:p@127.0.0.1:1080" });
    assert.equal(capturedContextOpts.ignoreHTTPSErrors, true);
    assert.match(capturedContextOpts.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    const ctxBridgePort = Number(new URL(capturedContextOpts.proxy.server).port);
    assert.notEqual(ctxBridgePort, launchBridgePort);
    await ctx.close();
    assert.equal(await checkPortClosed(ctxBridgePort), true);

    await browser.close();
    assert.equal(await checkPortClosed(launchBridgePort), true);

    // 2. launch({ proxy: null }) disables env proxy
    process.env.HTTPS_PROXY = "http://user:pass@127.0.0.1:8888";
    const directBrowser = await launch({ proxy: null });
    assert.deepEqual(capturedLaunchOpts.args, ["--no-proxy-server"]);
    assert.equal(capturedLaunchOpts.proxy, undefined);
    await directBrowser.close();

    // 3. launch() auto-inherits env HTTPS_PROXY
    const envBrowser = await launch();
    assert.match(capturedLaunchOpts.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(capturedLaunchOpts.proxy.bypass, "localhost,127.0.0.1,::1");
    const envBridgePort = Number(new URL(capturedLaunchOpts.proxy.server).port);
    await envBrowser.close();
    assert.equal(await checkPortClosed(envBridgePort), true);

    // 4. launchContext cleans up bridge even if newContext fails
    mock.restoreAll();
    let failedBridgePort;
    mock.method(chromium, "launch", async opts => {
      failedBridgePort = Number(new URL(opts.proxy.server).port);
      return {
        newContext: async () => {
          throw new Error("boom");
        },
        close: async () => {},
      };
    });
    await assert.rejects(() => launchContext({ contextOptions: { proxy: "http://u:p@127.0.0.1:8080" } }), /boom/);
    assert.equal(await checkPortClosed(failedBridgePort), true);

    // 5. launchPersistentContext starts and closes bridge
    mock.restoreAll();
    let persistentBridgePort;
    mock.method(chromium, "launchPersistentContext", async (_dir, opts) => {
      persistentBridgePort = Number(new URL(opts.proxy.server).port);
      return { close: async () => {} };
    });
    const persistent = await launchPersistentContext({
      userDataDir: "./tmp-profile",
      proxy: "http://u:p@127.0.0.1:8080",
    });
    await persistent.close();
    assert.equal(await checkPortClosed(persistentBridgePort), true);
  });

  it("validates proxy and ignoreHTTPSErrors before invoking Playwright", async () => {
    restoreEnv = snapshotProxyEnv();
    const launchSpy = mock.method(chromium, "launch", async () => ({}));
    const persistentSpy = mock.method(chromium, "launchPersistentContext", async () => ({}));

    await assert.rejects(() => launch({ proxy: "" }), TypeError);
    await assert.rejects(() => launch({ proxy: "ftp://127.0.0.1:21" }), TypeError);
    await assert.rejects(() => launch({ proxy: { server: "http://127.0.0.1:8080", bad: 1 } }), TypeError);
    await assert.rejects(() => launch({ ignoreHTTPSErrors: "yes" }), TypeError);
    await assert.rejects(() => launch({ proxyBypass: 123 }), TypeError);
    await assert.rejects(
      () => launchPersistentContext({ userDataDir: "./p", proxy: { server: "socks4://127.0.0.1:1080", username: "u" } }),
      TypeError
    );
    await assert.rejects(
      () => launchContext({ proxy: "http://127.0.0.1:8080", contextOptions: { proxy: "ftp://bad:21" } }),
      TypeError
    );

    assert.equal(launchSpy.mock.callCount(), 0);
    assert.equal(persistentSpy.mock.callCount(), 0);
  });

  it("supports proxy lists, pre-launch health checks, live bridge failover, and error surfacing", async () => {
    restoreEnv = snapshotProxyEnv();
    process.env.LOCAL_CHROMIUM_SILENT_PROXY_ERRORS = "1";
    try {
      // Reserve and immediately close a dead port
      const deadSrv = net.createServer();
      const deadPort = await listenServer(deadSrv);
      await new Promise(resolve => deadSrv.close(resolve));

      // Local echo target
      const echoServer = net.createServer(sock => {
        sock.on("data", chunk => sock.end(Buffer.concat([Buffer.from("OK:"), chunk])));
      });
      const echoPort = await listenServer(echoServer);

      // Healthy backup HTTP/CONNECT proxy
      const backupHits = [];
      const backupProxy = http.createServer((req, res) => {
        backupHits.push({ type: "http", url: req.url });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("BACKUP-HTTP");
      });
      backupProxy.on("connect", (req, clientSock, head) => {
        backupHits.push({ type: "connect", url: req.url });
        const [host, port] = req.url.split(":");
        const up = net.connect(Number(port), host, () => {
          clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) up.write(head);
          up.pipe(clientSock);
          clientSock.pipe(up);
        });
        up.on("error", () => clientSock.destroy());
      });
      const backupPort = await listenServer(backupProxy);

      try {
        // 1. Standalone checkProxyHealth reports dead + healthy clearly
        const hc = await checkProxyHealth([`http://127.0.0.1:${deadPort}`, `http://127.0.0.1:${backupPort}`], {
          timeoutMs: 2000,
        });
        assert.equal(hc.ok, true);
        assert.deepEqual(hc.healthy, [`http://127.0.0.1:${backupPort}`]);
        assert.equal(hc.results[0].ok, false);
        assert.equal(hc.results[1].ok, true);

        // 2. launch with proxyHealthCheck rejects when all proxies are dead
        const launchSpy = mock.method(chromium, "launch", async () => ({ close: async () => {} }));
        await assert.rejects(
          () => launch({ proxy: `http://user:secret@127.0.0.1:${deadPort}`, proxyHealthCheck: { timeoutMs: 1000 } }),
          err => {
            assert.ok(err instanceof ProxyUnreachableError);
            assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${deadPort}`));
            assert.doesNotMatch(err.message, /secret/);
            assert.equal(err.results.length, 1);
            assert.equal(err.results[0].ok, false);
            return true;
          }
        );
        assert.equal(launchSpy.mock.callCount(), 0);

        // 3. Live bridge failover from dead primary -> healthy backup (without pre-check) + onProxyError + diagnostics
        const errors = [];
        const plan = resolveProxyPlan(
          [`http://127.0.0.1:${deadPort}`, `http://127.0.0.1:${backupPort}`],
          undefined,
          { allowEnv: false }
        );
        const bridge = await startProxyBridge({ ...plan, onProxyError: ev => errors.push(ev) });
        try {
          const { sock, header, rest } = await connectAndSendConnect(bridge.port, `127.0.0.1:${echoPort}`);
          assert.match(header, /^HTTP\/1\.1 200 /);
          sock.write("failover-test");
          const echoed = await new Promise(resolve => {
            const chunks = rest.length ? [rest] : [];
            sock.on("data", c => chunks.push(c));
            sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          });
          assert.equal(echoed, "OK:failover-test");

          // Plain HTTP also fails over to backup
          const httpBody = await new Promise((resolve, reject) => {
            const req = http.request(
              { host: "127.0.0.1", port: bridge.port, method: "GET", path: "http://example.invalid/hi" },
              res => {
                const chunks = [];
                res.on("data", c => chunks.push(c));
                res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
              }
            );
            req.on("error", reject);
            req.end();
          });
          assert.equal(httpBody, "BACKUP-HTTP");

          const diag = bridge.getDiagnostics();
          assert.equal(diag.activeHttpsUpstream, `http://127.0.0.1:${backupPort}`);
          assert.equal(diag.activeHttpUpstream, `http://127.0.0.1:${backupPort}`);
          assert.equal(diag.failovers, 2);
          assert.ok(errors.length >= 2);
          assert.equal(errors[0].upstream, `http://127.0.0.1:${deadPort}`);
          assert.equal(errors[0].failedOverTo, `http://127.0.0.1:${backupPort}`);
        } finally {
          await bridge.close();
        }
      } finally {
        backupProxy.close();
        echoServer.close();
      }
    } finally {
      delete process.env.LOCAL_CHROMIUM_SILENT_PROXY_ERRORS;
    }
  });
});
