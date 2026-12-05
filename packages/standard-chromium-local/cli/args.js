// Small, dependency-free argument parser. Every command declares its surface here so `--help`
// and error messages cannot drift from what the command actually accepts.

export class CliUsageError extends Error {
  constructor(message, { command = null } = {}) {
    super(message);
    this.name = "CliUsageError";
    this.code = "LC_USAGE";
    this.exitCode = 2;
    this.command = command;
  }
}

export function optionKey(name) {
  const bare = name.replace(/^-+/, "");
  return bare
    .split("-")
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");
}

const HELP_OPTION = { name: "--help", alias: "-h", type: "boolean", description: "Show this help and exit." };
const JSON_OPTION = { name: "--json", type: "boolean", description: "Machine-readable JSON output." };

const INSTALL_OPTIONS = [
  { name: "--yes", type: "boolean", description: "Approve the pinned Chromium download without asking." },
  { name: "--no-install", type: "boolean", description: "Never download; fail with a copy-pasteable fix command." },
];

export const COMMAND_SPECS = Object.freeze({
  launch: {
    name: "launch",
    summary: "Launch the managed Chromium and open a URL.",
    usage: "lc launch [url] [options]",
    details:
      "Downloads the pinned Chromium on first use (disable with --no-install or LC_AUTO_INSTALL=0).\n" +
      "Headless by default: it loads the page, prints the title, and exits without opening a window.\n" +
      "That is deliberate — unattended automation must never steal desktop focus. A visible window\n" +
      "is an explicit opt-in: --headful is refused unless LC_ALLOW_HEADFUL=1 is set.",
    positionals: [{ name: "url", required: false, description: "URL to open (default: about:blank)." }],
    options: [
      { name: "--headless", type: "boolean", description: "No window (the default; accepted for compatibility)." },
      { name: "--headful", type: "boolean", description: "Open a visible window. Requires LC_ALLOW_HEADFUL=1." },
      { name: "--profile-name", type: "string", valueName: "NAME", description: "Reuse a named persistent profile." },
      { name: "--user-data-dir", type: "string", valueName: "DIR", description: "Explicit persistent profile directory." },
      { name: "--proxy", type: "string", valueName: "URL", description: "http(s) or socks5 proxy for this session." },
      { name: "--region", type: "string", valueName: "CC", description: "Locale/timezone preset, e.g. US, DE, JP." },
      { name: "--stealth", type: "boolean", description: "Enable the opt-in automation-trace cleanup." },
      { name: "--fingerprint", type: "boolean", description: "Enable the opt-in persistent fingerprint." },
      { name: "--timeout", type: "number", valueName: "SECONDS", min: 0, description: "Close automatically after N seconds (0 = wait)." },
      ...INSTALL_OPTIONS,
      HELP_OPTION,
      JSON_OPTION,
    ],
  },
  bench: {
    name: "bench",
    summary: "Run the cross-shield benchmark (wraps benchmark-cli.mjs).",
    usage: "lc bench [options]",
    details:
      "All options are forwarded to the repository's benchmark CLI; see `lc bench --help` for the\n" +
      "full list, including --mode, --rounds, --vendor, --proxy, --retry-via, --cdp, --vm,\n" +
      "--baseline, --egress and --headful (which requires LC_ALLOW_HEADFUL=1).",
    positionals: [],
    passthrough: true,
    options: [HELP_OPTION],
  },
  doctor: {
    name: "doctor",
    summary: "Check the environment, the pinned Chromium, proxy reachability, and paths.",
    usage: "lc doctor [options]",
    details: "Read-only by default. Use --install to repair a missing browser, then re-run the checks.",
    positionals: [],
    options: [
      { name: "--install", type: "boolean", description: "Download the pinned Chromium when it is missing." },
      { name: "--proxy", type: "string", valueName: "URL", description: "Check this proxy instead of the environment." },
      ...INSTALL_OPTIONS,
      HELP_OPTION,
      JSON_OPTION,
    ],
  },
  "install-browser": {
    name: "install-browser",
    summary: "Download and verify the pinned Chromium.",
    usage: "lc install-browser [options]",
    details: "Idempotent: an already present, version-matching browser is left alone unless --force is given.",
    positionals: [],
    options: [
      { name: "--force", type: "boolean", description: "Re-download even when the pinned browser is present." },
      ...INSTALL_OPTIONS,
      HELP_OPTION,
      JSON_OPTION,
    ],
  },
  uninstall: {
    name: "uninstall",
    summary: "Show or remove everything lc installed (binary, browsers, config).",
    usage: "lc uninstall [options]",
    details: "Dry-run unless --yes is passed. Only lc-owned paths are touched, never a parent cache directory.",
    positionals: [],
    options: [
      { name: "--dry-run", type: "boolean", description: "List what would be removed and delete nothing." },
      { name: "--yes", type: "boolean", description: "Actually remove the listed paths." },
      { name: "--keep-browser", type: "boolean", description: "Leave the pinned Chromium cache in place." },
      { name: "--keep-config", type: "boolean", description: "Leave the config directory in place." },
      HELP_OPTION,
      JSON_OPTION,
    ],
  },
  version: {
    name: "version",
    summary: "Print the lc, Playwright, and pinned Chromium versions.",
    usage: "lc version [options]",
    positionals: [],
    options: [HELP_OPTION, JSON_OPTION],
  },
  agent: {
    name: "agent",
    summary: "Run the newline-delimited JSON agent protocol on stdin/stdout.",
    usage: "lc agent [options]",
    details:
      "One JSON object per input line produces exactly one JSON object per output line, in order.\n" +
      "stdout carries responses only; logs and error hints go to stderr; a stack trace is never\n" +
      "written to stdout. The contract is docs/AGENT.md and the implementation is agent-cli.mjs.",
    positionals: [],
    options: [
      { name: "--headful", type: "boolean", description: "Request a window (refused unless LC_ALLOW_HEADFUL=1)." },
      HELP_OPTION,
      JSON_OPTION,
    ],
  },
  capabilities: {
    name: "capabilities",
    summary: "Print the capability manifest (vendors, pinned browser, limits, blocked targets).",
    usage: "lc capabilities [options]",
    details: "Same manifest as the agent protocol's `capabilities` command; JSON on stdout.",
    positionals: [],
    options: [HELP_OPTION, JSON_OPTION],
  },
  connect: {
    name: "connect",
    summary: "Attach to an existing browser over CDP or to a VM over SSH, then open a URL.",
    usage: "lc connect (--cdp <url> | --vm user@host[:port]) [url] [options]",
    details:
      "Attaches instead of launching: --cdp takes a http(s)://host:port or ws:// DevTools endpoint,\n" +
      "--vm opens an SSH local port-forward to the remote browser (default remote port 9222) and\n" +
      "attaches through it. Opens the URL, prints the resolved endpoint, and disconnects; it never\n" +
      "closes the browser it did not start. Stealth/fingerprint init scripts apply page-side only.",
    positionals: [{ name: "url", required: false, description: "URL to open after attaching (default: about:blank)." }],
    options: [
      { name: "--cdp", type: "string", valueName: "URL", description: "Attach to an already-running --remote-debugging-port browser." },
      { name: "--vm", type: "string", valueName: "SPEC", description: "Attach through SSH to user@host[:port] (remote CDP port 9222)." },
      { name: "--remote-port", type: "string", valueName: "PORT", description: "Remote Chrome debugging port behind the SSH tunnel (default: 9222)." },
      { name: "--url", type: "string", valueName: "URL", description: "URL to open (same as the positional)." },
      HELP_OPTION,
      JSON_OPTION,
    ],
  },
  hello: {
    name: "hello",
    summary: "Offline first-run check: open about:blank headless and print one JSON object.",
    usage: "lc hello [options]",
    details: "Thin alias for scripts/hello.mjs in a source checkout; the embedded binary runs the same check inline.",
    positionals: [],
    options: [HELP_OPTION, JSON_OPTION],
  },
});

export const COMMAND_NAMES = Object.freeze(Object.keys(COMMAND_SPECS));

function optionMap(spec) {
  const byToken = new Map();
  for (const option of spec.options) {
    byToken.set(option.name, option);
    if (option.alias) byToken.set(option.alias, option);
  }
  // --json is global; accept it after the command name too.
  byToken.set("--json", JSON_OPTION);
  return byToken;
}

/**
 * Split global options from the subcommand. Global options are recognized before the command
 * (`lc --json doctor`); `--json`/`--help` are also accepted after it by the command parser.
 */
export function parseGlobalArgs(argv) {
  const out = { json: false, help: false, version: false, command: null, rest: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      out.rest = argv.slice(index + 1);
      return out;
    }
    if (token === "--json") {
      out.json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      out.help = true;
      continue;
    }
    if (token === "--version" || token === "-V") {
      out.version = true;
      continue;
    }
    if (token.startsWith("-")) {
      throw new CliUsageError(`unknown global option ${token} (try 'lc --help')`);
    }
    out.command = token;
    out.rest = argv.slice(index + 1);
    return out;
  }
  return out;
}

function consumeValue(token, option, argv, index) {
  const next = argv[index + 1];
  if (next === undefined) {
    throw new CliUsageError(`${token} needs a value`);
  }
  if (next.startsWith("-") && next !== "-" && next.length > 1) {
    throw new CliUsageError(`${token} needs a value (got ${next})`);
  }
  return { raw: next, nextIndex: index + 1 };
}

function coerceValue(token, option, raw) {
  if (option.type === "number") {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new CliUsageError(`${token} must be a number, got "${raw}"`);
    if (option.min !== undefined && value < option.min) {
      throw new CliUsageError(`${token} must be >= ${option.min}, got ${value}`);
    }
    if (option.max !== undefined && value > option.max) {
      throw new CliUsageError(`${token} must be <= ${option.max}, got ${value}`);
    }
    return value;
  }
  if (option.type === "list") {
    return String(raw)
      .split(",")
      .map(item => item.trim())
      .filter(Boolean);
  }
  if (option.choices && !option.choices.includes(raw)) {
    throw new CliUsageError(`${token} must be one of ${option.choices.join(", ")}, got "${raw}"`);
  }
  return raw;
}

/**
 * Parse one command's arguments. Returns `{ values, positionals, help, json }`.
 * Unknown options, missing values, and extra positionals are usage errors (exit 2).
 */
export function parseCommandArgs(argv, spec) {
  const byToken = optionMap(spec);
  const values = {};
  const positionals = [];
  let help = false;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      values.json = true;
      continue;
    }

    const equals = token.indexOf("=");
    const name = equals >= 0 ? token.slice(0, equals) : token;
    const option = byToken.get(name);
    if (!option) {
      throw new CliUsageError(
        `unknown option ${name} for '${spec.usage.split(" ").slice(0, 2).join(" ")}' (try 'lc ${spec.name} --help')`,
        { command: spec.name }
      );
    }

    if (option.type === "boolean") {
      let value = true;
      if (equals >= 0) {
        const raw = token.slice(equals + 1).toLowerCase();
        if (raw === "true" || raw === "1") value = true;
        else if (raw === "false" || raw === "0") value = false;
        else throw new CliUsageError(`${name} takes true or false, got "${token.slice(equals + 1)}"`);
      }
      values[optionKey(option.name)] = value;
      if (option.name === "--json") json = value;
      continue;
    }

    let raw;
    if (equals >= 0) {
      raw = token.slice(equals + 1);
      if (!raw) throw new CliUsageError(`${name} needs a value`);
    } else {
      const consumed = consumeValue(token, option, argv, index);
      raw = consumed.raw;
      index = consumed.nextIndex;
    }
    values[optionKey(option.name)] = coerceValue(name, option, raw);
  }

  const maxPositionals = spec.positionals.length;
  if (positionals.length > maxPositionals) {
    throw new CliUsageError(
      `unexpected argument "${positionals[maxPositionals]}" for '${spec.usage.split(" ").slice(0, 2).join(" ")}'`,
      { command: spec.name }
    );
  }
  for (const [position, definition] of spec.positionals.entries()) {
    if (definition.required && positionals[position] === undefined) {
      throw new CliUsageError(`missing required argument "${definition.name}"`, { command: spec.name });
    }
  }

  return { values, positionals, help, json };
}

function optionLabel(option) {
  const flag = option.alias ? `${option.alias}, ${option.name}` : option.name;
  return option.valueName ? `${flag} <${option.valueName}>` : flag;
}

export function formatCommandHelp(spec) {
  const lines = [`Usage: ${spec.usage}`, ""];
  if (spec.summary) lines.push(spec.summary, "");
  if (spec.details) lines.push(...spec.details.split("\n"), "");
  if (spec.positionals.length > 0) {
    lines.push("Arguments:");
    for (const positional of spec.positionals) {
      lines.push(`  ${positional.name.padEnd(16)} ${positional.description || ""}`.trimEnd());
    }
    lines.push("");
  }
  if (spec.passthrough) {
    lines.push("Options are forwarded to benchmark-cli.mjs; run 'lc bench --help' for the full list.", "");
  }
  lines.push("Options:");
  const labels = spec.options.map(optionLabel);
  const width = Math.max(...labels.map(label => label.length), 12);
  spec.options.forEach((option, index) => {
    lines.push(`  ${labels[index].padEnd(width)}  ${option.description || ""}`.trimEnd());
  });
  return `${lines.join("\n")}\n`;
}
