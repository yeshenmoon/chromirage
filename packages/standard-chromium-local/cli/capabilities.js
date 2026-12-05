// `lc capabilities`: print the same capability manifest the agent protocol returns.
//
// The manifest is produced by `getCapabilities()` in ../agent.js — the single source of truth used
// by `lc agent`'s `capabilities` command and both SDKs. Do not fork the shape here.

import { getCapabilities } from "../agent.js";

/**
 * @param {object} args
 * @param {object} args.deps injected CLI dependencies (stdout plus env/platform/arch)
 * @returns {number} exit code
 */
export function runCapabilities({ deps }) {
  const manifest = getCapabilities({
    env: deps.env,
    platform: deps.platform,
    arch: deps.arch,
  });
  deps.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  return 0;
}
