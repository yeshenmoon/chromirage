# 安装手册（1.3.0）

本页是 `lc` / `chromium-local` 的完整安装说明：每个平台装什么、浏览器下载到哪里、
代理怎么配、服务器上怎么跑，以及真实报错对应的修法。日常用法见 [README](../README.md)。

- 支持目标：`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`win32-x64`
- 固定浏览器：Chromium **r1255 / Chrome for Testing 159.0.8154.6**
- 运行时：单文件产物内嵌 Node，**不需要预装 Node.js**；`npx` 渠道用 Node >= 20

> 本页的 `lc <cmd>` 默认指已安装渠道（pkg / deb / tarball / npm-global）。源码 checkout 里
> `lc` **不在 PATH**，规则见 §5.1：用 `npx lc <cmd>`（或 `npm run -s lc -- <cmd>`）。

## 1. 选渠道

| 渠道 | 命令/文件 | 需要 root？ | 适合 |
|---|---|---|---|
| macOS pkg | `LocalChromium-1.3.0-darwin-arm64.pkg` | 安装到 `/usr/local` 时需要 | 双击/一条命令的桌面用户 |
| macOS tarball | `lc-1.3.0-darwin-arm64.tar.gz` + `install.sh` | 否（`--prefix`） | 无 sudo、受管机器 |
| Debian/Ubuntu | `lc_1.3.0_amd64.deb` / `lc_1.3.0_arm64.deb` | 是 | 服务器、桌面 |
| Linux tarball | `lc-1.3.0-linux-*.tar.gz` + `install.sh` | 否（`--prefix`） | 任意发行版 |
| Docker | [`docker/Dockerfile`](../docker/Dockerfile) | 容器内 root | CI、VM、隔离环境 |
| Windows zip | `lc-1.3.0-win32-x64.zip` + `install.ps1` | 否（当前用户） | Windows 桌面 |
| npm/npx | `npx standard-chromium-local@1.3.0` | 否 | 已装 Node 的开发者 |

> 1.3.0 的 macOS/Windows 产物**尚未做 Developer ID / Authenticode 签名**。发布流程见
> [RELEASE.md](../RELEASE.md)。未签名 pkg 会被 Gatekeeper 拦一次，解决办法见 §2.4。

## 2. macOS

### 2.1 pkg

```sh
curl -LO https://github.com/zaibenghuai/local-chromium/releases/download/v1.3.0/LocalChromium-1.3.0-darwin-arm64.pkg
sudo installer -pkg LocalChromium-1.3.0-darwin-arm64.pkg -target /
lc doctor
```

pkg 的安装位置由构建参数决定，默认 `/usr/local`：二进制在 `/usr/local/bin/lc`，
Playwright 运行时在 `/usr/local/lib/lc/node_modules`。构建时换前缀：

```sh
node scripts/build-dist.mjs --targets darwin-arm64 --prefix /opt/local
```

安装 pkg 需要管理员权限，这是 pkg 的机制，不是脚本偷偷提权；不想 sudo 就用 tarball。

### 2.2 tarball（推荐给不想 sudo 的人）

```sh
tar xzf lc-1.3.0-darwin-arm64.tar.gz
./install.sh --prefix="$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
lc doctor
```

`install.sh` 在目标前缀不可写时会**直接报错并给出两种选择**，不会静默 sudo。

### 2.3 Apple Silicon / Intel

- Apple Silicon 用 `darwin-arm64`，Intel 用 `darwin-x64`；`lc version` 里的
  `target` 会显示实际目标。x64 产物可以在 Apple Silicon 上通过 Rosetta 2 运行。
- 浏览器缓存在 `~/Library/Caches/ms-playwright`，按 revision 分目录；
  `lc uninstall --dry-run` 会显示它占了多少空间（完整 Chromium 约 1.1 GB）。

### 2.4 Gatekeeper

未签名的 pkg 第一次打开可能提示“无法验证开发者”。在确认来源后：

```sh
xattr -d com.apple.quarantine LocalChromium-1.3.0-darwin-arm64.pkg
sudo installer -pkg LocalChromium-1.3.0-darwin-arm64.pkg -target /
```

正式发布必须 `codesign` + `notarytool` + `stapler`，步骤见 RELEASE.md。

## 3. Linux

### 3.1 deb

```sh
curl -LO https://github.com/zaibenghuai/local-chromium/releases/download/v1.3.0/lc_1.3.0_amd64.deb
sudo dpkg -i lc_1.3.0_amd64.deb
lc doctor
```

- x64 用 `amd64`，arm64 用 `arm64`。
- deb 的 `Depends` 只有 `ca-certificates`；Chromium 需要的 `libnss3`、`libgbm1`、
  `libgtk-3-0`、`libasound2`、字体等列为 `Recommends`，因为 Ubuntu 24.04 起包名有
  `t64` 变体。完整清单和安装命令：

```sh
sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 \
  libcups2 libdrm2 libgbm1 libgtk-3-0 libasound2 fonts-liberation
```

没有桌面依赖的精简服务器，直接 `--headless` 也需要上述共享库；缺库时 Chromium 会报
`error while loading shared libraries`（见 §8）。

### 3.2 tarball

```sh
tar xzf lc-1.3.0-linux-x64.tar.gz
./install.sh --prefix="$HOME/.local"
lc doctor
```

### 3.3 Docker / CI / VM

构建上下文是仓库根目录，先构建 deb：

```sh
npm run build:dist
docker build -f docker/Dockerfile \
  --build-arg TARGET=amd64 \
  --build-arg DEB=dist/lc_1.3.0_amd64.deb \
  -t local-chromium .
docker run --rm local-chromium doctor
docker run --rm local-chromium launch about:blank --headless
```

镜像构建阶段会执行 `lc install-browser`，下载失败会让镜像构建失败，而不是等到运行时才炸。
想复用宿主缓存：

```sh
docker run --rm -v "$PWD/ms-playwright:/ms-playwright" local-chromium doctor
```

容器里默认就是无头（`LC_HEADLESS=1` 仍被接受，但已不是必需）。如果 `/dev/shm` 太小，Chromium 可能崩溃，运行时加
`--shm-size=1g`，或设置 `--disable-dev-shm-usage` 对应的环境不在 1.3 的 CLI 表面内。

## 4. Windows

```powershell
# 解压 lc-1.3.0-win32-x64.zip 后
powershell -ExecutionPolicy Bypass -File .\install.ps1
# 新开一个终端
lc doctor
```

`install.ps1` 把 `lc.exe` 和 `lib\lc` 复制到 `%LOCALAPPDATA%\lc`，并把该目录加入**用户**
PATH（不写系统 PATH、不需要管理员）。如果公司策略禁止改 PATH，直接运行
`%LOCALAPPDATA%\lc\lc.exe`。

1.3.0 明确**不提供** MSI 或 exe 安装器；zip + PowerShell 是这一版的正式渠道，SmartScreen
可能对未签名 exe 提示“未知发布者”，发布前需要 Authenticode 签名。

## 5. npm / npx

```sh
npx standard-chromium-local@1.3.0 version
npx standard-chromium-local@1.3.0 launch https://example.com
npm install -g standard-chromium-local@1.3.0
lc doctor
```

npm 渠道把 Playwright 作为普通依赖安装；CLI 从包目录向上解析 `node_modules/playwright`。
`lc bench` 在这条渠道会 spawn 同包的 `benchmark-cli.mjs`。单文件/SEA 渠道没有 Node 可
spawn，改为在进程内调用同一个模块。

### 5.1 源码 checkout（本仓库）

`git clone` 本仓库并 `sh install.sh` 之后，`lc` **不在 PATH**：npm 不会把根包自己的 bin 链接到
`node_modules/.bin`。要跑本仓库的 CLI，用下面两种等价写法（不要假设裸 `lc` 存在）：

```sh
npx lc doctor
npx lc launch about:blank --json
# 等价写法，脚本里更稳定：
npm run -s lc -- doctor
npm run -s lc -- launch about:blank --json
```

最显式的写法是 `node packages/standard-chromium-local/cli.js <cmd>`。裸 `lc` 只属于 pkg / deb /
tarball / npm-global 渠道；源码 checkout 里没有它。

## 5.2 统一命令面板

一个 `lc`（别名 `chromium-local`）就是全部用户入口，不存在第二个安装器/协议入口。所有子命令都
支持 `--help`，`--json` 放在命令前后都行。下表的 `lc <cmd>` 是统一命令面；源码 checkout 里 `lc`
不在 PATH，见 §5.1 改用 `npx lc <cmd>`（或 `npm run -s lc -- <cmd>`）。

| 子命令 | 作用 |
|---|---|
| `lc launch [url]` | 默认无头启动托管 Chromium 并打开 URL；`--headful` 需 `LC_ALLOW_HEADFUL=1`，否则拒绝启动。 |
| `lc bench [flags]` | 转发给 `benchmark-cli.mjs`；支持 `--mode`、`--rounds`、`--vendor`、`--proxy`、`--retry-via`、`--cdp`、`--vm`、`--baseline`、`--egress`、`--headful`（需 `LC_ALLOW_HEADFUL=1`）；默认无头。 |
| `lc doctor` | 只读自检（`--install` 才修复）。 |
| `lc install-browser` | 下载并校验固定 Chromium（r1255 / 159.0.8154.6）。 |
| `lc uninstall` | 列出（`--dry-run`）或删除 lc 自己的路径。 |
| `lc version` | lc / Playwright / Chromium 版本。 |
| `lc agent` | stdin/stdout 上的 NDJSON 机器协议，契约见 [docs/AGENT.md](AGENT.md)。 |
| `lc capabilities` | 与 agent 的 `capabilities` 同一份能力清单（JSON）。 |
| `lc connect --cdp <url>` / `--vm user@host[:port] [--remote-port 9222]` | 接管你启动的 Chrome 或 VM 里的 Chromium。 |
| `lc hello` | 离线首检，等价于 `node scripts/hello.mjs`。 |

**默认无头是硬性要求。** 无人值守的自动化不能弹窗抢桌面焦点、打断机器前的人。`lc launch` /
`lc hello` / `lc bench` 默认都无头，`--headless` 仍然接受（已是默认）。要开窗口必须显式双重确认：
`LC_ALLOW_HEADFUL=1 lc launch https://example.com --headful`；缺少该环境变量时 `--headful` 直接以
非 0 退出并打印这条完整命令，浏览器不会被启动。

`lc agent` 与 `node packages/standard-chromium-local/agent-cli.mjs` 是同一个循环（CLI 挂载后者
导出的 `runAgentCli`），不是两套协议。`lc connect` 只做 attach：`--cdp` 接
`http://host:port` 或 `ws://…/devtools/browser/…`，`--vm` 通过 SSH 本地端口转发连到远端
（默认远端 9222，可用 `--remote-port` 改），打开 URL、打印解析后的 endpoint 后断开，**不会关闭
不是它启动的浏览器**。`lc bench` 复用同一套 `attach.js`，所以 `--cdp` / `--vm` 与 `--proxy` /
`--retry-via` 互斥。VM 场景的隧道语义、三种失败模式（均已对真实 sshd 验证）见
[docs/VM.md](VM.md)。

## 6. 浏览器下载与缓存

### 6.1 为什么不会遇到 `Executable doesn't exist`

`lc launch`、`lc doctor --install`、`lc install-browser` 都会：

1. 通过 Playwright 的 registry 找到**精确 revision**（r1255）的可执行文件；
2. 实际运行 `--version`，要求输出包含 `159.0.8154.6`；
3. 路径里的 revision 与固定值不一致时拒绝“凑合使用”，报
   `Chromium revision mismatch`；
4. 缺失时先探测 `https://cdn.playwright.dev/`，再调用 Playwright 的安装器下载
   chromium + headless shell，下载后重新校验；
5. 校验失败就非 0 退出，并打印修复命令。

默认**首次运行自动下载**，因为这才是开箱即用；下载进度写到 stderr，`--json` 的 stdout
始终是纯 JSON。

### 6.2 控制自动下载

| 方式 | 行为 |
|---|---|
| 默认 / `--yes` / `LC_AUTO_INSTALL=1` | 缺失时自动下载 |
| `--no-install` | 绝不下载；退出 1 并打印 `lc install-browser` |
| `LC_AUTO_INSTALL=0` | 同上，适合受限网络 |
| `lc doctor` | 只读，不下载；加 `--install` 才修复 |

`--no-install` 优先级最高，即使同时给了 `--yes`。

### 6.3 缓存位置

| 平台 | 默认路径 |
|---|---|
| macOS | `~/Library/Caches/ms-playwright/chromium-1255`、`chromium_headless_shell-1255` |
| Linux | `~/.cache/ms-playwright/...` 或 `$XDG_CACHE_HOME/ms-playwright` |
| Windows | `%LOCALAPPDATA%\ms-playwright\...` |

`PLAYWRIGHT_BROWSERS_PATH` 会覆盖它；设为 `0` 表示把浏览器放进包内（Playwright 语义）。
`lc doctor` 的 `browser cache` 行会打印实际路径。

### 6.4 离线/内网安装

在一台能联网、同平台同架构的机器上：

```sh
lc install-browser
tar czf ms-playwright-1255.tar.gz -C "$HOME/Library/Caches" ms-playwright   # macOS
```

把压缩包和目标机器上的 `lc` 一起带走，解压到同位置（或设置 `PLAYWRIGHT_BROWSERS_PATH`
指向解压目录），再执行 `lc doctor`。`lc doctor` 里的 `download host` 行会显示 CDN 是否可达。

## 7. 代理

```sh
lc launch https://example.com --proxy socks5://127.0.0.1:1080
lc launch https://example.com --proxy 'http://user:pass@proxy.local:3128'
lc doctor --proxy http://127.0.0.1:8080
```

环境变量（大小写均可）：

| 变量 | 用途 |
|---|---|
| `HTTPS_PROXY` / `HTTP_PROXY` | 代理 URL；支持 `http://`、`https://`、`socks5://`、`socks5h://` |
| `ALL_PROXY` | 兜底代理 |
| `NO_PROXY` | 直连主机列表（逗号分隔，支持后缀） |

`lc doctor` 会对配置的代理做一次真实 TCP/SOCKS 探测，并显示延迟；失败时给出去掉
`*_PROXY` 或检查凭据的建议。浏览器安装下载同样遵循这些环境变量。

如果浏览器已经由外部启动，基准可以直接挂上去，不再新开浏览器：

```sh
lc bench --cdp http://127.0.0.1:9222 --vendor cloudflare --rounds 1
lc bench --vm me@vm.example:2222 --vendor cloudflare --rounds 1
lc connect --cdp http://127.0.0.1:9222 about:blank      # 只接管并打开一页
lc connect --vm me@vm.example:2222 --remote-port 9222 about:blank
```

`--cdp` / `--vm` 与 `--proxy` / `--retry-via` 互斥：代理由那个外部浏览器决定，lc 无法逐次替换
出口。`--vm` 走 SSH 本地端口转发（默认远端 9222，`--remote-port` 可改），需要本机有 `ssh`；
完整步骤与失败模式见 [docs/VM.md](VM.md)。

## 8. 故障排查

| 真实报错/现象 | 原因 | 修复 |
|---|---|---|
| `Executable doesn't exist at .../chromium-1255/...` | 浏览器未下载或被清理 | `lc install-browser`；再 `lc doctor` |
| `Cannot reach cdn.playwright.dev (...)` | 网络/代理不可达 | 配 `HTTPS_PROXY`；或按 §6.4 离线复制缓存 |
| `Chromium revision mismatch (have rX, want r1255)` | 装错版本的 lc 或 Playwright 被升级 | 重装同一个 `standard-chromium-local@1.3.0`，或 `lc install-browser --force` |
| `Chromium version mismatch (have ..., want 159.0.8154.6)` | 缓存被其他 Playwright 覆盖 | `lc install-browser --force` |
| `Playwright runtime not found (looked for ...)` | 单文件旁边的 `lib/lc` 被删/移动 | 重装发行包；或 `LC_LIB_DIR=/path/to/lib/lc` |
| `ERR_NO_SUPPORTED_PROXIES` | 代理协议/认证 Chromium 不支持 | 用 `http://user:pass@host:port` 或 `socks5://`；不要用 PAC；确认凭据已 URL 编码 |
| `Xvfb is required for headful mode without DISPLAY` | 显式 `--headful`（需 `LC_ALLOW_HEADFUL=1`）且 Linux 无 `DISPLAY` | 默认无头即可；确有需要先 `sudo apt-get install -y xvfb`，再 `LC_ALLOW_HEADFUL=1 lc launch <url> --headful` |
| `error while loading shared libraries: libnss3.so` | 缺 Chromium 共享库 | 安装 §3.1 的依赖清单 |
| `EACCES: permission denied`（安装/卸载） | 前缀不可写 | `./install.sh --prefix="$HOME/.local"`；卸载用 `lc uninstall --dry-run` 先看路径 |
| `EPERM: operation not permitted`（`lc uninstall --yes`） | 文件属于 root | 用当初安装它的权限执行，或手动 `sudo rm` 列出的路径 |
| macOS“无法验证开发者”/“developer cannot be verified” | pkg 未签名/未公证 | 见 §2.4；正式发布走 RELEASE.md 的签名步骤 |
| Windows SmartScreen“未知发布者” | exe 未签名 | 1.3.0 未签名；发布前用 Authenticode |
| `lc: unknown option --x` | 参数拼错 | `lc <command> --help` |
| `command not found: lc` | PATH 未包含安装前缀 | `export PATH="$HOME/.local/bin:$PATH"`，或重开终端 |

自检顺序永远是：`lc doctor` → 看 FAIL 行的 `fix` → 再跑一次。

## 9. 首次运行会写什么

| 路径 | 内容 |
|---|---|
| `~/Library/Caches/ms-playwright`（或平台等价路径） | 固定 Chromium + headless shell |
| `~/Library/Application Support/local-chromium`（或 `$XDG_CONFIG_HOME/local-chromium`、`%APPDATA%\local-chromium`） | 配置目录；命名 profile 在 `profiles/` |
| `/usr/local/bin/lc` + `/usr/local/lib/lc`（pkg） | 二进制与 Playwright 运行时 |

`LC_CONFIG_DIR` 可覆盖配置目录。除浏览器下载外，`lc launch` 不写全局状态。

## 10. 卸载

```sh
lc doctor                 # 先看 install mode / browser cache / config dir 三行
lc uninstall --dry-run    # 精确列出将删除的路径与大小，不删任何东西
lc uninstall --yes        # 只删上面列出的 lc 自有路径
lc uninstall --yes --keep-browser   # 保留浏览器缓存
```

- pkg 渠道：`sudo rm /usr/local/bin/lc`，`sudo rm -rf /usr/local/lib/lc`，并
  `sudo pkgutil --forget com.localchromium.lc`（receipt 名）。`lc uninstall` 会列出这些路径。
- deb 渠道：`sudo dpkg -r lc`。
- npm 渠道：`npm uninstall -g standard-chromium-local`。
- 浏览器缓存按 revision 目录删除，不会碰父目录或其他 Playwright 版本。
