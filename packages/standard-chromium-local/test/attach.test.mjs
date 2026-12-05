import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  connectContext,
  connectViaSsh,
  launchDebugBrowser,
  resolveCdpEndpoint,
  terminateChild,
} from "../attach.js";

const WS = "ws://127.0.0.1:9222/devtools/browser/abc";

function fakeContext() {
  const calls = { initScripts: [], close: 0, newPages: 0 };
  const context = {
    calls,
    transport: undefined,
    addInitScript: async script => {
      calls.initScripts.push(script);
    },
    newPage: async () => {
      calls.newPages += 1;
      return { fake: true };
    },
    close: async () => {
      calls.close += 1;
    },
  };
  return context;
}

function fakeBrowser(contexts = [], { onClose } = {}) {
  const state = { newContext: 0, closed: 0 };
  return {
    state,
    contexts: () => contexts,
    newContext: async () => {
      state.newContext += 1;
      const created = fakeContext();
      contexts.push(created);
      return created;
    },
    newPage: async () => ({ context: () => contexts[0] }),
    close: async () => {
      state.closed += 1;
      onClose?.();
    },
  };
}

/** Minimal child-process double. No real pid, so terminateChild uses kill() and never signals a real PID. */
function fakeChild({ onKill } = {}) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.pid = undefined;
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killCalls = [];
  child.kill = signal => {
    child.killCalls.push(signal);
    onKill?.(signal);
    return true;
  };
  return child;
}

describe("resolveCdpEndpoint", () => {
  it("turns a bare http endpoint into the ws endpoint from /json/version", async () => {
    const seen = [];
    const probe = async url => {
      seen.push(url);
      return { webSocketDebuggerUrl: WS };
    };
    const resolved = await resolveCdpEndpoint("http://127.0.0.1:9222", { probe });
    assert.equal(resolved, WS);
    assert.deepEqual(seen, ["http://127.0.0.1:9222/json/version"]);
  });

  it("turns a bare ws endpoint into the ws endpoint from /json/version", async () => {
    const seen = [];
    const probe = async url => {
      seen.push(url);
      return { webSocketDebuggerUrl: WS };
    };
    const resolved = await resolveCdpEndpoint("ws://127.0.0.1:9222", { probe });
    assert.equal(resolved, WS);
    assert.deepEqual(seen, ["http://127.0.0.1:9222/json/version"]);
  });

  it("leaves a full /devtools/browser ws endpoint untouched", async () => {
    const probe = async () => {
      throw new Error("should not probe");
    };
    assert.equal(await resolveCdpEndpoint(WS, { probe }), WS);
    assert.equal(await resolveCdpEndpoint(WS + "/", { probe }), WS + "/");
  });

  it("reports a clear error when the version endpoint has no webSocketDebuggerUrl", async () => {
    await assert.rejects(
      () => resolveCdpEndpoint("http://127.0.0.1:9222", { probe: async () => ({ Browser: "Chrome/159" }) }),
      /did not expose webSocketDebuggerUrl/
    );
  });

  it("accepts an endpoint with no scheme as http", async () => {
    const seen = [];
    const resolved = await resolveCdpEndpoint("127.0.0.1:9222", {
      probe: async url => {
        seen.push(url);
        return { webSocketDebuggerUrl: WS };
      },
    });
    assert.equal(resolved, WS);
    assert.deepEqual(seen, ["http://127.0.0.1:9222/json/version"]);
  });
});

describe("connectContext", () => {
  it("passes the resolved ws endpoint to connectOverCDP", async () => {
    const context = fakeContext();
    const endpoints = [];
    const connectOverCDP = async endpoint => {
      endpoints.push(endpoint);
      return fakeBrowser([context]);
    };
    const result = await connectContext(
      { cdpEndpoint: "http://127.0.0.1:9222", stealth: true },
      { probe: async () => ({ webSocketDebuggerUrl: WS }), connectOverCDP }
    );
    assert.equal(result, context);
    assert.deepEqual(endpoints, [WS]);
    assert.equal(result.transport, "cdp");
    assert.equal(result.cdpEndpoint, WS);
  });

  it("applies the stealth and fingerprint init scripts to the attached context", async () => {
    const context = fakeContext();
    await connectContext(
      { cdpEndpoint: WS, stealth: true, fingerprint: true },
      { connectOverCDP: async () => fakeBrowser([context]) }
    );
    assert.ok(context.calls.initScripts.length >= 2);
    assert.ok(context.calls.initScripts.some(script => script.includes("stealthInit")));
    assert.ok(context.calls.initScripts.some(script => script.includes("fingerprintInit")));
    assert.equal(context.stealthInfo().enabled, true);
    assert.ok(context.fingerprintInfo());
  });

  it("reuses the existing context instead of spawning a blank one", async () => {
    const context = fakeContext();
    const browser = fakeBrowser([context]);
    const result = await connectContext({ cdpEndpoint: WS }, { connectOverCDP: async () => browser });
    assert.equal(result, context);
    assert.equal(browser.state.newContext, 0);
  });

  it("only disconnects on close: the user's context and browser are left running", async () => {
    const context = fakeContext();
    const browser = fakeBrowser([context]);
    const attached = await connectContext({ cdpEndpoint: WS }, { connectOverCDP: async () => browser });
    await attached.close();
    assert.equal(context.calls.close, 0);
    assert.equal(browser.state.closed, 1);
  });

  it("creates a context only when the remote browser has none", async () => {
    const browser = fakeBrowser([]);
    const attached = await connectContext({ cdpEndpoint: WS, stealth: true }, { connectOverCDP: async () => browser });
    assert.equal(browser.state.newContext, 1);
    assert.equal(attached, browser.contexts()[0]);
  });

  it("installs scripts on contexts created after attaching", async () => {
    const browser = fakeBrowser([fakeContext()]);
    await connectContext({ cdpEndpoint: WS, stealth: true }, { connectOverCDP: async () => browser });
    const created = await browser.newContext();
    assert.ok(created.calls.initScripts.some(script => script.includes("stealthInit")));
  });

  it("reports a clear error when attaching fails", async () => {
    await assert.rejects(
      () => connectContext({ cdpEndpoint: WS }, { connectOverCDP: async () => { throw new Error("boom"); } }),
      /failed to attach.*boom/
    );
  });

  it("rejects options it cannot honour instead of pretending to support them", async () => {
    await assert.rejects(() => connectContext({ cdpEndpoint: WS, proxy: "http://x" }), /unsupported option "proxy"/);
    await assert.rejects(() => connectContext({ cdpEndpoint: "" }), /non-empty string/);
  });

  it("binds the browser type method so the default connect path has its receiver", async () => {
    const { chromium } = await import("playwright");
    const original = chromium.connectOverCDP;
    let receiver;
    chromium.connectOverCDP = function (...args) {
      receiver = this;
      throw new Error("stubbed transport");
    };
    try {
      await assert.rejects(() => connectContext({ cdpEndpoint: WS }), /failed to attach.*stubbed transport/);
    } finally {
      chromium.connectOverCDP = original;
    }
    assert.equal(receiver, chromium);
  });
});

describe("launchDebugBrowser", () => {
  it("picks a free port and passes --remote-debugging-port/user-data-dir to the child", async () => {
    const child = fakeChild();
    const spawnCalls = [];
    let picked = 0;
    const result = await launchDebugBrowser(
      { userDataDir: "/tmp/profile", executablePath: "/bin/chromium" },
      {
        portPicker: async () => {
          picked += 1;
          return 4567;
        },
        spawn: (command, args, options) => {
          spawnCalls.push({ command, args, options });
          return child;
        },
        probe: async () => ({ webSocketDebuggerUrl: WS }),
        connectOverCDP: async endpoint => ({ contexts: () => [], close: async () => {}, endpoint }),
      }
    );
    assert.equal(picked, 1);
    assert.equal(spawnCalls[0].command, "/bin/chromium");
    assert.ok(spawnCalls[0].args.includes("--remote-debugging-port=4567"));
    assert.ok(spawnCalls[0].args.includes("--user-data-dir=/tmp/profile"));
    assert.equal(result.cdpEndpoint, "http://127.0.0.1:4567");
    assert.equal(result.port, 4567);
    await result.close();
    assert.ok(child.killCalls.length >= 1);
  });

  it("kills the child when the readiness probe never answers", async () => {
    const child = fakeChild();
    await assert.rejects(
      () =>
        launchDebugBrowser(
          { userDataDir: "/tmp/profile", executablePath: "/bin/chromium", startupTimeout: 150 },
          { portPicker: async () => 4568, spawn: () => child, probe: async () => { throw new Error("not up"); } }
        ),
      /did not answer .* within 150ms/
    );
    assert.ok(child.killCalls.includes("SIGTERM"));
  });

  it("never hardcodes 9222: the port comes from the picker", async () => {
    const child = fakeChild();
    const spawnCalls = [];
    await launchDebugBrowser(
      { userDataDir: "/tmp/profile", executablePath: "/bin/chromium" },
      {
        portPicker: async () => 51234,
        spawn: (command, args) => {
          spawnCalls.push(args);
          return child;
        },
        probe: async () => ({ webSocketDebuggerUrl: WS }),
        connectOverCDP: async () => ({ contexts: () => [], close: async () => {} }),
      }
    ).then(handle => handle.close());
    assert.ok(spawnCalls[0].some(arg => arg === "--remote-debugging-port=51234"));
  });
});

describe("connectViaSsh", () => {
  it("builds the expected -L forward and tears the tunnel down on close", async () => {
    const child = fakeChild();
    const spawnCalls = [];
    const context = fakeContext();
    let connectOptions = null;
    const result = await connectViaSsh(
      { host: "vm.example", user: "me", port: 2222, remotePort: 9222, localPort: 5555, stealth: true },
      {
        spawn: (command, args, options) => {
          spawnCalls.push({ command, args, options });
          return child;
        },
        probe: async () => ({ webSocketDebuggerUrl: WS }),
        connectContext: async options => {
          connectOptions = options;
          return context;
        },
      }
    );
    assert.equal(result, context);
    assert.equal(spawnCalls[0].command, "ssh");
    assert.deepEqual(spawnCalls[0].args.slice(0, 3), ["-N", "-L", "5555:127.0.0.1:9222"]);
    assert.ok(spawnCalls[0].args.includes("-p"));
    assert.equal(spawnCalls[0].args[spawnCalls[0].args.indexOf("-p") + 1], "2222");
    assert.equal(spawnCalls[0].args.at(-1), "me@vm.example");
    assert.equal(connectOptions.cdpEndpoint, "http://127.0.0.1:5555");
    assert.equal(result.transport, "ssh-cdp");
    assert.equal(result.tunnel.localPort, 5555);
    assert.equal(result.tunnel.remotePort, 9222);

    await result.close();
    assert.equal(context.calls.close, 1);
    assert.ok(child.killCalls.includes("SIGTERM"));
  });

  it("picks a free local port when localPort is omitted", async () => {
    const child = fakeChild();
    const args = [];
    const result = await connectViaSsh(
      { host: "vm", user: "me" },
      {
        portPicker: async () => 60123,
        spawn: (command, spawnArgs) => {
          args.push(...spawnArgs);
          return child;
        },
        probe: async () => ({ webSocketDebuggerUrl: WS }),
        connectContext: async () => fakeContext(),
      }
    );
    assert.ok(args.includes("60123:127.0.0.1:9222"));
    assert.equal(result.tunnel.localPort, 60123);
    await result.close();
  });

  it("fails fast with a clear error when the ssh binary is missing", async () => {
    const missing = Object.assign(new Error("spawn ssh ENOENT"), { code: "ENOENT" });
    await assert.rejects(
      () => connectViaSsh({ host: "vm", user: "me" }, { spawn: () => { throw missing; }, probe: async () => ({}) }),
      /ssh binary not found/
    );
  });

  it("accepts a first-contact host key and pins the identity file", async () => {
    const child = fakeChild();
    const args = [];
    const result = await connectViaSsh(
      { host: "vm", user: "me", port: 2222, remotePort: 9222, identityFile: "/tmp/key" },
      {
        spawn: (command, spawnArgs) => {
          args.push(...spawnArgs);
          return child;
        },
        probe: async () => ({ webSocketDebuggerUrl: WS }),
        connectContext: async () => fakeContext(),
      }
    );
    assert.ok(args.includes("StrictHostKeyChecking=accept-new"));
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("IdentitiesOnly=yes"));
    assert.equal(args[args.indexOf("-i") + 1], "/tmp/key");
    await result.close();
  });

  it("reports a host key verification failure instead of a generic exit", async () => {
    const child = fakeChild();
    const spawn = () => {
      setTimeout(() => {
        child.stderr.emit("data", "Host key verification failed.\n");
        child.exitCode = 255;
        child.emit("exit", 255, null);
      }, 0);
      return child;
    };
    await assert.rejects(
      () => connectViaSsh({ host: "vm", user: "me", port: 2222, timeout: 5_000 }, { spawn, probe: async () => null }),
      /host key verification failed for me@vm \(port 2222\)/
    );
  });

  it("reports an authentication failure from stderr instead of hanging", async () => {
    const child = fakeChild();
    const spawn = () => {
      setTimeout(() => {
        child.stderr.emit("data", "Permission denied (publickey).\n");
        child.exitCode = 255;
        child.emit("exit", 255, null);
      }, 0);
      return child;
    };
    await assert.rejects(
      () => connectViaSsh({ host: "vm", user: "me", timeout: 5_000 }, { spawn, probe: async () => null }),
      /ssh authentication failed/
    );
  });

  it("reports a taken local port from ssh's stderr", async () => {
    const child = fakeChild();
    const spawn = () => {
      setTimeout(() => {
        child.stderr.emit("data", "bind: Address already in use\n");
        child.exitCode = 255;
        child.emit("exit", 255, null);
      }, 0);
      return child;
    };
    await assert.rejects(
      () => connectViaSsh({ host: "vm", user: "me", localPort: 5555, timeout: 5_000 }, { spawn, probe: async () => null }),
      /local port 5555 .*already in use/
    );
  });

  it("probes the configured cdpPath before attaching", async () => {
    const child = fakeChild();
    const seen = [];
    const result = await connectViaSsh(
      { host: "vm", user: "me", localPort: 5555, cdpPath: "json/custom" },
      {
        spawn: () => child,
        probe: async url => {
          seen.push(url);
          return { webSocketDebuggerUrl: WS };
        },
        connectContext: async () => fakeContext(),
      }
    );
    assert.deepEqual(seen, ["http://127.0.0.1:5555/json/custom"]);
    await result.close();
  });

  it("times out with a clear error when the remote browser never listens", async () => {
    const child = fakeChild();
    await assert.rejects(
      () =>
        connectViaSsh(
          { host: "vm", user: "me", remotePort: 9333, timeout: 150 },
          { spawn: () => child, probe: async () => null }
        ),
      /remote browser at vm:9333 .* within 150ms/
    );
    assert.ok(child.killCalls.includes("SIGTERM"));
  });

  it("collapses repeated ssh stderr into one readiness message", async () => {
    const child = fakeChild();
    const spam = "channel 2: open failed: connect failed: Connection refused\n".repeat(6);
    const spawn = () => {
      setTimeout(() => child.stderr.emit("data", spam), 0);
      return child;
    };
    await assert.rejects(
      () =>
        connectViaSsh(
          { host: "vm", user: "me", remotePort: 9333, timeout: 300 },
          { spawn, probe: async () => null }
        ),
      error => {
        assert.equal((error.message.match(/Connection refused/g) || []).length, 1, error.message);
        assert.match(error.message, /remote browser at vm:9333/);
        return true;
      }
    );
  });
});

describe("terminateChild", () => {
  it("is a no-op for an already-exited child", async () => {
    const child = fakeChild();
    child.exitCode = 0;
    await terminateChild(child);
    assert.equal(child.killCalls.length, 0);
  });
});
