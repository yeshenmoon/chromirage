import assert from "node:assert/strict";
import { availableMemoryMB, launch, recommendMaxConcurrent } from "standard-chromium-local";
import { checkProfiles } from "./check-profiles.mjs";

const address = "http://local-smoke.test/";
const html = '<title>Local test</title><button onclick="this.textContent=\'done\'">check</button>';
const browsers = [];
// Cloud boxes are small and each Chromium costs real memory. The figure below was
// measured on the configuration this package targets -- Linux x86_64, Node v24,
// Debian 12, chromium-1255 -- where one page held ~1005 MiB of process-tree RSS and
// four concurrent browsers averaged 1030 MiB each. `availableMB` and
// `recommendedMaxConcurrent` are read from THIS machine at runtime, so they are the
// part to trust for the host actually running.
// Acceptance needs two browsers at once to prove process isolation, so it needs room
// for roughly two of them; below that the machine would be killed by the OOM killer
// mid-run and the failure would be cryptic. Report the budget instead of crashing.
const memoryBudget = {
    availableMB: availableMemoryMB() === null ? null : Math.round(availableMemoryMB()),
    perBrowserMBReference: 1030,
    perBrowserMBSource: "Linux x86_64 / Node v24 / Debian 12 / chromium-1255 (4-browser mean, 1 page)",
    recommendedMaxConcurrent: recommendMaxConcurrent(),
};
if (memoryBudget.recommendedMaxConcurrent < 2) {
    console.error(JSON.stringify({
        passed: false,
        phase: "memory budget",
        memoryBudget,
        error: "This machine does not have room for the two concurrent browsers this check requires. " +
            `Free memory is ${memoryBudget.availableMB === null ? "unknown" : memoryBudget.availableMB + " MiB"} ` +
            "(read from /proc/meminfo MemAvailable on this machine). " +
            "Resize the cloud machine so at least two browsers fit, then re-run.",
    }));
    process.exit(1);
}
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
    storageIsolated: true, survivorClick: true, closed: true,
    // Safe concurrency for this machine, so a Muse task script can size its pool
    // without re-measuring. Each browser holds ~1030 MiB on Linux x86_64.
    memoryBudget,
    ...profileChecks
  }));
} catch (error) {
  console.error(JSON.stringify({ passed: false, phase, error: String(error) }));
  process.exitCode = 1;
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
