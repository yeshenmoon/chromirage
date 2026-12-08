import { execSync } from "node:child_process";
import { launch, getProcessTreeRssMB, recommendMaxConcurrent, availableMemoryMB } from "/work/sdk/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(JSON.stringify({
  where: "linux-x86_64 container (node:24-bookworm) via Rosetta on aarch64 VM",
  arch: execSync("uname -m", { encoding: "utf8" }).trim(),
  node: process.version,
  os: execSync("(. /etc/os-release; echo $PRETTY_NAME)", { encoding: "utf8" }).trim(),
  availableMBAtStart: Math.round(availableMemoryMB()),
}));

async function one(label) {
  const t0 = Date.now();
  const browser = await launch({ headless: true });
  const launchMs = Date.now() - t0;
  // Resolve the browser PID through the CDP process info, same as linux/smoke.mjs.
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  const pid = processInfo.find((e) => e.type === "browser")?.id;
  await session.detach();
  const page = await browser.newPage();
  await page.setContent("<title>m</title><p>hello</p>");
  await sleep(2000);
  const rss1 = getProcessTreeRssMB(pid);
  const page2 = await browser.newPage();
  await page2.setContent("<p>x</p>");
  await sleep(1200);
  const rss2 = getProcessTreeRssMB(pid);
  console.log(JSON.stringify({ label, launchMs, pid, rssOnePageMB: rss1, rssTwoPagesMB: rss2 }));
  await browser.close();
  await sleep(800);
  return { launchMs, rss1, rss2 };
}

console.log("--- single browser ---");
await one("run1");
await one("run2");

console.log("--- 4 concurrent ---");
{
  const t0 = Date.now();
  const browsers = await Promise.all(Array.from({ length: 4 }, () => launch({ headless: true })));
  const wall = Date.now() - t0;
  const pids = [];
  for (const b of browsers) {
    const s = await b.newBrowserCDPSession();
    const { processInfo } = await s.send("SystemInfo.getProcessInfo");
    pids.push(processInfo.find((e) => e.type === "browser")?.id);
    await s.detach();
    const p = await b.newPage();
    await p.setContent("<p>x</p>");
  }
  await sleep(2500);
  const each = pids.map((pid) => getProcessTreeRssMB(pid));
  const total = each.reduce((a, b) => a + (b ?? 0), 0);
  console.log(JSON.stringify({
    label: "4-concurrent", wallMs: wall, perBrowserMB: each.map((n) => Math.round(n)),
    totalMB: Math.round(total), meanMB: Math.round(total / 4),
  }));
  await Promise.all(browsers.map((b) => b.close()));
  await sleep(1200);
  const leftover = pids.map((pid) => getProcessTreeRssMB(pid));
  console.log(JSON.stringify({ label: "after-close residual MB", leftover }));
}

console.log("--- auto sizing on this box ---");
console.log(JSON.stringify({
  availableMB: Math.round(availableMemoryMB()),
  recommendMaxConcurrent: recommendMaxConcurrent(),
}));
