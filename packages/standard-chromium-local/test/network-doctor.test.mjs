import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { chromium } from "playwright";
import { closedPort, startSocks5 } from "./helpers/socks5.mjs";

const doctor = fileURLToPath(new URL("../../../linux/network-doctor.mjs", import.meta.url));
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

function runDoctor(args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [doctor, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`network-doctor timed out: ${args.join(" ")}\n${stderr}`));
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      let report = null;
      try {
        report = JSON.parse(stdout);
      } catch {
        // usage errors do not print JSON
      }
      resolve({ code, signal, stdout, stderr, report });
    });
  });
}

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

describe("network-doctor CLI exit codes (field issue: --proxy failed and exited 0)", () => {
  it("accepts --proxy socks5://... and exits 2 with a proxy_error report when the proxy is unreachable", async () => {
    const port = await closedPort();
    const { code, report } = await runDoctor(["--proxy", `socks5://127.0.0.1:${port}`, "http://127.0.0.1:9/"]);
    assert.equal(code, 2);
    assert.ok(report);
    assert.match(report.error, /^Proxy unreachable: socks5:\/\/127\.0\.0\.1:\d+ \(.*ECONNREFUSED/);
    assert.doesNotMatch(report.error, /unsupported option/);
    assert.equal(report.proxyHealth.ok, false);
    assert.equal(report.proxyHealth.results.length, 1);
    assert.deepEqual(report.summary.countsByStatus, { proxy_error: 1 });
    assert.equal(report.summary.allOk, false);
    assert.equal(report.summary.exitCode, 2);
    assert.equal(report.results.length, 0);
  });

  it("exits non-zero on usage errors", async () => {
    for (const args of [["--proxy"], ["--bogus"], ["--settle", "-1"], ["--retries", "x"], ["--ca-cert"]]) {
      const { code, stderr } = await runDoctor(args);
      assert.equal(code, 2, args.join(" "));
      assert.match(stderr, /Error:/);
    }
    const help = await runDoctor(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stderr, /Exit codes: 0 = every URL ok/);
    assert.match(help.stderr, /--settle 30000/);
  });

  it("exits 2 and reports the error for an invalid --ca-cert path", async () => {
    const { code, report } = await runDoctor(["--ca-cert", "/nonexistent/ca.pem", "--no-health-check", "http://127.0.0.1:9/"]);
    assert.equal(code, 2);
    assert.match(report.error, /caCertPath: cannot read/);
    assert.equal(report.summary.allOk, false);
  });

  it("exits 2 on proxy health-check argument errors and never exits 0 with an error set", async () => {
    const { code, report } = await runDoctor(["--proxy", "ftp://127.0.0.1:1", "http://127.0.0.1:9/"]);
    assert.equal(code, 2);
    assert.ok(report.error);
    assert.equal(report.summary.allOk, false);
  });

  it("with --no-health-check and a dead proxy, still exits non-zero with a proxy_error result", { skip: !hasChromium }, async () => {
    const port = await closedPort();
    const { code, report } = await runDoctor([
      "--proxy", `socks5://127.0.0.1:${port}`, "--no-health-check", "--retries", "0", "--timeout", "8000", "https://example.invalid/",
    ]);
    assert.equal(code, 1);
    assert.equal(report.results[0].status, "proxy_error");
    assert.equal(report.results[0].attempts, 1);
    assert.ok(report.results[0].hint);
    assert.equal(report.summary.exitCode, 1);
  });

  it("exits 0 with a working SOCKS5 proxy and ok page, 1 when a URL is not ok", { skip: !hasChromium }, async () => {
    const socks = await startSocks5();
    const site = await listen((req, res) => {
      if (req.url === "/blocked") {
        res.writeHead(403, { "content-type": "text/html" });
        res.end("<html><title>Access Denied</title></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><title>Doctor OK</title><body>ok</body></html>");
    });
    try {
      const okRun = await runDoctor(["--proxy", socks.url, "--timeout", "15000", `http://127.0.0.1:${site.port}/`]);
      assert.equal(okRun.code, 0, okRun.stderr);
      assert.equal(okRun.report.error, null);
      assert.equal(okRun.report.proxyHealth.ok, true);
      assert.equal(okRun.report.results[0].status, "ok");
      assert.equal(okRun.report.results[0].attempts, 1);
      assert.equal(okRun.report.summary.allOk, true);
      assert.equal(okRun.report.summary.exitCode, 0);

      const mixed = await runDoctor([
        "--proxy", socks.url, "--timeout", "15000", "--settle", "0",
        `http://127.0.0.1:${site.port}/`, `http://127.0.0.1:${site.port}/blocked`,
      ]);
      assert.equal(mixed.code, 1);
      assert.deepEqual(mixed.report.summary.countsByStatus, { ok: 1, blocked: 1 });
      assert.equal(mixed.report.summary.allOk, false);
    } finally {
      await socks.close();
      site.server.close();
    }
  });
});
