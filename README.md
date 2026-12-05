# Local Chromium 1.2

Local Chromium 让桌面应用和任务脚本启动独立的标准 Chromium 浏览器。临时窗口各自隔离，持久化窗口可以在关闭并重新打开后继续使用同一份工作资料。项目采用微软 Playwright 的公开接口，使用它配套的 Chrome for Testing 159.0.8154.6，无需 CloakBrowser 授权密钥。

1.2 增加面向站点自动化防火墙的可选四层能力：自动化痕迹清除、补丁完整性伪装、按 profile 持久化的指纹生成与挑战页行为引擎，并配一个逐字段自检脚本。全部默认关闭，关闭时行为与 1.1 一致。详见 [JS SDK 说明](packages/standard-chromium-local/README.md) 与 [Linux 反检测一节](linux/README-MUSE.md)。

1.2 另外把检测从"只看 Cloudflare"扩展到九家盾（Cloudflare、DataDome、Akamai、Kasada、PerimeterX/HUMAN、Imperva、AWS WAF、Sucuri、F5 BIG-IP），并带一个可复现的基准来证明哪些站点能自动过、哪些确实过不了。跑 `node benchmark-cli.mjs` 得到快照，`--baseline` 做回归门禁，`--retry-via` 让失败尝试换住宅出口重试一次，过不了的站点连同实测原因记在 `bench/blocked-targets.json`。基准默认 headless，不会弹窗抢焦点。最近一次基线（1 轮，直连 + 住宅出口重试）：32 个站点里 28 个可自动通过（32 次尝试 28 次成功，88%），其余 4 个在直连与住宅出口上都实测失败并记录在案（nopecha、upwork、chewy、zillow）。十家厂商（含 Sucuri 与 F5 BIG-IP）现在每家都有真实在线站点作为证据，不再是只有分类器 + 合成 fixture。默认每站只访问一次（一个页面只访问一次），一次过不了就直接记为 blocked 而不是反复重试；需要稳定性数据时用 `--rounds N` 多跑几轮。站点标签按实测真相重标过：每个目标连开 3 次，用结构证据（请求路径、全局对象、厂商 cookie/响应头）判断，原先 28 个里有 5 个手写标签与观测不一致（asos→akamai、footlocker→kasada、twitch→kasada、imdb→aws-waf、discordstatus→无盾），现在快照里每个目标都记录 `observedVendor`，标签再漂移会以 `vendorDrift` 显式报告而不是悄悄计入错的厂商。Imperva 从 1 个样本扩到 3 个（imperva.com、experian.com、epson.com 均为真实 Incapsula 页面），也修掉了一个把它们误判为 challenge 的标记 bug。

## Install in one command

macOS / Linux，在仓库根目录：

```sh
sh install.sh
node scripts/hello.mjs
```

Windows PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
node scripts\hello.mjs
```

安装脚本会自动判断仓库布局（根目录有 `bin`/`workspaces` 就在根目录装，否则 `npm --prefix packages/standard-chromium-local install`）、安装与 1.65.1 锁定的 Playwright、用 Playwright 自带的安装器下载对应 Chromium 修订号（尊重 `PLAYWRIGHT_BROWSERS_PATH`），最后跑一次无头自检。重复执行是幂等的；`sh install.sh --check` 只检查不修改，`LC_JSON=1` 输出机器可解析的 JSON，`LC_AUTO_INSTALL=0` 禁止下载并给出可复制的手动命令。安装后的第一条命令 `node scripts/hello.mjs` 会在无头模式下打开 `about:blank`，输出 Chromium 路径与版本。给 AI 的完整安装契约见 [AGENTS.md](AGENTS.md)，人类快速上手见 [docs/QUICKSTART.md](docs/QUICKSTART.md)。

给 AI 代理的机器协议单独成层：JS 的 `createAgentSession()`（`standard-chromium-local/agent`）和 Python 的 `create_agent_session()`（`local_chromium.agent`）返回同一套 JSON 形状（`open`/`snapshot`/`click`/`fill`/`press`/`select`/`text`/`attr`/`eval`/`screenshot`/`settle`/`capabilities`/`close`），短引用 `e1`…、导航后 `STALE_REF`、默认 headless。它只服务脚本和模型，不是桌面应用，没有 Electron、托盘或安装向导。协议表、错误码、平台矩阵见 [docs/AGENT.md](docs/AGENT.md)，可直接复制的模板见 [examples/agents](examples/agents/README.md)。

## 为 Muse 云端电脑打包

在源码仓库根目录执行以下命令。构建机需要 Python 3.9 或更高版本，以及 Node.js 22.12 或更高版本和 npm。

```sh
python3 scripts/package-linux.py
```

将生成的 `dist/Muse-Local-Chromium-1.2-Linux.zip` 交给 Muse。让它在自己的 Linux 电脑解压，在解压目录执行 `bash install.sh`。安装程序按 CPU 架构选择运行时，并用本地页面验证两个浏览器进程能同时工作、存储互相隔离、一个进程退出后另一个仍能点击，以及工作资料能跨重启恢复。之后可用 `bash doctor.sh` 复测。[Linux 安装说明](linux/LINUX-INSTALL.md) · [Muse 任务示例](linux/README-MUSE.md)

## macOS、JavaScript 和 Python

| 目录 | 用途 |
|---|---|
| [macos](macos/README.md) | 在 Apple Silicon Mac 上编译 Swift 启动器，装入浏览器并生成可本机使用的应用。 |
| [packages/standard-chromium-local](packages/standard-chromium-local/README.md) | JavaScript SDK，提供 `launch`、`launchContext` 和 `launchPersistentContext`。 |
| [packages/cloakbrowser-compat](packages/cloakbrowser-compat/README.md) | 让使用上述三个入口的 JavaScript 脚本沿用 `cloakbrowser` 导入名称。 |
| [python](python/README.md) | Python 3.10+ SDK，包含同步和异步启动、临时上下文、持久化上下文以及生命周期测试。 |
| [examples](examples/README.md) | 浏览器进程隔离和工作资料恢复示例。 |

JavaScript 锁定 Playwright 1.65.1，Python 锁定 Playwright 1.65.2，两者对应同一 Chromium 修订号 1255。兼容入口覆盖各 SDK 文档列出的常规浏览器功能。可同时运行的实例数量取决于机器资源及运行环境的权限。[Playwright](https://github.com/microsoft/playwright/tree/v1.65.1) · [Playwright Python](https://github.com/microsoft/playwright-python)
