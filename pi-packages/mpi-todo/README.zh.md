# mpi-todo

[English](README.md)

输入 `/todo` 新建、搜索、编辑、完成或删除任务。在 MixCode 的 Tern 界面中，点状态栏里的 Todo 展开完整清单，点 **Collapse** 返回状态栏。不支持 `checklist` 的客户端显示阶段预览。经典终端点 TODO 行可查看阶段树，窗口不足 18 行时只显示一行。

用 `/todo expand` 展开，`/todo collapse` 收起。清单为空时不显示挂件。最后一项关闭 60 秒后，挂件默认自动隐藏，清单仍可查看。

面板默认选中进行中的任务。点击阶段标题或按 `h/l` 收起、展开阶段。用上下键或 `j/k` 移动，`/` 搜索所有阶段，包括已收起的任务。

按 `n` 新建任务，选中任务后用 `Enter` 或 `e` 编辑，`x` 标记完成，`d` 确认后删除，`Esc` 或 `q` 返回。编辑器首行是标题，其余是说明。

## Agent 工具

`todo` 每次接受一个操作。例如，新建一份分阶段的计划：

```json
{"action":"init","phases":[{"name":"开发","tasks":["实现功能"]},{"name":"验证","tasks":["运行测试"]}]}
```

- `init` 接受 `phases`，也可以直接传标题数组 `tasks`。只有旧计划全部关闭后才能替换，不会覆盖未完成的工作。
- `add` 用 `subject` 追加一项，或用 `tasks` 追加多项。可用 `phase` 指定阶段。
- `list` 查看任务编号、状态和说明。替换已关闭的计划后，编号仍会接着往下排。
- `update` 用字符串 `id` 指定任务，修改 `subject`、`description`、`phase`、`owner`、`blockedBy`（替换前置任务编号列表）或 `status`。状态可以是 `pending`、`in_progress`、`completed`、`abandoned`。更换负责人前，先用空字符串清除原负责人。
- `remove` 只接受 `action` 和 `id`。删除任务时也会移除相关依赖。

如果模型同时传了 `phases` 和 `tasks`，`init` 会按顺序逐项核对标题。只有内容、数量和顺序都一致时，才保留分阶段的清单。`add` 同时收到 `subject` 和只含同一标题的 `tasks` 时，只添加一次。两种比较都会忽略标题首尾的空白；有冲突就不写入。

不用的字段可以省略或传 `null`。`list` 会忽略通过类型校验的多余参数。改状态时只传 `action`、`id` 和 `status`。要编辑其他字段，另发一次不带 `status` 的请求。空字符串能清除说明、阶段或负责人；`blockedBy: []` 能解除前置依赖。

如果模型改状态时多填了字段，工具会在持有写锁时核对任务编号和标题。缺少标题或标题不符时拒绝写入；匹配时只改状态，不会顺带清空依赖或覆盖说明。

写入后，如果没有进行中的任务，首个满足前置条件的待办项会自动转为进行中。刚被明确退回待办的任务会跳过这次推进。允许多项并行。阶段只用来分组，先后关系取决于依赖。只有完成前置任务才能解锁后续任务，放弃不算完成。`todo` 不运行命令，也不启动子代理。

## 任务提醒

在交互会话中，如果清单还有未完成项，插件会在以下两个时机提醒 Agent，不向你弹窗：

- **执行中**：每累计 12 次成功的 `bash`、`edit`、`write`、`eval` 或 `ast_edit` 调用，等当前批次执行完，再把提醒附到下一次模型请求中，不额外发起请求。成功调用 `todo`（包括 `list`）后重新计数。每条用户消息最多触发两次执行中提醒。空等和 `read` 不计数，但用 `bash` 查看文件也算一次。
- **准备结束时**：如果 Agent 在本轮成功修改过清单，插件最多再提醒一次。遇到可识别的等待、提问或中断时会跳过。提醒不代表插件已验证执行结果。

## 存储与旧版共存

MixCode 内置 `mpi-todo`，普通 Pi 可直接加载本目录。旧版 `mpi-tasks` 的脚本和提示词请改用 `todo` 和 `/todo`，不再注册 `task` 或 `/tasks`。已有清单、配置和 `PI_TASKS` 不用改。全局 npm 包 `@tintinweb/pi-tasks` 启用时，内置版会让位。先备份清单，再禁用旧包并重新加载，避免两个版本同时写入。

`/todo config` 显示当前设置和存储路径。修改 `<agentDir>/tasks-config.json` 后重新加载。项目的 `.pi/tasks-config.json` 可以覆盖同名设置。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `taskScope` | `session` | 每个会话保存到 `.pi/tasks/tasks-<sessionId>.json`。`session-global` 优先读已有的项目会话文件，否则使用 Agent 目录。这两种模式在不保存会话时只使用内存。`project` 共享 `.pi/tasks/tasks.json`，`memory` 不写文件。 |
| `hideAfterSeconds` | `60` | 自动隐藏前等待 0–86400 秒；`-1` 表示不自动隐藏。旧配置为 `autoClearCompleted: "never"` 时默认取 `-1`。 |
| `reminders` | `true` | 同时控制执行中提醒和结束前提醒。 |

环境变量 `PI_TASKS` 优先于 `taskScope`。设为 `off` 时只使用内存，也可以指定绝对路径、以点开头的相对路径，或用名称选择 `~/.pi/tasks/<name>.json`。

基于 [@tintinweb/pi-tasks](https://github.com/tintinweb/pi-tasks) 0.9.1 改编，采用 [MIT 许可](LICENSE)。
