// `lc agent`: mount the newline-delimited JSON protocol from agent-cli.mjs.
//
// The protocol implementation lives in `../agent-cli.mjs` (which imports `../agent.js`); this file
// only adapts the parsed CLI values so there is exactly one loop, one schema, and one set of caps.

import process from "node:process";

import { runAgentCli } from "../agent-cli.mjs";

/**
 * @param {object} args
 * @param {{headful?: boolean}} args.values parsed `lc agent` flags
 * @param {object} args.deps injected CLI dependencies (stdout/stderr, optionally stdin)
 * @returns {Promise<number>} exit code
 */
export async function runAgentCommand({ values, deps }) {
  const argv = [];
  if (values.headful) argv.push("--headful");
  return runAgentCli(argv, {
    stdin: deps.stdin || process.stdin,
    stdout: deps.stdout,
    stderr: deps.stderr,
    env: deps.env,
    platform: deps.platform,
    ...(deps.createAgentSession ? { createSession: deps.createAgentSession } : {}),
  });
}
