# mpi-ask-user-question

注册 `ask_user_question` 工具，用于在需求不明确时一次向用户提出 1-4 个结构化问题（每题 2-4 个选项），同时提供两套原生界面：

- **普通终端 TUI**：在任何终端和纯上游 Pi 中开箱即用，采用圆角面板与宽屏双栏预览，支持常规方向键与 Vim 快捷键（`j`/`k`、`h`/`l`、`g`/`G`、`Space`、`Enter`、`n`、`H`/`Ctrl+H`/`Alt+H` 临时隐藏、`q`/`Esc`）。
- **Tern TSP 原生界面**：通过鸭子类型实现 `TspRenderable`（`renderTsp`、`handleTspEvent`、`getTspFocusId`），在 Tern 中直接渲染原生弹窗、分段式标签页、双行选项卡片、左右分栏 Markdown 预览以及非模态临时隐藏（右上角 `Hide [H]` 按钮或 `H`/`Ctrl+H`/`Alt+H`），无需在宿主里写任何插件耦合代码。

每道题均自动附带 `Type something.` 自定义回复项，并支持单题备注与全局备注。

## 超时自动选择推荐项

默认关闭（`timeoutSeconds: 0`）。可通过 `<agentDir>/mpi-ask-user-question.json` 或 `/ask-user-question` 命令开启，用于无人值守或长时间运行任务，避免因等待回答而一直阻塞：

```json
{
  "$schema": "./extensions/mpi-ask-user-question/mpi-ask-user-question.schema.json",
  "timeoutSeconds": 120,
  "fallback": "cancel"
}
```

- `timeoutSeconds`（整数 `>= 0`，默认 `0`）：无交互超时秒数，`0` 表示关闭超时。
- `fallback`（`"cancel"` | `"first"`，默认 `"cancel"`）：未作答题没有 `(Recommended)` 选项时的兜底策略（`cancel` 取消本次提问，`first` 选第 1 项）。
- 弹窗内任意用户交互（按键、点击、输入、按 `H` 隐藏或点击 Pause）都会立即停止本次倒计时。
- 超时自动提交会保留已作答题的选择，并在返回给模型的文本与 TUI/TSP 回执中显式标注 `autoSubmitted: true`（非人工确认）。

### 命令

- `/ask-user-question` 或 `/ask-user-question status`：查看当前配置与文件路径。
- `/ask-user-question config`：打开交互式设置面板（同时支持 TUI 与 Tern TSP）。
- `/ask-user-question timeout <seconds|off>`：设置超时秒数或关闭。
- `/ask-user-question fallback <cancel|first>`：设置无推荐项时的兜底策略。
- `/ask-user-question help`：查看用法。
