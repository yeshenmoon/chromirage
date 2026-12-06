#!/usr/bin/env node
// `lc agent` reference implementation: newline-delimited JSON on stdin, one JSON object per line on
// stdout.
//
// Every diagnostic goes to stderr. In protocol mode stdout is reserved for responses, so a caller can
// pipe the output straight into a JSON parser without filtering log noise.
//
// Usage:
//   node agent-cli.mjs [--json] [--headful]          line protocol on stdin/stdout
//   node agent-cli.mjs capabilities --json           print the capability manifest and exit
//   node agent-cli.mjs --help                        human help (not part of the protocol)
//
// `lc agent` mounts `runAgentCli()` from this file; the standalone path stays for scripts and docs
// that already call the file directly. Do not add a second copy of the protocol loop.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AgentError, createAgentSession, getCapabilities, runLineProtocol } from "./agent.js";

export function parseAgentArgs(argv) {
  const options = { headful: false, json: false, help: false, capabilities: false };
  for (const arg of argv) {
    if (arg === "--json") options.json = true;
    else if (arg === "--headful") options.headful = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "capabilities") options.capabilities = true;
    else if (arg === "--") continue;
    else options.unknown = arg;
  }
  return options;
}

export const AGENT_CLI_HELP = `local-chromium agent protocol (headless only)

  node agent-cli.mjs [--json] [--headful]   (or: lc agent [--headful])

Reads one JSON object per stdin line and writes exactly one JSON object per stdout line.
Commands: open, snapshot, click, fill, press, select, text, attr, eval, screenshot, settle,
          capabilities, ping, close.

  lc capabilities --json   (or: node agent-cli.mjs capabilities --json)

Prints the capability manifest (vendors, pinned Chromium, blocked targets, limits).

Headful is refused unless LC_ALLOW_HEADFUL=1. eval() is refused unless LC_ALLOW_EVAL=1.
Docs: docs/AGENT.md. Examples: examples/agents/.
`;

/**
 * Run the agent line protocol. Exported so `lc agent` can mount it without duplicating the loop.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams/session factory for tests; production uses process.*
 * @returns {Promise<number>} process exit code
 */
export async function runAgentCli(argv = process.argv.slice(2), io = {}) {
  const options = parseAgentArgs(argv);
  const stdin = io.stdin || process.stdin;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const createSession = io.createSession || createAgentSession;

  if (options.help) {
    stdout.write(AGENT_CLI_HELP);
    return 0;
  }
  if (options.unknown) {
    stderr.write(`[lc-agent] unknown argument "${options.unknown}"\n`);
    return 2;
  }
  const env = io.env || process.env;
  const platform = io.platform || process.platform;
  if (options.capabilities) {
    stdout.write(`${JSON.stringify(getCapabilities({ env, platform }))}\n`);
    return 0;
  }

  let session;
  try {
    session = createSession({ headless: !options.headful, env, platform });
  } catch (error) {
    const code = error instanceof AgentError ? error.code : "STARTUP_FAILED";
    const hint = error instanceof AgentError ? error.hint : "The agent session could not be created.";
    stderr.write(`[lc-agent] ${code}: ${hint}\n`);
    return 3;
  }

  // Signal handlers only make sense when this process owns the real terminal/streams.
  const ownsProcess = (io.stdin === undefined || io.stdin === process.stdin) && typeof process.on === "function";
  const onSigint = () => {
    session.close().finally(() => process.exit(130));
  };
  const onSigterm = () => {
    session.close().finally(() => process.exit(143));
  };
  if (ownsProcess) {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }

  try {
    await runLineProtocol({
      session,
      input: stdin,
      output: stdout,
      error: stderr,
    });
    return 0;
  } finally {
    if (ownsProcess) {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
    }
    await session.close().catch(() => {});
  }
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

// Only run when invoked directly: importing this file from `lc agent` must not consume stdin.
if (isDirectInvocation()) {
  runAgentCli()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      // A top-level crash still must not print a stack to stdout.
      process.stderr.write(`[lc-agent] INTERNAL: ${String(error && error.message ? error.message : error)}\n`);
      process.exitCode = 1;
    });
}
