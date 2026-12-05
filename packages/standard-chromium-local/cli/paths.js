// Platform/architecture resolution and the on-disk locations lc owns.
// Kept free of Node runtime imports that a unit test cannot fake (homedir/env are injected).

export const PRODUCT = Object.freeze({
  name: "local-chromium",
  command: "lc",
  alias: "chromium-local",
  packageName: "standard-chromium-local",
});

// One place to change the browser the whole product runs. `cli/browser.js` verifies the
// executable Playwright resolves actually reports this version, so a Playwright bump cannot
// silently move users to a different Chromium.
export const PINNED_CHROMIUM = Object.freeze({
  name: "chromium",
  revision: "1255",
  version: "159.0.8154.6",
  headlessShell: Object.freeze({
    name: "chromium-headless-shell",
    revision: "1255",
    version: "159.0.8154.6",
    directory: "chromium_headless_shell-1255",
  }),
  playwright: "1.65.1",
});

export const TARGETS = Object.freeze({
  "darwin-arm64": Object.freeze({
    id: "darwin-arm64",
    platform: "darwin",
    arch: "arm64",
    binary: "lc",
    format: "tar.gz",
    nodeDist: "node-v26.14.0-darwin-arm64.tar.gz",
    nodeBinary: "bin/node",
  }),
  "darwin-x64": Object.freeze({
    id: "darwin-x64",
    platform: "darwin",
    arch: "x64",
    binary: "lc",
    format: "tar.gz",
    nodeDist: "node-v26.14.0-darwin-x64.tar.gz",
    nodeBinary: "bin/node",
  }),
  "linux-x64": Object.freeze({
    id: "linux-x64",
    platform: "linux",
    arch: "x64",
    binary: "lc",
    format: "deb",
    nodeDist: "node-v26.14.0-linux-x64.tar.xz",
    nodeBinary: "bin/node",
    debArch: "amd64",
  }),
  "linux-arm64": Object.freeze({
    id: "linux-arm64",
    platform: "linux",
    arch: "arm64",
    binary: "lc",
    format: "deb",
    nodeDist: "node-v26.14.0-linux-arm64.tar.xz",
    nodeBinary: "bin/node",
    debArch: "arm64",
  }),
  "win32-x64": Object.freeze({
    id: "win32-x64",
    platform: "win32",
    arch: "x64",
    binary: "lc.exe",
    format: "zip",
    nodeDist: "node-v26.14.0-win-x64.zip",
    nodeBinary: "node.exe",
  }),
});

export const TARGET_IDS = Object.freeze(Object.keys(TARGETS));

const ARCH_ALIASES = Object.freeze({
  x64: "x64",
  amd64: "x64",
  x86_64: "x64",
  arm64: "arm64",
  aarch64: "arm64",
});

export class UnsupportedTargetError extends Error {
  constructor(platform, arch) {
    super(`unsupported platform ${platform}/${arch}; supported: ${TARGET_IDS.join(", ")}`);
    this.name = "UnsupportedTargetError";
    this.code = "LC_UNSUPPORTED_TARGET";
    this.exitCode = 1;
    this.platform = platform;
    this.arch = arch;
  }
}

export function normalizeArch(arch) {
  return ARCH_ALIASES[String(arch).toLowerCase()] || String(arch);
}

/** Map Node's `process.platform`/`process.arch` (or build flags) onto one of the five targets. */
export function resolveTarget(platform = process.platform, arch = process.arch) {
  const id = `${platform}-${normalizeArch(arch)}`;
  const target = TARGETS[id];
  if (!target) throw new UnsupportedTargetError(platform, arch);
  return target;
}

export function tryResolveTarget(platform = process.platform, arch = process.arch) {
  try {
    return resolveTarget(platform, arch);
  } catch {
    return null;
  }
}

export function artifactName(version, targetId, kind = "tarball") {
  const target = TARGETS[targetId];
  if (!target) throw new UnsupportedTargetError(String(targetId).split("-")[0], String(targetId).split("-").slice(1).join("-"));
  switch (kind) {
    case "binary":
      return `lc-${version}-${targetId}${target.platform === "win32" ? ".exe" : ""}`;
    case "tarball":
      return `lc-${version}-${targetId}.tar.gz`;
    case "zip":
      return `lc-${version}-${targetId}.zip`;
    case "pkg":
      return `LocalChromium-${version}-${targetId}.pkg`;
    case "deb":
      return `lc_${version}_${target.debArch || target.arch}.deb`;
    case "bundle":
      return `lc-${version}.cjs`;
    default:
      throw new Error(`unknown artifact kind "${kind}"`);
  }
}

function platformCacheRoot(platform, env, homedir) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || `${homedir}\\AppData\\Local`;
    return `${base}\\ms-playwright`;
  }
  if (platform === "darwin") {
    return `${homedir}/Library/Caches/ms-playwright`;
  }
  const base = env.XDG_CACHE_HOME || `${homedir}/.cache`;
  return `${base}/ms-playwright`;
}

/**
 * Where Playwright stores browsers. `PLAYWRIGHT_BROWSERS_PATH` wins, including the special
 * value "0" (browsers inside the installed package); otherwise the per-user cache.
 */
export function browserCacheRoot({ platform = process.platform, env = process.env, homedir = "" } = {}) {
  const override = env.PLAYWRIGHT_BROWSERS_PATH;
  if (override === "0") return null;
  if (override && override.trim()) return override;
  return platformCacheRoot(platform, env, homedir);
}

export function configRoot({ platform = process.platform, env = process.env, homedir = "" } = {}) {
  if (env.LC_CONFIG_DIR && env.LC_CONFIG_DIR.trim()) return env.LC_CONFIG_DIR;
  if (platform === "win32") {
    const base = env.APPDATA || `${homedir}\\AppData\\Roaming`;
    return `${base}\\local-chromium`;
  }
  if (platform === "darwin") {
    return `${homedir}/Library/Application Support/local-chromium`;
  }
  const base = env.XDG_CONFIG_HOME || `${homedir}/.config`;
  return `${base}/local-chromium`;
}

export function profileRoot(options = {}) {
  return `${configRoot(options)}/profiles`;
}

export function stateFile(options = {}) {
  return `${configRoot(options)}/state.json`;
}

/**
 * Locate the directory that holds `node_modules/playwright` for a single-file build.
 * Installed layout is `<prefix>/bin/lc` + `<prefix>/lib/lc`; the portable tarball keeps the
 * same shape. `LC_LIB_DIR` is the escape hatch for custom layouts.
 */
export function candidateLibDirs({ execPath, argv1, isSea = false, env = process.env } = {}) {
  const candidates = [];
  if (env.LC_LIB_DIR && env.LC_LIB_DIR.trim()) candidates.push(env.LC_LIB_DIR.trim());
  if (isSea && execPath) {
    const dir = dirnameOf(execPath);
    candidates.push(`${dir}/../lib/lc`, `${dir}/lib/lc`, `${dir}/../lib`);
  }
  if (argv1) {
    const dir = dirnameOf(argv1);
    candidates.push(dir, `${dir}/../lib/lc`);
  }
  return candidates;
}

export function dirnameOf(filePath) {
  return String(filePath).replace(/[\\/][^\\/]+$/, "");
}

export function findLibDir({ existsSync, candidates }) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (existsSync(`${candidate}/node_modules/playwright/package.json`)) return candidate;
  }
  return null;
}

/** Human-readable, stable `lc version --json` payload. */
export function versionPayload({ version, nodeVersion, isSea, target, playwrightVersion }) {
  return {
    schemaVersion: 1,
    product: PRODUCT.name,
    command: PRODUCT.command,
    version,
    runtime: {
      kind: isSea ? "single-executable" : "node",
      node: nodeVersion,
    },
    target: target ? target.id : null,
    playwright: playwrightVersion,
    chromium: {
      revision: PINNED_CHROMIUM.revision,
      version: PINNED_CHROMIUM.version,
    },
  };
}
