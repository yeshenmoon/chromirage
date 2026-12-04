import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHROMIUM_TRANSIENT_ENTRIES = new Set([
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
  "lockfile",
]);

const CLEARANCE_COOKIE_NAMES = Object.freeze(["cf_clearance", "__cf_bm"]);
const COOKIE_STORE_PATHS = Object.freeze([
  ["Default", "Network", "Cookies"],
  ["Default", "Cookies"],
]);
const EXIT_CHANGE_MODES = Object.freeze(["warn", "purge", "ignore"]);

export class ProfileLockedError extends Error {
  constructor(profileName, lockInfo) {
    const pidText = lockInfo && Number.isInteger(lockInfo.pid) ? ` (held by PID ${lockInfo.pid})` : "";
    super(`Profile "${profileName}" is already locked${pidText}`);
    this.name = "ProfileLockedError";
    this.code = "PROFILE_LOCKED";
    this.profile = profileName;
    this.lock = lockInfo || null;
  }
}

export function validateProfileName(name) {
  if (typeof name !== "string" || !PROFILE_NAME_RE.test(name) || name === "." || name === "..") {
    throw new TypeError(
      `Invalid profile name "${name}": must match ${PROFILE_NAME_RE} (1-64 chars, letters/digits/._-, starting with alphanumeric)`
    );
  }
  return name;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user
    return err?.code === "EPERM";
  }
}

function readJsonSafe(filePath) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function carryClearance(meta) {
  return meta && meta.clearanceBinding && typeof meta.clearanceBinding === "object"
    ? { clearanceBinding: { ...meta.clearanceBinding } }
    : {};
}

function normalizeIdentity(label, value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function sameExitIp(a, b) {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function loadSqlite() {
  const sqlite = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:sqlite") : undefined;
  if (!sqlite?.DatabaseSync) {
    throw new Error(
      "purgeClearance needs the built-in node:sqlite module (Node >= 22.13, or Node 22.5+ with --experimental-sqlite)"
    );
  }
  return sqlite;
}

/** Delete cf_clearance / __cf_bm rows from one Chromium Cookies SQLite file. Returns the number of rows removed. */
function purgeCookieStore(file) {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const table = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'cookies'").get();
    if (!table) return 0;
    const marks = CLEARANCE_COOKIE_NAMES.map(() => "?").join(", ");
    return Number(db.prepare(`DELETE FROM cookies WHERE name IN (${marks})`).run(...CLEARANCE_COOKIE_NAMES).changes);
  } finally {
    db.close();
  }
}

function copyDirClean(src, dst, rootSrc = null) {
  const resolvedRoot = rootSrc || path.resolve(src);
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (CHROMIUM_TRANSIENT_ENTRIES.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(srcPath, dstPath, resolvedRoot);
    } else if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(srcPath);
      const resolvedTarget = path.resolve(path.dirname(srcPath), target);
      if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
        continue;
      }
      fs.symlinkSync(target, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function removeChromiumTransientLocks(userDataDir) {
  for (const name of CHROMIUM_TRANSIENT_ENTRIES) {
    const p = path.join(userDataDir, name);
    try {
      fs.unlinkSync(p);
    } catch {
      // ignore if missing
    }
  }
}

/**
 * Create a managed Chromium profile directory with PID-backed locking,
 * stale-lock cleanup, metadata tracking, cloning, and lifecycle-bound launch.
 */
export function createProfileManager(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("createProfileManager options must be an object");
  }
  const rootDir = options.rootDir
    ? path.resolve(String(options.rootDir))
    : path.join(os.homedir(), ".local-chromium", "profiles");
  const isPidAliveFn = typeof options.isPidAlive === "function" ? options.isPidAlive : isPidAlive;
  const launcher = options.launcher;
  const defaultLaunchOptions =
    options.defaultLaunchOptions && typeof options.defaultLaunchOptions === "object"
      ? { ...options.defaultLaunchOptions }
      : {};

  function profilePaths(name) {
    validateProfileName(name);
    const baseDir = path.join(rootDir, name);
    return {
      name,
      baseDir,
      userDataDir: path.join(baseDir, "user-data"),
      metadataPath: path.join(baseDir, "metadata.json"),
      lockPath: path.join(baseDir, "profile.lock"),
    };
  }

  function inspectLock(paths) {
    if (!fs.existsSync(paths.lockPath)) {
      return { locked: false, stale: false, lock: null };
    }
    const info = readJsonSafe(paths.lockPath);
    if (!info || !Number.isInteger(info.pid)) {
      return { locked: false, stale: true, lock: info };
    }
    if (info.hostname && info.hostname !== os.hostname()) {
      return { locked: true, stale: false, lock: info };
    }
    const alive = isPidAliveFn(info.pid);
    return { locked: alive, stale: !alive, lock: info };
  }

  function acquireLock(paths) {
    fs.mkdirSync(paths.baseDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.userDataDir, { recursive: true, mode: 0o700 });
    const payload = {
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(payload, null, 2) + "\n";

    for (let attempt = 0; attempt < 2; attempt++) {
      const tmpLock = `${paths.lockPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(tmpLock, serialized, { encoding: "utf8", mode: 0o600 });
        try {
          fs.linkSync(tmpLock, paths.lockPath);
        } finally {
          try { fs.unlinkSync(tmpLock); } catch {}
        }
        return payload;
      } catch (err) {
        try { fs.unlinkSync(tmpLock); } catch {}
        if (err?.code !== "EEXIST") throw err;
        const status = inspectLock(paths);
        if (status.locked) {
          throw new ProfileLockedError(paths.name, status.lock);
        }
        // Lock is stale (owner PID dead or corrupted file) — reap and retry once.
        try {
          fs.unlinkSync(paths.lockPath);
        } catch {
          // raced with another process
        }
        removeChromiumTransientLocks(paths.userDataDir);
      }
    }

    const finalStatus = inspectLock(paths);
    throw new ProfileLockedError(paths.name, finalStatus.lock);
  }

  function releaseLock(paths, expectedPid = process.pid) {
    const info = readJsonSafe(paths.lockPath);
    if (!info || (info.pid !== expectedPid && isPidAliveFn(info.pid))) {
      return false;
    }
    try {
      fs.unlinkSync(paths.lockPath);
      return true;
    } catch {
      return false;
    }
  }

  function ensure(name, meta = {}) {
    const paths = profilePaths(name);
    fs.mkdirSync(paths.userDataDir, { recursive: true });
    const existing = readJsonSafe(paths.metadataPath) || {};
    const now = new Date().toISOString();
    const next = {
      name,
      createdAt: existing.createdAt || now,
      lastUsedAt: existing.lastUsedAt || null,
      region: meta.region !== undefined ? meta.region : existing.region ?? null,
      notes: meta.notes !== undefined ? meta.notes : existing.notes ?? null,
      tags: Array.isArray(meta.tags) ? [...meta.tags] : Array.isArray(existing.tags) ? existing.tags : [],
      ...carryClearance(existing),
    };
    writeJsonAtomic(paths.metadataPath, next);
    return {
      ...next,
      baseDir: paths.baseDir,
      userDataDir: paths.userDataDir,
      ...inspectLock(paths),
    };
  }

  function get(name) {
    const paths = profilePaths(name);
    if (!fs.existsSync(paths.baseDir)) return null;
    const meta = readJsonSafe(paths.metadataPath) || { name, createdAt: null, lastUsedAt: null, region: null, notes: null, tags: [] };
    return {
      ...meta,
      name,
      baseDir: paths.baseDir,
      userDataDir: paths.userDataDir,
      ...inspectLock(paths),
    };
  }

  function getPath(name) {
    return profilePaths(name).userDataDir;
  }

  function list() {
    if (!fs.existsSync(rootDir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!PROFILE_NAME_RE.test(entry.name)) continue;
      const item = get(entry.name);
      if (item) results.push(item);
    }
    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
  }

  function cleanupStaleLocks() {
    const cleaned = [];
    if (!fs.existsSync(rootDir)) return cleaned;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !PROFILE_NAME_RE.test(entry.name)) continue;
      const paths = profilePaths(entry.name);
      const status = inspectLock(paths);
      if (status.stale) {
        try {
          fs.unlinkSync(paths.lockPath);
        } catch {
          // ignore
        }
        removeChromiumTransientLocks(paths.userDataDir);
        cleaned.push(entry.name);
      }
    }
    return cleaned;
  }

  function clone(sourceName, targetName, { allowLocked = false } = {}) {
    const src = profilePaths(sourceName);
    const dst = profilePaths(targetName);
    if (!fs.existsSync(src.userDataDir)) {
      throw new Error(`Source profile "${sourceName}" does not exist`);
    }
    if (fs.existsSync(dst.baseDir)) {
      throw new Error(`Target profile "${targetName}" already exists`);
    }
    const srcLock = inspectLock(src);
    if (srcLock.locked && !allowLocked) {
      throw new ProfileLockedError(sourceName, srcLock.lock);
    }
    copyDirClean(src.userDataDir, dst.userDataDir);
    const srcMeta = readJsonSafe(src.metadataPath) || {};
    const now = new Date().toISOString();
    const meta = {
      name: targetName,
      createdAt: now,
      lastUsedAt: null,
      clonedFrom: sourceName,
      region: srcMeta.region ?? null,
      notes: srcMeta.notes ?? null,
      tags: Array.isArray(srcMeta.tags) ? [...srcMeta.tags] : [],
      ...carryClearance(srcMeta),
    };
    writeJsonAtomic(dst.metadataPath, meta);
    return get(targetName);
  }

  function remove(name, { force = false } = {}) {
    const paths = profilePaths(name);
    if (!fs.existsSync(paths.baseDir)) return false;
    const status = inspectLock(paths);
    if (status.locked && !force) {
      throw new ProfileLockedError(name, status.lock);
    }
    fs.rmSync(paths.baseDir, { recursive: true, force: true });
    return true;
  }

  function readClearanceBinding(paths) {
    const binding = (readJsonSafe(paths.metadataPath) || {}).clearanceBinding;
    if (!binding || typeof binding !== "object") return null;
    return {
      exitIp: binding.exitIp ?? null,
      userAgent: binding.userAgent ?? null,
      capturedAt: binding.capturedAt ?? null,
    };
  }

  /**
   * Explicitly record the exit IP and User-Agent a profile's Cloudflare clearance was obtained with.
   * Never called automatically.
   */
  function recordClearanceBinding(name, { exitIp, userAgent } = {}) {
    const paths = profilePaths(name);
    if (!fs.existsSync(paths.baseDir)) {
      throw new Error(`Profile "${name}" does not exist`);
    }
    const binding = {
      exitIp: normalizeIdentity("exitIp", exitIp),
      userAgent: normalizeIdentity("userAgent", userAgent),
      capturedAt: new Date().toISOString(),
    };
    const existing = readJsonSafe(paths.metadataPath) || { name, createdAt: null, lastUsedAt: null, region: null, notes: null, tags: [] };
    writeJsonAtomic(paths.metadataPath, { ...existing, clearanceBinding: binding });
    return { ...binding };
  }

  function getClearanceBinding(name) {
    const paths = profilePaths(name);
    if (!fs.existsSync(paths.baseDir)) return null;
    return readClearanceBinding(paths);
  }

  /**
   * Advisory, read-only comparison of the current exit IP / User-Agent against the recorded binding.
   * Only the fields supplied in `current` are compared.
   */
  function checkClearanceBinding(name, current = {}) {
    const paths = profilePaths(name);
    if (!fs.existsSync(paths.baseDir)) {
      return { bound: false, matches: false, reason: "profile does not exist", stored: null };
    }
    return compareClearance(readClearanceBinding(paths), current);
  }

  function compareClearance(stored, current) {
    if (!current || typeof current !== "object") {
      throw new TypeError("checkClearanceBinding expects { exitIp?, userAgent? }");
    }
    if (!stored) {
      return { bound: false, matches: false, reason: "no clearance binding recorded", stored: null };
    }
    const hasIp = current.exitIp !== undefined && current.exitIp !== null;
    const hasUa = current.userAgent !== undefined && current.userAgent !== null;
    if (!hasIp && !hasUa) {
      return { bound: true, matches: false, reason: "no current exitIp/userAgent provided; cannot compare", stored };
    }
    const problems = [];
    if (hasIp && !(typeof stored.exitIp === "string" && sameExitIp(stored.exitIp, normalizeIdentity("exitIp", current.exitIp)))) {
      problems.push(`exit IP changed (recorded ${stored.exitIp}, current ${String(current.exitIp).trim()})`);
    }
    if (hasUa && stored.userAgent !== normalizeIdentity("userAgent", current.userAgent)) {
      problems.push("User-Agent changed");
    }
    if (problems.length) {
      return {
        bound: true,
        matches: false,
        reason: `${problems.join("; ")}; cf_clearance is bound to the exit IP and User-Agent it was issued for and will not be valid here`,
        stored,
      };
    }
    const compared = [hasIp ? "exit IP" : null, hasUa ? "User-Agent" : null].filter(Boolean).join(" and ");
    return { bound: true, matches: true, reason: `${compared} match the recorded binding`, stored };
  }

  function purgeUnlocked(paths) {
    const stores = [];
    let purged = 0;
    for (const segments of COOKIE_STORE_PATHS) {
      const file = path.join(paths.userDataDir, ...segments);
      if (!fs.existsSync(file)) continue;
      const deleted = purgeCookieStore(file);
      purged += deleted;
      stores.push({ path: file, deleted });
    }
    const existing = readJsonSafe(paths.metadataPath);
    const bindingCleared = Boolean(existing && existing.clearanceBinding);
    if (bindingCleared) {
      const { clearanceBinding: _dropped, ...rest } = existing;
      writeJsonAtomic(paths.metadataPath, rest);
    }
    return { profile: paths.name, exists: true, purged, stores, bindingCleared };
  }

  /**
   * Opt-in: delete cf_clearance and __cf_bm cookie rows from the profile's persisted Cookies SQLite store
   * (user-data/Default/Network/Cookies, and user-data/Default/Cookies on older layouts) and drop the recorded
   * binding. Offline; refuses a locked profile; a no-op when the profile or cookie store does not exist.
   */
  function purgeClearance(name) {
    const paths = profilePaths(name);
    if (!fs.existsSync(paths.baseDir)) {
      return { profile: name, exists: false, purged: 0, stores: [], bindingCleared: false };
    }
    const status = inspectLock(paths);
    if (status.locked) throw new ProfileLockedError(name, status.lock);
    acquireLock(paths);
    try {
      return purgeUnlocked(paths);
    } finally {
      releaseLock(paths, process.pid);
    }
  }

  async function launch(name, overrides = {}) {
    if (typeof launcher !== "function") {
      throw new Error("ProfileManager requires a launcher function (pass launchPersistentContext)");
    }
    const paths = profilePaths(name);
    const requested = { ...defaultLaunchOptions, ...overrides };
    if (requested.onExitChange !== undefined && !EXIT_CHANGE_MODES.includes(requested.onExitChange)) {
      throw new TypeError(`onExitChange must be one of ${EXIT_CHANGE_MODES.map(m => `"${m}"`).join(", ")}`);
    }
    if (requested.exitIp !== undefined) normalizeIdentity("exitIp", requested.exitIp);
    acquireLock(paths);

    try {
      const existing = readJsonSafe(paths.metadataPath) || {};
      const now = new Date().toISOString();
      const mergedOptions = {
        ...defaultLaunchOptions,
        ...overrides,
      };
      const { onExitChange = "ignore", exitIp: currentExitIp } = mergedOptions;
      delete mergedOptions.onExitChange;
      delete mergedOptions.exitIp;
      let clearanceCheck = null;
      if (onExitChange !== "ignore") {
        if (currentExitIp === undefined && mergedOptions.userAgent === undefined) {
          throw new TypeError(`onExitChange "${onExitChange}" needs exitIp and/or userAgent to compare against the recorded binding`);
        }
        clearanceCheck = compareClearance(readClearanceBinding(paths), {
          exitIp: currentExitIp,
          userAgent: mergedOptions.userAgent,
        });
        if (clearanceCheck.bound && !clearanceCheck.matches) {
          if (onExitChange === "purge") {
            clearanceCheck = { ...clearanceCheck, purge: purgeUnlocked(paths) };
          } else {
            process.emitWarning(`Profile "${name}": ${clearanceCheck.reason}`, {
              type: "ClearanceBindingWarning",
              code: "LOCAL_CHROMIUM_CLEARANCE_BINDING",
            });
          }
        }
      }
      const existingForWrite = clearanceCheck?.purge?.bindingCleared ? { ...existing, clearanceBinding: undefined } : existing;
      if (mergedOptions.region === undefined && existing.region) {
        mergedOptions.region = existing.region;
      }
      writeJsonAtomic(paths.metadataPath, {
        name,
        createdAt: existing.createdAt || now,
        lastUsedAt: now,
        region: mergedOptions.region ?? existing.region ?? null,
        notes: existing.notes ?? null,
        tags: Array.isArray(existing.tags) ? existing.tags : [],
        ...carryClearance(existingForWrite),
      });

      const context = await launcher(paths.userDataDir, mergedOptions);
      let released = false;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        releaseLock(paths, process.pid);
      };

      const originalClose = context.close.bind(context);
      context.close = async (...args) => {
        try {
          return await originalClose(...args);
        } finally {
          releaseOnce();
        }
      };
      if (typeof context.once === "function") {
        context.once("close", releaseOnce);
      } else if (typeof context.on === "function") {
        context.on("close", releaseOnce);
      }
      context.profileName = name;
      context.profileDir = paths.userDataDir;
      if (clearanceCheck) context.clearanceCheck = clearanceCheck;
      return context;
    } catch (err) {
      releaseLock(paths, process.pid);
      throw err;
    }
  }

  return {
    rootDir,
    ensure,
    get,
    getPath,
    list,
    clone,
    delete: remove,
    remove,
    cleanupStaleLocks,
    recordClearanceBinding,
    getClearanceBinding,
    checkClearanceBinding,
    purgeClearance,
    launch,
    acquireLock: name => acquireLock(profilePaths(name)),
    releaseLock: name => releaseLock(profilePaths(name)),
  };
}
