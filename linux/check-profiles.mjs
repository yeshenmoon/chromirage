import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchContext, launchPersistentContext } from "cloakbrowser";

const address = "http://workspace-check.test/";

async function openTestPage(context) {
  await context.route(address, route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: "<title>Profile test</title><main>本地测试页</main>",
  }));
  const page = await context.newPage();
  await page.goto(address, { timeout: 10000 });
  return page;
}

export async function checkProfiles() {
  const profile = await mkdtemp(join(tmpdir(), "local-chromium-profile-check-"));
  try {
    const context = await launchContext({ locale: "fr-FR", timezone: "Europe/Paris", viewport: { width: 900, height: 620 } });
    try {
      const page = await openTestPage(context);
      const observed = await page.evaluate(() => [
        navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, innerWidth, innerHeight
      ]);
      assert.deepEqual(observed, ["fr-FR", "Europe/Paris", 900, 620]);
    } finally {
      await context.close();
    }
    const first = await launchPersistentContext({ userDataDir: profile });
    try {
      const page = await openTestPage(first);
      await page.evaluate(() => {
        localStorage.setItem("note", "保留成功");
        document.cookie = "sample=yes; Max-Age=3600; Path=/";
      });
    } finally {
      await first.close();
    }
    const reopened = await launchPersistentContext({ userDataDir: profile });
    try {
      const page = await openTestPage(reopened);
      assert.deepEqual(await page.evaluate(() => [localStorage.getItem("note"), document.cookie]), ["保留成功", "sample=yes"]);
    } finally {
      await reopened.close();
    }
    return { legacyImport: true, contextSettings: true, profileRestoredAfterRestart: true };
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}
