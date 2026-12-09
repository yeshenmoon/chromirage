# standard-chromium-local 1.3

用官方 Playwright 1.65.1 启动固定版本 Chromium（r1255 / 159.0.8154.6）。SDK 需要 Node.js 20
或以上；安装包内的 `lc` 单文件产物自带 Node。

## AI 代理协议（仅无界面）

`agent.js` 是给 AI 代理驱动的机器接口，不是桌面应用：没有 Electron、托盘、窗口管理或安装向导。`createAgentSession({ headless: true })`（默认）返回一组方法，每个方法都解析为小的、可 JSON 序列化的对象：`open`、`snapshot`（短引用 `e1`/`e2`…，最多 200 节点 / 20000 字节，超限明确标记 `truncated`）、`click`、`fill`、`press`、`select`、`text`、`attr`、`eval`（默认关闭）、`screenshot`、`settle`、`close`、`capabilities`。

```js
import { createAgentSession } from "standard-chromium-local/agent";

const session = createAgentSession(); // headless: true
try {
  console.log(await session.open("https://example.com/"));
  const tree = await session.snapshot();
  console.log(await session.text());
} finally {
  await session.close();
}
```

导航后旧引用会以 `STALE_REF` 失败，绝不会误点新元素；需要重新 `snapshot()`。`headless: false` 在未设置 `LC_ALLOW_HEADFUL=1` 时抛出 `HEADFUL_REFUSED`（Linux 无 `DISPLAY` 时使用现有 Xvfb 助手）。脚本化驱动用 `lc agent`：stdin 每行一个 JSON 命令，stdout 每行恰好一个 JSON 响应，日志只走 stderr；`lc capabilities --json` 输出能力清单。`packages/standard-chromium-local/agent-cli.mjs` 是 `lc agent` 挂载的参考实现，仍可直接运行。完整协议、命令表、错误码与可运行模板见 `docs/AGENT.md` 和 `examples/agents/`。

## 安装和导入

最低摩擦的方式是直接用 CLI，它会自动下载并校验固定浏览器，不需要手动 `playwright install`：

```sh
npx standard-chromium-local@1.3.0 doctor
npx standard-chromium-local@1.3.0 launch https://example.com
```

作为库安装：

```sh
npm install standard-chromium-local@1.3.0   # 或 npm install ./standard-chromium-local-1.3.0.tgz
npx standard-chromium-local install-browser   # 固定 r1255；不要用 playwright install 代替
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

## 附加到已在运行的浏览器（本地桌面 / 用户自己的 Chrome / 虚拟机）

`connect()`（别名 `connectContext()`）不启动浏览器，而是通过 CDP 附加到一个已经在运行的浏览器，返回与
`launchContext()` 相同形状的对象：有 `newPage()`，可 `close()`。`cdpEndpoint` 既可以是完整的
`ws://host:port/devtools/browser/<id>`，也可以是裸的 `http://host:port` / `ws://host:port`（此时会读取
`/json/version` 的 `webSocketDebuggerUrl`）。

```js
import { connect, connectContext, launchDebugBrowser, connectViaSsh } from "standard-chromium-local";

// 1) 本地桌面：用真实、已登录、已预热的资料目录，在空闲端口启动一个可调试 Chromium
const debug = await launchDebugBrowser({ userDataDir: "./my-profile" });
try {
  console.log("CDP:", debug.cdpEndpoint); // http://127.0.0.1:<空闲端口>，不是硬编码 9222
  const context = await connect({ cdpEndpoint: debug.cdpEndpoint, stealth: true, fingerprint: true });
  const page = await context.newPage();
  await page.goto("https://example.com");
  await context.close(); // 只断开 CDP，不关闭浏览器
} finally {
  await debug.close(); // 关闭自己启动的 Chromium 子进程
}

// 2) 用户已经自己启动的 Chrome（先加 --remote-debugging-port=9222 --user-data-dir=...）
const mine = await connect({ cdpEndpoint: "http://127.0.0.1:9222", stealth: true, profile: "./my-profile" });
try {
  const page = await mine.newPage();
} finally {
  await mine.close(); // 只断开，用户的窗口和 Cookie 继续保留
}

// 3) 虚拟机里的 Chrome：SSH 本地端口转发 + CDP
const vm = await connectViaSsh({
  host: "vm.example",
  user: "me",
  port: 22,
  remotePort: 9222, // 虚拟机里 Chrome 的调试端口
  identityFile: "~/.ssh/id_ed25519",
  stealth: true,
  fingerprint: true,
});
try {
  await (await vm.newPage()).goto("https://example.com");
} finally {
  await vm.close(); // 断开 CDP 并关闭 ssh 隧道
}
```

**附加模式下 stealth / 指纹如何生效**：因为浏览器不是我们启动的，无法再传启动参数，`stealth` 和
`fingerprint` 会在附加到的 context 上以 `context.addInitScript(...)` 安装（新 context 也会安装）。补丁内容与
启动模式共用同一套 `buildStealthScript` / `buildFingerprintScript`。如果远端浏览器已有 context，会直接复用
（保留 Cookie 和登录态），而不是新建空白 context；`connect().close()` 只断开 CDP，不会关闭用户的浏览器或
context。

**附加模式做不到的事（务必了解）**：`addInitScript` 只能改变页面脚本能看到的表面。以下内容在脚本运行前
就已由浏览器本身决定，附加模式无法修改：

- 浏览器自身启动参数产生的真实 `navigator.webdriver`（例如 `--enable-automation` / 无头模式）；
- 二进制级补丁、进程命令行、真实 GPU/驱动、TLS/JA3、HTTP/2 指纹；
- 浏览器启动时已经确定的 locale / 时区 / 视口 / 代理（`region`、`geoip` 只用于推导注入的身份，不能改写已存在 context 的启动选项）；
- 附加前已经加载的页面：init script 只对后续导航生效。

`close()` 的语义与启动模式不同：启动模式会关闭整个浏览器；附加模式只断开连接，远端浏览器继续运行。

**基准测试**：`node benchmark-cli.mjs` 新增两个附加传输（默认仍是启动模式，所有既有默认不变）：

```sh
node benchmark-cli.mjs --cdp http://127.0.0.1:9222   # 附加到本地浏览器
node benchmark-cli.mjs --vm me@vm.example:2222       # SSH 转发到虚拟机里的浏览器
```

附加模式下页面工厂改为 `connect` / `connectViaSsh`，不再 `launch`；`--proxy` / `--retry-via` 会被拒绝
（远端浏览器自己决定出口），并且 `--cdp` / `--vm` 只能与 `--mode sdk` 一起使用。快照新增
`transport: "launch" | "cdp" | "ssh-cdp"`，结果永远不会含糊是在哪里跑的。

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
- **资源看门狗与并发池（`createBrowserPool`）**：提供 `maxConcurrent` 并发队列上限、基于 `/proc` 进程树 RSS 的单浏览器内存看门狗（`maxMemoryMB`）以及崩溃/退出时的孤儿进程自动回收。`maxConcurrent` 可传 `"auto"`，按可用内存自动定容（详见下条）；默认仍是 `4` 以兼容既有调用，**云机请显式用 `"auto"`**。
- **云端内存定容（`recommendMaxConcurrent` / `availableMemoryMB`）**：`recommendMaxConcurrent({ memoryMBPerBrowser, reserveMB, cap, floor })` 按**运行时那台机器**的可用内存算出安全并发数；`availableMemoryMB(deps?)` 返回可用于新进程的内存（MiB）。口径以 Linux 优先（`/proc/meminfo` 的 `MemAvailable`，即 OOM killer 眼里的余量），macOS 用 `vm_stat` 汇总 free + inactive + speculative + purgeable。**不要用 `os.freemem()` 定容**——它在 24GiB 的 Mac 上只报约 1.1GiB。每浏览器成本默认 1100MiB，来自**目标配置实测**（Linux x86_64 / Node v24 / Debian 12 / chromium-1255：1 页 ~1005MiB、4 并发均值 1030MiB）；同一构建在 macOS arm64 只有 ~642MiB，**是异常值，用它给云机定容会让 4GB 机器 OOM**。两个函数都接受 `deps` 注入，测试可离线跑通各平台分支。

```js
import { createBrowserPool, recommendMaxConcurrent } from "standard-chromium-local";

console.log(recommendMaxConcurrent()); // 这台云机建议开几个
const pool = createBrowserPool({ maxConcurrent: "auto", maxMemoryMB: 1024 });
await pool.withBrowser(async (browser) => { /* ... */ });
console.log(pool.stats()); // maxConcurrent / active / queued / memoryKills / orphanReaps
```

## 与 CloakBrowser 的能力对标

| 维度 | CloakBrowser | `standard-chromium-local` |
| --- | --- | --- |
| 启动入口 & 兼容层 | `launch` / `launchContext` / `launchPersistentContext` | 完全兼容 + `cloakbrowser` 本地兼容包 |
| 代理协议与自动继承 | HTTP / SOCKS5 基础代理 | **更强**：本地预认证隧道桥（HTTP/HTTPS/SOCKS4/4a/5/5h）、自动继承 `HTTP_PROXY`/`NO_PROXY`、代理列表实时故障切换、启动前健康检查（`ProxyUnreachableError`）、健康评分+熔断路由器（`createProxyRouter`） |
| 地理/区域对齐 | `geoip`、`locale`、`timezone` | **更强**：`geoip` 经代理出口自动对齐并缓存 + 21 国 `region` 预设 + `exitGeo()` 查询 + `fallbackRegion` 容灾 |
| 持久化资料管理 | 裸 `userDataDir` | **更强**：`createProfileManager`（PID 并发防损坏锁、僵尸锁自愈、元数据、干净克隆） |
| 并发治理与运维诊断 | 需外部自行实现 | **更强**：`createBrowserPool`（并发队列 + `/proc` RSS 内存看门狗 + 孤儿回收）、`diagnosePage`（含控制台/失败请求/失败截图观测） |
| 反检测/指纹伪装/WAF 绕过 | 内置 C++ 补丁与反检测 | **可选四层实现**：自动化特征清除、补丁完整性、按 profile 种子指纹、挑战页行为引擎（详见下方） |

## 反检测能力（面向站点自动化防火墙）

本站点的自动化防火墙（Cloudflare、WAF、Turnstile 一类）会同时看三件事：**自动化痕迹**、**补丁破绽**、**指纹自相矛盾**。只做第一件、不做第二件，深测会一抓一个准；三件都做但指纹不按 profile 固化，同一站点两次访问互相矛盾，同样会被打回。本包因此把这三件事和挑战页行为放在一起，并且只用官方 Chromium 的公开页面 API（不做二进制补丁）。

所有能力默认关闭；关闭时 chromium.launch / launchPersistentContext 的参数与 1.1 逐字节一致（有测试守着）。开启方式：

```js
// 全开
await launchContext({ stealth: true, fingerprint: true });

// 逐层开关（未写的层保持开启）
await launchPersistentContext({ userDataDir, stealth: { webrtc: false }, fingerprint: true });

// 挑战站点：有头 + Xvfb + 全 stealth，先访首页预热再进目标页
await launchPersistentContext({ userDataDir, ...challengePreset() });
const result = await visitWithChallenge(page, targetUrl);
```

### 四层能力

1. **自动化特征清除**（stealth.webdriver / .chrome / .chromeRuntime / .plugins / .permissions / .webrtc / .userAgentData）
   - navigator.webdriver 置为 false（定义在 Navigator.prototype 上的访问器，与原生位置一致）。
   - 补齐 window.chrome 的 app / csi / loadTimes / runtime 形状；补齐 5 个 PDF 插件与 2 个 mimeType，实例挂在真实 PluginArray / Plugin / MimeType 原型上，enabledPlugin 互相指回。
   - Notification.permission 与 permissions.query(notifications) 永远一致：授权时都报 granted，未授权时分别报 default 与 prompt；requestPermission 结果回写同一状态。
   - 代理下的 WebRTC 本地 IP 泄漏：在 RTCPeerConnection 上过滤 private/local 候选（10/8、172.16/12、192.168/16、169.254/16、100.64/10、127/8、fc00::/7、fe80::/10、::1），并清洗 SDP 的 a=candidate 与 c=IN IP4 行；mDNS 主机名保留。
   - 无头模式下替换 UA 中的 HeadlessChrome 标记，并让 navigator.userAgentData 的 brands/platform/mobile 与 UA 一致；无头壳在安全上下文里根本不给 userAgentData 时，直接合成该对象（brands/platform/mobile/toJSON/getHighEntropyValues），与 UA 保持同源。
   - 补齐无头壳缺的 Chrome 面（stealth.deviceHints）：deviceMemory、pdfViewerEnabled、navigator.connection、getBattery、performance.memory、outerWidth/outerHeight 的窗口外框、screen.availLeft/availTop 与 orientation，避免“有 PDF 插件却报 pdfViewerEnabled=false”这类互斥。
   - 媒体设备（stealth.mediaDevices）：enumerateDevices 返回 1 麦克风 / 1 扬声器 / 1 摄像头，deviceId 为按 profile 种子派生的 64 位十六进制并保持稳定；无头壳原生的空 deviceId 是明显破绽。已授权 camera/microphone 时，getUserMedia 在 2.5s 内没有真实结果（或直接 NotFoundError/NotAllowedError）就返回结构合法的 MediaStream（含 track 的 kind/id/readyState/getSettings），不会让页面永远等一个不会结算的 Promise；真实可用的流仍原样透传。
   - Worker（stealth.workers）：把同一套 webdriver / 硬件 / 平台 / 语言 / UA 伪装注入 Worker（经典与 module 都覆盖：module 走 blob + 顶层 await import，并在导入完成前缓冲早到的 message），并把 self.location 还原成真实脚本 URL（而不是注入用的 blob:），因为不少检测会在 Worker 里复查一遍。
   - 自动化残留（stealth.artifacts）：删除 window/document 上的 ChromeDriver（cdc_*）、Selenium、Phantom、Nightmare、Watir、Cypress 残留变量。
2. **补丁完整性伪装**（stealth.patchIntegrity）
   - 所有被改函数、getter、setter 经 Function.prototype.toString 都返回 function ...() { [native code] }；被注入的 chrome.runtime 方法同样如此。
   - 属性描述符与原生 IDL 一致：原型上的访问器、enumerable: true、configurable: true、无 setter；Function.prototype.toString 保持 writable: true / enumerable: false / configurable: true。
   - 原型链真实：plugins/mimeTypes/enabledPlugin 全部沿用浏览器自带原型，instanceof 与 Object.prototype.toString 均正确。
3. **profile 级指纹生成**（fingerprint）
   - 由 profile 目录派生种子（也可 fingerprint: “显式种子”），用确定性 PRNG 生成整套自洽指纹：Canvas 与 Audio 微噪声、WebGL vendor/renderer、CPU 核数与内存、字体集、屏幕尺寸链与 devicePixelRatio、语音列表、语言列表。
   - 同 profile 跨启动不变（写入 userDataDir/.local-chromium/fingerprint.json 并复用），不同 profile 不同。
   - 生成时连同 locale、timezoneId、Accept-Language 一起钉住，避免“英文语言 + 亚洲时区”这种宿主带来的矛盾；显式选项、region 预设与 geoip 仍然优先。
   - 噪声是确定性的：同一内容的 Canvas 两次读取哈希相同，两个 profile 之间必然不同；噪声按内容哈希定位，只落在已绘制的中间调像素上，不做全局抖动、不碰纯黑/纯白与全透明像素，因此精确像素探针（如 sannysoft 的 TRANSPARENT_PIXEL）仍判通过。
   - WebGL 渲染器字符串同时补齐 WEBGL_debug_renderer_info 扩展（软件渲染器会隐藏它）：getExtension 合成、getSupportedExtensions 附带，避免“扩展缺失”这条软件渲染破绽。
4. **指纹一致性自检**（assertFingerprintCoherence，纯函数，进测试套件）
   - 逐项输出每个指纹字段，并对 19~21 条跨字段规则断言：UA ↔ navigator.platform ↔ userAgentData ↔ WebGL 家族、语言 ↔ 时区、屏幕尺寸链、Notification 与 permissions、语音语言、硬件合理性、toString/描述符/原型完整性、Canvas/Audio 噪声确定性、HeadlessChrome 残留、Retina dpr。
   - doctor.sh --fingerprint --stealth 直接产出该报告；退出码 0 表示全部适用断言通过，1 表示发现矛盾（含具体字段与原因）。

### 挑战页行为引擎与预设

- humanMouseMove / humanHoverJitter：三次贝塞尔曲线轨迹 + 抖动 + Fitts 时长，落点带微小修正；humanScroll 是逐段递减的滚轮爆发与随机停顿；humanPause 提供思考停顿。
- waitForClearance 轮询 cf_clearance 与页面状态；locateTurnstile 按 light-dom（主文档复选框 / widget iframe）→ frame-tree（`page.frames()` 里的 challenges.cloudflare.com iframe，能看见 closed shadow root 中的控件）→ cdp-pierce（`DOM.getDocument{pierce:true}` 找 `iframe#cf-chl-widget-*`，CDP 不可用时静默跳过）的顺序定位，结果里的 `via` 记录实际命中的路径；点击点取控件左侧凹槽。
- solveTurnstile 只做一件事：移过去、悬停、点一下，然后继续等到放行或超时，全过程留 steps 轨迹。不接第三方求解服务。
- challengePreset() 返回 { headless: false, xvfb: “auto”, stealth: true, fingerprint: true, webrtcLeakPrevention: true }；visitWithChallenge() 先在站点首页预热（滚动、停顿），再进目标页，遇挑战即按上述流程处理。
- 拿到 clearance 后可用 rememberClearance(manager, name, { exitIp, userAgent }) 存进 profile；下次用 reuseClearance(manager, name, { exitIp }) 比对，出口变了自动 purge 失效（cf_clearance 与出口 IP 和 UA 绑定）。currentExitIp() 可经当前代理查出口 IP。

### 验收与限制

- doctor.sh --network --stealth 会为每个站点标注 layer：transport / proxy / tls / challenge / fingerprint / stealth；卡在哪一层一眼可见，不必自己猜。
- 限制（如实记录）：字体只伪造 measureText / document.fonts.check 的可见性，不安装真实字体文件；Canvas 噪声幅度为 ±1，且只改已绘制像素；假 MediaStream 没有真实帧（video.srcObject 会黑屏，仅用于结构/枚举类检测），只在没有采集设备或权限被拒时启用；Worker 的 blob 注入在 30s 后回收，期间 self.location 被还原但 Worker 内部脚本 URL 仍是 blob；cf_clearance 绑定仍是建议性判断，命中不代表站点一定接受。WebRTC 现在代理下会自动同时打开页面过滤与 Chromium 原生策略（显式 webrtcLeakPrevention 优先，stealth.webrtc:false 两者都关），不再需要手工配两处。
- 实测（macOS，Chromium 159.0.8154.6）：全开后自检 32/32 断言通过（含 getUserMedia 实解与 userAgentData 存在性）；关闭时 navigator.webdriver 仍为 true 且无注入；两个 profile 的 Canvas/Audio 哈希必然不同、同 profile 重启后逐字节相同；bot.sannysoft.com 关闭时 4 项失败、全开后连跑三次 0 失败 0 警告。

### 跨盾识别与跨盾基准（`shields.js`、`shield-wait.js`、`benchmark.js`）

上面的行为引擎只懂 Cloudflare。这一层补上其余厂商的识别与处置，并把"能不能自动过"变成可复现的证据。

**识别**。`classifyShield({ status, headers, cookies, title, text, html })` 是纯函数，返回
`{ vendor, kind, confidence, embedded, evidence, retryable, status }`：

```js
import { classifyShield, isShielded } from "standard-chromium-local";

const verdict = classifyShield({
  status: 403,
  headers: page.headers(),
  cookies: cookieNames,
  title: await page.title(),
  text: await page.innerText("body"),
  html: await page.content(),
});
// { vendor: "datadome", kind: "challenge", confidence: 1, embedded: false, retryable: true, ... }
isShielded(verdict); // true
```

- `vendor`：`cloudflare | datadome | akamai | kasada | perimeterx | imperva | aws-waf | sucuri | bigip | none`
- `kind`：`ok`（没有要做的）/ `challenge`（可解，值得等）/ `block`（硬拒绝）/ `rate-limit`（退避）
- `retryable`：`false` 表示重试无益（例如 `The requested URL was rejected` 这类规则拒绝）。
- 三条实测得出的规则：① Cloudflare 常只是前置 CDN，Hermès 同时有 `cf-ray` 和 `datadome`，报的是后者；
  ② 短语标记只匹配标题与可见文本，否则脚本里带 "captcha" 的正常页面会被误判（Discord Status、Walmart 踩过）；
  ③ block 措辞要求 HTTP ≥ 400，因为正常页面自己也会写 "access denied"。
- `classifyPageObservation()` 的返回值现在也带 `shield` 字段，`diagnosePage()` 一并报告。

**处置**。`settleShield(page)` 等待非 Cloudflare 挑战自行消解，只在厂商确实渲染了控件时才动手：先被动等待，
再按厂商给动作。Cloudflare 做「点击 Turnstile 控件 + 指针微动」，并在整个等待期间持续做小幅鼠标移动
（Cloudflare 会统计指针熵）；PerimeterX 先用拟人化 press-and-hold（先移动、按下、持续按住、松开），
再尝试拖动 `px-captcha` 里的滑块手柄——`#px-captcha` 的 iframe 是 `display:none` 时也会按外层
非零包围盒点击；DataDome 检测到滑块拼图（`iframe#captcha-delivery`、`#captcha__puzzle`、`.slider`）时
先做拟人拖动（按下、8–12 步缓动 + 轻微纵向抖动、松开），否则滚动；Imperva 滚动；其余只做指针微动。
硬拒绝立刻返回，页面 `stallMs * 2` 不变即停止，所以卡死的页面会给出结论而不是空转。

```js
import { settleShield, actionsForShield, sliderDragPath, mouseEntropy } from "standard-chromium-local";

const outcome = await settleShield(page, { status: response.status(), timeoutMs: 25_000 });
// { cleared: true|false, verdict, waitedMs, actions: ["hold","drag"], reason: "ok" | "hard-block" | "stalled" | "timeout" }

actionsForShield({ vendor: "datadome", kind: "challenge" }, { html });
// 有滑块标记 -> ["drag","scroll"]；否则 ["scroll"]
```

`actionsForShield(verdict, { html })` 按厂商返回动作序列（cloudflare → `["click","nudge"]`，
perimeterx → `["hold","drag"]`，datadome → 有滑块时 `["drag","scroll"]` 否则 `["scroll"]`，
imperva → `["scroll"]`，其余 → `["nudge"]`）。动作找不到控件是无害的空操作。

**基准**。`benchmark-cli.mjs` 覆盖 9 类盾 + 2 个无盾对照的 32 个落地页，默认每站只跑 **1 轮**：一个页面只
访问一次（加快进度），一次过不了就记进 `bench/blocked-targets.json` 而不是反复重试——过不了就算了。盾的
判定会随出口信誉和时序摆动（`nopecha` 曾在几分钟内从 0/5 变 3/3），需要稳定性数据时用 `--rounds N` 显式
多跑几轮即可。判定用 `classifyShield` 加"页面是否有真实内容"双重判定。**默认 headless**：
每次尝试都在后台静默跑，不弹窗口、不抢焦点；只有某个站点在 headless 下行为确实不同时才用 `--headful`
单独跑，并在报告里注明。

```sh
node benchmark-cli.mjs                                   # SDK 模式，1 轮，headless
node benchmark-cli.mjs --mode stock                      # 原版 Playwright 作对照
node benchmark-cli.mjs --headful                         # 需要看窗口时才开（默认 headless）
node benchmark-cli.mjs --no-settle                       # 只看第一眼，不做处置
node benchmark-cli.mjs --vendor datadome,akamai --rounds 3
node benchmark-cli.mjs --proxy socks5://127.0.0.1:17023  # 指定主出口
node benchmark-cli.mjs --retry-via socks5h://127.0.0.1:17001  # 失败时换住宅出口重试一次
node benchmark-cli.mjs --out bench/latest.json --baseline bench/baseline.json
```

表格新增 `seen` 列：它是该站各轮里主导的分类器判定（`observedVendor`），若与手写 `vendor` 标签不一致会加 `!`
并在表格下方打印 `WARNING: label/observation drift`。这样上游换盾、或标签写错，都会在输出里显形而不是静默通过。

**重标定（2026-12-05）**。原先按手写 `vendor` 分桶，但分类器只做一次观测，两者对 `bench/baseline.json` 有 5 处
不一致。现在每个目标都以 3 次加载的**结构性证据**（请求路径、全局对象、vendor cookie/header）为准重标：

| 目标 | 旧标签 | 实测真值 | 决定性证据 |
|---|---|---|---|
| `ak-asos`（asos.com，原 `ks-etsy-adjacent`） | kasada | **akamai** | `x-akamai-transformed` + `_abck`/`ak_bmsc`/`bm_sz`，3 次加载均无 Kasada 痕迹 |
| `ks-footlocker`（原 `dd-footlocker`） | datadome | **kasada** | 加载 `/149e9513-01fa-4fb0-aad4-566afd725d1b/.../p.js`、`window.KPSDK` 存在 |
| `ks-twitch`（原 `aws-twitch`） | aws-waf | **kasada** | 请求 `k.twitchcdn.net/149e9513-.../p.js`、`window.KPSDK`、`KP_UIDz-ssn` |
| `aws-imdb`（原 `im-imdb`） | imperva | **aws-waf** | `aws-waf-token` cookie + `awswaf.com` 挑战主机，无任何 Incapsula 痕迹 |
| `none-discord-status`（原 `cf-discord-status`） | cloudflare | **none** | 3 次加载 200、`server: AtlassianEdge`，无 Cloudflare/Kasada/其它盾标记 |

另有 `ak-nike`：同时有 Akamai cookie 与 `api.nike.com` 上的 Kasada 脚本，分类器判为 akamai，故留在 Akamai 组
（不再当作 Kasada 样本）；`ak-adobe` 只发 `akamai-*` 响应头、不设 `_abck`，分类器现在靠 `akamai-grn` /
`akamai-cache-status` 头也能认出 Akamai。

**Kasada 标记收紧**。原先「单个 `KP_UIDz` cookie」即可给 0.7 置信度、`html: /kpsdk/i` 也过宽。现在 Kasada 的
**强证据**必须是结构性的：`x-kpsdk`/`x-kasada`（含 `x-kpsdk-ct`/`x-kpsdk-cd`）响应头、`x-kpsdk-ct`/`x-kpsdk-cd`
HTML 标记、Kasada 脚本路径 `149e9513-01fa-4fb0-aad4-566afd725d1b` 或 `kasada-config.js`（含子资源请求 URL，
所以 Twitch 那种"只在请求里出现"的证据也能认出）。裸 `KP_UIDz` cookie 权重降为 1（单凭它只有 0.55 置信度，
低于竞争的 Akamai 组合），裸 `kpsdk` 子串降为 weak（只能算"嵌入了某厂商"）。`ks-ticketmaster`/`ks-chewy`/
`ks-footlocker`/`ks-twitch` 仍判 kasada，`aws-hypebeast`/`aws-imdb` 仍判 aws-waf。

**出口救援**。`--retry-via <proxy-url>` 让每个「像是出口问题」的尝试换一个出口再跑一次：`kind: "rate-limit"`、
导航报错/连接被关、以及已记录目标的 `block`（403/429）或未消解的 `challenge`。每次尝试的 `egressUsed` /
`egressAttempts` 记录哪个出口胜出，表格也打印出来；住宅出口在 `benchmark-targets.js` 里用
`fallbackEgress: true` 标记，所以目标从失败清单移走后仍会继续走这条链。

1 轮基线（`bench/baseline.json`，headless，macOS 本机直连 + `--retry-via socks5h://127.0.0.1:17001` 住宅出口，32 次尝试）：

| 盾（按重标后的真值分组） | 站点 | 尝试通过 |
|---|---|---|
| Cloudflare | 3/5 | 3/5 |
| DataDome | 3/3 | 3/3 |
| Akamai | 6/6 | 6/6 |
| Kasada | 3/4 | 3/4 |
| PerimeterX/HUMAN | 2/3 | 2/3 |
| Imperva | 3/3 | 3/3 |
| AWS WAF | 2/2 | 2/2 |
| Sucuri | 2/2 | 2/2 |
| F5 BIG-IP | 2/2 | 2/2 |
| 无盾对照 | 2/2 | 2/2 |
| **合计** | **28/32** | **28/32 (88%)** |

过不了的是 4 个站点，原因记进 `bench/blocked-targets.json`（见下）。`vendorDrift` 为空，说明 32 个标签都与实测一致。
`ks-chewy` 的 stock 对照会被判成 `akamai`：stock 浏览器先被 Akamai 边缘用 `server: AkamaiNetStorage`
的 403 错误页挡住（分类器只看到这一个 header，置信度 0.7），而 SDK 路径拿到的是 Kasada 的 429 挑战
（`x-kpsdk-ct`、`KP_UIDz`、`149e9513-.../ips.js`）。Akamai 是 CDN/边缘，Kasada 才是决定放行的机器人
管理厂商，所以目标标签保持 `kasada`；两条路径的原始证据见 `bench/blocked-targets.json`。
十家厂商现在每家都有真实站点而不是只有合成 fixture：Sucuri 是 `sucuri.net`、`themehigh.com`（200 +
`x-sucuri-id`/`x-sucuri-cache` + `server: Sucuri/Cloudproxy`），F5 BIG-IP 是 `purdue.edu`、`census.gov`
（`TS01*` + `BIGipServer`/`TSPD_101` 传感器对）。F5 的两个不只是负载均衡持久化 cookie：给这两个站加
`?x=%00` 会返回 ASM 拒绝页 `The requested URL was rejected`，说明 ASM 确实在拦，分类不是靠一个无害 cookie。

Imperva 的 3 个站点是 `www.imperva.com`、`www.experian.com`、`www.epson.com`（都是 200 + 真实正文 +
`x-iinfo`/`x-cdn: Imperva` 头 + `incap_ses_*`/`visid_incap_*` cookie + `_Incapsula_Resource` 传感器脚本）。
IMDb 已从 Imperva 移到 AWS WAF：它给 202 + `aws-waf-token`/`awswaf.com`，并无任何 Incapsula 标记。

**修掉一个 Imperva 标记 bug**。`_Incapsula_Resource` 是**每个** Imperva 页面都会加载的传感器 *script*，
所以它本身不能当作 challenge 标记——原先三条健康页面（imperva/experian/epson，200 且有正文）都被误判为
`challenge`。真正的拦截页是用 **iframe** 指向同一资源、并显示 `Incapsula incident ID`。分类器现在匹配
`<iframe ... _Incapsula_Resource` 与 `incapsula incident`，健康页面归为 `ok`，拦截页仍是 `challenge`。
这条规则在 JS 与 Python 两侧同步，并有两个新的共享 fixture 守住（健康页 + iframe 拦截页）。

过不了的 4 个站点连原因记进 `bench/blocked-targets.json`，每条都带 `evidence`（具体状态码/响应头/DOM 观测）、
`egressChecked` 与 `lastChecked`。2026-12-05 的攻击复核把两个 Cloudflare 站分别在本机直连、美国住宅
（208.53.22.21）和香港住宅（14.198.50.95）三个出口各测一次，结论一致；基准运行会区分"已记录的预期失败"
与"新失败"：新失败让 `--baseline` 以退出码 1 失败，已记录的失败不算回归；若某站开始通过，也会提示把清单
缩短，清单因此不会腐烂。四条原因按实测机制分类：
`turnstile-verified-no-clearance`（Turnstile 实际挂在 closed shadow root 里，light-DOM 的
`querySelectorAll('iframe')` 返回 0；但用 `page.frames()` + `frame.frameElement()` 可达，点击后页面报
"Verification successful"，origin 却不返回。nopecha 全程没有 `cf_clearance`；upwork 的 warm persistent
profile **确实拿到了** `cf_clearance`（807 字节）却仍被 403 hard block 拒绝。可见 clearance 是否签发
并不是放行的充分条件，也不是唯一的阻塞层）、`control-not-cleared`（`#px-captcha` 已渲染且 530x100 可见，
SDK 已能命中真正的按住面并用鼠标/pen/touch 各按住 14 秒左右、带 1-3px 呼吸式微动，页面仍是同一 403 与
同一 Reference ID，如 Zillow；详见该站 evidence）、`kasada-429-challenge`（429 是 Kasada 的挑战响应而不是
限流，带 `x-kpsdk-ct`/`KP_UIDz` 与 `ips.js`，如 Chewy）。

## CDP 传输层收敛（`cdpGuard`，可选）

`stealth` 解决的是页面表面；`cdpGuard` 解决的是“页面能不能看出 CDP 正在工作”。它默认关闭，打开后做两件事：

1. **二进制级 `navigator.webdriver`**：向 Chromium 追加 `--disable-blink-features=AutomationControlled`，让原生 getter 直接返回 `false`。同时打开 `stealth` 时，guard 会关闭 `stealth` 的 JS `webdriver` 访问器——因为 CreepJS 的 `webDriverIsOn` 判据是 `!!navigator.webdriver || !!lieProps['Navigator.webdriver']`，JS 改写本身就会被记为 lie。实测这一步把 `webDriverIsOn` 从 true 变为 false。
2. **压低 `Runtime.enable` 的可观测副作用**：用可调用 `Proxy` 包住 `console.*`，在 CDP 序列化之前滤掉页面传入的 `Error` 参数；`Function.prototype.toString` 未被改动，`console.debug.toString()` 仍是 `[native code]`。这挡的是公开的 `runtimeEnableLeak` 检测信号（Chrome 137+ 读 `Error.prepareStackTrace` 和 `error.name`），**不是**移除 `Runtime.enable` 命令本身。

```js
// 最“原生”的配置：不注入任何页面补丁，只用启动开关 + 一个去 Headless 的 UA
import { launchContext } from "standard-chromium-local";
const context = await launchContext({
  cdpGuard: true,
  headless: true,
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
});

// 与现有 stealth 组合；webdriver 仍由二进制开关负责
await launchContext({ stealth: true, cdpGuard: true, headless: true });
```

- `cdpGuardInfo()` 返回 `{ enabled, consoleSanitizer, binaryWebdriver, launchArgs, runtimeEnableRemoved: false }`。`runtimeEnableRemoved` 永远是 `false`，因为真正的移除必须改 Playwright 驱动。
- 解析出 User-Agent 时（`stealth` / `fingerprint` / 显式 `userAgent`），同一个 UA 会以 `--user-agent=` 传给 Chromium，从而覆盖 Playwright 的 CDP 覆盖到不了的 ServiceWorker / SharedWorker；这修掉了 CreepJS 的 `hasHeadlessWorkerUA`。
- **仍然做不到**：`sourceURL` / `UtilityScript` 栈帧、main-world 执行、`--disable-popup-blocking`、`--disable-ipc-flooding-protection`、被关掉的第三方存储分区。这些都在 Playwright 驱动层，见 `docs/OSS-SURVEY.md`。

自检脚本（手动、联网，不进入 `npm test`）：

```sh
node scripts/fingerprint-selfcheck.mjs --all --json   # stock / stealth / cdpGuard / cdpGuard+UA / stealth+cdpGuard
```

2026-12-05 实测（CreepJS 官方页，headless，Chromium 159.0.8154.6）：`cdpGuard + 去 Headless UA` 得分 83/100 且无关键红旗；`stealth+cdpGuard` 73 分（只剩 `hasToStringProxy`）；裸 `stealth` 33 分（`webDriverIsOn` + `hasToStringProxy`）。权重与判据写死在脚本里，可复算。
## 能力边界声明

默认配置下本包仍是标准、未修改的官方 Playwright Chromium；`stealth` / `fingerprint` 的改动在页面初始化脚本层（addInitScript），`cdpGuard` 额外传入的是 Chromium 公开启动开关与 `--user-agent`，二进制、下载物与 Chromium 版本均未变。站点升级检测手段后仍可能识别出自动化，本包不宣称与打过二进制补丁（Patchright / rebrowser-playwright 一类）的工具等价。
