#!/usr/bin/env node
// Release gate: verify dist/ against manifest.json/SHA256SUMS, open every package format, and
// (on the host) execute the tarball binary. Cross-target binaries are structure-checked only.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

import { resolveTarget } from "../packages/standard-chromium-local/cli/paths.js";
import { readAr } from "./lib/archive.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const HOST = resolveTarget(process.platform, process.arch).id;
const json = process.argv.includes("--json");
const full = process.argv.includes("--full");
const results = [];

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  return { code: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!json) console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(58)} ${detail}`);
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function must(condition, message) {
  if (!condition) throw new Error(message);
}

function verifyChecksums() {
  const sumsPath = join(DIST, "SHA256SUMS");
  must(existsSync(sumsPath), "dist/SHA256SUMS is missing");
  const lines = readFileSync(sumsPath, "utf8").split("\n").filter(Boolean);
  must(lines.length > 0, "SHA256SUMS is empty");
  for (const line of lines) {
    const [expected, name] = line.split(/\s+/);
    const path = join(DIST, name);
    must(existsSync(path), `${name} listed in SHA256SUMS but missing`);
    const actual = sha256File(path);
    must(actual === expected, `${name} sha256 mismatch`);
  }
  record("SHA256SUMS", true, `${lines.length} entries match`);
}

function verifyManifest() {
  const manifestPath = join(DIST, "manifest.json");
  must(existsSync(manifestPath), "dist/manifest.json is missing");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  must(manifest.schemaVersion === 1, "unexpected manifest schema");
  for (const artifact of manifest.artifacts) {
    const path = join(DIST, artifact.file);
    must(existsSync(path), `manifest lists ${artifact.file} but it is missing`);
    must(statSync(path).size === artifact.bytes, `${artifact.file} size differs from manifest`);
    must(sha256File(path) === artifact.sha256, `${artifact.file} sha256 differs from manifest`);
  }
  record("manifest", true, `${manifest.artifacts.length} artifacts (${manifest.durationSeconds}s build)`);
  return manifest;
}

function verifyTar(file) {
  const listed = capture("tar", ["-tzf", file]);
  must(listed.code === 0, "tar cannot read the archive");
  must(listed.stdout.split("\n").includes("bin/lc"), "tar is missing bin/lc");
  must(listed.stdout.split("\n").includes("install.sh"), "tar is missing install.sh");
}

function verifyZip(file) {
  const listed = capture("unzip", ["-l", file]);
  must(listed.code === 0, "zip cannot read the archive");
  must(listed.stdout.includes("lc.exe"), "zip is missing lc.exe");
  must(listed.stdout.includes("install.ps1"), "zip is missing install.ps1");
  must(listed.stdout.includes("lib/lc/node_modules/playwright/package.json"), "zip is missing the playwright runtime");
}

function verifyDeb(file) {
  const members = readAr(readFileSync(file));
  const names = members.map(member => member.name);
  must(names.includes("debian-binary") && names.includes("control.tar.gz") && names.includes("data.tar.gz"), "deb ar members are wrong");
  must(members.find(member => member.name === "debian-binary").data.toString("utf8").startsWith("2.0"), "debian-binary is not 2.0");
  const data = members.find(member => member.name === "data.tar.gz").data;
  const scratch = mkdtempSync(join(tmpdir(), "lc-verify-deb-"));
  const path = join(scratch, "data.tar.gz");
  writeFileSync(path, data);
  const listed = capture("tar", ["-tzf", path]);
  rmSync(scratch, { recursive: true, force: true });
  must(listed.code === 0, "deb data.tar.gz is not readable");
  must(listed.stdout.includes("./usr/bin/lc"), "deb is missing ./usr/bin/lc");
  must(listed.stdout.includes("./usr/lib/lc/node_modules/playwright/package.json"), "deb is missing the playwright runtime");
}

function verifyPkg(file) {
  if (process.platform !== "darwin") return "skipped (pkg is macOS-only)";
  const listed = capture("pkgutil", ["--payload-files", file]);
  must(listed.code === 0, "pkgutil cannot read the package");
  must(listed.stdout.split("\n").some(line => line.trim().endsWith("/bin/lc") || line.trim() === "bin/lc"), "pkg is missing bin/lc");
  return "payload contains bin/lc";
}

function runBinary(command, args, options = {}) {
  const result = capture(command, args, { timeout: 120_000, ...options });
  must(result.code === 0, `${command} ${args.join(" ")} exited ${result.code}\n${result.stderr}`);
  return result.stdout;
}

function verifyBundle(manifest) {
  const bundle = manifest.artifacts.find(item => item.kind === "bundle");
  if (!bundle) return;
  const parsed = JSON.parse(runBinary(process.execPath, [join(DIST, bundle.file), "version", "--json"]));
  must(parsed.version === manifest.version, "portable bundle reports the wrong version");
  record("portable bundle", true, `lc ${parsed.version} runs on Node ${process.versions.node}`);
}

function verifyHostExecution(manifest) {
  if (!full) return;
  const tarball = manifest.artifacts.find(item => item.kind === "tar.gz" && item.target === HOST);
  if (!tarball) return;
  const root = mkdtempSync(join(tmpdir(), "lc-verify-tar-"));
  try {
    const extract = capture("tar", ["-xzf", join(DIST, tarball.file), "-C", root]);
    must(extract.code === 0, "cannot extract the host tarball");
    const binary = join(root, "bin", "lc");
    const env = { ...process.env };
    for (const key of ["ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) delete env[key];
    const version = JSON.parse(runBinary(binary, ["version", "--json"], { env }));
    must(version.version === manifest.version, "host binary version mismatch");
    const doctor = JSON.parse(runBinary(binary, ["doctor", "--json"], { env }));
    record("host doctor", Boolean(doctor.ok), `${doctor.checks.filter(item => item.status === "pass").length}/${doctor.checks.length} checks pass`);
    const launch = JSON.parse(runBinary(binary, ["launch", "about:blank", "--headless", "--json"], { env }));
    record("host launch about:blank", launch.ok === true, `title=${JSON.stringify(launch.title)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main() {
  must(existsSync(DIST), "dist/ does not exist; run npm run build:dist first");
  const manifest = verifyManifest();
  verifyChecksums();
  verifyBundle(manifest);

  for (const artifact of manifest.artifacts) {
    const file = join(DIST, artifact.file);
    try {
      if (artifact.kind === "tar.gz") {
        verifyTar(file);
        record(artifact.file, true, "tar layout ok");
      } else if (artifact.kind === "zip") {
        verifyZip(file);
        record(artifact.file, true, "zip layout ok");
      } else if (artifact.kind === "deb") {
        verifyDeb(file);
        record(artifact.file, true, "deb layout ok");
      } else if (artifact.kind === "pkg") {
        record(artifact.file, true, verifyPkg(file));
      }
    } catch (error) {
      record(artifact.file, false, error.message);
    }
  }

  verifyHostExecution(manifest);

  const failed = results.filter(item => !item.ok);
  if (json) {
    console.log(JSON.stringify({ schemaVersion: 1, ok: failed.length === 0, checks: results }, null, 2));
  } else {
    console.log("");
    console.log(`${results.length - failed.length}/${results.length} checks passed; ${failed.length} failed.`);
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

try {
  main();
} catch (error) {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, ok: false, error: error.message }, null, 2));
  else console.error(`verify-dist failed: ${error.message}`);
  process.exitCode = 1;
}
