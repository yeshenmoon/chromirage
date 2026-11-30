# standard-chromium-local 1.1

用官方 Playwright 1.65.1 启动配套的 Chromium。需要 Node.js 22.12 或以上版本。

## 安装和导入

在独立项目中使用随附的本地 npm 包。桌面包的示例目录已经备好模块和浏览器，运行时沿用随包示例设置的 `PLAYWRIGHT_BROWSERS_PATH`。自己安装 SDK 时，可用以下命令下载 Chromium。

```sh
npm install ./standard-chromium-local-1.1.0.tgz
npx playwright install --no-shell chromium
```

ESM 可用 `import { launch, launchContext, launchPersistentContext } from "standard-chromium-local"`。CommonJS 可用 `const { launchContext } = require("standard-chromium-local")`。随附的本地 `cloakbrowser` 兼容包支持同样三个入口。

## 普通浏览器、临时上下文和持久资料

```js
import { launch, launchContext, launchPersistentContext } from "standard-chromium-local";

const browser = await launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent("<title>本地测试</title>");
  console.log(await page.title());
} finally {
  await browser.close();
}

const context = await launchContext({
  locale: "zh-TW", timezone: "Asia/Taipei", viewport: { width: 960, height: 640 }
});
try {
  const page = await context.newPage();
  console.log(await page.evaluate(() => navigator.language));
} finally {
  await context.close();
}

const profile = await launchPersistentContext({ userDataDir: "./test-profile", headless: true });
try {
  const page = profile.pages()[0] ?? await profile.newPage();
  await page.setContent("<title>资料测试</title>");
} finally {
  await profile.close();
}
```

| 入口 | 返回对象及关闭方式 | 可用选项 |
| --- | --- | --- |
| `launch(options?)` | 标准 Playwright Browser，用 `browser.close()` 关闭 | `headless`、`timeout`、`locale`、`timezone`、`timezoneId`、`viewport`、`colorScheme` |
| `launchContext(options?)` | 独立浏览器的临时 BrowserContext，用 `context.close()` 同时关闭浏览器 | 上述选项，以及 `contextOptions` |
| `launchPersistentContext(options)` | 标准持久化 BrowserContext，用 `context.close()` 关闭并写回资料 | 上述上下文选项，以及必填的字符串 `userDataDir` |

`headless` 默认开启，`timeout` 的单位为毫秒。时区使用 IANA 名称，同时传入两个时区字段时采用 `timezone`。`viewport` 接受正整数宽高或 `null`。`launch()` 接收的语言、时区、视口与配色作为后续 `browser.newPage()` 和 `browser.newContext()` 的默认值，调用这些方法时可以用标准 Playwright 字段（例如 `timezoneId`）覆盖。两个直接返回上下文的入口默认跟随浏览器窗口。

`contextOptions` 支持 `locale`、`timezoneId`、`viewport`、`colorScheme` 和 `acceptDownloads`。顶层显式设置优先。临时上下文还可在此传入 Playwright 的 `storageState` 以恢复 Cookie 和站点存储，例如 `launchContext({ contextOptions: { storageState: "./state.json" } })`。持久上下文使用 `userDataDir` 恢复资料，该路径须为非空字符串。重启时先关闭旧上下文，再打开同一目录。包装器会明确报告不支持的顶层或嵌套选项。
