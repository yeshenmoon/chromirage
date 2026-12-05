# 在虚拟机里接管 Chromium（SSH 隧道 + CDP）

`lc connect --vm user@host[:port]` 让 lc 驱动**跑在另一台机器/虚拟机里的浏览器**：本机只开一个
SSH 本地端口转发，CDP 流量走隧道，不要求远端把调试端口暴露到网络。

本文记录一条**已经用真实 sshd 跑通**的端到端步骤，以及三种失败模式的确切报错。验证环境：

- macOS 27.2.1（Darwin 27.2.0），OpenSSH 10.5p1；
- 非 root 用户启动的 `/usr/sbin/sshd`，监听 `127.0.0.1:<高位端口>`，`UsePAM no` + 公钥认证到同一账号；
- 真实无头 Chrome for Testing 159.0.8154.6（`--headless=new` + `--remote-debugging-port`）；
- `connectViaSsh()`（`packages/standard-chromium-local/attach.js`）与 `lc connect --vm` 两条入口都实际跑过。

> 状态：**已对真实 sshd 验证**（2026-12-05）。仍未验证的范围见文末“边界”。

## 1. 在虚拟机里启动带调试端口的 Chrome

Chrome 的 DevTools 端点默认只监听 loopback，这正是 SSH 转发能接上的原因：

```sh
# 虚拟机内部执行；9222 是惯例端口，也可以换成任意高位端口
google-chrome --headless=new \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --user-data-dir=/tmp/lc-vm-profile \
  --no-first-run --no-default-browser-check

# 在虚拟机内部自检：必须返回 webSocketDebuggerUrl
curl -s http://127.0.0.1:9222/json/version
```

`--remote-debugging-address=127.0.0.1` 很关键：不要把 9222 暴露到 `0.0.0.0`，隧道已经够用。

## 2. 隧道语义：`ssh -N -L`

lc 实际执行的就是下面这条命令（参数顺序固定，便于诊断）：

```sh
ssh -N \
  -L <localPort>:127.0.0.1:<remotePort> \
  -p <sshPort> \
  -o ExitOnForwardFailure=yes \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=accept-new \
  -o ConnectTimeout=<timeout/1000> \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=3 \
  [-i <identityFile> -o IdentitiesOnly=yes] \
  <user>@<host>
```

逐项含义：

| 片段 | 作用 |
|---|---|
| `-N` | 不执行远端命令，只做转发。 |
| `-L localPort:127.0.0.1:remotePort` | 本机 `127.0.0.1:localPort` 的每条连接，由 ssh 在**远端**连到 `127.0.0.1:remotePort`。`localPort` 默认动态挑一个空闲端口，从不硬编码 9222。 |
| `ExitOnForwardFailure=yes` | 本地端口被占用时立刻退出，而不是静默地不转发。 |
| `BatchMode=yes` | 禁止任何交互提示（密码、口令、host key 询问）。 |
| `StrictHostKeyChecking=accept-new` | 首次连接采用 TOFU（信任并写入 `known_hosts`），之后仍拒绝变化的 host key。没有它，`BatchMode` + 全新主机会直接 `Host key verification failed`，这是本功能此前不可用的真实原因。 |
| `ConnectTimeout` / `ServerAlive*` | 连接与半死连接的上限，避免 readiness 阶段无限等待。 |
| `-i … -o IdentitiesOnly=yes` | 只在显式传 `identityFile` 时出现；避免 agent 里的其它 key 干扰认证顺序。 |

隧道建立后，lc 轮询 `http://127.0.0.1:<localPort>/json/version`，拿到
`webSocketDebuggerUrl` 后用 `chromium.connectOverCDP()` 挂上，返回的对象：

- `transport === "ssh-cdp"`；
- `tunnel === { pid, host, user, port, localPort, remotePort }`；
- `close()` 先断开 CDP，再结束 ssh 子进程；**不会关闭远端浏览器**（attach 模式只断开）。

## 3. 用户入口

CLI（远端调试端口不是 9222 时加 `--remote-port`）：

```sh
lc connect --vm me@vm.example:2222 --remote-port 9222 https://example.com
lc connect --vm me@vm.example:2222 --json about:blank
```

CLI 没有 `--identity-file`；它复用系统 `ssh`，所以用 ssh-agent 或 `~/.ssh/config` 提供身份：

```sh
eval "$(ssh-agent -s)" && ssh-add ~/.ssh/id_ed25519
lc connect --vm me@vm.example:2222 about:blank
```

JS SDK（可显式给 key）：

```js
import { connectViaSsh } from "standard-chromium-local/attach.js";

const context = await connectViaSsh({
  host: "vm.example",
  user: "me",
  port: 2222,
  remotePort: 9222,
  identityFile: `${process.env.HOME}/.ssh/id_ed25519`,
});
try {
  await (await context.newPage()).goto("https://example.com");
} finally {
  await context.close(); // 断开 CDP + 结束 ssh，浏览器继续运行
}
```

## 4. 三种失败模式（真实 sshd 实测）

三条路径都会在返回错误前回收 ssh 子进程；`ps -p <tunnel.pid>` 为空。日志里的 host/端口都来自参数。

**a) 私钥不对 / 不在 `authorized_keys`**

```text
ssh authentication failed for me@127.0.0.1 (port 65093): me@127.0.0.1: Permission denied (publickey).
```

**b) 远端端口没有浏览器监听**

隧道本身能建立，readiness 轮询失败（错误里同时包含远端 `host:remotePort` 与本机隧道端口）：

```text
remote browser at 127.0.0.1:52514 through the SSH tunnel on 127.0.0.1:52515 (readiness path /json/version)
did not answer http://127.0.0.1:52515/json/version within 2500ms: fetch failed — channel 2: open failed:
connect failed: Connection refused
```

**c) 会话期间 sshd 消失**（VM 关机 / sshd 被杀）

```text
ssh exited (255) before the tunnel to me@127.0.0.1 (port 65093) was ready (local port 50564):
channel 2: open failed: connect failed: Connection refused; Read from remote host 127.0.0.1:
Connection reset by peer; client_loop: send disconnect: Broken pipe
```

如果隧道已经建立、之后 sshd 才消失，下一次页面操作会报
`page.goto: Target page, context or browser has been closed`；随后 `context.close()` 仍会回收 ssh，
远端浏览器不受影响。

## 5. 验证方法（可复现的最小 sshd）

不需要 sudo，也不打开系统“远程登录”。在 macOS 上非 root 可以直接把 sshd 跑在高位端口：

```sh
TMP=$(mktemp -d /tmp/lc-vm-sshd-XXXXXX)
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
ssh-keygen -q -t ed25519 -N '' -f "$TMP/host_ed25519"
ssh-keygen -q -t ed25519 -N '' -f "$TMP/client_ed25519"
cp "$TMP/client_ed25519.pub" "$TMP/authorized_keys"

cat > "$TMP/sshd_config" <<EOF
Port $PORT
ListenAddress 127.0.0.1
HostKey $TMP/host_ed25519
PidFile $TMP/sshd.pid
AuthorizedKeysFile $TMP/authorized_keys
UsePAM no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
StrictModes no
LogLevel VERBOSE
AllowTcpForwarding yes
EOF

/usr/sbin/sshd -f "$TMP/sshd_config" -D -e
```

然后用 `connectViaSsh({ host: "127.0.0.1", user: "$(id -un)", port: PORT,
remotePort: <Chrome 调试端口>, identityFile: "$TMP/client_ed25519" })`。

注意：只 `kill` sshd 的**监听进程**不会结束已建立的会话（每个连接是独立的 sshd 子进程），
要模拟 VM 消失需要同时结束会话子进程；验证脚本就是这么做的。

## 6. 边界：这次验证了什么、没验证什么

**已验证**

- 真实 OpenSSH 服务端（10.5p1）上的非 root 高位端口 sshd、公钥认证；
- 真实 `ssh -N -L` 隧道把 CDP 带到真实无头 Chrome；
- `newPage()` + `data:` URL 页面加载；
- `close()` 后 ssh 子进程被回收、隧道本地端口关闭、浏览器仍存活；
- 认证失败、远端端口未监听、sshd 中途消失三条失败路径的错误分类与进程回收；
- CLI `lc connect --vm … --remote-port …` 与 SDK 两条入口。

**仍未验证**

- 真正跨网络/跨主机的 SSH（本次服务端与客户端都在同一台 macOS，只走 loopback）；
- 带口令的私钥（`BatchMode=yes` 下必须由 agent 解锁）、硬件 key、证书认证；
- jump host / `ProxyJump`、`~/.ssh/config` 里的 `Host` 别名与 `Match`；
- host key **变化**时的拒绝路径（代码与单测覆盖，本次未构造变更的 host key）；
- Linux/Windows 虚拟机、真实 GUI Chrome（本次全部 headless）、非 loopback 的
  `--remote-debugging-address`；
- sshd 以 systemd/launchd 托管、`UsePAM yes` 的发行版默认配置。
