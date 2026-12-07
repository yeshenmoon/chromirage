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

### 从源码一条命令安装（开发机 / AI 代理）

在仓库根目录：

```sh
sh install.sh
node scripts/hello.mjs
```

> 源码 checkout 里 `lc` **不在 PATH**（npm 不会把根包自己的 bin 链接到 `node_modules/.bin`）。
> 需要跑本仓库的 CLI 时，用 `npx lc <cmd>`，等价写法是 `npm run -s lc -- <cmd>`；裸 `lc` 只属于
> pkg / deb / tarball / npm-global 渠道。最显式的写法是
> `node packages/standard-chromium-local/cli.js <cmd>`。

Windows PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
node scripts\hello.mjs
```

安装脚本会自动判断仓库布局（根目录有 `bin`/`workspaces` 就按根 `package.json` 装，否则
`npm --prefix packages/standard-chromium-local install`）、安装与 1.65.1 锁定的 Playwright、用
Playwright 自带的安装器下载对应 Chromium 修订号（尊重 `PLAYWRIGHT_BROWSERS_PATH`），最后跑一次
无头自检。重复执行幂等；`sh install.sh --check` 只检查不修改，`LC_JSON=1` 输出机器可解析 JSON，
`LC_AUTO_INSTALL=0` 禁止下载并给出可复制的手动命令。安装后的第一条命令 `node scripts/hello.mjs`
在无头模式下打开 `about:blank` 并输出 Chromium 路径与版本；源码 checkout 里等价于 `npx lc hello`，
装好 `lc` 的渠道等价于 `lc hello`。
给 AI 的完整安装契约见 [AGENTS.md](AGENTS.md)，人类快速上手见 [docs/QUICKSTART.md](docs/QUICKSTART.md)，
机器可读索引见 [llms.txt](llms.txt)。

## 快速开始

源码 checkout 里 `lc` 不在 PATH：下文命令里的 `lc <cmd>` 一律换成 `npx lc <cmd>`（或
`npm run -s lc -- <cmd>`）；第一条已经写成源码可直接运行的 `npx lc doctor`。pkg / deb / tarball /
npm-global 安装后直接用裸 `lc`。

```sh
npx lc doctor                                        # 源码 checkout 可直接运行；已安装用户可写 lc doctor
lc launch https://example.com                        # 默认无头：打完标题就退出，不弹窗
lc launch https://example.com --json                 # 同上；JSON 里报告 headless/headful/headfulAllowed
lc launch https://example.com --profile-name shop     # 命名 profile，下次继续用
lc launch https://example.com --proxy socks5://127.0.0.1:1080 --region US
lc bench --mode sdk --rounds 1                       # 包一层现有九厂商基准，不重写
lc capabilities --json                               # 能力清单；AI 代理先读它
lc connect --cdp http://127.0.0.1:9222               # 接管已开的 Chrome / VM
lc agent                                             # NDJSON 行协议（stdin/stdout）
lc install-browser                                   # 显式安装/校验固定浏览器
lc uninstall --dry-run                               # 列出二进制、运行时、浏览器缓存、配置，不删除
lc hello                                             # 离线首检（等价于 node scripts/hello.mjs）
lc --help                                            # 全部子命令
lc version --json                                    # 版本与固定 revision
```

`--json` 可放在子命令前或后，doctor / version / launch / install-browser / uninstall / capabilities
都支持。出错时退出码非 0，并打印可直接复制的修复命令。

**默认无头是硬性要求，不是省事。** 无人值守的自动化绝不允许弹出窗口抢走桌面焦点、打断你正在
做的事情。`lc launch`、`lc hello`、`lc bench` 默认都无头；`--headless` 仍然接受（现在就是默认值）。
真要开窗口必须显式双重确认：`LC_ALLOW_HEADFUL=1 lc launch https://example.com --headful`。少了
那个环境变量，`--headful` 会直接失败并打印上面这条完整命令，绝不会悄悄开窗。

## 给 AI 代理的机器协议

机器协议单独成层：JS 的 `createAgentSession()`（`standard-chromium-local/agent`）、Python 的
`create_agent_session()`（`local_chromium.agent`）和 `lc agent` 子命令返回同一套 JSON 形状
（`open`/`snapshot`/`click`/`fill`/`press`/`select`/`text`/`attr`/`eval`/`screenshot`/`settle`/
`capabilities`/`close`），短引用 `e1`…、导航后 `STALE_REF`、默认 headless，一行一个 JSON 对象。
它只服务脚本和模型，不是桌面应用，没有 Electron、托盘或安装向导。`lc capabilities --json` 打印
同一份能力清单。协议表、错误码、平台矩阵见 [docs/AGENT.md](docs/AGENT.md)，可直接复制的模板见
[examples/agents](examples/agents/README.md)。

## 接管已开的浏览器（CDP / VM）

`lc connect --cdp http://127.0.0.1:9222` 接管一个已有 `--remote-debugging-port` 的 Chrome；
`lc connect --vm user@host[:port] [--remote-port 9222]` 通过 SSH 本地端口转发接管 VM 里的
Chromium。凭据、SSH 细节与 `attach.js` 的能力边界见
[JS SDK 说明](packages/standard-chromium-local/README.md)，隧道语义与真实 sshd 的验证记录见
[docs/VM.md](docs/VM.md)。`lc bench` 同样支持 `--cdp` / `--vm`。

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
Linux 服务器上没有显示器时默认就是无头，什么都不用加。确实要有头，先确认你是坐在机器前的人，
再设 `LC_ALLOW_HEADFUL=1` 并显式传 `--headful`；没有 `DISPLAY` 时会自动起 Xvfb（需先
`sudo apt-get install -y xvfb`）。未设置该环境变量时 `--headful` 会被拒绝，不会悄悄弹窗。
容器与 CI 用 `docker/Dockerfile`，镜像构建阶段就执行
`lc install-browser`，失败即构建失败。

## 从源码构建发行物

```sh
npm ci
npm test                 # 38 个测试文件 / 397 个用例；不需要网络，下载器/文件系统/进程都被注入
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

### 实测结果

每个数字都来自实际跑过的测试，条件标在结果旁，原始记录在
[`docs/verification/`](docs/verification/VERIFICATION.md)——失败和通过一并公布。**结果是特定
日期、构建与出口 IP 下的测量，不保证其它出口或以后的日期。**

**12 站 Cloudflare 电池**（ChatGPT、Discord、Product Hunt、Udemy、OpenAI、Notion、Perplexity、
Hugging Face、Twitch、Canva、Binance、Coinbase；`stealth` + `fingerprint` 开启）：

| 出口 | 第 1 轮 | 第 2 轮 | 日期 |
| --- | --- | --- | --- |
| 台湾住宅 | 12/12 | 12/12 | 2026-12-05 |
| 美国住宅（发行构建） | 12/12 | 12/12 | 2026-12-03 – 12-04 |
| 美国住宅（HEAD `d4eb5cd` 复测） | 11/12 | 11/12 | 2026-12-05 |

2026-12-05 在美国出口复测时，Product Hunt 两轮都停在 "Just a moment"（`cf_clearance` 已签发）——
与该出口上更早基线记录的失败签名一致，不是本次构建引入的回归。上表美国 12/12 是 2026-12-03 –
12-04 发行构建的成绩。

**出口 IP 信誉主导保护站点的成绩**——同一套电池换到信誉差的出口会明显变差，原因与浏览器无关。
这就是为什么每条结果都记录出口类型与日期。指纹一致性自检 33/33 断言全一致（断言数随调用模式
变化，两种模式都记录在验证文件里）；Sannysoft 0 失败单元，CreepJS 时区与出口一致。

**已知不通过**：`nopecha` 的 Cloudflare 演示页——`cf_clearance` 会签发，但页面停在
"Performing security verification"（2026-12-04 于 95s 窗口内复测确认）。这是最难档，仍未解决，
即 `bench/blocked-targets.json` 里的 `cf-nopecha`。**别把这 4 个最难档读成整体过盾能力**：它们是
刻意保留的最难样本，12 站电池才是常态站点的成绩。

**当前构建的有界基准（2026-12-07，`direct` 出口）**：按"1 轮 / 单 vendor / headless"的边界跑
Cloudflare 目标，跳过封禁表里的 `cf-nopecha`、`cf-upwork`，2/3 通过——`cf-nowsecure`、
`cf-fanatical` 各 `kind=ok status=200`，`cf-sneakernews` `kind=challenge status=403`。
原始输出在 [`bench/bounded-20261207.json`](packages/standard-chromium-local/bench/bounded-20261207.json)。

> 这 2/3 **不能与上表 12/12 比较**：出口是 `direct` 而非住宅（信誉差距见上），目标集也不同
> （基准的 3 个 CF 目标 vs 12 站电池），且只跑 1 轮。`cf-sneakernews` 是新的意外失败，已记为
> 观察项而**未**写入 `bench/blocked-targets.json`——该表的证据门槛是双出口同跑观察到，本次只有
> `direct` 单次，判定永久封禁为时尚早。

## 为 Muse 云端电脑打包

在源码仓库根目录执行以下命令。构建机需要 Python 3.9 或更高版本，以及 Node.js 22.12 或更高版本和 npm。

```sh
python3 scripts/package-linux.py
```

将生成的 `dist/Muse-Local-Chromium-1.3-Linux.zip` 交给 Muse。让它在自己的 Linux 电脑解压，在解压
目录执行 `bash install.sh`。安装程序按 CPU 架构选择运行时，并用本地页面验证两个浏览器进程能同时
工作、存储互相隔离、一个进程退出后另一个仍能点击，以及工作资料能跨重启恢复。之后可用
`bash doctor.sh` 复测。[Linux 安装说明](linux/LINUX-INSTALL.md) · [Muse 任务示例](linux/README-MUSE.md)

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
