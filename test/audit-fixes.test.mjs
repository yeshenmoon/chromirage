import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MAX_EVAL_BYTES, createAgentSession } from "../packages/standard-chromium-local/agent.js";
import { sanitizeProfileName } from "../packages/standard-chromium-local/cli/launch.js";
import { runHello } from "../packages/standard-chromium-local/cli/hello.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("verify-install.mjs runs when invoked through a symlink path", () => {
  const dir = mkdtempSync(join(tmpdir(), "lc-audit-symlink-"));
  const link = join(dir, "repo");
  try {
    symlinkSync(REPO_ROOT, link);
    const res = spawnSync(process.execPath, [join(link, "scripts", "verify-install.mjs"), "--help"], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /usage: node scripts\/verify-install\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-cli.mjs runs when invoked through a symlink path", () => {
  const dir = mkdtempSync(join(tmpdir(), "lc-audit-symlink-"));
  const link = join(dir, "repo");
  try {
    symlinkSync(REPO_ROOT, link);
    const res = spawnSync(
      process.execPath,
      [join(link, "packages", "standard-chromium-local", "agent-cli.mjs"), "--help"],
      { encoding: "utf8" }
    );
    assert.equal(res.status, 0);
    assert.match(res.stdout, /local-chromium agent protocol/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lc hello resolves repo scripts/hello.mjs in a source checkout", async () => {
  let spawned = null;
  const code = await runHello({
    deps: {
      isSea: false,
      nodeExecutable: process.execPath,
      env: {},
      spawnInherit: async (bin, args) => {
        spawned = { bin, args };
        return { code: 0 };
      },
      stdout: { write() {} },
      stderr: { write() {} },
    },
  });
  assert.equal(code, 0);
  assert.ok(spawned, "expected lc hello to spawn scripts/hello.mjs instead of falling back to inline");
  assert.equal(spawned.args[0], join(REPO_ROOT, "scripts", "hello.mjs"));
  assert.equal(existsSync(spawned.args[0]), true);
});

test("sanitizeProfileName rejects path traversal and non-alphanumeric names", () => {
  for (const bad of [".", "..", "...", "---", "___", "../escape"]) {
    if (bad === "../escape") {
      // sanitized to "..-escape" which is safe and contains alphanumerics
      assert.equal(sanitizeProfileName(bad), "..-escape");
    } else {
      assert.throws(() => sanitizeProfileName(bad), /needs at least one letter or digit/);
    }
  }
  assert.equal(sanitizeProfileName("work-1"), "work-1");
});

test("createAgentSession honors injected env.LC_ALLOW_EVAL and truncates eval() by UTF-8 bytes", async () => {
  const fakePage = {
    url: () => "https://example.com/",
    evaluate: async () => "你".repeat(4000), // 12000 UTF-8 bytes (> MAX_EVAL_BYTES)
    isClosed: () => false,
    on: () => {},
  };
  const fakeLaunch = async () => ({
    newPage: async () => fakePage,
    close: async () => {},
  });

  const denied = createAgentSession({ launch: fakeLaunch, env: {} });
  const deniedRes = await denied.eval("() => 1");
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.error, "EVAL_DISABLED");

  const allowed = createAgentSession({ launch: fakeLaunch, env: { LC_ALLOW_EVAL: "1" } });
  const res = await allowed.eval("() => 'x'");
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(res.value, "utf8") <= MAX_EVAL_BYTES, "truncated eval result must fit MAX_EVAL_BYTES");
  assert.equal(res.value.includes("\uFFFD"), false, "truncated eval result must not contain replacement characters");
});

test("Python _attach.py and agent.py contain synced SSH and UTF-8 truncation fixes", () => {
  const attachPy = readFileSync(join(REPO_ROOT, "python", "src", "local_chromium", "_attach.py"), "utf8");
  assert.match(attachPy, /StrictHostKeyChecking=accept-new/);
  assert.match(attachPy, /IdentitiesOnly=yes/);
  assert.match(attachPy, /ssh-keygen -R/);

  const agentPy = readFileSync(join(REPO_ROOT, "python", "src", "local_chromium", "agent.py"), "utf8");
  assert.doesNotMatch(agentPy, /there is no control to click/);
  assert.match(agentPy, /encoded\[end\] & 0xC0/);
});
