# mpi-working-timer

[English](README.md)

Pi 和 MixCode 的底栏默认只显示本轮耗时。连续 30 秒没有活动时，才显示静默时长。

## 显示

| 状态 | footer 条目 |
| --- | --- |
| 运行中 | `⏱ 12s` |
| 连续静默至少 30 秒 | `⏱ 1m 12s · 35s idle` |
| 本轮结束 | `✓ 18s · 15:39` |
| 用户取消 | `× aborted 4s` |
| 恢复会话 | `10-03 15:39` |
| 没有可见消息，也没有已完成的运行 | 不显示 |

`idle` 从最近一次活动开始计时。有新活动时，底栏立即隐藏它。工具长时间没有输出也会显示 `idle`，不代表工具已停止运行。

耗时向下取整到秒，如 `7s`、`2m 05s` 或 `1h 02m 03s`。结束时刻按本地时间显示到分钟，恢复会话时另加月日（`MM-DD`）。

启动、reload、恢复、fork 和树导航时，条目使用当前分支考虑 compaction 的显示历史中最后一条可见消息的时间。fork 将前置的 compaction 摘要放到保留历史与后续条目之间；裸 Pi 保持 `buildContextEntries()` 的前置顺序。Context edit 只改变模型输入，转录中的原消息仍然可见。

普通消息读取自身以毫秒为单位的 `timestamp`；外层 session entry 的时间和当前时钟不参与恢复。Pi 将可见 custom-message entry 和摘要 entry 转成消息，转换后的消息时间来自 entry 的时间。历史未记录运行耗时，因此恢复时只显示消息时间。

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

底栏空间不足时，两个宿主都会截掉末尾的文字，不换行。

## 生命周期

计时状态与定时器按 session id 分开保存：一个扩展实例可以观察到多个会话（MixCode 在 tab 内做会话替换时会复用扩展服务），因此某个会话的运行不会渲染到另一个会话，也不会停掉别的会话的定时器。`session_shutdown` 只删除自己会话的状态。

- `session_start` 和 `session_tree`：停止计时，恢复当前分支最后一条可见消息的时间。没有有效时间戳时清空条目。
- `agent_start`：开始计时。同一轮内再次触发时保留总耗时，重新计算静默时长。
- `turn_start`、`message_update`、`tool_execution_start` 和 `tool_execution_end` 都会重置静默计时。运行期间每秒刷新一次，文字不变时不重绘。
- `agent_settled`：停止计时，显示耗时和结束时刻。若 `event.aborted` 为真，则显示取消标记和耗时。
- `session_shutdown`：停止定时器并移除条目。

一次运行在 `agent_settled` 结束，而不是 `agent_end`：Pi 在 `agent_end` 之后仍可能自动继续（重试、恢复、压缩、队列中的后续任务），结束耗时应包含这些时间。本包有意不处理 `agent_end`。

定时器只在运行期间存在，已 `unref()`；若运行中途再次收到 `agent_start` 会替换而不是叠加。恢复状态时渲染一次，此后空闲会话不创建定时器，也不请求额外渲染。

## 范围

- 没有命令、没有配置文件、没有工具、没有 Skill、没有 JSON Schema。
- 非交互模式（print / RPC）下 `setStatus` 是空实现，因此处理函数保持无副作用。
- 不包含：每轮或每个工具的耗时、成本与 token 遥测、替换 working 指示器本身。
