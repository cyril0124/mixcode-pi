# mpi-ask-user-question

注册 `ask_user_question` 工具，用于在需求不明确时一次向用户提出 1-4 个结构化问题（每题 2-4 个选项），同时提供两套原生界面：

- **普通终端 TUI**：在任何终端和纯上游 Pi 中开箱即用，采用圆角面板与宽屏双栏预览，支持常规方向键与 Vim 快捷键（`j`/`k`、`h`/`l`、`g`/`G`、`Space`、`Enter`、`n`、`H`/`Ctrl+H`/`Alt+H` 临时隐藏、`q`/`Esc`）。
- **Tern TSP 原生界面**：通过鸭子类型实现 `TspRenderable`（`renderTsp`、`handleTspEvent`、`getTspFocusId`），在 Tern 中直接渲染原生弹窗、分段式标签页、双行选项卡片、左右分栏 Markdown 预览以及非模态临时隐藏（右上角 `Hide [H]` 按钮或 `H`/`Ctrl+H`/`Alt+H`），无需在宿主里写任何插件耦合代码。

每道题均自动附带 `Type something.` 自定义回复项，并支持单题备注与全局备注。
