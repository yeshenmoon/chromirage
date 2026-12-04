import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { actionsForShield, pressAndHold, readShieldObservation, settleShield } from "../shield-wait.js";

/** A page double whose evaluate snapshot can change between polls. */
function scriptedPage(states) {
  let index = 0;
  const cursor = [];
  return {
    calls: { evaluate: 0, mouseDown: 0, mouseUp: 0 },
    async evaluate() {
      this.calls.evaluate += 1;
      const state = states[Math.min(index, states.length - 1)];
      index += 1;
      return state;
    },
    async mouse() {},
    mouse: {
      async move() {},
      async down() {
        cursor.push("down");
      },
      async up() {
        cursor.push("up");
      },
    },
    async context() {
      return { cookies: async () => [] };
    },
    get events() {
      return cursor;
    },
  };
}

const challenge = { title: "Just a moment...", text: "Performing security verification", html: "<html></html>", url: "https://x.test/" };
const solved = { title: "Real site", text: "Welcome to the real site with plenty of content", html: "<html></html>", url: "https://x.test/" };

describe("actionsForShield", () => {
  it("press-holds PerimeterX and scrolls DataDome/Imperva", () => {
    assert.deepEqual(actionsForShield({ vendor: "perimeterx", kind: "challenge" }), ["hold"]);
    assert.deepEqual(actionsForShield({ vendor: "datadome", kind: "challenge" }), ["scroll"]);
    assert.deepEqual(actionsForShield({ vendor: "imperva", kind: "challenge" }), ["scroll"]);
  });

  it("has no action for a page that is already fine", () => {
    assert.deepEqual(actionsForShield({ vendor: "cloudflare", kind: "ok" }), []);
    assert.deepEqual(actionsForShield(null), []);
  });
});

describe("readShieldObservation", () => {
  it("classifies the page a double exposes", async () => {
    const page = scriptedPage([challenge]);
    const observation = await readShieldObservation(page, { status: 403 });
    assert.equal(observation.verdict.vendor, "none");
    assert.equal(observation.verdict.kind, "challenge");
    assert.equal(observation.snapshot.title, "Just a moment...");
  });

  it("survives a page that throws while reading", async () => {
    const page = {
      evaluate: async () => {
        throw new Error("Target closed");
      },
      context: () => ({ cookies: async () => [] }),
    };
    const observation = await readShieldObservation(page);
    assert.equal(observation.verdict.vendor, "none");
    assert.equal(observation.snapshot.text, "");
  });
});

describe("settleShield", () => {
  it("returns cleared as soon as the page stops being a challenge", async () => {
    const page = scriptedPage([challenge, solved]);
    const outcome = await settleShield(page, { timeoutMs: 4_000, pollIntervalMs: 10, stallMs: 60_000, actionDelayMs: 10_000 });
    assert.equal(outcome.cleared, true);
    assert.equal(outcome.reason, "ok");
  });

  it("does not interact before the action delay elapses", async () => {
    const page = scriptedPage([challenge, challenge, challenge, solved]);
    await settleShield(page, { timeoutMs: 1_000, pollIntervalMs: 10, stallMs: 60_000, actionDelayMs: 5_000 });
    assert.deepEqual(page.events, []);
  });

  it("gives up on a page that never changes", async () => {
    const page = scriptedPage([challenge]);
    const outcome = await settleShield(page, { timeoutMs: 5_000, pollIntervalMs: 10, stallMs: 30, actionDelayMs: 10_000 });
    assert.equal(outcome.cleared, false);
    assert.equal(outcome.reason, "stalled");
  });

  it("stops immediately on a non-retryable block", async () => {
    const page = scriptedPage([{ title: "Access Denied", text: "The requested URL was rejected", html: "", url: "https://x/" }]);
    const outcome = await settleShield(page, { status: 403, timeoutMs: 5_000, pollIntervalMs: 10, stallMs: 60_000 });
    assert.equal(outcome.cleared, false);
    assert.equal(outcome.reason, "hard-block");
    assert.equal(outcome.verdict.kind, "block");
  });

  it("reports a timeout with the last verdict", async () => {
    let n = 0;
    const page = {
      async evaluate() {
        n += 1;
        return n % 2 === 0 ? challenge : { ...challenge, title: `Loading ${n}` };
      },
      mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
      context: () => ({ cookies: async () => [] }),
    };
    const outcome = await settleShield(page, { timeoutMs: 60, pollIntervalMs: 10, stallMs: 5_000, actionDelayMs: 10_000 });
    assert.equal(outcome.cleared, false);
    assert.equal(outcome.reason, "timeout");
  });

  it("press-holds when a PerimeterX control is on screen", async () => {
    let n = 0;
    const page = {
      async evaluate(fn) {
        n += 1;
        // First call reads the snapshot, then the target lookup, then subsequent snapshots.
        if (n === 1) {
          return { title: "Access to this page has been denied", text: "Press & Hold to confirm you are a human", html: '<div id="px-captcha"></div>', url: "https://x/" };
        }
        if (n === 2) return { title: "Access to this page has been denied", text: "Press & Hold to confirm you are a human", html: "", url: "https://x/", __target: true };
        return { title: "Real site", text: "welcome back to the shop", html: "", url: "https://x/" };
      },
      mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
      context: () => ({ cookies: async () => [] }),
    };
    const outcome = await settleShield(page, { timeoutMs: 2_000, pollIntervalMs: 10, stallMs: 5_000, actionDelayMs: 0, maxActions: 1 });
    assert.ok(outcome.actions.includes("hold"));
  });
});

describe("pressAndHold", () => {
  it("moves, presses, holds, releases", async () => {
    const order = [];
    const page = {
      mouse: {
        move: async () => order.push("move"),
        down: async () => order.push("down"),
        up: async () => order.push("up"),
      },
    };
    await pressAndHold(page, { x: 10, y: 10 }, { holdMs: 1 });
    assert.equal(order[0], "move");
    assert.ok(order.includes("down"));
    assert.equal(order[order.length - 1], "up");
  });
});
