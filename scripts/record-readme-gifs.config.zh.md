# GIF 录制脚本模型配置

[English](record-readme-gifs.config.md)

将 `scripts/record-readme-gifs.example.json` 复制为 `scripts/record-readme-gifs.local.json`，把占位符替换成实际使用的 provider 和 model ID。该本地文件已被 Git 忽略。运行 `python3 scripts/record-readme-gifs.py` 录制全部场景，或在命令末尾追加场景名（例如 `zen`）单独录制。

本地 JSON 只接受 `provider` 和 `model` 两个字段，且必须是非空字符串。`MIXCODE_GIF_PROVIDER` 和 `MIXCODE_GIF_MODEL` 环境变量可覆盖对应字段。脚本不内置默认模型；若两个环境变量均已设置，则无需创建本地 JSON。出现无效 JSON、未知字段、错误类型或最终缺少有效配置时，脚本会在录制开始前直接退出；即使设置了环境变量覆盖，格式错误的本地文件仍会被拒绝。

不要在这里填写 API Key。鉴权直接复用现有 agent 目录。脚本启动时不会打印配置好的 provider/model ID，但工具诊断、模型输出或录制的界面中仍可能带出隐私信息，发布前请先检查生成的 GIF。

## 录制环境与资源

运行前需要安装 `python3`、`git`、`bun`、`tmux`、`asciinema` 和 `agg`。演示项目位于 `demo/readme-todo/`。脚本通过 `./run.sh --version` 增量构建 `dist/mpi`，并将 GIF 写入 `assets/readme-<shot>.gif`（设置了 `MIXCODE_GIF_OUT_DIR` 时输出到该目录）。

每个场景都在独立的临时目录和独立 tmux server 中运行，生成精简 `tmux.conf`（开启 `extended-keys`、`csi-u` 并关闭 `status`），并在 `PATH` 最前注入指向 `dist/mpi` 的临时 `bin/mpi` 软链接。脚本从 `MIXCODE_GIF_SOURCE_AGENT_DIR`（默认 `~/.pi/agent`）软链接 `auth.json`、`keys` 和 `models.json`；相对路径按启动目录解析，支持展开 `~`，源文件留在仓库之外。`dist/mpi` 启动时会自动把内置 `mpi-*` 扩展安装到临时 `PI_CODING_AGENT_DIR`。Widget 场景还会链接源 agent 目录的 `npm` 和 `node_modules`，以加载 `npm:@tintinweb/pi-tasks`。

录制环境固定设置 `MPI_DISPLAY_MODEL=demo/model`、`MPI_DISPLAY_THINKING=Off`、`MPI_DISPLAY_WORKDIR=/demo/todo`、`MPI_PROJECT_SKILLS_ONLY=1` 和 `MIXCODE_PROJECT_SKILLS_ONLY=1`，预先信任临时工作目录（`defaultProjectTrust: "always"`），并关闭 Home 启动动画（`ui.homeAnimation: false`）。由于 fork 默认开启内联 widget，`right-widget` 和 `inline-widget` 场景会先以 `ui.inlineWidgets: false` 启动。

`agents`、`vim`、`compact`、`inline-widget` 和 `skill` 场景会在临时 agent 目录中加载 `scripts/readme-recorder-observer.ts`。所有等待完成的模型回合均按顺序执行（包括 `agents` 场景的多标签预置）：提交提示前脚本写入请求 ID，observer 在 `before_agent_start` 绑定该 ID，仅在 `agent_settled`（含重试和自动续跑结束后）写出最终回复。状态文件只存在于场景的私有临时目录中，结束后随之清理。

每次模型请求限时 120 秒。旧回复、用户输入回显或 `Working` 文案都不会被误判为完成；报错、取消、截断或空回复均会令场景失败。预置对话要求每轮至少返回 5 行非空内容以确保对话高度超出视口，`tab-collab` 场景要求同伴标签显示完成标记（`✓ Reviewer`）、输出两条未完成的演示 TODO 标题且 `Lead` 回到空闲状态，`skill` 场景要求最终答复包含两条未完成的演示 TODO 标题，widget 场景要求侧栏或内联区域出现任务内容，标签页聚焦超时同样判为失败。

录制完成、失败或收到 SIGINT / SIGTERM 时，脚本会终止自身拉起的进程组和专属 tmux server，再清理临时鉴权链接、会话和 cast 文件，不影响其他 tmux server 或源鉴权文件（SIGKILL 或机器故障除外）。只有全部请求场景都成功时，脚本才会写入成功时间戳。

## Tern TSP GIF 录制

`python3 scripts/record-tsp-gifs.py` 用于录制 3 个 Tern Surface Protocol（TSP）展示场景（`desktop`、`agents`、`mobile`），输出到 `assets/readme-tsp-<shot>.gif`（设置了 `MIXCODE_GIF_OUT_DIR` 时写入该目录）。可在命令末尾追加场景名按需录制，例如 `python3 scripts/record-tsp-gifs.py desktop mobile`。

前置依赖：`python3`（含 Pillow / `PIL`）、`git` 以及 `PATH` 中的 `tern`（不需要 `ffmpeg`）。它复用同一份 `scripts/record-readme-gifs.local.json` 以及 `MIXCODE_GIF_PROVIDER`、`MIXCODE_GIF_MODEL`、`MIXCODE_GIF_SOURCE_AGENT_DIR`、`MIXCODE_GIF_OUT_DIR` 环境变量，默认通过 `./run.sh --version` 构建并使用 `dist/mpi`（可用 `MIXCODE_TSP_GIF_BIN` 覆盖）。

为防止原生 TSP 选择器与浮层泄露私有中转名、真实模型 ID 或本机路径，脚本会启动本地 `127.0.0.1` 别名反代，将公开演示目录（`anthropic`/`openai`/`google`）双向改写为实际配置的上游模型；工作区运行在隔离的 `HOME/projects/demo-todo` 下，并裁去 Tern 外部工具栏（桌面 39 px、手机 52 px）。关键帧全部经过 `tern ctl tree` 文本脱敏门禁，只要画面出现任意私有 provider 名、上游模型 ID、系统用户名、`/tmp/` 路径或控制台警告就会直接失败，不写出脏 GIF。
