# mpi-tps

[English](README.md)

在状态行显示可配置的每轮推理指标，默认展示 `tok/s` 和 `TTFT`，可按需增删并排序 `stall`、`duration`、`tokens`、`cost`。只使用 Pi 公开扩展 API 与 Node 标准库，在 MixCode 和裸 Pi 下均可运行。

## 显示效果

默认配置为 `["tps", "ttft"]`：

| 场景 | 状态行内容 |
| --- | --- |
| 正常流式回合 | `42.5 tok/s · TTFT 1.2s` |
| Burst 或无法测算的回合 | `— tok/s · TTFT 0.8s` |
| 开启全部指标（含卡顿与定价） | `42.5 tok/s · TTFT 1.2s · stall 0.6s×1 · 2.7s · in 567 · out 80 · $3.09/M` |
| 指标列表为空（`[]`）或尚未完成首轮 | 移除条目 |

### 可选指标

| 键名 | 默认 | 格式 | 说明 |
| --- | --- | --- | --- |
| `tps` | 开启 | `42.5 tok/s` / `— tok/s` | 剔除 TTFT 与 `>=500ms` 停顿后的有效生成速度 |
| `ttft` | 开启 | `TTFT 1.2s` | 从 `turn_start` 到首个 `message_update` 的耗时 |
| `stall` | 关闭 | `stall 4.3s×1` | 流式期间 `>=500ms` 停顿总时长与次数；为 0 时省略 |
| `duration` | 关闭 | `29.7s` / `1m 5s` | 单轮总耗时（`turn_start` 到 `turn_end`） |
| `tokens` | 关闭 | `in 567 · out 1.2K` | 本轮助手消息累计的输入与输出 token 数 |
| `cost` | 关闭 | `$3.60/M` | 按 `usage.cost.total` 计算的每百万 token 均价；无定价时省略 |

即使未在状态行显示 `stall`，底层仍会检测并扣除 `>=500ms` 的推理停顿，防止拉低 `tps`。两条助手消息之间的本地工具执行间隙会重置停顿计时，不会计入推理停顿。

## 测量规则

- 在 `turn_start`、`message_start`、`message_update`、`message_end`、`turn_end` 节点用 `performance.now()` 计时。
- `message_update` 只做 O(1) 时间戳计算，不读文件，不调用 `setStatus`；状态行只在 `turn_end` 更新一次。
- 采用三分支门槛（主分支流式窗口、保守回退窗口、burst/样本不足时输出 `—`），并设 `10,000 tok/s` 上限过滤瞬时冲刷假象。
- 按会话和模型记录主分支流式回合的可靠峰值速度，用于裁剪回退分支短输出工具回合的虚高测速。
- 纯内存运行：回合结束不弹 `ctx.ui.notify`，也不向会话 JSONL 追加自定义记录。

## 配置

配置文件位于 `<agentDir>/mpi-tps.json`（`<agentDir>` 为 `$PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）。

```json
{
  "$schema": "<agentDir>/extensions/mpi-tps/mpi-tps.schema.json",
  "metrics": ["tps", "ttft"]
}
```

- `metrics` 同时决定启用的指标和展示顺序。
- 未知字段、无效或重复指标名以及非法 JSON 会直接弹出错误提示，不会静默忽略。
- 手动编辑 `mpi-tps.json` 后，下一次 `session_start` 或 `turn_start` 自动生效。

### `/tps` 命令

- `/tps` 或 `/tps config`：打开交互式开关列表，修改后立即写入文件并按上一轮缓存数据刷新状态行。
- `/tps set <m1,m2,...>`：按指定顺序设置指标（逗号或空格分隔）；`/tps set none` 隐藏条目。
- `/tps reset`：恢复默认 `["tps", "ttft"]`（若文件不含 `$schema`，会一并删除文件）。
- `/tps help`、`/tps --help`、`/tps -h`：显示用法、全部指标名和配置文件路径。

## 状态 key 与宽度

条目写入状态 key `mpi-tps`。Pi 与 MixCode 都会把所有扩展状态按 key 字母序拼成单行并在超出终端宽度时裁切，因此 `mpi-tps` 排在 `mpi-working-timer` 之前。默认的 `["tps", "ttft"]` 约占 22 列，给相邻状态留足空间。

## 生命周期

内部状态按 `sessionId` 隔离，多标签复用同一扩展实例时不会串台。

- `session_start` / `session_tree`：清空本会话的计时与缓存，重新读取 `mpi-tps.json` 并清空状态行。
- `turn_start` -> `turn_end`：回合开始时读取配置，流式期间纯内存计时，回合结束写入状态行。
- `session_shutdown`：删除本会话状态并移除状态行条目。
- 非交互模式（print / RPC）：`setStatus` 为空操作；执行 `/tps config` 时会明确报错提示需要交互界面。
