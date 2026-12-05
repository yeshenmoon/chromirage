import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PINNED_CHROMIUM,
  TARGETS,
  TARGET_IDS,
  UnsupportedTargetError,
  artifactName,
  browserCacheRoot,
  candidateLibDirs,
  configRoot,
  findLibDir,
  normalizeArch,
  resolveTarget,
  tryResolveTarget,
  versionPayload,
} from "../cli/paths.js";

describe("CLI platform and artifact mapping", () => {
  it("maps all five supported platform/arch pairs", () => {
    const expected = [
      ["darwin", "arm64", "darwin-arm64"],
      ["darwin", "x64", "darwin-x64"],
      ["linux", "x64", "linux-x64"],
      ["linux", "arm64", "linux-arm64"],
      ["win32", "x64", "win32-x64"],
    ];
    for (const [platform, arch, id] of expected) {
      assert.equal(resolveTarget(platform, arch).id, id);
      assert.ok(TARGET_IDS.includes(id));
    }
    assert.deepEqual([...TARGET_IDS].sort(), expected.map(item => item[2]).sort());
    assert.equal(normalizeArch("amd64"), "x64");
    assert.equal(normalizeArch("aarch64"), "arm64");
    assert.equal(resolveTarget("linux", "amd64").id, "linux-x64");
  });

  it("rejects unsupported targets with the supported list", () => {
    assert.throws(() => resolveTarget("freebsd", "x64"), UnsupportedTargetError);
    assert.throws(() => resolveTarget("darwin", "ia32"), /unsupported platform darwin\/ia32/);
    assert.equal(tryResolveTarget("freebsd", "x64"), null);
  });

  it("builds stable artifact names for every kind and target", () => {
    assert.equal(artifactName("1.3.0", "darwin-arm64", "binary"), "lc-1.3.0-darwin-arm64");
    assert.equal(artifactName("1.3.0", "darwin-x64", "tarball"), "lc-1.3.0-darwin-x64.tar.gz");
    assert.equal(artifactName("1.3.0", "linux-arm64", "tarball"), "lc-1.3.0-linux-arm64.tar.gz");
    assert.equal(artifactName("1.3.0", "linux-x64", "deb"), "lc_1.3.0_amd64.deb");
    assert.equal(artifactName("1.3.0", "linux-arm64", "deb"), "lc_1.3.0_arm64.deb");
    assert.equal(artifactName("1.3.0", "darwin-arm64", "pkg"), "LocalChromium-1.3.0-darwin-arm64.pkg");
    assert.equal(artifactName("1.3.0", "win32-x64", "zip"), "lc-1.3.0-win32-x64.zip");
    assert.equal(artifactName("1.3.0", "win32-x64", "binary"), "lc-1.3.0-win32-x64.exe");
    assert.equal(artifactName("1.3.0", "darwin-arm64", "bundle"), "lc-1.3.0.cjs");
    assert.throws(() => artifactName("1.3.0", "nope", "zip"), UnsupportedTargetError);
  });

  it("resolves the per-user browser cache, respecting PLAYWRIGHT_BROWSERS_PATH", () => {
    assert.equal(
      browserCacheRoot({ platform: "darwin", env: {}, homedir: "/Users/test" }),
      "/Users/test/Library/Caches/ms-playwright"
    );
    assert.equal(browserCacheRoot({ platform: "linux", env: {}, homedir: "/home/test" }), "/home/test/.cache/ms-playwright");
    assert.equal(browserCacheRoot({ platform: "linux", env: { XDG_CACHE_HOME: "/x" }, homedir: "/home/test" }), "/x/ms-playwright");
    assert.equal(
      browserCacheRoot({ platform: "win32", env: {}, homedir: "C:\\Users\\test" }),
      "C:\\Users\\test\\AppData\\Local\\ms-playwright"
    );
    assert.equal(browserCacheRoot({ platform: "darwin", env: { PLAYWRIGHT_BROWSERS_PATH: "/shared" }, homedir: "/Users/test" }), "/shared");
    assert.equal(browserCacheRoot({ platform: "darwin", env: { PLAYWRIGHT_BROWSERS_PATH: "0" }, homedir: "/Users/test" }), null);
  });

  it("resolves the config directory and profiles with LC_CONFIG_DIR override", () => {
    assert.equal(
      configRoot({ platform: "darwin", env: {}, homedir: "/Users/test" }),
      "/Users/test/Library/Application Support/local-chromium"
    );
    assert.equal(configRoot({ platform: "linux", env: {}, homedir: "/home/test" }), "/home/test/.config/local-chromium");
    assert.equal(configRoot({ platform: "linux", env: { LC_CONFIG_DIR: "/custom" }, homedir: "/home/test" }), "/custom");
  });

  it("finds the runtime lib dir next to an installed single-file binary", () => {
    const candidates = candidateLibDirs({
      execPath: "/opt/lc/bin/lc",
      isSea: true,
      env: {},
    });
    assert.ok(candidates.includes("/opt/lc/bin/../lib/lc"));
    const found = findLibDir({
      existsSync: path => path === "/opt/lc/bin/../lib/lc/node_modules/playwright/package.json",
      candidates,
    });
    assert.equal(found, "/opt/lc/bin/../lib/lc");
    assert.equal(findLibDir({ existsSync: () => false, candidates }), null);

    const envOverride = candidateLibDirs({ execPath: "/x/lc", isSea: true, env: { LC_LIB_DIR: "/runtime/lib" } });
    assert.equal(envOverride[0], "/runtime/lib");
  });

  it("exposes a stable version payload and the pinned revision", () => {
    assert.equal(PINNED_CHROMIUM.revision, "1255");
    assert.equal(PINNED_CHROMIUM.version, "159.0.8154.6");
    const payload = versionPayload({
      version: "1.3.0",
      nodeVersion: "v22.14.0",
      isSea: true,
      target: TARGETS["darwin-arm64"],
      playwrightVersion: "1.65.1",
    });
    assert.deepEqual(payload, {
      schemaVersion: 1,
      product: "local-chromium",
      command: "lc",
      version: "1.3.0",
      runtime: { kind: "single-executable", node: "v22.14.0" },
      target: "darwin-arm64",
      playwright: "1.65.1",
      chromium: { revision: "1255", version: "159.0.8154.6" },
    });
  });
});
