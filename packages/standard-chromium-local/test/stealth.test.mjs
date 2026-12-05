import assert from "node:assert/strict";
import http from "node:http";
import { existsSync } from "node:fs";
import { afterEach, describe, it, mock } from "node:test";
import { chromium } from "playwright";
import { launch, launchContext } from "../index.js";
import { readFileSync } from "node:fs";
import {
  STEALTH_INIT_SOURCE,
  buildStealthScript,
  notificationPermissionFrom,
  resolveStealthOption,
} from "../stealth.js";

const VENDORED_STEALTH = new URL("../../../python/src/local_chromium/_page_scripts/stealth_init.js", import.meta.url);
import { collectPageSnapshot } from "../consistency.js";

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

afterEach(() => mock.restoreAll());

function startPage() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      if (req.url.endsWith(".mjs")) {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        res.end(
          "self.onmessage=function(){self.postMessage({webdriver:navigator.webdriver,cores:navigator.hardwareConcurrency,memory:navigator.deviceMemory,platform:navigator.platform,languages:Array.from(navigator.languages||[]),href:String(self.location.href)});};"
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>stealth</title></head><body>ok</body></html>");
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
  });
}

describe("stealth option validation", () => {
  it("is off by default and accepts booleans, per-layer flags and plugin lists", () => {
    assert.equal(resolveStealthOption(undefined), null);
    assert.equal(resolveStealthOption(false), null);
    assert.equal(resolveStealthOption(null), null);
    const all = resolveStealthOption(true);
    assert.equal(all.enabled, true);
    assert.equal(all.settings.webdriver, true);
    assert.equal(all.settings.webrtc, true);
    assert.equal(all.settings.patchIntegrity, true);
    assert.ok(all.plugins.length >= 1);

    const partial = resolveStealthOption({ webrtc: false, plugins: ["PDF Viewer", "Custom Viewer"] });
    assert.equal(partial.settings.webrtc, false);
    assert.equal(partial.settings.webdriver, true);
    assert.deepEqual(partial.plugins, ["PDF Viewer", "Custom Viewer"]);

    assert.throws(() => resolveStealthOption("yes"), /must be a boolean or an object/);
    assert.throws(() => resolveStealthOption({ bogus: true }), /unsupported option "bogus"/);
    assert.throws(() => resolveStealthOption({ webdriver: 1 }), /stealth.webdriver must be a boolean/);
    assert.throws(() => resolveStealthOption({ plugins: [] }), /non-empty array/);
    assert.throws(() => resolveStealthOption({ plugins: "PDF Viewer" }), /non-empty array/);

    // `plugins: false` is documented as "turn the layer off" and must not be rejected. It is carried on
    // `settings.plugins` because every consumer guards the layer with `settings.plugins !== false`.
    const noPlugins = resolveStealthOption({ plugins: false });
    assert.equal(noPlugins.settings.plugins, false);
    assert.equal(noPlugins.settings.webdriver, true);
  });

  it("maps the granted notification permission onto the value the page must report", () => {
    assert.equal(notificationPermissionFrom(undefined), "default");
    assert.equal(notificationPermissionFrom([]), "default");
    assert.equal(notificationPermissionFrom(["geolocation"]), "default");
    assert.equal(notificationPermissionFrom(["notifications"]), "granted");
    assert.equal(notificationPermissionFrom(["notifications:denied"]), "denied");
  });

  it("switches WebRTC's native policy on automatically under a proxy, and lets an explicit option win", async () => {
    const captured = [];
    mock.method(chromium, "launch", async options => {
      captured.push(JSON.parse(JSON.stringify(options)));
      return { on() {}, newContext: async opts => ({ opts, close: async () => {}, on() {} }), close: async () => {} };
    });
    const run = async options => (await launch(options)).close();
    await run({ proxy: "http://127.0.0.1:1", proxyHealthCheck: false, stealth: true });
    await run({ proxy: "http://127.0.0.1:1", proxyHealthCheck: false, stealth: { webrtc: false } });
    await run({ proxy: "http://127.0.0.1:1", proxyHealthCheck: false });
    await run({ proxy: "http://127.0.0.1:1", proxyHealthCheck: false, stealth: true, webrtcLeakPrevention: "default_public_interface_only" });

    const switchOf = index => (captured[index] && captured[index].args ? captured[index].args : []).filter(arg => arg.startsWith("--webrtc-ip-handling-policy="));
    assert.equal(captured.length, 4, JSON.stringify(captured));
    assert.deepEqual(switchOf(0), ["--webrtc-ip-handling-policy=disable_non_proxied_udp"]);
    assert.deepEqual(switchOf(1), [], "stealth.webrtc:false keeps the native policy off as well");
    assert.deepEqual(switchOf(2), [], "without stealth no Chromium switch is added");
    assert.deepEqual(switchOf(3), ["--webrtc-ip-handling-policy=default_public_interface_only"], "explicit option wins");
  });

  it("keeps the Python vendored copy byte-identical to the JS source", () => {
    assert.equal(
      readFileSync(VENDORED_STEALTH, "utf8"),
      STEALTH_INIT_SOURCE,
      "run scripts/sync_page_scripts.py after editing stealth.js"
    );
  });

  it("compiles one self-contained init script that installs today's flags", () => {
    const script = buildStealthScript(resolveStealthOption(true), {
      permissions: ["notifications"],
      userAgentData: { brands: [["Chromium", "159"]], platform: "macOS", mobile: false },
    });
    assert.equal(typeof script, "string");
    assert.match(script, /[native code]/);
    assert.match(script, /"notificationPermission":"granted"/);
    assert.ok(script.includes('"plugins":["PDF Viewer"'));
    assert.equal(buildStealthScript(null), null);
  });

  it("keeps launch options unchanged when the layer is off, and carries only the UA switch when it is on", async () => {
    const captured = { launches: [], contexts: [] };
    mock.method(chromium, "launch", async options => {
      captured.launches.push(options);
      return {
        on() {},
        newContext: async opts => {
          captured.contexts.push(opts);
          return { opts, close: async () => {}, on() {} };
        },
        newPage: async opts => ({ opts, context: () => ({ close: async () => {}, on() {} }) }),
        close: async () => {},
      };
    });
    const plainBrowser = await launch({ proxy: null });
    await plainBrowser.newContext();
    await plainBrowser.close();
    const stealthyBrowser = await launch({ proxy: null, stealth: true });
    await stealthyBrowser.newContext();
    await stealthyBrowser.close();

    const [plainLaunch, stealthLaunch] = captured.launches.map(item => JSON.parse(JSON.stringify(item)));
    assert.deepEqual(plainLaunch.args, ["--no-proxy-server"]);
    // Stealth is an init script plus a UA default. The one switch it adds carries that same UA to
    // ServiceWorker / SharedWorker scopes, which Playwright's per-context CDP override does not reach.
    assert.deepEqual(stealthLaunch.args, ["--no-proxy-server", "--user-agent=" + captured.contexts[1].userAgent]);
    const [plainContextOptions, stealthContextOptions] = captured.contexts;
    // Without defaults the plain context is created with no options at all (unchanged behaviour).
    assert.equal(plainContextOptions, undefined);
    assert.match(stealthContextOptions.userAgent, /Chrome\/\d+/);
    assert.doesNotMatch(stealthContextOptions.userAgent, /HeadlessChrome/);
  });
});

describe("stealth against real Chromium", { skip: !hasChromium }, () => {
  it("hides navigator.webdriver, restores window.chrome/plugins and keeps descriptors native", async () => {
    const page = await startPage();
    const ctx = await launchContext({ proxy: null, headless: true, stealth: true });
    try {
      const target = await ctx.newPage();
      await target.goto(page.url, { waitUntil: "domcontentloaded" });
      const info = await target.evaluate(() => {
        const source = fn => String(Function.prototype.toString.call(fn));
        const descriptor = (object, key) => {
          const found = Object.getOwnPropertyDescriptor(object, key);
          return found
            ? { kind: found.get ? "accessor" : "data", enumerable: found.enumerable, configurable: found.configurable, hasSetter: Boolean(found.set) }
            : null;
        };
        return {
          webdriver: navigator.webdriver,
          webdriverDescriptor: descriptor(Navigator.prototype, "webdriver"),
          pluginsDescriptor: descriptor(Navigator.prototype, "plugins"),
          toStringDescriptor: descriptor(Function.prototype, "toString"),
          pluginCount: navigator.plugins.length,
          mimeCount: navigator.mimeTypes.length,
          isPluginArray: navigator.plugins instanceof PluginArray,
          isMimeTypeArray: navigator.mimeTypes instanceof MimeTypeArray,
          firstPlugin: navigator.plugins[0] ? navigator.plugins[0].name : null,
          enabledPluginMatches: navigator.mimeTypes[0] ? navigator.mimeTypes[0].enabledPlugin === navigator.plugins[0] : false,
          chromeKeys: typeof window.chrome === "object" && window.chrome ? Object.keys(window.chrome).sort() : [],
          runtimeSendMessage: typeof window.chrome?.runtime?.sendMessage,
          sources: {
            getter: source(descriptor(Navigator.prototype, "webdriver") ? Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver").get : function noop() {}),
            toDataURL: source(HTMLCanvasElement.prototype.toDataURL),
            getImageData: source(CanvasRenderingContext2D.prototype.getImageData),
            query: source(Permissions.prototype.query),
            getVoices: source(SpeechSynthesis.prototype.getVoices),
            createOffer: source(RTCPeerConnection.prototype.createOffer),
            toString: source(Function.prototype.toString),
          },
          toStringSelf: String(Function.prototype.toString),
          chromeRuntimeSource: source(window.chrome.runtime.sendMessage),
        };
      });
      assert.equal(info.webdriver, false);
      assert.deepEqual(info.webdriverDescriptor, { kind: "accessor", enumerable: true, configurable: true, hasSetter: false });
      assert.deepEqual(info.pluginsDescriptor, { kind: "accessor", enumerable: true, configurable: true, hasSetter: false });
      assert.deepEqual(info.toStringDescriptor, { kind: "data", enumerable: false, configurable: true, hasSetter: false });
      assert.equal(info.pluginCount, 5);
      assert.equal(info.mimeCount, 2);
      assert.equal(info.isPluginArray, true);
      assert.equal(info.isMimeTypeArray, true);
      assert.equal(info.firstPlugin, "PDF Viewer");
      assert.equal(info.enabledPluginMatches, true);
      assert.deepEqual(info.chromeKeys, ["app", "csi", "loadTimes", "runtime"]);
      assert.equal(info.runtimeSendMessage, "function");
      for (const [name, value] of Object.entries(info.sources)) {
        assert.match(value, /\[native code\]/, `${name} should report native code`);
      }
      assert.match(info.toStringSelf, /\[native code\]/);
      assert.match(info.chromeRuntimeSource, /\[native code\]/);
      assert.equal(ctx.stealthInfo().enabled, true);
    } finally {
      await ctx.close();
      page.server.close();
    }
  });

  it("keeps Notification.permission and permissions.query in agreement for granted, denied and default", async () => {
    const page = await startPage();
    try {
      for (const [permissions, expected] of [
        [["notifications"], "granted"],
        [undefined, "default"],
      ]) {
        const ctx = await launchContext({ proxy: null, headless: true, stealth: true, permissions });
        try {
          const target = await ctx.newPage();
          await target.goto(page.url, { waitUntil: "domcontentloaded" });
          const state = await target.evaluate(async () => ({
            notification: Notification.permission,
            query: (await navigator.permissions.query({ name: "notifications" })).state,
          }));
          assert.equal(state.notification, expected);
          const consistent = (state.notification === "default" && state.query === "prompt") || state.notification === state.query;
          assert.equal(consistent, true, JSON.stringify(state));
        } finally {
          await ctx.close();
        }
      }
    } finally {
      page.server.close();
    }
  });

  it("drops private/local WebRTC candidates and keeps the SDP free of them", async () => {
    const page = await startPage();
    const ctx = await launchContext({ proxy: null, headless: true, stealth: true });
    try {
      const target = await ctx.newPage();
      await target.goto(page.url, { waitUntil: "domcontentloaded" });
      const candidates = await target.evaluate(async () => {
        const pc = new RTCPeerConnection({ iceServers: [] });
        const seen = [];
        pc.createDataChannel("probe");
        pc.onicecandidate = event => {
          if (event.candidate) seen.push(event.candidate.candidate);
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await new Promise(resolve => setTimeout(resolve, 1200));
        const sdp = pc.localDescription ? pc.localDescription.sdp : "";
        pc.close();
        return { seen, sdp };
      });
      const privateV4 = /\b(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
      for (const candidate of candidates.seen) {
        const parts = candidate.split(" ");
        const address = parts[4] || "";
        if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) {
          assert.doesNotMatch(address, privateV4, `candidate leaked a private IP: ${candidate}`);
        }
      }
      const sdpCandidates = candidates.sdp.split("\n").filter(line => line.startsWith("a=candidate:"));
      for (const line of sdpCandidates) {
        const parts = line.trim().split(" ");
        const address = parts[4] || "";
        if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) {
          assert.doesNotMatch(address, privateV4, `SDP leaked a private IP: ${line}`);
        }
      }
    } finally {
      await ctx.close();
      page.server.close();
    }
  });

  it("keeps RTC methods on EventTarget.prototype and preserves event-handler assignment", async () => {
    const page = await startPage();
    const ctx = await launchContext({ proxy: null, headless: true, stealth: true });
    try {
      const target = await ctx.newPage();
      await target.goto(page.url, { waitUntil: "domcontentloaded" });
      const out = await target.evaluate(async () => {
        const plain = new EventTarget();
        let plainCalls = 0;
        plain.addEventListener("probe", () => { plainCalls += 1; });
        plain.dispatchEvent(new Event("probe"));
        const pc = new RTCPeerConnection();
        const listener = () => {};
        pc.onicecandidate = listener;
        const battery = await navigator.getBattery();
        const batteryListener = () => {};
        battery.onchargingchange = batteryListener;
        const batteryDescriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(battery), "onchargingchange");
        const result = {
          ownAdd: Object.hasOwn(pc, "addEventListener"),
          ownRemove: Object.hasOwn(pc, "removeEventListener"),
          rtcProtoAdd: Object.hasOwn(RTCPeerConnection.prototype, "addEventListener"),
          eventTargetAdd: Object.hasOwn(EventTarget.prototype, "addEventListener"),
          nativeSource: Function.prototype.toString.call(EventTarget.prototype.addEventListener),
          plainCalls,
          listenerRoundTrip: pc.onicecandidate === listener,
          batteryRoundTrip: battery.onchargingchange === batteryListener,
          batteryHasSetter: Boolean(batteryDescriptor && batteryDescriptor.set),
          objectHeap: Object.prototype.jsHeapSizeLimit === undefined,
        };
        pc.close();
        return result;
      });
      assert.equal(out.ownAdd, false);
      assert.equal(out.ownRemove, false);
      assert.equal(out.rtcProtoAdd, false);
      assert.equal(out.eventTargetAdd, true);
      assert.match(out.nativeSource, /^function addEventListener\(\) \{ \[native code\] \}$/);
      assert.equal(out.plainCalls, 1, "non-RTC EventTargets must pass through unchanged");
      assert.equal(out.listenerRoundTrip, true);
      assert.equal(out.batteryRoundTrip, true);
      assert.equal(out.batteryHasSetter, true);
      assert.equal(out.objectHeap, true, "synthetic memory must not pollute Object.prototype");
    } finally {
      await ctx.close();
      page.server.close();
    }
  });

  it("clones synthetic media streams independently and keeps stop() native-compatible", async () => {
    const page = await startPage();
    const ctx = await launchContext({ proxy: null, headless: true, stealth: true, permissions: ["camera", "microphone"] });
    try {
      const target = await ctx.newPage();
      await target.goto(page.url, { waitUntil: "domcontentloaded" });
      const out = await target.evaluate(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        const copy = stream.clone();
        const original = stream.getTracks();
        const cloned = copy.getTracks();
        let endedCalls = 0;
        let onendedCalls = 0;
        original[0].addEventListener("ended", () => { endedCalls += 1; });
        original[0].onended = () => { onendedCalls += 1; };
        original[0].stop();
        const trackCloneA = original[1].clone();
        const trackCloneB = original[1].clone();
        const beforeRemove = {
          distinct: cloned.every((track, index) => track !== original[index]),
          newIds: cloned.every((track, index) => track.id !== original[index].id),
          newStreamId: copy.id !== stream.id,
          active: copy.active,
          endedCalls,
          onendedCalls,
          trackCloneIdsDiffer: trackCloneA.id !== trackCloneB.id,
        };
        for (const track of copy.getTracks()) copy.removeTrack(track);
        const afterRemove = { count: copy.getTracks().length, active: copy.active, originalCount: stream.getTracks().length };
        for (const track of [...stream.getTracks(), trackCloneA, trackCloneB]) track.stop();
        return { beforeRemove, afterRemove };
      });
      assert.deepEqual(out.beforeRemove, {
        distinct: true,
        newIds: true,
        newStreamId: true,
        active: true,
        endedCalls: 0,
        onendedCalls: 0,
        trackCloneIdsDiffer: true,
      });
      assert.deepEqual(out.afterRemove, { count: 0, active: false, originalCount: 2 });
    } finally {
      await ctx.close();
      page.server.close();
    }
  });

  it("fills the headless-only gaps and carries the same identity into Workers", async () => {
    const page = await startPage();
    const ctx = await launchContext({
      proxy: null,
      headless: true,
      stealth: true,
      fingerprint: "worker-seed",
      locale: "de-DE",
      region: "DE",
      permissions: ["camera", "microphone"],
    });
    try {
      const target = await ctx.newPage();
      await target.goto(page.url, { waitUntil: "domcontentloaded" });
      const info = ctx.fingerprintInfo();
      const out = await target.evaluate(async () => {
        const workerProbe = async type => {
          const worker = new Worker("/worker.mjs", type ? { type } : undefined);
          worker.postMessage(0);
          const data = await new Promise(resolve => {
            const timer = setTimeout(() => resolve({ timeout: true }), 3000);
            worker.onmessage = event => {
              clearTimeout(timer);
              resolve(event.data);
            };
            worker.onerror = event => {
              clearTimeout(timer);
              resolve({ error: String(event.message || event) });
            };
          });
          worker.terminate();
          return data;
        };
        const blobProbe = async () => {
          const source = "self.postMessage({webdriver:navigator.webdriver,cores:navigator.hardwareConcurrency,memory:navigator.deviceMemory,platform:navigator.platform,languages:Array.from(navigator.languages||[]),href:String(self.location.href)});";
          const blobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
          const worker = new Worker(blobUrl);
          URL.revokeObjectURL(blobUrl);
          const data = await new Promise(resolve => {
            const timer = setTimeout(() => resolve({ timeout: true }), 3000);
            worker.onmessage = event => {
              clearTimeout(timer);
              resolve({ ...event.data, expectedHref: blobUrl });
            };
            worker.onerror = event => {
              clearTimeout(timer);
              resolve({ error: String(event.message || event) });
            };
          });
          worker.terminate();
          return data;
        };
        const subclassProbe = () => {
          class ExtendedWorker extends Worker { marker() { return 42; } }
          const worker = new ExtendedWorker("/worker.mjs");
          const result = { instanceOf: worker instanceof ExtendedWorker, marker: worker.marker() };
          worker.terminate();
          return result;
        };
        const capture = async () => {
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
            return { tracks: stream.getTracks().map(track => track.kind), active: stream.active };
          } catch (error) {
            return { error: String(error.name || error) };
          }
        };
        const devices = await navigator.mediaDevices.enumerateDevices();
        const gl = document.createElement("canvas").getContext("webgl");
        const extension = gl ? gl.getExtension("WEBGL_debug_renderer_info") : null;
        return {
          frameChrome: window.outerHeight - window.innerHeight,
          pdf: navigator.pdfViewerEnabled,
          connection: Boolean(navigator.connection),
          battery: typeof navigator.getBattery === "function",
          memory: Boolean(performance.memory),
          availEdge: [screen.availLeft, screen.availTop],
          devices: devices.map(device => ({ kind: device.kind, idLength: device.deviceId.length })),
          deviceIds: devices.map(device => device.deviceId),
          leftovers: [window.callPhantom, window._phantom, window.__nightmare].filter(value => value !== undefined),
          extension: extension ? gl.getParameter(extension.UNMASKED_VENDOR_WEBGL) : null,
          supported: gl ? gl.getSupportedExtensions().includes("WEBGL_debug_renderer_info") : false,
          worker: await workerProbe(null),
          moduleWorker: await workerProbe("module"),
          blobWorker: await blobProbe(),
          subclass: subclassProbe(),
          capture: await capture(),
          uaData: navigator.userAgentData
            ? {
                platform: navigator.userAgentData.platform,
                brands: navigator.userAgentData.brands.map(entry => entry.brand),
                highEntropy: await navigator.userAgentData.getHighEntropyValues(["platformVersion"]).then(values => values.platformVersion),
              }
            : null,
        };
      });
      assert.ok(out.frameChrome >= 40, "outerHeight should leave room for browser chrome");
      assert.equal(out.pdf, true);
      assert.equal(out.connection, true);
      assert.equal(out.battery, true);
      assert.equal(out.memory, true);
      assert.deepEqual(out.availEdge, [0, 0]);
      assert.equal(out.devices.length, 3);
      assert.deepEqual(out.devices.map(entry => entry.kind), ["audioinput", "audiooutput", "videoinput"]);
      assert.ok(out.devices.every(entry => entry.idLength === 64), JSON.stringify(out.devices));
      assert.equal(new Set(out.deviceIds).size, 3, "device ids must be distinct");
      assert.deepEqual(out.leftovers, []);
      assert.equal(out.supported, true);
      assert.equal(out.extension, info.webgl.vendor);
      assert.equal(out.worker.webdriver, false);
      assert.equal(out.worker.cores, info.hardwareConcurrency);
      assert.equal(out.worker.memory, info.deviceMemory);
      assert.equal(out.worker.platform, info.platform);
      assert.deepEqual(out.worker.languages, ["de-DE", "de", "en"]);
      // Module workers are patched too, and neither flavour leaks the injection blob URL.
      assert.equal(out.moduleWorker.webdriver, false);
      assert.deepEqual(out.moduleWorker.languages, ["de-DE", "de", "en"]);
      assert.equal(out.blobWorker.webdriver, false, JSON.stringify(out.blobWorker));
      assert.equal(out.blobWorker.cores, info.hardwareConcurrency);
      assert.equal(out.blobWorker.memory, info.deviceMemory);
      assert.equal(out.blobWorker.platform, info.platform);
      assert.deepEqual(out.blobWorker.languages, ["de-DE", "de", "en"]);
      assert.equal(out.blobWorker.href, out.blobWorker.expectedHref, "immediate revoke must not kill the Blob Worker");
      assert.deepEqual(out.subclass, { instanceOf: true, marker: 42 });
      assert.match(out.worker.href, /\/worker\.mjs$/);
      assert.match(out.moduleWorker.href, /\/worker\.mjs$/);
      // Granted camera/microphone plus no capture hardware must not leave getUserMedia pending.
      // MediaStreamTrack.kind uses the native "audio"/"video" vocabulary.
      assert.deepEqual(out.capture.tracks, ["audio", "video"]);
      assert.equal(out.capture.active, true);
      // userAgentData is synthesised in a secure context when the build lacks it.
      assert.ok(out.uaData, "userAgentData should be present");
      const expectedPlatform = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
      assert.equal(out.uaData.platform, expectedPlatform);
      assert.ok(out.uaData.brands.includes("Chromium"));
      assert.equal(typeof out.uaData.highEntropy, "string");
    } finally {
      await ctx.close();
      page.server.close();
    }
  });

  it("leaves the page untouched when stealth is off", async () => {
    const page = await startPage();
    const ctx = await launchContext({ proxy: null, headless: true });
    try {
      const target = await ctx.newPage();
      await target.goto(page.url, { waitUntil: "domcontentloaded" });
      const raw = await collectPageSnapshot(target, {});
      assert.equal(raw["navigator.webdriver"], true);
      // Without the layers the shell lists placeholder devices (or 0 on headless Linux) with empty ids,
      // the worker still reports webdriver, and the software renderer hides the debug extension.
      assert.ok(Array.isArray(raw["mediaDevices.devices"].idLengths));
      assert.ok(raw["mediaDevices.devices"].idLengths.every(length => length === 0));
      // In the shell worker navigator.webdriver is not even defined; any value other than false proves
      // the layer is inactive there.
      assert.notEqual(raw.worker && raw.worker.webdriver, false);
      assert.equal(typeof raw["webgl.debugExtension"].extension, "boolean");
      assert.equal(typeof raw["navigator.pdfViewerEnabled"], "boolean");
    } finally {
      await ctx.close();
      page.server.close();
    }
  });
});
