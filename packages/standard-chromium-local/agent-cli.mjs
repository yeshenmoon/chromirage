#!/usr/bin/env node
// `lc agent` stand-in: newline-delimited JSON on stdin, one JSON object per line on stdout.
//
// Every diagnostic goes to stderr. In protocol mode stdout is reserved for responses, so a caller
// can pipe the output straight into a JSON parser without filtering log noise.
//
// Usage:
//   node agent-cli.mjs [--json] [--headful]          line protocol on stdin/stdout
//   node agent-cli.mjs capabilities --json           print the capability manifest and exit
//   node agent-cli.mjs --help                        human help (not part of the protocol)
//
// There is no `lc` binary in this branch yet; docs call this file `lc agent`'s reference
// implementation. Packaging is owned by another branch and is deliberately not touched here.

import process from "node:process";

import { AgentError, createAgentSession, getCapabilities, runLineProtocol } from "./agent.js";

function parseArgs(argv) {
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

const HELP = `local-chromium agent protocol (headless only)

  node agent-cli.mjs [--json] [--headful]

Reads one JSON object per stdin line and writes exactly one JSON object per stdout line.
Commands: open, snapshot, click, fill, press, select, text, attr, eval, screenshot, settle,
          capabilities, ping, close.

  node agent-cli.mjs capabilities --json

Prints the capability manifest (vendors, pinned Chromium, blocked targets, limits).

Headful is refused unless LC_ALLOW_HEADFUL=1. eval() is refused unless LC_ALLOW_EVAL=1.
Docs: docs/AGENT.md. Examples: examples/agents/.
`;

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.unknown) {
    process.stderr.write(`[lc-agent] unknown argument "${options.unknown}"\n`);
    return 2;
  }
  if (options.capabilities) {
    process.stdout.write(`${JSON.stringify(getCapabilities())}\n`);
    return 0;
  }

  let session;
  try {
    session = createAgentSession({ headless: !options.headful });
  } catch (error) {
    const code = error instanceof AgentError ? error.code : "STARTUP_FAILED";
    const hint = error instanceof AgentError ? error.hint : "The agent session could not be created.";
    process.stderr.write(`[lc-agent] ${code}: ${hint}\n`);
    return 3;
  }

  process.on("SIGINT", () => {
    session.close().finally(() => process.exit(130));
  });
  process.on("SIGTERM", () => {
    session.close().finally(() => process.exit(143));
  });

  try {
    await runLineProtocol({
      session,
      input: process.stdin,
      output: process.stdout,
      error: process.stderr,
    });
    return 0;
  } finally {
    await session.close().catch(() => {});
  }
}

main()
  .then(code => {
    process.exitCode = code;
  })
  .catch(error => {
    // A top-level crash still must not print a stack to stdout.
    process.stderr.write(`[lc-agent] INTERNAL: ${String(error && error.message ? error.message : error)}\n`);
    process.exitCode = 1;
  });
