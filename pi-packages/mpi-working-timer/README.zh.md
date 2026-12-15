# mpi-working-timer

[English](README.md)

用一条 footer 条目显示运行耗时、每条助手消息的平均响应耗时，以及恢复会话后最后一条可见消息的时间。通过 Pi 公开的扩展与会话 API，在裸 Pi 和 MixCode 下均可运行。

## 显示

| 状态 | footer 条目 |
| --- | --- |
| 运行中，尚未开始首个模型请求 | `⏱ <已耗时>` 或 `⏱ <已耗时> · <idle> idle` |
| 运行中，有进行中的模型请求或已完成的助手消息 | `⏱ 12s · avg 4s/msg · 2s idle` |
| 本轮结束，尚无完成的助手消息 | `✔ done <耗时> at <本地 YYYY-MM-DD HH:MM:SS>` |
| 本轮结束，已有完成的助手消息 | `✔ done 18s · avg 4s/msg at 2026-10-03 15:39:00` |
| 用户取消本轮运行 | `✋ aborted 4s at 2026-10-03 15:39:00` |
| 恢复会话，存在可见消息 | `✔ done at <本地 YYYY-MM-DD HH:MM:SS>` |
| 没有可见消息，也没有已完成的运行 | 移除该条目 |

idle 后缀在运行开始后出现，显示距上一次 streaming 活动（`turn_start`、`message_update`、`tool_execution_start`、`tool_execution_end`）已过的时间，每次事件重置为零，在长时间静默的工具调用期间持续增长。

`avg` 是当前运行中每条助手消息的平均耗时。每条样本从 `turn_start`（若无前置 `turn_start` 则从助手的 `message_start`）开始，计到正常完成的助手 `message_end`（排除 `error` 和 `aborted` 响应）。这段时间包括等待供应商响应和接收流式输出。流式更新和 1s 定时器都会刷新当前样本。两次模型请求之间（如执行工具期间）显示已完成样本的平均值。

新一轮运行清除上一轮平均值。首个请求从 `avg 0s/msg` 开始。`agent_settled` 之前的重试、恢复、压缩和队列续跑保留本轮平均值。运行结束时只对已完成的样本取平均。数据仅保存在内存中，重载或切换分支时清零。

下一次请求开始时会加入一条从零计时的样本，平均值可能暂时下降。平均值先按毫秒计算，再向下取整到秒，所以连续刷新可能显示相同数值。

所有耗时均向下取整到秒，渲染为 `7s`、`2m 05s` 或 `1h 02m 03s`。结束时刻是本地时间，格式与转录里的 `Worked for 7s · at <stamp>` 一致。

启动、reload、恢复、fork 和树导航时，条目使用当前分支考虑 compaction 的显示历史中最后一条可见消息的时间。fork 将前置的 compaction 摘要放到保留历史与后续条目之间；裸 Pi 保持 `buildContextEntries()` 的前置顺序。Context edit 只改变模型输入，转录中的原消息仍然可见。

普通消息读取自身以毫秒为单位的 `timestamp`；外层 session entry 的时间和当前时钟不参与恢复。Pi 将可见 custom-message entry 和摘要 entry 转成消息，转换后的消息时间来自 entry 的时间。历史未记录运行耗时与平均值，因此恢复条目省略两者。

隐藏 custom 消息（`display: false`）、system 消息、仅保存状态的 entry，以及没有可见内容或显示容器的消息均不参与筛选。

可见性判断遵循各宿主的转录规则：

| 消息 | MixCode | 裸 Pi |
| --- | --- | --- |
| 空 redacted thinking | 显示占位符 | 隐藏 |
| 没有文字的 user 图片 | 显示图片 | 隐藏 |
| 没有内容的 assistant 错误、中止或截断 | 恢复历史时隐藏 | 显示提示 |
| tool result | 更新前置调用所在行，允许重复结果 | 只更新尚未收到结果的调用一次；已中止或错误的 assistant 调用，以及显示历史之外的调用均不匹配 |

在 MixCode 下 working 行本身已带 `(12s • esc to interrupt)`；footer 条目是独立的第二处显示，两者同时可见。

## 状态 key

条目写在状态 key `mpi-working-timer` 下。Pi 与 MixCode 都按 key 排序扩展状态，因此它相对其他扩展条目的位置是稳定的。`setStatus` 是叠加式的：兄弟扩展保留各自的 key，`ctx.ui.setWorkingMessage`、working 指示器以及 Pi 的 retry / compaction 状态行都不会被触碰。

两种宿主都会把拼接后的状态行渲染进终端宽度，因此在窄终端上、或旁边有其他长状态时，本条目的尾部会被裁掉而不是换行。没有平均值时，条目本身在 10 小时以内占 40 列，10 小时及以上占 41 列（`✔ done 10h 00m 00s at 2026-10-03 15:39:00`）。有平均值时条目更长；`avg` 放在 idle 后缀或完成时间之前，末尾被裁切时仍能优先看到它。

## 生命周期

计时状态与定时器按 session id 分开保存：一个扩展实例可以观察到多个会话（MixCode 在 tab 内做会话替换时会复用扩展服务），因此某个会话的运行不会渲染到另一个会话，也不会停掉别的会话的定时器。`session_shutdown` 只删除自己会话的状态。

- `session_start` 与 `session_tree`：停止定时器、重置运行状态和内存中的平均值，并从当前分支恢复最后一条可见消息的 timestamp；没有带有限数值时间戳的可见消息时移除条目。
- `agent_start`：新一轮运行开始时清空计时数据。同一轮运行中的后续 agent 循环保留已耗时和平均值。
- `turn_start` 开始记录样本并重置 idle 计数；助手的 `message_start` 沿用当前样本或在需要时新建样本；助手的 `message_end` 在 `stopReason` 非 `error` / `aborted` 时保存该样本的耗时。
- 运行期间由 `message_update`、`tool_execution_start`、`tool_execution_end` 重置 idle 计数，并在渲染文本发生变化时更新状态。1s 定时器让已耗时和 idle 时长在长时间静默的工具调用期间继续增长。
- `agent_settled`：停止定时器并切换为 `✔ done <耗时> at <时刻>`；当 `event.aborted` 为 true 时改为 `✋ aborted <耗时> at <时刻>`。
- `session_shutdown`：停止定时器并移除条目。

一次运行在 `agent_settled` 结束，而不是 `agent_end`：Pi 在 `agent_end` 之后仍可能自动继续（重试、恢复、压缩、队列中的后续任务），结束耗时应包含这些时间。本包有意不处理 `agent_end`。

定时器只在运行期间存在，已 `unref()`；若运行中途再次收到 `agent_start` 会替换而不是叠加。恢复状态时渲染一次，此后空闲会话不创建定时器，也不请求额外渲染。

## 范围

- 没有命令、没有配置文件、没有工具、没有 Skill、没有 JSON Schema。
- 非交互模式（print / RPC）下 `setStatus` 是空实现，因此处理函数保持无副作用。
- 不包含：每轮或每个工具的耗时、成本与 token 遥测、替换 working 指示器本身。
