// CLI entry: dispatch, help, stable exit codes, and JSON-safe error reporting.

import { CliUsageError, COMMAND_NAMES, COMMAND_SPECS, formatCommandHelp, parseCommandArgs, parseGlobalArgs } from "./args.js";
import { runBench } from "./bench.js";
import { runDoctor } from "./doctor.js";
import { CliError } from "./errors.js";
import { runInstallBrowser } from "./install-browser.js";
import { runLaunch } from "./launch.js";
import { PINNED_CHROMIUM, PRODUCT, versionPayload } from "./paths.js";
import { runUninstall } from "./uninstall.js";
import { VERSION } from "./version.js";

const RUNTIME_DESCRIPTIONS = Object.freeze({
  launch: "Open a URL in the managed Chromium, headless by default (downloads it on first use).",
  bench: "Run the nine-vendor shield benchmark (forwards to benchmark-cli.mjs).",
  doctor: "PASS/FAIL self-check: platform, browser, proxy, paths, and fixes.",
  "install-browser": "Download and verify the pinned Chromium.",
  uninstall: "List or remove lc's binary, browser cache, and config.",
  version: "Print lc, Playwright, and Chromium versions.",
  agent: "Run the newline-delimited JSON agent protocol (stdin/stdout).",
  capabilities: "Print the capability manifest as JSON.",
  connect: "Attach to an existing browser over CDP or a VM over SSH.",
  hello: "Offline first-run check (about:blank, one JSON object).",
});

export function generalHelp() {
  const commandWidth = Math.max(...COMMAND_NAMES.map(name => name.length), 10);
  const lines = [
    `${PRODUCT.command} ${VERSION} — managed standard Chromium`,
    "",
    "Usage:",
    `  ${PRODUCT.command} <command> [options]`,
    `  ${PRODUCT.command} launch https://example.com`,
    "",
    "Commands:",
  ];
  for (const name of COMMAND_NAMES) {
    lines.push(`  ${name.padEnd(commandWidth)}  ${RUNTIME_DESCRIPTIONS[name] || COMMAND_SPECS[name].summary}`);
  }
  lines.push(
    "",
    "Global options:",
    "  --json          Machine-readable output (doctor, version, launch, install, uninstall, capabilities, connect).",
    "  -h, --help      Show help. Use `<command> --help` for command options.",
    "  -V, --version   Print the version.",
    "",
    `Alias: ${PRODUCT.alias} is installed as the same binary.`,
    "Docs: docs/INSTALL.md"
  );
  return `${lines.join("\n")}\n`;
}

export function versionReport(deps) {
  return versionPayload({
    version: VERSION,
    nodeVersion: deps.nodeVersion,
    isSea: deps.isSea,
    target: deps.target,
    playwrightVersion: deps.playwrightVersion(),
  });
}

function runVersion({ json, deps }) {
  const report = versionReport(deps);
  if (json) {
    deps.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  deps.stdout.write(
    [
      `${PRODUCT.command} ${VERSION}`,
      `runtime: ${report.runtime.kind === "single-executable" ? "single executable" : "node"} ${deps.nodeVersion}`,
      `target: ${report.target || `${deps.platform}/${deps.arch} (unsupported)`}`,
      `playwright: ${report.playwright}`,
      `chromium: ${PINNED_CHROMIUM.version} (r${PINNED_CHROMIUM.revision})`,
      `browser cache: ${deps.browserCacheDir() || "inside package (PLAYWRIGHT_BROWSERS_PATH=0)"}`,
      "",
    ].join("\n")
  );
  return 0;
}

function commandErrorHint(command) {
  return `Run '${PRODUCT.command} ${command} --help' for usage.`;
}

export function formatError(error) {
  const lines = [`${PRODUCT.command}: ${error.message}`];
  if (error.fix) lines.push(`  fix: ${error.fix}`);
  return `${lines.join("\n")}\n`;
}

function errorPayload(error) {
  return {
    schemaVersion: 1,
    ok: false,
    error: {
      code: error.code || "LC_ERROR",
      message: error.message,
      fix: error.fix || null,
    },
  };
}

export function errorExitCode(error) {
  if (Number.isInteger(error?.exitCode)) return error.exitCode;
  if (error instanceof CliUsageError) return 2;
  return 1;
}

/**
 * Run the CLI and return an exit code. Tests call this directly with fake deps; the bin wrapper
 * only assigns `process.exitCode`.
 */
export async function run(argv, deps) {
  const wantsJson = argv.includes("--json");
  try {
    return await main(argv, deps);
  } catch (error) {
    const code = errorExitCode(error);
    if (wantsJson) {
      deps.stdout.write(`${JSON.stringify(errorPayload(error))}\n`);
    } else if (error instanceof CliUsageError) {
      deps.stderr.write(`${PRODUCT.command}: ${error.message}\n`);
      deps.stderr.write(`${error.command ? commandErrorHint(error.command) : `Run '${PRODUCT.command} --help' for usage.`}\n`);
    } else {
      deps.stderr.write(formatError(error));
    }
    return code;
  }
}

export async function main(argv, deps) {
  const global = parseGlobalArgs(argv);
  if (global.version) return runVersion({ json: global.json, deps });

  if (!global.command) {
    deps.stdout.write(generalHelp());
    return 0;
  }

  if (!COMMAND_NAMES.includes(global.command)) {
    throw new CliUsageError(`unknown command "${global.command}"`, { command: null });
  }

  const spec = COMMAND_SPECS[global.command];

  // The benchmark owns its flag surface; forward verbatim (including --help and unknown flags,
  // which benchmark-cli.mjs already rejects with a readable message).
  if (spec.passthrough) {
    if (global.help) {
      deps.stdout.write(generalHelp());
      return 0;
    }
    return runBench({ argv: global.rest, deps });
  }

  const parsed = parseCommandArgs(global.rest, spec);
  if (global.help || parsed.help) {
    deps.stdout.write(formatCommandHelp(spec));
    return 0;
  }
  const json = global.json || parsed.json;
  const args = { values: parsed.values, positionals: parsed.positionals, json, deps };
  const { values, positionals } = args;

  switch (spec.name) {
    case "launch":
      return runLaunch(args);
    case "doctor":
      return runDoctor(args);
    case "install-browser":
      return runInstallBrowser(args);
    case "uninstall":
      return runUninstall(args);
    case "version":
      return runVersion({ json, deps });
    case "agent": {
      const { runAgentCommand } = await import("./agent.js");
      return runAgentCommand({ values, deps });
    }
    case "capabilities": {
      const { runCapabilities } = await import("./capabilities.js");
      return runCapabilities({ deps });
    }
    case "connect": {
      const { runConnect } = await import("./connect.js");
      return runConnect({ values, positionals, json, deps });
    }
    case "hello": {
      const { runHello } = await import("./hello.js");
      return runHello({ values, json, deps });
    }
    default:
      throw new CliError(`command "${spec.name}" is not wired up`, { code: "LC_INTERNAL" });
  }
}
