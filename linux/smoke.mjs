import assert from "node:assert/strict";
import { launch } from "standard-chromium-local";
import { checkProfiles } from "./check-profiles.mjs";

const address = "http://local-smoke.test/";
const html = '<title>Local test</title><button onclick="this.textContent=\'done\'">check</button>';
const browsers = [];
let phase = "launch";
try {
  const results = await Promise.allSettled([launch(), launch()]);
  for (const result of results) if (result.status === "fulfilled") browsers.push(result.value);
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  phase = "process and storage isolation";
  const sessions = await Promise.all(browsers.map(async (browser, index) => {
    const diagnostics = await browser.newBrowserCDPSession();
    const { processInfo } = await diagnostics.send("SystemInfo.getProcessInfo");
    const pid = processInfo.find(entry => entry.type === "browser")?.id;
    assert.ok(Number.isInteger(pid) && pid > 0);
    await diagnostics.detach();
    const page = await browser.newPage();
    await page.route(address, route => route.fulfill({ body: html, contentType: "text/html" }));
    await page.goto(address, { timeout: 10000 });
    assert.equal(await page.title(), "Local test");
    await page.evaluate(value => {
      localStorage.setItem("session", value);
      document.cookie = "session=" + value + "; path=/";
    }, String(index));
    return { page, pid };
  }));
  assert.notEqual(sessions[0].pid, sessions[1].pid);
  for (const [index, { page }] of sessions.entries()) {
    assert.equal(await page.evaluate(() => localStorage.session), String(index));
    assert.equal(await page.evaluate(() => document.cookie), "session=" + index);
  }
  phase = "remaining browser after peer closes";
  await browsers[0].close();
  const button = sessions[1].page.getByRole("button");
  await button.click({ timeout: 5000 });
  assert.equal(await button.innerText(), "done");
  const version = browsers[1].version();
  await browsers[1].close();
  phase = "compatibility and persistent browser restart";
  const profileChecks = await checkProfiles();
  console.log(JSON.stringify({
    passed: true, platform: process.platform, arch: process.arch, node: process.version,
    browser: version, concurrentProcesses: sessions.map(({ pid }) => pid),
    storageIsolated: true, survivorClick: true, closed: true, ...profileChecks
  }));
} catch (error) {
  console.error(JSON.stringify({ passed: false, phase, error: String(error) }));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(browsers.map(browser => browser.close()));
}
