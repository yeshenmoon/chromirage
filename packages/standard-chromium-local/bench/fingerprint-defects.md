# 指纹层缺陷清单（已逐条核实到行号）

记录时间：2026-12-06（缺陷 1 已于同日更正证伪）。状态：**0/4 目标通过**。本清单只收录**已读到代码并核实**的问题，
不含推测。每条附真实版本基准、复现位置、以及判定修复是否生效的可观测信号。

**最终结论：** 3 条真实代码缺陷（缺陷 2、3、4）**均已修复并经实测验证生效**，但实测证明
**它们都不是被盾的原因** —— 修复后仍 403。缺陷 1 已证伪（UA 冻结值本就正确）。
瓶颈在客户端 HTTP 层之外，见文末"当前结论"。

## 本文档的可靠性：三次自我更正（务必先读）

本文件曾三次把**未经实测验证的推断写成结论**，三次都被后续实测推翻。保留全部更正记录，
是为了防止同样的错误再犯。**引用本文件时，只信带实测原文的条目。**

| # | 曾经的结论 | 推翻它的实测 | 错在哪 |
|---|---|---|---|
| 1 | UA 报 `Chrome/159.0.0.0` 是错的版本号 | 原生 Chrome 对照：真 Chrome 就是冻结值 `159.0.0.0` | 凭"版本号格式"常识推断，没做原生对照 |
| 2 | A/B 后"失败模式变了" | `turnstile-verified-no-clearance` 是 `blocked-targets.json` **预存标签** | 把回显的预存数据当成新测量 |
| 3 | PX 遥测发不回 collector，是我们链路的问题 | 时间戳探针：`premature EOF` 发生在 `closing-context` **之后**，尝试期间遥测**全 200** | 从无时间戳的错误条目推断因果 |

**工作准则**：判定指纹/网络真假，必须与真实浏览器原生输出**逐项对照**；
日志无时间戳时**不得**从错误条目推断因果；输出里的标签必须区分**预存**与**新测**。

## 真实版本基准

| 项 | 值 | 出处 |
|---|---|---|
| Chromium 版本 | `159.0.8154.6` | `cli/paths.js:17` |
| Revision | `r1255` | `cli/paths.js` |
| Playwright | `1.65.1` | `cli/paths.js` / 测试断言 |

测试套件对版本号有硬断言（`test/cli-platform.test.mjs:102`、`test/cli-install-and-launch.test.mjs:112`、
`test/cli-doctor.test.mjs:36`），因此版本基准是确定的，不是猜测。

---

## ~~缺陷 1~~ — 已证伪（保留记录，避免重复犯错）

> **2026-12-06 更正。** 本条原断言"UA 报 `Chrome/159.0.0.0` 是错的版本号"——**该断言已被原生实测证伪**。
>
> 事实：Chrome 自 Reduced User-Agent 起**冻结**了 UA 中的品牌版本，真 Chrome 159 在 macOS 上
> 发送的 UA **就是** `Chrome/159.0.0.0`，完整版本 `159.0.8154.6` 只通过 Client Hints 携带。
> 因此本仓库 UA 使用 `159.0.0.0` 是**正确**的，不是缺陷。
>
> 教训：我依据"真 Chrome 版本号是四段式"的常识推断，未做原生对照实测就写成结论。
> 判定指纹真假**必须**与真实浏览器原生输出逐项对照，不能凭格式推断。
>
> - **原位置**：`fingerprint.js:205`（默认参数）、`fingerprint.js:28-30`（UA 模板）
> - **当前判定**：**无缺陷**。UA 冻结为 `Chrome/159.0.0.0` 与真 Chrome 行为一致。

## 缺陷 2 — `uaFullVersion` 被截断为 `major.0.0.0`

- **位置**：`identity.js:33`、`identity.js:45`
- **现状**：
  ```javascript
  const major = (/Chrome\/(\d+)/.exec(String(userAgent || "")) || [null, "159"])[1];
  uaFullVersion: major + ".0.0.0",   // → 159.0.0.0
  ```
- **问题**：只取主版本号再拼 `.0.0.0`。真 Chrome 的 **UA 因冻结而报 `159.0.0.0`**（见已证伪的缺陷 1），
  但 **Client Hints 必须携带完整版本 `159.0.8154.6`**。我们现在两处都是 `159.0.0.0`，
  于是 CH 缺失了它本该有的完整版本 —— 与真 Chrome 行为不一致。
- **正确对照**：UA 冻结值 `159.0.0.0`（正确）↔ `uaFullVersion` 应为 `159.0.8154.6`（当前错为 `159.0.0.0`）。
- **信号**：`navigator.userAgentData.getHighEntropyValues(['uaFullVersion'])` 应等于 `159.0.8154.6`。

## 缺陷 3 — GREASE 品牌为字面量

- **位置**：`identity.js:35-38`
- **现状**：
  ```javascript
  brands: [
    ["Chromium", major],
    ["Google Chrome", major],
    ["Not_A Brand", "99"],      // ← 字面量
  ],
  ```
- **问题**：`"Not_A Brand"` 是 UA-CH 规范 GREASE 机制文档中的**示例值**。自动化工具照抄示例，
  真 Chrome 发的是**按版本播种的生成式令牌**（形如 `Not;A=Brand`），且品牌顺序随版本变化。
  边缘节点比对示例字面量即可判定为自动化。
- **信号**：真 Chrome 159 的 `brands` 顺序与第三个品牌串应与本实现不同。

## 缺陷 4 — `fullVersionList` 从未设置

- **位置**：**缺失**（全仓库无设置点）
- **现状**：`fullVersionList` 仅出现在测量脚本 `bench/cf-probe.mjs:35`（读取侧），
  无任何代码写入它。
- **问题**：真 Chrome 的高熵 CH 包含 `fullVersionList`。缺失即为不一致信号。
- **信号**：`getHighEntropyValues(['fullVersionList'])` 返回空/undefined，而真 Chrome 有值。

---

## 与运行时证据的对应关系

Cloudflare（`cf-nopecha`、`cf-upwork`）现象：挑战各阶段 HTTP 200，签发两枚 `cf_clearance`
（1632 与 443 字节），随后的**源站文档请求立刻 403 + 全新 Ray ID + `cf-mitigated: challenge`**。

解释：挑战流程按浏览器**声称**的指纹走完并签发 clearance；随后的文档请求暴露 Client Hints
层不完整/不真实（`uaFullVersion` 被截断、GREASE 品牌为示例字面量、`fullVersionList` 缺失），
边缘节点交叉校验不通过，作废 clearance 并重新发起挑战。行为与上述三条有效缺陷吻合。
注意：UA 冻结为 `159.0.0.0` 本身**不是**问题（真 Chrome 即如此），问题集中在 CH 层。

已排除：出口 IP 漂移（实测稳定 `66.90.98.34`）；交互层缺陷（px-zillow 的点击目标问题已修复，
且 CF 目标不依赖长按交互）。

## 尚未证实的部分（不得当作结论）

- 上述三条有效缺陷**是否足以**翻转 403 → 200 —— **已实测证明【不足以】**，见下节。
- PerimeterX（`px-zillow`）：交互层已修好（`div#px-captcha` 命中、16.9s 含 30 次微移、
  collector POST 全 200），但 `_px3` 仍冻结在 631 字符。**曾怀疑**是 AS30058 机房 IP 信誉 ——
  2026-12-06 已用住宅出口复测，px-zillow **仍** 403 `Access to this page has been denied`，
  故 IP 信誉**不是**充分原因。剩余最可能原因：本地代理切断了 `px-cloud.net` 遥测隧道
  （见"当前唯一未排除的方向"），或 PX 的设备画像判定本身不放行。
- Kasada（`ks-chewy`）：`reporting.cdndex.io:443` TLS 握手直连与走代理均 `SSL_ERROR_SYSCALL`
  瞬间复位，`x-kpsdk-cd` 无法生成。属 TLS/网络层封锁，客户端侧可动空间未测。

## 已证伪的假设（2026-12-06 实测，按原文记录）

以下均为原生实测**推翻**，非推断。修复本身真实生效，只是不构成通行证。

### 证伪 A — 指纹不一致是拒绝原因

修复后实测原文：*"Wire and JS now agree completely."*
即 `navigator.userAgentData` 与请求头面已**完全自洽**（含缺陷 2/3/4 修复，及子资源请求头覆盖）。

结果：*"The post-clearance request now carries fully consistent hints — yet still 403 + fresh Ray ID."*

**判定：指纹不一致不是充分原因。** 客户端 HTTP 指纹面修好不产生 200。

### 证伪 B — `cf_clearance` 未回传

实测原文（*"Decisive evidence"*）：*"the post-clearance request DOES send `cf_clearance`
(plus `cf_chl_rc_ni=1`) and a now fully self-consistent CH surface — yet the edge still answers
`403 + cf-mitigated: challenge` with a fresh Ray ID."*

**判定：cookie 确实回传了。** 不存在作用域/`SameSite`/发送缺失问题。

### 附带修复的两个真实根因（已修复，保留作为一致性资产）

| 症状 | 根因 | 修复 |
|---|---|---|
| 子资源请求头指纹面乱码 | CDP session detach 还原 Chromium network-agent 覆盖 | 保持 CDP session 存活 |
| `accept-language` 重复 q 值 | 传入已带 q 值的列表，Chromium 二次序列化 | 传纯标签列表，由 Chromium 序列化 |

（重复 q 值本身即强自动化信号，修复有价值；但如上所述，不足以翻转 403。）

## 当前结论：客户端 HTTP 层与出口信誉**均已排除**

### 证伪 C — 出口 IP / ASN 信誉（2026-12-06 控制变量实测）

**实验设计**：同一浏览器、同一已修好的指纹面、同一目标、同一交互，**只变出口**。
工具：Surge 临时规则（`surge-cli rule temp add "DOMAIN-SUFFIX,<domain>,专属纯净静态住宅节点"`），
事后 `rule temp flush` 还原，已用 `rule match` 确认还原。

**出口确证为真实不同位置**（`surge-cli http probe` 实测 cf-ray 后缀）：

| 策略 | cf-ray | 出口 | 性质 |
|---|---|---|---|
| `🇸🇬新加坡高速01\|BGP\|CTCUCM` | `-SIN` | `66.90.98.34` AS30058 FDCservers.net | 机房 |
| `专属纯净静态住宅节点` | `-EWR` | 美东 | 住宅 |

**结果**：住宅出口下四个目标**依然 0/4，`kind=challenge`**。

**历史记录交叉印证**（`bench/blocked-targets.json`）：SIN direct / EWR on 17001 / HKG on 17023
三个出口**全部** 403 + `cf-mitigated: challenge`。

**判定：出口信誉不是（唯一）瓶颈。换出口无法翻转这四个目标。**

### 路由事实（留档）

四个目标当前**全部**命中同一条路由：

```
Matched rule: FINAL,总选择,dns-failed   (ClashVerge.conf:1465)
Policy: 🇸🇬新加坡高速01|BGP|CTCUCM
```

### ~~当前唯一未排除的方向：本地代理隧道被切断~~ —— 已证伪（2026-12-06 时间戳探针实测）

> **更正。** 原结论"PX 遥测发不回 collector，所以永远放不了行，这是我们链路的问题"——**已证伪**。
>
> 时间戳探针实测原文：*"`premature EOF` burst happens **after `closing-context`** (30416ms) —
> they are teardown artifacts — while **every telemetry request during the attempt returned 200**
> (`collector-pxhyx10rg3` POSTs included). `_px3` stayed 631 throughout."*
>
> 即：那些 `premature EOF` 出现在**上下文已关闭之后**，是**收尾噪音**，不是中途丢失。
> 尝试过程中的**每一条遥测请求都返回了 200**（含 collector POST）。
>
> **教训（第三次同类错误）**：我把日志里的 `premature EOF` 当成了"遥测丢失"，没确认它发生在
> 任务的哪个阶段就下了结论。**日志没有时间戳时，不能从错误条目推断因果。**

**唯一仍然成立的网络层事实**（Kasada，且与 PX 不同源）：

时间戳探针实测：`reporting.cdndex.io` **在 3773ms 就断、0 字节、Chromium 报 `ERR_CONNECTION_CLOSED`**，
与"三条路径都在 ClientHello 之前 FIN"一致。这是**任务中途**的真实掉线，不是收尾噪音。

**判定：`ks-chewy` 是网络层直接拒绝，客户端侧无法修复，应按止损处理。**

## 修复判定标准（已应用，结果：未通过）

修复后对 `cf-nopecha` / `cf-upwork` 定向复跑（`--only cf-nopecha,cf-upwork`），
**只有满足以下全部**才算翻转成功：

1. 挑战后的源站文档请求返回 **200**（不是 403）；
2. 响应头中 **不再出现** `cf-mitigated: challenge`；
3. 不再生成全新的 Ray ID 作为挑战标记；
4. `npm test` 仍守住基线 **442 pass / 1 skip / 0 fail**。

任何一条不满足，视为未通过，不得对外声称目标已过。

---

### 判定结果（2026-12-06）

| 判据 | 结果 |
|---|---|
| 1. 源站文档请求 200 | **不满足** —— 仍 403 |
| 2. 无 `cf-mitigated: challenge` | **不满足** —— 仍在 |
| 3. 无新 Ray ID 挑战标记 | **不满足** —— 仍生成 |
| 4. 测试基线 | **部分满足** —— Node `443/442 pass/0 fail/1 skip` 守住；Python `193 pass/3 failed/2 skipped`，3 个失败经干净 HEAD（`adabb62`）复现为**既有问题**，非本次引入 |

**结论：判定未通过。** 4 条判据中 3 条明确不满足。

> **附带发现（既有问题，非本次引入）**：Python 侧 `test_contexts.py::AsyncContexts::test_persistent_concurrent_close_only_releases_driver_once`、
> `test_lifecycle.py::SyncLifecycle::test_shared_driver_and_out_of_order_close`、
> `test_lifecycle.py::AsyncLifecycle::test_parallel_close_releases_driver_once` 共 3 条失败。
> 已在干净 HEAD（`adabb62`）的临时 worktree 上复现**同样 3 条失败**，确认为既有问题。
> 失败点：断言期望的 `launch(...)` 调用签名与实际不符（实际含 `channel='chromium'` 与 `proxy` 参数）。
> 与本次改动无关（本次 Python 改动仅 `_page_scripts/`，这些测试不引用它）。
> 另：`test_shield_wait.py` / `test_shields.py` 为 pytest 风格，需 `pytest`（已在 `python/.venv` 补装 9.2.0）。
>
> **2026-12-07 更正**：上述 3 条已修复（提交 `626ad1f`）。真因不是代码错，而是断言早于 SDK 的
> 本地遥测代理注入特性——每次 launch 都带 `proxy={'server': 'http://127.0.0.1:<临时端口>',
> 'bypass': 'localhost,127.0.0.1,::1'}`，断言比对的是不含 `proxy` 的调用签名。已改为显式期望该参数
> （`proxy=ANY`，另对 call-list 断言检查 bypass 列表与环回 server）。Python 现为 `197 passed / 2 skipped`。

目标 `cf-nopecha` / `cf-upwork` **未通过**。指纹层修复已实测生效（请求头与 JS 面完全自洽、
`cf_clearance` 确认回传），但**不构成通行证**。根因不在客户端 HTTP 层，见"当前结论"节。

## 观察项：2026-12-07 有界基准，`cf-sneakernews` 意外失败（**不足以判定永久封禁**）

按硬规则 3 的有界形式跑了一次基准：`--mode sdk --rounds 1 --vendor cloudflare
--only cf-nowsecure,cf-sneakernews,cf-fanatical`，headless（默认），耗时 76 s。
按硬规则 2 **跳过** `cf-nopecha` / `cf-upwork`（已在 `blocked-targets.json`，不重试）。

| 目标 | 结果 | kind | status | 标题 |
|---|---|---|---|---|
| `cf-nowsecure` | **1/1 PASS** | `ok` | 200 | nowsecure.nl |
| `cf-sneakernews` | 0/1 fail | `challenge` | 403 | Just a moment... |
| `cf-fanatical` | **1/1 PASS** | `ok` | 200 | Fanatical \| Buy PC Games, Steam Keys, Game Bundles |

合计 2/3（67%）。原始输出存档于 [`bench/bounded-20261207.json`](bounded-20261207.json)
（含 `egress`、`targets`、`totals`、`vendors` 各字段）。

### 为什么这只是观察项，不是永久封禁

`blocked-targets.json` 的证据要求是每个条目都在**两个出口上同一次跑里观察到**（`egressChecked:
"direct+residential"`）。本次**只有 `direct` 单次**，不满足该门槛，因此**不动封禁表**。

且本次 `egress` 全程为 `direct`，不是住宅出口。`docs/verification/VERIFICATION.md` 明确写过
"results vary by exit reputation"，README 里的 12/12 是住宅出口成绩——**67% 是悲观下限，
不能与 12/12 直接比较**。

**若要判定**：需要在住宅出口上补跑一次（`--proxy <住宅代理>`）再看。按硬规则 2 不得自行重试。

### 遥测隧道 EOF 不是失败原因

日志里 `static.cloudflareinsights.com:443` 与 `bam.nr-data.net:443` 报
`premature EOF`，是 Cloudflare Insights / New Relic 的遥测隧道在 teardown 期被关（与本文档
"已证伪"节 C 的时间戳探针结论一致）。两个 PASS 的目标同样打了这些日志，**与通过与否无关**。
