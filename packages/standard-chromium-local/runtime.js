import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const REGION_PRESETS = Object.freeze({
  US: { locale: "en-US", timezoneId: "America/New_York", acceptLanguage: "en-US,en;q=0.9" },
  GB: { locale: "en-GB", timezoneId: "Europe/London", acceptLanguage: "en-GB,en;q=0.9" },
  UK: { locale: "en-GB", timezoneId: "Europe/London", acceptLanguage: "en-GB,en;q=0.9" },
  CA: { locale: "en-CA", timezoneId: "America/Toronto", acceptLanguage: "en-CA,en;q=0.9,fr-CA;q=0.8" },
  AU: { locale: "en-AU", timezoneId: "Australia/Sydney", acceptLanguage: "en-AU,en;q=0.9" },
  MX: { locale: "es-MX", timezoneId: "America/Mexico_City", acceptLanguage: "es-MX,es;q=0.9,en;q=0.8" },
  BR: { locale: "pt-BR", timezoneId: "America/Sao_Paulo", acceptLanguage: "pt-BR,pt;q=0.9,en;q=0.8" },
  DE: { locale: "de-DE", timezoneId: "Europe/Berlin", acceptLanguage: "de-DE,de;q=0.9,en;q=0.8" },
  FR: { locale: "fr-FR", timezoneId: "Europe/Paris", acceptLanguage: "fr-FR,fr;q=0.9,en;q=0.8" },
  NL: { locale: "nl-NL", timezoneId: "Europe/Amsterdam", acceptLanguage: "nl-NL,nl;q=0.9,en;q=0.8" },
  ES: { locale: "es-ES", timezoneId: "Europe/Madrid", acceptLanguage: "es-ES,es;q=0.9,en;q=0.8" },
  IT: { locale: "it-IT", timezoneId: "Europe/Rome", acceptLanguage: "it-IT,it;q=0.9,en;q=0.8" },
  SE: { locale: "sv-SE", timezoneId: "Europe/Stockholm", acceptLanguage: "sv-SE,sv;q=0.9,en;q=0.8" },
  CH: { locale: "de-CH", timezoneId: "Europe/Zurich", acceptLanguage: "de-CH,de;q=0.9,fr-CH;q=0.8,en;q=0.7" },
  JP: { locale: "ja-JP", timezoneId: "Asia/Tokyo", acceptLanguage: "ja-JP,ja;q=0.9,en;q=0.8" },
  KR: { locale: "ko-KR", timezoneId: "Asia/Seoul", acceptLanguage: "ko-KR,ko;q=0.9,en;q=0.8" },
  TW: { locale: "zh-TW", timezoneId: "Asia/Taipei", acceptLanguage: "zh-TW,zh;q=0.9,en;q=0.8" },
  HK: { locale: "zh-HK", timezoneId: "Asia/Hong_Kong", acceptLanguage: "zh-HK,zh;q=0.9,en;q=0.8" },
  SG: { locale: "en-SG", timezoneId: "Asia/Singapore", acceptLanguage: "en-SG,en;q=0.9,zh-SG;q=0.8" },
  CN: { locale: "zh-CN", timezoneId: "Asia/Shanghai", acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8" },
  IN: { locale: "en-IN", timezoneId: "Asia/Kolkata", acceptLanguage: "en-IN,en;q=0.9,hi;q=0.8" },
});

export const SUPPORTED_REGIONS = Object.freeze(Object.keys(REGION_PRESETS));

export function resolveRegionSettings(region) {
  if (region === undefined) return undefined;
  if (typeof region !== "string" || !region.trim()) {
    throw new TypeError(`region must be a non-empty country code (supported: ${SUPPORTED_REGIONS.join(", ")})`);
  }
  const code = region.trim().toUpperCase();
  const preset = REGION_PRESETS[code];
  if (!preset) {
    throw new TypeError(`Unsupported region "${region}". Supported: ${SUPPORTED_REGIONS.join(", ")}.`);
  }
  return {
    region: code === "UK" ? "GB" : code,
    locale: preset.locale,
    timezoneId: preset.timezoneId,
    extraHTTPHeaders: {
      "Accept-Language": preset.acceptLanguage,
    },
  };
}

export function validateExtraHTTPHeaders(headers, label = "extraHTTPHeaders") {
  if (headers === undefined) return undefined;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new TypeError(`${label} must be a plain object mapping header names to strings`);
  }
  const clean = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key !== "string" || !key.trim() || /[\r\n\0]/.test(key)) {
      throw new TypeError(`${label}: invalid header name "${key}"`);
    }
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
      throw new TypeError(`${label}["${key}"] must be a string without control characters`);
    }
    clean[key] = value;
  }
  return clean;
}

export function mergeHeaders(baseHeaders, overrideHeaders) {
  if (!baseHeaders && !overrideHeaders) return undefined;
  const out = {};
  const lowerToKey = new Map();
  for (const source of [baseHeaders, overrideHeaders]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      const lower = key.toLowerCase();
      if (lowerToKey.has(lower)) {
        delete out[lowerToKey.get(lower)];
      }
      lowerToKey.set(lower, key);
      out[key] = value;
    }
  }
  return out;
}

const VALID_XVFB_DEPTHS = new Set([8, 16, 24, 32]);

export function validateXvfbOption(xvfb, { headless = true, platform = process.platform, env = process.env } = {}) {
  if (xvfb === undefined || xvfb === false) return null;
  if (xvfb === "auto") {
    if (headless !== false || platform !== "linux" || env.DISPLAY) {
      return null;
    }
    return { width: 1280, height: 720, depth: 24 };
  }
  let cfg;
  if (xvfb === true) {
    cfg = { width: 1280, height: 720, depth: 24 };
  } else if (typeof xvfb === "object" && xvfb !== null && !Array.isArray(xvfb)) {
    const allowed = ["width", "height", "depth"];
    for (const key of Object.keys(xvfb)) {
      if (!allowed.includes(key)) {
        throw new TypeError(`xvfb: unsupported option "${key}". Supported: ${allowed.join(", ")}.`);
      }
    }
    const width = xvfb.width ?? 1280;
    const height = xvfb.height ?? 720;
    const depth = xvfb.depth ?? 24;
    if (!Number.isInteger(width) || width <= 0) throw new TypeError("xvfb.width must be a positive integer");
    if (!Number.isInteger(height) || height <= 0) throw new TypeError("xvfb.height must be a positive integer");
    if (!Number.isInteger(depth) || !VALID_XVFB_DEPTHS.has(depth)) {
      throw new TypeError("xvfb.depth must be one of 8, 16, 24, or 32");
    }
    cfg = { width, height, depth };
  } else {
    throw new TypeError('xvfb must be a boolean, "auto", or { width?, height?, depth? }');
  }
  if (platform !== "linux") {
    throw new Error(`xvfb is only supported on Linux (current platform: ${platform})`);
  }
  return cfg;
}

/**
 * Opt-in "headful under a virtual display" preset: spread into launch options to run a real (non-headless)
 * browser, using Xvfb on Linux when no DISPLAY is available. Never applied implicitly.
 */
export function headfulPreset() {
  return { headless: false, xvfb: "auto" };
}

function findFreeDisplayNumber() {
  const start = 99 + Math.floor(Math.random() * 400);
  for (let offset = 0; offset < 500; offset++) {
    const candidate = 99 + ((start - 99 + offset) % 800);
    if (!existsSync(`/tmp/.X11-unix/X${candidate}`) && !existsSync(`/tmp/.X${candidate}-lock`)) {
      return candidate;
    }
  }
  throw new Error("Could not find a free X11 display number for Xvfb");
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildXauthorityEntry(displayNum) {
  const host = Buffer.from(os.hostname(), "utf8");
  const num = Buffer.from(String(displayNum), "utf8");
  const name = Buffer.from("MIT-MAGIC-COOKIE-1", "utf8");
  const cookie = crypto.randomBytes(16);
  const parts = [];
  const pushStr = buf => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(buf.length, 0);
    parts.push(len, buf);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(256, 0);
  parts.push(family);
  pushStr(host);
  pushStr(num);
  pushStr(name);
  pushStr(cookie);
  return Buffer.concat(parts);
}

export async function startXvfbSession(config, { spawnFn = spawn } = {}) {
  const displayNum = findFreeDisplayNumber();
  const display = `:${displayNum}`;
  const screenSpec = `${config.width}x${config.height}x${config.depth}`;
  const xauthDir = mkdtempSync(path.join(os.tmpdir(), "lc-xauth-"));
  const xauthPath = path.join(xauthDir, "Xauthority");
  writeFileSync(xauthPath, buildXauthorityEntry(displayNum), { mode: 0o600 });
  const cleanupXauth = () => {
    try { rmSync(xauthDir, { recursive: true, force: true }); } catch {}
  };
  const args = [display, "-screen", "0", screenSpec, "-nolisten", "tcp", "-auth", xauthPath];

  let stderrText = "";
  let exited = false;
  let exitCode = null;
  let spawnError = null;

  const child = spawnFn("Xvfb", args, {
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.unref?.();
  child.stderr?.unref?.();

  child.stderr?.on("data", chunk => {
    if (stderrText.length < 2048) stderrText += chunk.toString("utf8");
  });
  child.once("error", err => {
    spawnError = err;
    exited = true;
  });
  child.once("exit", code => {
    exitCode = code;
    exited = true;
  });

  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (spawnError) {
      cleanupXauth();
      if (spawnError.code === "ENOENT") {
        throw new Error(
          "Xvfb is required for headful mode without DISPLAY. Install it on Debian/Ubuntu with: sudo apt-get install -y xvfb"
        );
      }
      throw new Error(`Failed to start Xvfb: ${spawnError.message}`);
    }
    if (exited) {
      cleanupXauth();
      throw new Error(`Xvfb exited early (code ${exitCode}): ${stderrText.trim() || "unknown error"}`);
    }
    if (existsSync(socketPath)) {
      break;
    }
    await wait(50);
  }

  if (!existsSync(socketPath) && !exited) {
    try { child.kill?.("SIGTERM"); } catch {}
    const killDeadline = Date.now() + 500;
    while (!exited && Date.now() < killDeadline) await wait(25);
    if (!exited) {
      try { child.kill?.("SIGKILL"); } catch {}
    }
    cleanupXauth();
    throw new Error(`Timed out waiting for Xvfb display ${display} to become ready`);
  }

  let closed = false;
  return {
    display,
    xauthPath,
    pid: child.pid,
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (exited) return;
        try {
          child.kill?.("SIGTERM");
        } catch {
          return;
        }
        const stopDeadline = Date.now() + 1500;
        while (!exited && Date.now() < stopDeadline) {
          await wait(25);
        }
        if (!exited) {
          try {
            child.kill?.("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
      } finally {
        cleanupXauth();
      }
    },
  };
}
