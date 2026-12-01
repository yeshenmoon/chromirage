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

所有入口支持 `headless`（默认为 `True`）和 `timeout`（浏览器启动毫秒数）。上下文选项支持 `locale`、`timezone`、`timezone_id`、`viewport`、`no_viewport`、`color_scheme`、`base_url`、`accept_downloads` 和 `reduced_motion`。同时传入两个时区名称时，使用 `timezone`。设置 `viewport=None` 表示使用窗口尺寸。`storage_state` 可用于临时上下文，持久化上下文使用自己的资料目录。

通过 `launch()` 或 `launch_async()` 传入的上下文选项，会成为之后通过该对象创建页面或上下文时的默认值。可在具体的 `new_context()` 或 `new_page()` 调用时传入对应的 Playwright 原生参数覆盖它们。其他页面、事件、截图等操作使用微软 Playwright 的常规接口。

源码包包含可选示例 `examples/import_shim/cloakbrowser.py`。如果旧示例仅使用这里列出的六个入口和参数，将该示例文件放在旧脚本旁边，即可继续使用 `from cloakbrowser import …`。wheel 只安装 `local_chromium`；示例文件仅对手动放置它的目录生效。
