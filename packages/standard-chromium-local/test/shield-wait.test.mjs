import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  actionsForShield,
  clickPoint,
  dragSlider,
  entropyPlan,
  mouseEntropy,
  pressAndHold,
  readShieldObservation,
  settleShield,
  sliderDragPath,
} from "../shield-wait.js";

/** A page double whose evaluate snapshot can change between polls. */
function scriptedPage(states) {
  let index = 0;
  const cursor = [];
  return {
    calls: { evaluate: 0, mouseDown: 0, mouseUp: 0, mouseMove: 0 },
    async evaluate() {
      this.calls.evaluate += 1;
      const state = states[Math.min(index, states.length - 1)];
      index += 1;
      if (state && state.__target) return state.__target;
      return state;
    },
    async mouse() {},
    mouse: {
      async move() {
        cursor.push("move");
      },
      async down() {
        cursor.push("down");
      },
      async up() {
        cursor.push("up");
      },
      async wheel() {
        cursor.push("wheel");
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

/** Records every pointer event with its arguments, so a drag can be asserted step by step. */
function dragPage(target) {
  const moves = [];
  const events = [];
  return {
    moves,
    events,
    async evaluate() {
      return target;
    },
    mouse: {
      async move(x, y) {
        moves.push({ x, y });
        events.push("move");
      },
      async down() {
        events.push("down");
      },
      async up() {
        events.push("up");
      },
      async wheel() {},
    },
    context: () => ({ cookies: async () => [] }),
    viewportSize: () => ({ width: 1280, height: 800 }),
  };
}

const challenge = { title: "Just a moment...", text: "Performing security verification", html: "<html></html>", url: "https://x.test/" };
const solved = { title: "Real site", text: "Welcome to the real site with plenty of content", html: "<html></html>", url: "https://x.test/" };

describe("actionsForShield", () => {
  it("clicks then nudges Cloudflare, holds then drags PerimeterX", () => {
    assert.deepEqual(actionsForShield({ vendor: "cloudflare", kind: "challenge" }), ["click", "nudge"]);
    assert.deepEqual(actionsForShield({ vendor: "perimeterx", kind: "challenge" }), ["hold", "drag"]);
    assert.deepEqual(actionsForShield({ vendor: "imperva", kind: "challenge" }), ["scroll"]);
  });

  it("drags first on a DataDome slider and only scrolls otherwise", () => {
    assert.deepEqual(actionsForShield({ vendor: "datadome", kind: "challenge" }), ["scroll"]);
    assert.deepEqual(
      actionsForShield({ vendor: "datadome", kind: "challenge" }, { html: '<iframe id="captcha-delivery"></iframe>' }),
      ["drag", "scroll"]
    );
    assert.deepEqual(
      actionsForShield({ vendor: "datadome", kind: "challenge" }, { html: '<div class="slider-track"></div>' }),
      ["drag", "scroll"]
    );
  });

  it("has no action for a page that is already fine", () => {
    assert.deepEqual(actionsForShield({ vendor: "cloudflare", kind: "ok" }), []);
    assert.deepEqual(actionsForShield(null), []);
  });

  it("has no action for a hard block", () => {
    assert.deepEqual(actionsForShield({ vendor: "akamai", kind: "block" }), []);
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
    const states = [
      { title: "Access to this page has been denied", text: "Press & Hold to confirm you are a human", html: '<div id="px-captcha"></div>', url: "https://x/" },
      { __target: { x: 10, y: 10, label: "px-captcha-iframe", iframe: true } },
      { title: "Real site", text: "welcome back to the shop", html: "", url: "https://x/" },
    ];
    const page = scriptedPage(states);
    const outcome = await settleShield(page, { timeoutMs: 2_000, pollIntervalMs: 10, stallMs: 5_000, actionDelayMs: 0, maxActions: 1 });
    assert.ok(outcome.actions.includes("hold"));
  });

  it("moves the pointer across the viewport while a Cloudflare challenge is pending", async () => {
    const cfChallenge = {
      ...challenge,
      title: "Just a moment...",
      html: '<script src="/cdn-cgi/challenge-platform/h/g/x"></script>',
    };
    const page = scriptedPage([cfChallenge]);
    await settleShield(page, { status: 403, timeoutMs: 2_500, pollIntervalMs: 20, stallMs: 60_000, actionDelayMs: 10_000 });
    // Entropy is pointer movement, not clicks: many moves and no button presses.
    assert.ok(page.calls.evaluate > 1);
    assert.ok(page.events.filter(item => item === "move").length > 5);
    assert.equal(page.events.filter(item => item === "down").length, 0);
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

describe("clickPoint", () => {
  it("moves to the point before clicking", async () => {
    const page = dragPage(null);
    await clickPoint(page, { x: 300, y: 200 });
    assert.ok(page.moves.some(point => Math.abs(point.x - 300) < 3 && Math.abs(point.y - 200) < 3));
    assert.deepEqual(page.events.filter(item => item !== "move"), ["down", "up"]);
  });
});

describe("sliderDragPath", () => {
  it("ends exactly at the target and moves monotonically forward", () => {
    const path = sliderDragPath({ x: 100, y: 200 }, { x: 400, y: 200 }, { steps: 10 });
    assert.equal(path.length, 10);
    assert.ok(Math.abs(path[path.length - 1].x - 400) < 0.001);
    for (let index = 1; index < path.length; index++) assert.ok(path[index].x > path[index - 1].x);
  });

  it("is deterministic for a given rng", () => {
    const a = sliderDragPath({ x: 0, y: 0 }, { x: 100, y: 0 }, { steps: 6, rng: () => 0.5 });
    const b = sliderDragPath({ x: 0, y: 0 }, { x: 100, y: 0 }, { steps: 6, rng: () => 0.5 });
    assert.deepEqual(a, b);
    // rng 0.5 -> zero vertical jitter
    assert.ok(a.every(point => point.y === 0));
  });

  it("requires two points", () => {
    assert.throws(() => sliderDragPath(null, { x: 1, y: 1 }), /requires/);
  });
});

describe("dragSlider", () => {
  it("presses on the handle, moves in steps, releases at the end", async () => {
    const page = dragPage({
      from: { x: 50, y: 100 },
      to: { x: 350, y: 100 },
      track: { x: 40, y: 90, width: 320, height: 20 },
      handle: { width: 20, height: 20 },
      label: "datadome-slider",
    });
    await dragSlider(page, { from: { x: 50, y: 100 }, to: { x: 350, y: 100 } }, { steps: 8 });
    const downIndex = page.events.indexOf("down");
    const upIndex = page.events.lastIndexOf("up");
    assert.ok(downIndex > 0);
    assert.ok(upIndex > downIndex);
    const movesAfterDown = page.events.slice(downIndex, upIndex).filter(item => item === "move").length;
    assert.ok(movesAfterDown >= 8, `expected >=8 drag steps, got ${movesAfterDown}`);
    const last = page.moves[page.moves.length - 1];
    assert.ok(Math.abs(last.x - 350) < 2);
  });

  it("performs the DataDome drag through the action dispatcher", async () => {
    const page = dragPage(null);
    // One object that reads as both a page snapshot and a slider target.
    page.evaluate = async () => ({
      title: "Access to this page has been denied",
      text: "Access to this page has been denied because we believe you are using automation tools.",
      html: '<iframe id="captcha-delivery" src="https://geo.captcha-delivery.com/x"></iframe>',
      url: "https://x/",
      from: { x: 20, y: 80 },
      to: { x: 320, y: 80 },
      track: { x: 10, y: 70, width: 330, height: 24 },
      handle: { width: 24, height: 24 },
      label: "datadome-slider",
    });
    const outcome = await settleShield(page, { status: 403, timeoutMs: 400, pollIntervalMs: 20, stallMs: 60_000, actionDelayMs: 0, maxActions: 1 });
    assert.ok(outcome.actions.includes("drag"));
    assert.ok(page.events.includes("down"));
    assert.ok(page.events.includes("up"));
  });
});

describe("entropyPlan / mouseEntropy", () => {
  it("keeps every planned point inside the viewport", () => {
    const plan = entropyPlan({ width: 1000, height: 600, count: 20 });
    assert.equal(plan.length, 20);
    for (const point of plan) {
      assert.ok(point.x >= 0 && point.x <= 1000);
      assert.ok(point.y >= 0 && point.y <= 600);
      assert.ok(point.delayMs >= 40);
    }
  });

  it("actually moves the pointer a bounded number of times", async () => {
    const page = dragPage(null);
    const trace = await mouseEntropy(page, { durationMs: 120, count: 100 });
    assert.ok(trace.length > 0);
    assert.ok(trace.length < 100);
    assert.equal(page.events.every(item => item === "move"), true);
  });

  it("is a no-op on a page without a mouse", async () => {
    const trace = await mouseEntropy({}, {});
    assert.deepEqual(trace, []);
  });
});
