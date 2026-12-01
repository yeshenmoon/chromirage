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

## 反检测能力与边界（Anti-detection capability & boundaries）

**本包不隐藏自动化、不伪造指纹、不绕过挑战。** 它始终启动标准、未修改的官方 Playwright Chromium：

- 不隐藏或改写 `navigator.webdriver`：标准自动化下它保持为 `true`；不伪造 `window.chrome`，不改写 `Function.prototype.toString`，不向页面注入任何脚本。
- 不对 Canvas / WebGL / Audio 加噪声，不伪装渲染器或硬件信息，不做按资料随机化的指纹。
- 不生成合成的人类鼠标 / 滚动输入；不点击、求解或绕过 Cloudflare Turnstile、验证码或 WAF 挑战，不使用第三方求解服务。
- 因此它**与打过补丁的 Chromium 类反检测工具不对等，也不宣称对等**：被站点识别为自动化流量、遇到挑战页都是可能且正常的结果。包内只做被动观测与诚实报告。

下表逐项说明各指纹 / 自动化表面如何处理。标记含义：`aligned`＝本包按出口一致地设置；`reported-only`＝自检会报告，但不做任何修改；`opt-in, Chromium-native`＝默认关闭，开启后只使用 Chromium 自带开关；`not handled / intentionally not spoofed`＝不处理（含 JS 层无法触及或有意不伪造）。

| 表面 | 本包的处理方式 | 说明 |
| --- | --- | --- |
| `navigator.webdriver` | `reported-only` | 标准 Playwright 自动化下恒为 `true`。自检如实报告，既不隐藏也不当作失败项。 |
| `window.chrome` / `chrome.runtime` | `reported-only` | 报告浏览器实际暴露的形状（Chromium 159 无头实测：`window.chrome` 只有 `app`/`csi`/`loadTimes`，`chrome.runtime` 不存在）。不伪造。 |
| `navigator.plugins` / `mimeTypes` | `reported-only` | 只报告数量，不伪造。 |
| `Notification.permission` 与 `permissions.query` | `reported-only` | 自检并排列出两者，给出信息性一致性提示；不修补。 |
| WebRTC 本地/公网 IP | `opt-in, Chromium-native` | 仅在传入 ``webrtcLeakPrevention`` 时，由内部向 Chromium 追加其原生的 `--webrtc-ip-handling-policy=<策略>` 开关（不是 JS 垫片，不触碰页面 API，原始 `args` 仍被拒绝）。限制：它只约束 ICE/UDP 候选的暴露；不会让 WebRTC 消失，页面仍可探测到 `RTCPeerConnection` 的存在。Chromium 159 上 `--force-webrtc-ip-handling-policy` 实测无效，故未采用。 |
| Canvas / Audio 指纹 | `not handled / intentionally not spoofed` | 不加噪声、不随机化、不读取也不改写。 |
| WebGL 厂商 / 渲染器 | `reported-only` | 报告 `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL`；无 GPU 的 Linux 上如实显示 SwiftShader 软件渲染，不伪装成真实显卡。 |
| 字体 | `not handled` | 完全取决于宿主系统已安装字体；本包既不枚举也不修改。 |
| `hardwareConcurrency` / `deviceMemory` | `reported-only` | 反映宿主机真实值，不伪造；`speechSynthesis` 语音数同理只读报告。 |
| `Intl` 时区 / 语言、`Accept-Language` | `aligned` | `region` / `geoip` 把 `locale`、`timezoneId`、`Accept-Language` 与出口保持一致；自检断言 `Intl` 时区与 context `timezoneId` 相同、`Intl` 与 `navigator.languages` 的主语言子标签与 context `locale` 相同、请求头 `Accept-Language` 的主语言与 `locale` 相同（实测线上取值即 context `locale` 本身，Chromium 的 locale 仿真优先于预设里带 `q` 值的列表）。 |
| 屏幕尺寸 / `devicePixelRatio` / `colorDepth` | `reported-only` | 由宿主和标准 `viewport` / `deviceScaleFactor` 选项决定（无头默认 `screen` 为 800x600），自检只报告，不做“拟真化”。 |
| User-Agent | `reported-only` | 报告浏览器真实 UA（无头模式含 `HeadlessChrome`）。可用标准 ``userAgent`` 选项自行设置；本包不改写、不拼接。 |
| 鼠标 / 滚动 / 键盘行为 | `not handled` | 不生成任何合成“拟人”输入。 |
| Cloudflare Turnstile / 验证码 / WAF 挑战 | `not handled` | 绝不点击、求解或绕过，不接第三方求解服务；`diagnosePage` 与 `doctor.sh --network` 只被动观察并归类状态。 |

上表的“实测”均来自 Chromium 159.0.8154.6（Playwright chromium-1255）；不同构建、无头/有头模式可能不同，请以 `doctor.sh --fingerprint` 在你自己的环境中的输出为准。

### 可选隐私与诊断开关（全部默认关闭，关闭时行为与此前完全一致）

示例：`bash doctor.sh --fingerprint --region JP --webrtc`、`bash doctor.sh --fingerprint --proxy socks5://host:1080 --geoip --headful`、`bash doctor.sh --network --headful --webrtc https://example.com/`。

- **WebRTC 泄漏防护**：`launch` / `launchContext` / `launchPersistentContext` 接受 `webrtcLeakPrevention: false | true | "disable_non_proxied_udp" | "default_public_interface_only"`（`true` 即 `disable_non_proxied_udp`，其他值抛出 `TypeError`）。内部映射为 Chromium 原生 `--webrtc-ip-handling-policy=<值>`，与 CA 信任参数同一方式注入。实测（Chromium 159）：开启 `disable_non_proxied_udp` 后，对本地 STUN 服务器的探测既收不到任何 ICE 候选，也没有 STUN 包发出；关闭时能收到 `srflx` 候选。
- **有头 + Xvfb 预设**：`headfulPreset()` 返回 `{ headless: false, xvfb: "auto" }`，可展开进启动选项；`doctor.sh --network` 与 `--fingerprint` 的 `--headful` 即该预设。不会自动开启，也不依据挑战页自动切换。
- **`cf_clearance` 与出口 IP / UA 绑定（建议性）**：Cloudflare 的 `cf_clearance` 与签发时的客户端 IP 和 User-Agent 绑定，**不得跨出口复用**。`createProfileManager()` 提供 `recordClearanceBinding(name, { exitIp, userAgent })`（显式记录到元数据 `clearanceBinding = { exitIp, userAgent, capturedAt }`，从不自动记录）、`getClearanceBinding(name)`、`checkClearanceBinding(name, { exitIp, userAgent })`（返回 `{ bound, matches, reason, stored }`，只读，只比较传入的字段）与显式的 `purgeClearance(name)`。`purgeClearance` 的机制：用 Node 内置 `node:sqlite` 离线打开 `user-data/Default/Network/Cookies`（以及旧布局的 `user-data/Default/Cookies`）这个 Chromium Cookies SQLite 文件，仅执行 `DELETE FROM cookies WHERE name IN ('cf_clearance','__cf_bm')`，并清除已记录的绑定。约束：需要 Node ≥ 22.13（Node 22.5–22.12 需 `--experimental-sqlite`）；档案被锁定（浏览器运行中）时抛出 `ProfileLockedError`；档案或 Cookies 文件不存在时为无操作；只处理 `Default` 档案；加密的 Cookie 值不需要解密，因为按 `name` 列删除。`profiles.launch(name, { onExitChange: "warn" | "purge" | "ignore", exitIp, userAgent })`：默认 `"ignore"`（与此前完全一致，不比较、不改动）；`"warn"` 在出口 IP / UA 与记录不符时发出 `ClearanceBindingWarning`，`"purge"` 则在启动前清除；两者都要求给出 `exitIp` 和 / 或 `userAgent`，结果附在 `context.clearanceCheck`。
- **只读指纹自检**：`bash doctor.sh --fingerprint [--proxy …] [--region CC] [--geoip] [--ca-cert pem] [--headful|--xvfb] [--webrtc]` 启动标准浏览器，读取浏览器暴露给网页的值并输出单个 JSON；退出码 `0`＝所有适用的一致性断言通过，`1`＝发现区域 / GeoIP 对齐不一致，`2`＝用法错误或无法运行。`navigator.webdriver: true` 只被报告，不构成失败。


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
