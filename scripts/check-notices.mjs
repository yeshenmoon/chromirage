#!/usr/bin/env node
// Mechanical licence / attribution gate.
//
// Fails when:
//   1. the outbound licence declarations (root LICENSE, JS package.json, Python pyproject.toml) disagree;
//   2. an installed dependency has no licence, or a licence on the avoid-list;
//   3. a Python dependency is not in the small verified map below;
//   4. a dependency is absent from THIRD-PARTY-NOTICES.md;
//   5. a vendored source file lacks a "Vendored from ..." or SPDX header.
//
// No network access and no new dependencies. Run from anywhere:
//   node scripts/check-notices.mjs
//   node scripts/check-notices.mjs --json

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JS_PACKAGE = path.join(ROOT, "packages", "standard-chromium-local");
const NOTICES = path.join(ROOT, "THIRD-PARTY-NOTICES.md");
const JSON_OUT = process.argv.includes("--json");

// Licences we must not copy into, or depend from, this MIT project. LGPL is included because
// JavaScript/Python have no clean dynamic-linking story and we do not want a relinking obligation.
const AVOID = /\b(?:A?GPL(?:-\d(?:\.\d)?)?|LGPL(?:-\d(?:\.\d)?)?|SSPL|BUSL|BSL(?:-\d)?|Commons[- ]Clause|CC[- ]BY[- ]NC|NonCommercial|UNLICENSED|Proprietary)\b/i;

// Python dependencies are not installed in every checkout, so the licence is pinned from the
// upstream project's own repository. Add a row only after reading the actual licence file.
const PYTHON_LICENCES = new Map([["playwright", "Apache-2.0"]]);

const failures = [];
const notes = [];

function fail(message) {
  failures.push(message);
}

function read(file) {
  return readFileSync(file, "utf8");
}

function normalizeLicence(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    if (typeof value.type === "string") return value.type.trim();
    if (Array.isArray(value)) return value.map(item => String(item)).join(" OR ");
  }
  return "";
}

// ---------------------------------------------------------------- outbound licence consistency

const licenseFile = path.join(ROOT, "LICENSE");
if (!existsSync(licenseFile)) fail("LICENSE: missing at repository root");
else if (!/^MIT License\b/m.test(read(licenseFile))) fail("LICENSE: root licence text is not MIT");

const jsPackage = JSON.parse(read(path.join(JS_PACKAGE, "package.json")));
if (normalizeLicence(jsPackage.license).toUpperCase() !== "MIT") {
  fail(`packages/standard-chromium-local/package.json: license is ${JSON.stringify(jsPackage.license)}, expected MIT`);
}

const pyproject = read(path.join(ROOT, "python", "pyproject.toml"));
const pyMatch = /^\s*license\s*=\s*\{\s*text\s*=\s*"([^"]+)"/m.exec(pyproject);
if (!pyMatch) fail("python/pyproject.toml: no license = { text = \"...\" } field");
else if (pyMatch[1].toUpperCase() !== "MIT") fail(`python/pyproject.toml: license is ${pyMatch[1]}, expected MIT`);

// npm and flit only carry a licence file that sits inside the package directory. Keep the copies
// byte-identical to the root text so a packaged tarball / wheel is not licence-less.
const rootLicenceText = existsSync(licenseFile) ? read(licenseFile) : "";
for (const relative of ["packages/standard-chromium-local/LICENSE", "python/LICENSE"]) {
  const copy = path.join(ROOT, relative);
  if (!existsSync(copy)) fail(`${relative}: missing (packaged artefacts would ship without a licence)`);
  else if (read(copy) !== rootLicenceText) fail(`${relative}: differs from the root LICENSE`);
}

if (failures.length === 0) {
  notes.push("outbound licence: MIT in LICENSE, JS package.json and Python pyproject.toml");
  notes.push("packaged licence copies match the root LICENSE");
}

// ---------------------------------------------------------------- installed JS dependencies

function walkPackageJson(dir, depth = 0, found = new Map()) {
  if (depth > 4 || !existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".bin") continue;
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith("@")) {
      walkPackageJson(full, depth + 1, found);
      continue;
    }
    const manifest = path.join(full, "package.json");
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(read(manifest));
        if (pkg.name) found.set(pkg.name, { version: pkg.version || "?", licence: normalizeLicence(pkg.license) });
      } catch (error) {
        fail(`${path.relative(ROOT, manifest)}: unreadable JSON (${error.message})`);
      }
    }
    walkPackageJson(path.join(full, "node_modules"), depth + 1, found);
  }
  return found;
}

const installed = walkPackageJson(path.join(JS_PACKAGE, "node_modules"));
// The packaging workstream moved the canonical install to the repository root (`npm ci` at ROOT),
// so npm hoists `playwright` to ROOT/node_modules. Pull declared dependencies from there when the
// package-local tree is absent; do not attribute dev-only tools that the product never ships.
const hoisted = walkPackageJson(path.join(ROOT, "node_modules"));
for (const name of Object.keys(jsPackage.dependencies || {})) {
  if (!installed.has(name) && hoisted.has(name)) installed.set(name, hoisted.get(name));
}
for (const [name, meta] of installed) {
  if (!meta.licence) {
    fail(`dependency ${name}@${meta.version}: no licence field (all rights reserved by default)`);
    continue;
  }
  if (AVOID.test(meta.licence)) fail(`dependency ${name}@${meta.version}: licence "${meta.licence}" is on the avoid-list`);
  notes.push(`dependency ${name}@${meta.version}: ${meta.licence}`);
}

const declared = Object.keys(jsPackage.dependencies || {});
for (const name of declared) {
  if (!installed.has(name)) fail(`declared dependency ${name} is not installed; run npm install before checking licences`);
}

// ---------------------------------------------------------------- Python dependencies

const pyDeps = /^\s*dependencies\s*=\s*\[(.*?)\]/ms.exec(pyproject);
if (pyDeps) {
  for (const raw of pyDeps[1].split(",")) {
    const match = /"([A-Za-z0-9_.-]+)\s*(?:[<>=!~].*)?"/.exec(raw.trim());
    if (!match) continue;
    const name = match[1].toLowerCase();
    const licence = PYTHON_LICENCES.get(name);
    if (!licence) {
      fail(`python dependency ${name}: licence not in the verified map; read its licence file and add it to PYTHON_LICENCES`);
      continue;
    }
    if (AVOID.test(licence)) fail(`python dependency ${name}: licence "${licence}" is on the avoid-list`);
    notes.push(`python dependency ${name}: ${licence}`);
  }
}

// ---------------------------------------------------------------- notices completeness

const notices = existsSync(NOTICES) ? read(NOTICES) : "";
if (!notices) fail("THIRD-PARTY-NOTICES.md: missing");
else {
  for (const name of new Set([...installed.keys(), ...declared, ...PYTHON_LICENCES.keys()])) {
    if (!notices.includes(name)) fail(`THIRD-PARTY-NOTICES.md: no mention of dependency "${name}"`);
  }
  for (const project of ["Patchright", "rebrowser-patches", "CreepJS"]) {
    if (!notices.includes(project)) fail(`THIRD-PARTY-NOTICES.md: idea-source attribution for ${project} is missing`);
  }
}

// ---------------------------------------------------------------- vendored file headers

const VENDOR_HEADER = /Vendored from|SPDX-License-Identifier/i;
const SOURCE_FILE = /\.(?:c|cc|cpp|h|hpp|js|mjs|cjs|ts|tsx|py|sh)$/i;

function walkVendor(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkVendor(full);
      continue;
    }
    if (!SOURCE_FILE.test(entry.name)) continue;
    const head = read(full).split(/\r?\n/).slice(0, 8).join("\n");
    if (!VENDOR_HEADER.test(head)) fail(`${path.relative(ROOT, full)}: vendored file has no notice/SPDX header`);
  }
}

for (const candidate of [path.join(ROOT, "vendor"), path.join(ROOT, "packages"), path.join(ROOT, "python")]) {
  if (!existsSync(candidate)) continue;
  // Only descend into directories literally named vendor / vendored.
  const stack = [candidate];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (/^(?:vendor|vendored)$/.test(entry.name)) walkVendor(full);
      else if (!/^(?:node_modules|\.git|dist|build|__pycache__)$/.test(entry.name)) stack.push(full);
    }
  }
}

// ---------------------------------------------------------------- report

if (JSON_OUT) {
  console.log(JSON.stringify({ ok: failures.length === 0, failures, notes }, null, 2));
} else {
  for (const note of notes) console.log("ok   " + note);
  for (const message of failures) console.error("FAIL " + message);
  console.log("");
  console.log(failures.length === 0 ? `notices: OK (${notes.length} checks)` : `notices: ${failures.length} problem(s)`);
}
process.exit(failures.length === 0 ? 0 : 1);
