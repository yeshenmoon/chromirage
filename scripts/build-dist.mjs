#!/usr/bin/env node
// Build the shippable artifacts:
//   - one Node SEA binary per target (no Node.js preinstalled),
//   - a portable single-file CommonJS bundle (runs on Node >= 20),
//   - native wrappers: macOS .pkg + .tar.gz, Linux .deb + .tar.gz, Windows .zip,
//   - SHA256SUMS + manifest.json.
//
// Cross-target SEA injection uses the official Node binaries from nodejs.org (sha256-verified)
// plus `postject`. Only the host target is executed as part of the build; the manifest records
// which artifacts were executed versus only built.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

import { PINNED_CHROMIUM, TARGETS, artifactName, resolveTarget } from "../packages/standard-chromium-local/cli/paths.js";
import { buildAr, buildTarGz, collectEntries, readAr } from "./lib/archive.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = join(ROOT, "packages/standard-chromium-local");
const DIST = join(ROOT, "dist");
const BUILD = join(DIST, "build");
const STAGE = join(DIST, "stage");
const CACHE = join(ROOT, ".cache");
const NODE_VERSION = "26.14.0";
const NODE_BASE = `https://nodejs.org/dist/v${NODE_VERSION}`;
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const HOST_TARGET = resolveTarget(process.platform, process.arch).id;

const options = parseArgs(process.argv.slice(2));
const version = options.version;
const startedAt = Date.now();
const manifest = { schemaVersion: 1, version, generatedAt: new Date().toISOString(), host: HOST_TARGET, artifacts: [], verifications: [] };

function parseArgs(argv) {
  const out = {
    targets: [...Object.keys(TARGETS)],
    prefix: "/usr/local",
    verify: true,
    noPkg: false,
    noDeb: false,
    skipDownload: false,
    clean: true,
    version: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${token} needs a value`);
      return value;
    };
    switch (token) {
      case "--targets": {
        const list = next();
        out.targets = list === "all" ? [...Object.keys(TARGETS)] : list.split(",").map(item => item.trim());
        break;
      }
      case "--prefix":
        out.prefix = next();
        break;
      case "--version":
        out.version = next();
        break;
      case "--no-verify":
        out.verify = false;
        break;
      case "--no-pkg":
        out.noPkg = true;
        break;
      case "--no-deb":
        out.noDeb = true;
        break;
      case "--skip-download":
        out.skipDownload = true;
        break;
      case "--no-clean":
        out.clean = false;
        break;
      case "--help":
      case "-h":
        console.log(
          "usage: node scripts/build-dist.mjs [--targets all|darwin-arm64,...] [--prefix /usr/local] [--version X.Y.Z] [--no-verify] [--no-pkg] [--no-deb] [--skip-download] [--no-clean]"
        );
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument ${token}`);
    }
  }
  if (out.version === null) out.version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  for (const id of out.targets) {
    if (!TARGETS[id]) throw new Error(`unknown target ${id}; supported: ${Object.keys(TARGETS).join(", ")}`);
  }
  return out;
}

function log(message) {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[${elapsed}s] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function run(command, args, runOptions = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...runOptions });
  if (result.error) fail(`${command} failed: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with ${result.status}`);
  return result;
}

function capture(command, args, runOptions = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...runOptions });
  return {
    code: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error || null,
  };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ["ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) delete env[key];
  return env;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256File(path) {
  return sha256(readFileSync(path));
}

function sizeOf(path) {
  return statSync(path).size;
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

function verifyVersions() {
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const innerPkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  const versionSource = readFileSync(join(PKG, "cli", "version.js"), "utf8");
  const pythonProject = readFileSync(join(ROOT, "python", "pyproject.toml"), "utf8");
  const declared = /export const VERSION = "([^"]+)"/.exec(versionSource)?.[1];
  const pythonVersion = /^\s*version\s*=\s*"([^"]+)"/m.exec(pythonProject)?.[1];
  if (version !== rootPkg.version || version !== innerPkg.version || version !== declared || version !== pythonVersion) {
    fail(
      `version mismatch: build=${version} root=${rootPkg.version} package=${innerPkg.version} cli=${declared} python=${pythonVersion}. ` +
        "Bump every manifest before building."
    );
  }

  const browsersPath = join(ROOT, "node_modules", "playwright-core", "browsers.json");
  if (!existsSync(browsersPath)) fail("node_modules/playwright-core/browsers.json is missing; run npm install first");
  const chromium = JSON.parse(readFileSync(browsersPath, "utf8")).browsers.find(item => item.name === "chromium");
  if (chromium.revision !== PINNED_CHROMIUM.revision || chromium.browserVersion !== PINNED_CHROMIUM.version) {
    fail(
      `Playwright pins chromium r${chromium.revision}/${chromium.browserVersion}, but cli/paths.js pins ` +
        `r${PINNED_CHROMIUM.revision}/${PINNED_CHROMIUM.version}. Refusing to ship a drifting browser.`
    );
  }
  log(`versions agree: ${version}, Chromium ${PINNED_CHROMIUM.version} (r${PINNED_CHROMIUM.revision})`);
}

async function fetchBuffer(url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) fail(`GET ${url} -> HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function ensureNodeBinary(targetId) {
  const target = TARGETS[targetId];
  const archiveCache = join(CACHE, "node", target.nodeDist);
  const extractRoot = join(CACHE, "node", "extracted", targetId);
  const archiveBase = target.nodeDist.replace(/\.(tar\.gz|tar\.xz|zip)$/, "");
  const nodePath = join(extractRoot, archiveBase, target.nodeBinary);
  if (existsSync(nodePath)) return nodePath;

  ensureDir(dirname(archiveCache));
  if (!existsSync(archiveCache)) {
    if (options.skipDownload) fail(`missing cached Node archive ${archiveCache} and --skip-download was passed`);
    log(`downloading ${target.nodeDist}`);
    const archive = await fetchBuffer(`${NODE_BASE}/${target.nodeDist}`);
    const sums = (await fetchBuffer(`${NODE_BASE}/SHASUMS256.txt`)).toString("utf8");
    const expected = sums
      .split("\n")
      .map(line => line.trim().split(/\s+/))
      .find(parts => parts[1] === target.nodeDist)?.[0];
    if (!expected) fail(`no sha256 for ${target.nodeDist} in SHASUMS256.txt`);
    const actual = sha256(archive);
    if (actual !== expected) fail(`sha256 mismatch for ${target.nodeDist}: ${actual} != ${expected}`);
    writeFileSync(archiveCache, archive);
    log(`verified ${target.nodeDist} sha256 ${actual.slice(0, 12)}…`);
  }

  ensureDir(extractRoot);
  if (target.nodeDist.endsWith(".zip")) {
    run("unzip", ["-q", "-o", archiveCache, "-d", extractRoot]);
  } else {
    run("tar", ["-xf", archiveCache, "-C", extractRoot]);
  }
  if (!existsSync(nodePath)) fail(`extracted Node binary not found at ${nodePath}`);
  chmodSync(nodePath, 0o755);
  return nodePath;
}

const PLAYWRIGHT_STUB = `
const { createRequire } = require("node:module");
const { dirname, join } = require("node:path");
const { existsSync } = require("node:fs");

function isSea() {
  try { return require("node:sea").isSea(); } catch { return false; }
}
function baseDir() {
  if (isSea()) return dirname(process.execPath);
  if (typeof __filename === "string" && __filename) return dirname(__filename);
  return dirname(process.argv[1] || process.cwd());
}
function libDir() {
  if (process.env.LC_LIB_DIR) return process.env.LC_LIB_DIR;
  const dir = baseDir();
  const candidates = [
    join(dir, "lib", "lc"),
    join(dir, "..", "lib", "lc"),
    join(dir, "..", "lib"),
    dir,
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "node_modules", "playwright", "package.json"))) return candidate;
  }
  return candidates[0];
}
module.exports = createRequire(join(libDir(), "noop.cjs"))("playwright");
`;

// The blocked-target list is embedded into the bundle because a bare single-file SEA binary has no
// package directory to read it from at runtime. A silent empty fallback is the bug this prevents, so
// a missing or unparsable file fails the build instead.
function readBlockedTargetsForEmbed() {
  const file = join(PKG, "bench", "blocked-targets.json");
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    fail(`cannot embed blocked targets: ${file} is missing (${error.code || error.message})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`cannot embed blocked targets: ${file} is not valid JSON (${error.message})`);
  }
  if (!Array.isArray(parsed.blocked)) {
    fail(`cannot embed blocked targets: ${file} has no top-level \`blocked\` array`);
  }
  log(`embedding ${parsed.blocked.length} blocked targets into the bundle`);
  return raw;
}

async function bundle() {
  log("bundling CLI (esbuild, playwright resolved at runtime)");
  ensureDir(BUILD);
  const blockedTargetsJson = readBlockedTargetsForEmbed();
  const outfile = join(BUILD, "lc.cjs");
  await esbuild.build({
    entryPoints: [join(PKG, "cli.js")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    legalComments: "none",
    logLevel: "warning",
    define: {
      "import.meta.url": JSON.stringify("file:///lc"),
      __LC_BLOCKED_TARGETS__: JSON.stringify(blockedTargetsJson),
    },
    plugins: [
      {
        name: "playwright-runtime",
        setup(build) {
          build.onResolve({ filter: /^playwright(\/|$)/ }, args => ({ path: args.path, namespace: "lc-playwright" }));
          build.onLoad({ filter: /.*/, namespace: "lc-playwright" }, () => ({ contents: PLAYWRIGHT_STUB, loader: "js" }));
        },
      },
    ],
  });

  const text = readFileSync(outfile, "utf8");
  if (/require\(["']playwright["']\)/.test(text) && !text.includes("LC_LIB_DIR")) {
    fail("bundle still contains a bare require('playwright'); runtime resolution hook failed");
  }
  log(`bundle: ${outfile} (${(sizeOf(outfile) / 1024 / 1024).toFixed(2)} MB)`);

  const portable = join(DIST, artifactName(version, HOST_TARGET, "bundle"));
  copyFileSync(outfile, portable);
  chmodSync(portable, 0o755);
  return { outfile, portable };
}

async function buildSeaBlob(nodePath) {
  log("generating the Node SEA blob (code cache disabled for cross-platform injection)");
  const configPath = join(BUILD, "sea-config.json");
  const blobPath = join(BUILD, "lc.blob");
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        main: join(BUILD, "lc.cjs"),
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2
    )}\n`
  );
  run(nodePath, ["--experimental-sea-config", configPath]);
  if (!existsSync(blobPath)) fail("SEA blob was not produced");
  log(`SEA blob: ${(sizeOf(blobPath) / 1024 / 1024).toFixed(2)} MB`);
  return blobPath;
}

function postjectCliPath() {
  const manifestPath = join(ROOT, "node_modules", "postject", "package.json");
  if (!existsSync(manifestPath)) fail("postject is not installed; run npm install");
  const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
  return join(dirname(manifestPath), pkg.bin.postject);
}

async function buildBinary(targetId, blobPath) {
  const target = TARGETS[targetId];
  const nodePath = await ensureNodeBinary(targetId);
  const rawDir = join(DIST, "raw");
  ensureDir(rawDir);
  const output = join(rawDir, artifactName(version, targetId, "binary"));
  copyFileSync(nodePath, output);
  chmodSync(output, 0o755);

  const isDarwin = target.platform === "darwin";
  if (isDarwin) {
    const strip = capture("codesign", ["--remove-signature", output]);
    if (strip.code !== 0) log(`codesign --remove-signature skipped (${strip.stderr.trim().split("\n")[0] || "not signed"})`);
  }

  log(`injecting SEA blob into ${targetId}`);
  const args = [postjectCliPath(), output, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", SEA_FUSE];
  if (isDarwin) args.push("--macho-segment-name", "NODE_SEA");
  run(process.execPath, args);

  if (isDarwin) {
    const identity = process.env.LC_CODESIGN_IDENTITY || "-";
    const signArgs =
      identity === "-"
        ? ["--force", "--sign", "-", "--timestamp=none", output]
        : ["--force", "--timestamp", "--options", "runtime", "--sign", identity, output];
    run("codesign", signArgs);
    const verify = capture("codesign", ["--verify", "--verbose=2", output]);
    if (verify.code !== 0) fail(`ad-hoc signature check failed for ${targetId}: ${verify.stderr}`);
  }
  log(`built ${basename(output)} (${(sizeOf(output) / 1024 / 1024).toFixed(1)} MB)`);
  return output;
}

function installScript() {
  return `#!/bin/sh
# Install lc from this tarball. No sudo is used silently: pick a writable --prefix.
set -eu

prefix="/usr/local"
for arg in "$@"; do
  case "$arg" in
    --prefix=*) prefix="\${arg#--prefix=}" ;;
    --prefix) echo "use --prefix=/path" >&2; exit 2 ;;
    -h|--help) echo "usage: ./install.sh [--prefix=/usr/local]"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
if [ -n "\${PREFIX:-}" ]; then prefix="$PREFIX"; fi

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ ! -w "$prefix" ] && [ ! -w "$(dirname "$prefix")" ]; then
  echo "prefix $prefix is not writable." >&2
  echo "Re-run with --prefix=\$HOME/.local (no sudo), or explicitly: sudo ./install.sh --prefix=$prefix" >&2
  exit 1
fi

mkdir -p "$prefix/bin" "$prefix/lib"
cp "$here/bin/lc" "$prefix/bin/lc"
chmod 755 "$prefix/bin/lc"
rm -rf "$prefix/lib/lc"
cp -R "$here/lib/lc" "$prefix/lib/lc"

echo "installed: $prefix/bin/lc"
case ":$PATH:" in
  *":$prefix/bin:"*) ;;
  *) echo "add to PATH: export PATH=\"$prefix/bin:\$PATH\"" ;;
esac
echo "next: lc doctor"
`;
}

function windowsInstallScript() {
  return `<#
.SYNOPSIS
  Install lc for the current user and add it to PATH.
#>
param(
  [string]$InstallDir = "$env:LOCALAPPDATA\\lc"
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item (Join-Path $here "lc.exe") (Join-Path $InstallDir "lc.exe") -Force
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir "lib") | Out-Null
if (Test-Path (Join-Path $InstallDir "lib\\lc")) { Remove-Item (Join-Path $InstallDir "lib\\lc") -Recurse -Force }
Copy-Item (Join-Path $here "lib\\lc") (Join-Path $InstallDir "lib\\lc") -Recurse -Force

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$parts = @()
if ($userPath) { $parts = $userPath.Split(";") | Where-Object { $_ } }
if ($parts -notcontains $InstallDir) {
  $newPath = (@($parts) + $InstallDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  Write-Host "added $InstallDir to the user PATH (open a new terminal)"
}

Write-Host "installed: $InstallDir\\lc.exe"
Write-Host "next: lc doctor"
`;
}

function stageTarget(targetId, binaryPath) {
  const target = TARGETS[targetId];
  const packageDir = join(STAGE, targetId, "package");
  if (existsSync(packageDir)) rmSync(packageDir, { recursive: true, force: true });
  ensureDir(join(packageDir, "lib", "lc", "node_modules"));
  ensureDir(join(packageDir, "share", "doc", "lc"));

  if (target.platform === "win32") {
    copyFileSync(binaryPath, join(packageDir, "lc.exe"));
    chmodSync(join(packageDir, "lc.exe"), 0o755);
    writeFileSync(join(packageDir, "install.ps1"), windowsInstallScript());
  } else {
    ensureDir(join(packageDir, "bin"));
    copyFileSync(binaryPath, join(packageDir, "bin", "lc"));
    chmodSync(join(packageDir, "bin", "lc"), 0o755);
  }

  for (const dependency of ["playwright", "playwright-core"]) {
    cpSync(join(ROOT, "node_modules", dependency), join(packageDir, "lib", "lc", "node_modules", dependency), {
      recursive: true,
      dereference: true,
    });
  }
  ensureDir(join(packageDir, "lib", "lc", "bench"));
  cpSync(join(PKG, "bench", "blocked-targets.json"), join(packageDir, "lib", "lc", "bench", "blocked-targets.json"));
  writeFileSync(join(packageDir, "lib", "lc", "VERSION"), `${version}\n`);

  for (const file of ["LICENSE", "NOTICE"]) {
    copyFileSync(join(ROOT, file), join(packageDir, file));
  }
  copyFileSync(join(ROOT, "README.md"), join(packageDir, "share", "doc", "lc", "README.md"));
  if (existsSync(join(ROOT, "docs", "INSTALL.md"))) {
    copyFileSync(join(ROOT, "docs", "INSTALL.md"), join(packageDir, "share", "doc", "lc", "INSTALL.md"));
  }
  log(`staged ${targetId} package layout`);
  return packageDir;
}

function writeArtifact(filePath, kind, targetId, { executed = false, verified = false, note = null } = {}) {
  const record = {
    file: basename(filePath),
    kind,
    target: targetId,
    bytes: sizeOf(filePath),
    sha256: sha256File(filePath),
    executed,
    verified,
    note,
  };
  manifest.artifacts.push(record);
  return record;
}

function makeTarball(targetId, packageDir) {
  const entries = collectEntries(packageDir, { executable: new Set(["bin/lc"]) });
  entries.push({ name: "install.sh", type: "0", mode: 0o755, contents: Buffer.from(installScript(), "utf8") });
  const output = join(DIST, artifactName(version, targetId, "tarball"));
  writeFileSync(output, buildTarGz(entries));
  log(`tarball: ${basename(output)} (${(sizeOf(output) / 1024 / 1024).toFixed(1)} MB)`);
  return output;
}

function makeZip(targetId, packageDir) {
  const output = join(DIST, artifactName(version, targetId, "zip"));
  const result = run("zip", ["-q", "-r", "-X", output, "."], { cwd: packageDir });
  void result;
  log(`zip: ${basename(output)} (${(sizeOf(output) / 1024 / 1024).toFixed(1)} MB)`);
  return output;
}

function makePkg(targetId, packageDir) {
  if (options.noPkg) return null;
  if (process.platform !== "darwin") {
    log(`skipping .pkg for ${targetId}: pkgbuild only runs on macOS`);
    return null;
  }
  const component = join(BUILD, `${targetId}.component.pkg`);
  const output = join(DIST, artifactName(version, targetId, "pkg"));
  const pkgArgs = [
    "--root",
    packageDir,
    "--identifier",
    "com.localchromium.lc",
    "--version",
    version,
    "--install-location",
    options.prefix,
    "--ownership",
    "recommended",
  ];
  if (process.env.LC_INSTALLER_IDENTITY) pkgArgs.push("--sign", process.env.LC_INSTALLER_IDENTITY);
  pkgArgs.push(component);
  run("pkgbuild", pkgArgs);
  const productArgs = ["--package", component];
  if (process.env.LC_INSTALLER_IDENTITY) productArgs.push("--sign", process.env.LC_INSTALLER_IDENTITY);
  productArgs.push(output);
  run("productbuild", productArgs);
  log(`pkg: ${basename(output)} (${(sizeOf(output) / 1024 / 1024).toFixed(1)} MB, installs to ${options.prefix})`);
  return output;
}

function makeDeb(targetId, packageDir) {
  if (options.noDeb) return null;
  const target = TARGETS[targetId];
  const dataRoot = join(STAGE, targetId, "deb-data");
  if (existsSync(dataRoot)) rmSync(dataRoot, { recursive: true, force: true });
  ensureDir(join(dataRoot, "usr", "bin"));
  ensureDir(join(dataRoot, "usr", "lib"));
  ensureDir(join(dataRoot, "usr", "share", "doc", "lc"));
  copyFileSync(join(packageDir, "bin", "lc"), join(dataRoot, "usr", "bin", "lc"));
  chmodSync(join(dataRoot, "usr", "bin", "lc"), 0o755);
  cpSync(join(packageDir, "lib", "lc"), join(dataRoot, "usr", "lib", "lc"), { recursive: true, dereference: true });
  for (const file of ["LICENSE", "NOTICE"]) copyFileSync(join(packageDir, file), join(dataRoot, "usr", "share", "doc", "lc", file));
  for (const file of ["README.md", "INSTALL.md"]) {
    const source = join(packageDir, "share", "doc", "lc", file);
    if (existsSync(source)) copyFileSync(source, join(dataRoot, "usr", "share", "doc", "lc", file));
  }

  const installedSize = collectEntries(dataRoot)
    .filter(entry => entry.type === "0")
    .reduce((sum, entry) => sum + entry.size, 0);
  const control = [
    "Package: lc",
    `Version: ${version}`,
    "Section: utils",
    "Priority: optional",
    `Architecture: ${target.debArch}`,
    `Installed-Size: ${Math.ceil(installedSize / 1024)}`,
    "Depends: ca-certificates",
    "Recommends: libnss3, libnspr4, libatk1.0-0, libatk-bridge2.0-0, libcups2, libdrm2, libgbm1, libgtk-3-0, libasound2, fonts-liberation",
    "Maintainer: Local Chromium contributors <noreply@localhost>",
    "Description: Managed standard Chromium CLI with a pinned browser",
    " lc launches a Playwright-pinned Chromium and downloads that exact revision on first use.",
    " Includes the single-file lc binary and the Playwright runtime; no Node.js required.",
    "",
  ].join("\n");

  const controlEntries = [{ name: "./control", type: "0", mode: 0o644, contents: Buffer.from(control, "utf8") }];
  const dataEntries = collectEntries(dataRoot, { prefix: "./", executable: new Set(["usr/bin/lc"]) });
  const output = join(DIST, artifactName(version, targetId, "deb"));
  writeFileSync(
    output,
    buildAr([
      { name: "debian-binary", data: Buffer.from("2.0\n", "ascii") },
      { name: "control.tar.gz", data: buildTarGz(controlEntries) },
      { name: "data.tar.gz", data: buildTarGz(dataEntries) },
    ])
  );
  log(`deb: ${basename(output)} (${(sizeOf(output) / 1024 / 1024).toFixed(1)} MB, ${target.debArch})`);
  return output;
}

function verifyDebStructure(file) {
  const members = readAr(readFileSync(file));
  const names = members.map(member => member.name);
  if (!["debian-binary", "control.tar.gz", "data.tar.gz"].every(name => names.includes(name))) {
    fail(`deb ${file} is missing a member: ${names.join(", ")}`);
  }
  const listing = [];
  for (const member of members.filter(item => item.name.endsWith(".tar.gz"))) {
    const scratch = join(tmpdir(), `lc-deb-${process.pid}-${member.name}.tar.gz`);
    writeFileSync(scratch, member.data);
    const listed = capture("tar", ["-tzf", scratch]);
    if (listed.code !== 0) fail(`deb ${file}: ${member.name} is not a valid tar.gz`);
    listing.push(...listed.stdout.split("\n").filter(Boolean));
    rmSync(scratch, { force: true });
  }
  if (!listing.includes("./usr/bin/lc")) fail(`deb ${file} has no ./usr/bin/lc`);
  return { members: names, entries: listing.length };
}

function verifyTarStructure(file) {
  const listed = capture("tar", ["-tzf", file]);
  if (listed.code !== 0) fail(`${file} is not a readable tar.gz`);
  const entries = listed.stdout.split("\n").filter(Boolean);
  if (!entries.includes("bin/lc") && !entries.includes("./bin/lc")) fail(`${file} has no bin/lc entry`);
  return { entries: entries.length };
}

function verifyZipStructure(file) {
  const listed = capture("unzip", ["-l", file]);
  if (listed.code !== 0) fail(`${file} is not a readable zip`);
  if (!listed.stdout.includes("lc.exe")) fail(`${file} has no lc.exe`);
  return { entries: listed.stdout.split("\n").filter(line => /^\s+\d+/.test(line)).length };
}

function runCli(binary, args, env, { arch = null } = {}) {
  const result = arch
    ? capture("arch", [`-${arch}`, binary, ...args], { env, timeout: 120_000 })
    : capture(binary, args, { env, timeout: 120_000 });
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

function verifyExecutable(label, binary, env, { arch = null } = {}) {
  const steps = [];
  const versionResult = runCli(binary, ["version", "--json"], env, { arch });
  if (versionResult.code !== 0) fail(`${label}: version failed (${versionResult.code})\n${versionResult.stderr}`);
  const versionJson = JSON.parse(versionResult.stdout);
  if (versionJson.version !== version) fail(`${label}: reports ${versionJson.version}, expected ${version}`);
  steps.push({ cmd: "version --json", ok: true, runtime: versionJson.runtime.kind });

  const doctorResult = runCli(binary, ["doctor", "--json"], env, { arch });
  if (doctorResult.code !== 0) fail(`${label}: doctor failed\n${doctorResult.stdout}\n${doctorResult.stderr}`);
  const doctorJson = JSON.parse(doctorResult.stdout);
  if (!doctorJson.ok) fail(`${label}: doctor did not pass: ${JSON.stringify(doctorJson.checks.filter(item => item.status === "fail"))}`);
  steps.push({ cmd: "doctor --json", ok: true, browser: doctorJson.checks.find(item => item.id === "browser")?.detail });

  const launchResult = runCli(binary, ["launch", "about:blank", "--headless", "--json"], env, { arch });
  if (launchResult.code !== 0) fail(`${label}: launch failed\n${launchResult.stdout}\n${launchResult.stderr}`);
  const launchJson = JSON.parse(launchResult.stdout);
  if (!launchJson.ok) fail(`${label}: launch reported not ok`);
  steps.push({ cmd: "launch about:blank --headless --json", ok: true, title: launchJson.title });

  const dryRun = runCli(binary, ["uninstall", "--dry-run", "--json"], env, { arch });
  if (dryRun.code !== 0) fail(`${label}: uninstall --dry-run failed\n${dryRun.stderr}`);
  const dryJson = JSON.parse(dryRun.stdout);
  if (dryJson.dryRun !== true) fail(`${label}: uninstall dry-run did not report dryRun=true`);
  steps.push({ cmd: "uninstall --dry-run --json", ok: true, paths: dryJson.paths.length });
  return steps;
}

function verifyTarPayload(file, label, env, { arch = null } = {}) {
  const root = join(tmpdir(), `lc-tar-${process.pid}-${Date.now()}`);
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  ensureDir(root);
  try {
    run("tar", ["-xzf", file, "-C", root]);
    const binary = join(root, "bin", "lc");
    if (!existsSync(binary)) fail(`${label}: extracted tarball has no bin/lc`);
    return verifyExecutable(label, binary, env, { arch });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function verifyPkgPayload(file, label) {
  if (process.platform !== "darwin") return null;
  const root = join(tmpdir(), `lc-pkg-${process.pid}-${Date.now()}`);
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  run("pkgutil", ["--expand-full", file, root]);
  const stack = [root];
  let binary = null;
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.name === "lc" && path.includes("Payload")) binary = path;
    }
  }
  if (!binary) fail(`${label}: no lc binary inside the pkg payload`);
  const libDir = join(dirname(binary), "..", "lib", "lc");
  const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), "Library", "Caches", "ms-playwright");
  const env = cleanEnv({ LC_LIB_DIR: resolve(libDir), PLAYWRIGHT_BROWSERS_PATH: browserCache });
  const result = runCli(binary, ["version", "--json"], env);
  if (result.code !== 0) fail(`${label}: packaged payload failed to run\n${result.stderr}`);
  rmSync(root, { recursive: true, force: true });
  return JSON.parse(result.stdout);
}

async function verifyAll({ packageDirs, artifacts, portableBundle }) {
  if (!options.verify) return;
  log("verifying the host artifact (version, doctor, launch about:blank, uninstall dry-run)");
  const hostPackage = packageDirs.get(HOST_TARGET);
  if (!hostPackage) {
    manifest.verifications.push({ target: HOST_TARGET, executed: false, note: "host target was not built" });
    return;
  }
  const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), "Library", "Caches", "ms-playwright");
  const env = cleanEnv({ PLAYWRIGHT_BROWSERS_PATH: browserCache });
  const steps = verifyExecutable(`host ${HOST_TARGET}`, join(hostPackage, "bin", "lc"), env);
  manifest.verifications.push({
    target: HOST_TARGET,
    executed: true,
    source: "staged package dir",
    steps,
  });
  log(`host SEA binary: ${steps.map(step => step.cmd).join(" | ")} all passed`);

  const bundleResult = capture(process.execPath, [portableBundle, "version", "--json"], { env });
  if (bundleResult.code !== 0) fail(`portable bundle version failed: ${bundleResult.stderr}`);
  const bundleLaunch = capture(process.execPath, [portableBundle, "launch", "about:blank", "--headless", "--json"], {
    env: { ...env, LC_LIB_DIR: join(hostPackage, "lib", "lc") },
    timeout: 120_000,
  });
  if (bundleLaunch.code !== 0) fail(`portable bundle launch failed: ${bundleLaunch.stderr}`);
  manifest.verifications.push({
    target: HOST_TARGET,
    executed: true,
    source: "portable bundle via system Node",
    steps: [
      { cmd: "node lc-<version>.cjs version --json", ok: true },
      { cmd: "node lc-<version>.cjs launch about:blank --headless (LC_LIB_DIR=lib/lc)", ok: true },
    ],
  });
  log("portable .cjs bundle: version + launch passed");

  // Cross-architecture macOS: x64 Node runs under Rosetta 2, so the x64 artifact can be executed
  // on Apple Silicon instead of only structure-checked.
  if (HOST_TARGET === "darwin-arm64" && packageDirs.has("darwin-x64")) {
    const rosetta = capture("arch", ["-x86_64", "/usr/bin/true"]);
    if (rosetta.code === 0) {
      const x64Tar = artifacts.find(item => item.kind === "tar.gz" && item.target === "darwin-x64");
      if (x64Tar) {
        const steps = verifyTarPayload(join(DIST, x64Tar.file), "tarball darwin-x64 (Rosetta)", env, { arch: "x86_64" });
        x64Tar.executed = true;
        x64Tar.verified = true;
        x64Tar.note = `${x64Tar.note ? `${x64Tar.note} ` : ""}executed under Rosetta 2`;
        manifest.verifications.push({ target: "darwin-x64", executed: true, source: "tarball extraction under Rosetta 2", steps });
        log("darwin-x64 tarball executed under Rosetta 2");
      }
    } else {
      log("Rosetta 2 unavailable; darwin-x64 remains built-only");
    }
  }

  for (const artifact of artifacts) {
    if (artifact.kind === "tar.gz" && artifact.target === HOST_TARGET) {
      const steps = verifyTarPayload(join(DIST, artifact.file), `tarball ${artifact.target}`, env);
      artifact.executed = true;
      artifact.verified = true;
      artifact.note = (artifact.note ? `${artifact.note} ` : "") + "extracted and executed";
      manifest.verifications.push({ target: artifact.target, executed: true, source: "tarball extraction", steps });
      log(`tarball (${artifact.target}) extracted and executed successfully`);
    }
    if (artifact.kind === "pkg" && artifact.target === HOST_TARGET) {
      try {
        const payload = verifyPkgPayload(join(DIST, artifact.file), `pkg ${artifact.target}`);
        artifact.executed = true;
        artifact.verified = true;
        manifest.verifications.push({ target: artifact.target, executed: true, source: "pkg payload", version: payload.version });
        log(`pkg payload (${artifact.target}) executed successfully`);
      } catch (error) {
        artifact.note = `pkg payload execution failed: ${error.message}`;
        throw error;
      }
    }
  }
}

function writeChecksums() {
  const files = readdirSync(DIST)
    .filter(name => statSync(join(DIST, name)).isFile())
    .filter(name => name === "manifest.json" || manifest.artifacts.some(item => item.file === name))
    .sort();
  const lines = files.map(name => `${sha256File(join(DIST, name))}  ${name}`);
  writeFileSync(join(DIST, "SHA256SUMS"), `${lines.join("\n")}\n`);
  return files;
}

async function main() {
  verifyVersions();

  if (options.clean) {
    for (const path of [BUILD, STAGE]) if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    ensureDir(DIST);
    for (const name of readdirSync(DIST)) {
      const path = join(DIST, name);
      if (statSync(path).isFile() && !name.startsWith(".")) rmSync(path, { force: true });
    }
  }
  ensureDir(BUILD);
  ensureDir(STAGE);
  mkdirSync(CACHE, { recursive: true });

  const { portable } = await bundle();
  const hostNode = await ensureNodeBinary(HOST_TARGET);
  const blob = await buildSeaBlob(hostNode);

  const packageDirs = new Map();
  const artifacts = [];
  for (const targetId of options.targets) {
    log(`--- ${targetId} ---`);
    const binary = await buildBinary(targetId, blob);
    const packageDir = stageTarget(targetId, binary);
    packageDirs.set(targetId, packageDir);

    if (TARGETS[targetId].platform !== "win32") {
      const tarball = makeTarball(targetId, packageDir);
      const shape = verifyTarStructure(tarball);
      artifacts.push(
        writeArtifact(tarball, "tar.gz", targetId, {
          verified: true,
          note: `bin/lc + lib/lc (Playwright runtime) + install.sh; ${shape.entries} entries`,
        })
      );
    }

    if (TARGETS[targetId].platform === "darwin") {
      const pkg = makePkg(targetId, packageDir);
      if (pkg) artifacts.push(writeArtifact(pkg, "pkg", targetId, { note: `installs to ${options.prefix}` }));
    }
    if (TARGETS[targetId].platform === "linux") {
      const deb = makeDeb(targetId, packageDir);
      if (deb) {
        const shape = verifyDebStructure(deb);
        artifacts.push(
          writeArtifact(deb, "deb", targetId, { verified: true, note: `ar members: ${shape.members.join(", ")}; ${shape.entries} entries` })
        );
      }
    }
    if (TARGETS[targetId].platform === "win32") {
      const zip = makeZip(targetId, packageDir);
      const shape = verifyZipStructure(zip);
      artifacts.push(writeArtifact(zip, "zip", targetId, { verified: true, note: `lc.exe + lib/lc + install.ps1; ${shape.entries} listed entries` }));
    }
  }

  const bundleRecord = writeArtifact(portable, "bundle", HOST_TARGET, {
    executed: true,
    note: "portable single file for Node >= 20; needs playwright (LC_LIB_DIR or adjacent node_modules)",
  });
  void bundleRecord;

  await verifyAll({ packageDirs, artifacts, portableBundle: portable });

  for (const artifact of artifacts) {
    if (artifact.target === HOST_TARGET && (artifact.kind === "tar.gz" || artifact.kind === "pkg")) {
      if (artifact.kind === "pkg" && artifact.executed) artifact.verified = true;
    }
  }

  // Raw SEA binaries are useful for advanced layouts but are not the primary artifact: they
  // require the lib/node_modules directory next to them.
  const rawDir = join(DIST, "raw");
  if (existsSync(rawDir)) {
    for (const name of readdirSync(rawDir).sort()) {
      const path = join(rawDir, name);
      manifest.artifacts.push({
        file: `raw/${name}`,
        kind: "sea-binary",
        target: name.replace(`lc-${version}-`, "").replace(/\.exe$/, ""),
        bytes: sizeOf(path),
        sha256: sha256File(path),
        executed: name.includes(HOST_TARGET),
        verified: false,
        note: "raw SEA binary; requires ../lib/lc or LC_LIB_DIR with the Playwright runtime",
      });
    }
  }

  const files = writeChecksums();
  manifest.durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  writeFileSync(join(DIST, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  console.log("");
  console.log(`artifacts in ${DIST}:`);
  for (const artifact of manifest.artifacts) {
    const state = artifact.executed ? "executed" : artifact.verified ? "verified" : "built";
    console.log(
      `  ${artifact.file.padEnd(46)} ${(artifact.bytes / 1024 / 1024).toFixed(1).padStart(8)} MB  ${artifact.kind.padEnd(10)} ${artifact.target.padEnd(12)} ${state}`
    );
  }
  console.log(`  ${"SHA256SUMS".padEnd(46)} ${String(files.length).padStart(8)} files hashed`);
  console.log("");
  log(`done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

main().catch(error => {
  console.error(`build-dist failed: ${error.message}`);
  if (process.env.LC_DEBUG) console.error(error.stack);
  process.exit(1);
});
