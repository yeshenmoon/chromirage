#!/usr/bin/env node
// TEMPORARY diagnostic probe (tunnel-drop investigation — safe to delete).
//
// Classifies WHO kills a CONNECT tunnel: our bridge, the upstream proxy, or the destination.
// The same tunnel is driven through three transports, byte-counted at both layers:
//   node bench/tunnel-probe.mjs --mode direct
//   node bench/tunnel-probe.mjs --mode upstream --upstream http://127.0.0.1:7897
//   node bench/tunnel-probe.mjs --mode bridge   --upstream http://127.0.0.1:7897
//   node bench/tunnel-probe.mjs --mode all      --upstream http://127.0.0.1:7897
//
// Two phases per (mode, host) cell:
//   idle — open the tunnel and send NOTHING; if the peer closes before any ClientHello the drop
//          is transport/routing, not a TLS-layer decision by the destination.
//   tls  — real TLS handshake + minimal GET (Chrome UA); count bytes each way and who FINs first.
//
// Reading the result:
//   direct + upstream + bridge all die with 0 bytes back  -> destination / local network path
//   direct ok, upstream dies (bridge dies too)            -> upstream proxy cuts the tunnel
//   direct ok, upstream ok, bridge dies                   -> OUR code drops the tunnel
//   idle survives but tls dies after we send bytes        -> peer reacts to the TLS payload itself
//
// Output: one NDJSON line per attempt on stdout; a human summary on stderr at the end.

import net from "node:net";
import tls from "node:tls";
import { resolveProxyPlan, startProxyBridge } from "../proxy.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const DEFAULT_HOSTS = [
  "example.com:443",
  "js.px-cloud.net:443",
  "collector-pxhyx10rg3.px-cloud.net:443",
  "dvp.px-cloud.net:443",
  "reporting.cdndex.io:443",
];

function parseArgs(argv) {
  const out = {
    mode: "all",
    upstream: "http://127.0.0.1:7897",
    hosts: [],
    reps: 2,
    concurrent: 1,
    phase: "all",
    timeoutMs: 12_000,
    idleMs: 8_000,
    gapMs: 300,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "--mode": out.mode = next(); break;
      case "--upstream": out.upstream = next(); break;
      case "--host": out.hosts.push(next()); break;
      case "--hosts": out.hosts.push(...String(next()).split(",").map(s => s.trim()).filter(Boolean)); break;
      case "--reps": out.reps = Number(next()); break;
      case "--concurrent": out.concurrent = Number(next()); break;
      case "--phase": out.phase = next(); break;
      case "--timeout": out.timeoutMs = Number(next()); break;
      case "--idle": out.idleMs = Number(next()); break;
      case "--gap": out.gapMs = Number(next()); break;
      case "--help":
        console.error("usage: node bench/tunnel-probe.mjs [--mode direct|upstream|bridge|all] [--upstream URL] [--host h:p]... [--reps N] [--phase idle|tls|all] [--timeout MS] [--idle MS]");
        process.exit(2);
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!["direct", "upstream", "bridge", "all"].includes(out.mode)) throw new Error(`bad --mode ${out.mode}`);
  if (!["idle", "tls", "all"].includes(out.phase)) throw new Error(`bad --phase ${out.phase}`);
  if (!out.hosts.length) out.hosts = [...DEFAULT_HOSTS];
  return out;
}

function splitHostPort(authority) {
  const idx = authority.lastIndexOf(":");
  if (idx === -1) throw new Error(`need host:port, got "${authority}"`);
  const host = authority.slice(0, idx);
  const port = Number(authority.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`bad port in "${authority}"`);
  return { host, port };
}

function parseUpstream(raw) {
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  const protocol = url.protocol.toLowerCase();
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(protocol)) throw new Error(`probe supports http/https/socks5 upstreams, got ${protocol}`);
  return {
    protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : (protocol === "http:" || protocol === "https:" ? 80 : 1080),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    label: `${protocol}//${url.host}`,
  };
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, autoSelectFamily: true });
    socket.setNoDelay(true);
    const onError = err => { cleanup(); socket.destroy(); reject(err); };
    const onConnect = () => { cleanup(); resolve(socket); };
    const onTimeout = () => { cleanup(); socket.destroy(); reject(new Error(`connect timeout to ${host}:${port}`)); };
    const cleanup = () => {
      socket.setTimeout(0);
      socket.off("error", onError);
      socket.off("connect", onConnect);
      socket.off("timeout", onTimeout);
    };
    socket.setTimeout(timeoutMs, onTimeout);
    socket.once("error", onError);
    socket.once("connect", onConnect);
  });
}

// Reads until CRLFCRLF (or LF LF), then DETACHES all listeners and pauses so the socket can be
// handed to tls.connect without losing bytes. Mirrors SocketReader semantics in proxy.js.
function readHeaderEnd(socket, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      let idx = buf.indexOf("\r\n\r\n");
      let delimLen = 4;
      if (idx === -1) { idx = buf.indexOf("\n\n"); delimLen = 2; }
      if (idx !== -1) {
        cleanup();
        socket.pause();
        resolve({ header: buf.subarray(0, idx).toString("latin1"), extra: buf.subarray(idx + delimLen) });
        return;
      }
      if (buf.length > maxBytes) {
        cleanup();
        reject(new Error("proxy CONNECT response headers exceeded limit"));
      }
    };
    const onEnd = () => { cleanup(); reject(new Error("EOF while reading proxy CONNECT response")); };
    const onError = err => { cleanup(); reject(err); };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
      socket.setTimeout(0);
    };
    socket.on("data", onData);
    socket.on("end", onEnd);
    socket.on("error", onError);
  });
}

// Byte-for-byte the CONNECT request openHttpProxyTunnel() sends in proxy.js, so the upstream sees
// the exact same traffic in --mode upstream as it does behind our bridge.
async function openManualTunnel(upstream, host, port, timeoutMs) {
  const socket = await connectTcp(upstream.hostname, upstream.port, timeoutMs);
  try {
    if (upstream.protocol === "http:" || upstream.protocol === "https:") {
      const authority = `${host}:${port}`;
      let requestText =
        `CONNECT ${authority} HTTP/1.1\r\n` +
        `Host: ${authority}\r\n` +
        `Proxy-Connection: keep-alive\r\n`;
      if (upstream.username !== undefined || upstream.password !== undefined) {
        requestText += `Proxy-Authorization: Basic ${Buffer.from(`${upstream.username ?? ""}:${upstream.password ?? ""}`).toString("base64")}\r\n`;
      }
      requestText += "\r\n";
      socket.write(requestText);
      const { header, extra } = await readHeaderEnd(socket);
      const statusLine = header.split(/\r?\n/)[0] || "";
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
      const status = match ? Number(match[1]) : 0;
      if (status < 200 || status >= 300) throw new Error(`upstream CONNECT rejected: ${statusLine}`);
      return { socket, statusLine, extra };
    }
    // socks5 / socks5h — mirror openSocks5Tunnel() in proxy.js (auth is rare but handled).
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    let pending = Buffer.alloc(0);
    const readExact = async count => {
      while (pending.length < count) {
        const chunk = await new Promise((resolve, reject) => {
          const onData = c => { cleanup(); resolve(c); };
          const onEnd = () => { cleanup(); reject(new Error("EOF in SOCKS5 handshake")); };
          const onError = err => { cleanup(); reject(err); };
          const cleanup = () => { socket.off("data", onData); socket.off("end", onEnd); socket.off("error", onError); };
          socket.on("data", onData);
          socket.on("end", onEnd);
          socket.on("error", onError);
        });
        pending = Buffer.concat([pending, chunk]);
      }
      const out = pending.subarray(0, count);
      pending = pending.subarray(count);
      return out;
    };
    const methodReply = await readExact(2);
    if (methodReply[0] !== 0x05) throw new Error(`invalid SOCKS5 version ${methodReply[0]}`);
    if (methodReply[1] === 0x02) {
      const userBuf = Buffer.from(upstream.username ?? "", "utf8");
      const passBuf = Buffer.from(upstream.password ?? "", "utf8");
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      const authReply = await readExact(2);
      if (authReply[1] !== 0x00) throw new Error("SOCKS5 auth failed");
    } else if (methodReply[1] !== 0x00) {
      throw new Error(`SOCKS5 method rejected: 0x${methodReply[1].toString(16)}`);
    }
    const hostBuf = Buffer.from(host, "utf8");
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    const replyHead = await readExact(4);
    if (replyHead[1] !== 0x00) throw new Error(`SOCKS5 connect failed: 0x${replyHead[1].toString(16)}`);
    const atyp = replyHead[3];
    if (atyp === 0x01) await readExact(4 + 2);
    else if (atyp === 0x04) await readExact(16 + 2);
    else if (atyp === 0x03) { const l = await readExact(1); await readExact(l[0] + 2); }
    else throw new Error(`bad SOCKS5 atyp ${atyp}`);
    socket.pause();
    return { socket, statusLine: "SOCKS5 0x00 granted", extra: pending };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function openBridgeTunnel(bridgePort, host, port, timeoutMs) {
  const socket = await connectTcp("127.0.0.1", bridgePort, timeoutMs);
  try {
    const authority = `${host}:${port}`;
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    const { header, extra } = await readHeaderEnd(socket);
    const statusLine = header.split(/\r?\n/)[0] || "";
    if (!/^HTTP\/\d+\.\d+\s+2\d\d/.test(statusLine)) throw new Error(`bridge CONNECT rejected: ${statusLine}`);
    return { socket, statusLine, extra };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

function waitForClose(socket, ms) {
  return new Promise(resolve => {
    const onClose = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { socket.off("close", onClose); resolve(false); }, ms);
    socket.once("close", onClose);
  });
}

async function probeOnce({ mode, upstream, bridgePort, authority, phase, timeoutMs, idleMs, rep }) {
  const { host, port } = splitHostPort(authority);
  const rec = { t: new Date().toISOString(), mode, host: authority, phase, rep };
  const t0 = Date.now();
  let raw;
  try {
    if (mode === "direct") {
      raw = await connectTcp(host, port, timeoutMs);
      rec.connectMs = Date.now() - t0;
    } else if (mode === "upstream") {
      const tunnel = await openManualTunnel(upstream, host, port, timeoutMs);
      raw = tunnel.socket;
      rec.connectMs = Date.now() - t0;
      rec.tunnelStatus = tunnel.statusLine;
      if (tunnel.extra && tunnel.extra.length) rec.tunnelExtraBytes = tunnel.extra.length;
    } else {
      const tunnel = await openBridgeTunnel(bridgePort, host, port, timeoutMs);
      raw = tunnel.socket;
      rec.connectMs = Date.now() - t0;
      rec.tunnelStatus = tunnel.statusLine;
      if (tunnel.extra && tunnel.extra.length) rec.tunnelExtraBytes = tunnel.extra.length;
    }
  } catch (err) {
    rec.outcome = "connect-failed";
    rec.error = String(err && err.message ? err.message : err).slice(0, 160);
    rec.elapsedMs = Date.now() - t0;
    return rec;
  }

  // Raw-socket close-origin accounting. NO 'data' listener is attached here on purpose: tls owns
  // the readable side from here on (an extra 'data' listener would steal payload bytes).
  const baseRead = raw.bytesRead;
  const baseWritten = raw.bytesWritten;
  let finFromRemote = false;
  let rawError = null;
  raw.on("end", () => { finFromRemote = true; });
  raw.on("error", err => { rawError = err; });

  const closeOrigin = () => {
    if (rawError) return `rst:${rawError.code || rawError.message}`;
    if (finFromRemote) return "remote-fin";
    return raw.destroyed ? "local-destroy" : "none";
  };

  if (phase === "idle") {
    const closed = await waitForClose(raw, idleMs);
    rec.outcome = closed ? (finFromRemote ? "peer-fin-before-clienthello" : "peer-close-before-clienthello") : "idle-alive";
    rec.closeOrigin = closeOrigin();
    rec.tunnelBytesRead = raw.bytesRead - baseRead;
    rec.tunnelBytesWritten = raw.bytesWritten - baseWritten;
    rec.elapsedMs = Date.now() - t0;
    raw.destroy();
    return rec;
  }

  // tls phase: real handshake + minimal GET, then watch who closes first.
  const requestText =
    `GET / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${UA}\r\nAccept: */*\r\nConnection: close\r\n\r\n`;
  rec.requestBytes = Buffer.byteLength(requestText);
  const result = await new Promise(resolve => {
    let settled = false;
    let tlsBytesDown = 0;
    let firstByteAt = null;
    let secureAt = null;
    const chunks = [];
    const done = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      const head = Buffer.concat(chunks).toString("latin1");
      const statusLine = head.split(/\r?\n/)[0] || "";
      resolve({
        outcome,
        secureMs: secureAt === null ? null : secureAt - t0,
        firstByteMs: firstByteAt === null ? null : firstByteAt - t0,
        tlsBytesDown,
        statusLine: statusLine.slice(0, 120),
        responseHeadSample: head.slice(0, 200).replace(/\r?\n/g, " | "),
        closeOrigin: closeOrigin(),
      });
    };
    const deadline = setTimeout(() => done(finFromRemote || rawError ? "eof-after-bytes" : "local-timeout"), timeoutMs);

    let sock;
    try {
      sock = tls.connect({
        socket: raw,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false, // measure the transport; cert validity is not what this probe is about
        ALPNProtocols: ["http/1.1"],
      });
    } catch (err) {
      done("tls-wrap-failed");
      return;
    }
    sock.on("secureConnect", () => {
      secureAt = Date.now();
      sock.write(requestText);
    });
    sock.on("data", chunk => {
      if (firstByteAt === null) firstByteAt = Date.now();
      tlsBytesDown += chunk.length;
      if (chunks.length < 40) chunks.push(chunk);
      if (tlsBytesDown > 4096) done("response");
    });
    sock.on("end", () => done(tlsBytesDown > 0 ? "remote-fin-after-bytes" : "eof-before-any-data"));
    sock.on("error", err => {
      rec.tlsError = String(err && err.message ? err.message : err).slice(0, 160);
      rec.tlsErrorCode = err && err.code ? err.code : null;
      done(tlsBytesDown > 0 ? "tls-error-after-bytes" : "tls-error-no-data");
    });
    raw.on("close", () => {
      // Give pending stream events one tick before declaring the outcome.
      setImmediate(() => done(tlsBytesDown > 0 ? "close-after-bytes" : "close-before-any-data"));
    });
    if (raw.destroyed) setImmediate(() => done("close-before-any-data"));
  });

  Object.assign(rec, result);
  rec.tunnelBytesRead = raw.bytesRead - baseRead; // includes TLS record overhead + any alerts
  rec.tunnelBytesWritten = raw.bytesWritten - baseWritten;
  rec.elapsedMs = Date.now() - t0;
  raw.destroy();
  return rec;
}

function summarize(records) {
  const groups = new Map();
  for (const rec of records) {
    const key = `${rec.mode} | ${rec.host} | ${rec.phase}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rec);
  }
  const lines = [];
  for (const [key, recs] of groups) {
    const outcomes = {};
    for (const rec of recs) outcomes[rec.outcome] = (outcomes[rec.outcome] || 0) + 1;
    const zeroByteCloses = recs.filter(r => (r.phase === "tls" && r.tunnelBytesRead === 0 && /close|eof/.test(r.outcome)) || (r.phase === "idle" && r.tunnelBytesRead === 0 && /before-clienthello/.test(r.outcome))).length;
    const parts = Object.entries(outcomes).map(([k, v]) => `${k}×${v}`).join(", ");
    lines.push(`${key}\n    ${parts}${zeroByteCloses ? `  [ZERO-BYTE CLOSES: ${zeroByteCloses}]` : ""}\n    bytesRead=${recs.map(r => r.tunnelBytesRead ?? "?").join("/")} closeOrigin=${recs.map(r => r.closeOrigin || "-").join("/")}`);
  }
  return lines.join("\n");
}

const cfg = parseArgs(process.argv.slice(2));
const modes = cfg.mode === "all" ? ["direct", "upstream", "bridge"] : [cfg.mode];
const upstream = cfg.upstream ? parseUpstream(cfg.upstream) : null;
if ((modes.includes("upstream") || modes.includes("bridge")) && !upstream) throw new Error("--upstream is required for upstream/bridge modes");

let bridge = null;
if (modes.includes("bridge")) {
  const plan = resolveProxyPlan(cfg.upstream, undefined, { allowEnv: false });
  bridge = await startProxyBridge({ ...plan });
  process.stderr.write(`[tunnel-probe] bridge at ${bridge.url} upstream=${upstream.label}\n`);
}

const records = [];
try {
  for (const authority of cfg.hosts) {
    for (const mode of modes) {
      for (const phase of cfg.phase === "all" ? ["idle", "tls"] : [cfg.phase]) {
        for (let rep = 1; rep <= cfg.reps; rep++) {
          const batch = await Promise.all(
            Array.from({ length: cfg.concurrent }, (_, slot) =>
              probeOnce({
                mode,
                upstream,
                bridgePort: bridge ? bridge.port : null,
                authority,
                phase,
                timeoutMs: cfg.timeoutMs,
                idleMs: cfg.idleMs,
                rep: cfg.concurrent > 1 ? `${rep}.${slot + 1}` : rep,
              })
            )
          );
          for (const rec of batch) {
            records.push(rec);
            process.stdout.write(JSON.stringify(rec) + "\n");
          }
          await new Promise(resolve => setTimeout(resolve, cfg.gapMs));
        }
      }
    }
  }
} finally {
  if (bridge) {
    const diag = bridge.getDiagnostics();
    process.stderr.write(`[tunnel-probe] bridge diagnostics: ${JSON.stringify({ errorCount: diag.errorCount, upstreamErrorCount: diag.upstreamErrorCount, successCount: diag.successCount, failovers: diag.failovers, recentErrors: diag.recentErrors.slice(-8) }, null, 2)}\n`);
    await bridge.close();
  }
}

process.stderr.write(`\n${summarize(records)}\n`);
