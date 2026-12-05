# Local Chromium 1.3

Local Chromium 是一个**开箱即用**的托管 Chromium：一条命令启动固定版本（Chrome for Testing
159.0.8154.6 / Playwright r1255）的独立浏览器，临时窗口互相隔离，命名 profile 可以跨重启保留登录态。
不需要 clone 仓库、不需要 `npm install`、也不需要手动跑 `playwright install`：第一次运行会自动把
这一个精确版本下载到用户缓存，并用 `--version` 校验后才使用。

反检测能力（自动化痕迹清理、指纹、九家站点盾基准）保持 1.2 的可选开关，默认关闭。

## 安装（任选一个渠道）

**macOS（Apple Silicon / Intel）**

```sh
curl -LO https://github.com/zaibenghuai/local-chromium/releases/download/v1.3.0/LocalChromium-1.3.0-darwin-arm64.pkg
sudo installer -pkg LocalChromium-1.3.0-darwin-arm64.pkg -target /
```

无需 sudo 的写法：下载 `lc-1.3.0-darwin-arm64.tar.gz`，解压后 `./install.sh --prefix="$HOME/.local"`。

**Linux（x64 / arm64）**

```sh
curl -LO https://github.com/zaibenghuai/local-chromium/releases/download/v1.3.0/lc_1.3.0_amd64.deb
sudo dpkg -i lc_1.3.0_amd64.deb
```

没有 Debian 系包管理器时用 tarball + `./install.sh --prefix="$HOME/.local"`；容器直接用
[`docker/Dockerfile`](docker/Dockerfile)。

**Windows（x64）**

下载 `lc-1.3.0-win32-x64.zip`，解压后在 PowerShell 执行 `./install.ps1`（装入
`%LOCALAPPDATA%\lc` 并写入用户 PATH）。本仓库不在 Windows 上伪造 MSI。

**npm / npx**

```sh
npx standard-chromium-local@1.3.0 launch https://example.com
# 或
npm install -g standard-chromium-local@1.3.0 && lc doctor
```

三种渠道装的是同一个 `lc`（别名 `chromium-local`）。逐平台细节、签名、离线安装与卸载见
[安装手册](docs/INSTALL.md)。

## 10 行快速开始

```sh
lc doctor                                            # PASS/FAIL 自检，坏了先看这里
lc launch https://example.com                        # 有头窗口；关窗即退出
lc launch https://example.com --headless --json      # 无头，打完标题就退出
lc launch https://example.com --profile-name shop     # 命名 profile，下次继续用
lc launch https://example.com --proxy socks5://127.0.0.1:1080 --region US
lc bench --mode sdk --rounds 1                       # 包一层现有九厂商基准，不重写
lc install-browser                                   # 显式安装/校验固定浏览器
lc uninstall --dry-run                               # 列出二进制、运行时、浏览器缓存、配置，不删除
lc --help                                            # 全部子命令
lc version --json                                    # 版本与固定 revision
```

`--json` 可放在子命令前或后，doctor / version / launch / install-browser / uninstall 都支持。
出错时退出码非 0，并打印可直接复制的修复命令。

## 固定版本与自动下载

- 唯一允许的浏览器由 `packages/standard-chromium-local/cli/paths.js` 固定为
  **Chromium revision 1255 / 159.0.8154.6**。构建脚本会拒绝与 Playwright 自带
  `browsers.json` 不一致的构建，doctor 会核对实际 `--version`，所以升级 Playwright
  不会悄悄换掉用户运行的浏览器。
- 默认缓存位置（与 Playwright 一致，可用 `PLAYWRIGHT_BROWSERS_PATH` 覆盖）：
  macOS `~/Library/Caches/ms-playwright`，Linux `~/.cache/ms-playwright`，
  Windows `%LOCALAPPDATA%\ms-playwright`。
- `lc launch` / `lc doctor --install` 在缺失时默认自动下载（先探测 `cdn.playwright.dev`）；
  `--no-install` 或 `LC_AUTO_INSTALL=0` 只打印修复命令、绝不联网。`lc doctor` 本身只读，
  不会偷偷下载。

## 代理与服务器

代理走 `--proxy http://user:pass@host:port`、`socks5://host:port`，或环境变量
`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（含 `NO_PROXY`）；`lc doctor` 会实测连通性。
Linux 服务器上没有显示器时用 `--headless`；确实要有头就装 `xvfb`（`--headful` 会在无
`DISPLAY` 时自动起 Xvfb）。容器与 CI 用 `docker/Dockerfile`，镜像构建阶段就执行
`lc install-browser`，失败即构建失败。

## 从源码构建发行物

```sh
npm ci
npm test                 # 32 个测试文件；不需要网络，下载器/文件系统/进程都被注入
npm run build:dist       # 5 个目标；首次会下载并 sha256 校验官方 Node 运行时
npm run verify:dist -- --full
```

产物在 `dist/`：每个目标一个 SEA 单文件（内嵌 Node，无需预装 Node）、`tar.gz` / `.deb` /
`.pkg` / `.zip` 安装包、一个跑在 Node >= 20 上的 `lc-1.3.0.cjs`，以及 `SHA256SUMS` 和
`manifest.json`（逐个记录 executed / verified，绝不把"只构建"说成"已运行"）。见
[RELEASE.md](RELEASE.md)。

## 1.2 保留的能力

面向站点自动化防火墙的四层可选能力（自动化痕迹清理、补丁完整性伪装、按 profile 持久化的指纹、
挑战页行为引擎）与九家盾基准（Cloudflare、DataDome、Akamai、Kasada、PerimeterX/HUMAN、
Imperva、AWS WAF、Sucuri、F5 BIG-IP）仍在，默认关闭。最近一次基线：32 个站点中 28 个可自动通过，
其余 4 个在直连与住宅出口上实测失败并记录在 `bench/blocked-targets.json`。细节见
[JS SDK 说明](packages/standard-chromium-local/README.md)、[Linux 反检测](linux/README-MUSE.md)。

## 目录

| 目录 | 用途 |
|---|---|
| [packages/standard-chromium-local](packages/standard-chromium-local/README.md) | JS SDK + `lc` CLI（`launch`、`launchContext`、`launchPersistentContext`）。 |
| [python](python/README.md) | Python 3.10+ SDK，同步/异步、临时/持久化上下文。 |
| [docs/INSTALL.md](docs/INSTALL.md) | 逐平台安装、浏览器缓存、代理、服务器与故障排查。 |
| [RELEASE.md](RELEASE.md) | 版本、构建、签名、上传的发布清单。 |
| [macos](macos/README.md) / [linux](linux/LINUX-INSTALL.md) | 原生 Swift 启动器与 Muse 云端电脑打包。 |
| [examples](examples/README.md) | 进程隔离与工作资料恢复示例。 |

JavaScript 锁定 Playwright 1.65.1，Python 锁定 1.65.2，两者对应同一 Chromium r1255。
[Playwright](https://github.com/microsoft/playwright/tree/v1.65.1) ·
[Playwright Python](https://github.com/microsoft/playwright-python)
