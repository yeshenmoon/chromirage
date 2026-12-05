// `lc install-browser`: explicit provisioning, idempotent by default.

import { ensureBrowser, statusSummary } from "./browser.js";
import { PINNED_CHROMIUM } from "./paths.js";

export async function runInstallBrowser({ values, json, deps }) {
  const before = await deps.probeBrowser();
  if (before.ready && !values.force) {
    if (json) {
      deps.stdout.write(
        `${JSON.stringify({
          schemaVersion: 1,
          ok: true,
          installed: false,
          alreadyPresent: true,
          chromium: {
            revision: PINNED_CHROMIUM.revision,
            version: PINNED_CHROMIUM.version,
            executable: before.executablePath,
            cacheDir: before.cacheDir,
          },
        })}\n`
      );
    } else {
      deps.stdout.write(`Chromium ${PINNED_CHROMIUM.version} (r${PINNED_CHROMIUM.revision}) is already installed.\n`);
      deps.stdout.write(`  ${before.executablePath}\n`);
    }
    return 0;
  }

  const after = await ensureBrowser(deps, {
    values,
    force: Boolean(values.force),
    purpose: "install-browser",
    repair: true,
  });

  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        schemaVersion: 1,
        ok: true,
        installed: true,
        alreadyPresent: false,
        chromium: {
          revision: PINNED_CHROMIUM.revision,
          version: PINNED_CHROMIUM.version,
          executable: after.executablePath,
          cacheDir: after.cacheDir,
        },
      })}\n`
    );
  } else {
    deps.stdout.write(`Installed and verified: ${statusSummary(after)}\n`);
    if (after.cacheDir) deps.stdout.write(`  cache: ${after.cacheDir}\n`);
  }
  return 0;
}
