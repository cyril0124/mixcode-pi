# MixCode Pi (`mpi`)

[English](README.md)

基于固定版本 [Pi fork](vendor/pi) 的**多 Tab** 终端 AI 编程助手，打包为单个独立可执行文件，内置 [`pi-packages/`](pi-packages/) 中的 28 个第一方扩展。

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/cyril0124/mixcode-pi?style=for-the-badge" alt="License"></a>
  <a href="package.json"><img src="https://img.shields.io/github/package-json/v/cyril0124/mixcode-pi?style=for-the-badge" alt="Version"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/build-Bun%20%2B%20Node-black?style=for-the-badge" alt="Build: Bun + Node"></a>
  <a href="https://pi.dev"><img src="https://img.shields.io/badge/Pi-compatible-blue?style=for-the-badge" alt="Pi compatible"></a>
</p>

<p align="center">
  <img src="assets/readme-multi-tab.gif" alt="MixCode Pi 多 Tab 工作台" width="900">
</p>

> **为什么用 MixCode Pi？**
> 传统终端 AI 编程助手往往只能开一个会话：模型在写代码或跑测试时，终端被占死，没法同时排查问题、审查改动或并行开第二个任务。MixCode 把多 Tab 并发、Agent Tab 协作和完整的 Pi 扩展生态放进同一个可执行文件：多个 Agent 并行工作，Tab 之间直接派活，重启后恢复工作区布局，并直接安装社区 Pi 包（`npm:...`、自定义工具、挂件与命令）。

## 核心亮点

- **单文件安装。** `install.sh` 只在 `<prefix>/bin/` 安装一个可执行文件（默认名为 `mpi`）；Bun 和 Node/npm 仅在构建时需要，运行时无外部依赖。
- **直接使用 fork 的多 Tab 工作区。** Tab、MixCode Home、会话、主题与批处理全部由锁定的 [Pi fork](vendor/pi) 原生提供，不再维护第二套宿主 UI。
- **Tern 原生界面（TSP），覆盖桌面与手机端。** 普通终端默认走经典 TUI；在 [Tern](https://github.com/stencil-hq/tern)（含 Tern 内的 tmux 窗格与移动端）中自动握手升级为原生渲染界面，支持比例字体排版、深浅色实时同步、鼠标/触控点击、原生选择器与设置面板，以及手机端底部 Status Sheet 和全屏草稿编辑器。
- **多标签页协作。** 支持 `@tab` 补全存活的同伴标签页并注入隐藏引用上下文，配合 `mpi status` / `mpi ctl` 跨 Tab 或跨实例通信，并提供 `/copy-session-info` 复制当前会话摘要。[详情](pi-packages/mpi-ctl/README.zh.md)。
- **内置 28 个第一方扩展。** 单文件内嵌全部 `mpi-*` 扩展（同样兼容原生 [Pi](https://pi.dev)）、配套 Skill 以及 fork 的运行期文档与示例。
- **Zen、Compact 与灵活挂件布局。** 可隐藏顶部 Tab 栏保留后台状态标记，或在窄屏下折叠顶栏、底栏与边框为单行输入框，也支持把扩展挂件放进对话流尾部或右侧分栏。
- **终端优先交互。** 全屏窗口化对话与鼠标划选复制、Vim 对话浏览、`Ctrl+P` 命令面板、`$skill` / `@file` / `@tab` 补全以及 `/fzf` 路径插入。
- **声明式 Batch 自动化。** 用 Lua 或 TypeScript 一次拉起整队 Agent Tab 并分发任务，支持 `--batch-dry-run` 预演校验。
- **运行诊断与控制。** [`/tps`](pi-packages/mpi-tps/README.zh.md) 显示每轮推理速度（`tok/s`、`TTFT`、`stall`、`cost`）；[`mpi-working-timer`](pi-packages/mpi-working-timer/README.zh.md) 显示本轮耗时和长时间静默提醒；[`/session-sync`](pi-packages/mpi-session-sync/README.zh.md) 检测外部会话写入并重载；[`/system-prompt` 与 `/system-tools`](pi-packages/mpi-system-inspect/README.zh.md) 检查生效提示词和工具 token 占比；[`/transcript chatlog`](pi-packages/mpi-transcript/README.zh.md#嵌套工具调用) 查看嵌套工具调用；[`mpi-stuck-guard`](pi-packages/mpi-stuck-guard/README.zh.md#doom-loop) 防护无进展循环调用。

---

## 快速开始

构建需要 Bun、Node.js >= 22.19 和 npm（运行时不需要）：

```sh
git clone --recurse-submodules https://github.com/cyril0124/mixcode-pi.git
cd mixcode-pi
./install.sh
~/.local/bin/mpi
```

如果克隆时未加 `--recurse-submodules`，先执行 `git submodule update --init vendor/pi` 再运行 `./install.sh`。确认 `~/.local/bin` 已加入 `PATH`。后续升级执行 `git pull && git submodule update --init vendor/pi && ./install.sh`。

模型与凭据复用 Pi 标准目录（`PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`）下的 `models.json` 与 `auth.json`。内置 provider 可在程序内执行 `/login`（或命令行 `mpi auth`）登录，已有 Pi 配置可直接使用。

---

## 核心特性

### 1. 多 Tab 工作区与 MixCode Home

在同一终端并行运行多个独立 Agent 会话：`Tab` / `Shift+Tab` 轮切，`Ctrl+T` 打开模糊跳转面板，`/color` 给标签着色；在空输入框按 `Left` 可进入 **Agents 总览页**，集中查看全局 `Board` 状态条、`Working` / `Completed` / `Idle` 分组、上下文用量与实时对话预览（再按 `Left` 返回 MixCode Home，`↑`/`↓` 切换预览，`Ctrl+F` 仅看非空闲标签，`Enter` 切入选中 Agent）。标签布局、标题、颜色与未读标记跨重启持久保存。详见 [Agent Tabs](vendor/pi/docs/tabs.zh.md)、[MixCode Home](vendor/pi/docs/home.zh.md)。

<p align="center">
  <img src="assets/readme-agents.gif" alt="MixCode Agents 总览页" width="900">
</p>

### 2. Agent Tab 协作

同一实例或不同 `mpi` 实例的 Tab 之间可直接收发任务，不抢占前台键盘。在输入框用 `@tab` 补全同伴标签并注入隐藏引用上下文，或让 Agent 通过内置 `mpi-ctl` 技能调用 `mpi status` / `mpi ctl` 派活并读取回复。命令示例见[Agent Tab 协作](#agent-tab-协作)与[实例注册表、`status` 和 `ctl`](vendor/pi/docs/instance-registry.zh.md)。

<p align="center">
  <img src="assets/readme-tab-collab.gif" alt="Agent Tab 跨标签协作" width="900">
</p>

### 3. Tern 原生界面（TSP）：桌面与手机触控

在 [Tern](https://github.com/stencil-hq/tern)（含 Tern 内的 tmux 窗格）中启动时，`mpi` 会自动完成 Tern Surface Protocol（TSP）握手，无需额外配置即可从字符网格切换为原生界面：比例字体 Markdown 排版、折叠工具卡片、可点击的模型与思考档位胶囊、原生模型选择器 / 命令面板 / 设置面板，以及随系统实时切换的深浅色外观。在普通终端里则继续运行经典 TUI。

<p align="center">
  <img src="assets/readme-tsp-desktop.gif" alt="MixCode Pi Tern TSP 桌面端对话、原生选择器与深浅色同步" width="900">
</p>

多 Tab 标签栏与全屏 **Agents 总览页** 同样原生映射到 TSP：顶部彩色标签带实时运行动画，支持 `Ctrl+T` 模糊跳转、全局 Board 与上下文用量条以及结构化对话预览。

<p align="center">
  <img src="assets/readme-tsp-agents.gif" alt="MixCode Pi Tern TSP 多标签栏与 Agents 总览页" width="900">
</p>

在手机宽度视口（Tern 移动端远程连接）下，界面会自动切换为紧凑底栏，点击展开底部 **Status Sheet**，配合触控选择器、侧滑挂件抽屉与全屏 **Draft Editor** 完成输入与操作。8 个内置扩展（`mpi-ask-user-question`、`mpi-bash`、`mpi-cron`、`mpi-permission`、`mpi-processes`、`mpi-prompt-history`、`mpi-swarm`、`mpi-todo`）通过 `renderTsp` 提供原生浮层或挂件。没有实现 `renderTsp` 的扩展会自动回退到终端渲染。

<p align="center">
  <img src="assets/readme-tsp-mobile.gif" alt="MixCode Pi Tern TSP 手机端 Status Sheet、模型选择器与全屏草稿编辑器" width="360">
</p>

### 4. Pi 生态兼容与 28 个内置扩展

可用 `mpi install` 或 `settings.json` 中的 `packages` 直接安装社区扩展（如 `npm:@tintinweb/pi-subagents`），也可直接使用内置的 28 个 `mpi-*` 扩展：

- [`mpi-ask-user-question`](pi-packages/mpi-ask-user-question/README.zh.md)：结构化用户问答工具（`ask_user_question`），同时提供普通终端 TUI 与 Tern TSP 原生界面。
- [`mpi-auto-rename`](pi-packages/mpi-auto-rename/README.zh.md)：根据上下文自动生成会话标题（`/auto-rename`）。
- [`mpi-bg-compact`](pi-packages/mpi-bg-compact/README.zh.md)：用 `/bg-compact config` 保存后台摘要的默认开关、模型和推理强度，或用 `/bg-compact on` 只为当前会话开启。状态栏显示距离预生成或自动压缩还剩多少 token。用 `/bg-compact` 查看本次会话的触发次数和摘要命中率。
- [`mpi-bash`](pi-packages/mpi-bash/README.zh.md)：长命令自动转入后台并在结束后通知，配套 `/bash-jobs` 查看日志，支持 Tern TSP 原生挂件与日志浮层。
- [`mpi-batch-skill`](pi-packages/mpi-batch-skill/README.zh.md)：编写与校验 Batch 脚本的内置技能（`$mpi-batch`、`/skill:mpi-batch`）。
- [`mpi-codex-relay`](pi-packages/mpi-codex-relay/README.zh.md)：使用本地 Codex 凭据接入中转服务的 Codex 风格端点（`codex-relay` provider）。
- [`mpi-command-router`](pi-packages/mpi-command-router/README.zh.md)：通过按次注入的 `PATH` 包装器，将指定 Bash 命令路由到自定义脚本或程序。
- [`mpi-cron`](pi-packages/mpi-cron/README.zh.md)：持久化定时任务（`/cron`、`cron` 工具）与临时循环（`/loop 5m /review`）共用管理浮层和底部挂件，均支持 Tern TSP 原生渲染。
- [`mpi-ctl`](pi-packages/mpi-ctl/README.zh.md)：`@tab` 补全、隐藏引用上下文、内置 `mpi-ctl` 协作技能（`mpi status` / `mpi ctl`）及 `/copy-session-info`。
- [`mpi-diff-viewer`](pi-packages/mpi-diff-viewer/README.zh.md)：终端 Diff 查看器，支持行级批注与结构化跟进提示（`/diff`）。
- [`mpi-fzf`](pi-packages/mpi-fzf/README.zh.md)：用 `/fzf` 在光标处插入文件或目录的相对路径。
- [`mpi-goal`](pi-packages/mpi-goal/README.zh.md)：长任务目标追踪，支持渐进式工具加载与执行预算。
- [`mpi-herdr-report`](pi-packages/mpi-herdr-report/README.zh.md)：向 Herdr 窗格上报运行、空闲与阻塞状态（`HERDR_ENV=1`）。
- [`mpi-model-attach`](pi-packages/mpi-model-attach/README.zh.md)：按当前模型增删 Skill 并加载额外扩展（`/model-attach`）。
- [`mpi-permission`](pi-packages/mpi-permission/README.zh.md)：细粒度 `allow` / `ask` / `deny` 工具调用权限规则（`/permission`），支持 Tern TSP 原生规则管理界面。
- [`mpi-processes`](pi-packages/mpi-processes/README.zh.md)：通过 `process` 工具管理长期运行的服务和监听任务。用 `/ps` 查看进程、发送输入或停止任务，经典 TUI 和 Tern TSP 在有进程记录时显示一行状态，点击即可展开实时日志。
- [`mpi-prompt-history`](pi-packages/mpi-prompt-history/README.zh.md)：提示词历史记录与交互浏览器，正则搜索实时高亮匹配文本（`/prompt-history`，`Ctrl+G` 切换范围），支持 Tern TSP 原生浏览器界面。
- [`mpi-restart`](pi-packages/mpi-restart/README.zh.md)：安装新版后，在 Agent 标签页输入 `/restart`，在原 Linux 终端重启并恢复已保存的会话。`/restart --force` 只跳过子进程检查。
- [`mpi-session-sync`](pi-packages/mpi-session-sync/README.zh.md)：轮询当前会话文件的外部写入，支持手动重载或定时自动同步（`/session-sync`）。
- [`mpi-skill-refs`](pi-packages/mpi-skill-refs/README.zh.md)：行内 `$skill` 模糊补全与提示词展开。
- [`mpi-subagent-watchdog`](pi-packages/mpi-subagent-watchdog/README.zh.md)：后台子代理连续 5 分钟没有活动时提醒主代理，不会自动停止任务。
- [`mpi-stuck-guard`](pi-packages/mpi-stuck-guard/README.zh.md)：拦截超大递归搜索，识别无进展重复调用、Provider 流停滞和反复参数校验失败（`/stuck-guard`）。
- [`mpi-swarm`](pi-packages/mpi-swarm/README.zh.md)：用 `/swarm` 并行创建具名 worker，通过共享看板协作。若 Git 检查阻止关闭，可逐个查看工作区里的文件，再决定是否丢弃改动。
- [`mpi-system-inspect`](pi-packages/mpi-system-inspect/README.zh.md)：查看实际生效的系统提示词、已启用工具定义及 token 占比（`/system-prompt`、`/system-tools`）。
- [`mpi-todo`](pi-packages/mpi-todo/README.zh.md)：用 `todo` 分阶段记录计划，输入 `/todo` 编辑清单。经典终端显示任务树，支持清单组件的 Tern 可直接点开查看。
- [`mpi-tool-display`](pi-packages/mpi-tool-display/README.zh.md)：工具调用与思考块的紧凑分组渲染。
- [`mpi-tool-toggle`](pi-packages/mpi-tool-toggle/README.zh.md)：按需对模型隐藏或恢复指定工具（`/tool-toggle`）。
- [`mpi-tps`](pi-packages/mpi-tps/README.zh.md)：状态行展示可配置的每轮推理指标（默认 `tok/s` 与 `TTFT`，可选 `stall`、`duration`、`tokens`、`cost`），支持 `/tps` 与 `mpi-tps.json`。
- [`mpi-transcript`](pi-packages/mpi-transcript/README.zh.md)：用 nvim、vim 或内置查看器查看实际上下文、含嵌套工具调用的对话记录、Thinking 与最新回复（`/transcript`）。
- [`mpi-working-timer`](pi-packages/mpi-working-timer/README.zh.md)：底栏显示本轮耗时，连续 30 秒没有活动时加上静默时长。

<p align="center">
  <img src="assets/readme-right-widget.gif" alt="扩展侧栏" width="900">
</p>

### 5. 内联、停靠与右侧分栏挂件

扩展挂件默认渲染在对话流尾部（随滚动移出或回到视野），可通过 `/toggle-inline-widgets` 按标签页切回输入框上方固定停靠，或用 `/widgets` 折叠与展开。空输入框按 `Right` 可将所有挂件切到可调宽度的右侧分栏。详见[内联挂件](vendor/pi/docs/inline-widgets.zh.md)、[挂件布局与侧边栏](vendor/pi/docs/widget-layout.zh.md)。

<p align="center">
  <img src="assets/readme-inline-widget.gif" alt="内联挂件模式" width="900">
</p>

### 6. Vim 模式对话浏览

将全屏对话流切为只读模态视图：`j`/`k` 滚动、`Ctrl+U` / `Ctrl+D` 翻页、`gg`/`G` 跳至首尾，`Right` / `Shift+Right` 配合右下角 `User Messages` 预览面板在用户提问间跳转。使用 `/vim` 或空队列时连按 `Ctrl+U`、`u` 进入，`q` 退出。详见 [Vim 模式](vendor/pi/docs/vim-mode.zh.md)。

<p align="center">
  <img src="assets/readme-vim.gif" alt="Vim 模式" width="900">
</p>

### 7. Zen 专注模式与后台状态标记

`/toggle-zen-mode` 隐藏顶部 Tab 栏。后台非空闲标签会在顶部分割线左侧显示紧凑状态标记（`⠋ ⠙ ⠹` 运行、`?` 等待输入、`✓` 完成未读、`×` 报错），隐藏 Tab 栏后仍可用 `Ctrl+T` 切换标签。详见 [Zen 模式](vendor/pi/docs/zen-mode.zh.md)。

<p align="center">
  <img src="assets/readme-zen.gif" alt="Zen 模式" width="900">
</p>

### 8. Compact 紧凑模式

在窄屏或分屏终端下用 `/toggle-compact-mode` 腾出更多对话区行数。该模式隐藏顶部 Tab 栏、输入坞底栏、用户消息时间戳和输入框边框，将输入框收成无边框单行左侧竖条（`▎`）；末行右侧空白区依次展示运行状态、后台标签标记、短模型名、上下文进度条与模式徽标，随着草稿变长按优先级自动让位。切换标签页时会弹出简短 Toast 提示当前焦点标签。

<p align="center">
  <img src="assets/readme-compact.gif" alt="Compact 紧凑模式" width="900">
</p>

### 9. 行内 Skill 引用与补全

在输入框中键入 `$` 即可模糊补全项目、全局及已安装包提供的 Skill，提交时自动展开对应说明。设置 `MPI_PROJECT_SKILLS_ONLY=1`（以及 `MIXCODE_PROJECT_SKILLS_ONLY=1` 限制 `$` 扫描）可将 Skill 范围锁定在当前工作目录内。详见 [`mpi-skill-refs`](pi-packages/mpi-skill-refs/README.zh.md)、[Skill 隔离](vendor/pi/docs/skill-isolation.zh.md)。

<p align="center">
  <img src="assets/readme-skill.gif" alt="Skill 引用" width="900">
</p>

### 10. 命令面板

按 `Ctrl+P` 模糊检索并执行内置命令、扩展命令、Skill 命令和提示词模板，执行完毕后保留输入框原有草稿。详见[命令面板与退出确认](vendor/pi/docs/command-palette.zh.md)。

<p align="center">
  <img src="assets/readme-command-palette.gif" alt="Command Palette" width="900">
</p>

### 11. Batch 批量自动化

用一个 Lua 或 TypeScript 脚本批量打开多个 Agent Tab，各自指定工作目录、模型、思考档位以及单条或多轮 `prompts`。在交互界面内执行 `/batch script.ts -- <args>`，或通过命令行 `mpi --batch script.ts -- <args>` 启动。先用 `--batch-dry-run` 打印执行计划并校验，不启动 TUI 也不写状态：

```sh
$ mpi --batch examples/batch/monorepo.ts --batch-dry-run -- packages/core packages/cli
Batch dry-run: 3 request(s)
1. name=core-lint thinking=low workdir=packages/core
   prompt: Run lint and typecheck for the `core` package. Fix all errors without changing behavior.
2. name=cli-lint thinking=low workdir=packages/cli
   prompt: Run lint and typecheck for the `cli` package. Fix all errors without changing behavior.
3. name=summary
   prompt: Summarize lint results across 2 package(s) in /repo.
```

[`examples/batch/`](examples/batch/) 目录下提供 14 个可直接运行的示例脚本。详见 [Batch 脚本](vendor/pi/docs/batch-scripts.zh.md)。

<p align="center">
  <img src="assets/readme-batch.gif" alt="Batch 批量自动化" width="900">
</p>

---

## 常用 Slash 命令与快捷键

在输入框键入 `/` 或按 `Ctrl+P` 可浏览全部命令。下表列出多标签操作中最常用的命令，完整列表见 [Agent Tabs](vendor/pi/docs/tabs.zh.md)：

| 命令 | 作用 |
| --- | --- |
| `/new-session [title]` | 新开一个 Agent 标签页；加 `--no-focus` 则焦点留在当前标签。 |
| `/clone` | 把当前分支复制到新标签页，两个标签各自继续对话。 |
| `/jump` | 打开 Tab 跳转面板（等同 `Ctrl+T`）。 |
| `/tab <序号\|标题>` | 直接聚焦某个已打开的标签页。 |
| `/close-session` / `/delete-session` | 关闭当前标签页：前者保留会话文件，后者移入回收站。 |
| `/resume` | 在独立标签页中打开历史会话。 |
| `/rename <title>` / `/color [name]` | 重命名当前标签页，或设置标签颜色。 |
| `/save-tabs [path]` / `/load-tabs [path\|name]` | 把标签布局保存为 `.tabs.json` 文件，或从中恢复。 |
| `/toggle-zen-mode` / `/toggle-compact-mode` | 隐藏 Tab 栏，或把界面收成无边框单行。 |

常用键位速查，完整绑定与自定义方式见应用内 `/hotkeys` 或[快捷键文档](vendor/pi/docs/keybindings.zh.md)：

| 快捷键 | 作用域 | 动作 | 说明 |
| --- | --- | --- | --- |
| `Tab` / `Shift+Tab` | 全局 | 下一个 / 上一个 Tab | 在 `[Home, ...agents]` 间轮切；Zen 模式下屏蔽（改用 `Ctrl+T`）。 |
| `Ctrl+P` | 全局 | 命令面板 | 模糊检索并执行 Slash 命令。 |
| `Ctrl+T` | 全局 | Tab 跳转面板 | 搜索跳转至任意打开的标签页，`Ctrl+F` 过滤非空闲标签。 |
| `Ctrl+Q` | 全局 | 退出确认 | 确认后退出（Windows/WSL 下为 `Ctrl+Shift+Q`）。 |
| `Ctrl+U` | 输入框 / 队列 | 取出队列 / 进入 Vim | 有排队消息时取出编辑（双队列非空时按 `s`/`f` 选择）；无排队消息时预备进入 Vim（按 `u` 确认）。 |
| `Alt+T` | 全局 | 切换思考档位 | 循环切换思考等级（原 `Shift+Tab` 已改绑为切换上一个 Tab）。 |
| `Left` | 空输入框 | Home / Agents | 从 Agent 标签打开 Agents 总览，或从 Agents 返回 MixCode Home。 |
| `Right` | 空输入框 | 扩展侧边栏 | 展开或收起右侧扩展挂件分栏。 |
| `Escape` | 全局 | 智能返回 | 关闭浮层或提示条，或在运行中中断当前回合。 |
| `!` | 编辑器 | Bash 命令 | 直接在输入框执行单行 Shell 命令。 |
| `$` | 编辑器 | Skill 补全 | 通过 `mpi-skill-refs` 补全项目、全局与包内 Skill。 |
| `@` | 编辑器 | 文件 / Tab 补全 | 补全工作区文件路径与存活同伴标签标题。 |

---

## 安装与开发

### 安装独立可执行文件

在包含 `vendor/pi` 子模块的检出目录中执行：

```sh
git submodule update --init vendor/pi
./install.sh
~/.local/bin/mpi
```

- `./install.sh --prefix /自定义目录` 安装到 `/自定义目录/bin/mpi`。
- `--name custom-mpi` 安装到 `/自定义目录/bin/custom-mpi`（仅改文件名，不改程序内部的 `mpi` 标识）。
- `VENDOR_PI=/path/to/pi ./install.sh` 改用指定的本地 Pi fork 目录替代 `vendor/pi`。

每次构建 fork 都需联网刷新并校验模型目录，刷新失败则停止构建。安装后的可执行文件不依赖源码目录或外部资源文件。Linux 启动时将运行资源解包到 `$XDG_CACHE_HOME/mpi/tmp/mixcode-pi-*`（未设置或非绝对路径时默认 `~/.cache/mpi/tmp/mixcode-pi-*`），正常退出自动清理本次临时目录；macOS 和 Windows 使用系统临时目录。内置扩展与 fork 专用文档保存在 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）下的 `extensions/` 和 `mixcode-docs/`。

### 本地开发与发布

```sh
git submodule update --init vendor/pi
./run.sh
```

- `./run.sh` 在输入变更后增量构建 fork 与本地二进制（`dist/mpi`），并在锁文件校验和一致时复用已安装的 fork 依赖。
- `bun run check` 执行完整构建、刷新本地 SDK 依赖、类型检查、Lint 与扩展测试。
- `./release.sh` 交叉编译各平台单文件可执行程序（见 `./release.sh --help` 与 [`.github/workflows/release.yml`](.github/workflows/release.yml)）。
- 升级 Pi 时，先更新 fork 仓库再推进这里的 `vendor/pi` 子模块提交，不在本仓库修补 registry 包。

---

## 常用命令行用法

```sh
mpi                             # 在当前目录启动交互界面
mpi --batch script.ts -- arg1   # 执行批处理脚本（.lua 或 .ts）
mpi --batch script.ts --batch-dry-run
mpi --print "..."               # 非交互模式执行单次提示
mpi --list-models               # 列出可用模型后退出
mpi status                      # 查看运行中的实例与 Tab 状态
mpi ctl --help                  # 控制存活实例或指定 Tab
mpi auth --help                 # 管理 provider 凭据
mpi mcp --help                  # 管理 MCP 服务器
```

## Agent Tab 协作

Agent Tab 可通过权限为 `0600` 的 Unix socket，使用 `mpi status` / `mpi ctl` 驱动当前或其它存活 `mpi` 实例：向同伴 Tab 发送提示词或 Slash 命令（不抢焦点）、等待完成并读取回复；跨实例时指定 `--pid` 或 `--workdir`。

```sh
mpi status --json
mpi ctl --tab Agent-01 send-prompt '/compact'
mpi ctl --workdir ~/other-proj --tab Reviewer send-prompt 'review the diff'
mpi ctl --tab Agent-01 wait && mpi ctl --tab Agent-01 last-message
```

完整技能说明见 [`pi-packages/mpi-ctl/skills/mpi-ctl/SKILL.md`](pi-packages/mpi-ctl/skills/mpi-ctl/SKILL.md)（运行时安装于 `<agentDir>/extensions/mpi-ctl/skills/mpi-ctl/SKILL.md`）。设计受 [Herdr](https://herdr.dev) 启发。

---

## 文档导航

宿主行为文档位于 [`vendor/pi/docs/`](vendor/pi/docs/README.zh.md)，扩展行为文档位于各自 [`pi-packages/`](pi-packages/) 子目录。

- [Fork 文档总览](vendor/pi/docs/README.zh.md)
- [Agent Tabs（多标签页）](vendor/pi/docs/tabs.zh.md)
- [MixCode Home](vendor/pi/docs/home.zh.md)
- [快捷键](vendor/pi/docs/keybindings.zh.md)
- [命令面板与退出确认](vendor/pi/docs/command-palette.zh.md)
- [Vim 模式](vendor/pi/docs/vim-mode.zh.md)
- [Zen 模式](vendor/pi/docs/zen-mode.zh.md)
- [内联挂件](vendor/pi/docs/inline-widgets.zh.md)
- [挂件布局与侧边栏](vendor/pi/docs/widget-layout.zh.md)
- [窗口化对话](vendor/pi/docs/windowed-transcript.zh.md)与[鼠标划选](vendor/pi/docs/mouse-selection.zh.md)
- [输入卡片](vendor/pi/docs/input-dock.zh.md)、[图标](vendor/pi/docs/icons.zh.md)与[思考尾部预览](vendor/pi/docs/thinking-tail-preview.zh.md)
- [控制台历史](vendor/pi/docs/console-history.zh.md)与[Provider 错误诊断](vendor/pi/docs/provider-errors.zh.md)
- [Batch 脚本](vendor/pi/docs/batch-scripts.zh.md)
- [Skill 隔离](vendor/pi/docs/skill-isolation.zh.md)
- [实例注册表、`status` 和 `ctl`](vendor/pi/docs/instance-registry.zh.md)
- [Herdr 窗格状态上报](vendor/pi/docs/herdr.zh.md)
- [与上游 Pi 的差异](vendor/pi/docs/upstream-drift.zh.md)

旧版源码构建与已移除的宿主实现保留在 `master` 分支的 Git 历史中。

---

## 关于本项目

这是一个由 AI 参与开发并日常用于开发 `mpi` 本身的项目。如果你只对独立扩展感兴趣，可以直接查看 [`pi-packages/`](pi-packages/)，所有 `mpi-*` 包在原生 [Pi](https://pi.dev) 上也能使用。

本项目基于 [MIT License](LICENSE) 开源。

## 致谢

- [Pi](https://pi.dev)（Mario Zechner，[earendil-works/pi](https://github.com/earendil-works/pi)）。MixCode 构建在 Pi 的 Agent 内核、扩展系统与 TUI 工具链（`pi-coding-agent`、`pi-tui`、`pi-ai`、`pi-agent-core`）之上。
- [Tern](https://github.com/stencil-hq/tern)（Stencil）。MixCode 的桌面与手机端原生界面基于 Tern 与 Tern Surface Protocol（TSP）实现。
