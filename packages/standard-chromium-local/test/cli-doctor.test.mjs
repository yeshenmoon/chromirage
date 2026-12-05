import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { run } from "../cli/index.js";
import { baseDeps, browserStatus, probeQueue } from "./helpers/cli-fixtures.mjs";

describe("lc doctor", () => {
  it("FAILs with an actionable fix when the pinned Chromium is missing", async () => {
    let downloadChecks = 0;
    const { deps, out } = baseDeps({
      probeBrowser: async () => browserStatus({ ready: false }),
      checkDownloadHost: async () => {
        downloadChecks += 1;
        return { ok: true, status: 200 };
      },
    });
    const code = await run(["doctor"], deps);
    assert.equal(code, 1);
    assert.equal(downloadChecks, 1, "doctor should probe the download host when the browser is missing");
    assert.match(out(), /browser\s+FAIL/);
    assert.match(out(), /lc install-browser/);
    assert.match(out(), /1 check failed/);
  });

  it("PASSes when the pinned browser is present, without probing the download host", async () => {
    let downloadChecks = 0;
    const { deps, out } = baseDeps({
      checkDownloadHost: async () => {
        downloadChecks += 1;
        return { ok: true, status: 200 };
      },
    });
    const code = await run(["doctor"], deps);
    assert.equal(code, 0);
    assert.equal(downloadChecks, 0);
    assert.match(out(), /Chromium 159\.0\.8154\.6 \(r1255\)/);
    assert.match(out(), /All checks passed/);
  });

  it("emits stable, valid JSON with the documented schema", async () => {
    const { deps, out } = baseDeps({ probeBrowser: async () => browserStatus({ ready: false }) });
    const code = await run(["--json", "doctor"], deps);
    assert.equal(code, 1);
    const report = JSON.parse(out());
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.ok, false);
    assert.equal(report.product, "local-chromium");
    assert.equal(report.version, "1.3.0");
    assert.equal(report.target, "darwin-arm64");
    assert.equal(report.runtime.kind, "single-executable");
    assert.deepEqual(report.pinnedChromium, { revision: "1255", version: "159.0.8154.6", playwright: "1.65.1" });
    assert.deepEqual(Object.keys(report.paths), ["executable", "runtimeKind", "libDir", "browserCache", "configDir", "profilesDir"]);
    assert.deepEqual(
      report.checks.map(item => item.id),
      ["runtime", "platform", "browser", "browser-cache", "download-host", "proxy", "config", "install"]
    );
    const browser = report.checks.find(item => item.id === "browser");
    assert.equal(browser.status, "fail");
    assert.equal(browser.fix, "lc install-browser");
    assert.ok(report.checks.every(item => ["pass", "fail", "warn", "skip"].includes(item.status)));
  });

  it("FAILs on an unsupported platform instead of crashing", async () => {
    const { deps, out } = baseDeps({
      platform: "freebsd",
      arch: "x64",
      target: null,
      probeBrowser: async () => browserStatus({ ready: false }),
    });
    const code = await run(["doctor"], deps);
    assert.equal(code, 1);
    assert.match(out(), /platform\s+FAIL/);
    assert.match(out(), /darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64/);
  });

  it("reports an unreachable proxy as FAIL and never uses the network", async () => {
    const { deps, out } = baseDeps({
      env: { HTTPS_PROXY: "http://127.0.0.1:9" },
      probeProxy: async proxy => ({ ok: false, error: `ECONNREFUSED ${proxy}` }),
    });
    const code = await run(["doctor"], deps);
    assert.equal(code, 1);
    assert.match(out(), /proxy\s+FAIL/);
    assert.match(out(), /ECONNREFUSED/);
  });

  it("--install repairs a missing browser before reporting", async () => {
    let installs = 0;
    const { deps, out } = baseDeps({
      probeBrowser: probeQueue(browserStatus({ ready: false }), browserStatus({ ready: true })),
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["doctor", "--install"], deps);
    assert.equal(code, 0);
    assert.equal(installs, 1);
    assert.match(out(), /All checks passed/);
  });

  it("honours --no-install on doctor --install and reports the error row", async () => {
    let installs = 0;
    const { deps, out } = baseDeps({
      probeBrowser: async () => browserStatus({ ready: false }),
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["doctor", "--install", "--no-install"], deps);
    assert.equal(code, 1);
    assert.equal(installs, 0);
    assert.match(out(), /install\s+FAIL/);
    assert.match(out(), /lc install-browser/);
  });
});
