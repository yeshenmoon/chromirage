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

## 云端内存定容（小内存云机必读）

浏览器是这个包最贵的资源。下面的数据是在**本包目标环境**实测的：**Linux x86_64、Node v24、Debian 12、chromium-1255**（x86_64 二进制经 Rosetta 2 翻译跑在 aarch64 VM 上，最接近 Muse 原生主机；原生 x86_64 硬件可能略有出入，需要精确预算请在 Muse 机器上再测一次）。

| 场景 | 进程树 RSS（Linux x86_64 实测） |
| --- | --- |
| 1 个浏览器 + 1 页 | **~1005 MiB**（1004.3 / 1008.8 两次） |
| 1 个浏览器 + 2 页 | ~1383 MiB（第二页约 +378） |
| 4 个浏览器并发 | 4119 MiB（各 1026–1032，均值 **1030**） |
| 全部关闭后残留 | 全部回收，无泄漏 |

启动耗时约 1.6–1.7s，不是瓶颈；**内存才是**。

> ⚠️ 同一份构建在 **macOS arm64 / Node v26** 上量到的是 ~642 MiB（1 页）、2541 MiB（4 个并发）——**比 Linux 低 57%**。那是异常值，**不要用 macOS 的数字给云机定容**：按 642 算，4GB 云机会被要求开 5 个并发（5 × 1030 = 5150 MiB）直接被 OOM killer 打死。

因此并发上限不要写死：

```js
import { createBrowserPool, recommendMaxConcurrent } from "standard-chromium-local";

// 先看看这台云机建议开几个（读的是运行时那台机器的 /proc/meminfo）
console.log(recommendMaxConcurrent()); // 例如 2GB 云机 -> 1，4GB -> 3

const pool = createBrowserPool({
  maxConcurrent: "auto",   // 按可用内存定容，小 VM 不会被 OOM
  maxMemoryMB: 1024,       // 单个浏览器超过就告警/关闭（看门狗）
});
await pool.withBrowser(async (browser) => {
  const page = await browser.newPage();
  await page.setContent("<title>Muse</title>");
});
console.log(pool.stats()); // maxConcurrent / active / queued / memoryKills / orphanReaps
```

定容口径以本包的 Linux 优先：读 `/proc/meminfo` 的 `MemAvailable`（已扣掉可回收页缓存，即 OOM killer 眼里的余量）；macOS 才用 `vm_stat` 汇总 free + inactive + speculative + purgeable。**注意不要用 `os.freemem()` 定容**——它在 24GiB 的 Mac 上只报约 1.1GiB，会把桌面机误判成只够开 1 个浏览器。

默认按每个浏览器 **1100MiB**（高于 Linux 实测均值 1030）、预留 512MiB 给系统与 Node 进程计算，上限 8、下限 1。读不到内存时退回 2。`maxConcurrent` 默认仍是 4（兼容旧行为）；**云机请显式用 `"auto"`**，或按 `recommendMaxConcurrent()` 的返回值自己写。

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

> 能力边界说明：本包使用标准 Playwright Chromium；除环境配置对齐、虚拟显示、代理容错、观测诊断与资源看门狗外，另有可选的 stealth / 指纹 / 挑战行为层（见下方反检测一节），默认关闭。

## 反检测能力（面向站点自动化防火墙）

站点自动化防火墙要过的三关是自动化痕迹、补丁破绽、指纹矛盾；本包的可选层把三关一起处理，并用一个自检脚本逐项对表。默认仍然关闭，关闭时启动参数与 1.1 完全一致。

在任务脚本里使用：

```js
import { challengePreset, launchPersistentContext, visitWithChallenge } from "standard-chromium-local";

const context = await launchPersistentContext({ userDataDir, ...challengePreset() });
const page = context.pages()[0] ?? (await context.newPage());
const result = await visitWithChallenge(page, "https://target.example/");
console.log(result.layer, result.challenge.cleared); // ok / challenge
```

各层含义（全部是 addInitScript，不改二进制）：

| 层 | 做什么 | 开关 |
| --- | --- | --- |
| 自动化痕迹 | navigator.webdriver=false、补 window.chrome/runtime、补 5 插件 2 mimeType、Notification 与 permissions 对齐、无头 UA 去 HeadlessChrome、userAgentData 与 UA 一致 | stealth（逐层可关） |
| 补丁完整性 | 所有被改函数 toString 返回 native code，描述符与原生 IDL 一致，原型链真实 | stealth.patchIntegrity |
| 指纹 | 按 profile 种子生成并持久化整套自洽指纹（Canvas/Audio 噪声、WebGL、CPU/内存、字体、屏幕链、语音、语言），同 profile 稳定、跨 profile 不同 | fingerprint |
| 挑战行为 | 拟人鼠标轨迹、自然滚动与停顿、轮询 cf_clearance、Turnstile 复选框移过去点一次 | behavior.js / challenge.js |
| WebRTC 泄漏 | 代理下过滤 private/local ICE 候选并清洗 SDP | stealth.webrtc + webrtcLeakPrevention |
| 无头缺口 | deviceMemory、pdfViewerEnabled、connection/getBattery/performance.memory、窗口外框、screen 边缘、媒体设备枚举（稳定 deviceId）、Worker 内的同一身份、ChromeDriver/Selenium 残留清理 | stealth.deviceHints / .mediaDevices / .workers / .artifacts |
| WebGL 扩展 | 软件渲染器隐藏的 WEBGL_debug_renderer_info 一并合成，渲染器字符串可被读到 | 随 fingerprint.webgl |

### 验收命令

```sh
bash doctor.sh --fingerprint --stealth            # 19~21 条跨字段断言，0=全通过，1=有矛盾
bash doctor.sh --network --stealth --headful URL  # 逐站给出 layer：transport/proxy/tls/challenge/fingerprint/stealth
```

doctor 的输出是给验收对表用的：卡在哪一层直接写在每个站点的 layer 字段，不用自己猜是被墙、被挑战还是指纹露了。**注意**：--fingerprint 不带 --stealth 时是只读报告，navigator.webdriver 仍为 true，这不算失败。

### 挑战预设要点

- challengePreset() 默认 headless: false + xvfb: "auto" + stealth + fingerprint；受挑战站点就该这么起。
- visitWithChallenge() 先访问站点首页预热（滚动、停顿），再进目标页，避免裸进深链被直接判死。
- 拿到 clearance 后用 rememberClearance(manager, name, { exitIp, userAgent }) 存进 profile；下次 reuseClearance(manager, name, { exitIp }) 比对，换出口自动 purge。cf_clearance 与出口 IP/UA 绑定，换出口复用必然失效。

### 限制

- 两个 SDK 都提供这些开关并执行同一份页面补丁；行为引擎与自检也有 Python 版本（同步 + async）。
- 假 MediaStream 没有真实帧（video.srcObject 会黑屏，只适用于结构检测），且仅在无采集设备或权限被拒时启用；Canvas 噪声只改已绘制像素。
- 无头 shell 没有 navigator.userAgentData（有头下有）；字体只伪造可见性；Canvas 噪声为 ±1。
- 不接第三方打码/求解服务；站点升级检测后仍可能被识别。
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