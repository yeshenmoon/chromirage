// Real implementations for every side effect the CLI needs. Tests build the same object with
// fakes, so no unit test opens a browser, touches the network, or deletes a real path.

import { spawn } from "node:child_process";
import { statSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir as osHomedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { probeBrowser } from "./browser.js";
import { CliError } from "./errors.js";
import {
  PINNED_CHROMIUM,
  browserCacheRoot,
  candidateLibDirs,
  configRoot,
  dirnameOf,
  findLibDir,
  profileRoot,
  resolveTarget,
  tryResolveTarget,
} from "./paths.js";

function detectSea() {
  try {
    return createRequire(process.execPath)("node:sea").isSea();
  } catch {
    return false;
  }
}

function runProcess(file, args, { timeoutMs = 8000, env = process.env } = {}) {
  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child;
    try {
      child = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error.message, error });
      return;
    }
    const finish = (code, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, error });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish(-1, new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on("data", chunk => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", chunk => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", error => finish(-1, error));
    child.once("exit", code => finish(code ?? -1));
  });
}

function spawnInherit(file, args, { env = process.env, cwd = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, stdio: "inherit", windowsHide: false });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code: code ?? 1, signal }));
  });
}

function pathSize(targetPath) {
  let total = 0;
  let entry;
  try {
    entry = statSync(targetPath);
  } catch {
    return 0;
  }
  if (entry.isFile()) return entry.size;
  if (!entry.isDirectory()) return 0;
  let names;
  try {
    names = readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const name of names) {
    total += pathSize(join(targetPath, name.name));
  }
  return total;
}

function defaultCheckDownloadHost({ url = "https://cdn.playwright.dev/", timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { method: "HEAD", redirect: "follow", signal: controller.signal })
    .then(response => ({ ok: response.ok || response.status === 403 || response.status === 405, status: response.status }))
    .catch(error => ({ ok: false, error: error?.name === "AbortError" ? `timed out after ${timeoutMs}ms` : error.message }))
    .finally(() => clearTimeout(timer));
}

/**
 * Build the dependency object. `overrides` replaces any entry; tests pass only the pieces they
 * exercise. All paths and runtimes are resolved from the injected environment, not globals.
 */
export function createDeps(overrides = {}) {
  const platform = overrides.platform ?? process.platform;
  const arch = overrides.arch ?? process.arch;
  const env = overrides.env ?? process.env;
  const home = overrides.homedir ?? osHomedir();
  const execPath = overrides.execPath ?? process.execPath;
  const argv = overrides.argv ?? process.argv;
  const isSea = overrides.isSea ?? detectSea();
  const libDir =
    overrides.libDir ??
    findLibDir({
      existsSync,
      candidates: candidateLibDirs({ execPath, argv1: argv[1], isSea, env }),
    });
  const argvDir = argv[1] ? dirnameOf(argv[1]) : "";
  const requireBase = libDir || (isAbsolute(argvDir) ? argvDir : process.cwd());
  const runtimeRequire = createRequire(join(requireBase, "noop.cjs"));
  const target = tryResolveTarget(platform, arch);
  const entryDir = !isSea && argv[1] ? dirnameOf(argv[1]) : libDir || process.cwd();

  const defaults = {
    platform,
    arch,
    env,
    homedir: home,
    execPath,
    argv,
    isSea,
    libDir,
    runtimeRequire,
    target,
    resolveTarget: () => resolveTarget(platform, arch),
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: Boolean(process.stdout.isTTY),
    existsSync,
    readFileSync,
    pathSize,
    removePath: targetPath => rm(targetPath, { recursive: true, force: true }),
    ensureDir: dir => mkdirSync(dir, { recursive: true }),
    browserCacheDir: () => browserCacheRoot({ platform, env, homedir: home }),
    configDir: () => configRoot({ platform, env, homedir: home }),
    profilesDir: () => profileRoot({ platform, env, homedir: home }),
    benchCliPath: () => join(entryDir, "benchmark-cli.mjs"),
    loadCore: () => import("../index.js"),
    loadBench: () => import("../benchmark-cli.mjs"),
    async probeProxy(server) {
      const { probeProxyEndpoint, resolveProxyPlan } = await import("../proxy.js");
      const plan = resolveProxyPlan(server, undefined, { allowEnv: false, label: "--proxy" });
      const upstream = plan.httpsUpstream || plan.httpUpstream;
      if (!upstream || upstream.disabled) {
        return { ok: false, error: "no usable proxy endpoint in the supplied URL" };
      }
      return probeProxyEndpoint(upstream, { timeoutMs: 3000 });
    },
    runProcess,
    spawnInherit,
    checkDownloadHost: defaultCheckDownloadHost,
    nodeVersion: process.version,
    nodeExecutable: execPath,
    async loadPlaywright() {
      try {
        return await import("playwright");
      } catch (error) {
        try {
          return runtimeRequire("playwright");
        } catch {
          throw new CliError(
            `Playwright runtime not found (looked for node_modules/playwright next to ${libDir || requireBase}).`,
            {
              code: "LC_PLAYWRIGHT_MISSING",
              fix:
                "Reinstall lc from a release package, or point LC_LIB_DIR at a directory containing node_modules/playwright " +
                "(for the portable bundle: `npm install playwright@1.65.1` and set LC_LIB_DIR).",
            }
          );
        }
      }
    },
    playwrightDir() {
      try {
        return dirnameOf(runtimeRequire.resolve("playwright/package.json"));
      } catch {
        return null;
      }
    },
    playwrightVersion() {
      try {
        const pkg = JSON.parse(runtimeRequire("playwright/package.json"));
        return pkg.version || PINNED_CHROMIUM.playwright;
      } catch {
        return PINNED_CHROMIUM.playwright;
      }
    },
    loadPlaywrightRegistry() {
      try {
        const coreDir = dirnameOf(runtimeRequire.resolve("playwright-core/package.json"));
        return runtimeRequire(join(coreDir, "lib", "coreBundle.js")).registry;
      } catch {
        return null;
      }
    },
    async installChromiumImpl({ force = false } = {}) {
      const registry = this.loadPlaywrightRegistry();
      if (!registry) {
        throw new CliError("Cannot locate Playwright's browser registry to download Chromium.", {
          code: "LC_PLAYWRIGHT_MISSING",
          fix: "Reinstall lc, then run `lc install-browser` again.",
        });
      }
      if (!this.isSea && this.playwrightDir()) {
        const cli = join(this.playwrightDir(), "cli.js");
        if (this.existsSync(cli)) {
          const args = [cli, "install", PINNED_CHROMIUM.name];
          if (force) args.push("--force");
          const result = await this.spawnInherit(this.nodeExecutable, args, { env: this.env });
          if (result.code !== 0) {
            throw new CliError(`Playwright browser install exited with code ${result.code}.`, {
              code: "LC_INSTALL_FAILED",
              fix: "Check your network/proxy, then run `lc install-browser` again.",
            });
          }
          return;
        }
      }
      const executables = registry.registry
        .executables()
        .filter(item => item.name === PINNED_CHROMIUM.name || item.name === PINNED_CHROMIUM.headlessShell.name);
      if (executables.length === 0) {
        throw new CliError("Playwright does not expose a Chromium executable to install.", {
          code: "LC_INSTALL_FAILED",
          fix: "This lc build does not match the bundled Playwright; reinstall lc from a release.",
        });
      }
      await registry.registry.install(executables, force);
    },
  };

  const deps = { ...defaults, ...overrides, target: overrides.target ?? target };
  if (!overrides.probeBrowser) deps.probeBrowser = () => probeBrowser(deps);
  return deps;
}
