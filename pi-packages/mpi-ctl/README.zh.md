# mpi-ctl

[English](README.md)

MixCode 内置的 Agent Tab 协作扩展包，包含三项能力：

- **协作技能（`skills/mpi-ctl/SKILL.md`）**：通过 `resources_discover` 自动注册，指导模型用 `mpi status` 查活跃实例，用 `mpi ctl` 驱动其他标签页（`--tab`/`--session` 默认不切焦点、加 `--focus` 才切焦点、`last-message --role <a|u>`、`--json`）。
- **`@tab` 补全与引用注入**：
  - 通过 `ctx.ui.addAutocompleteProvider` 包装内置 `@` 文件补全，从当前进程的实例快照（`<agentDir>/mixcode-pi/instances/<hostname>/<pid>.json`）读取其他标签页并排在候选顶部，自动排除当前标签页。
  - 提交包含 `@TabTitle` 的消息时，自动跳过围栏代码块、行内反引号以及 `!`/`/` 命令；如果匹配到重名标签页或工作区里已有同名文件/目录，会在发送前报错并保留输入框草稿；无冲突时向模型注入隐藏的 `<mpi-tab-references>` 上下文（`display: false`），附带目标 `pid`、`sessionId` 与本包 `SKILL.md` 路径。
- **`/copy-session-info` 命令**：不接受参数，将当前会话摘要（`tabTitle`、`sessionId`、`sessionFile`、`cwd`、`pid`、`ctl`）按多行 `key: value` 文本复制到系统剪贴板（远端终端自动使用 OSC 52）；临时会话缺少 `sessionFile` 等字段时自动省略。

## 纯 Pi 兼容

在非 MixCode 宿主（未启用 `MIXCODE`）或不存在实例快照时，`@tab` 补全与引用解析会静默跳过，不影响原生 `@` 文件补全和普通对话；`/copy-session-info` 会省略 MixCode 专属字段（`tabTitle`、`pid`、`ctl`），仍正常复制 `sessionId`、`sessionFile` 与 `cwd`。
