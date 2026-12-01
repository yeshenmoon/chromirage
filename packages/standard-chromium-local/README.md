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
| `launch(options?)` | 标准 Playwright Browser，用 `browser.close()` 关闭 | `headless`、`timeout`、`proxy`、`proxyBypass`、`ignoreHTTPSErrors`、`locale`、`timezone`、`timezoneId`、`viewport`、`colorScheme` |
| `launchContext(options?)` | 独立浏览器的临时 BrowserContext，用 `context.close()` 同时关闭浏览器 | 上述选项，以及 `contextOptions` |
| `launchPersistentContext(options)` | 标准持久化 BrowserContext，用 `context.close()` 关闭并写回资料 | 上述上下文选项，以及必填的字符串 `userDataDir` |

`headless` 默认开启，`timeout` 的单位为毫秒。时区使用 IANA 名称，同时传入两个时区字段时采用 `timezone`。`viewport` 接受正整数宽高或 `null`。`launch()` 接收的语言、时区、视口、配色与 `ignoreHTTPSErrors` 作为后续 `browser.newPage()` 和 `browser.newContext()` 的默认值，调用这些方法时可以用标准 Playwright 字段（例如 `timezoneId`、`proxy`）覆盖。两个直接返回上下文的入口默认跟随浏览器窗口。

`contextOptions` 支持 `locale`、`timezoneId`、`viewport`、`colorScheme`、`acceptDownloads`、`ignoreHTTPSErrors` 和 `proxy`。顶层显式设置优先。临时上下文还可在此传入 Playwright 的 `storageState` 以恢复 Cookie 和站点存储，例如 `launchContext({ contextOptions: { storageState: "./state.json" } })`。持久上下文使用 `userDataDir` 恢复资料，该路径须为非空字符串。重启时先关闭旧上下文，再打开同一目录。包装器会明确报告不支持的顶层或嵌套选项。

## 代理与沙箱出口隧道

默认情况下（未传 `proxy`），SDK 会自动读取环境变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（大小写均支持）以及 `NO_PROXY`，并通过进程内仅监听 `127.0.0.1` 的本地转发桥接入上游代理，解决 Chromium 在容器或沙箱中不发送预认证 `Proxy-Authorization`、忽略带凭据代理 URL、不支持认证 SOCKS5 或 `https://` 代理 CA 证书导致的 `net::ERR_TUNNEL_CONNECTION_FAILED`。未配置代理环境变量且未显式传入 `proxy` 时不会启动本地转发桥。

也可显式配置 `proxy`：

```js
// 字符串形式（支持 http://、https://、socks5://、socks5h://、socks4://、socks4a://，可含账号密码）
const browser = await launch({
  proxy: "http://user:pass@proxy.example.com:8080",
  proxyBypass: "localhost,127.0.0.1,.internal",
});

// 对象形式（与 Playwright ProxySettings 兼容）
const context = await launchContext({
  proxy: {
    server: "socks5h://proxy.example.com:1080",
    username: "user",
    password: "pass",
    bypass: "localhost,127.0.0.1",
  },
});

// 显式禁用代理（忽略环境变量）
const direct = await launch({ proxy: null });

// 代理列表自动故障切换 + 启动前健康检查 + 上游错误回调
const resilient = await launchContext({
  proxy: [
    "http://primary-proxy:8080",
    "socks5h://backup-proxy:1080",
  ],
  proxyHealthCheck: { timeoutMs: 5000 },
  onProxyError: ev => console.error("proxy event:", ev),
});
console.log(resilient.proxyDiagnostics());
```

当上游代理不可达且开启 `proxyHealthCheck: true` 时，启动前会直接抛出 `ProxyUnreachableError` 并明确列出失败代理与原因，不再等到页面导航时才出现模糊的 `net::ERR_CONNECTION_CLOSED`。桥接层的上游连接错误默认以限速摘要输出到 `stderr`（已脱敏，不含凭据；可设置 `LOCAL_CHROMIUM_SILENT_PROXY_ERRORS=1` 静默）。

### 代理中途失效诊断

本地桥会记录**每一次**上游失败：连接失败、握手失败、已建立隧道中的连接重置（`ECONNRESET`）、上游提前 EOF、以及“上游关闭隧道且代理已无法连接”。`proxyDiagnostics()` 返回 `errorCount`、`lastError`、`recentErrors`、`consecutiveUpstreamErrors`、`upstreamReachable`、`successCount`、`upstreamCount` / `failoverConfigured`；单个代理时每条错误的 `failoverTo` 为 `null` 且 `note` 明确写出“没有备用代理，无法故障切换”。`context.proxyProbe({ timeoutMs })` 可对全部上游做一次快速存活探测（默认 2000ms）。

`diagnosePage(page, url)` 会自动读取 `page.context().proxyDiagnostics`（无需手动传入）。当导航因 `ERR_CONNECTION_CLOSED` / `ERR_CONNECTION_RESET` / `ERR_EMPTY_RESPONSE` / `ERR_TUNNEL_CONNECTION_FAILED` 等传输层断开失败时，会立即做一次 ~2000ms 的快速探测：代理已死则归类为 `proxy_error`，`indicators` 含 `proxy-mid-session-dead`（单代理时再加 `single-proxy-no-fallback`），并在 `hint` / `attribution` 中给出人类可读的原因；代理仍可达且本次导航无桥接错误时保持 `network_error`。

### TLS 拦截与自定义 CA（`caCertPath`）

沙箱出口代理若对 HTTPS 做 TLS 检查并重签证书，Chromium 会报 `net::ERR_CERT_AUTHORITY_INVALID`。`diagnosePage` 将所有 `ERR_CERT_*` 归类为 `tls_error`（`ERR_CERT_AUTHORITY_INVALID` 带 `tls-cert-authority-invalid`），并在 `hint` 中给出修复方式。传入出口 CA 的 PEM 即可：

```js
const context = await launchContext({ proxy: process.env.HTTPS_PROXY, caCertPath: "/etc/ssl/egress-ca.pem" });
```

`caCertPath` 会校验 PEM 为有效 X.509，按 RFC 7469 计算每张证书的 SPKI SHA-256 指纹，并在内部以 `--ignore-certificate-errors-spki-list` 传给 Chromium（不开放原始 `args`），同时让本地桥的 https 上游和 GeoIP 客户端信任该 PEM；它只信任你提供的公钥，不等同于 `ignoreHTTPSErrors`。**限制**：Chromium 只会把指纹与服务器实际下发的证书链中的证书比对；多数服务器/拦截代理不会下发根 CA，此时请把其下发的叶子或中间证书一并放入 PEM（`ca.pem` 与叶子证书拼接即可）。`loadCaCertificates(path)` 可单独校验 PEM 并查看指纹。

### 页面诊断状态与重试

- `settleMs` 默认 **30000**：遇到过渡页时被动观察其是否自行完成，并在页面仍在变化或存在活动挑战脚本时自适应延长，最多到 `maxSettleMs`（省略 `settleMs` 时默认 45000）。`diagnosePage` 绝不点击、求解或绕过。
- 状态区分：`interstitial_timeout`（等待窗口结束时仍是过渡页，`interstitialState: "still_challenging_at_deadline"`）、`interstitial`（`settleMs: 0`，未等待，`interstitialState: "unsettled_no_wait"`）、`ok`（`interstitialState: "settled"`）。
- `retries`（默认 `0`，`doctor.sh --network` 默认 `--retries 1`）：仅在 `network_error` / `timeout` 时重试，**从不**重试 `ok` / `blocked` / `interstitial*` / `tls_error` / `proxy_error`；结果带 `attempts`（≥1）、`retried`、`attemptHistory`，`retryDelayMs` 控制间隔。
- `checkProxyHealth(proxy, { timeoutMs, target, caCertPath })` 的**第一个参数是代理本身**，返回 `{ mode, ok, healthy, results }`；把 `{ proxy, ... }` 对象传入会得到明确的 `TypeError`。

## 区域配置对齐、GeoIP、代理路由器、托管 Profile、Xvfb 与并发池

- **出口感知 GeoIP 自动对齐（`geoip`）**：传入 `geoip: true`（或 `{ endpoint, endpoints, timeoutMs, cacheTtlMs, fallbackRegion, setGeolocation, strict }`）时，自动通过当前出口代理查询公网地理位置，按出口自动对齐 `locale`、`timezoneId`、`Accept-Language` 和 Playwright `geolocation` 坐标，内置按代理缓存与降级回退，可通过 `browser.exitGeo()` / `context.exitGeo()` 查看。
- **健康评分代理路由器（`createProxyRouter`）**：内置 EWMA 延迟评分、连续失败熔断器与冷却恢复，支持 `failover` / `fastest` / `round-robin` / `sticky` 四种路由策略、`probeAll()` 并行探活以及 `router.launchOptions(sessionKey)` 一键对接 `launch()` / `launchContext()`（统计输出全程脱敏不含密码）。
- **托管 Profile 管理器（`createProfileManager`）**：相比裸 `userDataDir`，提供命名隔离目录、JSON 元数据（区域/备注/标签/最近使用时间）、原子 PID 锁文件（并发防损坏，冲突抛出 `ProfileLockedError`）、死进程僵尸锁与 `SingletonLock` 自动清理、`clone()` 干净克隆与生命周期自动解锁。
- **区域预设（`region`）与扩展标准 Playwright 选项**：支持 21 个标准 ISO 国家预设，并原生透传 `slowMo`、`downloadsPath`、`userAgent`、`geolocation`、`permissions`、`deviceScaleFactor`、`isMobile`、`hasTouch`、`recordHarPath`、`extraHTTPHeaders`。
- **Linux Xvfb 有头模式（`xvfb`）**：在无桌面环境的 Linux 上传入 `xvfb: true`（或 `{ width: 1280, height: 720, depth: 24 }`、`xvfb: "auto"`），自动拉起隔离的 `Xvfb` 虚拟显示器并以有头模式（`headless: false`）启动 Chromium，关闭浏览器时自动回收虚拟显示器。
- **结构化页面诊断（`diagnosePage` / `classifyPageObservation`）**：对目标 URL 进行纯观察式导航诊断，返回结构化 JSON（`ok` / `interstitial` / `interstitial_timeout` / `blocked` / `proxy_error` / `tls_error` / `network_error` / `timeout`、`hint` / `attribution`、HTTP 状态码、关键响应头、耗时、`attempts` / `retried`、可选 `captureConsole` / `captureFailedRequests` / `screenshotOnFailurePath` 与代理诊断快照）。详见下方“页面诊断状态与重试”。
- **资源看门狗与并发池（`createBrowserPool`）**：提供 `maxConcurrent` 并发队列上限、基于 `/proc` 进程树 RSS 的单浏览器内存看门狗（`maxMemoryMB`）以及崩溃/退出时的孤儿进程自动回收。

## 与 CloakBrowser 的能力对标

| 维度 | CloakBrowser | `standard-chromium-local` |
| --- | --- | --- |
| 启动入口 & 兼容层 | `launch` / `launchContext` / `launchPersistentContext` | 完全兼容 + `cloakbrowser` 本地兼容包 |
| 代理协议与自动继承 | HTTP / SOCKS5 基础代理 | **更强**：本地预认证隧道桥（HTTP/HTTPS/SOCKS4/4a/5/5h）、自动继承 `HTTP_PROXY`/`NO_PROXY`、代理列表实时故障切换、启动前健康检查（`ProxyUnreachableError`）、健康评分+熔断路由器（`createProxyRouter`） |
| 地理/区域对齐 | `geoip`、`locale`、`timezone` | **更强**：`geoip` 经代理出口自动对齐并缓存 + 21 国 `region` 预设 + `exitGeo()` 查询 + `fallbackRegion` 容灾 |
| 持久化资料管理 | 裸 `userDataDir` | **更强**：`createProfileManager`（PID 并发防损坏锁、僵尸锁自愈、元数据、干净克隆） |
| 并发治理与运维诊断 | 需外部自行实现 | **更强**：`createBrowserPool`（并发队列 + `/proc` RSS 内存看门狗 + 孤儿回收）、`diagnosePage`（含控制台/失败请求/失败截图观测） |
| 反检测/指纹伪装/WAF 绕过 | 内置 C++ 补丁与反检测 | **明确不包含**（详见下方能力边界声明） |

## 能力边界声明

本包始终使用**标准、未修改的官方 Playwright Chromium**，仅提供标准环境配置（区域/时区/语言、有头虚拟显示、代理隧道与故障切换、观测诊断、资料管理与资源治理），**不提供反检测伪装、不隐藏 `navigator.webdriver`、不篡改浏览器指纹、不绕过 Cloudflare/WAF/验证码挑战**。如需在自有站点进行自动化测试，请使用站点官方测试凭证或 WAF 测试放行规则。
