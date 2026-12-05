import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { normalizeUrl } from "../cli/launch.js";
import { run } from "../cli/index.js";
import { baseDeps } from "./helpers/cli-fixtures.mjs";

describe("lc bench passthrough", () => {
  it("forwards every argument to benchmark-cli.mjs and returns its exit code", async () => {
    let captured = null;
    const { deps } = baseDeps({
      isSea: false,
      env: { LC_ALLOW_HEADFUL: "1" },
      benchCliPath: () => "/repo/packages/standard-chromium-local/benchmark-cli.mjs",
      existsSync: path => path.endsWith("benchmark-cli.mjs"),
      spawnInherit: async (file, args, options) => {
        captured = { file, args, options };
        return { code: 7 };
      },
    });
    const code = await run(["bench", "--mode", "stock", "--rounds", "3", "--vendor", "cloudflare,akamai", "--headful"], deps);
    assert.equal(code, 7);
    assert.equal(captured.file, deps.nodeExecutable);
    assert.deepEqual(captured.args, [
      "/repo/packages/standard-chromium-local/benchmark-cli.mjs",
      "--mode",
      "stock",
      "--rounds",
      "3",
      "--vendor",
      "cloudflare,akamai",
      "--headful",
    ]);
  });

  it("forwards --help instead of swallowing it", async () => {
    let args = null;
    const { deps } = baseDeps({
      isSea: false,
      existsSync: () => true,
      benchCliPath: () => "/repo/benchmark-cli.mjs",
      spawnInherit: async (_file, forwarded) => {
        args = forwarded;
        return { code: 0 };
      },
    });
    assert.equal(await run(["bench", "--help"], deps), 0);
    assert.deepEqual(args, ["/repo/benchmark-cli.mjs", "--help"]);
  });

  it("runs the benchmark in-process for the single executable, which has no Node to spawn", async () => {
    let received = null;
    const { deps } = baseDeps({
      isSea: true,
      loadBench: async () => ({
        main: async argv => {
          received = argv;
          return 3;
        },
      }),
    });
    assert.equal(await run(["bench", "--rounds", "2"], deps), 3);
    assert.deepEqual(received, ["--rounds", "2"]);
  });

  it("errors clearly when the benchmark file is missing from an npm install", async () => {
    const { deps, err } = baseDeps({
      isSea: false,
      existsSync: () => false,
      benchCliPath: () => "/missing/benchmark-cli.mjs",
    });
    assert.equal(await run(["bench"], deps), 1);
    assert.match(err(), /benchmark CLI not found/);
    assert.match(err(), /reinstall/);
  });
});

describe("URL normalization", () => {
  it("keeps explicit schemes and upgrades bare hosts", () => {
    assert.equal(normalizeUrl("about:blank"), "about:blank");
    assert.equal(normalizeUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
    assert.equal(normalizeUrl("example.com"), "https://example.com");
    assert.equal(normalizeUrl("sub.example.co.uk/path"), "https://sub.example.co.uk/path");
    assert.equal(normalizeUrl(""), "about:blank");
  });

  it("rejects strings that cannot be a URL with a usage exit code", () => {
    assert.throws(() => normalizeUrl("not a url"), /does not look like a URL/);
    try {
      normalizeUrl("not a url");
    } catch (error) {
      assert.equal(error.exitCode, 2);
    }
  });
});
