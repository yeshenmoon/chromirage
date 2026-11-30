# Local Chromium 启动器

适用于搭载 Apple 芯片的 Mac，使用 AppKit 和随应用分发的标准 Playwright Chromium。启动器要求 macOS 14 或更新版本。

## 本地构建

从源码仓库根目录进入 `macos`。需要 Apple 芯片、Xcode 命令行工具和带 npm 的 Node.js 22.12 或更新版本。

```sh
cd macos
./build.sh
app="$PWD/Local Chromium.app"
PLAYWRIGHT_BROWSERS_PATH="$app/Contents/Resources/browsers" \
  npm exec --yes --package=playwright@1.65.1 -- playwright install --no-shell chromium
browser="$app/Contents/Resources/browsers/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
test -x "$browser" && "$browser" --version
codesign --force --sign - "$app"
codesign --verify --strict --verbose=2 "$app"
```

Playwright 的官方安装器会取得 Chromium 修订号 1255，版本检查应输出 Google Chrome for Testing 159.0.8154.6。上述命令为本机构建的启动器进行临时签名。已有同一版本的浏览器时，也可用 macOS 的 `ditto` 保留框架中的符号链接，把完整应用复制到下面的位置，然后签名。

```text
Local Chromium.app/Contents/Resources/browsers/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app
```

若采用其他随包提供的浏览器目录，将相对于 `Contents/Resources` 的应用路径作为 `build.sh` 的唯一参数。构建脚本保留已有的浏览器资源。更新任何内容后需要重新签名。

## 使用

首次打开启动器会启动一个临时浏览器。“新建独立窗口”另开一个进程，各自使用权限为 0700 的临时目录。使用“打开工作资料…”选择一个文件夹时，启动器会把需要保留的资料放在其中的 `Local Chromium Profile` 子目录。再次选择同一个文件夹可以继续上次的工作。每个浏览器内的额外标签页共享该浏览器的资料。启动器显示当前运行的浏览器进程数。

本地程序也可以直接启动指定工作文件夹。在本目录运行下面的命令，将路径换成已经存在的任务目录。

```sh
open -n "./Local Chromium.app" --args --workspace "/path/to/task-folder"
```

在浏览器中按 ⌘Q 可退出对应进程。退出临时浏览器时，启动器会清理它的资料；工作资料会留在所选文件夹。在 macOS 上只关闭红色窗口按钮时，浏览器进程可能继续运行。关闭启动器窗口后可点击其程序坞图标重新显示。通过启动器菜单退出时，如果仍有浏览器运行，会先询问是否关闭它们。如果浏览器有页面等待确认退出，按照页面提示操作。强制终止启动器或系统掉电可能留下临时目录。
