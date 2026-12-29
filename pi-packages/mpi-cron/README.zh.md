# mpi-cron

[English](README.md)

`/cron` 和 `/loop` 共用一个管理浮层和底部挂件。持久化任务写入 `<cwd>/.pi/cron/jobs.json`，归创建它的 tab 会话（`createdBy`）所有，恢复会话后继续调度。无归属任务（subagent 创建或历史遗留）对所有交互 tab 可见。


## 入口

| 入口 | 用途 |
|---|---|
| `cron` 工具 | agent 为当前 tab 创建、列出、更新、删除、启用/停用、立即触发与清理任务（含无归属任务）。 |
| `/cron` | 当前 tab 的任务管理浮层（含无归属任务）：可过滤的任务列表（调度、执行次数/上限、距上次执行时间）、支持实时预览未来 3 次触发时刻及可选 `maxRuns`/`expiresAt` 的创建与就地编辑向导、含提示词/失败原因/最近执行记录的任务详情，以及暂停/恢复、立即触发、删除与清理。 |
| `/cron stop <id\|name>` | 直接按 id 或名称删除当前 tab 的任务，无需打开浮层。Tab 补全列出当前 tab 的任务。 |
| Widget | `belowEditor` 常驻组件，显示本 tab 自己创建的任务与 subagent 创建的任务的状态、调度、距下次触发时间与执行次数。鼠标悬停高亮任务行，点击直接打开 `/cron` 并定位到该任务详情，点击 `… N more` 打开完整列表。没有可显示的任务时隐藏。 |
| 会话标记 | 每次执行结束都会向收到该提示词的 session 追加一条 `scheduled_prompt` 记录，其中包含本次执行结果。 |

widget 与列表共用同一组状态符：`~` 运行中、`!` 上次执行失败、`*` 已启用、`x` 已暂停。

## 临时循环：/loop

`/loop 5m --max-runs 3 /review` 立即执行一次，再每隔 5 分钟执行一次，总共 3 次。默认间隔为 `10m`，最短 `10s`，支持小数和 `s`、`m`、`h`、`d`。循环默认采用 `defer`，7 天后过期，关闭 tab 即删除。任务只保存在内存中，不写入 `jobs.json`。

不带参数的 `/loop` 和 `/cron` 打开同一个列表。挂件和管理页共用当前 tab 的短编号。循环优先使用原编号，其他任务的显示编号如有冲突会自动调整。`/loop` 子命令和补全只匹配当前 tab 的循环，可用编号或名称。`/cron stop` 请用任务名称或 UUID。提示词可以跨行。

```text
/loop help | --help | -h
/loop [interval] [--max-runs N] [--] <prompt>
/loop interval <id|name> <interval>
/loop prompt <id|name> <prompt>
/loop max-runs <id|name> <N|unlimited>
/loop stop <id|name>
```

只有成功创建循环才会发出 `mpi:prompt-history:record`，载荷为 `{ text: "/loop <args>" }`。管理命令和无效输入不记入提示词历史。

### 循环次数上限

```bash
/loop 2h --max-runs 3 check deploy status
/loop --max-runs 3 check deploy status
/loop max-runs 1 5
/loop max-runs 1 unlimited
```

`--max-runs N` 在创建时设置总次数，放在 Prompt 之前；时间间隔可放在其前或其后，因此 `30m --max-runs 3 x` 与 `--max-runs 3 30m x` 等价。省略该参数时不限次数。`N` 必须是十进制正安全整数，最大为 `9007199254740991`。缺少参数值、非法次数或 Prompt 之前重复指定参数，均报 `Error:`，不创建任务。

创建时立即执行的第一轮，以及后续定时或延后投递的轮次，均计入总次数。达到上限后移除任务并清理定时器。跳过的定时触发和手动按 `f` 执行不改变计数。上限为 `1` 时只投递创建时的第一轮。

`/loop max-runs <id|name> <N|unlimited>` 修改已有任务的总次数，不是剩余次数。修改保留已执行次数、时间间隔、下次执行时间和等待状态，不触发执行。设置值低于已执行次数时报 `Error:`；等于已执行次数时立即停止任务并丢弃等待中的投递。`unlimited` 取消次数限制；现有自动过期和冲突规则仍然适用。

详情页使用同一套校验：运行 `/loop`，选择任务，按 `Enter` 后按 `c`。输入总次数，留空则取消限制。命令与界面修改同一个上限，例如 `1/3` 表示已执行 1 次，上限 3 次。

参数仅在 Prompt 开始之前解析；`check --max-runs 3` 保持为原始 Prompt 文本。使用 `--` 可让其后全部内容保持原样，包括末尾的 `every` 子句：

```bash
/loop 2h -- --max-runs 3
/loop --max-runs 3 -- check every 2h
```

未使用 `--` 时，省略开头时间间隔的形式支持末尾时间子句，例如 `/loop --max-runs 3 check every 2 hours`。紧随 `--max-runs N` 之后的间隔，或明确指定的开头时间间隔，优先于末尾子句。

## 调度格式

时间均为本地时间；5 字段表达式表示秒为 0。

| 形式 | 示例 | 说明 |
|---|---|---|
| Cron 5 字段 | `0 9 * * *`、`*/15 * * * *`、`0 9-17 * * MON-FRI` | 支持 `*`、`n`、`n-m`、`n-m/s`、`*/s`、逗号列表、月份与星期名称。日与星期同时受限时按 cron 惯例取“或”。 |
| Cron 6 字段 | `0 */5 * * * *`、`*/10 * * * * *` | 首位为秒字段。 |
| 间隔 | `5m`、`every 2h`、`90s` | 默认对齐到 epoch 网格：触发时刻是间隔的整数倍，因此重启或其他 tab 不会让触发时间漂移。 |
| 相对时间 | `+30s`、`+5m`、`+2h`、`+1d` | 只触发一次，之后自动停用。 |
| ISO 时间戳 | `2026-09-23T09:00:00Z`、`2026-09-23 09:00` | 未带时区按本地时间处理。只触发一次，之后自动停用。 |

## 持久化任务的归属与认领

```text
tab A ─┐
tab B ─┼─► 按 cwd 隔离的 hub（每个工作目录一个）─► 仅调度存活 tab 的任务
child ─┘         │
                 ▼  触发
     <cwd>/.pi/cron/jobs.json   在独占锁下 claim(id, token)
                 │
        赢家 ────┴──── 输家：token 已写入，跳过本次执行
```

- 存储在 `<cwd>/.pi/cron/jobs.json`，通过 `<jobs.json>.lock` 旁路锁与原子 rename 写入，因此并发 tab 与同目录的其他 `mpi` 进程不会交错读改写。
- 触发时用 token（定时器触发即为计划的触发时刻）认领任务。hub 在投递提示词之前写入认领，因此第二个 tab 或第二个进程会看到 token 并跳过本次执行。当存储中的 `nextRun` 已经越过本次要触发的 tick 时，认领同样会被拒绝，因此对已在其他进程执行过的 tick，过期的计划不会重复投递。
- 崩溃遗留的认领在 30 分钟后可被重新认领；在此之前任务保持已认领状态。因此崩溃只会推迟一次执行，而不会丢弃它。
- 即使当前没有任何存活 session，执行结果仍会写入存储，调度继续推进。

## 投递

- 提示词以 `expandPromptTemplates` 注入，因此任务内容可以包含 `/command`、`$skill` 或 prompt template，与手动输入一致。
- `whenBusy`：`followUp` 排队，`skip` 跳过本次，`defer` 将多次触发合并为一次，显示 `waiting`。中断时不立即重启，等下次正常的 `agent_settled` 或空闲时的定时触发再投递。
- 属于某个 tab 会话的任务严格只投递给创建它的 tab；当该 tab 关闭或删除时，持久化任务在存储中保持静默，不会串到其他无关 tab，待该会话恢复时再自动继续调度。无归属任务（subagent 创建或历史任务）投给第一个交互 tab。subagent 的 session 不是投递目标，因为它不注册。
- 持久化任务每次只投递到一个 session：先由存储认领取胜出进程，再由该进程按上述规则选目标。

## Subagent 会话

`pi-subagents` 以 `<type>#<8 个字符>` 命名子会话。此类 session 可以创建和读取任务，任务写入父目录的存储并显示在交互 tab 的 widget 中，但它不持有 timer，也不持有 widget。

## 工具动作

Agent 使用 `cron` 处理用户要求的提醒、未来执行和周期检查，无需用户点名工具。缺少执行时刻或监控间隔时先确认；需要立即完成的工作直接执行，不创建用户未要求的后续任务。

| 动作 | 必填参数 | 说明 |
|---|---|---|
| `add` | `schedule`、`prompt` | 可选 `name`、`description`、停止条件（`expiresAt` 支持 `+2h`/`+1d`/ISO 时间戳、`maxRuns` 正整数）及 Smart Gate 参数（`gateCmd`、`gateWhen`、`gateTimeoutMs`、`gateInjectOutput`）。在被触发执行的提示词内部会被拒绝，避免任务自行串联成链。 |
| `list` | 无 | 汇总当前 tab 的任务（含无归属任务），包含 `maxRuns`、`expiresAt` 与 `lastError`。 |
| `update` | `jobId` | 可改 `name`、`description`、`prompt`、`schedule`、`enabled`、`expiresAt`（传 `""` 清除）、`maxRuns`（传 `0` 清除）、`gateCmd`（传 `""` 清除门控）、`gateWhen`、`gateTimeoutMs`、`gateInjectOutput`。 |
| `remove` | `jobId` | 删除任务。 |
| `enable` / `disable` | `jobId` | 恢复或暂停，不删除。 |
| `fire` | `jobId` | 立即执行；仍然走认领并执行已配置的门控，因此手动触发不会与待执行的一次重复。 |
| `cleanup` | 无 | 清理当前 tab 可见的已暂停任务，不包括用 `/loop` 创建的循环。 |

`add` 可设 `ephemeral: true`（只存内存）和 `runImmediately: true`（立即首跑），两者默认为 `false`。`add` 和 `update` 都可设置 `whenBusy`（默认 `followUp`）和 `intervalAnchor`（默认 `aligned`）。例如 12:03 创建间隔为 `5m` 的任务，`aligned` 下次在 12:05 触发，`relative` 在 12:08 触发。`/loop` 使用 `relative`。

## 停止条件与执行记录

- `maxRuns`：周期任务完成指定次数投递后自动停止并清理（Smart Gate 未命中跳过不计入次数）；工具输出、widget 与 `/cron` 均以 `已执行/上限` 显示。
- `expiresAt`：下次计划触发时刻超过该截止时间后自动停止（支持 `+30m`、`+2h`、`+1d` 或 ISO 时间戳）。
- `lastError` 与 `runHistory`：投递失败或门控报错时把具体原因写入 `lastError`（下次成功执行后清空），并保留最近 10 条执行记录（`ok`/`error`，按最新在前排列），在 `cron list` 和 `/cron` 详情页展示。

## Smart Gate 前置门控

为轮询任务挂载轻量 Shell 探针，仅在条件命中时唤醒 agent，未命中时零 token 消耗且不在对话中写入 `scheduled_prompt` 刷屏：

- `gateCmd`：在原子认领后、投递提示词前于工作目录执行的前置命令。
- `gateWhen`：
  - `exit_zero`（默认）：退出码为 `0` 时触发，非 `0` 静默跳过。
  - `exit_nonzero`：退出码非 `0` 时触发（适合健康检查），为 `0` 静默跳过。
  - `changed`：对 `exitCode + stdout + stderr` 做 SHA-256 哈希；首次触发静默记录基线哈希，后续仅在哈希变化时唤醒。
- `gateTimeoutMs`：探针超时毫秒数（`100`–`60000`，默认 `10000`）；超时会按进程组清理并记为 `error`，不唤醒 agent 也不覆盖 `lastGateHash`。
- `gateInjectOutput`：默认 `true`，将截断后的探针输出（上限 4 KB）追加到 `prompt` 尾部，保留开头的 `/command` 或 `$skill` 展开。

`jobId` 接受精确 id、唯一名称或唯一 id 前缀。调度已耗尽的任务（一次性任务已执行，或 cron 表达式再也不会命中）会自动停用，而不是无限触发。

每个动作都会同时返回 `details` 和 `structuredContent`，并声明对应的 `outputSchema`。因此 codemode 和嵌套工具调用方可以直接读取任务对象，模型看到的 `content` 仍保留可读摘要。未知 `jobId` 等业务错误也会携带结构化详情。

## 浮层按键

| 按键 | 行为 |
|---|---|
| `↑` `↓`、`j` `k` | 移动选中项 |
| `h` / `l` | 切换全部、启用、暂停、失败视图。上次执行失败的任务即使已暂停，也会出现在失败视图中。 |
| `Enter` | 打开任务详情，查看元信息、`lastError`、最近执行记录，并用 `↑`/`↓`、`j`/`k`、`Ctrl+D`/`Ctrl+U`、`g`/`G` 滚动提示词 |
| `n` | 创建任务：先填调度（实时预览未来 3 次触发时刻），再填提示词、可选名称；周期任务可继续填 `maxRuns` 与 `expiresAt` |
| `e` | 就地编辑当前选中或打开的任务（调度、提示词、名称、`maxRuns`、`expiresAt`） |
| `/` | 聚焦过滤输入框（输入期间禁用单字母快捷键） |
| `space` | 暂停或恢复选中任务 |
| `f` | 立即触发选中任务 |
| `d` | 删除选中任务，先按 `y` 确认 |
| `c` | 列表中按 `y` 确认清理已暂停任务（不含 `/loop` 创建的循环）；详情中设置总次数，留空取消上限。 |
| `i`、`p`、`m`、`x`（详情） | 分别修改调度、编辑提示词、切换忙碌策略、删除任务。 |
| 可打印字符 | 过滤；`Ctrl+U` 清空过滤 |
| `q`、`Esc`、`Ctrl+C` | 关闭（详情内 `Esc` 返回列表） |

创建向导内，`Enter` 确认当前字段，`Esc` 返回上一个字段。列表视图中点击任务行选中该任务，再次点击已选中行打开详情；滚轮在列表视图切换选中项，在详情视图滚动提示词。

## Tern TSP 原生界面

`/cron` 管理浮层、底部挂件与 `cron` 工具卡片通过鸭子类型实现 `renderTsp`、`handleTspEvent` 与 `getTspFocusId`，不引入 MixCode 专属运行时依赖。在 Tern 中自动渲染为原生界面（支持搜索过滤、创建向导、可滚动详情、鼠标/触控操作与深浅色同步）；在普通终端和纯上游 Pi 中保持原样 TUI。

## 相关文档

- 内置包文件夹：[pi-packages](../)。
