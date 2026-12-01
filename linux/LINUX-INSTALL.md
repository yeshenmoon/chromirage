# 云端 Linux 安装

将 ZIP 完整解压到一个可写、可执行的目录。打开解压目录，在该目录运行以下命令。若当前终端在别处，也可以把脚本换成完整路径。

```bash
bash install.sh
```

安装脚本使用包内自带的 JavaScript 模块和 Playwright 1.65.1。它复用现有的 Node.js 22.12 及以上版本。如需下载 Node，会按 Linux x64 或 arm64 架构从 nodejs.org 获取固定的 Node v24.22.3，并核对 SHA-256。首次安装浏览器时需要访问 Playwright 的下载服务。浏览器是标准的 Chromium 构建，Google Chrome for Testing 159.0.8154.6（修订号 1255）。下载文件缓存在解压目录的 `.runtime` 内，后续重复运行可复用已有文件。

如果 Playwright 内置下载因断线失败，`install.sh` 会自动切换到兜底下载：按顺序尝试 Playwright CDN/镜像（可用 `PLAYWRIGHT_DOWNLOAD_HOST` 指定）和 Chrome for Testing 的 Google 存储镜像，用 `curl -C -` 断点续传并自动重试，打印并（可选，`LOCAL_CHROMIUM_ARCHIVE_SHA256`）校验 SHA-256 与 ZIP 完整性，再解压到暂存目录、确认浏览器可执行后原子替换到 `.runtime/browsers/chromium-<修订号>`。分片保存在 `.runtime/.downloads`，重新运行 `bash install.sh` 会继续续传。无法联网时，可在别处下载同一 ZIP，再运行 `bash install.sh --chromium-archive <zip路径>`。

脚本最后用无界面 Chromium 打开本地测试页面，执行页面操作并关闭进程。只有这一步成功，终端才会显示“安装和本地浏览器测试通过”。以后可以再次运行检查。

```bash
bash doctor.sh
```

把自己的 JavaScript 文件放在解压目录中，即可通过同一套 Node、模块和浏览器运行。例如，文件名为 `my-task.mjs` 时可执行以下命令。脚本接收的其余参数会原样传递。

```bash
bash run.sh ./my-task.mjs
```

这套脚本适用于 x64 或 arm64 的 glibc Linux。推荐使用 Debian 12/13 或 Ubuntu 22.04/24.04 的工作环境。首次安装需要网络、磁盘空间、解压目录的执行权限以及启动浏览器子进程的权限。已有完整缓存时，可以断网运行 `bash doctor.sh` 验证。

如果系统报告缺少共享库，`doctor.sh` 会列出加载器能够识别的具体库名。具备系统软件安装权限的 Debian/Ubuntu 管理员可以在确认后执行以下命令。此参数会让 Playwright 调用系统包管理器，可能请求管理员权限。

```bash
bash install.sh --with-system-deps
```

如果环境仅支持文件阅读、禁止创建子进程或无法为浏览器提供所需系统库，负责安装的应用应报告实际错误，并给出其能输出的最终验证结果。
