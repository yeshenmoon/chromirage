// Machine-facing agent protocol for the headless toolkit.
//
// This module is the contract an AI agent drives. Every method returns a small, deterministic,
// JSON-serialisable object (or, for programmer errors, throws a tagged `AgentError`). Page-level
// failures are returned as `{ ok: false, error, hint }` so a model never has to parse a stack trace.
//
// Design rules, in order:
//   1. Headless only. A visible window is a hard failure unless the operator opted in with
//      LC_ALLOW_HEADFUL=1, because a stolen desktop focus breaks the caller's machine.
//   2. Refs are short (`e1`, `e2`, ...), stable inside one document, and never reused across a
//      navigation. A stale ref is an error, never a click on whatever now owns that index.
//   3. Every response is capped. A model that gets a truncated page is told `truncated: true`.
//
// See docs/AGENT.md for the wire schema and examples/agents/ for copyable recipes.

import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { VERSION } from "./cli/version.js";
import { PINNED_CHROMIUM } from "./cli/paths.js";
import { classifyShield, SHIELD_VENDORS } from "./shields.js";
import { settleShield } from "./shield-wait.js";

/** Hard cap on nodes returned by one `snapshot()`. */
export const SNAPSHOT_MAX_NODES = 200;
/** Hard cap on the serialised size of one `snapshot()` response, in UTF-8 bytes. */
export const SNAPSHOT_MAX_BYTES = 20_000;
/** Hard cap on text returned by one `text()` call. */
export const MAX_TEXT_CHARS = 8_000;
/** Hard cap on a value returned by `eval()`, in UTF-8 bytes. */
export const MAX_EVAL_BYTES = 8_000;
/** Hard cap on a single snapshot field (role name, value, ...). */
const FIELD_MAX_CHARS = 120;
/** How many refs the session remembers for stale-ref detection before it forgets the oldest. */
const REF_MEMORY_LIMIT = 5_000;
/** Page-side extraction cap, before the byte/node caps are applied. */
const EXTRACT_MAX_NODES = 4_000;

const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url));

// Versions this package pins. `readPinnedVersions()` prefers a resolved Playwright install, but a
// checkout without `node_modules` must still be able to tell an agent which browser it would use.
// Reuse the one pinned-browser definition instead of restating it: a Playwright bump changes
// `PINNED_CHROMIUM` and this fallback follows automatically, so the two cannot drift apart.
const PINNED_FALLBACK = Object.freeze({
  playwright: PINNED_CHROMIUM.playwright,
  browserVersion: PINNED_CHROMIUM.version,
  revision: PINNED_CHROMIUM.revision,
});

// The dist build replaces `__LC_BLOCKED_TARGETS__` with the JSON text of bench/blocked-targets.json.
// A bare single-file SEA binary has no package directory to read from, so without this copy it would
// report `blockedTargets: []` — telling an agent that nothing is known to be impossible, which is the
// opposite of the manifest's job. Guarded with `typeof` so an un-defined source checkout still works.
const EMBEDDED_BLOCKED_TARGETS =
  typeof __LC_BLOCKED_TARGETS__ !== "undefined" ? __LC_BLOCKED_TARGETS__ : null;

// A source checkout reads assets from PACKAGE_DIR. A Node SEA binary has no package directory, so
// the same files are staged next to it (`lib/lc` by the packaging build, or `LC_LIB_DIR`); search
// those locations instead of silently returning an empty manifest.
function assetDirs() {
  const dirs = [PACKAGE_DIR];
  if (process.env.LC_LIB_DIR) dirs.push(process.env.LC_LIB_DIR);
  const execDir = path.dirname(process.execPath);
  dirs.push(execDir, path.join(execDir, "..", "lib", "lc"), path.join(execDir, "lib", "lc"));
  return [...new Set(dirs.filter(Boolean))];
}

function readAsset(relative) {
  for (const dir of assetDirs()) {
    try {
      return readFileSync(path.join(dir, relative), "utf8");
    } catch {
      /* try the next layout */
    }
  }
  return null;
}

function playwrightPackagePath() {
  const bases = [import.meta.url];
  for (const dir of assetDirs()) bases.push(path.join(dir, "noop.cjs"));
  for (const base of bases) {
    try {
      return createRequire(base).resolve("playwright/package.json");
    } catch {
      /* try the next layout */
    }
  }
  return null;
}

/**
 * A protocol-level failure that must not be silently swallowed.
 *
 * Methods normally return `{ok:false,error,hint}`. This class is reserved for programmer/setup
 * errors (headful refused, invalid constructor options) that should stop the caller immediately.
 */
export class AgentError extends Error {
  /**
   * @param {string} code machine-readable code, e.g. `HEADFUL_REFUSED`
   * @param {string} hint one sentence telling the caller what to do next
   * @param {Error} [cause]
   */
  constructor(code, hint, cause) {
    super(`${code}: ${hint}`);
    this.name = "AgentError";
    this.code = code;
    this.hint = hint;
    if (cause) this.cause = cause;
  }

  /** @returns {{ok:false, error:string, hint:string}} */
  toJSON() {
    return { ok: false, error: this.code, hint: this.hint };
  }
}

/**
 * Refuse to launch a visible window unless the operator explicitly allowed it.
 *
 * The toolkit is headless-only by product decision: visible windows steal desktop focus from the
 * human at the machine. This check runs before any browser is spawned.
 *
 * @param {object} [options]
 * @param {boolean} [options.headless=true]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {string} [options.platform=process.platform]
 * @returns {true}
 * @throws {AgentError} `HEADFUL_REFUSED` when headful was requested without `LC_ALLOW_HEADFUL=1`
 */
export function assertHeadlessSafe({ headless = true, env = process.env, platform = process.platform } = {}) {
  if (headless === true) return true;
  if (headless !== false) {
    throw new AgentError("BAD_ARGUMENT", "headless must be a boolean (it defaults to true).");
  }
  if (env && env.LC_ALLOW_HEADFUL === "1") return true;
  throw new AgentError(
    "HEADFUL_REFUSED",
    `Refusing to open a visible browser on ${platform}: this toolkit is headless-only by design. ` +
      "Set LC_ALLOW_HEADFUL=1 only when you are the person at the machine and understand that a window will take focus."
  );
}

/**
 * Resolve launch options for the headless guarantee.
 *
 * Headful is only reachable after `assertHeadlessSafe`. On Linux without `DISPLAY`, a permitted
 * headful run uses the existing Xvfb helper (`runtime.js`) instead of opening a window on the host.
 *
 * @param {object} options
 * @param {boolean} [options.headless=true]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {string} [options.platform=process.platform]
 * @returns {{headless:boolean, xvfb:("auto"|undefined)}}
 */
export function resolveHeadlessLaunch({ headless = true, env = process.env, platform = process.platform } = {}) {
  assertHeadlessSafe({ headless, env, platform });
  const virtualDisplay = headless === false && platform === "linux" && !env?.DISPLAY;
  return { headless: headless !== false, xvfb: virtualDisplay ? "auto" : undefined };
}

function field(value, fallback = "") {
  if (value === undefined || value === null) return fallback;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > FIELD_MAX_CHARS ? `${text.slice(0, FIELD_MAX_CHARS - 1)}…` : text;
}

function failure(error, hint, extra = {}) {
  return { ok: false, error, hint, ...extra };
}

function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}

/** Best-effort description of an exception for a protocol response (never a stack trace). */
function describeError(error) {
  const message = error && error.message ? String(error.message) : String(error ?? "unknown error");
  return message.replace(/\s+/g, " ").trim().slice(0, 300);
}

function isNavigationRace(error) {
  const message = describeError(error);
  return /execution context was destroyed|navigat|frame was detached|target closed/i.test(message);
}

/**
 * Read the pinned Playwright/Chromium versions without importing Playwright at module load.
 *
 * A resolved Playwright install wins, because that is what would actually launch. When the package
 * is not installed (a bare checkout, a docs build), fall back to the exact versions this package
 * pins in `package.json` / the shipped browser revision instead of reporting `null`.
 *
 * @returns {{playwright:string|null, chromium:string|null, revision:string|null}}
 */
export function readPinnedVersions({ resolvePlaywright = playwrightPackagePath, declaredPlaywright = readDeclaredPlaywrightVersion } = {}) {
  const fallback = {
    playwright: declaredPlaywright(),
    chromium: PINNED_FALLBACK.browserVersion,
    revision: PINNED_FALLBACK.revision,
  };
  try {
    const playwrightPkg = resolvePlaywright();
    if (!playwrightPkg) return fallback;
    const version = JSON.parse(readFileSync(playwrightPkg, "utf8")).version;
    const browsersPath = path.join(path.dirname(playwrightPkg), "..", "playwright-core", "browsers.json");
    const browsers = JSON.parse(readFileSync(browsersPath, "utf8"));
    const chromium = (browsers.browsers || []).find(entry => entry.name === "chromium");
    return {
      playwright: version || fallback.playwright,
      chromium: chromium?.browserVersion ?? fallback.chromium,
      revision: chromium?.revision ?? fallback.revision,
    };
  } catch {
    return fallback;
  }
}

export function readDeclaredPlaywrightVersion({ readManifest = () => readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8") } = {}) {
  try {
    const pkg = JSON.parse(readManifest());
    if (pkg.dependencies?.playwright) return pkg.dependencies.playwright;
  } catch {
    /* a bare SEA binary has no package.json staged next to it */
  }
  // No manifest to read (single-file binary): report the version this build pins rather than null.
  return PINNED_FALLBACK.playwright;
}

function normalizeBlockedTargets(parsed) {
  return (parsed.blocked || []).map(entry => ({
    id: entry.id,
    vendor: entry.vendor,
    url: entry.url,
    reason: entry.reason,
  }));
}

/**
 * Resolve the measured blocked-target list and report where it came from.
 *
 * The filesystem layout is authoritative (so a user can override a shipped list); the copy embedded
 * at build time is only a fallback for a bare SEA binary that has no files next to it. A malformed
 * embed degrades to an empty list instead of crashing the CLI.
 *
 * Exported for tests; it is not part of the agent wire protocol.
 *
 * @param {object} [options]
 * @param {(relative: string) => (string|null)} [options.read] asset reader
 * @param {string|null} [options.embedded] JSON text compiled into the bundle
 * @returns {{targets: object[], source: "filesystem"|"embedded"|null}}
 */
export function resolveBlockedTargets({ read = readAsset, embedded = EMBEDDED_BLOCKED_TARGETS } = {}) {
  let raw = null;
  try {
    raw = read(path.join("bench", "blocked-targets.json"));
  } catch {
    /* a missing/unreadable asset falls through to the embedded copy */
  }
  if (typeof raw === "string" && raw.length > 0) {
    try {
      return { targets: normalizeBlockedTargets(JSON.parse(raw)), source: "filesystem" };
    } catch {
      /* a malformed on-disk override falls through to the embedded copy */
    }
  }
  if (typeof embedded === "string" && embedded.length > 0) {
    try {
      return { targets: normalizeBlockedTargets(JSON.parse(embedded)), source: "embedded" };
    } catch {
      /* a malformed embed must not break the manifest */
    }
  }
  return { targets: [], source: null };
}

function readPackageVersion() {
  try {
    const raw = readAsset("package.json");
    if (raw) return JSON.parse(raw).version || null;
    // The SEA staging layout ships a plain VERSION file instead of package.json.
    const version = readAsset("VERSION");
    // A bare SEA binary has no staged assets; the bundle already contains the compiled-in version.
    return version ? version.trim() || null : VERSION;
  } catch {
    return VERSION || null;
  }
}

/** The command table shared by `capabilities()` and docs/AGENT.md. */
export const AGENT_COMMANDS = Object.freeze({
  open: { args: { url: "string" }, returns: "{ok,url,status,vendor,challenge}", description: "Navigate the single page and classify the shield it hit." },
  snapshot: { args: {}, returns: "{ok,url,title,truncated,nodes:[{ref,role,name,value?,depth}]}", description: "Compact accessibility-style tree with stable refs." },
  click: { args: { ref: "string" }, returns: "{ok,changed}", description: "Click the element a snapshot ref points at." },
  fill: { args: { ref: "string", text: "string" }, returns: "{ok,changed}", description: "Set a text field and dispatch input/change." },
  press: { args: { ref: "string", key: "string" }, returns: "{ok,changed}", description: "Focus a ref and press a Playwright key name." },
  select: { args: { ref: "string", value: "string" }, returns: "{ok,changed}", description: "Choose an <option> by value or visible text." },
  text: { args: { ref: "string?" }, returns: "{ok,text,truncated}", description: "Read page or element text, capped at 8000 chars." },
  attr: { args: { ref: "string", name: "string" }, returns: "{ok,value}", description: "Read one attribute." },
  eval: { args: { fn: "string" }, returns: "{ok,value,truncated?}", description: "Run a page function. Disabled unless LC_ALLOW_EVAL=1." },
  screenshot: { args: { fullPage: "boolean?" }, returns: "{ok,path}", description: "Write a PNG to a temp dir and return its path." },
  settle: { args: { target: "string?", timeoutMs: "number?" }, returns: "{ok,vendor,passed,waitedMs,reason}", description: "Run the shield settlement loop once for the current page." },
  capabilities: { args: {}, returns: "manifest", description: "Report vendors, commands, pinned browser, limits, blocked targets." },
  ping: { args: {}, returns: "{ok,pong:true}", description: "Liveness check." },
  close: { args: {}, returns: "{ok}", description: "Close the page and its browser context." },
});

/**
 * Capability manifest an agent can read before it decides what to do.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {string} [options.platform=process.platform]
 * @param {string} [options.arch=process.arch]
 * @returns {object} JSON-serialisable manifest
 */
export function getCapabilities({ env = process.env, platform = process.platform, arch = process.arch } = {}) {
  const headfulAllowed = Boolean(env && env.LC_ALLOW_HEADFUL === "1");
  const hasDisplay =
    platform === "linux" ? Boolean(env && env.DISPLAY) : platform === "darwin" || platform === "win32";
  const blocked = resolveBlockedTargets();
  return {
    ok: true,
    name: "local-chromium agent",
    package: "standard-chromium-local",
    version: readPackageVersion(),
    protocol: 1,
    headless: true,
    headlessOnly: true,
    headfulAllowed,
    virtualDisplay: platform === "linux" && !hasDisplay ? "xvfb (only after LC_ALLOW_HEADFUL=1)" : null,
    pinned: readPinnedVersions(),
    platform: { os: platform, arch, display: hasDisplay ? "available" : "none" },
    shields: {
      vendors: [...SHIELD_VENDORS],
      settlement: "settleShield (shield-wait.js)",
    },
    limits: {
      snapshotMaxNodes: SNAPSHOT_MAX_NODES,
      snapshotMaxBytes: SNAPSHOT_MAX_BYTES,
      textMaxChars: MAX_TEXT_CHARS,
      evalMaxBytes: MAX_EVAL_BYTES,
      evalEnabled: Boolean(env && env.LC_ALLOW_EVAL === "1"),
      screenshots: "written to a temp directory, never returned inline",
    },
    commands: AGENT_COMMANDS,
    blockedTargets: blocked.targets,
    blockedTargetsSource: blocked.source,
    limitations: [
      "Cloudflare Turnstile targets in blockedTargets mount inside a closed shadow root (light-DOM iframe queries see 0); the frame tree reaches and clicks the widget, but the origin still answers 403. cf_clearance is not the blocker: a warm profile received it and was still hard-blocked.",
      "Image-grid CAPTCHAs, reCAPTCHA audio challenges and e-mail/SMS verification are never solved.",
      "The session is one page in one context; there are no tabs, no downloads UI and no PDF viewer.",
      "Refs die on navigation (including same-document navigations that fire framenavigated). Re-run snapshot.",
      "eval() is disabled unless LC_ALLOW_EVAL=1 and can always be refused by the page's CSP.",
      "A benchmark failure on a blocked target is expected, not a regression.",
    ],
  };
}

/**
 * Page-side extraction. Returns document order nodes with a stable per-document `id`; the session
 * assigns refs afterwards, so the byte/node caps never depend on page-side logic.
 */
const docScript = () => ({
  title: document.title || "",
  text: (document.body && document.body.innerText) || "",
  html: document.documentElement ? String(document.documentElement.outerHTML).slice(0, 120_000) : "",
  url: String(location.href),
});

const tokenScript = () => {
  const state = window.__lcAgentState || (window.__lcAgentState = {});
  return state.doc || (state.doc = `${Date.now()}:${Math.random()}`);
};

const snapshotScript = ({ maxNodes }) => {
  const state = window.__lcAgentState || (window.__lcAgentState = {});
  if (!state.ids) state.ids = new WeakMap();
  if (!state.idSeq) state.idSeq = 0;
  if (!state.idMap) state.idMap = new Map();
  if (!state.refs) state.refs = new Map();
  if (!state.refGen) state.refGen = 0;
  const idOf = element => {
    let id = state.ids.get(element);
    if (id === undefined) {
      id = ++state.idSeq;
      state.ids.set(element, id);
      state.idMap.set(id, element);
    }
    return id;
  };
  const tags = {
    A: "link",
    BUTTON: "button",
    SELECT: "combobox",
    TEXTAREA: "textbox",
    IMG: "img",
    H1: "heading",
    H2: "heading",
    H3: "heading",
    H4: "heading",
    H5: "heading",
    H6: "heading",
    FORM: "form",
    NAV: "navigation",
    MAIN: "main",
    HEADER: "banner",
    FOOTER: "contentinfo",
    ASIDE: "complementary",
    UL: "list",
    OL: "list",
    LI: "listitem",
    TABLE: "table",
    DIALOG: "dialog",
    SUMMARY: "button",
    DETAILS: "group",
  };
  const inputRole = element => {
    const type = String(element.getAttribute("type") || "text").toLowerCase();
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "submit" || type === "button" || type === "reset" || type === "file") return "button";
    if (type === "search") return "searchbox";
    if (type === "range") return "slider";
    if (type === "hidden") return null;
    return "textbox";
  };
  const textOf = element => {
    const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
    return text.length > 120 ? text.slice(0, 119) + "…" : text;
  };
  const hidden = element => {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
    const rect = element.getBoundingClientRect();
    return rect.width <= 0 && rect.height <= 0;
  };
  const nameOf = (element, role) => {
    const label = element.getAttribute("aria-label");
    if (label) return label;
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map(id => document.getElementById(id))
        .filter(Boolean)
        .map(textOf)
        .filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (element.labels && element.labels.length) {
      const fromLabel = textOf(element.labels[0]);
      if (fromLabel) return fromLabel;
    }
    if (role === "img") return element.getAttribute("alt") || element.getAttribute("title") || "";
    if (role === "textbox" || role === "combobox" || role === "searchbox") {
      return element.getAttribute("placeholder") || element.getAttribute("title") || "";
    }
    return element.getAttribute("title") || textOf(element);
  };
  const valueOf = element => {
    if (typeof HTMLInputElement !== "undefined" && element instanceof HTMLInputElement) {
      if (element.type === "password") return "***";
      if (element.type === "checkbox" || element.type === "radio") return element.checked ? "true" : "false";
      return element.value;
    }
    if (typeof HTMLSelectElement !== "undefined" && element instanceof HTMLSelectElement) return element.value;
    if (typeof HTMLTextAreaElement !== "undefined" && element instanceof HTMLTextAreaElement) return element.value;
    return undefined;
  };
  const structural = new Set([
    "heading", "img", "list", "listitem", "table", "form", "navigation", "main", "banner",
    "contentinfo", "complementary", "dialog", "group", "alert", "status", "tabpanel",
  ]);
  const interactive = new Set([
    "link", "button", "checkbox", "radio", "textbox", "combobox", "searchbox", "slider",
    "switch", "tab", "menuitem", "option", "spinbutton",
  ]);
  const nodes = [];
  const visit = (element, depth) => {
    if (nodes.length >= maxNodes) return;
    if (!element || element.nodeType !== 1) return;
    const tag = element.tagName;
    if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "SVG", "PATH"].includes(tag)) return;
    if (element.getAttribute("aria-hidden") === "true") return;
    if (hidden(element)) return;
    let role = element.getAttribute("role");
    if (!role) {
      if (tag === "INPUT") role = inputRole(element);
      else role = tags[tag] || "";
    }
    if (role === "presentation" || role === "none") role = "";
    if (tag === "A" && !element.hasAttribute("href") && role === "link") role = "generic";
    const focusable = element.tabIndex >= 0 && element.tabIndex !== -1;
    const editable = element.hasAttribute && element.hasAttribute("contenteditable");
    const keep = role && (interactive.has(role) || structural.has(role) || editable || (role !== "generic" && focusable));
    if (keep) {
      const id = idOf(element);
      const name = nameOf(element, role);
      const value = valueOf(element);
      const node = { id, role, name: name || "", depth };
      if (value !== undefined && value !== null && String(value) !== "") node.value = String(value);
      nodes.push(node);
    }
    if (element.shadowRoot) {
      for (const child of element.shadowRoot.children) visit(child, depth + 1);
    }
    for (const child of element.children) visit(child, depth + 1);
  };
  if (document.body) visit(document.body, 0);
  return { nodes, url: String(location.href), title: document.title || "" };
};

const registerScript = ({ refs }) => {
  const state = window.__lcAgentState;
  if (!state) return { status: "missing" };
  for (const entry of refs) {
    const element = state.idMap.get(entry.id);
    if (element && element.isConnected) state.refs.set(entry.ref, element);
  }
  return { status: "ok" };
};

const actScript = ({ ref, action, text, value }) => {
  const state = window.__lcAgentState;
  const element = state && state.refs.get(ref);
  if (!element) return { status: "missing" };
  if (!element.isConnected) {
    state.refs.delete(ref);
    return { status: "detached" };
  }
  const fire = type => element.dispatchEvent(new Event(type, { bubbles: true }));
  try {
    if (action === "click") {
      element.scrollIntoView && element.scrollIntoView({ block: "center", inline: "center" });
      element.click();
      return { status: "ok" };
    }
    if (action === "focus") {
      element.focus();
      return { status: "ok" };
    }
    if (action === "fill") {
      element.focus();
      if (element.isContentEditable) {
        element.textContent = String(text ?? "");
      } else {
        const proto =
          typeof HTMLTextAreaElement !== "undefined" && element instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(element, String(text ?? ""));
        else element.value = String(text ?? "");
      }
      fire("input");
      fire("change");
      return { status: "ok" };
    }
    if (action === "select") {
      if (!element.options) return { status: "not-a-select" };
      const wanted = String(value ?? "");
      const option = Array.from(element.options).find(
        item => item.value === wanted || String(item.text || "").trim() === wanted
      );
      if (!option) return { status: "option-not-found" };
      element.value = option.value;
      fire("input");
      fire("change");
      return { status: "ok" };
    }
    return { status: "bad-action" };
  } catch (error) {
    return { status: "error", message: String((error && error.message) || error).slice(0, 200) };
  }
};

const textScript = ({ ref }) => {
  const state = window.__lcAgentState;
  let element = null;
  if (ref) {
    element = state && state.refs.get(ref);
    if (!element) return { status: "missing" };
    if (!element.isConnected) {
      state.refs.delete(ref);
      return { status: "detached" };
    }
  }
  const source = element || document.body;
  const text = (source && (source.innerText || source.textContent)) || "";
  return { status: "ok", text: String(text) };
};

const attrScript = ({ ref, name }) => {
  const state = window.__lcAgentState;
  const element = state && state.refs.get(ref);
  if (!element) return { status: "missing" };
  if (!element.isConnected) {
    state.refs.delete(ref);
    return { status: "detached" };
  }
  return { status: "ok", value: element.getAttribute(name) };
};

function allocateRef(session, elementId) {
  const key = `${session.gen}:${elementId}`;
  let ref = session.refByElement.get(key);
  if (!ref) {
    ref = `e${++session.refSeq}`;
    session.refByElement.set(key, ref);
    session.issuedRefs.set(ref, session.gen);
  }
  return ref;
}

/**
 * Build the capped snapshot payload. Exported so the caps can be tested without a browser.
 *
 * @param {Array<{id:number, role:string, name?:string, value?:string, depth?:number}>} rawNodes
 * @param {object} options
 * @param {string} [options.url]
 * @param {string} [options.title]
 * @param {number} [options.maxNodes]
 * @param {number} [options.maxBytes]
 * @param {(id:number)=>string} options.refFor
 * @returns {{result:object, kept:Array<{ref:string,id:number}>}}
 */
export function capSnapshot(
  rawNodes,
  { url = "", title = "", maxNodes = SNAPSHOT_MAX_NODES, maxBytes = SNAPSHOT_MAX_BYTES, refFor } = {}
) {
  const kept = [];
  const nodes = [];
  let truncated = false;
  const list = Array.isArray(rawNodes) ? rawNodes : [];
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index];
    if (!raw || typeof raw.id !== "number") continue;
    const node = { ref: "e00000000", role: raw.role || "generic", name: field(raw.name) };
    if (raw.value !== undefined && raw.value !== null && String(raw.value) !== "") node.value = field(raw.value);
    if (Number.isFinite(raw.depth) && raw.depth > 0) node.depth = raw.depth;
    const candidate = { ok: true, url, title, truncated: false, nodes: [...nodes, node] };
    if (nodes.length >= maxNodes || byteLength(JSON.stringify(candidate)) > maxBytes) {
      truncated = true;
      break;
    }
    const ref = refFor(raw.id);
    node.ref = ref;
    nodes.push(node);
    kept.push({ ref, id: raw.id });
  }
  if (!truncated && list.length > nodes.length) truncated = true;
  return { result: { ok: true, url, title, truncated, nodes }, kept };
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text), "utf8");
  if (buf.length <= maxBytes) return String(text);
  // Step back over UTF-8 continuation bytes (10xxxxxx) so we never emit an incomplete code point.
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function serialiseEvalValue(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    return failure("EVAL_RESULT_NOT_SERIALISABLE", "eval() must return a plain JSON value (no cycles, no functions).");
  }
  if (text === undefined) text = "null";
  if (byteLength(text) > MAX_EVAL_BYTES) {
    return { ok: true, truncated: true, value: truncateUtf8(text, MAX_EVAL_BYTES) };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: true, value: text };
  }
}

/**
 * Create a headless agent session.
 *
 * The returned object is the whole machine-facing surface. No method opens a window, no method
 * writes to stdout, and every method resolves to a small JSON-serialisable object.
 *
 * @param {object} [options]
 * @param {boolean} [options.headless=true] must stay true unless `LC_ALLOW_HEADFUL=1`
 * @param {(launchOptions:object)=>Promise<any>} [options.launch] injected context factory (tests)
 * @param {string} [options.screenshotDir] where screenshots go (default: a fresh temp dir)
 * @param {boolean} [options.allowEval] gate for `eval()` (default: `LC_ALLOW_EVAL=1`)
 * @param {number} [options.timeout=30000] navigation/action timeout in ms
 * @param {NodeJS.ProcessEnv} [options.env=process.env] environment read by the headless guard
 * @param {string} [options.platform=process.platform] platform override for tests
 * @param {...object} options.launchOptions remaining keys pass through to `launchContext`
 * @returns {object} session
 */
export function createAgentSession(options = {}) {
  const {
    headless = true,
    launch,
    screenshotDir,
    allowEval: explicitAllowEval,
    timeout = 30_000,
    env = process.env,
    platform = process.platform,
    ...launchOptions
  } = options || {};
  const allowEval = explicitAllowEval === undefined ? Boolean(env && env.LC_ALLOW_EVAL === "1") : Boolean(explicitAllowEval);

  const resolved = resolveHeadlessLaunch({ headless, env, platform });
  if (resolved.xvfb !== undefined) launchOptions.xvfb = resolved.xvfb;
  launchOptions.headless = resolved.headless;
  if (Number.isFinite(timeout) && timeout > 0) launchOptions.timeout = launchOptions.timeout ?? timeout;

  const launcher =
    typeof launch === "function"
      ? launch
      : async launchOptionsArg => {
          const { launchContext } = await import("./index.js");
          return launchContext(launchOptionsArg);
        };

  const session = {
    gen: 0,
    refSeq: 0,
    refByElement: new Map(),
    issuedRefs: new Map(),
    docToken: null,
    page: null,
    context: null,
    closed: false,
    lastStatus: null,
    lastVerdict: null,
    screenshotCounter: 0,
    launchOptions,
    timeout,
    allowEval,
    screenshotDir: screenshotDir || null,
    platform,

    /**
     * Navigate the single page and classify the shield.
     * @param {string} url
     * @returns {Promise<object>}
     */
    async open(url) {
      if (typeof url !== "string" || !url.trim()) {
        return failure("BAD_ARGUMENT", "open needs a non-empty URL string, e.g. {\"cmd\":\"open\",\"url\":\"https://example.com/\"}.");
      }
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      let response;
      try {
        const navigation = page.goto(url.trim(), { waitUntil: "domcontentloaded", timeout });
        response = typeof navigation?.then === "function" ? await navigation : navigation;
      } catch (error) {
        if (isNavigationRace(error) && page.url && page.url() !== "about:blank") {
          response = null;
        } else {
          return failure("NAVIGATION_FAILED", `Could not open ${url} (${describeError(error)}). Check the URL, the proxy and the network.`);
        }
      }
      session.gen += 1;
      session._pruneRefs();
      session.page = page;
      const status =
        typeof response?.status === "function"
          ? response.status()
          : typeof response?.status === "number"
            ? response.status
            : null;
      let doc = { title: "", text: "", html: "", url: page.url ? page.url() : url };
      try {
        const observed = await page.evaluate(docScript);
        if (observed && typeof observed === "object") doc = { ...doc, ...observed };
      } catch {
        /* a navigation race still leaves us a usable URL */
      }
      let cookies = [];
      try {
        const jar = await page.context().cookies();
        cookies = jar.map(cookie => cookie.name);
      } catch {
        /* no jar (fake page or closed context) */
      }
      let headers = {};
      try {
        headers = typeof response?.headers === "function" ? response.headers() : {};
      } catch {
        headers = {};
      }
      const verdict = classifyShield({
        url: doc.url || url,
        title: doc.title,
        html: doc.html,
        text: doc.text,
        status,
        headers,
        cookies,
      });
      session.lastStatus = status;
      session.lastVerdict = verdict;
      return {
        ok: true,
        url: doc.url || url,
        status,
        vendor: verdict.vendor,
        challenge: {
          kind: verdict.kind,
          confidence: verdict.confidence,
          embedded: verdict.embedded,
          evidence: (verdict.evidence || []).slice(0, 5),
        },
      };
    },

    /**
     * Compact accessibility-style tree.
     * @returns {Promise<object>}
     */
    async snapshot() {
      if (session.closed) return failure("SESSION_CLOSED", "Call createAgentSession() again or reopen the session.");
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      await session._syncDocument(page);
      let observed;
      try {
        observed = await page.evaluate(snapshotScript, { maxNodes: EXTRACT_MAX_NODES });
      } catch (error) {
        return failure("SNAPSHOT_FAILED", `Could not read the page (${describeError(error)}). Re-run open() first.`);
      }
      const rawNodes = Array.isArray(observed?.nodes) ? observed.nodes : [];
      const url = observed?.url || (page.url ? page.url() : "");
      const title = observed?.title || "";
      const { result, kept } = capSnapshot(rawNodes, {
        url,
        title,
        refFor: elementId => allocateRef(session, elementId),
      });
      if (kept.length) {
        try {
          await page.evaluate(registerScript, { refs: kept });
        } catch (error) {
          return failure("SNAPSHOT_FAILED", `Refs could not be registered (${describeError(error)}). Re-run open() first.`);
        }
      }
      return result;
    },

    /**
     * Click a snapshot ref.
     * @param {string} ref
     * @returns {Promise<object>}
     */
    async click(ref) {
      return session._act(ref, "click", {});
    },

    /**
     * Set a text field.
     * @param {string} ref
     * @param {string} text
     * @returns {Promise<object>}
     */
    async fill(ref, text) {
      if (typeof text !== "string") {
        return failure("BAD_ARGUMENT", "fill needs a string as the second argument, e.g. {\"cmd\":\"fill\",\"ref\":\"e3\",\"text\":\"hello\"}.");
      }
      return session._act(ref, "fill", { text });
    },

    /**
     * Focus a ref and press a key.
     * @param {string} ref
     * @param {string} key
     * @returns {Promise<object>}
     */
    async press(ref, key) {
      if (typeof key !== "string" || !key.trim() || key.length > 50) {
        return failure("BAD_ARGUMENT", "press needs a Playwright key name (for example \"Enter\" or \"Tab\").");
      }
      const focused = await session._act(ref, "focus", {});
      if (!focused.ok) return focused;
      const page = session.page;
      if (!page || typeof page.keyboard?.press !== "function") {
        return failure("PRESS_UNSUPPORTED", "The injected page has no keyboard; press() needs a real Playwright page.");
      }
      try {
        await page.keyboard.press(key);
        return { ok: true, changed: [ref] };
      } catch (error) {
        if (isNavigationRace(error)) return { ok: true, changed: [ref] };
        return failure("PRESS_FAILED", `Key "${key}" was refused (${describeError(error)}).`);
      }
    },

    /**
     * Select an option by value or visible text.
     * @param {string} ref
     * @param {string} value
     * @returns {Promise<object>}
     */
    async select(ref, value) {
      if (typeof value !== "string") {
        return failure("BAD_ARGUMENT", "select needs the option value or visible text as a string.");
      }
      return session._act(ref, "select", { value });
    },

    /**
     * Page or element text, capped.
     * @param {string} [ref]
     * @returns {Promise<object>}
     */
    async text(ref) {
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      if (ref !== undefined && ref !== null && typeof ref !== "string") {
        return failure("BAD_ARGUMENT", "text() takes an optional ref string.");
      }
      if (ref !== undefined && ref !== null) {
        const refCheck = session._checkRef(ref);
        if (refCheck) return refCheck;
        await session._syncDocument(page);
        if (session.issuedRefs.get(ref) !== session.gen) {
          return failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again.");
        }
      }
      let observed;
      try {
        observed = await page.evaluate(textScript, { ref: ref || null });
      } catch (error) {
        return failure("TEXT_FAILED", `Could not read text (${describeError(error)}).`);
      }
      if (observed?.status === "missing") return failure("UNKNOWN_REF", "No such ref. Run snapshot() again and use a ref it returned.");
      if (observed?.status === "detached") return failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again.");
      const raw = String(observed?.text ?? "");
      if (raw.length > MAX_TEXT_CHARS) {
        return { ok: true, text: raw.slice(0, MAX_TEXT_CHARS), truncated: true };
      }
      return { ok: true, text: raw, truncated: false };
    },

    /**
     * Read one attribute.
     * @param {string} ref
     * @param {string} name
     * @returns {Promise<object>}
     */
    async attr(ref, name) {
      if (typeof name !== "string" || !name.trim()) {
        return failure("BAD_ARGUMENT", "attr needs an attribute name.");
      }
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      const refCheck = session._checkRef(ref);
      if (refCheck) return refCheck;
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      await session._syncDocument(page);
      if (session.issuedRefs.get(ref) !== session.gen) {
        return failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again.");
      }
      let observed;
      try {
        observed = await page.evaluate(attrScript, { ref, name });
      } catch (error) {
        return failure("ATTR_FAILED", `Could not read attribute "${name}" (${describeError(error)}).`);
      }
      if (observed?.status === "missing") return failure("UNKNOWN_REF", "No such ref. Run snapshot() again.");
      if (observed?.status === "detached") return failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again.");
      return { ok: true, value: observed?.value ?? null };
    },

    /**
     * Run a page function. Dangerous and off by default.
     *
     * @param {string} fnSource a function expression, e.g. `"() => document.title"`
     * @returns {Promise<object>}
     */
    async eval(fnSource) {
      if (!session.allowEval) {
        return failure(
          "EVAL_DISABLED",
          "eval() is disabled. Set LC_ALLOW_EVAL=1 (or allowEval:true) only when you accept arbitrary page execution."
        );
      }
      if (typeof fnSource !== "string" || !fnSource.trim()) {
        return failure("BAD_ARGUMENT", "eval needs a JavaScript function source string.");
      }
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      try {
        const value = await page.evaluate(fnSource);
        return serialiseEvalValue(value);
      } catch (error) {
        return failure("EVAL_FAILED", `The page rejected the function (${describeError(error)}).`);
      }
    },

    /**
     * Write a PNG and return its path.
     * @param {object} [options]
     * @param {boolean} [options.fullPage=false]
     * @returns {Promise<object>}
     */
    async screenshot({ fullPage = false } = {}) {
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      if (typeof fullPage !== "boolean") {
        return failure("BAD_ARGUMENT", "screenshot.fullPage must be a boolean.");
      }
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      let directory = session.screenshotDir;
      if (!directory) {
        directory = mkdtempSync(path.join(tmpdir(), "lc-agent-"));
        session.screenshotDir = directory;
      }
      mkdirSync(directory, { recursive: true });
      const filename = `shot-${Date.now()}-${++session.screenshotCounter}.png`;
      const destination = path.join(directory, filename);
      try {
        await page.screenshot({ path: destination, fullPage });
      } catch (error) {
        return failure("SCREENSHOT_FAILED", `Could not capture the page (${describeError(error)}).`);
      }
      return { ok: true, path: destination };
    },

    /**
     * Run the existing shield settlement loop once for the current page.
     * @param {object} [options]
     * @param {string} [options.target] label echoed to the caller (usually the vendor or URL)
     * @param {number} [options.timeoutMs]
     * @returns {Promise<object>}
     */
    async settle({ target, timeoutMs } = {}) {
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      if (target !== undefined && typeof target !== "string") {
        return failure("BAD_ARGUMENT", "settle.target must be a string label (vendor or URL).");
      }
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      let report;
      try {
        report = await settleShield(page, {
          status: session.lastStatus,
          timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
        });
      } catch (error) {
        return failure("SETTLE_FAILED", `Settlement could not run (${describeError(error)}).`);
      }
      session.lastVerdict = report.verdict || session.lastVerdict;
      return {
        ok: true,
        vendor: report.verdict?.vendor ?? "none",
        passed: Boolean(report.cleared),
        waitedMs: report.waitedMs ?? 0,
        reason: report.reason ?? "unknown",
      };
    },

    /** @returns {Promise<{ok:true}>} */
    async close() {
      if (session.closed) return { ok: true };
      session.closed = true;
      const errors = [];
      try {
        if (session.page && typeof session.page.close === "function") await session.page.close();
      } catch (error) {
        errors.push(describeError(error));
      }
      try {
        if (session.context && typeof session.context.close === "function") await session.context.close();
      } catch (error) {
        errors.push(describeError(error));
      }
      session.page = null;
      session.context = null;
      session.refByElement.clear();
      session.issuedRefs.clear();
      if (errors.length) return failure("CLOSE_FAILED", `Close reported: ${errors.join("; ")}`);
      return { ok: true };
    },

    /** @returns {object} the capability manifest (no browser needed) */
    capabilities() {
      return getCapabilities({ env, platform });
    },

    /**
     * Internal: launch the context and create the page on first use.
     * @returns {Promise<{ok:true,page:any}|{ok:false,error:string,hint:string}>}
     */
    async _ensurePage() {
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      try {
        if (!session.context) {
          session.context = await launcher({ ...session.launchOptions });
        }
        if (!session.page || (typeof session.page.isClosed === "function" && session.page.isClosed())) {
          if (!session.context || typeof session.context.newPage !== "function") {
            return failure("LAUNCH_FAILED", "The context factory did not return an object with newPage().");
          }
          session.page = await session.context.newPage();
          session.gen += 1;
          session._pruneRefs();
          const page = session.page;
          if (typeof page.on === "function") {
            page.on("framenavigated", frame => {
              try {
                const main = typeof page.mainFrame === "function" ? page.mainFrame() : null;
                if (!main || frame === main) {
                  session.gen += 1;
                  session._pruneRefs();
                }
              } catch {
                session.gen += 1;
                session._pruneRefs();
              }
            });
          }
        }
        return { ok: true, page: session.page };
      } catch (error) {
        return failure("LAUNCH_FAILED", `Could not start the browser (${describeError(error)}).`);
      }
    },

    /**
     * Detect a document swap even when `framenavigated` has not reached us yet.
     *
     * `framenavigated` is asynchronous; a click can commit a new document before the listener runs.
     * The page-side token changes with the document, so comparing it catches that window and bumps
     * the generation before any ref is used.
     *
     * @param {object} page
     * @returns {Promise<void>}
     */
    async _syncDocument(page) {
      if (!page || typeof page.evaluate !== "function") return;
      let token;
      try {
        token = await page.evaluate(tokenScript);
      } catch {
        return;
      }
      if (typeof token !== "string") return;
      if (session.docToken !== null && token !== session.docToken) {
        session.gen += 1;
        session._pruneRefs();
      }
      session.docToken = token;
    },

    /** Drop ref maps that belong to older documents; `issuedRefs` keeps them for STALE_REF answers. */
    _pruneRefs() {
      for (const key of session.refByElement.keys()) {
        if (!key.startsWith(`${session.gen}:`)) session.refByElement.delete(key);
      }
      if (session.issuedRefs.size > REF_MEMORY_LIMIT) {
        const drop = session.issuedRefs.size - REF_MEMORY_LIMIT;
        let dropped = 0;
        for (const ref of session.issuedRefs.keys()) {
          session.issuedRefs.delete(ref);
          if (++dropped >= drop) break;
        }
      }
    },

    /**
     * Validate a ref before touching the page. Refs are never reused, so a stale ref cannot resolve
     * to a different element: it simply stops existing.
     * @param {string} ref
     * @returns {object|null} failure object, or null when the ref is usable
     */
    _checkRef(ref) {
      if (typeof ref !== "string" || !/^e\d+$/.test(ref)) {
        return failure("BAD_REF", "Refs look like \"e1\", \"e2\", ... Take one from the latest snapshot().");
      }
      const generation = session.issuedRefs.get(ref);
      if (generation === undefined) {
        return failure("UNKNOWN_REF", "No such ref in this session. Run snapshot() and use a ref it returned.");
      }
      if (generation !== session.gen) {
        return failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again before acting on it.");
      }
      return null;
    },

    async _act(ref, action, payload) {
      if (session.closed) return failure("SESSION_CLOSED", "The session is closed.");
      const refCheck = session._checkRef(ref);
      if (refCheck) return refCheck;
      const ensured = await session._ensurePage();
      if (!ensured.ok) return ensured;
      const { page } = ensured;
      await session._syncDocument(page);
      if (session.issuedRefs.get(ref) !== session.gen) {
        return failure("STALE_REF", "That ref belonged to an earlier document. Run snapshot() again before acting on it.");
      }
      let observed;
      try {
        observed = await page.evaluate(actScript, { ref, action, ...payload });
      } catch (error) {
        if (isNavigationRace(error)) {
          session.gen += 1;
          session._pruneRefs();
          return { ok: true, changed: [ref] };
        }
        return failure("ACTION_FAILED", `The ${action} action failed (${describeError(error)}).`);
      }
      if (observed?.status === "missing") {
        return failure("UNKNOWN_REF", "The page no longer holds that ref. Run snapshot() again.");
      }
      if (observed?.status === "detached") {
        return failure("STALE_REF", "The element was removed from the document. Run snapshot() again.");
      }
      if (observed?.status === "option-not-found") {
        return failure("OPTION_NOT_FOUND", "No <option> matched that value or visible text. Re-run snapshot() and check the select.");
      }
      if (observed?.status === "not-a-select") {
        return failure("NOT_A_SELECT", "select() only works on a <select> element.");
      }
      if (observed?.status === "error") {
        return failure("ACTION_FAILED", `The page rejected the ${action} (${field(observed.message)}).`);
      }
      if (observed?.status !== "ok") {
        return failure("ACTION_FAILED", `Unexpected page response for ${action}: ${field(observed?.status)}.`);
      }
      return { ok: true, changed: [ref] };
    },
  };

  return session;
}

/**
 * Dispatch one already-parsed protocol command against a session.
 *
 * @param {object} session
 * @param {object} message
 * @returns {Promise<object>} JSON-serialisable response
 */
export async function dispatchCommand(session, message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return failure("BAD_MESSAGE", "Each line must be one JSON object, e.g. {\"cmd\":\"snapshot\"}.");
  }
  const cmd = message.cmd;
  if (typeof cmd !== "string" || !cmd.trim()) {
    return failure("UNKNOWN_COMMAND", "Missing \"cmd\". Use one of: open, snapshot, click, fill, press, select, text, attr, eval, screenshot, settle, capabilities, ping, close.");
  }
  switch (cmd) {
    case "ping":
      return { ok: true, pong: true };
    case "capabilities":
      return typeof session.capabilities === "function" ? session.capabilities() : getCapabilities();
    case "close":
      return session.close();
    case "open": {
      if (typeof message.url !== "string" || !message.url.trim()) {
        return failure("BAD_ARGUMENT", "open needs {\"cmd\":\"open\",\"url\":\"https://...\"}.");
      }
      return session.open(message.url);
    }
    case "snapshot":
      return session.snapshot();
    case "click": {
      if (typeof message.ref !== "string") return failure("BAD_ARGUMENT", "click needs {\"cmd\":\"click\",\"ref\":\"e1\"}.");
      return session.click(message.ref);
    }
    case "fill": {
      if (typeof message.ref !== "string" || typeof message.text !== "string") {
        return failure("BAD_ARGUMENT", "fill needs {\"cmd\":\"fill\",\"ref\":\"e1\",\"text\":\"...\"}.");
      }
      return session.fill(message.ref, message.text);
    }
    case "press": {
      if (typeof message.ref !== "string" || typeof message.key !== "string") {
        return failure("BAD_ARGUMENT", "press needs {\"cmd\":\"press\",\"ref\":\"e1\",\"key\":\"Enter\"}.");
      }
      return session.press(message.ref, message.key);
    }
    case "select": {
      if (typeof message.ref !== "string" || typeof message.value !== "string") {
        return failure("BAD_ARGUMENT", "select needs {\"cmd\":\"select\",\"ref\":\"e1\",\"value\":\"...\"}.");
      }
      return session.select(message.ref, message.value);
    }
    case "text":
      return session.text(message.ref);
    case "attr": {
      if (typeof message.ref !== "string" || typeof message.name !== "string") {
        return failure("BAD_ARGUMENT", "attr needs {\"cmd\":\"attr\",\"ref\":\"e1\",\"name\":\"href\"}.");
      }
      return session.attr(message.ref, message.name);
    }
    case "eval": {
      const source = message.fn ?? message.code;
      if (typeof source !== "string") {
        return failure("BAD_ARGUMENT", "eval needs {\"cmd\":\"eval\",\"fn\":\"() => document.title\"}.");
      }
      return session.eval(source);
    }
    case "screenshot":
      return session.screenshot({ fullPage: message.fullPage === true });
    case "settle":
      return session.settle({ target: message.target, timeoutMs: message.timeoutMs });
    default:
      return failure(
        "UNKNOWN_COMMAND",
        `Unknown cmd "${field(cmd)}". Use one of: open, snapshot, click, fill, press, select, text, attr, eval, screenshot, settle, capabilities, ping, close.`
      );
  }
}

/**
 * Newline-delimited JSON line protocol.
 *
 * Reads one JSON object per input line, writes exactly one JSON object per line to `output`, and
 * writes diagnostics only to `error`. Stack traces never reach stdout.
 *
 * @param {object} options
 * @param {object} options.session an object from `createAgentSession`
 * @param {NodeJS.ReadableStream} options.input
 * @param {NodeJS.WritableStream} options.output
 * @param {NodeJS.WritableStream} [options.error]
 * @returns {Promise<{commands:number}>} resolves after input closes and every reply was written
 */
export function runLineProtocol({ session, input, output, error } = {}) {
  if (!session) throw new AgentError("NO_SESSION", "runLineProtocol needs a session.");
  const stderr = error || process.stderr;
  const rl = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });
  let chain = Promise.resolve();
  let commands = 0;

  const writeLine = payload => {
    let line;
    try {
      line = JSON.stringify(payload);
    } catch {
      line = JSON.stringify(failure("RESPONSE_NOT_SERIALISABLE", "The session returned a value JSON cannot encode."));
    }
    if (line === undefined) {
      line = JSON.stringify(failure("RESPONSE_NOT_SERIALISABLE", "The session returned undefined."));
    }
    output.write(`${line}\n`);
  };

  const handle = async line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      const reply = failure("BAD_JSON", "Send exactly one JSON object per line, e.g. {\"cmd\":\"snapshot\"}.");
      stderr.write("[lc-agent] BAD_JSON\n");
      writeLine(reply);
      return;
    }
    let reply;
    try {
      reply = await dispatchCommand(session, message);
    } catch (caught) {
      const code = caught instanceof AgentError ? caught.code : "INTERNAL";
      const hint =
        caught instanceof AgentError
          ? caught.hint
          : "The session raised an internal error. Retry once, then reopen the session if it persists.";
      stderr.write(`[lc-agent] ${code}: ${describeError(caught)}\n`);
      reply = failure(code, hint);
    }
    if (reply && reply.ok === false) {
      stderr.write(`[lc-agent] ${reply.error}: ${reply.hint}\n`);
    }
    writeLine(reply);
  };

  rl.on("line", line => {
    commands += 1;
    chain = chain.then(() => handle(line));
  });

  return new Promise(resolve => {
    rl.on("close", () => {
      chain.then(() => resolve({ commands }));
    });
  });
}
