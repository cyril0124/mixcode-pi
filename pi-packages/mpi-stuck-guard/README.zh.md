# mpi-stuck-guard

`mpi-stuck-guard` 拦截范围过大的递归搜索，检测相同、相似及周期性的工具调用重复，中止卡住的 Provider 流并交给宿主重试，同时在反复参数校验失败后提示模型纠正参数。

## Doom loop

`<agentDir>/mpi-stuck-guard.json` 中的 `doomLoop` 控制所有项目的重复调用防护。配置仅在全局生效，每个会话独立计数。

```json
{
  "doomLoop": {
    "action": "deny",
    "message": "请修改输入后再重试。"
  },
  "similarCallThreshold": 5
}
```

相同调用会先递归排序 JSON 对象键；数组顺序和字符串内容仍参与比较。同一工具以规范化后相同的参数连续调用时，从第三次起应用动作。成功和失败的调用都计数。

相似调用检查最近 `similarCallThreshold` 次连续同工具调用（默认 5，整数 2–64）。检测在 `tool_result` 返回后执行（被 `doom_loop` 拦截的调用直接记入）。规范化参数的相邻字符二元组 Dice 平均相似度达到 85% 且未观察到进展时，发送可见的 steer 提醒。相似检测不拦截调用，也不弹出审批对话框。

各类工具按执行结果判定是否取得进展：

- `read`：成功读取文本时，实际返回的行若至少一半未被该归一化路径最近 64 次记录覆盖（含按字节截断，不解析符号链接），就清空相似历史；成功读取未出现过的归一化路径（如多张不同图片）时，以本次调用作为新的对比起点。`codemode` 内部读取同样适用；同一行区间的内容变更不识别为进展。
- `edit` 与 `write`：只要调用成功（`!isError`）就清空相似历史；参数接近的连续失败重试（`isError`）仍会提醒。
- `grep`、`find` 与 `ls`：成功访问未出现过的归一化路径（按工作目录解析，省略 `path` 按 `.` 归一化）或返回明显不同的输出时，以本次调用作为新的对比起点；在已访问路径上反复返回空结果或无匹配时仍会提醒。
- `bash` 及其他工具：成功调用去除首尾空白后的输出（超长时取前 2048 字符与后 2048 字符拼接采样）若与该工具最近 16 次记录的输出都有明显差异（二元组 Dice 相似度低于 85%），就以本次调用作为新的对比起点。报错、空输出以及重复或在旧输出间来回震荡的结果均不视为进展。
- 切换工具前尚未返回的 `tool_result`（例如混合并行批次中已转去执行其他工具后的早期结果）会被忽略，不会触发滞后提醒。

后续滑动窗口持续符合条件时，只在上次提醒次数的两倍处再次提醒，并在 64 次上限处额外提醒一次。默认阈值对应 5、10、20、40、64 次。更换工具、窗口相似度低于 85%，或观察到上述进展时，重置相似重复计数和提醒状态。

周期检测检查最近 64 次工具调用。由 2–6 次调用组成的固定序列连续重复至少 3 轮时，发送可见提醒。每个位置的工具和规范化参数都必须相同；改变参数会打断周期。提醒按重复轮数翻倍，并在窗口上限处额外触发一次。同一序列的轮转共用提醒计数。周期检测不拦截调用，也不请求审批。

完全相同的调用连续被拦截 3 次后，结果带上 `terminate: true` 和 `run stopped`。当前工具批次的所有结果都请求终止时，宿主结束自动工具续跑。混合批次中的其他允许调用可能让批次继续运行。Allow once 清空连续拒绝计数，但保留重复历史。

相似检测结合参数相似度与上述结果信号判断，不判断完整语义；参数和输出都高度接近的批量操作仍可能触发提醒。只有完全相同的调用应用 `doomLoop.action`；更换工具或改变参数内容会打断完全重复计数。

`session_start` 和 `session_shutdown` 清空全部计数。配置在 `session_start` 和 `before_agent_start` 重载；更改动作或相似调用次数后从头计数。交互式和 RPC 用户输入清空相似、周期及进展历史，但保留相同调用和连续拦截计数。扩展输入及模型文本不会重置这些历史。

| 动作 | 结果 |
|---|---|
| `allow` | 关闭防护。 |
| `ask` | 从第 3 次完全相同的调用起，提供 Allow once / Reject。Esc、取消、对话框失败或没有 UI 时拦截。 |
| `deny` | 从第 3 次起自动拦截完全相同的调用，可选 `message` 换行追加。未配置 `doomLoop` 时的默认值。 |

`action` 为必填项。可选 `message` 是原样输出的字符串，允许空字符串和换行。未知字段和非法类型属于配置错误。提示会保存，但只在自动 `deny` 时显示；`allow`、`ask` 和用户拒绝时不显示。

在 `/stuck-guard config` 的 Doom loop 区域可以编辑动作、可选拒绝提示和相似调用次数。动作回车在 `allow` → `ask` → `deny` 间循环并立即保存；提示输入为空即移除该字段。保存后，下一轮 Agent 对话时生效。页面无法设置空字符串 message；需要时直接编辑 `mpi-stuck-guard.json`。

Pi 遇到扩展拦截就停止分发 `tool_call`。本防护只统计到达自身的调用，不包括此前的参数校验失败或扩展拦截。权限探针与其他工具一样参与计数，但其结果只涵盖[权限规则](../mpi-permission/README.zh.md#探针工具)，不预测本防护。

权限审批与重复调用审批独立，一次调用可能需要两次审批。watchdog 统计不包含重复调用计数。

## 参数契约提示（schema hint）

当同一工具连续 `schemaHintFailureThreshold`（默认 2，可在 `/stuck-guard config` 中修改）次参数校验失败时，守卫将该工具的参数 schema 蒸馏成紧凑契约（required 字段、逐层字段名与类型、`enum`/`anyOf` 折叠为 `a|b`、最多 15 个字段行、最多 2 层嵌套，可选字段标注 `(optional)`），以隐藏的 steer 消息注入，让模型按正确参数重发调用。检测依靠 `tool_execution_end` 事件中错误文本前缀 `Validation failed for tool "`（这是 pi-ai 参数校验的可观测契约；校验失败不会触发 `tool_result` 扩展事件）。每个失败周期只提示一次：该工具任何成功或非校验调用会重置计数并重新武装提示；`session_start` 清空全部计数。每次注入伴随 toast（`[stuck-guard] injected <tool> parameter contract hint`，注入文案为英文）。阈值从 `mpi-stuck-guard.json` 读取，并在 `session_start` / `before_agent_start` 时重载。

## 搜索拦截（search guard）

search guard 在执行前拦截 `bash`、`grep`、`find` 工具调用，阻止以高基数目录（`/`、`/home`、`/etc`、`/usr`、`/var`、`/tmp`、`/opt`、`/nfs`、`~`、当前账号的 `~user` 及 home 父目录）为根的递归搜索。被拦截的调用返回原因，引导 Agent 把路径缩小到具体子目录。bash 命令解析覆盖 heredoc、注释、引号、命令切分（`;`、`&&`、`||`、管道）、`sudo`/`env` 前缀和重定向；支持 `grep`/`rg`/`find`/`fd`/`ag`/`ack` 的参数定位路径位置参数。同时会跟踪命令内的 `cd`：若 `cd` 落到黑名单目录，同一命令内不带路径的递归搜索就按该目录判定（如 `cd ~ && fd -t f pattern`）。由管道或输入重定向提供 stdin 的搜索，以及非递归的 `grep`，仍读取 stdin，不拦截。深度受限的搜索（`fd -d 1`、`rg --max-depth 2`、`find -maxdepth 1`，即不超过 2 层）不受根目录限制，因为它只读取少量目录层级。

## Provider 流 watchdog

watchdog 包装公共 `Provider.stream` 和 `Provider.streamSimple` API。正常事件原样转发。每个请求独立维护首事件、空闲、abort 和完成状态。

### Provider 注册与 session 归属

共享的 `ModelRuntime` 中，每个 provider 最多有一层原生 watchdog 注册。`session_start` 和 `before_agent_start` 通过 `getRegisteredNativeProvider` 查找并复用它。

每个流通过 `StreamOptions.sessionId` 选择配置、计数器和冷却状态。缺失或未知的 ID，包括独立生成的摘要路由 ID，使用请求级保护，不计入会话统计，冷却状态在请求结束时释放。每个请求持续使用流启动时保存的策略和回调。

`session_shutdown` 删除对应会话状态并清除冷却计时器。旧实例迟到的关闭回调会保留同一 ID 的新会话状态。关闭 watchdog 或缩小 `providerIds` 时，只有当前注册仍是本扩展的包装器，才恢复此前的原生、配置或默认注册；其他扩展安装的注册会被保留。

只有布尔标记的 watchdog 注册缺少原注册元数据，需要重启宿主。扩展会报告 `Error: Restart the host to replace an older watchdog registration`，并保留该注册。等待后台任务完成后正常退出，再在同一工作目录启动更新后的可执行文件，即可恢复已保存会话。`/reload` 会保留模型运行时，可能保留这些包装链。

### Provider 流状态

| 状态 | 含义 | 是否终态 |
|---|---|---|
| `idle` | 请求已开始，尚未收到 Provider 事件 | 否 |
| `streaming` | 已收到至少一个事件，空闲计时器已启动 | 否 |
| `timed_out` | 首事件或 idle watchdog 触发，原请求已中止 | 本次请求是 |
| `user_aborted` | 父 signal 取消请求 | 是 |
| `completed` | Provider 发出 `done` | 是 |
| `provider_error` | Provider 发出非 watchdog 错误或抛错 | 是 |
| `cooldown_short_window` | 此 Provider/model 最近超时；下一次请求使用 retry 首事件窗口 | 否 |

### Provider 流状态转移

```text
idle
  ├─ 收到首个事件 ─────────────────> streaming
  ├─ streamStartTimeoutSeconds 到期 ─> timed_out
  └─ 父 AbortSignal 触发 ──────────> user_aborted

streaming
  ├─ 收到新事件 ───────────────────> streaming
  ├─ Provider 发出 done ───────────> completed
  ├─ Provider 发出 error/抛错 ─────> provider_error
  ├─ streamIdleTimeoutSeconds 到期 ─> timed_out
  └─ 父 AbortSignal 触发 ──────────> user_aborted

timed_out
  ├─ 中止原 Provider 请求
  ├─ 记录 provider/model cooldown
  └─ 发出 error(stopReason="error")
          │
          ▼
      宿主 retry
       ├─ 请求成功 ─────────────────> streaming / completed
       └─ retry 次数耗尽 ───────────> 宿主报告 `Error: Retry failed`

cooldown_short_window
  ├─ 下一次请求使用 streamRetryStartTimeoutSeconds
  └─ knownTimeoutCooldownSeconds 到期 ─> 普通首事件窗口
```

timeout 会调用请求级 `AbortController`，并在发出错误前调用 `iterator.return()`。遵守公共 `signal` contract 的 Provider 会停止底层请求；同时忽略 signal 和 iterator cleanup 的 Provider，扩展无法强制杀死。用户 abort 保持 `stopReason: "aborted"`。watchdog 不实现第二套 retry 计数或退避策略。

## 场景

| 场景 | 触发方式 | 结果 |
|---|---|---|
| Stream 首事件 timeout | Provider 始终不发出第一个事件 | 请求被中止并发出可 retry 的错误 |
| Stream idle timeout | Provider 发过事件后停止继续输出 | 事件间隔超时后请求被中止，并进入宿主 retry 路径 |
| Thinking 停滞 | Provider 输出 thinking 后停止 | thinking 保持可见，随后 idle watchdog 报告 timeout |
| Retry 耗尽 | 每次 Provider 请求都超时 | 宿主 retry 达到配置上限并报告 `Retry failed`，不会无限重试 |
| 用户 abort | 用户取消父请求 | stream 以 `aborted` 结束，不伪装成 watchdog `error` |
| Retry cooldown | timeout 是否记录 provider/model cooldown | 下一次请求使用 `streamRetryStartTimeoutSeconds`；cooldown 到期后恢复普通首事件 timeout |
| 关闭 timeout | 首事件、idle、retry 首事件 timeout 都设为 `0` | 放慢的 stream 正常完成，不触发 watchdog timeout |
| Provider 过滤 | `providerIds` 是否只包装选中的 Provider | 选中的 Provider 被监控；未知 ID 报告 `Error: Unknown provider` |
| 非法配置 | 配置含有未知键、错误类型或非法值 | 出现 `Error:` 通知；成功重载有效配置前阻止工具调用，watchdog 使用明确的默认配置 |
| 配置页面 | 输入 `/stuck-guard config` | Editor 区域打开带边框的配置页面，并保存合法修改 |
| Provider picker | 在配置页面编辑 Provider ID | 输入文字过滤列表，Enter 切换 ID，Esc 保存；`j`/`k` 输入搜索文本，方向键导航 |
| 统计页面 | 输入 `/stuck-guard stats` | Editor 区域打开只读页面，显示当前 session 的 watchdog 统计 |

## 配置

配置文件位于 `<agentDir>/mpi-stuck-guard.json`。缺失键使用默认值。无法读取文件、JSON 无效、未知键、非法类型和非法值均会明确报错，并在成功重载前阻止工具调用；watchdog 继续使用明确的默认值。

```json
{
  "$schema": "./mpi-stuck-guard.schema.json",
  "streamWatchdogEnabled": true,
  "providerIds": [],
  "streamStartTimeoutSeconds": 300,
  "streamIdleTimeoutSeconds": 300,
  "streamRetryStartTimeoutSeconds": 300,
  "knownTimeoutCooldownSeconds": 60,
  "doomLoop": { "action": "deny" },
  "similarCallThreshold": 5,
  "schemaHintFailureThreshold": 2
}
```

| 键 | 类型 | 默认 | 含义 |
|---|---|---:|---|
| `doomLoop` | object | `{ "action": "deny" }` | 重复调用动作与可选拒绝提示，见 [Doom loop](#doom-loop) |
| `similarCallThreshold` | 整数 2–64 | `5` | 相似提醒的同工具调用窗口；相似调用只提醒，不拦截 |
| `streamWatchdogEnabled` | boolean | `true` | 启用 Provider 流首事件和 idle timeout |
| `providerIds` | string[] | `[]` | 要包装的 Provider；空数组表示所有已配置 Provider |
| `streamStartTimeoutSeconds` | 整数 >= 0 | `300` | 首个 Provider 事件最大等待秒数；`0` 关闭 |
| `streamIdleTimeoutSeconds` | 整数 >= 0 | `300` | Provider 事件之间最大间隔秒数；`0` 关闭 |
| `streamRetryStartTimeoutSeconds` | 整数 >= 0 | `300` | 本 session 内已知超时后的首事件窗口；`0` 关闭 |
| `knownTimeoutCooldownSeconds` | 整数 >= 0 | `60` | 本 session 保持 retry 首事件窗口的时间；`0` 在本 session 内持续。不跨 tab 共享 |
| `schemaHintFailureThreshold` | 整数 >= 1 | `2` | 同一工具连续参数校验失败多少次后注入参数契约提示 |

宿主仍负责 `settings.json` 中的 retry：

| 设置 | 归属 |
|---|---|
| `retry.enabled` | 启用宿主 retry |
| `retry.maxRetries` | agent-level retry 次数 |
| `retry.baseDelayMs` | agent-level 退避 |
| `retry.provider.maxRetries` | Provider SDK retry 次数 |
| `retry.provider.maxRetryDelayMs` | Provider retry-after 最大等待时间 |

这些设置不会被 `mpi-stuck-guard` 复制或覆盖。

## 命令

支持以下形式：

```text
/stuck-guard          # config 的快捷方式
/stuck-guard config   # 打开配置页面
/stuck-guard stats    # 打开当前 session 统计
```

`/stuck-guard config` 会在 Editor 区域打开配置页面。除 `config` 和 `stats` 外的参数都会被拒绝。页面可以切换 watchdog 设置、循环 Doom loop action、编辑 Doom loop message、相似调用次数与参数提示阈值，并通过可搜索的多选列表选择 Provider ID。

`/stuck-guard stats` 会在 Editor 区域打开只读页面，显示当前 session 的 Provider 请求、完成、start timeout、idle timeout、Provider 错误、用户 abort 和 retry cooldown 事件次数。统计保存在内存中，session 启动时清零，不写入 `mpi-stuck-guard.json`。

非法值不会写入配置文件。例如 `streamIdleTimeoutSeconds` 必须是大于等于 `0` 的整数；非法值会显示 `Error:` 通知，并保留原来的值。
