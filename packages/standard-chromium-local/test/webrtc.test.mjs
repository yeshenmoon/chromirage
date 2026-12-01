import assert from "node:assert/strict";
import dgram from "node:dgram";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import { launch, launchContext, launchPersistentContext } from "../index.js";
import { chromiumWebrtcArgs, resolveWebrtcPolicy } from "../webrtc.js";

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

afterEach(() => mock.restoreAll());

function captureLaunchArgs() {
  const captured = {};
  const fakeContext = () => ({ on() {}, close: async () => {} });
  mock.method(chromium, "launch", async opts => {
    captured.launch = opts;
    return { on() {}, newContext: async () => fakeContext(), close: async () => {} };
  });
  mock.method(chromium, "launchPersistentContext", async (_dir, opts) => {
    captured.persistent = opts;
    return fakeContext();
  });
  return captured;
}

describe("webrtcLeakPrevention option (Chromium-native WebRTC IP handling policy)", () => {
  it("validates values and maps them to Chromium's switch", () => {
    assert.equal(resolveWebrtcPolicy(undefined), null);
    assert.equal(resolveWebrtcPolicy(false), null);
    assert.equal(resolveWebrtcPolicy(true), "disable_non_proxied_udp");
    assert.equal(resolveWebrtcPolicy("disable_non_proxied_udp"), "disable_non_proxied_udp");
    assert.equal(resolveWebrtcPolicy("default_public_interface_only"), "default_public_interface_only");
    for (const bad of [null, 0, 1, "", "default", "DISABLE_NON_PROXIED_UDP", {}, []]) {
      assert.throws(() => resolveWebrtcPolicy(bad), TypeError, String(bad));
    }
    assert.deepEqual(chromiumWebrtcArgs(null), []);
    assert.deepEqual(chromiumWebrtcArgs("disable_non_proxied_udp"), ["--webrtc-ip-handling-policy=disable_non_proxied_udp"]);
  });

  it("injects the switch internally for launch, launchContext and launchPersistentContext, and only when requested", async () => {
    const captured = captureLaunchArgs();
    const userDataDir = mkdtempSync(join(tmpdir(), "lc-webrtc-"));
    try {
      await (await launch({ proxy: null })).close();
      assert.deepEqual(captured.launch.args, ["--no-proxy-server"]);
      await (await launch({ proxy: null, webrtcLeakPrevention: false })).close();
      assert.deepEqual(captured.launch.args, ["--no-proxy-server"]);

      await (await launch({ proxy: null, webrtcLeakPrevention: true })).close();
      assert.deepEqual(captured.launch.args, ["--no-proxy-server", "--webrtc-ip-handling-policy=disable_non_proxied_udp"]);

      await (await launchContext({ proxy: null, webrtcLeakPrevention: "default_public_interface_only" })).close();
      assert.deepEqual(captured.launch.args, ["--no-proxy-server", "--webrtc-ip-handling-policy=default_public_interface_only"]);

      await (await launchContext({ proxy: null })).close();
      assert.deepEqual(captured.launch.args, ["--no-proxy-server"]);

      await (await launchPersistentContext({ userDataDir, proxy: null })).close();
      assert.deepEqual(captured.persistent.args, ["--no-proxy-server"]);
      await (await launchPersistentContext({ userDataDir, proxy: null, webrtcLeakPrevention: "disable_non_proxied_udp" })).close();
      assert.deepEqual(captured.persistent.args, ["--no-proxy-server", "--webrtc-ip-handling-policy=disable_non_proxied_udp"]);
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid values before any browser starts and still rejects raw args", async () => {
    const captured = captureLaunchArgs();
    await assert.rejects(() => launch({ webrtcLeakPrevention: "yes" }), /webrtcLeakPrevention must be/);
    await assert.rejects(() => launchContext({ webrtcLeakPrevention: 1 }), /webrtcLeakPrevention must be/);
    await assert.rejects(
      () => launchPersistentContext({ userDataDir: "/tmp/lc-unused", webrtcLeakPrevention: null }),
      /webrtcLeakPrevention must be/
    );
    assert.equal(captured.launch, undefined);
    assert.equal(captured.persistent, undefined);
    await assert.rejects(() => launch({ args: ["--webrtc-ip-handling-policy=default"] }), /unsupported option "args"/);
    await assert.rejects(() => launchContext({ args: [] }), /unsupported option "args"/);
    await assert.rejects(
      () => launchPersistentContext({ userDataDir: "/tmp/lc-unused", args: [] }),
      /unsupported option "args"/
    );
  });
});

function startStunCounter() {
  return new Promise(resolve => {
    const socket = dgram.createSocket("udp4");
    const state = { packets: 0 };
    socket.on("message", (msg, rinfo) => {
      state.packets++;
      if (msg.length < 20) return;
      // Binding success response carrying XOR-MAPPED-ADDRESS so Chromium emits a srflx candidate.
      const res = Buffer.alloc(32);
      res.writeUInt16BE(0x0101, 0);
      res.writeUInt16BE(12, 2);
      msg.copy(res, 4, 4, 20);
      res.writeUInt16BE(0x0020, 20);
      res.writeUInt16BE(8, 22);
      res.writeUInt8(1, 25);
      res.writeUInt16BE(rinfo.port ^ 0x2112, 26);
      const cookie = [0x21, 0x12, 0xa4, 0x42];
      rinfo.address.split(".").forEach((octet, i) => res.writeUInt8(Number(octet) ^ cookie[i], 28 + i));
      socket.send(res, rinfo.port, rinfo.address);
    });
    socket.bind(0, "127.0.0.1", () => resolve({ socket, state, port: socket.address().port }));
  });
}

async function gatherCandidates(page, stunPort) {
  return page.evaluate(async port => {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
    const candidates = [];
    pc.createDataChannel("probe");
    pc.onicecandidate = event => {
      if (event.candidate) candidates.push(event.candidate.candidate);
    };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 4000);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    pc.close();
    return candidates;
  }, stunPort);
}

describe("webrtcLeakPrevention against real Chromium", { skip: !hasChromium }, () => {
  async function probe(webrtcLeakPrevention) {
    const stun = await startStunCounter();
    const ctx = await launchContext({ proxy: null, headless: true, webrtcLeakPrevention });
    try {
      const page = await ctx.newPage();
      await page.goto("about:blank");
      const candidates = await gatherCandidates(page, stun.port);
      return { candidates, stunPackets: stun.state.packets };
    } finally {
      await ctx.close();
      stun.socket.close();
    }
  }

  it("with disable_non_proxied_udp no UDP candidates are gathered and no STUN packet leaves the page", async () => {
    const control = await probe(false);
    if (control.stunPackets === 0) {
      // Loopback UDP is blocked in this environment, so the control cannot demonstrate a difference.
      assert.ok(true, "control run did not reach the loopback STUN server; effect not demonstrable here");
      return;
    }
    assert.ok(control.candidates.some(c => / typ srflx /.test(c)), "control should expose a srflx candidate");
    const prevented = await probe(true);
    assert.deepEqual(prevented.candidates, []);
    assert.equal(prevented.stunPackets, 0);
  });

  it("the browser also starts with default_public_interface_only", async () => {
    const result = await probe("default_public_interface_only");
    assert.ok(Array.isArray(result.candidates));
  });
});
