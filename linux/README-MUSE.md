# Muse 云端电脑 · Local Chromium 1.1

本包给有终端的 Linux 工作环境使用。它在当前工作环境里提供一个可由任务脚本调用的标准浏览器；Muse 的内置浏览工具继续由平台管理。调用本包不需要 CloakBrowser Key。

## 安装并验收

1. 把 ZIP 完整解压到可写且允许运行程序的目录。进入能看到 `install.sh` 的目录。
2. 运行 `bash install.sh`。安装程序复用随包提供的 JavaScript 模块，按实际 CPU 取得匹配的运行时和浏览器。
3. 如果报告缺少系统共享库，而且当前账号已获准在这台 Debian/Ubuntu 云电脑安装系统软件，可运行 `bash install.sh --with-system-deps`。如果没有该权限，保留缺失库名以便诊断。
4. 以测试输出中的 JSON 作为验收结果。`passed: true` 表示双进程隔离和页面操作通过。`profileRestoredAfterRestart: true` 表示浏览器关闭并重开后，测试页的持久 Cookie 与本地存储均成功读回。请返回该行和本包的完整安装目录。出现错误时，请返回出错步骤与实际错误。

## 在后续任务中调用

在解压目录创建 `task.mjs`。任务使用标准 Playwright Browser 对象，例如：

```js
import { launch } from "standard-chromium-local";

const browser = await launch();
try {
  const page = await browser.newPage();
  await page.setContent("<title>Muse browser test</title>");
  console.log(await page.title());
} finally {
  await browser.close();
}
```

在本目录运行 `bash run.sh ./task.mjs`。以后也可以运行 `bash doctor.sh` 重新检查。脚本文件放在本目录或其子目录中，Node 就能找到随包模块。首次安装的网络、系统依赖和资源要求见 `LINUX-INSTALL.md`。

## 复用工作资料

已有脚本可以在本包目录中从 `cloakbrowser` 导入 `launch`、`launchContext`、`launchPersistentContext`。这个本地模块将这三个入口转给标准 Playwright 实现。其他依赖 CloakBrowser 专有功能的代码需要另行适配。

```js
import { launchPersistentContext } from "cloakbrowser";
import { fileURLToPath } from "node:url";

const userDataDir = fileURLToPath(new URL("./profiles/my-task", import.meta.url));
const context = await launchPersistentContext({ userDataDir, locale: "zh-CN" });
try {
  const page = await context.newPage();
  await page.setContent("<title>Workspace ready</title>");
  console.log(await page.title());
} finally {
  await context.close();
}
```

同一任务再次使用同一目录，可以恢复 Chromium 存下的站点数据。需要并行运行的任务各用自己的目录。可恢复的登录还取决于网站自身的会话有效期。JavaScript 接口说明见 `node_modules/standard-chromium-local/README.md`。[Playwright 浏览器上下文](https://playwright.dev/docs/api/class-browsercontext) · [Playwright 持久化资料目录](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)
