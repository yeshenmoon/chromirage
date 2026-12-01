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
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (CHROMIUM_TRANSIENT_ENTRIES.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(srcPath, dstPath);
    } else if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(srcPath);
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
    const alive = isPidAliveFn(info.pid);
    return { locked: alive, stale: !alive, lock: info };
  }

  function acquireLock(paths) {
    fs.mkdirSync(paths.baseDir, { recursive: true });
    fs.mkdirSync(paths.userDataDir, { recursive: true });
    const payload = {
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(paths.lockPath, "wx");
        try {
          fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
        } finally {
          fs.closeSync(fd);
        }
        return payload;
      } catch (err) {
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
    if (info && info.pid !== expectedPid && isPidAliveFn(info.pid)) {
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

  async function launch(name, overrides = {}) {
    if (typeof launcher !== "function") {
      throw new Error("ProfileManager requires a launcher function (pass launchPersistentContext)");
    }
    const paths = profilePaths(name);
    acquireLock(paths);

    try {
      const existing = readJsonSafe(paths.metadataPath) || {};
      const now = new Date().toISOString();
      const mergedOptions = {
        ...defaultLaunchOptions,
        ...overrides,
      };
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
    launch,
    acquireLock: name => acquireLock(profilePaths(name)),
    releaseLock: name => releaseLock(profilePaths(name)),
  };
}
