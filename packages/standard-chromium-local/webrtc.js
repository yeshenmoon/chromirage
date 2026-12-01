const POLICIES = Object.freeze(["disable_non_proxied_udp", "default_public_interface_only"]);

/**
 * Validate the `webrtcLeakPrevention` option. Returns the Chromium WebRTC IP handling policy name,
 * or null when the feature is off (`undefined` / `false`).
 */
export function resolveWebrtcPolicy(value) {
  if (value === undefined || value === false) return null;
  if (value === true) return "disable_non_proxied_udp";
  if (typeof value === "string" && POLICIES.includes(value)) return value;
  throw new TypeError(
    `webrtcLeakPrevention must be false, true, "disable_non_proxied_udp" or "default_public_interface_only" (got ${JSON.stringify(value)})`
  );
}

/**
 * Chromium launch args for Chromium's own WebRTC IP handling policy switch. Never used for
 * user-supplied raw `args`; nothing is injected into page JavaScript.
 *
 * The switch is `--webrtc-ip-handling-policy` (the Chromium 159 binary shipped by Playwright contains
 * that string and the `webrtc.ip_handling_policy` pref it feeds). The older `--force-webrtc-ip-handling-policy`
 * spelling is accepted on the command line but has no effect on that build, so it is deliberately not used.
 */
export function chromiumWebrtcArgs(policy) {
  if (!policy) return [];
  return [`--webrtc-ip-handling-policy=${policy}`];
}
