import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { COMMAND_NAMES } from "../cli/args.js";
import { run } from "../cli/index.js";
import { baseDeps } from "./helpers/cli-fixtures.mjs";

describe("unified lc command surface", () => {
  it("exposes the merged commands on one binary", () => {
    for (const name of ["launch", "bench", "doctor", "install-browser", "uninstall", "version", "agent", "capabilities", "connect", "hello"]) {
      assert.ok(COMMAND_NAMES.includes(name), `missing lc ${name}`);
    }
  });

  it("lc capabilities --json prints the agent manifest", async () => {
    const { deps, out, err } = baseDeps();
    assert.equal(await run(["capabilities", "--json"], deps), 0);
    assert.equal(err(), "");
    const manifest = JSON.parse(out());
    assert.equal(manifest.protocol, 1);
    assert.equal(manifest.headlessOnly, true);
    assert.ok(manifest.commands.open);
    assert.ok(Array.isArray(manifest.blockedTargets));
  });

  it("lc agent --help states the stdout/stderr contract", async () => {
    const { deps, out } = baseDeps();
    assert.equal(await run(["agent", "--help"], deps), 0);
    assert.match(out(), /stdout carries responses only/);
    assert.match(out(), /stack trace is never/);
  });

  it("lc connect requires exactly one of --cdp / --vm", async () => {
    const neither = baseDeps();
    assert.equal(await run(["connect"], neither.deps), 2);
    assert.match(neither.err(), /exactly one of --cdp|--vm/);

    const both = baseDeps();
    assert.equal(await run(["connect", "--cdp", "http://127.0.0.1:1", "--vm", "me@host"], both.deps), 2);
    assert.match(both.err(), /exactly one of --cdp|--vm/);
  });

  it("lc connect --vm accepts --remote-port and validates it", async () => {
    const help = baseDeps();
    assert.equal(await run(["connect", "--help"], help.deps), 0);
    assert.match(help.out(), /--remote-port/);

    const bad = baseDeps();
    assert.equal(await run(["connect", "--vm", "me@host", "--remote-port", "0"], bad.deps), 2);
    assert.match(bad.err(), /--remote-port must be an integer between 1 and 65535/);

    const cdp = baseDeps();
    assert.equal(await run(["connect", "--cdp", "http://127.0.0.1:1", "--remote-port", "9333"], cdp.deps), 2);
    assert.match(cdp.err(), /--remote-port only applies with --vm/);
  });
});
