# Local Chromium 1.3.0

Python 3.10 及以上版本可用。安装随附的 wheel 后，在同一环境安装标准 Chromium。

```sh
python -m pip install ./local_chromium-1.3.0-py3-none-any.whl
python -m playwright install --no-shell chromium   # 或使用 JS/CLI 发行版的 `lc install-browser`
```

使用附带浏览器的 macOS 交付包时，可把 `PLAYWRIGHT_BROWSERS_PATH` 指向 App 内的 `Contents/Resources/browsers`。Python Playwright 固定为 1.65.2，对应 Chromium 修订号 1255。

## AI 代理协议（仅无界面）

`local_chromium.agent` 与 JavaScript 版 `agent.js` 是同一套机器协议：方法名、JSON 键、引用失效规则和 headless 规则完全一致。`create_agent_session()` 默认 `headless=True`；构造时可注入 `launch=`（页/上下文工厂）供测试使用。

```python
from local_chromium import create_agent_session

session = create_agent_session()
try:
    print(session.open("https://example.com/"))
    tree = session.snapshot()          # 最多 200 节点 / 20000 字节，超限 truncated=True
    print(session.click(tree["nodes"][0]["ref"]))
    print(session.text())
finally:
    session.close()
```

`headless=False` 在未设置 `LC_ALLOW_HEADFUL=1` 时抛出 `AgentError("HEADFUL_REFUSED", ...)`。Linux 无 `DISPLAY` 且已显式允许 headful 时使用 `xvfb="auto"`。导航后旧 ref 返回 `STALE_REF`（Python 同步 API 通过页面文档令牌检测，不依赖事件时机）。`settle()` 复用 `settle_shield`。协议表与错误码见仓库 `docs/AGENT.md`。

## 新建浏览器和临时上下文

```python
from local_chromium import launch, launch_context

with launch(headless=True) as browser:
    page = browser.new_page()
    page.set_content("<title>Example</title>")
    print(page.title())

with launch_context(locale="fr-FR", timezone="Europe/Paris",
                    viewport={"width": 900, "height": 620}) as context:
    page = context.new_page()
    page.set_content("<title>Context</title>")
    print(page.evaluate("navigator.language"))
    context.storage_state(path="state.json")

with launch_context(storage_state="state.json") as restored:
    print(len(restored.cookies()))
```

每次调用都会启动独立浏览器。`launch_context()` 返回该浏览器的专用上下文，关闭它会同时关闭浏览器。同步对象由创建它的线程管理，同一线程的多个实例可以按任意顺序关闭。可使用 `with` 或显式调用返回对象的 `close()`。

## 持久化与异步

```python
import asyncio
from pathlib import Path
from local_chromium import launch_persistent_context_async

async def main():
    profile = Path("chromium-profile")
    async with await launch_persistent_context_async(profile, headless=True) as context:
        page = await context.new_page()
        await page.set_content("<title>Persistent</title>")
        print(await page.title())

asyncio.run(main())
```

同步接口为 `launch_persistent_context(user_data_dir, ...)`。关闭上下文后，再用同一目录启动，即可恢复 Chromium 在该目录保存的站点数据。并行打开独立的持久化会话时，每个会话使用不同的配置目录。异步接口 `launch_async()`、`launch_context_async()`、`launch_persistent_context_async()` 分别对应三个同步入口；同一事件循环中的多个实例共享驱动进程并可按任意顺序关闭，使用 `async with await …` 或在原事件循环中执行 `await handle.close()`。

## 支持的参数

所有入口支持 `headless`（默认为 `True`）、`timeout`（浏览器启动毫秒数）、`proxy`（字符串 URL、`{"server", "username", "password", "bypass"}` 字典或 `None`/`"direct://"` 显式禁用代理）和 `proxy_bypass`。上下文选项支持 `locale`、`timezone`、`timezone_id`、`viewport`、`no_viewport`、`color_scheme`、`base_url`、`accept_downloads`、`reduced_motion` 和 `ignore_https_errors`。同时传入两个时区名称时，使用 `timezone`。设置 `viewport=None` 表示使用窗口尺寸。`storage_state` 可用于临时上下文，持久化上下文使用自己的资料目录。

未显式传入 `proxy` 时，SDK 会自动继承 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 和 `NO_PROXY`，并通过仅监听 `127.0.0.1` 的本地转发桥处理 `CONNECT` 预认证、`https://` 上游代理 CA（`SSL_CERT_FILE` 等）以及带认证的 `socks5://`/`socks5h://` 代理，避免沙箱出口下的 `net::ERR_TUNNEL_CONNECTION_FAILED`。传入 `proxy=None` 或 `proxy="direct://"` 可显式绕过环境变量直连。

通过 `launch()` 或 `launch_async()` 传入的上下文选项，会成为之后通过该对象创建页面或上下文时的默认值。可在具体的 `new_context()` 或 `new_page()` 调用时传入对应的 Playwright 原生参数（包括单独的 `proxy`）覆盖它们。其他页面、事件、截图等操作使用微软 Playwright 的常规接口。

## 附加到已在运行的浏览器（本地桌面 / 用户自己的 Chrome / SSH 虚拟机）

`connect(cdp_endpoint, ...)` 不启动浏览器，而是通过 CDP 附加到正在运行的浏览器，返回与
`launch_context()` 相同形状的上下文（有 `new_page()`、可 `close()`）。`cdp_endpoint` 可以是完整的
`ws://host:port/devtools/browser/<id>`，也可以是裸的 `http://host:port` / `ws://host:port`（会自动读取
`/json/version`）。`connect_async()` 为异步版本，语义一致。

```python
from local_chromium import connect, launch_debug_browser, connect_via_ssh

# 1) 本地桌面：真实、已预热的资料目录；端口自动选空闲端口（不是硬编码 9222）
debug = launch_debug_browser("./my-profile")
try:
    print(debug.cdp_endpoint)  # http://127.0.0.1:<free port>
    context = connect(debug.cdp_endpoint, stealth=True, fingerprint=True)
    page = context.new_page()
    page.goto("https://example.com")
    context.close()  # 只断开 CDP，不关闭浏览器
finally:
    debug.close()  # 关闭自己启动的浏览器进程

# 2) 用户自己启动的 Chrome（--remote-debugging-port=9222 --user-data-dir=...）
mine = connect("http://127.0.0.1:9222", stealth=True, profile="./my-profile")
try:
    page = mine.new_page()
finally:
    mine.close()  # 只断开，用户窗口和 Cookie 继续保留

# 3) 虚拟机里的 Chrome：SSH 本地端口转发 + CDP
vm = connect_via_ssh(
    "vm.example", "me", port=22, remote_port=9222,
    identity_file="~/.ssh/id_ed25519", stealth=True, fingerprint=True,
)
try:
    vm.new_page().goto("https://example.com")
finally:
    vm.close()  # 断开 CDP 并关闭 ssh 隧道
```

附加模式下无法再传启动参数，因此 `stealth` 与 `fingerprint` 通过 `context.add_init_script(...)` 安装到附加
的上下文（以及之后新建的上下文），脚本内容与启动模式共用同一套构建器。已有上下文会被直接复用（保留
Cookie 和登录态），不会新建空白上下文；`close()` 只断开 CDP，不关闭远端浏览器。

附加模式的限制：`addInitScript` 只能影响页面脚本可见的表面。真实 `navigator.webdriver`（由浏览器启动参数、
无头模式等决定）、二进制补丁、进程命令行、TLS/JA3、HTTP/2 指纹，以及浏览器启动时已确定的 locale / 时区 /
视口 / 代理都不受控制；`region`、`geoip` 只用于推导需要注入的身份。init script 也只对附加后的导航生效。

## 代理容错、GeoIP、代理路由器、托管 Profile、Xvfb 与并发池

- **出口感知 GeoIP 自动对齐（`geoip=True`）**：经当前代理出口查询地理位置并按出口缓存，自动对齐 `locale`、`timezone_id`、`Accept-Language` 与 `geolocation` 坐标；支持自定义端点、`fallback_region` 与 `browser.exit_geo()` / `context.exit_geo()`。
- **健康评分代理路由器（`ProxyRouter`）**：内置 EWMA 延迟排序、失败熔断器冷却与 `failover` / `fastest` / `round-robin` / `sticky` 路由策略，提供 `probe_all()` 与 `launch_options(session_key)` 一键接入。
- **托管 Profile 管理器（`ProfileManager`）**：支持命名目录、`metadata.json`、原子 PID 并发锁（防同时打开同一资料目录损坏数据）、僵尸锁自动清理、`clone()` 干净克隆以及 `launch()` / `launch_async()` 关闭自动释放锁。
- **代理健康检查与自动故障切换**：`proxy` 支持传入代理列表（如 `["http://primary:8080", "socks5h://backup:1080"]`）；启用 `proxy_health_check=True`（或 `{"timeout_ms": 5000}`）可在启动前检测代理可达性并在不可达时直接抛出 `ProxyUnreachableError`；支持 `on_proxy_error` 回调和 `browser.proxy_diagnostics()` / `context.proxy_diagnostics()`。也可单独调用 `check_proxy_health(...)`。
- **区域配置对齐（`region`）与扩展 Playwright 选项**：支持 21 个标准 ISO 国家预设，并支持 `slow_mo`、`downloads_path`、`user_agent`、`geolocation`、`permissions`、`device_scale_factor`、`is_mobile`、`has_touch`、`record_har_path`、`extra_http_headers`。
- **Linux Xvfb 有头模式（`xvfb`）**：在无桌面 Linux 上传入 `xvfb=True`（或 `{"width": 1280, "height": 720, "depth": 24}` / `"auto"`），自动管理独立 `Xvfb` 虚拟显示器并在关闭时清理。
- **结构化观测诊断（`diagnose_page` / `diagnose_page_async`）**：返回结构化字典（`ok` / `interstitial` / `interstitial_timeout` / `blocked` / `proxy_error` / `tls_error` / `network_error` / `timeout`、`hint` / `attribution`、HTTP 状态码、关键响应头、耗时、`attempts` / `retried`、可选控制台错误/失败请求/失败截图与代理诊断），纯观测，不做绕过或交互。详见下方“诊断细节”。
- **并发池与内存看门狗（`BrowserPool` / `AsyncBrowserPool`）**：支持 `max_concurrent` 并发上限（或 `"auto"` 按可用内存定容）、`max_memory_mb` 进程树 RSS 监控（Linux `/proc`）以及崩溃/退出孤儿进程回收。
- **云端内存定容（`recommend_max_concurrent` / `available_memory_mb`）**：在本包目标环境实测（**Linux x86_64 / Node v24 / Debian 12 / chromium-1255**），每浏览器 1 页约 **1005 MiB**、4 个并发均值 **1030 MiB**（总 4119）、第二页约 +378；默认按每个 1100MiB、预留 512MiB、夹在 1..8 计算。同一构建在 macOS arm64 / Node v26 只量到 ~642 MiB——**低 57%，是异常值，不要用它给云机定容**（按 642 算，4GB 云机会被要求开 5 个并发直接 OOM）。定容口径以 Linux 优先：读 `/proc/meminfo` 的 `MemAvailable`（OOM killer 眼里的余量），macOS 才用 `vm_stat`。**不要用 `os.freemem()`**——它在 24GiB 的 Mac 上只报约 1.1GiB。小内存云机（如 Muse）应把 `max_concurrent` 设为 `"auto"`；读不到内存时退回 2。

## 诊断细节：中途代理失效、TLS 拦截与重试

- **代理中途失效**：本地桥记录每次上游失败（连接失败、握手失败、隧道中连接重置、上游提前 EOF、上游关闭隧道且代理已无法连接）。`context.proxy_diagnostics()` 提供 `error_count`、`last_error`、`recent_errors`、`consecutive_upstream_errors`、`upstream_reachable`、`success_count`；单代理时错误的 `failover_to` 为 `None`，`note` 注明没有备用代理。`context.proxy_probe(timeout=2.0)` 对所有上游做快速探活。`diagnose_page` / `diagnose_page_async` 自动读取 `page.context` 上的诊断，传输层断开（`ERR_CONNECTION_CLOSED`/`RESET`/`EMPTY_RESPONSE`/`ERR_TUNNEL_CONNECTION_FAILED`）时快速探测：代理已死则为 `proxy_error`，`indicators` 含 `proxy-mid-session-dead`（单代理另含 `single-proxy-no-fallback`）并给出 `hint`。
- **TLS 拦截与 `ca_cert_path`**：所有 `ERR_CERT_*` 归类为 `tls_error`（`ERR_CERT_AUTHORITY_INVALID` 含 `tls-cert-authority-invalid` 与修复建议）。`launch*(ca_cert_path="/path/egress-ca.pem")` 会校验 PEM 为 X.509，按 RFC 7469 计算 SPKI SHA-256 指纹并在内部传给 Chromium 的 `--ignore-certificate-errors-spki-list`（仍不接受原始 `args`），同时让本地桥的 https 上游与 GeoIP 客户端信任该 PEM。只信任你提供的公钥，不等同于 `ignore_https_errors`。**限制**：Chromium 仅将指纹与服务器实际下发的证书链比对，服务器通常不下发根 CA，此时请把下发的叶子/中间证书一起放入 PEM。`load_ca_certificates(path)` 可单独校验并查看指纹。`check_proxy_health(proxy, *, timeout, target, ca_cert_path)` 的第一个参数是代理本身。
- **等待窗口与重试**：`settle_ms` 默认 30000，页面仍在变化或有活动挑战脚本时自适应延长至 `max_settle_ms`（省略 `settle_ms` 时默认 45000）。仍是过渡页则为 `interstitial_timeout`（`interstitial_state="still_challenging_at_deadline"`），`settle_ms=0` 时为 `interstitial`（`unsettled_no_wait`）。`retries`（默认 0）仅在 `network_error` / `timeout` 时重试，结果含 `attempts`（≥1）、`retried`、`attempt_history`，`retry_delay_ms` 控制间隔。全程纯被动观察，不做点击、求解或绕过。

## 反检测能力与边界（Anti-detection capability & boundaries）

**本包不隐藏自动化、不伪造指纹、不绕过挑战。** 它始终启动标准、未修改的官方 Playwright Chromium：

- 不隐藏或改写 `navigator.webdriver`：标准自动化下它保持为 `true`；不伪造 `window.chrome`，不改写 `Function.prototype.toString`，不向页面注入任何脚本。
- 不对 Canvas / WebGL / Audio 加噪声，不伪装渲染器或硬件信息，不做按资料随机化的指纹。
- 不生成合成的人类鼠标 / 滚动输入；不点击、求解或绕过 Cloudflare Turnstile、验证码或 WAF 挑战，不使用第三方求解服务。
- 因此它**与打过补丁的 Chromium 类反检测工具不对等，也不宣称对等**：被站点识别为自动化流量、遇到挑战页都是可能且正常的结果。包内只做被动观测与诚实报告。

**版本说明**：1.2 起 JavaScript 与 Python 两个 SDK 都提供 stealth / 指纹层，且**执行同一份页面补丁**——Python 侧把 JS 的页面函数源码原样内置（`scripts/sync_page_scripts.py` 生成，JS 测试会断言两边逐字节一致），指纹算法也逐位对齐并有跨语言 fixture 互测。挑战页行为引擎在两侧都提供（同步与 async 各一套函数），语义与 JS 一致。下表逐项说明各表面如何处理，两个 SDK 结论相同。标记含义：`aligned`＝按出口一致地设置；`stealth`＝`stealth=True` 时的页面补丁；`fingerprint`＝指纹层按 profile 种子生成；`opt-in, Chromium-native`＝开启后只使用 Chromium 自带开关；`reported-only`＝只报告不修改；`not handled`＝不处理。所有补丁默认关闭。

| 表面 | 本包的处理方式 | 说明 |
| --- | --- | --- |
| `navigator.webdriver` | `stealth` | 默认仍为 `true`（只读取）；`stealth=True` 后在 `Navigator.prototype` 上定义回 `false`，描述符与原生一致、`toString` 报 native。 |
| `window.chrome` / `chrome.runtime` | `stealth` | 无头壳缺的部分补成完整形状（`app`/`csi`/`loadTimes`/`runtime`），方法全部报 native。 |
| `navigator.plugins` / `mimeTypes` | `stealth` | 挂 5 个 PDF 插件 / 2 个 mimeType 在真实 `PluginArray` / `Plugin` / `MimeType` 原型上，`enabledPlugin` 互指，`pdfViewerEnabled` 同步为 true。 |
| `Notification.permission` 与 `permissions.query` | `stealth` | 两视图同源（授权时都 granted；未授权分别 default / prompt），`requestPermission` 回写同一状态。 |
| WebRTC 本地/公网 IP | `stealth` + `opt-in, Chromium-native` | 页面层过滤 private/local 候选与 SDP，代理下自动追加 Chromium 原生 `--webrtc-ip-handling-policy`（显式 `webrtc_leak_prevention` 优先）。仍保留 `RTCPeerConnection` 本身。 |
| Canvas / Audio 指纹 | `fingerprint` | 按 profile 种子加确定性微噪声，只落已绘制中间调像素；同一内容两次读取一致、跨 profile 必然不同。 |
| WebGL 厂商 / 渲染器 | `fingerprint` | 按平台选真实 GPU 字符串，并补齐软件渲染器会隐藏的 `WEBGL_debug_renderer_info`。 |
| 字体 | `fingerprint` | 伪造型号对应的字体集：`measureText` 与 `document.fonts.check` 对声明字体给出独有结果（不安装真实字体文件）。 |
| `hardwareConcurrency` / `deviceMemory` / 语音列表 | `fingerprint` | 按种子从合理目录取值并注入页面与 Worker，语音列表与语言一致。 |
| `Intl` 时区 / 语言、`Accept-Language` | `aligned` | `region` / `geoip` 把 `locale`、`timezoneId`、`Accept-Language` 与出口保持一致；自检断言 `Intl` 时区与 context `timezoneId` 相同、`Intl` 与 `navigator.languages` 的主语言子标签与 context `locale` 相同、请求头 `Accept-Language` 的主语言与 `locale` 相同（实测线上取值即 context `locale` 本身，Chromium 的 locale 仿真优先于预设里带 `q` 值的列表）。 |
| 屏幕尺寸 / `devicePixelRatio` / `colorDepth` / 窗口外框 | `fingerprint` / `stealth` | 生成自洽的屏幕链与 viewport；无头时补 `outerWidth`/`outerHeight` 的浏览器外框与 `screen.availTop`。 |
| User-Agent | `stealth` / `fingerprint` | 去掉 `HeadlessChrome` 标记并让 `navigator.userAgentData` 与之一致；显式 `user_agent` 仍优先。 |
| 鼠标 / 滚动行为 | 行为引擎 | `human_mouse_move` / `human_scroll` / `human_hover_jitter`：贝塞尔轨迹、Fitts 时长、逐段滚轮与随机停顿。 |
| Cloudflare Turnstile / 挑战页 | 行为引擎 | `visit_with_challenge` 预热后进页面，轮询 `cf_clearance`，看到复选框就点一次并等到放行或超时；不接第三方打码。 |

上表的“实测”均来自 Chromium 159.0.8154.6（Playwright chromium-1255）；不同构建、无头/有头模式可能不同，请以 `doctor.sh --fingerprint` 在你自己的环境中的输出为准。

### 可选隐私与诊断开关（全部默认关闭，关闭时行为与此前完全一致）

- **WebRTC 泄漏防护**：`launch*` 系列接受 `webrtc_leak_prevention=False | True | "disable_non_proxied_udp" | "default_public_interface_only"`（`True` 即 `disable_non_proxied_udp`，其他值抛出 `TypeError`）。内部映射为 Chromium 原生 `--webrtc-ip-handling-policy=<值>`，与 CA 信任参数同一方式注入，原始 `args` 仍被拒绝。它是 Chromium 自带策略，不是 JS 垫片。
- **有头 + Xvfb 预设**：`headful_preset()` 返回 `{"headless": False, "xvfb": "auto"}`，用 `launch(**headful_preset())` 即可；不会自动开启。
- **`cf_clearance` 与出口 IP / UA 绑定（建议性）**：Cloudflare 的 `cf_clearance` 与签发时的客户端 IP 和 User-Agent 绑定，**不得跨出口复用**。`ProfileManager` 提供 `record_clearance_binding(name, exit_ip=…, user_agent=…)`（显式记录到元数据 `clearance_binding = {exit_ip, user_agent, captured_at}`，从不自动记录）、`get_clearance_binding(name)`、`check_clearance_binding(name, exit_ip=…, user_agent=…)`（返回 `{"bound", "matches", "reason", "stored"}`，只读，只比较传入的字段）与显式的 `purge_clearance(name)`。`purge_clearance` 的机制：用标准库 `sqlite3` 离线打开 `user-data/Default/Network/Cookies`（以及旧布局的 `user-data/Default/Cookies`）这个 Chromium Cookies SQLite 文件，仅执行 `DELETE FROM cookies WHERE name IN ('cf_clearance','__cf_bm')`，并清除已记录的绑定。约束：档案被锁定（浏览器运行中）时抛出 `ProfileLockedError`；档案或 Cookies 文件不存在时为无操作；只处理 `Default` 档案。`ProfileManager.launch(name, on_exit_change="warn" | "purge" | "ignore", exit_ip=…)`：默认 `"ignore"`（与此前完全一致）；`"warn"` 在出口 IP / UA 与记录不符时发出 `ClearanceBindingWarning`，`"purge"` 则在启动前清除；两者都要求给出 `exit_ip` 和 / 或 `user_agent`，结果附在 `context.clearance_check`。
- **stealth 与指纹（与 JS 同一份补丁）**：`launch*(stealth=True, fingerprint=True)` 隐藏 `navigator.webdriver`、补 `window.chrome`/插件/权限面/无头缺口/媒体设备/Worker 身份/残留清理，并按 profile 种子生成稳定指纹（Canvas/Audio 噪声、WebGL、CPU/内存、字体、屏幕链、语音、语言）。持久化上下文把指纹写在 `userDataDir/.local-chromium/fingerprint.json`，同 profile 跨启动一致、不同 profile 不同。
  ```python
  from local_chromium import launch_persistent_context

  ctx = launch_persistent_context(
      "/path/to/profile", stealth=True, fingerprint=True, locale="ja-JP", region="JP"
  )
  print(ctx.fingerprint_info()["seed"])   # 该 profile 的固定身份
  ```
- **挑战预设与流程**：`challenge_preset()` 返回 `{"headless": False, "xvfb": "auto", "stealth": True, "fingerprint": True, "webrtc_leak_prevention": True}`。`visit_with_challenge(page, url)` 先访问站点首页预热（滚动 + 停顿），再进目标页；遇过渡页就轮询 `cf_clearance`，看到 Turnstile 复选框时用拟人轨迹移过去点一次，然后等到放行或超时，返回逐步 steps 与 `layer`。续用 clearance 用 `remember_clearance()` / `reuse_clearance()`（出口或 UA 变了自动 purge），`current_exit_ip(page)` 经当前代理读出口。async 版本为 `visit_with_challenge_async` 等。
  ```python
  from local_chromium import launch_persistent_context, visit_with_challenge

  ctx = launch_persistent_context("/path/to/profile", **challenge_preset())
  page = ctx.pages[0] if ctx.pages else ctx.new_page()
  result = visit_with_challenge(page, "https://target.example/")
  print(result["layer"], result["challenge"]["cleared"])   # ok / challenge
  ```
  代理下 stealth 会自动追加 Chromium 的原生 WebRTC 策略（显式 `webrtc_leak_prevention` 优先）。
- **指纹自检（Python 可直接调用）**：`collect_page_snapshot(page)` 只读采集指纹面，`assert_fingerprint_coherence(page, raw, stealth=True, fingerprint=True)` 在同一页面里跑与 JS 完全相同的断言引擎（引擎源码同样 vendored），返回 `{"checks", "summary"}`；`failed_checks(report)` 直接给失败项。async 版本为 `*_async`。
- **命令行自检**：随 Linux 包提供 `bash doctor.sh --fingerprint --stealth`（Node 脚本，同样适用于 Python 使用者检查同一个标准 Chromium），产出 32 条跨字段断言，详见 Linux 包的 `README-MUSE.md`。


## 能力边界声明

本包始终启动**标准、未修改的官方 Playwright Chromium**，不做二进制补丁：automation 痕迹伪装、指纹与挑战预设都发生在 `add_init_script` 页面层（`stealth=True` / `fingerprint=True` / `challenge_preset()`），关闭时启动参数与 1.1 完全一致。挑战页点击、clearance 复用与自检两个入口都有（同步与 async）。

源码包包含可选示例 `examples/import_shim/cloakbrowser.py`。如果旧示例仅使用这里列出的六个入口和参数，将该示例文件放在旧脚本旁边，即可继续使用 `from cloakbrowser import …`。wheel 只安装 `local_chromium`；示例文件仅对手动放置它的目录生效。
