import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

process.env.PLAYWRIGHT_BROWSERS_PATH ||= fileURLToPath(
  new URL("../Local Chromium.app/Contents/Resources/browsers/", import.meta.url)
);
const { launch } = await import("standard-chromium-local");

// 通过本地响应提供同一个页面，以便检查不同浏览器对同一站点的存储隔离。
const url = "http://independent-session.test/";
const html = '<title>并发检查</title><button onclick="this.textContent=\'已点击\'">测试</button>';
const launches = await Promise.allSettled(Array.from({ length: 3 }, () => launch()));
const browsers = launches.filter(result => result.status === "fulfilled").map(result => result.value);

try {
  const failed = launches.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  const sessions = await Promise.all(browsers.map(async (browser, index) => {
    const name = "窗口" + (index + 1);
    const cdp = await browser.newBrowserCDPSession();
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    const pid = processInfo.find(process => process.type === "browser")?.id;
    assert.ok(Number.isInteger(pid) && pid > 0);
    await cdp.detach();
    const page = await browser.newPage();
    await page.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
    await page.goto(url);
    await page.evaluate(value => {
      localStorage.setItem("session", value);
      document.cookie = "owner=" + encodeURIComponent(value) + "; path=/";
    }, name);
    return { name, pid, page };
  }));
  assert.equal(new Set(sessions.map(session => session.pid)).size, 3);
  for (const { name, pid, page } of sessions) {
    assert.equal(await page.evaluate(() => localStorage.getItem("session")), name);
    assert.equal(await page.evaluate(() => decodeURIComponent(document.cookie)), "owner=" + name);
    console.log(name, "PID", pid, "存储隔离通过");
  }
  await browsers[0].close();
  for (const { page } of sessions.slice(1)) {
    await page.getByRole("button", { name: "测试" }).click();
    assert.equal(await page.getByRole("button").innerText(), "已点击");
  }
  console.log("关闭第一个浏览器后，其余两个仍可操作页面。");
} finally {
  await Promise.allSettled(browsers.map(browser => browser.close()));
}
