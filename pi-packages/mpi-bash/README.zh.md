# mpi-bash

[English](README.md)

Bash 执行策略：前台窗口、到期自动转后台、结束自动回报，以及用 `/bash-jobs` 读后台命令的完整日志。

扩展通过 Pi 的 `createBashToolDefinition` 和自定义 `BashOperations` 注册 `bash` 工具。参数、渲染和输出截断使用 Pi 的实现，执行时采用 `commandPrefix`、`shellPath` 以及 MixCode 每次启动进程时注入的 tab 环境变量。

## 工具参数

注册时的定义保留 Pi 的工具描述以及 `command`、`timeout` 两个参数，并在 `mpi-tool-display` 渲染折叠行（默认开启）时新增一个参数：

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `description` | 折叠行开启时 | 一句话说明这条命令在做什么，以大写字母开头，转写里作为该调用的 label 显示。 |

`mpi-tool-display` 把这个参数作为折叠 bash 行的 label。命令本身原样传给 shell，因此执行、日志和后台通知都不受影响。没有 label 的调用退回到截断后的命令文本。

是否要求该参数取决于对方的 `compactBashCallRow` 和 `compactMode`：会话注册工具时读取 `<agentDir>/mpi-tool-display.json`，只要 `compactMode` 或 `compactBashCallRow` 开启就要求 `description`。文件不存在说明还没有人改过显示设置，按对方的默认值（开启）处理；文件存在但读不出来或格式不对时不要求，因为那是对方负责校验并报错的配置。两项都关闭后 bash 注册的仍是 Pi 原本的 schema。每次 `session_start` 都会重新读取这两个开关，因此 `/reload` 之后同一会话内的后续调用即生效；不重载的会话在下次启动时生效。

## 行为

| 阶段 | 发生什么 |
| --- | --- |
| `0` → 前台窗口 | 命令产生输出即实时流入对话。 |
| 命令先结束 | 工具结果携带输出与退出码，与 Pi 内置 bash 完全一致。 |
| 窗口到期 | 命令转入后台继续运行；工具结果追加句柄（pid + 日志路径）并以成功返回，本轮继续。 |
| 后台命令没有输出 | 日志静默满 60s 后，一条 `bash-detached-stall` 消息提醒模型去确认该任务，见[停滞提醒](#停滞提醒)。 |
| 后台命令结束 | 日志流写入完成或失败后，投递带退出码与末尾输出的 `bash-detached-exit`。模型忙碌时使用 `steer`，空闲时开启一轮。 |
| 到达 `timeout` | 开始终止命令所在进程组：前台阶段表现为 Pi 的 `Command timed out after N seconds` 错误，后台阶段则写入完成回报。 |

`timeout` 累计前台与后台运行时间。在 Unix 上，前台取消、超时和 `/bash-jobs` 停止都会先向进程组发送 `SIGTERM`，让清理 trap 有机会执行；三秒宽限期结束后，若进程组仍存在，再发送 `SIGKILL`。清理可能使总运行时间比 `timeout` 多出至多三秒。父 shell 退出时，只要组内仍有子进程，就不会撤销后续强杀。重复停止不会重新开始宽限期。Windows 保留立即终止行为，不支持 POSIX 清理 trap。

命令在前台窗口到期前开始终止时，即使清理跨过窗口，也会留在前台直到终止流程结束。取消仍报告 `aborted`；超时即使遇到清理 trap 成功退出，也仍报告超时。宿主退出时，对前台命令和已经开始停止的任务立即发送 `SIGKILL` 做紧急清理。

## 配置

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `MPI_BASH_FOREGROUND_SECONDS` | `30` | 前台阻塞窗口秒数。`0` 表示完全关闭转后台：bash 一直阻塞到命令结束或被超时杀死。无 UI 会话（`hasUI === false`，如子代理、print/JSON 模式）始终保持前台阻塞。非数字或负数会在会话启动时直接报错。 |
| `MPI_BASH_STALL_SECONDS` | `60` | 首次[停滞提醒](#停滞提醒)所需的日志静默秒数，之后每次翻倍。`0` 完全关闭停滞提醒。非数字或负数会在扩展加载时直接报错。 |
| `MPI_BASH_IDLE_TIMEOUT_SECONDS` | `300` | 无 UI 会话（`hasUI === false`）未传 `timeout` 时的静默超时秒数。只要有 stdout/stderr 输出即重置计时；`0` 关闭静默终止。非数字、负数或超限时在会话启动时直接报错。 |

不会注入默认总时长 `timeout`；显式传入 `timeout` 时按总时长控制，并跳过该次调用的无 UI 静默看门狗。

`before_agent_start` 将执行策略写入 `systemPromptOptions.sections["mpi-bash-policy"]`（关闭转后台时写入纯前台阻塞策略，包括无 UI 会话或 `MPI_BASH_FOREGROUND_SECONDS=0`；无 UI 静默超时开启时会一并说明）。Pi 会将它记录到会话历史，并与其他结构化指令组合，无需强制替换整段提示词。bash 未激活时仍保留这段说明；策略文字未变化时不会重复生成提示词更新。

## 可见性

只要还有命令在后台运行，编辑器上方就会出现一棵树，按开始先后列出全部后台命令：

```text
 ○ Jobs · 2 running · click or /bash-jobs to inspect
 ├ ⠋ 1m12s bun run check · #111
 └ ⠹ 5s printf "FOREGROUND-OUTPUT"; sleep 12; printf 'done' · #222
```

标题行给出正在运行的条数，并提示可点击任务行或运行 `/bash-jobs` 打开日志。每一条是 `warning` 色 spinner、`accent` 加粗的时长、`dim` 的命令，以及 pid。鼠标悬停在任务行上时高亮该行，点击打开 `/bash-jobs` 并定位到该任务。超出终端宽度的命令会省略，每条恰好一行。最后一条结束后组件消失。

每条转后台、完成和停滞通知都附带 `Still running: N jobs · PIDs: ... · at notification time`。这是本会话已转后台任务的快照，按开始时间排序；不包含前台命令和其他会话。刚转后台的任务计入；进程退出且标准输出、标准错误收完后从运行列表移除，即使日志还在写入也不计入。没有剩余任务时显示 `Still running: 0 jobs · at notification time`，省略 PID 列表。

模型正文和聊天界面使用同一份发送时快照。聊天中的长 PID 列表自动换行，不省略条目；任务结束后，旧通知不会跟着变化。批量停滞提醒只附带一份快照，其中也包含仍在持续输出的任务。底部组件继续显示实时状态。

其他扩展在命令前写入的 prelude 不会出现在底部组件、通知、`/bash-jobs` 列表和日志头中。prelude 从 `# mpi-prelude-start ...` 行开始，到 `# mpi-prelude-end` 行结束；[mpi-command-router](../mpi-command-router/README.zh.md) 为自己注入的 `PATH` wrapper 会写一个。prelude 前面的 Pi `shellCommandPrefix` 一并去掉。Shell 仍然收到完整命令；缺少结束标记、或去掉后就没有命令可言的 prelude 按原样报出。

后台命令结束后，聊天里先是一行 `Background job finished · PID <pid>` 标题，再是运行时长和命令本身；有输出时中间一条分隔线，下面是带行号的最后 10 行。上面还有输出时写 `… N lines omitted (full log at <路径>)`。

模型收到 XML 风格的完成消息。格式化器会转义命令、路径、错误和输出中的 `&`、`<`、`>`，这些值无法闭合或插入 XML 元素。

命令成功时使用 `outcome="success"`。

```xml
<bash_completion job_id="109" outcome="success">
  <summary>Background job #109 succeeded after 22s.</summary>
  <command>bun run build</command>
  <exit_code>0</exit_code>
  <log_path>/tmp/mpi-bash-109-1.log</log_path>
  <output truncated="false">Build complete.</output>
  <logs_hint>Read /tmp/mpi-bash-109-1.log for the complete output.</logs_hint>
  <running_jobs>Still running: 2 jobs · PIDs: 111, 222 · at notification time</running_jobs>
</bash_completion>
```

非零退出码使用 `outcome="failure"`。

```xml
<bash_completion job_id="108" outcome="failure">
  <summary>Background job #108 failed with exit code 2 after 3s.</summary>
  <command>cargo test</command>
  <exit_code>2</exit_code>
  <log_path>/tmp/mpi-bash-108-1.log</log_path>
  <output truncated="false">FAILED tests/retry.rs</output>
  <logs_hint>Read /tmp/mpi-bash-108-1.log for the complete output.</logs_hint>
  <running_jobs>Still running: 1 job · PIDs: 111 · at notification time</running_jobs>
</bash_completion>
```

已转入后台的命令被超时终止时使用 `outcome="timeout"`。

```xml
<bash_completion job_id="107" outcome="timeout">
  <summary>Background job #107 timed out after 5m00s.</summary>
  <command>pytest -k slow</command>
  <log_path>/tmp/mpi-bash-107-1.log</log_path>
  <output truncated="false"></output>
  <logs_hint>Read /tmp/mpi-bash-107-1.log for the complete output.</logs_hint>
  <running_jobs>Still running: 0 jobs · at notification time</running_jobs>
</bash_completion>
```

未知退出状态也使用 `outcome="failure"`。进程没有提供退出码时，格式化器省略 `<exit_code>`；完整日志写入失败时增加 `<log_error>`；只保留最后 2000 字节时设置 `<output truncated="true">`。聊天渲染器读取 `details`，不显示 XML 正文：

```text
 Background job finished · PID 1258366
 ✓ 12s printf "FOREGROUND-OUTPUT"; sleep 12; printf 'done'
 ────────────────────────────────
 … 16 lines omitted (full log at /tmp/mpi-bash-1258366-1.log)
 24 │ tick 23/24 at 21:16:43
 25 │ tick 24/24 at 21:16:44
 26 │ done
 Still running: 2 jobs · PIDs: 111, 222 · at notification time

 Background job finished · PID 108
 ✗ 3s cargo test                                            1
 ────────────────────────────────
 18 │ FAILED tests/retry.rs
 Still running: 1 job · PIDs: 111 · at notification time

 Background job finished · PID 107
 ⏱ 5m00s pytest -k slow                               timeout
 Still running: 0 jobs · at notification time
```

完成消息的 `details` 用 `id` 保存子进程 PID，用 `runningPids: number[]` 保存快照；任务数量直接取数组长度。停滞消息的 `details` 为 `{ jobs: StallDetails[], runningPids: number[] }`。缺少 `id`/`runningPids` 的已存储完成消息，以及仅含 `StallDetails[]` 的已存储停滞消息仍能渲染，不补造运行数量。

## 停滞提醒

停滞提醒针对日志持续没有变化的后台命令，不以总运行时长作为触发条件。

检查间隔为静默窗口的四分之一，最短 500ms，最长 15s。仅在会话空闲时检查日志。忙碌期间，定时器只标记一次待检查；排队消息、重试和压缩结束后，由 Pi 的 `agent_settled` 事件触发检查。每个会话同时最多执行一次检查。

静默时长从日志的 mtime 起算。提醒间隔按以下规则调整：

| 条件 | 结果 |
| --- | --- |
| 静默未满 `MPI_BASH_STALL_SECONDS`，默认 60s | 不提醒。 |
| 静默达到阈值 | 在下一次空闲检查时具备提醒条件。 |
| 提醒已投递 | 下一次等待翻倍；默认阈值下依次为 2m、4m、8m、16m…… |
| 出现新输出 | 等待间隔重置为 `MPI_BASH_STALL_SECONDS`。 |

每条提醒都带该任务的 `reminder` 计数。计数等于模型已收到的提醒条数，未投递的提醒不推进它。计数决定结尾元素：

| `reminder` | `escalation` | 结尾元素 |
| --- | --- | --- |
| `1` | 无 | `<action_hint>` 允许忽略。 |
| `2` | `check` | `<next_step>` 要求读日志；`<output unchanged_since_reminder="1"/>` 取代重复的日志尾部。 |
| `3` 及以上 | `act` | `<next_step>` 列出三个选项：按日志内容处理、停止并换命令重跑、保持运行并说明理由。`<ignoring_hint>` 说明此时忽略需要给出理由。 |

任何一档都不预言任务是否会结束。安静的长构建和卡死的命令从外部看没有区别，所以措辞从不建议停止。

聊天面板沿用完成回报的布局，完成回报放退出码的位置，这里放静默时长：

```text
 Background job stalled · PID 1258366
 ⏳ 8s printf 'connecting to build-box...'; sleep 45; …           silent 6s
 ────────────────────────────────
 connecting to build-box...
 Still running: 2 jobs · PIDs: 1258366, 1258367 · at notification time
```

模型收到 `<bash_stall>`。其中包含任务编号、命令、静默时长、总运行时长、日志最后 2000 字节中的至多三行非空输出，以及查看日志和终止进程的命令。如果截取起点落在一行中间，第一行可能不完整：

```xml
<bash_stall job_id="1258366" reminder="1">
  <summary>Background job #1258366 may be stuck after 5m02s of silence.</summary>
  <command>ssh build-box make release</command>
  <silence>5m02s</silence>
  <elapsed>8m14s</elapsed>
  <log_path>/tmp/mpi-bash-1258366-1.log</log_path>
  <output>Compiling serde v1.0.219</output>
  <logs_hint>Use tail -n 50 /tmp/mpi-bash-1258366-1.log to inspect recent output.</logs_hint>
  <stop_hint>Use kill -- -1258366 to stop the whole process group.</stop_hint>
  <action_hint>Ignore this event if long periods without output are expected for this command.</action_hint>
</bash_stall>

  <running_jobs>Still running: 2 jobs · PIDs: 1258366, 1258367 · at notification time</running_jobs>
```

共用的 `<running_jobs>` 元素放在本消息全部 `<bash_stall>` 元素之后。

发送 `followUp` 提醒前，扩展再次确认会话空闲、任务仍在运行。检查使用当前日志状态，不在忙碌期间排入提醒文本。读取日志期间会话变忙时，延后投递，提醒间隔不变。仍满足条件的任务共用一条消息、一轮模型调用。会话关闭时取消待检查工作。

日志读不到的任务（tmpdir 不可写，或用户删了日志）不走这条上报路径，它的完成回报照常送达。

## 后台输出

在前台跑完的命令完全不碰磁盘：输出已经全在工具结果里。命令转入后台时，此前打印的内容一次性落盘到 `<tmpdir>/mpi-bash-<pid>-<n>.log`，之后的输出继续追加，因此那个文件就是唯一的完整记录：

| 位置 | 内容 |
| --- | --- |
| 工具结果 | 转后台之前的输出。在那一刻定稿，之后不再增长。 |
| `<tmpdir>/mpi-bash-<pid>-<n>.log` | **全部输出**，包含前台那一段。要读全就读它。 |
| 完成回报 | 最后 2000 字节，附日志路径。 |

进程退出且标准输出、标准错误收完后，从运行列表移除。等待日志写完期间，`/bash-jobs` 禁用终止操作。日志流写入完成或失败后才发送完成通知；通知到达时，日志已写入完毕，或通知中包含 `logError`。命令耗时不包含这段写入等待。

转后台命令的日志在命令结束后仍然保留，`/bash-jobs` 才能继续打开它；超过七天的日志会在会话启动时清理。若日志写不进去，完成回报会写明失败原因，命令本身继续运行。

前台那一段由内存回放写入，缓冲上限 4 MB。命令在转后台前打印超过这个量时，最早的输出会丢失，日志首行为 `[mpi-bash] earlier output dropped`。

## `/bash-jobs`

`/bash-jobs` 列出本会话转入后台的命令。运行中的在前，然后是最近 50 条已结束的。overlay 上段是列表，下段是选中任务的实时日志，大约占终端高度的 60%。行按 pid 区分，同一条命令跑两次就是两行。

```text
╭ 2/4 running ── Bash logs ─────────────────────────────────────────╮
│> ● running     10s  #111  printf "FOREGROUND-OUTPUT"; sleep 12    │
│  ✓ exit 0      22s  #109  bun run build                           │
│  ✗ exit 1       3s  #108  cargo test                              │
│  ⏱ timeout   5m00s  #107  pytest -k slow                          │
│───────────────────────────────────────────────────────────────────│
│  24  tick 23/24 at 21:16:43                                       │
│  25  tick 24/24 at 21:16:44                                       │
│  26  Compiling serde v1.0.219                                     │
│  following  24-31/40  (J/K scroll)                                │
├───────────────────────────────────────────────────────────────────┤
│  j/k move  J/K scroll  g/G top/bot  ^e editor  x kill  q close    │
╰───────────────────────────────────────────────────────────────────╯
```

overlay 只读，例外是 `x`：杀掉还在跑的任务。行号来自日志。一行太长就折到下一行，行号位留空。在列表里点击任务行可切换选中任务，在列表或预览区滚动滚轮可切换任务或滚动日志。

| 按键 | 作用 |
| --- | --- |
| `j` / `k` | 下一条 / 上一条任务 |
| `J` / `K` | 预览下 / 上一行 |
| `↓` / `↑` | 预览下 / 上一行 |
| `Ctrl+D` / `Ctrl+U` | 预览半页 |
| `Ctrl+F` `PgDn` `Space` / `Ctrl+B` `PgUp` | 预览整页 |
| `g` `Home` / `G` `End` | 预览首部 / 尾部 |
| `Ctrl+E` `v` | 关闭 overlay，用 `$VISUAL`/`$EDITOR` 打开当前日志 |
| `x` | 确认后杀掉选中的运行中任务 |
| `q` `Esc` | 关闭 |

预览从最新输出开始。任务仍在运行或日志尚在收尾时，每秒重读日志，钉在尾部，标 `following`。往上滚就停住。`G` 回到尾部再跟。日志收尾完成后，预览做最后一次读取，然后停止刷新。

预览下方是可见范围，例如 `1-21/3574`。overlay 太窄时从中间丢掉快捷键提示。

按 `x`，提示变成 `kill job #<pid> and its children? y confirms, any other key cancels`。只有 `y` 会启动[行为](#行为)中描述的终止流程。通知显示 `Stopping job #<pid> and its children.`，结果走平常的完成回报。`q`、`Esc`、`j`、`k` 和其他键都取消，overlay 还在。已结束的任务没有 `x`，pid 可能已经给了别人。

预览最多读最后 200000 字节。跳过了前面的输出时，首行会写明。`Ctrl+E` 或 `v` 关掉 overlay，用 `$VISUAL`/`$EDITOR` 打开日志文件。编辑器占用终端时 TUI 停下，退出后再起来。编辑器起不来就发通知，把失败原因写出来。

`/bash-jobs` 不把日志发给模型。记录按 Tab 隔离，跟会话一起走。

## Tern TSP 原生界面

后台任务挂件与 `/bash-jobs` 日志浮层通过鸭子类型实现 `renderTsp`、`handleTspEvent` 与 `getTspFocusId`，不引入 MixCode 专属运行时依赖。在 Tern 中自动渲染为原生挂件与可滚动日志浮层（支持尾部跟随、窗口化滚动、鼠标/触控点击与深浅色同步）；在普通终端和纯上游 Pi 中保持原样 TUI。

## 边界

- 转后台的命令是进程组组长，既活过本轮，也活过 `mpi` 本身。停止它请用 `kill -- -<pid>`（句柄里给出的 pid）；只杀这个 pid 会把命令自己的子进程留下。
- `mpi` 退出后，未结束的命令继续运行，但不会再送出完成回报，`timeout` 也不再生效；日志文件保留它写出的内容。
- 中止本轮会开始终止仍在前台的命令；已经转入后台的命令继续运行。
- 若命令运行期间会话被替换或关闭，完成回报会被丢弃。
