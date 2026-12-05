import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CliUsageError,
  COMMAND_NAMES,
  COMMAND_SPECS,
  formatCommandHelp,
  parseCommandArgs,
  parseGlobalArgs,
} from "../cli/args.js";
import { run } from "../cli/index.js";
import { baseDeps } from "./helpers/cli-fixtures.mjs";

describe("CLI argument parsing", () => {
  it("splits global flags from the command", () => {
    assert.deepEqual(parseGlobalArgs(["--json", "doctor", "--install"]), {
      json: true,
      help: false,
      version: false,
      command: "doctor",
      rest: ["--install"],
    });
    assert.deepEqual(parseGlobalArgs(["-V"]), { json: false, help: false, version: true, command: null, rest: [] });
    assert.equal(parseGlobalArgs(["--help"]).help, true);
    assert.throws(() => parseGlobalArgs(["--nope", "doctor"]), CliUsageError);
  });

  it("parses positional URLs, boolean flags, numbers, and --opt=value", () => {
    const spec = COMMAND_SPECS.launch;
    const parsed = parseCommandArgs(
      ["https://example.com/path", "--headless", "--timeout", "12", "--region=DE", "--yes"],
      spec
    );
    assert.deepEqual(parsed.positionals, ["https://example.com/path"]);
    assert.equal(parsed.values.headless, true);
    assert.equal(parsed.values.timeout, 12);
    assert.equal(parsed.values.region, "DE");
    assert.equal(parsed.values.yes, true);
  });

  it("treats --help/-h as help and --json as a global accepted after the command", () => {
    assert.equal(parseCommandArgs(["--help"], COMMAND_SPECS.doctor).help, true);
    assert.equal(parseCommandArgs(["-h"], COMMAND_SPECS.doctor).help, true);
    assert.equal(parseCommandArgs(["--json"], COMMAND_SPECS.version).json, true);
  });

  it("rejects unknown flags, missing values, bad numbers, and extra positionals", () => {
    assert.throws(() => parseCommandArgs(["--bogus"], COMMAND_SPECS.doctor), /unknown option --bogus/);
    assert.throws(() => parseCommandArgs(["--proxy"], COMMAND_SPECS.launch), /needs a value/);
    assert.throws(() => parseCommandArgs(["--timeout", "soon"], COMMAND_SPECS.launch), /must be a number/);
    assert.throws(() => parseCommandArgs(["--timeout=-1"], COMMAND_SPECS.launch), /must be >= 0/);
    assert.throws(() => parseCommandArgs(["one", "two"], COMMAND_SPECS.launch), /unexpected argument/);
    assert.throws(() => parseCommandArgs(["--headless=maybe"], COMMAND_SPECS.launch), /takes true or false/);
  });

  it("renders help for every command and exits 0 through the dispatcher", async () => {
    for (const name of COMMAND_NAMES) {
      const help = formatCommandHelp(COMMAND_SPECS[name]);
      assert.match(help, new RegExp(`Usage: lc ${name}`));
      assert.match(help, /--help/);

      const { deps, out } = baseDeps();
      const code = await run([name, "--help"], deps);
      assert.equal(code, 0, `${name} --help should exit 0`);
      if (name !== "bench") assert.ok(out().length > 0, `${name} --help should print something`);
    }
  });

  it("rejects unknown commands and unknown flags with exit code 2 and stderr guidance", async () => {
    const first = baseDeps();
    assert.equal(await run(["frobnicate"], first.deps), 2);
    assert.match(first.err(), /unknown command "frobnicate"/);
    assert.match(first.err(), /lc --help/);

    const second = baseDeps();
    assert.equal(await run(["doctor", "--wat"], second.deps), 2);
    assert.match(second.err(), /unknown option --wat/);
    assert.match(second.err(), /lc doctor --help/);
    assert.equal(second.out(), "");
  });

  it("shows global help for `lc` with no command", async () => {
    const { deps, out } = baseDeps();
    assert.equal(await run([], deps), 0);
    assert.match(out(), /Usage:/);
    assert.match(out(), /launch/);
    assert.match(out(), /doctor/);
  });
});
