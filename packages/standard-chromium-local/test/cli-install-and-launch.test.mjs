import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveInstallConsent } from "../cli/browser.js";
import { run } from "../cli/index.js";
import { baseDeps, browserStatus, fakeCore, probeQueue } from "./helpers/cli-fixtures.mjs";

describe("Chromium provisioning and the consent gate", () => {
  it("auto-installs on first launch when LC_AUTO_INSTALL is unset, even non-interactively", async () => {
    let installs = 0;
    let downloads = 0;
    const { deps, err } = baseDeps({
      isTTY: false,
      env: {},
      probeBrowser: probeQueue(browserStatus({ ready: false }), browserStatus({ ready: true })),
      checkDownloadHost: async () => {
        downloads += 1;
        return { ok: true, status: 200 };
      },
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["launch", "about:blank", "--headless"], deps);
    assert.equal(code, 0);
    assert.equal(downloads, 1);
    assert.equal(installs, 1);
    assert.match(err(), /pinned Chromium r1255 .* downloading/);
  });

  it("--no-install refuses with a fix command and performs no download at all", async () => {
    let installs = 0;
    let downloads = 0;
    const { deps, err } = baseDeps({
      probeBrowser: async () => browserStatus({ ready: false }),
      checkDownloadHost: async () => {
        downloads += 1;
        return { ok: true, status: 200 };
      },
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["launch", "about:blank", "--headless", "--no-install"], deps);
    assert.equal(code, 1);
    assert.equal(installs, 0);
    assert.equal(downloads, 0);
    assert.match(err(), /download disabled by --no-install/);
    assert.match(err(), /lc install-browser/);
  });

  it("respects LC_AUTO_INSTALL=0", async () => {
    let installs = 0;
    const { deps, err } = baseDeps({
      env: { LC_AUTO_INSTALL: "0" },
      probeBrowser: async () => browserStatus({ ready: false }),
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["launch", "about:blank", "--headless"], deps);
    assert.equal(code, 1);
    assert.equal(installs, 0);
    assert.match(err(), /download disabled by LC_AUTO_INSTALL/);
  });

  it("fails cleanly when the download host is unreachable, without attempting the install", async () => {
    let installs = 0;
    const { deps, err } = baseDeps({
      probeBrowser: async () => browserStatus({ ready: false }),
      checkDownloadHost: async () => ({ ok: false, error: "getaddrinfo ENOTFOUND cdn.playwright.dev" }),
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["launch", "about:blank", "--headless"], deps);
    assert.equal(code, 1);
    assert.equal(installs, 0);
    assert.match(err(), /Cannot reach cdn\.playwright\.dev/);
    assert.match(err(), /HTTPS_PROXY/);
  });

  it("install-browser is a no-op when the pinned browser is already present", async () => {
    let installs = 0;
    const { deps, out } = baseDeps({
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["install-browser"], deps);
    assert.equal(code, 0);
    assert.equal(installs, 0);
    assert.match(out(), /already installed/);
  });

  it("install-browser --force re-downloads, and --json is stable", async () => {
    let installs = 0;
    const { deps, out } = baseDeps({
      probeBrowser: probeQueue(browserStatus({ ready: true }), browserStatus({ ready: true })),
      installChromiumImpl: async () => {
        installs += 1;
      },
    });
    const code = await run(["install-browser", "--force", "--json"], deps);
    assert.equal(code, 0);
    assert.equal(installs, 1);
    const payload = JSON.parse(out());
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.ok, true);
    assert.equal(payload.installed, true);
    assert.equal(payload.chromium.revision, "1255");
    assert.equal(payload.chromium.version, "159.0.8154.6");
  });

  it("refuses to silently 'repair' a Playwright revision mismatch on launch", async () => {
    const { deps, err } = baseDeps({
      probeBrowser: async () =>
        browserStatus({
          ready: false,
          present: false,
          reason: "revision-mismatch",
          revision: "1300",
          revisionMatches: false,
          fix: "reinstall standard-chromium-local@1.3.0",
        }),
    });
    const code = await run(["launch", "about:blank", "--headless"], deps);
    assert.equal(code, 1);
    assert.match(err(), /revision mismatch/i);
    assert.match(err(), /1\.3\.0/);
  });

  it("keeps the consent precedence documented: --no-install beats --yes and env", () => {
    assert.deepEqual(resolveInstallConsent({ noInstall: true, yes: true }, { LC_AUTO_INSTALL: "1" }), {
      allowed: false,
      source: "--no-install",
    });
    assert.equal(resolveInstallConsent({ yes: true }, { LC_AUTO_INSTALL: "0" }).allowed, true);
    assert.equal(resolveInstallConsent({}, {}).allowed, true);
    assert.equal(resolveInstallConsent({}, { LC_AUTO_INSTALL: "0" }).allowed, false);
    assert.equal(resolveInstallConsent({}, { LC_AUTO_INSTALL: "1" }).allowed, true);
  });
});

describe("lc launch", () => {
  it("opens the URL headlessly, prints the title, and closes the browser", async () => {
    const fake = fakeCore({ title: "Blank" });
    const { deps, out } = baseDeps({ loadCore: async () => fake.core });
    const code = await run(["launch", "about:blank", "--headless"], deps);
    assert.equal(code, 0);
    assert.equal(fake.calls.goto.url, "about:blank");
    assert.equal(fake.calls.goto.options.waitUntil, "domcontentloaded");
    assert.equal(fake.calls.browserClosed, true);
    assert.match(out(), /opened about:blank/);
    assert.match(out(), /title: Blank/);
  });

  it("normalizes bare hosts and forwards proxy/region/stealth flags", async () => {
    const fake = fakeCore();
    const { deps } = baseDeps({ loadCore: async () => fake.core });
    const code = await run(
      ["launch", "example.com", "--headless", "--proxy", "socks5://127.0.0.1:9050", "--region", "DE", "--stealth"],
      deps
    );
    assert.equal(code, 0);
    assert.equal(fake.calls.goto.url, "https://example.com");
    assert.equal(fake.calls.launch.proxy, "socks5://127.0.0.1:9050");
    assert.equal(fake.calls.launch.region, "DE");
    assert.equal(fake.calls.launch.stealth, true);
    assert.equal(fake.calls.launch.headless, true);
  });

  it("uses a named persistent profile under the config dir", async () => {
    const fake = fakeCore();
    const created = [];
    const { deps } = baseDeps({
      loadCore: async () => fake.core,
      ensureDir: dir => created.push(dir),
    });
    const code = await run(["launch", "https://example.com", "--headless", "--profile-name", "Shop Account"], deps);
    assert.equal(code, 0);
    assert.deepEqual(created, ["/Users/test/Library/Application Support/local-chromium/profiles/Shop-Account"]);
    assert.equal(fake.calls.persistent.userDataDir, created[0]);
    assert.equal(fake.calls.launch, undefined);
  });

  it("emits JSON for headless launches", async () => {
    const fake = fakeCore({ title: "JSON" });
    const { deps, out } = baseDeps({ loadCore: async () => fake.core });
    const code = await run(["launch", "about:blank", "--headless", "--json"], deps);
    assert.equal(code, 0);
    const payload = JSON.parse(out());
    assert.equal(payload.ok, true);
    assert.equal(payload.title, "JSON");
    assert.equal(payload.headless, true);
    assert.equal(payload.chromium.revision, "1255");
  });
});
