# Local Chromium 1.1.0

Python 3.10 及以上版本可用。安装随附的 wheel 后，在同一环境安装标准 Chromium。

```sh
python -m pip install ./local_chromium-1.1.0-py3-none-any.whl
python -m playwright install --no-shell chromium
```

使用附带浏览器的 macOS 交付包时，可把 `PLAYWRIGHT_BROWSERS_PATH` 指向 App 内的 `Contents/Resources/browsers`。Python Playwright 固定为 1.65.2，对应 Chromium 修订号 1255。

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

## 代理容错、GeoIP、代理路由器、托管 Profile、Xvfb 与并发池

- **出口感知 GeoIP 自动对齐（`geoip=True`）**：经当前代理出口查询地理位置并按出口缓存，自动对齐 `locale`、`timezone_id`、`Accept-Language` 与 `geolocation` 坐标；支持自定义端点、`fallback_region` 与 `browser.exit_geo()` / `context.exit_geo()`。
- **健康评分代理路由器（`ProxyRouter`）**：内置 EWMA 延迟排序、失败熔断器冷却与 `failover` / `fastest` / `round-robin` / `sticky` 路由策略，提供 `probe_all()` 与 `launch_options(session_key)` 一键接入。
- **托管 Profile 管理器（`ProfileManager`）**：支持命名目录、`metadata.json`、原子 PID 并发锁（防同时打开同一资料目录损坏数据）、僵尸锁自动清理、`clone()` 干净克隆以及 `launch()` / `launch_async()` 关闭自动释放锁。
- **代理健康检查与自动故障切换**：`proxy` 支持传入代理列表（如 `["http://primary:8080", "socks5h://backup:1080"]`）；启用 `proxy_health_check=True`（或 `{"timeout_ms": 5000}`）可在启动前检测代理可达性并在不可达时直接抛出 `ProxyUnreachableError`；支持 `on_proxy_error` 回调和 `browser.proxy_diagnostics()` / `context.proxy_diagnostics()`。也可单独调用 `check_proxy_health(...)`。
- **区域配置对齐（`region`）与扩展 Playwright 选项**：支持 21 个标准 ISO 国家预设，并支持 `slow_mo`、`downloads_path`、`user_agent`、`geolocation`、`permissions`、`device_scale_factor`、`is_mobile`、`has_touch`、`record_har_path`、`extra_http_headers`。
- **Linux Xvfb 有头模式（`xvfb`）**：在无桌面 Linux 上传入 `xvfb=True`（或 `{"width": 1280, "height": 720, "depth": 24}` / `"auto"`），自动管理独立 `Xvfb` 虚拟显示器并在关闭时清理。
- **结构化观测诊断（`diagnose_page` / `diagnose_page_async`）**：返回结构化字典（`ok` / `interstitial` / `blocked` / `proxy_error` / `network_error` / `timeout`、HTTP 状态码、关键响应头、耗时、可选控制台错误/失败请求/失败截图与代理诊断），纯观测，不做绕过或交互。
- **并发池与内存看门狗（`BrowserPool` / `AsyncBrowserPool`）**：支持 `max_concurrent` 并发上限、`max_memory_mb` 进程树 RSS 监控（Linux `/proc`）以及崩溃/退出孤儿进程回收。

## 能力边界声明

本包始终启动**标准、未修改的官方 Playwright Chromium**，不提供反检测伪装、不隐藏 `navigator.webdriver`、不篡改浏览器指纹，也不绕过网站挑战或访问控制。

源码包包含可选示例 `examples/import_shim/cloakbrowser.py`。如果旧示例仅使用这里列出的六个入口和参数，将该示例文件放在旧脚本旁边，即可继续使用 `from cloakbrowser import …`。wheel 只安装 `local_chromium`；示例文件仅对手动放置它的目录生效。
