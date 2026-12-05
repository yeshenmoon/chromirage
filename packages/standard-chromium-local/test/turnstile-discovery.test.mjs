// Turnstile discovery-path guards.
//
// These use a fake Page + fake frame tree + fake CDP session, so they run with no browser and no network.
// They pin the measured bug: Cloudflare mounts the Turnstile widget inside a **closed** shadow root, so the
// light DOM returns nothing even though the widget is present and interactive. The fallback order is
// light-DOM -> frame-tree -> cdp-pierce, and `via` must say which path actually found the control.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { locateTurnstile, locateTurnstileViaCdpPierce } from "../behavior.js";
import { settleShield } from "../shield-wait.js";

function elementHandle(box) {
  return {
    isVisible: async () => true,
    boundingBox: async () => box,
    dispose: async () => {},
  };
}

/** A frame-tree frame whose `frameElement()` reports `box` (or null for a detached frame). */
function fakeFrame(url, box) {
  return {
    url: () => url,
    frameElement: async () => (box ? elementHandle(box) : null),
  };
}

/** A minimal CDP session double for the pierced-document walk. */
function fakeCdpSession({ shadowRoots = [7], nodeIds = [8], model = null, failOn = null } = {}) {
  const calls = [];
  const boxModel =
    model ||
    { content: [100, 200, 400, 200, 400, 265, 100, 265], width: 300, height: 65 };
  return {
    calls,
    async send(method, params) {
      calls.push({ method, params });
      if (failOn === method) throw new Error(`CDP refused ${method}`);
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeName: "HTML",
                children: [{ nodeId: 3, nodeName: "BODY", children: [] }],
              },
            ],
            shadowRoots: shadowRoots.map(nodeId => ({ nodeId, nodeName: "#document-fragment", shadowRootType: "closed" })),
          },
        };
      }
      if (method === "DOM.querySelectorAll") return { nodeIds };
      if (method === "DOM.getBoxModel") return { model: boxModel };
      throw new Error(`unexpected CDP method ${method}`);
    },
    async detach() {},
  };
}

/**
 * A Playwright-shaped page double: selectors resolve from `elements`, frames from `frames`, and the CDP
 * session from `cdp` (none by default, like an attached browser that refuses one).
 */
function fakePage({ elements = {}, frames = [], cdp = null, newCDPSession = null } = {}) {
  const counters = { $$: 0, frames: 0, cdp: 0 };
  return {
    counters,
    async $$(selector) {
      counters.$$ += 1;
      const box = elements[selector];
      if (!box) return [];
      return [elementHandle(box)];
    },
    frames() {
      counters.frames += 1;
      return frames;
    },
    context() {
      const context = { cookies: async () => [] };
      if (cdp) {
        context.newCDPSession = async () => {
          counters.cdp += 1;
          return cdp;
        };
      }
      if (newCDPSession) context.newCDPSession = newCDPSession;
      return context;
    },
    mouse: {
      move: async () => {},
      down: async () => {},
      up: async () => {},
      wheel: async () => {},
    },
    evaluate: async () => ({ title: "", text: "", html: "", url: "" }),
  };
}

const WIDGET_FRAME_URL =
  "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x/0x4AAA/normal/light";
const WIDGET_BOX = { x: 50, y: 60, width: 300, height: 65 };

describe("locateTurnstile discovery order", () => {
  it("(a) keeps the light-DOM checkbox path and reports via:'light-dom' without asking the frame tree", async () => {
    const page = fakePage({
      elements: { "#challenge-stage input[type='checkbox']": { x: 100, y: 200, width: 24, height: 24 } },
    });
    const located = await locateTurnstile(page);
    assert.equal(located.found, true);
    assert.equal(located.kind, "checkbox");
    assert.equal(located.interactive, true);
    assert.equal(located.via, "light-dom");
    // The cheap path is sufficient, so the frame tree / CDP are not touched.
    assert.equal(page.counters.frames, 0);
    assert.equal(page.counters.cdp, 0);
  });

  it("(a) keeps the light-DOM widget iframe path and reports via:'light-dom'", async () => {
    const page = fakePage({
      elements: { 'iframe[src*="challenges.cloudflare.com"]': WIDGET_BOX },
    });
    const located = await locateTurnstile(page);
    assert.equal(located.kind, "iframe");
    assert.equal(located.via, "light-dom");
    assert.equal(located.selector, 'iframe[src*="challenges.cloudflare.com"]');
    assert.equal(page.counters.frames, 0);
  });

  it("(b) finds a closed-shadow widget through the frame tree and reports via:'frame-tree'", async () => {
    const page = fakePage({ elements: {}, frames: [fakeFrame(WIDGET_FRAME_URL, WIDGET_BOX)] });
    const located = await locateTurnstile(page);
    assert.equal(located.found, true);
    assert.equal(located.kind, "iframe");
    assert.equal(located.interactive, true);
    assert.equal(located.via, "frame-tree");
    assert.deepEqual(located.box, WIDGET_BOX);
    // The click point is the widget's left gutter (where the checkbox sits).
    assert.ok(located.point.x >= WIDGET_BOX.x + 12 && located.point.x <= WIDGET_BOX.x + 30);
    assert.equal(located.point.y, WIDGET_BOX.y + WIDGET_BOX.height / 2);
    assert.match(located.frameUrl, /challenges\.cloudflare\.com/);
    assert.equal(page.counters.cdp, 0, "the frame tree answered, so CDP is not needed");
  });

  it("(b) skips a viewport-sized challenge frame and picks the widget-sized frame", async () => {
    const page = fakePage({
      elements: {},
      frames: [
        fakeFrame("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/orchestrate/x", {
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
        }),
        fakeFrame(WIDGET_FRAME_URL, WIDGET_BOX),
      ],
    });
    const located = await locateTurnstile(page);
    assert.equal(located.via, "frame-tree");
    assert.deepEqual(located.box, WIDGET_BOX);
  });

  it("(c) falls back to the pierced CDP path and reports via:'cdp-pierce' with the right box", async () => {
    const session = fakeCdpSession();
    const page = fakePage({ elements: {}, frames: [], cdp: session });
    const located = await locateTurnstile(page);
    assert.equal(located.found, true);
    assert.equal(located.kind, "iframe");
    assert.equal(located.interactive, true);
    assert.equal(located.via, "cdp-pierce");
    assert.deepEqual(located.box, { x: 100, y: 200, width: 300, height: 65 });
    assert.ok(session.calls.some(call => call.method === "DOM.getDocument" && call.params.pierce === true));
    assert.ok(session.calls.some(call => call.method === "DOM.querySelectorAll"));
    assert.ok(session.calls.some(call => call.method === "DOM.getBoxModel"));
    assert.equal(page.counters.cdp, 1);
  });

  it("(c) the opt-in CDP helper is usable on its own", async () => {
    const page = fakePage({ elements: {}, frames: [], cdp: fakeCdpSession() });
    const located = await locateTurnstileViaCdpPierce(page);
    assert.equal(located.via, "cdp-pierce");
    assert.deepEqual(located.box, { x: 100, y: 200, width: 300, height: 65 });
  });

  it("(d) returns a clean not-found record when all three paths fail", async () => {
    const page = fakePage({ elements: {}, frames: [], cdp: fakeCdpSession({ shadowRoots: [], nodeIds: [] }) });
    const located = await locateTurnstile(page);
    assert.equal(located.found, false);
    assert.equal(located.via, null);
    assert.equal(located.kind, null);
    assert.equal(located.box, null);
    assert.equal(located.point, null);
  });

  it("(d) returns not-found when there is no CDP session at all", async () => {
    const page = fakePage({ elements: {}, frames: [] });
    const located = await locateTurnstile(page);
    assert.equal(located.found, false);
    assert.equal(located.via, null);
  });

  it("(e) a throwing CDP session never breaks the frame-tree result", async () => {
    const page = fakePage({
      elements: {},
      frames: [fakeFrame(WIDGET_FRAME_URL, WIDGET_BOX)],
      newCDPSession: async () => {
        throw new Error("Target closed (attached browser)");
      },
    });
    const located = await locateTurnstile(page);
    assert.equal(located.via, "frame-tree");
    assert.deepEqual(located.box, WIDGET_BOX);
  });

  it("(e) a throwing CDP session yields not-found instead of an exception", async () => {
    const page = fakePage({
      elements: {},
      frames: [],
      newCDPSession: async () => {
        throw new Error("Browser refused the CDP session");
      },
    });
    const located = await locateTurnstile(page);
    assert.equal(located.found, false);
    assert.equal(located.via, null);
  });

  it("(e) a CDP send failure is swallowed and not retried on the next poll", async () => {
    const session = fakeCdpSession({ failOn: "DOM.getDocument" });
    const page = fakePage({ elements: {}, frames: [], cdp: session });
    const first = await locateTurnstile(page);
    assert.equal(first.found, false);
    const second = await locateTurnstile(page);
    assert.equal(second.found, false);
    assert.equal(page.counters.cdp, 1, "the failed session is marked unavailable instead of retried");
  });
});

describe("settleShield discovery reporting", () => {
  function challengeSnapshot(extra = {}) {
    return {
      title: "Just a moment...",
      text: "Checking if the site connection is secure",
      html: '<script src="/cdn-cgi/challenge-platform/h/g/x"></script>',
      url: "https://x.test/",
      ...extra,
    };
  }

  function shieldPage({ elements = {}, frames = [] } = {}) {
    const events = [];
    const page = fakePage({ elements, frames });
    page.events = events;
    page.evaluate = async () => challengeSnapshot();
    page.mouse = {
      move: async () => events.push("move"),
      down: async () => events.push("down"),
      up: async () => events.push("up"),
      wheel: async () => events.push("wheel"),
    };
    page.viewportSize = () => ({ width: 1280, height: 800 });
    return page;
  }

  it("reports via:'frame-tree' when the widget is only reachable through the frame tree", async () => {
    const page = shieldPage({ frames: [fakeFrame(WIDGET_FRAME_URL, WIDGET_BOX)] });
    const outcome = await settleShield(page, {
      status: 403,
      timeoutMs: 2_500,
      pollIntervalMs: 10,
      stallMs: 60_000,
      actionDelayMs: 0,
      maxActions: 1,
    });
    assert.ok(outcome.actions.includes("click"));
    assert.equal(outcome.via, "frame-tree");
    assert.ok(page.events.includes("down"), "the widget was actually clicked");
    assert.ok(page.events.includes("up"));
  });

  it("reports via:'light-dom' for a normal checkbox page", async () => {
    const page = shieldPage({
      elements: { "#challenge-stage input[type='checkbox']": { x: 100, y: 200, width: 24, height: 24 } },
    });
    const outcome = await settleShield(page, {
      status: 403,
      timeoutMs: 2_500,
      pollIntervalMs: 10,
      stallMs: 60_000,
      actionDelayMs: 0,
      maxActions: 1,
    });
    assert.equal(outcome.via, "light-dom");
    assert.ok(page.events.includes("down"));
  });

  it("leaves via null when no interaction is needed", async () => {
    const page = shieldPage();
    page.evaluate = async () => ({
      title: "Access Denied",
      text: "The requested URL was rejected",
      html: "",
      url: "https://x/",
    });
    const outcome = await settleShield(page, { status: 403, timeoutMs: 200, pollIntervalMs: 10 });
    assert.equal(outcome.cleared, false);
    assert.equal(outcome.reason, "hard-block");
    assert.equal(outcome.via, null);
  });
});
