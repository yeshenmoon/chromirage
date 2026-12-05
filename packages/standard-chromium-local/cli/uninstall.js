// `lc uninstall`: enumerate exactly what lc owns, and delete only those paths (never a parent
// cache directory). Dry-run is the default so a curious user cannot lose a profile by accident.

import { PINNED_CHROMIUM, PRODUCT } from "./paths.js";
import { VERSION } from "./version.js";

function joinPath(base, child) {
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${separator}${child}`;
}

function entry(deps, { id, label, path, kind, note = null, shared = false }) {
  return {
    id,
    label,
    path,
    kind,
    note,
    shared,
    exists: Boolean(path) && Boolean(deps.existsSync(path)),
    bytes: path ? deps.pathSize(path) : 0,
  };
}

/** Pure plan: no filesystem mutation, so `--dry-run` and tests are safe. */
export function buildUninstallPlan(deps, values = {}) {
  const entries = [];

  const executable = deps.isSea ? deps.execPath : deps.argv?.[1];
  if (executable) {
    entries.push(
      entry(deps, {
        id: "binary",
        label: deps.isSea ? "lc binary" : "lc npm entry",
        path: executable,
        kind: deps.isSea ? "binary" : "npm-entry",
        note: deps.isSea ? null : `remove the npm package with: npm uninstall -g ${PRODUCT.packageName}`,
      })
    );
  }

  if (deps.isSea && deps.libDir && deps.existsSync(deps.libDir)) {
    entries.push(
      entry(deps, {
        id: "runtime",
        label: "Playwright runtime",
        path: deps.libDir,
        kind: "runtime",
        note: "shipped next to the single executable for this lc version",
      })
    );
  }

  if (!values.keepBrowser) {
    const cacheRoot = deps.browserCacheDir();
    if (cacheRoot) {
      entries.push(
        entry(deps, {
          id: "chromium",
          label: `Chromium r${PINNED_CHROMIUM.revision}`,
          path: joinPath(cacheRoot, `${PINNED_CHROMIUM.name}-${PINNED_CHROMIUM.revision}`),
          kind: "browser-cache",
          shared: true,
          note: "shared with other Playwright installs; lc removes only this revision directory",
        })
      );
      entries.push(
        entry(deps, {
          id: "headless-shell",
          label: `Headless shell r${PINNED_CHROMIUM.headlessShell.revision}`,
          path: joinPath(cacheRoot, PINNED_CHROMIUM.headlessShell.directory),
          kind: "browser-cache",
          shared: true,
          note: "used by headless launches",
        })
      );
    }
  }

  if (!values.keepConfig) {
    entries.push(
      entry(deps, {
        id: "config",
        label: "config + profiles",
        path: deps.configDir(),
        kind: "config",
        note: "includes named browser profiles under profiles/",
      })
    );
  }

  return entries;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

function formatPlan(plan, { dryRun }) {
  const lines = [
    dryRun ? `lc ${VERSION}: would remove (dry run, nothing deleted)` : `lc ${VERSION}: removing`,
    "",
  ];
  const labelWidth = Math.max(...plan.map(item => item.label.length), 8);
  for (const item of plan) {
    const state = item.exists ? formatBytes(item.bytes) : "absent";
    lines.push(`  ${item.label.padEnd(labelWidth)}  ${item.path}  [${state}]`);
    if (item.note) lines.push(`  ${"".padEnd(labelWidth)}  note: ${item.note}`);
  }
  const total = plan.reduce((sum, item) => sum + item.bytes, 0);
  lines.push("", `  total: ${formatBytes(total)} across ${plan.length} path${plan.length === 1 ? "" : "s"}`);
  if (dryRun) {
    lines.push("", "  nothing was removed. Re-run with --yes to delete these paths.");
  }
  return `${lines.join("\n")}\n`;
}

export async function runUninstall({ values, json, deps }) {
  const dryRun = Boolean(values.dryRun) || !values.yes;
  const plan = buildUninstallPlan(deps, values);
  const payload = {
    schemaVersion: 1,
    dryRun,
    removed: false,
    paths: plan.map(item => ({
      id: item.id,
      label: item.label,
      path: item.path,
      exists: item.exists,
      bytes: item.bytes,
      shared: item.shared,
      note: item.note,
    })),
  };

  if (dryRun) {
    if (json) deps.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else deps.stdout.write(formatPlan(plan, { dryRun: true }));
    return 0;
  }

  const failures = [];
  for (const item of plan) {
    if (!item.exists) continue;
    try {
      await deps.removePath(item.path);
    } catch (error) {
      failures.push({ path: item.path, error: error.message });
    }
  }

  payload.removed = failures.length === 0;
  payload.failures = failures;
  if (json) deps.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else {
    if (failures.length === 0) deps.stdout.write(formatPlan(plan, { dryRun: false }));
    else {
      deps.stderr.write(`could not remove ${failures.length} path(s):\n`);
      for (const failure of failures) deps.stderr.write(`  ${failure.path}: ${failure.error}\n`);
    }
  }
  if (failures.length === 0) deps.stdout.write("Removed. The pinned browser can be re-downloaded with `lc install-browser`.\n");
  return failures.length === 0 ? 0 : 1;
}
