import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { describe, it } from "node:test";

import {
  AgentError,
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_MAX_NODES,
  assertHeadlessSafe,
  capSnapshot,
  createAgentSession,
  dispatchCommand,
  getCapabilities,
  resolveBlockedTargets,
  readDeclaredPlaywrightVersion,
  readPinnedVersions,
  resolveHeadlessLaunch,
  runLineProtocol,
} from "../agent.js";
import { PINNED_CHROMIUM } from "../cli/paths.js";

function makePage({ nodes = [], document = {}, status = 200, actStatus = "ok", text = "page text", headers = {} } = {}) {
  const listeners = new Map();
  const page = {
    nodes,
    document: {
      title: "Example Domain",
      text: "Example Domain",
      html: "<html><body><h1>Example Domain</h1></body></html>",
      url: "https://example.com/",
      ...document,
    },
    status,
    actStatus,
    text,
    headers,
    docToken: "doc-1",
    actCalls: 0,
    registered: [],
    evalResult: { answer: 42 },
  };
  page.evaluate = async (fn, arg) => {
    if (typeof fn === "string") return page.evalResult;
    switch (fn.name) {
      case "docScript":
        return page.document;
      case "tokenScript":
        return page.docToken;
      case "snapshotScript":
        return { nodes: page.nodes, url: page.document.url, title: page.document.title };
      case "registerScript":
        page.registered.push(...(arg?.refs || []));
        return { status: "ok" };
      case "actScript":
        page.actCalls += 1;
        return { status: page.actStatus };
      case "textScript":
        return { status: "ok", text: page.text };
      case "attrScript":
        return { status: "ok", value: "https://example.com/" };
      default:
        throw new Error(`fake page does not implement ${fn.name}`);
    }
  };
  page.goto = async () => ({ status: () => page.status, headers: () => page.headers });
  page.context = () => ({ cookies: async () => [] });
  page.on = (name, callback) => listeners.set(name, callback);
  page.mainFrame = () => "main";
  page.url = () => page.document.url;
  page.isClosed = () => false;
  page.close = async () => {
    page.closed = true;
  };
  page.keyboard = { press: async () => {} };
  page.screenshot = async ({ path }) => {
    page.screenshotPath = path;
  };
  page.emitNavigation = () => listeners.get("framenavigated")?.("main");
  return page;
}

function makeSession(page, extra = {}) {
  const context = { newPage: async () => page, close: async () => {} };
  return createAgentSession({ launch: async () => context, env: {}, ...extra });
}

const flatNodes = (count, nameFactory = index => `Node ${index}`) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    role: "button",
    name: nameFactory(index),
    depth: index % 3,
  }));

describe("headless guarantee", () => {
  it("refuses headful without LC_ALLOW_HEADFUL=1", () => {
    assert.throws(() => assertHeadlessSafe({ headless: false, env: {} }), error => {
      assert.equal(error.code, "HEADFUL_REFUSED");
      assert.match(error.hint, /headless-only/);
      return true;
    });
    assert.throws(() => createAgentSession({ headless: false, env: {} }), /HEADFUL_REFUSED/);
  });

  it("permits headful only when the operator opted in, and virtualises Linux without DISPLAY", () => {
    assert.equal(assertHeadlessSafe({ headless: false, env: { LC_ALLOW_HEADFUL: "1" } }), true);
    assert.deepEqual(resolveHeadlessLaunch({ headless: true, env: {} }), { headless: true, xvfb: undefined });
    assert.deepEqual(
      resolveHeadlessLaunch({ headless: false, env: { LC_ALLOW_HEADFUL: "1" }, platform: "linux" }),
      { headless: false, xvfb: "auto" }
    );
    assert.deepEqual(
      resolveHeadlessLaunch({ headless: false, env: { LC_ALLOW_HEADFUL: "1", DISPLAY: ":0" }, platform: "linux" }),
      { headless: false, xvfb: undefined }
    );
  });

  it("defaults to headless in the launch options", async () => {
    const page = makePage();
    let seen = null;
    const context = { newPage: async () => page, close: async () => {} };
    const session = createAgentSession({
      launch: async options => {
        seen = options;
        return context;
      },
      env: {},
    });
    assert.equal((await session.snapshot()).ok, true);
    assert.equal(seen.headless, true);
  });
});

describe("snapshot refs and caps", () => {
  it("assigns stable short refs inside one document", async () => {
    const page = makePage({ nodes: flatNodes(3) });
    const session = makeSession(page);
    const first = await session.snapshot();
    assert.deepEqual(first.nodes.map(node => node.ref), ["e1", "e2", "e3"]);
    const second = await session.snapshot();
    assert.deepEqual(second.nodes.map(node => node.ref), ["e1", "e2", "e3"]);
    page.nodes.push({ id: 99, role: "link", name: "New link", depth: 0 });
    const third = await session.snapshot();
    assert.deepEqual(third.nodes.map(node => node.ref), ["e1", "e2", "e3", "e4"]);
  });

  it("marks truncation at the node cap", async () => {
    const page = makePage({ nodes: flatNodes(SNAPSHOT_MAX_NODES + 50) });
    const session = makeSession(page);
    const result = await session.snapshot();
    assert.equal(result.truncated, true);
    assert.equal(result.nodes.length, SNAPSHOT_MAX_NODES);
    assert.equal(result.nodes.at(-1).ref, `e${SNAPSHOT_MAX_NODES}`);
  });

  it("marks truncation at the byte cap and never exceeds it", async () => {
    const page = makePage({ nodes: flatNodes(200, index => `${index}-${"x".repeat(400)}`) });
    const session = makeSession(page);
    const result = await session.snapshot();
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= SNAPSHOT_MAX_BYTES);
    assert.ok(result.nodes.length < SNAPSHOT_MAX_NODES);
  });

  it("capSnapshot is a pure, testable cap", () => {
    let counter = 0;
    const { result, kept } = capSnapshot(flatNodes(10), { refFor: () => `e${++counter}`, maxNodes: 4 });
    assert.equal(result.nodes.length, 4);
    assert.equal(result.truncated, true);
    assert.deepEqual(kept.map(item => item.id), [1, 2, 3, 4]);
  });
});

describe("stale refs", () => {
  it("rejects a ref after navigation instead of clicking whatever replaced it", async () => {
    const page = makePage({ nodes: flatNodes(2) });
    const session = makeSession(page);
    const snapshot = await session.snapshot();
    const stale = snapshot.nodes[0].ref;
    page.emitNavigation();
    const result = await session.click(stale);
    assert.equal(result.ok, false);
    assert.equal(result.error, "STALE_REF");
    assert.equal(typeof result.hint, "string");
    assert.equal(page.actCalls, 0, "a stale ref must not reach the page");
  });

  it("detects a committed document swap even when framenavigated has not fired", async () => {
    const page = makePage({ nodes: flatNodes(2) });
    const session = makeSession(page);
    const snapshot = await session.snapshot();
    const stale = snapshot.nodes[0].ref;
    page.docToken = "doc-2";
    page.document.url = "https://example.com/next";
    const result = await session.click(stale);
    assert.equal(result.ok, false);
    assert.equal(result.error, "STALE_REF");
    assert.equal(page.actCalls, 0, "the page token must invalidate the ref before any action");
  });

  it("rejects an unknown or malformed ref with a machine code", async () => {    const page = makePage();
    const session = makeSession(page);
    assert.equal((await session.click("e999")).error, "UNKNOWN_REF");
    assert.equal((await session.click("button-1")).error, "BAD_REF");
    assert.equal(page.actCalls, 0);
  });

  it("turns a detached element into STALE_REF", async () => {
    const page = makePage({ nodes: flatNodes(1), actStatus: "detached" });
    const session = makeSession(page);
    const snapshot = await session.snapshot();
    const result = await session.click(snapshot.nodes[0].ref);
    assert.equal(result.ok, false);
    assert.equal(result.error, "STALE_REF");
  });

  it("still acts when the ref is current", async () => {
    const page = makePage({ nodes: flatNodes(1) });
    const session = makeSession(page);
    const snapshot = await session.snapshot();
    const result = await session.click(snapshot.nodes[0].ref);
    assert.deepEqual(result, { ok: true, changed: [snapshot.nodes[0].ref] });
  });
});

describe("open and shields", () => {
  it("reuses classifyShield and reports the vendor and challenge", async () => {
    const page = makePage({
      status: 403,
      document: {
        title: "Just a moment...",
        text: "Just a moment...",
        html: '<html><head><script src="/cdn-cgi/challenge-platform/x.js"></script></head></html>',
        url: "https://protected.example/",
      },
    });
    const session = makeSession(page);
    const result = await session.open("https://protected.example/");
    assert.equal(result.ok, true);
    assert.equal(result.vendor, "cloudflare");
    assert.equal(result.challenge.kind, "challenge");
    assert.ok(Array.isArray(result.challenge.evidence));
  });

  it("reports a plain page as vendor none", async () => {
    const page = makePage();
    const session = makeSession(page);
    const result = await session.open("https://example.com/");
    assert.equal(result.vendor, "none");
    assert.equal(result.challenge.kind, "ok");
  });
});

describe("response shape", () => {
  it("keeps every protocol response JSON-serialisable and under the byte ceiling", async () => {
    const page = makePage({ nodes: flatNodes(400, index => `${index}-${"y".repeat(300)}`) });
    const session = makeSession(page);
    const responses = [
      await session.open("https://example.com/"),
      await session.snapshot(),
      await session.text(),
      await session.screenshot({ fullPage: false }),
      await session.attr("e1", "href"),
      await session.click("e999"),
      await session.eval("() => 1"),
    ];
    for (const response of responses) {
      const encoded = JSON.stringify(response);
      assert.equal(typeof encoded, "string");
      assert.doesNotThrow(() => JSON.parse(encoded));
      assert.ok(Buffer.byteLength(encoded, "utf8") <= SNAPSHOT_MAX_BYTES, `too big: ${encoded.slice(0, 80)}`);
    }
    assert.equal(responses[6].error, "EVAL_DISABLED");
  });

  it("gates eval behind an explicit opt-in", async () => {
    const page = makePage();
    const locked = makeSession(page);
    assert.equal((await locked.eval("() => 1")).error, "EVAL_DISABLED");
    const open = makeSession(page, { allowEval: true });
    assert.deepEqual(await open.eval("() => 1"), { ok: true, value: { answer: 42 } });
  });
});

describe("capabilities manifest", () => {
  it("includes the blocked targets, vendors and pinned Chromium", () => {
    const manifest = getCapabilities({ env: {}, platform: "linux", arch: "x64" });
    assert.equal(manifest.headlessOnly, true);
    assert.equal(manifest.headfulAllowed, false);
    assert.ok(manifest.shields.vendors.includes("cloudflare"));
    assert.ok(manifest.blockedTargets.some(entry => entry.id === "cf-nopecha"));
    assert.equal(manifest.blockedTargetsSource, "filesystem", "a source checkout reads the on-disk list");
    assert.ok(manifest.pinned.chromium, "pinned Chromium version");
    assert.ok(manifest.pinned.playwright, "pinned Playwright version");
    assert.equal(manifest.limits.snapshotMaxNodes, SNAPSHOT_MAX_NODES);
    assert.ok(manifest.commands.open && manifest.commands.snapshot);
  });

  it("is reachable as a command without launching a browser", async () => {
    const session = createAgentSession({
      launch: async () => {
        throw new Error("must not launch");
      },
      env: {},
    });
    const reply = await dispatchCommand(session, { cmd: "capabilities" });
    assert.equal(reply.ok, true);
    assert.ok(reply.limits.snapshotMaxBytes);
  });
});

describe("blocked-target resolution", () => {
  const list = id => JSON.stringify({
    blocked: [{ id, vendor: "cloudflare", url: `https://${id}.example/`, reason: "measured" }],
  });

  it("prefers the filesystem list when an asset is readable", () => {
    const resolved = resolveBlockedTargets({
      read: () => list("from-disk"),
      embedded: list("from-bundle"),
    });
    assert.equal(resolved.source, "filesystem");
    assert.deepEqual(resolved.targets.map(entry => entry.id), ["from-disk"]);
  });

  it("falls back to the embedded copy when no asset exists and reports `embedded`", () => {
    const resolved = resolveBlockedTargets({ read: () => null, embedded: list("from-bundle") });
    assert.equal(resolved.source, "embedded");
    assert.deepEqual(resolved.targets.map(entry => entry.id), ["from-bundle"]);
  });

  it("degrades a malformed embed to an empty list without throwing", () => {
    let resolved;
    assert.doesNotThrow(() => {
      resolved = resolveBlockedTargets({ read: () => null, embedded: "{not json" });
    });
    assert.deepEqual(resolved, { targets: [], source: null });
  });

  it("also falls back when the asset reader throws", () => {
    const resolved = resolveBlockedTargets({
      read: () => {
        throw new Error("EACCES");
      },
      embedded: list("from-bundle"),
    });
    assert.equal(resolved.source, "embedded");
    assert.equal(resolved.targets[0].reason, "measured");
  });
});

function collector() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

describe("line protocol", () => {
  it("writes exactly one JSON line per input line and logs only to stderr", async () => {
    const page = makePage({ nodes: flatNodes(2) });
    const session = makeSession(page);
    const input = Readable.from([
      '{"cmd":"ping"}\n',
      '{"cmd":"snapshot"}\n',
      '{"cmd":"not-a-command"}\n',
      '{"cmd":"click","ref":"e999"}\n',
      "not json\n",
      "\n",
      '{"cmd":"capabilities"}\n',
    ]);
    const out = collector();
    const err = collector();
    const { commands } = await runLineProtocol({
      session,
      input,
      output: out.stream,
      error: err.stream,
    });
    assert.equal(commands, 7);
    const lines = out.text().trimEnd().split("\n");
    assert.equal(lines.length, 7);
    const parsed = lines.map(line => JSON.parse(line));
    assert.deepEqual(parsed[0], { ok: true, pong: true });
    assert.equal(parsed[1].nodes.length, 2);
    assert.deepEqual(parsed[2].error, "UNKNOWN_COMMAND");
    assert.deepEqual(parsed[3].error, "UNKNOWN_REF");
    assert.deepEqual(parsed[4].error, "BAD_JSON");
    assert.deepEqual(parsed[5].error, "BAD_JSON");
    assert.equal(parsed[6].headlessOnly, true);
    for (const entry of parsed) {
      if (entry.ok === false) {
        assert.equal(typeof entry.hint, "string");
        assert.ok(!/\n\s+at /.test(entry.hint), "hints must not contain stack frames");
      }
    }
    assert.match(err.text(), /UNKNOWN_COMMAND/);
    assert.ok(!err.text().includes('{"ok"'), "stderr must not carry JSON responses");
  });

  it("answers a malformed message object without throwing", async () => {
    const session = makeSession(makePage());
    const bad = await dispatchCommand(session, []);
    assert.equal(bad.error, "BAD_MESSAGE");
    const missing = await dispatchCommand(session, {});
    assert.equal(missing.error, "UNKNOWN_COMMAND");
  });
});

describe("pinned versions without a resolved Playwright install", () => {
  // A bare checkout, a docs build, or a single-file SEA binary has no `node_modules` and no staged
  // package.json. `pinned` must still name the browser that would be used; reporting null there
  // tells an agent nothing about the browser it is about to drive.
  it("falls back to the pinned browser instead of null when Playwright cannot be resolved", () => {
    const pinned = readPinnedVersions({ resolvePlaywright: () => null });
    assert.match(pinned.playwright, /^\d+\.\d+\.\d+/);
    assert.match(pinned.chromium, /^\d+\.\d+\.\d+/);
    assert.match(pinned.revision, /^\d+$/);
  });

  it("reports the pinned Playwright version when no manifest can be read", () => {
    const declared = readDeclaredPlaywrightVersion({
      readManifest: () => {
        throw new Error("ENOENT: no package.json next to a bare binary");
      },
    });
    assert.equal(declared, PINNED_CHROMIUM.playwright);
  });

  it("prefers the manifest's declared range over the pinned value", () => {
    const declared = readDeclaredPlaywrightVersion({ readManifest: () => JSON.stringify({ dependencies: { playwright: "^1.70.0" } }) });
    assert.equal(declared, "^1.70.0");
  });

  it("derives the fallback from PINNED_CHROMIUM rather than restating the version", () => {
    const pinned = readPinnedVersions({ resolvePlaywright: () => null });
    assert.equal(pinned.chromium, PINNED_CHROMIUM.version);
    assert.equal(pinned.revision, PINNED_CHROMIUM.revision);
  });
});
