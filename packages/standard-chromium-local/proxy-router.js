import { normalizeProxyInput, probeProxyEndpoint } from "./proxy.js";

const VALID_STRATEGIES = new Set(["failover", "fastest", "round-robin", "sticky"]);

function redactEndpoint(ep) {
  return ep.server;
}

function hashString(input) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Health-scored proxy router with circuit breaker cooldown and routing strategies.
 * Produces ordered proxy lists + an `onProxyError` hook that feeds failures back into the circuit breaker.
 */
export function createProxyRouter({
  proxies,
  strategy = "fastest",
  cooldownMs = 60000,
  failureThreshold = 2,
  probeTimeoutMs = 5000,
  now = () => Date.now(),
  probeFn = probeProxyEndpoint,
} = {}) {
  if (!Array.isArray(proxies) || proxies.length === 0) {
    throw new TypeError("createProxyRouter requires a non-empty proxies array");
  }
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new TypeError(`Unsupported strategy "${strategy}". Expected one of: ${[...VALID_STRATEGIES].join(", ")}`);
  }
  if (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
    throw new TypeError("cooldownMs must be a non-negative finite number");
  }
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
    throw new TypeError("failureThreshold must be an integer >= 1");
  }
  if (typeof probeTimeoutMs !== "number" || !Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) {
    throw new TypeError("probeTimeoutMs must be a positive finite number");
  }

  const nodes = proxies.map((raw, index) => {
    const parsed = normalizeProxyInput(raw, undefined, `proxies[${index}]`);
    if (!parsed || parsed.disabled || Array.isArray(parsed.list)) {
      throw new TypeError(`proxies[${index}] must be a single reachable proxy URL or ProxySettings object`);
    }
    return {
      index,
      raw,
      parsed,
      redacted: redactEndpoint(parsed),
      ewmaLatencyMs: null,
      lastLatencyMs: null,
      successCount: 0,
      failureCount: 0,
      consecutiveFailures: 0,
      openUntil: 0,
      lastError: null,
    };
  });

  let rrCursor = 0;

  function findNode(proxyRef) {
    if (typeof proxyRef !== "string") {
      return nodes.find(n => n.raw === proxyRef) || null;
    }
    const clean = proxyRef.trim();
    return nodes.find(n => n.redacted === clean || n.raw === clean || (typeof n.raw === "object" && n.raw?.server === clean)) || null;
  }

  function isCircuitOpen(node, ts) {
    return node.openUntil > ts;
  }

  function recordNodeSuccess(node, latencyMs = null) {
    if (!node) return false;
    node.successCount += 1;
    node.consecutiveFailures = 0;
    node.openUntil = 0;
    node.lastError = null;
    if (typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0) {
      node.lastLatencyMs = latencyMs;
      node.ewmaLatencyMs = node.ewmaLatencyMs === null
        ? latencyMs
        : Math.round((0.35 * latencyMs + 0.65 * node.ewmaLatencyMs) * 100) / 100;
    }
    return true;
  }

  function recordNodeFailure(node, errorMessage = null) {
    if (!node) return false;
    node.failureCount += 1;
    node.consecutiveFailures += 1;
    node.lastError = errorMessage ? String(errorMessage) : "proxy error";
    if (node.consecutiveFailures >= failureThreshold && cooldownMs > 0) {
      node.openUntil = now() + cooldownMs;
    }
    return true;
  }

  function recordSuccess(proxyRef, latencyMs = null) {
    return recordNodeSuccess(findNode(proxyRef), latencyMs);
  }

  function recordFailure(proxyRef, errorMessage = null) {
    return recordNodeFailure(findNode(proxyRef), errorMessage);
  }

  async function probeAll({ timeoutMs = probeTimeoutMs } = {}) {
    const results = await Promise.all(
      nodes.map(async node => {
        const rawRes = await probeFn(node.parsed, { timeoutMs });
        const reachable = Boolean(rawRes?.reachable ?? rawRes?.ok);
        const latencyMs = typeof rawRes?.latencyMs === "number" ? rawRes.latencyMs : 0;
        const error = rawRes?.error ?? null;
        const normalized = {
          proxy: rawRes?.proxy || rawRes?.server || node.redacted,
          server: rawRes?.server || rawRes?.proxy || node.redacted,
          protocol: rawRes?.protocol || node.parsed.protocol,
          reachable,
          ok: reachable,
          latencyMs,
          error,
        };
        if (reachable) {
          recordNodeSuccess(node, latencyMs);
        } else {
          recordNodeFailure(node, error);
        }
        return normalized;
      })
    );
    return results.sort((a, b) => {
      if (a.reachable !== b.reachable) return a.reachable ? -1 : 1;
      return a.latencyMs - b.latencyMs;
    });
  }

  function orderNodes(sessionKey = null) {
    const ts = now();
    const healthy = nodes.filter(n => !isCircuitOpen(n, ts));
    const benched = nodes.filter(n => isCircuitOpen(n, ts)).sort((a, b) => a.openUntil - b.openUntil);

    let orderedHealthy;
    if (strategy === "failover") {
      orderedHealthy = [...healthy];
    } else if (strategy === "fastest") {
      orderedHealthy = [...healthy].sort((a, b) => {
        const la = a.ewmaLatencyMs ?? Number.POSITIVE_INFINITY;
        const lb = b.ewmaLatencyMs ?? Number.POSITIVE_INFINITY;
        if (la !== lb) return la - lb;
        return a.index - b.index;
      });
    } else if (strategy === "round-robin") {
      if (healthy.length <= 1) {
        orderedHealthy = [...healthy];
      } else {
        const offset = rrCursor % healthy.length;
        rrCursor = (rrCursor + 1) % 1_000_000_000;
        orderedHealthy = [...healthy.slice(offset), ...healthy.slice(0, offset)];
      }
    } else {
      // sticky
      if (healthy.length <= 1 || !sessionKey) {
        orderedHealthy = [...healthy];
      } else {
        const start = hashString(String(sessionKey)) % healthy.length;
        orderedHealthy = [...healthy.slice(start), ...healthy.slice(0, start)];
      }
    }

    return [...orderedHealthy, ...benched];
  }

  function getOrderedProxies(sessionKey = null) {
    return orderNodes(sessionKey).map(n => n.raw);
  }

  function select(sessionKey = null) {
    return getOrderedProxies(sessionKey)[0];
  }

  function onProxyError(event) {
    const proxyRef = event?.upstream ?? event?.proxy;
    if (proxyRef && proxyRef !== "direct") {
      recordFailure(proxyRef, event.message || event.code || "upstream error");
    }
  }

  function reset() {
    for (const node of nodes) {
      node.ewmaLatencyMs = null;
      node.lastLatencyMs = null;
      node.successCount = 0;
      node.failureCount = 0;
      node.consecutiveFailures = 0;
      node.openUntil = 0;
      node.lastError = null;
    }
    rrCursor = 0;
  }

  function launchOptions(sessionKey = null) {
    return {
      proxy: getOrderedProxies(sessionKey),
      onProxyError,
    };
  }

  function stats() {
    const ts = now();
    return nodes.map(n => ({
      proxy: n.redacted,
      state: isCircuitOpen(n, ts) ? "open" : "closed",
      latencyMs: n.ewmaLatencyMs,
      lastLatencyMs: n.lastLatencyMs,
      successCount: n.successCount,
      failureCount: n.failureCount,
      consecutiveFailures: n.consecutiveFailures,
      cooldownRemainingMs: Math.max(0, n.openUntil - ts),
      lastError: n.lastError,
    }));
  }

  return {
    strategy,
    probeAll,
    recordSuccess,
    recordFailure,
    getOrderedProxies,
    ordered: getOrderedProxies,
    select,
    onProxyError,
    launchOptions,
    reset,
    stats,
  };
}
