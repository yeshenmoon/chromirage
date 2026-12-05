// Shared, dependency-free probes used by the bootstrap and the install verifier.
//
// Everything here is deliberately synchronous except `probeBrowserState` (it imports Playwright so the
// executable path comes from Playwright itself, not from a hand-maintained table). Tests inject fakes at
// the orchestration layer; the layout fixtures use real temporary directories and the real `fs`.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative } from "node:path";

export const MIN_NODE_MAJOR = 20;
export const RECOMMENDED_NODE = "22.12";
export const CORE_PACKAGE_DIR = "packages/standard-chromium-local";
export const CORE_PACKAGE_JSON = `${CORE_PACKAGE_DIR}/package.json`;
export const MIN_NODE_URL = "https://nodejs.org/en/download";

export const defaultFs = {
  existsSync,
  readFileSync,
};

export function readJsonFile(file, fs = defaultFs) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function relativeFromRoot(rootDir, target) {
  if (!target) return "";
  const rel = isAbsolute(target) ? relative(rootDir, target) : target;
  return rel.split("\\").join("/") || ".";
}

export function parseNodeVersion(raw) {
  const match = String(raw ?? "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function nodeFixMessage(raw) {
  return `Node.js ${raw || "(unknown)"} is too old; need Node.js >= ${MIN_NODE_MAJOR} (${RECOMMENDED_NODE}+ recommended). `
    + `Fix: install Node.js 22 LTS from ${MIN_NODE_URL}, or run "nvm install 22 && nvm use 22", then re-run the installer.`;
}

export function checkNodeVersion(raw = process.version, minMajor = MIN_NODE_MAJOR) {
  const parsed = parseNodeVersion(raw);
  if (!parsed) {
    return { ok: false, raw: String(raw), version: String(raw), fix: nodeFixMessage(raw), detail: nodeFixMessage(raw) };
  }
  const version = `v${parsed.major}.${parsed.minor}.${parsed.patch}`;
  if (parsed.major < minMajor) {
    const fix = nodeFixMessage(version);
    return { ok: false, raw: String(raw), version, fix, detail: fix };
  }
  return { ok: true, raw: String(raw), version, detail: `${version} (>= ${minMajor})` };
}

export function probeNodeState() {
  return checkNodeVersion(process.version);
}

function workspaceList(workspaces) {
  if (Array.isArray(workspaces)) return workspaces;
  if (workspaces && Array.isArray(workspaces.packages)) return workspaces.packages;
  return [];
}

function binNames(bin) {
  if (!bin) return [];
  if (typeof bin === "string") return [bin];
  if (typeof bin === "object") return Object.keys(bin);
  return [];
}

/**
 * Decide whether this tree installs at the root or with `npm --prefix`.
 *
 * The packaging branch is adding a root `package.json` with `bin`/`workspaces`; without this check the
 * bootstrap would keep running `npm --prefix packages/...` and leave the root install half-done. Root
 * install wins only when the root manifest actually declares a bin or workspaces, so the two branches
 * compose instead of fighting.
 */
export function detectLayout(rootDir, fs = defaultFs) {
  const rootPackageJsonPath = join(rootDir, "package.json");
  const rootPkg = fs.existsSync(rootPackageJsonPath) ? readJsonFile(rootPackageJsonPath, fs) : null;
  const bins = binNames(rootPkg?.bin);
  const workspaces = workspaceList(rootPkg?.workspaces);
  const hasBin = bins.length > 0;
  const hasWorkspaces = workspaces.length > 0;
  const mode = hasBin || hasWorkspaces ? "root" : "prefix";

  const npmArgs = mode === "root"
    ? ["install", "--no-audit", "--no-fund"]
    : ["--prefix", CORE_PACKAGE_DIR, "install", "--no-audit", "--no-fund"];

  return {
    rootDir,
    mode,
    rootPackageJsonPath,
    hasRootPackageJson: Boolean(rootPkg),
    hasBin,
    hasWorkspaces,
    binNames: bins,
    workspaceGlobs: workspaces,
    packageDir: join(rootDir, CORE_PACKAGE_DIR),
    packageJsonPath: join(rootDir, CORE_PACKAGE_DIR, "package.json"),
    npmArgs,
    npmCommand: mode === "root"
      ? "npm install"
      : `npm --prefix ${CORE_PACKAGE_DIR} install`,
    installKind: mode === "root" ? "root npm install" : "npm --prefix core package install",
  };
}

/**
 * Prefer a real `lc`/`chromium-local` binary when the packaging branch has installed one; otherwise the
 * shipped zero-dependency entry point. Both are valid "first command" targets for AGENTS.md.
 */
export function resolveFirstCommand(layout, fs = defaultFs) {
  const names = ["lc", "chromium-local"];
  const suffixes = process.platform === "win32" ? [".cmd", ".exe", ""] : [""];
  const binDirs = [
    join(layout.rootDir, "node_modules", ".bin"),
    join(layout.packageDir, "node_modules", ".bin"),
  ];
  for (const dir of binDirs) {
    for (const name of names) {
      for (const suffix of suffixes) {
        const candidate = join(dir, `${name}${suffix}`);
        if (fs.existsSync(candidate)) {
          const rel = relativeFromRoot(layout.rootDir, candidate);
          return rel.startsWith(".") || rel.startsWith("/") ? rel : `./${rel}`;
        }
      }
    }
  }
  return "node scripts/hello.mjs";
}

export function findPlaywrightDir(layout, fs = defaultFs) {
  const candidates = [
    join(layout.packageDir, "node_modules", "playwright"),
    join(layout.rootDir, "node_modules", "playwright"),
  ];
  return candidates.find(dir => fs.existsSync(join(dir, "package.json"))) || null;
}

export function readPlaywrightBrowsers(pwDir, fs = defaultFs) {
  const candidates = [
    join(pwDir, "..", "playwright-core", "browsers.json"),
    join(pwDir, "browsers.json"),
  ];
  for (const file of candidates) {
    const data = fs.existsSync(file) ? readJsonFile(file, fs) : null;
    if (data && Array.isArray(data.browsers)) return data.browsers;
  }
  return null;
}

export function probeDepsState(layout, fs = defaultFs) {
  const declared = readJsonFile(layout.packageJsonPath, fs);
  if (!declared) {
    return {
      ok: false,
      version: null,
      pin: null,
      detail: `missing ${relativeFromRoot(layout.rootDir, layout.packageJsonPath)}; not a Local Chromium checkout?`,
    };
  }
  const pin = declared.dependencies?.playwright || null;
  const pwDir = findPlaywrightDir(layout, fs);
  if (!pwDir) {
    return { ok: false, version: null, pin, detail: "playwright is not installed" };
  }
  const installed = readJsonFile(join(pwDir, "package.json"), fs);
  const version = installed?.version || null;
  if (!version) {
    return { ok: false, version: null, pin, detail: "playwright package.json is unreadable" };
  }
  if (pin && version !== pin) {
    return {
      ok: false,
      version,
      pin,
      detail: `playwright ${version} does not match pinned ${pin}; reinstall dependencies`,
    };
  }
  return { ok: true, version, pin, detail: `playwright ${version}${pin ? ` (pinned ${pin})` : ""}` };
}

export function browserInstallCommand(layout, pwDir) {
  if (!pwDir) {
    return `${layout.npmCommand} && node ${CORE_PACKAGE_DIR}/node_modules/playwright/cli.js install chromium`;
  }
  return `node ${relativeFromRoot(layout.rootDir, join(pwDir, "cli.js"))} install chromium`;
}

/**
 * Resolve the Chromium executable through the installed Playwright, then compare its revision with the
 * revision Playwright 1.65.1 pins in playwright-core/browsers.json. A stale browser from a different
 * Playwright version is reported instead of silently launching the wrong build.
 */
export async function probeBrowserState(layout, fs = defaultFs) {
  const pwDir = findPlaywrightDir(layout, fs);
  if (!pwDir) {
    return {
      ok: false,
      executablePath: null,
      revision: null,
      expectedRevision: null,
      browserVersion: null,
      pwDir: null,
      installCommand: browserInstallCommand(layout, null),
      detail: "playwright is not installed, so Chromium cannot be resolved",
    };
  }
  const browsers = readPlaywrightBrowsers(pwDir, fs);
  const entry = browsers?.find(item => item.name === "chromium") || null;
  const expectedRevision = entry?.revision || null;
  const browserVersion = entry?.browserVersion || null;

  let executablePath = null;
  try {
    // Playwright is CommonJS: `import()` exposes it under `default` depending on the Node version, while
    // createRequire always gives the real module object.
    const requireFromPlaywright = createRequire(join(pwDir, "package.json"));
    const playwright = requireFromPlaywright("playwright");
    executablePath = playwright.chromium.executablePath();
  } catch (error) {
    return {
      ok: false,
      executablePath: null,
      revision: null,
      expectedRevision,
      browserVersion,
      pwDir,
      installCommand: browserInstallCommand(layout, pwDir),
      detail: `cannot resolve the Chromium executable: ${error.message}`,
    };
  }

  const revisionMatch = String(executablePath).match(/chromium-(\d+)/);
  const revision = revisionMatch ? revisionMatch[1] : null;
  const exists = fs.existsSync(executablePath);
  const revisionMatches = !expectedRevision || revision === expectedRevision;
  const ok = exists && revisionMatches;
  let detail;
  if (!exists) {
    detail = `Chromium is not installed at ${executablePath}`;
  } else if (!revisionMatches) {
    detail = `Chromium revision ${revision} does not match Playwright's pinned ${expectedRevision}`;
  } else {
    detail = `Chromium ${revision}${browserVersion ? ` (${browserVersion})` : ""}`;
  }
  return {
    ok,
    executablePath,
    revision,
    expectedRevision,
    browserVersion,
    pwDir,
    installCommand: browserInstallCommand(layout, pwDir),
    detail,
  };
}
