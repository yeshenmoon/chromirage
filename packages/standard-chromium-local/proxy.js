import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import crypto from "node:crypto";
import tls from "node:tls";

function redactRawProxyUrl(raw) {
  return String(raw).replace(/(:\/\/)[^\/@\s]+@/g, "$1***@");
}
import { loadCaCertificates } from "./tls-trust.js";

const ALLOWED_PROXY_KEYS = ["server", "username", "password", "bypass"];
const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);
const DEFAULT_PORTS = {
  "http:": 80,
  "https:": 443,
  "socks4:": 1080,
  "socks4a:": 1080,
  "socks5:": 1080,
  "socks5h:": 1080,
};
const MAX_CONNECT_HEADER_BYTES = 64 * 1024;
const HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 5_000;
const MAX_RECENT_ERRORS = 50;
const WARN_DEDUP_WINDOW_MS = 5_000;

export class ProxyUnreachableError extends Error {
  constructor(message, results = []) {
    super(message);
    this.name = "ProxyUnreachableError";
    this.code = "PROXY_UNREACHABLE";
    this.results = results;
  }
}

function hasControlChars(value) {
  return /[\r\n\0]/.test(value);
}

function decodeCredential(value) {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripIpv6Brackets(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function formatAuthority(hostname, port) {
  const bare = stripIpv6Brackets(hostname);
  return bare.includes(":") ? `[${bare}]:${port}` : `${bare}:${port}`;
}

function parseProxyUrl(raw, label) {
  if (typeof raw !== "string") {
    throw new TypeError(`${label} must be a non-empty proxy URL string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new TypeError(`${label} must be a valid non-empty proxy URL`);
  }
  if (/^direct:\/\/\/?$/i.test(trimmed)) {
    return { disabled: true };
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new TypeError(`${label}: invalid proxy URL "${redactRawProxyUrl(raw)}"`);
  }
  const protocol = parsed.protocol.toLowerCase();
  if (!SUPPORTED_PROTOCOLS.has(protocol)) {
    throw new TypeError(`${label}: unsupported proxy protocol "${protocol}"`);
  }
  const hostname = stripIpv6Brackets(parsed.hostname);
  if (!hostname) {
    throw new TypeError(`${label}: proxy URL is missing a host`);
  }
  const port = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new TypeError(`${label}: invalid proxy port in "${redactRawProxyUrl(raw)}"`);
  }
  const hasEmbeddedAuth = parsed.username !== "" || parsed.password !== "";
  const username = hasEmbeddedAuth ? decodeCredential(parsed.username) : undefined;
  const password = hasEmbeddedAuth ? decodeCredential(parsed.password) : undefined;
  return {
    disabled: false,
    protocol,
    hostname,
    port,
    server: `${protocol}//${formatAuthority(hostname, port)}`,
    username,
    password,
  };
}

function validateOptionalString(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || hasControlChars(value)) {
    throw new TypeError(`${label} must be a string without control characters`);
  }
  return value;
}

function normalizeSingleProxy(proxy, topBypass, label, { allowDisabled = true } = {}) {
  let parsed;
  let bypass = topBypass;
  if (typeof proxy === "string") {
    parsed = parseProxyUrl(proxy, label);
    if (parsed.disabled) {
      if (!allowDisabled) {
        throw new TypeError(`${label}: direct:// cannot be mixed inside a proxy list`);
      }
      return { disabled: true };
    }
  } else if (typeof proxy === "object" && proxy !== null && !Array.isArray(proxy)) {
    for (const key of Object.keys(proxy)) {
      if (!ALLOWED_PROXY_KEYS.includes(key)) {
        throw new TypeError(`${label}: unsupported option "${key}". Supported: ${ALLOWED_PROXY_KEYS.join(", ")}.`);
      }
    }
    parsed = parseProxyUrl(proxy.server, `${label}.server`);
    const username = validateOptionalString(proxy.username, `${label}.username`);
    const password = validateOptionalString(proxy.password, `${label}.password`);
    const nestedBypass = validateOptionalString(proxy.bypass, `${label}.bypass`);
    if (parsed.disabled) {
      if (!allowDisabled) {
        throw new TypeError(`${label}: direct:// cannot be mixed inside a proxy list`);
      }
      if (username !== undefined || password !== undefined) {
        throw new TypeError(`${label}: direct:// does not accept credentials`);
      }
      return { disabled: true };
    }
    if (username !== undefined) parsed.username = username;
    if (password !== undefined) parsed.password = password;
    if (nestedBypass !== undefined) bypass = nestedBypass;
  } else {
    throw new TypeError(`${label} must be a proxy URL string, a proxy settings object, an array of proxies, or null`);
  }

  if ((parsed.protocol === "socks4:" || parsed.protocol === "socks4a:") && (parsed.username || parsed.password)) {
    throw new TypeError(`${label}: ${parsed.protocol.slice(0, -1)} proxy protocol does not support authentication`);
  }
  if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
    if (parsed.username && Buffer.byteLength(parsed.username) > 255) {
      throw new TypeError(`${label}.username exceeds SOCKS5 255-byte limit`);
    }
    if (parsed.password && Buffer.byteLength(parsed.password) > 255) {
      throw new TypeError(`${label}.password exceeds SOCKS5 255-byte limit`);
    }
  }
  return { ...parsed, bypass };
}

export function normalizeProxyInput(proxy, proxyBypass, label = "proxy") {
  const topBypass = validateOptionalString(proxyBypass, "proxyBypass");
  if (proxy === undefined) {
    return undefined;
  }
  if (proxy === null) {
    return { disabled: true };
  }
  if (Array.isArray(proxy)) {
    if (proxy.length === 0) {
      throw new TypeError(`${label} array must contain at least one proxy`);
    }
    const list = [];
    const bypassParts = splitBypassEntries(topBypass);
    for (let i = 0; i < proxy.length; i++) {
      const item = normalizeSingleProxy(proxy[i], undefined, `${label}[${i}]`, { allowDisabled: false });
      if (item.bypass) {
        bypassParts.push(...splitBypassEntries(item.bypass));
      }
      list.push(item);
    }
    return {
      ...list[0],
      list,
      bypass: formatChromiumBypass(bypassParts),
    };
  }
  return normalizeSingleProxy(proxy, topBypass, label, { allowDisabled: true });
}

function isProxyDebugEnabled() {
  const value = process.env.LOCAL_CHROMIUM_DEBUG_PROXY;
  return value === "1" || value === "true" || value === "yes";
}

function debugProxyLog(message) {
  if (isProxyDebugEnabled()) {
    process.stderr.write(`[local-chromium proxy] ${message}\n`);
  }
}

function describeUpstream(upstream) {
  if (!upstream) return "direct";
  const authTag = upstream.username !== undefined || upstream.password !== undefined ? " (with auth)" : "";
  return `${upstream.server}${authTag}`;
}

function readEnvProxyValue(env, lower, upper) {
  for (const key of [lower, upper]) {
    const value = env[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function tryParseEnvProxy(raw) {
  if (!raw) return null;
  try {
    const parsed = parseProxyUrl(raw, "environment proxy");
    return parsed.disabled ? null : parsed;
  } catch {
    return null;
  }
}

function splitBypassEntries(raw) {
  if (!raw) return [];
  return raw
    .split(/[,;]/)
    .map(entry => entry.trim())
    .filter(Boolean);
}

function formatChromiumBypass(entries) {
  if (!entries.length) return undefined;
  const seen = new Set();
  const unique = [];
  for (const entry of entries) {
    if (!seen.has(entry)) {
      seen.add(entry);
      unique.push(entry);
    }
  }
  return unique.join(",");
}

export function resolveEnvProxy(env = process.env, extraBypass = undefined) {
  const validatedExtraBypass = validateOptionalString(extraBypass, "proxyBypass");
  const rawNoProxy = readEnvProxyValue(env, "no_proxy", "NO_PROXY");
  const bypassEntries = [
    ...splitBypassEntries(rawNoProxy),
    ...splitBypassEntries(validatedExtraBypass),
  ];

  const httpProxy = tryParseEnvProxy(readEnvProxyValue(env, "http_proxy", "HTTP_PROXY"));
  const httpsProxy = tryParseEnvProxy(readEnvProxyValue(env, "https_proxy", "HTTPS_PROXY"));
  const allProxy = tryParseEnvProxy(readEnvProxyValue(env, "all_proxy", "ALL_PROXY"));

  const httpUpstream = httpProxy || allProxy || null;
  const httpsUpstream = httpsProxy || allProxy || null;
  if (!httpUpstream && !httpsUpstream) {
    return null;
  }
  if (bypassEntries.includes("*")) {
    return { disabled: true };
  }

  const hasExplicitLoopbackRule = bypassEntries.some(entry => {
    const lower = entry.toLowerCase();
    return (
      lower === "<-loopback>" ||
      lower === "<loopback>" ||
      lower === "localhost" ||
      lower === "127.0.0.1" ||
      lower === "::1" ||
      lower === "[::1]"
    );
  });
  const chromiumEntries = hasExplicitLoopbackRule
    ? bypassEntries
    : ["localhost", "127.0.0.1", "::1", ...bypassEntries];

  return {
    httpUpstream,
    httpsUpstream,
    httpUpstreams: httpUpstream ? [httpUpstream] : [],
    httpsUpstreams: httpsUpstream ? [httpsUpstream] : [],
    bypassRules: bypassEntries,
    chromiumBypass: formatChromiumBypass(chromiumEntries),
    envSemantics: true,
  };
}

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function ipv6ToBigInt(ip) {
  if (net.isIPv6(ip) === false) return null;
  const buf = encodeIpv6(ip);
  let value = 0n;
  for (const byte of buf) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

function matchesCidr(ip, rule) {
  const slash = rule.indexOf("/");
  if (slash === -1) return false;
  const networkStr = stripIpv6Brackets(rule.slice(0, slash));
  const prefixStr = rule.slice(slash + 1);
  if (!/^\d+$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    if (prefix < 0 || prefix > 32) return false;
    const ipInt = ipv4ToInt(ip);
    const netInt = ipv4ToInt(networkStr);
    if (ipInt === null || netInt === null) return false;
    if (prefix === 0) return true;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return (ipInt & mask) === (netInt & mask);
  }
  if (ipVersion === 6) {
    if (prefix < 0 || prefix > 128) return false;
    const ipVal = ipv6ToBigInt(ip);
    const netVal = ipv6ToBigInt(networkStr);
    if (ipVal === null || netVal === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (ipVal >> shift) === (netVal >> shift);
  }
  return false;
}

function splitHostPortRule(rule) {
  if (rule.startsWith("[")) {
    const end = rule.indexOf("]");
    if (end === -1) return { host: rule, port: null };
    const host = rule.slice(1, end);
    const rest = rule.slice(end + 1);
    if (rest.startsWith(":")) {
      const port = Number(rest.slice(1));
      return { host, port: Number.isInteger(port) ? port : null };
    }
    return { host, port: null };
  }
  const firstColon = rule.indexOf(":");
  const lastColon = rule.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) {
    const portPart = rule.slice(firstColon + 1);
    if (/^\d+$/.test(portPart)) {
      return { host: rule.slice(0, firstColon), port: Number(portPart) };
    }
  }
  return { host: rule, port: null };
}

function extractMappedIpv4(ip) {
  if (net.isIP(ip) !== 6) return null;
  const v6 = ipv6ToBigInt(ip);
  if (v6 === null) return null;
  if ((v6 >> 32n) === 0xffffn) {
    const low = Number(v6 & 0xffffffffn);
    return `${(low >>> 24) & 255}.${(low >>> 16) & 255}.${(low >>> 8) & 255}.${low & 255}`;
  }
  return null;
}

function isLoopbackHost(host) {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v = net.isIP(host);
  if (v === 4) return host.startsWith("127.");
  if (v === 6) {
    const val = ipv6ToBigInt(host);
    if (val === 1n) return true;
    const mapped = extractMappedIpv4(host);
    return mapped ? mapped.startsWith("127.") : false;
  }
  return false;
}

function ipsEqual(a, b) {
  const va = net.isIP(a);
  const vb = net.isIP(b);
  if (!va || !vb) return false;
  if (va === 4 && vb === 4) return ipv4ToBigInt(a) === ipv4ToBigInt(b);
  if (va === 6 && vb === 6) return ipv6ToBigInt(a) === ipv6ToBigInt(b);
  const mA = va === 6 ? extractMappedIpv4(a) : null;
  const mB = vb === 6 ? extractMappedIpv4(b) : null;
  if (mA && vb === 4) return ipv4ToBigInt(mA) === ipv4ToBigInt(b);
  if (mB && va === 4) return ipv4ToBigInt(a) === ipv4ToBigInt(mB);
  return false;
}

export function shouldBypassHost(hostname, port, rules, { envSemantics = false } = {}) {
  if (!rules || !rules.length) return false;
  const targetHost = stripIpv6Brackets(hostname).toLowerCase().replace(/\.+$/, "");
  const targetPort = Number(port);
  const targetIsIp = net.isIP(targetHost) !== 0;
  const mappedV4 = targetIsIp ? extractMappedIpv4(targetHost) : null;
  const hasNegateLoopback = rules.some(r => r.trim().toLowerCase() === "<-loopback>");
  const targetIsLoopback = isLoopbackHost(targetHost);

  for (const rawRule of rules) {
    const rule = rawRule.trim();
    if (!rule) continue;
    const lowerRule = rule.toLowerCase();
    if (lowerRule === "<-loopback>") continue;
    if (lowerRule === "*") return true;
    if (lowerRule === "<loopback>") {
      if (targetIsLoopback && !hasNegateLoopback) return true;
      continue;
    }
    if (lowerRule === "<local>") {
      if (!targetHost.includes(".") && !targetHost.includes(":")) {
        if (!(hasNegateLoopback && targetIsLoopback)) return true;
      }
      continue;
    }
    if (rule.includes("/") && targetIsIp) {
      if (matchesCidr(targetHost, rule) || (mappedV4 && matchesCidr(mappedV4, rule))) {
        if (!(hasNegateLoopback && targetIsLoopback)) return true;
      }
      continue;
    }

    const { host: ruleHostParsed, port: rulePort } = splitHostPortRule(lowerRule);
    const ruleHostRaw = ruleHostParsed ? ruleHostParsed.replace(/\.+$/, "") : "";
    if (rulePort !== null && Number.isInteger(targetPort) && rulePort !== targetPort) {
      continue;
    }
    if (!ruleHostRaw) continue;
    if (ruleHostRaw === "*") return true;

    if (ruleHostRaw.startsWith("*.")) {
      const suffix = ruleHostRaw.slice(1); // ".example.com"
      if (targetHost.endsWith(suffix) || (envSemantics && targetHost === suffix.slice(1))) {
        return true;
      }
      continue;
    }
    if (ruleHostRaw.startsWith(".")) {
      const bare = ruleHostRaw.slice(1);
      if (targetHost === bare || targetHost.endsWith(ruleHostRaw)) {
        return true;
      }
      continue;
    }
    if (targetHost === ruleHostRaw || (targetIsIp && ipsEqual(targetHost, ruleHostRaw))) {
      if (hasNegateLoopback && targetIsLoopback) continue;
      return true;
    }
    if (envSemantics && !targetIsIp && targetHost.endsWith(`.${ruleHostRaw}`)) {
      return true;
    }
  }
  return false;
}

let cachedCaKey;
let cachedCaCerts;

function getTlsCaOptions(extraCa) {
  const base = getEnvTlsCaOptions();
  if (!extraCa) return base;
  return [...(base ?? tls.rootCertificates), extraCa];
}

function getEnvTlsCaOptions() {
  const paths = [
    process.env.SSL_CERT_FILE,
    process.env.REQUESTS_CA_BUNDLE,
    process.env.NODE_EXTRA_CA_CERTS,
    process.env.CURL_CA_BUNDLE,
  ].filter(Boolean);
  if (!paths.length) return undefined;
  const key = paths.join("\0");
  if (key !== cachedCaKey) {
    cachedCaKey = key;
    const extras = [];
    for (const caPath of new Set(paths)) {
      try {
        extras.push(readFileSync(caPath, "utf8"));
      } catch {
        // Ignore unreadable CA paths so other configured paths still apply.
      }
    }
    cachedCaCerts = extras.length ? [...tls.rootCertificates, ...extras] : undefined;
  }
  return cachedCaCerts;
}

function basicAuthHeader(upstream) {
  if (!upstream || (upstream.username === undefined && upstream.password === undefined)) {
    return undefined;
  }
  const user = upstream.username ?? "";
  const pass = upstream.password ?? "";
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function isValidAuthorityHost(host) {
  return Boolean(host) && !hasControlChars(host) && !/[\s@/?#\\]/.test(host);
}

function parseAuthority(authority, defaultPort = 443) {
  if (!authority || hasControlChars(authority)) return null;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end === -1) return null;
    const host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    let port = defaultPort;
    if (rest !== "") {
      if (!rest.startsWith(":") || !/^\d+$/.test(rest.slice(1))) return null;
      port = Number(rest.slice(1));
    }
    if (!isValidAuthorityHost(host) || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colon = authority.lastIndexOf(":");
  if (colon === -1) {
    if (!isValidAuthorityHost(authority)) return null;
    return { host: authority, port: defaultPort };
  }
  const host = authority.slice(0, colon);
  const portPart = authority.slice(colon + 1);
  if (!/^\d+$/.test(portPart)) return null;
  const port = Number(portPart);
  if (!isValidAuthorityHost(host) || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.chunks = [];
    this.bufferedLength = 0;
    this.ended = false;
    this.error = null;
    this.waiter = null;

    this._onData = chunk => {
      this.chunks.push(chunk);
      this.bufferedLength += chunk.length;
      this._notify();
    };
    this._onEnd = () => {
      this.ended = true;
      this._notify();
    };
    this._onError = err => {
      this.error = err;
      this._notify();
    };
    this._onClose = () => {
      this.ended = true;
      this._notify();
    };
    socket.on("data", this._onData);
    socket.on("end", this._onEnd);
    socket.on("error", this._onError);
    socket.on("close", this._onClose);
  }

  _notify() {
    if (this.waiter) {
      const wake = this.waiter;
      this.waiter = null;
      wake();
    }
  }

  async _waitForMore() {
    if (this.error) throw this.error;
    if (this.ended) throw new Error("Unexpected EOF during proxy handshake");
    await new Promise(resolve => {
      this.waiter = resolve;
    });
    if (this.error) throw this.error;
  }

  _takeBuffer() {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) {
      const buf = this.chunks[0];
      this.chunks = [];
      this.bufferedLength = 0;
      return buf;
    }
    const merged = Buffer.concat(this.chunks, this.bufferedLength);
    this.chunks = [];
    this.bufferedLength = 0;
    return merged;
  }

  async readExact(count) {
    while (this.bufferedLength < count) {
      await this._waitForMore();
    }
    const all = this._takeBuffer();
    if (all.length > count) {
      const rest = all.subarray(count);
      this.chunks.push(rest);
      this.bufferedLength = rest.length;
    }
    return all.subarray(0, count);
  }

  async readUntilHeaderEnd(maxBytes) {
    let combined = Buffer.alloc(0);
    while (true) {
      if (this.bufferedLength > 0) {
        const chunk = this._takeBuffer();
        combined = combined.length ? Buffer.concat([combined, chunk]) : chunk;
        const delimLen = 4;
        const idx = combined.indexOf("\r\n\r\n");
        if (idx !== -1) {
          const headerPart = combined.subarray(0, idx);
          const extra = combined.subarray(idx + delimLen);
          if (extra.length > 0) {
            this.chunks.push(extra);
            this.bufferedLength = extra.length;
          }
          return headerPart;
        }
        if (combined.length > maxBytes) {
          throw new Error("Proxy CONNECT response headers exceeded limit");
        }
      }
      await this._waitForMore();
    }
  }

  detach() {
    this.socket.off("data", this._onData);
    this.socket.off("end", this._onEnd);
    this.socket.off("error", this._onError);
    this.socket.off("close", this._onClose);
    return this._takeBuffer();
  }
}

function connectTcp(host, port, trackSocket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, autoSelectFamily: true });
    socket.setNoDelay(true);
    trackSocket(socket);
    const onError = err => {
      cleanup();
      reject(err);
    };
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const onTimeout = () => {
      cleanup();
      socket.destroy();
      reject(new Error(`Timed out connecting to ${formatAuthority(host, port)}`));
    };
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

function connectUpstreamSocket(upstream, trackSocket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  if (upstream.protocol !== "https:") {
    return connectTcp(upstream.hostname, upstream.port, trackSocket, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    const ca = getTlsCaOptions(upstream.caPem);
    const socket = tls.connect({
      host: upstream.hostname,
      port: upstream.port,
      servername: net.isIP(upstream.hostname) ? undefined : upstream.hostname,
      ALPNProtocols: ["http/1.1"],
      autoSelectFamily: true,
      ...(ca ? { ca } : {}),
    });
    trackSocket(socket);
    const onError = err => {
      cleanup();
      reject(err);
    };
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const onTimeout = () => {
      cleanup();
      socket.destroy();
      reject(new Error(`Timed out TLS-connecting to proxy ${upstream.server}`));
    };
    const cleanup = () => {
      socket.setTimeout(0);
      socket.off("error", onError);
      socket.off("secureConnect", onConnect);
      socket.off("timeout", onTimeout);
    };
    socket.setTimeout(timeoutMs, onTimeout);
    socket.once("error", onError);
    socket.once("secureConnect", onConnect);
  });
}

function writeAll(socket, data) {
  return new Promise((resolve, reject) => {
    socket.write(data, err => (err ? reject(err) : resolve()));
  });
}

async function openHttpProxyTunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  const socket = await connectUpstreamSocket(upstream, trackSocket, timeoutMs);
  const reader = new SocketReader(socket);
  const onTimeout = () => {
    socket.destroy(new Error("Upstream proxy CONNECT timed out"));
  };
  socket.setTimeout(timeoutMs, onTimeout);
  try {
    const authority = formatAuthority(targetHost, targetPort);
    const auth = basicAuthHeader(upstream);
    let requestText =
      `CONNECT ${authority} HTTP/1.1\r\n` +
      `Host: ${authority}\r\n` +
      `Proxy-Connection: keep-alive\r\n`;
    if (auth) {
      requestText += `Proxy-Authorization: ${auth}\r\n`;
    }
    requestText += "\r\n";
    await writeAll(socket, requestText);

    let statusCode;
    let statusText;
    let headerLines;
    while (true) {
      const headerBuf = await reader.readUntilHeaderEnd(MAX_CONNECT_HEADER_BYTES);
      headerLines = headerBuf.toString("latin1").split(/\r?\n/);
      const firstLine = headerLines[0] || "";
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})(?:\s+(.*))?$/i.exec(firstLine);
      if (!match) {
        throw new Error(`Invalid proxy CONNECT response: ${firstLine}`);
      }
      statusCode = Number(match[1]);
      statusText = (match[2] || "").trim() || http.STATUS_CODES[statusCode] || "Proxy Error";
      if (statusCode >= 100 && statusCode < 200 && statusCode !== 101) {
        continue;
      }
      break;
    }
    if (statusCode < 200 || statusCode >= 300) {
      const authChallenge = headerLines
        .slice(1)
        .find(line => /^proxy-authenticate\s*:/i.test(line))
        ?.replace(/^proxy-authenticate\s*:\s*/i, "")
        .split(/\s+/, 1)[0];
      const detail = authChallenge ? ` (Proxy-Authenticate: ${authChallenge})` : "";
      const err = new Error(`Proxy CONNECT rejected with HTTP ${statusCode} ${statusText}${detail}`);
      err.proxyStatusCode = statusCode;
      err.proxyStatusText = statusText;
      throw err;
    }
    socket.off("timeout", onTimeout);
    socket.setTimeout(0);
    const extra = reader.detach();
    return { socket, extra };
  } catch (err) {
    socket.off("timeout", onTimeout);
    reader.detach();
    socket.destroy();
    throw err;
  }
}

function encodeIpv4(ip) {
  return Buffer.from(ip.split(".").map(Number));
}

function encodeIpv6(ip) {
  const [leftRaw, rightRaw] = ip.split("::");
  const parseGroup = str => (str ? str.split(":").map(part => parseInt(part, 16)) : []);
  let left = parseGroup(leftRaw);
  let right = rightRaw !== undefined ? parseGroup(rightRaw) : [];
  if (ip.includes(".")) {
    const lastStr = (rightRaw !== undefined ? rightRaw : leftRaw).split(":").pop();
    const ipv4 = encodeIpv4(lastStr);
    const high = (ipv4[0] << 8) | ipv4[1];
    const low = (ipv4[2] << 8) | ipv4[3];
    if (rightRaw !== undefined) {
      right = [...right.slice(0, -1), high, low];
    } else {
      left = [...left.slice(0, -1), high, low];
    }
  }
  const zeros = rightRaw !== undefined ? 8 - (left.length + right.length) : 0;
  const groups = [...left, ...Array(Math.max(0, zeros)).fill(0), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    out.writeUInt16BE(groups[i] || 0, i * 2);
  }
  return out;
}

async function openSocks5Tunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  const socket = await connectTcp(upstream.hostname, upstream.port, trackSocket, timeoutMs);
  const reader = new SocketReader(socket);
  const onTimeout = () => {
    socket.destroy(new Error("SOCKS5 handshake timed out"));
  };
  socket.setTimeout(timeoutMs, onTimeout);
  try {
    const hasAuth = upstream.username !== undefined || upstream.password !== undefined;
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    await writeAll(socket, greeting);

    const methodReply = await reader.readExact(2);
    if (methodReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 version: ${methodReply[0]}`);
    }
    const method = methodReply[1];
    if (method === 0xff) {
      const err = new Error("SOCKS5 proxy rejected authentication methods");
      err.proxyStatusCode = 407;
      err.proxyStatusText = "Proxy Authentication Required";
      throw err;
    }
    if (method === 0x02) {
      const userBuf = Buffer.from(upstream.username ?? "", "utf8");
      const passBuf = Buffer.from(upstream.password ?? "", "utf8");
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      await writeAll(socket, authReq);
      const authReply = await reader.readExact(2);
      if (authReply[1] !== 0x00) {
        const err = new Error("SOCKS5 proxy authentication failed");
        err.proxyStatusCode = 407;
        err.proxyStatusText = "Proxy Authentication Required";
        throw err;
      }
    } else if (method !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${method}`);
    }

    const bareHost = stripIpv6Brackets(targetHost);
    let addrPart;
    const ipVersion = net.isIP(bareHost);
    if (ipVersion === 4) {
      addrPart = Buffer.concat([Buffer.from([0x01]), encodeIpv4(bareHost)]);
    } else if (ipVersion === 6) {
      addrPart = Buffer.concat([Buffer.from([0x04]), encodeIpv6(bareHost)]);
    } else {
      const hostBuf = Buffer.from(bareHost, "utf8");
      if (hostBuf.length > 255) throw new Error("Target hostname exceeds SOCKS5 limit");
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    await writeAll(socket, Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

    const replyHead = await reader.readExact(4);
    if (replyHead[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 reply version: ${replyHead[0]}`);
    }
    if (replyHead[1] !== 0x00) {
      const err = new Error(`SOCKS5 connect failed with code 0x${replyHead[1].toString(16)}`);
      err.proxyStatusCode = replyHead[1] === 0x02 ? 403 : 502;
      err.proxyStatusText = replyHead[1] === 0x02 ? "Forbidden" : "Bad Gateway";
      throw err;
    }
    const atyp = replyHead[3];
    if (atyp === 0x01) {
      await reader.readExact(4 + 2);
    } else if (atyp === 0x04) {
      await reader.readExact(16 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0] + 2);
    } else {
      throw new Error(`Unsupported SOCKS5 address type: ${atyp}`);
    }

    socket.off("timeout", onTimeout);
    socket.setTimeout(0);
    const extra = reader.detach();
    return { socket, extra };
  } catch (err) {
    socket.off("timeout", onTimeout);
    reader.detach();
    socket.destroy();
    throw err;
  }
}

async function openSocks4Tunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  const socket = await connectTcp(upstream.hostname, upstream.port, trackSocket, timeoutMs);
  const reader = new SocketReader(socket);
  const onTimeout = () => {
    socket.destroy(new Error("SOCKS4 handshake timed out"));
  };
  socket.setTimeout(timeoutMs, onTimeout);
  try {
    const bareHost = stripIpv6Brackets(targetHost);
    if (net.isIPv6(bareHost)) {
      const err = new Error("SOCKS4/SOCKS4a does not support IPv6 target addresses");
      err.proxyStatusCode = 502;
      err.proxyStatusText = "Bad Gateway";
      throw err;
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    let reqBuf;
    if (net.isIPv4(bareHost)) {
      reqBuf = Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, encodeIpv4(bareHost), Buffer.from([0x00])]);
    } else {
      const hostBuf = Buffer.from(bareHost, "utf8");
      reqBuf = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBuf,
        Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00]),
        hostBuf,
        Buffer.from([0x00]),
      ]);
    }
    await writeAll(socket, reqBuf);
    const reply = await reader.readExact(8);
    if (reply[0] !== 0x00 || reply[1] !== 0x5a) {
      const err = new Error(`SOCKS4 connect failed with code 0x${reply[1].toString(16)}`);
      err.proxyStatusCode = 502;
      err.proxyStatusText = "Bad Gateway";
      throw err;
    }
    socket.off("timeout", onTimeout);
    socket.setTimeout(0);
    const extra = reader.detach();
    return { socket, extra };
  } catch (err) {
    socket.off("timeout", onTimeout);
    reader.detach();
    socket.destroy();
    throw err;
  }
}

async function openTunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  if (!upstream) {
    const socket = await connectTcp(targetHost, targetPort, trackSocket, timeoutMs);
    return { socket, extra: Buffer.alloc(0) };
  }
  if (upstream.protocol === "http:" || upstream.protocol === "https:") {
    return openHttpProxyTunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs);
  }
  if (upstream.protocol === "socks5:" || upstream.protocol === "socks5h:") {
    return openSocks5Tunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs);
  }
  if (upstream.protocol === "socks4:" || upstream.protocol === "socks4a:") {
    return openSocks4Tunnel(upstream, targetHost, targetPort, trackSocket, timeoutMs);
  }
  throw new Error(`Unsupported proxy protocol: ${upstream.protocol}`);
}

export function validateHealthCheckOption(option, label = "proxyHealthCheck") {
  if (option === undefined || option === false) return null;
  if (option === true) return { timeoutMs: DEFAULT_HEALTH_CHECK_TIMEOUT_MS, target: undefined };
  if (typeof option === "object" && option !== null && !Array.isArray(option)) {
    const allowed = ["timeoutMs", "target"];
    for (const key of Object.keys(option)) {
      if (!allowed.includes(key)) {
        throw new TypeError(`${label}: unsupported option "${key}". Supported: ${allowed.join(", ")}.`);
      }
    }
    const timeoutMs = option.timeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError(`${label}.timeoutMs must be a positive finite number`);
    }
    const target = validateOptionalString(option.target, `${label}.target`);
    if (target !== undefined && !parseAuthority(target, 443)) {
      throw new TypeError(`${label}.target must be a valid host:port authority`);
    }
    return { timeoutMs, target };
  }
  throw new TypeError(`${label} must be a boolean or { timeoutMs?, target? } object`);
}

async function probeSocks5Auth(upstream, timeoutMs) {
  const noopTrack = () => {};
  const socket = await connectTcp(upstream.hostname, upstream.port, noopTrack, timeoutMs);
  const reader = new SocketReader(socket);
  socket.setTimeout(timeoutMs, () => {
    socket.destroy(new Error("SOCKS5 health check timed out"));
  });
  try {
    const hasAuth = upstream.username !== undefined || upstream.password !== undefined;
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    await writeAll(socket, greeting);
    const methodReply = await reader.readExact(2);
    if (methodReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 version: ${methodReply[0]}`);
    }
    const method = methodReply[1];
    if (method === 0xff) {
      const err = new Error("SOCKS5 proxy rejected authentication methods");
      err.proxyStatusCode = 407;
      throw err;
    }
    if (method === 0x02) {
      const userBuf = Buffer.from(upstream.username ?? "", "utf8");
      const passBuf = Buffer.from(upstream.password ?? "", "utf8");
      await writeAll(
        socket,
        Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf])
      );
      const authReply = await reader.readExact(2);
      if (authReply[1] !== 0x00) {
        const err = new Error("SOCKS5 proxy authentication failed");
        err.proxyStatusCode = 407;
        throw err;
      }
    } else if (method !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${method}`);
    }
  } finally {
    reader.detach();
    socket.destroy();
  }
}

export async function probeProxyEndpoint(upstream, { timeoutMs = DEFAULT_HEALTH_CHECK_TIMEOUT_MS, target } = {}) {
  const start = Date.now();
  const noopTrack = () => {};
  try {
    if (target) {
      const parsedTarget = parseAuthority(target, 443);
      if (!parsedTarget) {
        throw new TypeError(`Invalid health check target "${target}"`);
      }
      const { socket } = await openTunnel(upstream, parsedTarget.host, parsedTarget.port, noopTrack, timeoutMs);
      socket.destroy();
    } else if (upstream.protocol === "socks5:" || upstream.protocol === "socks5h:") {
      await probeSocks5Auth(upstream, timeoutMs);
    } else if (upstream.protocol === "http:" || upstream.protocol === "https:") {
      const socket = await connectUpstreamSocket(upstream, noopTrack, timeoutMs);
      socket.destroy();
    } else {
      const socket = await connectTcp(upstream.hostname, upstream.port, noopTrack, timeoutMs);
      socket.destroy();
    }
    return {
      server: upstream.server,
      ok: true,
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      server: upstream.server,
      ok: false,
      latencyMs: Date.now() - start,
      error: err?.message || String(err),
      ...(err?.proxyStatusCode ? { statusCode: err.proxyStatusCode } : {}),
    };
  }
}

function endpointKey(upstream) {
  return `${upstream.server}\0${upstream.username ?? ""}\0${upstream.password ?? ""}`;
}

function annotateCa(plan, caPem) {
  if (!caPem || !plan || plan.mode !== "bridge") return plan;
  const tag = list => (Array.isArray(list) ? list.map(item => (item ? { ...item, caPem } : item)) : list);
  const tagOne = item => (item ? { ...item, caPem } : item);
  return {
    ...plan,
    httpUpstream: tagOne(plan.httpUpstream),
    httpsUpstream: tagOne(plan.httpsUpstream),
    ...(plan.httpUpstreams ? { httpUpstreams: tag(plan.httpUpstreams) } : {}),
    ...(plan.httpsUpstreams ? { httpsUpstreams: tag(plan.httpsUpstreams) } : {}),
  };
}

/**
 * Probe configured upstream proxies. Signature: `checkProxyHealth(proxy, { proxyBypass, timeoutMs, target, env, caCertPath })`.
 * `proxy` is the proxy itself (string, `{ server, ... }`, or a list) -- NOT an options object.
 */
export async function checkProxyHealth(
  proxyOption,
  { proxyBypass, timeoutMs = DEFAULT_HEALTH_CHECK_TIMEOUT_MS, target, env, caCertPath } = {}
) {
  if (
    proxyOption &&
    typeof proxyOption === "object" &&
    !Array.isArray(proxyOption) &&
    ("proxy" in proxyOption || "timeoutMs" in proxyOption || "failOnUnreachable" in proxyOption)
  ) {
    throw new TypeError(
      "checkProxyHealth(proxy, options): the first argument is the proxy itself, not an options object. " +
        "Use checkProxyHealth(opts.proxy, { timeoutMs, target, caCertPath })."
    );
  }
  const validated = validateHealthCheckOption({ timeoutMs, target }, "checkProxyHealth");
  const caTrust = caCertPath === undefined ? null : loadCaCertificates(caCertPath, "caCertPath");
  const plan = annotateCa(resolveProxyPlan(proxyOption, proxyBypass, { env }), caTrust?.pem);
  if (plan.mode !== "bridge") {
    return { mode: plan.mode, ok: true, healthy: [], results: [] };
  }
  const unique = [];
  const seen = new Set();
  for (const candidate of [...(plan.httpsUpstreams || []), ...(plan.httpUpstreams || [])]) {
    if (!candidate) continue;
    const key = endpointKey(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(candidate);
    }
  }
  const results = await Promise.all(
    unique.map(candidate => probeProxyEndpoint(candidate, validated))
  );
  const healthy = results.filter(item => item.ok).map(item => item.server);
  return {
    mode: plan.mode,
    ok: healthy.length > 0,
    healthy,
    results,
  };
}

function buildForwardHeaders(rawHeaders, { stripProxyHeaders = false, proxyAuth = undefined } = {}) {
  const headers = {};
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i];
    const value = rawHeaders[i + 1];
    const lower = key.toLowerCase();
    if (stripProxyHeaders && (lower === "proxy-connection" || lower === "proxy-authorization")) {
      continue;
    }
    if (lower === "proxy-authorization" && proxyAuth) {
      continue;
    }
    if (headers[key] === undefined) {
      headers[key] = value;
    } else if (Array.isArray(headers[key])) {
      headers[key].push(value);
    } else {
      headers[key] = [headers[key], value];
    }
  }
  if (proxyAuth) {
    headers["Proxy-Authorization"] = proxyAuth;
  }
  return headers;
}

function bridgeSockets(clientSocket, upstreamSocket, clientHead, upstreamExtra, onUpstreamFailure, confirmUpstreamDead) {
  let clientClosed = false;
  let reported = false;
  let clientBytes = clientHead ? clientHead.length : 0;
  let upstreamBytes = upstreamExtra ? upstreamExtra.length : 0;
  let awaitingResponse = clientBytes > 0 && upstreamBytes === 0;
  const report = (err, force = false) => {
    if (reported || (clientClosed && !force) || typeof onUpstreamFailure !== "function") return;
    reported = true;
    try {
      onUpstreamFailure(err);
    } catch {
      // Diagnostics must never break tunnelling.
    }
  };
  const tearDown = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };
  clientSocket.on("close", () => {
    clientClosed = true;
    if (!upstreamSocket.destroyed) upstreamSocket.end();
  });
  clientSocket.on("data", chunk => {
    clientBytes += chunk.length;
    awaitingResponse = true;
  });
  upstreamSocket.on("data", chunk => {
    upstreamBytes += chunk.length;
    awaitingResponse = false;
  });
  clientSocket.on("error", tearDown);
  upstreamSocket.on("error", err => {
    report(new Error(`upstream connection reset mid-tunnel: ${err?.code || err?.message || err}`));
    tearDown();
  });
  upstreamSocket.on("close", () => {
    if (clientBytes > 0 && upstreamBytes === 0) {
      report(new Error("upstream closed the tunnel before returning any data (premature EOF)"));
    } else if (awaitingResponse) {
      report(new Error("upstream closed the tunnel while a client request was awaiting a response (premature EOF)"));
    } else if (!clientClosed && !reported && typeof confirmUpstreamDead === "function") {
      Promise.resolve()
        .then(confirmUpstreamDead)
        .then(dead => {
          if (dead) report(new Error("upstream closed the tunnel and no longer accepts new connections (proxy died mid-session)"), true);
        })
        .catch(() => {});
    }
    if (!clientSocket.destroyed) clientSocket.end();
  });
  if (upstreamExtra && upstreamExtra.length > 0 && !clientSocket.destroyed) {
    clientSocket.write(upstreamExtra);
  }
  if (clientHead && clientHead.length > 0 && !upstreamSocket.destroyed) {
    upstreamSocket.write(clientHead);
  }
  clientSocket.pipe(upstreamSocket);
  upstreamSocket.pipe(clientSocket);
}

const UPSTREAM_DEAD_CHECK_INTERVAL_MS = 250;
const lastUpstreamDeadCheck = new WeakMap();

async function upstreamIsDead(upstream) {
  const now = Date.now();
  if (now - (lastUpstreamDeadCheck.get(upstream) || 0) < UPSTREAM_DEAD_CHECK_INTERVAL_MS) return false;
  lastUpstreamDeadCheck.set(upstream, now);
  const probe = await probeProxyEndpoint(upstream, { timeoutMs: 1500 });
  return probe?.ok === false;
}

function isSilentProxyErrors() {
  const value = process.env.LOCAL_CHROMIUM_SILENT_PROXY_ERRORS;
  return value === "1" || value === "true" || value === "yes";
}

function isRetryableProxyError(err) {
  const code = err?.proxyStatusCode;
  if (!code) return true; // network/socket/TLS/EOF/timeout error
  return code === 407 || code >= 500;
}

export async function startProxyBridge({
  httpUpstream,
  httpsUpstream,
  httpUpstreams,
  httpsUpstreams,
  bypassRules = [],
  envSemantics = false,
  onProxyError,
  caPem,
}) {
  const httpList = Array.isArray(httpUpstreams) ? [...httpUpstreams] : (httpUpstream ? [httpUpstream] : []);
  const httpsList = Array.isArray(httpsUpstreams) ? [...httpsUpstreams] : (httpsUpstream ? [httpsUpstream] : []);
  let activeHttpIndex = 0;
  let activeHttpsIndex = 0;
  let failovers = 0;
  const recentErrors = [];
  let lastError = null;
  let errorCount = 0;
  let upstreamErrorCount = 0;
  let successCount = 0;
  let consecutiveUpstreamErrors = 0;
  let lastSuccessAt = null;
  let lastErrorAt = null;
  let upstreamReachable = null;
  let lastProbe = null;
  const warnTimestamps = new Map();

  const markUpstreamOk = upstream => {
    if (!upstream) return;
    successCount += 1;
    consecutiveUpstreamErrors = 0;
    upstreamReachable = true;
    lastSuccessAt = new Date().toISOString();
  };

  const failoverNote = (upstream, failedOverTo, upstreamCount) => {
    if (!upstream) return "direct connection (no upstream proxy involved); no failover applies";
    if (failedOverTo) return `upstream ${upstream.server} failed; failing over to ${failedOverTo.server}`;
    if (upstreamCount <= 1) {
      return `single upstream proxy ${upstream.server} configured; no backup proxy, so no failover is possible`;
    }
    return `all ${upstreamCount} configured upstream proxies failed (last tried ${upstream.server}); no failover remaining`;
  };

  const recordProxyError = ({ kind, target, upstream, err, failedOverTo = null, upstreamCount = 0 }) => {
    const upstreamLabel = describeUpstream(upstream);
    const message = err?.message || String(err);
    const event = {
      timestamp: new Date().toISOString(),
      kind,
      target,
      upstream: upstream ? upstream.server : "direct",
      statusCode: err?.proxyStatusCode || null,
      message,
      failedOverTo: failedOverTo ? failedOverTo.server : null,
      failoverTo: failedOverTo ? failedOverTo.server : null,
      failoverConfigured: upstreamCount > 1,
      singleUpstream: Boolean(upstream) && upstreamCount === 1,
      note: failoverNote(upstream, failedOverTo, upstreamCount),
    };
    lastError = event;
    lastErrorAt = event.timestamp;
    errorCount += 1;
    if (upstream) {
      upstreamErrorCount += 1;
      consecutiveUpstreamErrors += 1;
      upstreamReachable = false;
    }
    recentErrors.push(event);
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.shift();
    }
    if (typeof onProxyError === "function") {
      try {
        onProxyError(event);
      } catch {
        // User error callbacks must never crash the proxy bridge.
      }
    }
    const failNote = failedOverTo ? `; failing over to ${describeUpstream(failedOverTo)}` : "";
    const logLine = `${kind} ${target} via ${upstreamLabel} failed: ${message}${failNote}`;
    if (isProxyDebugEnabled()) {
      debugProxyLog(logLine);
    } else if (upstream && !isSilentProxyErrors()) {
      const dedupKey = `${upstream.server}|${message}|${failedOverTo?.server || ""}`;
      const now = Date.now();
      const prev = warnTimestamps.get(dedupKey) || 0;
      if (now - prev >= WARN_DEDUP_WINDOW_MS) {
        if (warnTimestamps.size >= 512) {
          const oldestKey = warnTimestamps.keys().next().value;
          if (oldestKey !== undefined) warnTimestamps.delete(oldestKey);
        }
        warnTimestamps.set(dedupKey, now);
        process.stderr.write(`[local-chromium proxy] ${logLine}\n`);
      }
    }
  };

  const openTunnelWithFailover = async (list, getActiveIdx, setActiveIdx, kind, targetHost, targetPort, trackSocket) => {
    if (!list.length) {
      const result = await openTunnel(null, targetHost, targetPort, trackSocket);
      return { ...result, upstream: null };
    }
    const startIdx = getActiveIdx();
    let lastErr;
    for (let attempt = 0; attempt < list.length; attempt++) {
      const idx = (startIdx + attempt) % list.length;
      const candidate = list[idx];
      try {
        const result = await openTunnel(candidate, targetHost, targetPort, trackSocket);
        if (idx !== startIdx) {
          setActiveIdx(idx);
          failovers += 1;
        }
        markUpstreamOk(candidate);
        return { ...result, upstream: candidate };
      } catch (err) {
        lastErr = err;
        const hasNext = attempt + 1 < list.length && isRetryableProxyError(err);
        const nextCandidate = hasNext ? list[(startIdx + attempt + 1) % list.length] : null;
        recordProxyError({
          kind,
          target: formatAuthority(targetHost, targetPort),
          upstream: candidate,
          err,
          failedOverTo: nextCandidate,
          upstreamCount: list.length,
        });
        if (!hasNext) {
          throw err;
        }
      }
    }
    throw lastErr;
  };

  const sockets = new Set();
  const trackSocket = socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  const server = http.createServer();
  server.on("connection", socket => {
    socket.setNoDelay(true);
    trackSocket(socket);
  });

  server.on("connect", async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    clientSocket.on("error", () => {});
    const target = parseAuthority(req.url, 443);
    if (!target) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const bypass = shouldBypassHost(target.host, target.port, bypassRules, { envSemantics });
    try {
      const { socket: upstreamSocket, extra, upstream: usedUpstream } = bypass
        ? { ...(await openTunnel(null, target.host, target.port, trackSocket)), upstream: null }
        : await openTunnelWithFailover(
            httpsList,
            () => activeHttpsIndex,
            idx => {
              activeHttpsIndex = idx;
            },
            "CONNECT",
            target.host,
            target.port,
            trackSocket
          );
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      bridgeSockets(clientSocket, upstreamSocket, head, extra, usedUpstream
        ? err => recordProxyError({
            kind: "TUNNEL",
            target: formatAuthority(target.host, target.port),
            upstream: usedUpstream,
            err,
            upstreamCount: httpsList.length,
          })
        : undefined, usedUpstream ? () => upstreamIsDead(usedUpstream) : undefined);
    } catch (err) {
      if (bypass) {
        recordProxyError({
          kind: "CONNECT",
          target: formatAuthority(target.host, target.port),
          upstream: null,
          err,
          upstreamCount: 0,
        });
      }
      if (!clientSocket.destroyed) {
        const status = err?.proxyStatusCode || 502;
        const text = err?.proxyStatusText || http.STATUS_CODES[status] || "Bad Gateway";
        clientSocket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      }
    }
  });

  server.on("request", async (req, res) => {
    let targetUrl;
    try {
      if (/^https?:\/\//i.test(req.url || "")) {
        targetUrl = new URL(req.url);
      } else if (req.headers.host) {
        targetUrl = new URL(`http://${req.headers.host}${req.url || "/"}`);
      } else {
        res.writeHead(400, { "Content-Length": "0" });
        res.end();
        return;
      }
    } catch {
      res.writeHead(400, { "Content-Length": "0" });
      res.end();
      return;
    }

    const targetPort = targetUrl.port ? Number(targetUrl.port) : (targetUrl.protocol === "https:" ? 443 : 80);
    const targetHost = stripIpv6Brackets(targetUrl.hostname);
    const bypass = shouldBypassHost(targetHost, targetPort, bypassRules, { envSemantics });
    const candidates = bypass ? [] : httpList;

    const ensureHostHeader = headers => {
      const hasHost = Object.keys(headers).some(key => key.toLowerCase() === "host");
      if (!hasHost) headers.Host = targetUrl.host;
      return headers;
    };

    const connectPlainHttpCandidate = async candidate => {
      if (!candidate) {
        const headers = ensureHostHeader(buildForwardHeaders(req.rawHeaders, { stripProxyHeaders: true }));
        const requester = targetUrl.protocol === "https:" ? https : http;
        const ca = targetUrl.protocol === "https:" ? getTlsCaOptions(caPem) : undefined;
        return requester.request({
          host: targetHost,
          port: targetPort,
          method: req.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
          autoSelectFamily: true,
          ...(targetUrl.protocol === "https:" && !net.isIP(targetHost) ? { servername: targetHost } : {}),
          ...(ca ? { ca } : {}),
        });
      }
      if (candidate.protocol === "http:" || candidate.protocol === "https:") {
        // Establish the upstream proxy TCP/TLS connection first so failover happens cleanly before consuming req body.
        const proxySocket = await connectUpstreamSocket(candidate, trackSocket);
        try {
          const headers = ensureHostHeader(buildForwardHeaders(req.rawHeaders, { proxyAuth: basicAuthHeader(candidate) }));
          const agent = new http.Agent({ keepAlive: false });
          agent.createConnection = () => proxySocket;
          return http.request({
            host: candidate.hostname,
            port: candidate.port,
            method: req.method,
            path: targetUrl.toString(),
            headers,
            agent,
          });
        } catch (err) {
          if (!proxySocket.destroyed) proxySocket.destroy();
          throw err;
        }
      }
      const { socket: tunneledSocket } = await openTunnel(candidate, targetHost, targetPort, trackSocket);
      try {
        const headers = ensureHostHeader(buildForwardHeaders(req.rawHeaders, { stripProxyHeaders: true }));
        const isHttpsTarget = targetUrl.protocol === "https:";
        const requester = isHttpsTarget ? https : http;
        const tunnelAgent = isHttpsTarget ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
        const ca = isHttpsTarget ? getTlsCaOptions(caPem) : undefined;
        tunnelAgent.createConnection = () =>
          isHttpsTarget
            ? tls.connect({
                socket: tunneledSocket,
                servername: net.isIP(targetHost) ? undefined : targetHost,
                ...(ca ? { ca } : {}),
              })
            : tunneledSocket;
        return requester.request({
          host: targetHost,
          port: targetPort,
          method: req.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
          agent: tunnelAgent,
        });
      } catch (err) {
        if (!tunneledSocket.destroyed) tunneledSocket.destroy();
        throw err;
      }
    };

    try {
      let upstreamReq;
      let chosenCandidate = null;
      if (!candidates.length) {
        upstreamReq = await connectPlainHttpCandidate(null);
      } else {
        req.pause();
        const startIdx = activeHttpIndex;
        let lastErr;
        for (let attempt = 0; attempt < candidates.length; attempt++) {
          const idx = (startIdx + attempt) % candidates.length;
          const candidate = candidates[idx];
          try {
            upstreamReq = await connectPlainHttpCandidate(candidate);
            chosenCandidate = candidate;
            markUpstreamOk(candidate);
            if (idx !== startIdx) {
              activeHttpIndex = idx;
              failovers += 1;
            }
            break;
          } catch (err) {
            lastErr = err;
            const hasNext = attempt + 1 < candidates.length && isRetryableProxyError(err);
            const nextCandidate = hasNext ? candidates[(startIdx + attempt + 1) % candidates.length] : null;
            recordProxyError({
              kind: "HTTP",
              target: targetUrl.host,
              upstream: candidate,
              err,
              failedOverTo: nextCandidate,
              upstreamCount: candidates.length,
            });
            if (!hasNext) throw err;
          }
        }
        if (!upstreamReq) throw lastErr;
      }

      upstreamReq.on("response", upstreamRes => {
        upstreamRes.on("error", err => {
          if (chosenCandidate) {
            recordProxyError({
              kind: "HTTP",
              target: targetUrl.host,
              upstream: chosenCandidate,
              err: new Error(`upstream response aborted: ${err?.code || err?.message || err}`),
              upstreamCount: candidates.length,
            });
          }
          if (!res.writableEnded) res.destroy();
        });
        if (!res.headersSent) {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, upstreamRes.rawHeaders);
        }
        upstreamRes.pipe(res);
      });
      upstreamReq.on("error", err => {
        if (chosenCandidate) {
          recordProxyError({
            kind: "HTTP",
            target: targetUrl.host,
            upstream: chosenCandidate,
            err,
            upstreamCount: candidates.length,
          });
        }
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Length": "0" });
        }
        if (!res.writableEnded) res.end();
      });
      req.on("error", () => upstreamReq.destroy());
      res.on("close", () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });
      if (req.readableEnded) {
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
      }
    } catch (err) {
      const status = err?.proxyStatusCode || 502;
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Length": "0" });
      }
      if (!res.writableEnded) res.end();
    }
  });

  server.on("upgrade", async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    clientSocket.on("error", () => {});
    let targetUrl;
    try {
      if (/^https?:\/\//i.test(req.url || "")) {
        targetUrl = new URL(req.url);
      } else if (req.headers.host) {
        targetUrl = new URL(`http://${req.headers.host}${req.url || "/"}`);
      } else {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
        return;
      }
    } catch {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    const targetPort = targetUrl.port ? Number(targetUrl.port) : (targetUrl.protocol === "https:" ? 443 : 80);
    const targetHost = stripIpv6Brackets(targetUrl.hostname);
    const bypass = shouldBypassHost(targetHost, targetPort, bypassRules, { envSemantics });

    try {
      const { socket: upstreamSocket, extra, upstream: usedUpstream } = bypass
        ? { ...(await openTunnel(null, targetHost, targetPort, trackSocket)), upstream: null }
        : await openTunnelWithFailover(
            httpList,
            () => activeHttpIndex,
            idx => {
              activeHttpIndex = idx;
            },
            "UPGRADE",
            targetHost,
            targetPort,
            trackSocket
          );
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      const path = `${targetUrl.pathname}${targetUrl.search}`;
      if (hasControlChars(req.method || "") || hasControlChars(path) || !/^1\.[01]$/.test(req.httpVersion || "")) {
        upstreamSocket.destroy();
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      let rawReq = `${req.method} ${path} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (hasControlChars(key) || hasControlChars(value)) continue;
        const lower = key.toLowerCase();
        if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
        rawReq += `${key}: ${value}\r\n`;
      }
      rawReq += "\r\n";
      upstreamSocket.write(rawReq);
      bridgeSockets(clientSocket, upstreamSocket, head, extra, usedUpstream
        ? err => recordProxyError({
            kind: "TUNNEL",
            target: formatAuthority(targetHost, targetPort),
            upstream: usedUpstream,
            err,
            upstreamCount: httpList.length,
          })
        : undefined, usedUpstream ? () => upstreamIsDead(usedUpstream) : undefined);
    } catch (err) {
      if (!clientSocket.destroyed) {
        const status = err?.proxyStatusCode || 502;
        const text = err?.proxyStatusText || http.STATUS_CODES[status] || "Bad Gateway";
        clientSocket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();

  const { port } = server.address();
  let closing;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    getDiagnostics() {
      return {
        url: `http://127.0.0.1:${port}`,
        port,
        activeHttpUpstream: httpList[activeHttpIndex]?.server || null,
        activeHttpsUpstream: httpsList[activeHttpsIndex]?.server || null,
        httpUpstreams: httpList.map(item => item.server),
        httpsUpstreams: httpsList.map(item => item.server),
        failovers,
        upstreamCount: new Set([...httpsList, ...httpList].map(endpointKey)).size,
        failoverConfigured: Math.max(httpList.length, httpsList.length) > 1,
        errorCount,
        upstreamErrorCount,
        successCount,
        consecutiveUpstreamErrors,
        upstreamReachable,
        lastSuccessAt,
        lastErrorAt,
        lastProbe,
        lastError,
        recentErrors: [...recentErrors],
      };
    },
    async probeUpstreams({ timeoutMs = 2000 } = {}) {
      const unique = [];
      const seen = new Set();
      for (const candidate of [...httpsList, ...httpList]) {
        if (!candidate) continue;
        const key = endpointKey(candidate);
        if (!seen.has(key)) {
          seen.add(key);
          unique.push(candidate);
        }
      }
      const results = await Promise.all(unique.map(candidate => probeProxyEndpoint(candidate, { timeoutMs })));
      const reachable = results.filter(item => item.ok).map(item => item.server);
      const probe = {
        checkedAt: new Date().toISOString(),
        timeoutMs,
        upstreamCount: unique.length,
        results,
        reachable,
        anyReachable: reachable.length > 0,
        allUnreachable: unique.length > 0 && reachable.length === 0,
      };
      if (unique.length > 0) {
        upstreamReachable = probe.anyReachable;
        lastProbe = probe;
      }
      return probe;
    },
    close() {
      closing ??= new Promise(resolve => {
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      });
      return closing;
    },
  };
}

export function resolveProxyPlan(proxyOption, proxyBypassOption, { allowEnv = true, env = process.env, label = "proxy" } = {}) {
  const normalized = normalizeProxyInput(proxyOption, proxyBypassOption, label);
  if (normalized !== undefined) {
    if (normalized.disabled) {
      return { mode: "disabled" };
    }
    const list = Array.isArray(normalized.list) ? normalized.list : [normalized];
    const bypassRules = splitBypassEntries(normalized.bypass);
    return {
      mode: "bridge",
      httpUpstream: list[0],
      httpsUpstream: list[0],
      httpUpstreams: list,
      httpsUpstreams: list,
      bypassRules,
      chromiumBypass: formatChromiumBypass(bypassRules),
      envSemantics: false,
    };
  }
  if (!allowEnv) {
    return { mode: "none" };
  }
  const envPlan = resolveEnvProxy(env, proxyBypassOption);
  if (!envPlan) {
    return { mode: "none" };
  }
  if (envPlan.disabled) {
    return { mode: "disabled" };
  }
  return { mode: "bridge", ...envPlan };
}

function reorderByHealth(candidates, healthMap) {
  const healthy = [];
  const unhealthy = [];
  for (const candidate of candidates) {
    const res = healthMap.get(endpointKey(candidate));
    if (res?.ok) healthy.push(candidate);
    else unhealthy.push(candidate);
  }
  return { healthy, ordered: [...healthy, ...unhealthy] };
}

export async function activateProxyPlan(plan, { forContext = false, healthCheck = false, onProxyError, caTrust = null } = {}) {
  const caPem = caTrust?.pem;
  plan = annotateCa(plan, caPem);
  if (plan.mode === "none") {
    return { launchPatch: {}, contextProxy: undefined, bridge: null };
  }
  if (plan.mode === "disabled") {
    return {
      launchPatch: { args: ["--no-proxy-server"] },
      contextProxy: forContext ? { server: "http://127.0.0.1:1", bypass: "*" } : undefined,
      bridge: null,
    };
  }

  let effectivePlan = plan;
  const hcOpts = validateHealthCheckOption(healthCheck);
  if (hcOpts) {
    const httpList = plan.httpUpstreams ?? (plan.httpUpstream ? [plan.httpUpstream] : []);
    const httpsList = plan.httpsUpstreams ?? (plan.httpsUpstream ? [plan.httpsUpstream] : []);
    const unique = [];
    const seen = new Set();
    for (const candidate of [...httpsList, ...httpList]) {
      if (!candidate) continue;
      const key = endpointKey(candidate);
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(candidate);
      }
    }
    const probeResults = await Promise.all(unique.map(candidate => probeProxyEndpoint(candidate, hcOpts)));
    const healthMap = new Map(unique.map((candidate, idx) => [endpointKey(candidate), probeResults[idx]]));
    const reorderedHttp = reorderByHealth(httpList, healthMap);
    const reorderedHttps = reorderByHealth(httpsList, healthMap);
    const httpMissing = httpList.length > 0 && reorderedHttp.healthy.length === 0;
    const httpsMissing = httpsList.length > 0 && reorderedHttps.healthy.length === 0;
    if (httpMissing || httpsMissing) {
      const summary = probeResults
        .filter(item => !item.ok)
        .map(item => `${item.server} (${item.error})`)
        .join("; ");
      throw new ProxyUnreachableError(`Proxy unreachable: ${summary}`, probeResults);
    }
    effectivePlan = {
      ...plan,
      httpUpstreams: reorderedHttp.ordered,
      httpsUpstreams: reorderedHttps.ordered,
      httpUpstream: reorderedHttp.ordered[0] || null,
      httpsUpstream: reorderedHttps.ordered[0] || null,
    };
  }

  const bridge = await startProxyBridge({ ...effectivePlan, onProxyError, caPem });
  debugProxyLog(
    `bridge listening on ${bridge.url} (http=${describeUpstream(effectivePlan.httpUpstream)}, https=${describeUpstream(effectivePlan.httpsUpstream)}, bypass=${effectivePlan.chromiumBypass || "<none>"})`
  );
  const proxySettings = {
    server: bridge.url,
    ...(effectivePlan.chromiumBypass ? { bypass: effectivePlan.chromiumBypass } : {}),
  };
  return {
    launchPatch: { proxy: proxySettings },
    contextProxy: proxySettings,
    bridge,
  };
}
