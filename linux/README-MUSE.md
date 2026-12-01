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

## 代理与沙箱出口

默认启动时，SDK 会自动读取当前环境的 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 和 `NO_PROXY`，并通过本地回环转发桥发送预认证 `CONNECT` 隧道，避免云端沙箱出口代理下出现 `net::ERR_TUNNEL_CONNECTION_FAILED`。也支持代理列表自动故障切换、启动前健康检查（`proxyHealthCheck`）、上游错误回调（`onProxyError`）、区域预设对齐（`region`）与 Linux Xvfb 有头模式（`xvfb`）：

```js
const context = await launchContext({
  proxy: [
    "http://user:pass@primary-proxy:8080",
    "socks5h://backup-proxy:1080",
  ],
  proxyHealthCheck: true,
  region: "US",
  xvfb: true,
});
```

## 安装容错与一键网络诊断

- **断点续传兜底安装**：当 `bash install.sh` 调用 Playwright 内置下载器因网络中断失败时，脚本会自动切换为兜底流程：解析 `playwright install --dry-run` 给出的下载地址与目标目录，依次尝试 Playwright CDN / 镜像（支持 `PLAYWRIGHT_DOWNLOAD_HOST`）和 Chrome for Testing 官方 GCS 镜像；每个源用 `curl -C -` 断点续传并显式重试（默认 5 次，`LOCAL_CHROMIUM_DOWNLOAD_RETRIES` / `LOCAL_CHROMIUM_DOWNLOAD_RETRY_DELAY` 可调，兼容无 `--retry-all-errors` 的旧 curl），服务端不支持 Range 时自动从头下载，404/403 的源立即换下一个。下载完成后打印 SHA-256（设置 `LOCAL_CHROMIUM_ARCHIVE_SHA256` 强制校验）、做 ZIP 完整性校验，解压到暂存目录并确认浏览器可执行文件存在后，才原子替换 `$PLAYWRIGHT_BROWSERS_PATH/chromium-<rev>` 并写入 `INSTALLATION_COMPLETE`；失败时保留分片以便下次续传，且不会破坏已有安装。也支持提前下载后离线安装：`bash install.sh --chromium-archive /path/to/chrome-linux64.zip`。
- **一键结构化诊断（`doctor.sh --network`）**：一条命令完成代理健康检查 + 可选出口 GeoIP 对齐（`--geoip`）+ 目标站点观测 + 控制台/失败请求收集 + 失败页面自动截图（`--screenshot-dir`），直接输出完整 JSON（`ok` / `interstitial` / `interstitial_timeout` / `blocked` / `proxy_error` / `tls_error` / `network_error` / `timeout`，含 `hint`、`attempts`、`retried`）：

```sh
bash doctor.sh --network --proxy socks5://proxy-host:1080 --geoip --screenshot-dir ./diag-shots https://example.com
# 沙箱出口代理会重签 HTTPS 证书时，传入其 CA（PEM）：
bash doctor.sh --network --proxy http://proxy-host:8080 --ca-cert /etc/ssl/egress-ca.pem https://example.com
```

默认等待窗口 `--settle 30000`（被动观察，必要时自适应延长至 `--max-settle`，绝不点击或绕过挑战），`--retries 1`（仅对 `network_error` / `timeout` 重试一次，`--retry-delay <ms>`）。**退出码**：`0` 全部成功；`1` 有 URL 不是 `ok`；`2` 诊断自身出错（`report.error` 非空、代理不可达、参数错误或结果数量与 URL 数不符）。因此可直接用 `bash doctor.sh --network ... && echo OK` 做门禁。
- **TLS 拦截（`caCertPath`）**：脚本中使用 `launchContext({ proxy, caCertPath: "/path/egress-ca.pem" })`；PEM 会被校验并转换为 SPKI 指纹交给 Chromium，同时让本地桥与 GeoIP 信任它。限制：Chromium 只会匹配服务器下发证书链中的证书，若服务器不下发根 CA，请把下发的叶子/中间证书一并放入 PEM。

> 能力边界说明：本包始终使用标准 Playwright Chromium，仅提供合规的环境配置对齐、虚拟显示、代理容错、观测诊断与资源看门狗，不包含反检测伪装、不隐藏 `webdriver`、不绕过站点挑战或风控。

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
