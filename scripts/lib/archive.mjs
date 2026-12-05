// Minimal ustar + ar writers. Used so `lc` packaging is reproducible and does not depend on
// GNU tar/dpkg-deb being installed on the build machine (macOS ships neither).

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

function splitUstarName(name) {
  if (Buffer.byteLength(name) <= 100) return { prefix: "", suffix: name };
  for (let index = Math.min(155, name.length - 1); index > 0; index -= 1) {
    if (name[index] !== "/") continue;
    const prefix = name.slice(0, index);
    const suffix = name.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(suffix) <= 100) {
      return { prefix, suffix };
    }
  }
  throw new Error(`path is too long for a ustar header: ${name}`);
}

function writeOctal(buffer, offset, length, value) {
  const text = Math.max(0, value).toString(8).padStart(length - 1, "0").slice(-(length - 1));
  buffer.write(`${text}\0`, offset, length, "ascii");
}

function writeString(buffer, offset, length, value) {
  Buffer.from(String(value), "utf8").copy(buffer, offset, 0, length);
}

function tarHeader({ name, size, mode, type, mtime = 0 }) {
  const header = Buffer.alloc(512, 0);
  const { prefix, suffix } = splitUstarName(name);
  writeString(header, 0, 100, suffix);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  writeString(header, 156, 1, type);
  writeString(header, 257, 6, "ustar");
  header[262] = 0;
  writeString(header, 263, 2, "00");
  writeString(header, 265, 32, "root");
  writeString(header, 297, 32, "root");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  writeString(header, 345, 155, prefix);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/** Recursively collect fs entries into tar records, sorted for reproducibility. */
export function collectEntries(root, { prefix = "", executable = new Set() } = {}) {
  const entries = [];
  const walk = (relative, absolute, relativeName) => {
    const stat = statSync(absolute);
    const name = relativeName ? `${prefix}${relativeName}` : prefix.replace(/\/$/, "");
    if (stat.isDirectory()) {
      if (name) entries.push({ name: `${name.replace(/\/$/, "")}/`, type: "5", mode: 0o755, size: 0 });
      for (const child of readdirSync(absolute).sort()) {
        walk(join(relative, child), join(absolute, child), relativeName ? `${relativeName}/${child}` : child);
      }
      return;
    }
    if (!stat.isFile()) return;
    const mode = stat.mode & 0o111 || executable.has(relativeName) ? 0o755 : 0o644;
    const contents = readFileSync(absolute);
    entries.push({ name, type: "0", mode, size: contents.length, contents });
  };
  walk("", root, "");
  return entries;
}

/** Build an uncompressed tar buffer from entry records (dirs, files, virtual files). */
export function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const isDirectory = entry.type === "5";
    const contents = isDirectory ? Buffer.alloc(0) : entry.contents || Buffer.alloc(0);
    chunks.push(tarHeader({ name: entry.name, size: contents.length, mode: entry.mode, type: entry.type }));
    if (!isDirectory) {
      chunks.push(contents);
      const padding = (512 - (contents.length % 512)) % 512;
      if (padding) chunks.push(Buffer.alloc(padding, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

export function buildTarGz(entries) {
  return gzipSync(buildTar(entries), { level: 9, mtime: 0 });
}

/** Read an .ar archive; used by the verifier for .deb files. */
export function readAr(buffer) {
  if (buffer.subarray(0, 8).toString("ascii") !== "!<arch>\n") throw new Error("not an ar archive");
  const members = [];
  let offset = 8;
  while (offset + 60 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 60);
    const name = header.subarray(0, 16).toString("ascii").trim().replace(/\/$/, "");
    const size = Number.parseInt(header.subarray(48, 58).toString("ascii").trim(), 10);
    if (!Number.isFinite(size)) throw new Error("corrupt ar member header");
    offset += 60;
    const data = buffer.subarray(offset, offset + size);
    members.push({ name, data });
    offset += size + (size % 2);
  }
  return members;
}

/** Write a GNU-style ar archive (.deb container). */
export function buildAr(members) {
  const parts = [Buffer.from("!<arch>\n", "ascii")];
  for (const member of members) {
    const header = Buffer.alloc(60, 0x20);
    header.write(member.name.padEnd(16, " ").slice(0, 16), 0, 16, "ascii");
    header.write("0".padStart(12, " "), 16, 12, "ascii");
    header.write("0".padStart(6, " "), 28, 6, "ascii");
    header.write("0".padStart(6, " "), 34, 6, "ascii");
    header.write("100644".padEnd(8, " "), 40, 8, "ascii");
    header.write(String(member.data.length).padStart(10, " "), 48, 10, "ascii");
    header.write("`\n", 58, 2, "ascii");
    parts.push(header, member.data);
    if (member.data.length % 2) parts.push(Buffer.from("\n", "ascii"));
  }
  return Buffer.concat(parts);
}
