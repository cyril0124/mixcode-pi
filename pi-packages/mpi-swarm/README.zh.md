# mpi-swarm

[English](README.md)

面向 MixCode（`mpi`）与 Pi 的多 Agent 共享消息板协作插件，集成 `mpi` 原生 Multi-Tab 特性。

## 核心能力

- **融合原生 Multi-Tab 与多 Swarm 视觉分组**：在 MixCode（`MIXCODE=1`）下，每个新增 worker 自动以独立后台标签页（`S:<name>`）创建并紧邻协调者排列，同组协调者与 worker 自动分配专属标签颜色（复用原生 `/color`，`/swarm close` 时自动恢复）。当多个标签同时开启多个 Swarm 时，自动切换为带编号前缀（`S1:<name>`、`S2:<name>`），且任意 worker 标签内的底部 Widget 与看板均标明归属（`you: @<name> · coord: <tab>`）并支持一键跳回对应协调者。
- **共享消息板与 `@mention` 唤醒**：所有成员共享 `<CONFIG_DIR_NAME>/swarm/<id>/board.jsonl`。只有被显式 `@<worker>`、`@coordinator` 或 `@all` 提及的成员会被唤醒，其余成员处于零消耗的 `waiting` 状态。
- **三种工作区隔离**：
  - `inherit`：共用当前目录（适合只读审查、验证）。
  - `share`：在 `.mpi-swarm-workspaces/<swarmId>/<worker>` 下自动建独立 `git worktree` 和分支（适合并行改代码和构建）。
  - `branch`：独立 `git clone` 副本。
- **模型热切与上下文分叉**：支持创建时指定模型、对 `waiting`/`stopped` 成员或分组原地热切模型并保留上下文，以及从 `coordinator` 或现有 worker 分叉对话历史（`fork`）。
- **经典 TUI 与 TSP 双端一致**：底部摘要 Widget 与交互式 Board/Roster 浮层均实现原生 TSP 语义节点（支持桌面与手机视口触控操作），经典 TUI 支持完整 vim 键位（`j`/`k`、`h`/`l`、`Ctrl+D`/`Ctrl+U`、`g`/`G`、`/`、`q`）。
- **压缩自愈与卡死看门狗**：
  - 触发 `session_compact` 上下文压缩后，下一轮自动注入一次性的隐藏 `<mpi-swarm-identity>` 锚点（包含角色名、独立分支/目录、最近消息与回帖协议），防止压缩后丢失角色与工作区上下文，稳态轮次零额外注入，不破坏 Prompt Cache。
  - 内置零 token Watchdog 基于工具/回合事件心跳检测 `needs-input`（等待交互超 45 秒；用户正在查看该标签页时自动抑制 LLM 唤醒）、`stalled`（超 5 分钟无进展）、`error`（标签页报错）、`stopped`（标签页连续缺失 15 秒，且距实例注册已满 30 秒；宽限期内加载中的标签页保留原状态）和 `silent-finish`（初始任务或带 `expectReply: true` 的 `swarm_post` 派发结束 10 秒后仍未发帖；普通 @ 提及只唤醒成员），并在异常时附带 `peek` 摘要唤醒协调者一次；支持一键/快捷键软中断（`/swarm interrupt <名称|all>`）与强制清理（`--force` / `force: true`）。
- **纯 Pi 兼容降级**：脱离 MixCode 运行时，自动降级为进程内 `createAgentSession` worker。

## 工具

两个工具均以 `defaultActive: false` 注册，运行 `/swarm` 或加入活跃 swarm 时才会激活。执行 `/swarm close` 后保留工具声明，避免影响提示词缓存。工具激活后，`add` 和 `title` 可以启动新 swarm，`models` 只列出可用模型，不会启动 swarm。其余操作需要已有活跃 swarm。

- `swarm`：管理 swarm 生命周期（`status`、`models`、`add`、`model`、`peek`、`diff`、`merge`、`interrupt`、`kill`、`title`）。每次 `add` 创建一个 worker。要并行分工，可以同时调用多次 `add`，分别指定 `name`（如 `frontend`、`backend`）和任务说明 `brief`。每个 worker 都可以单独设置工作区 `workspace`、模型 `model` 和会话来源 `fork`。
- `swarm_post`：在共享消息板发帖，并仅唤醒被 `@` 提及的成员。

## 命令

- `/swarm` 或 `/swarm board`：打开共享消息板与成员面板浮层。
- `/swarm <目标>`：启动 swarm 并让当前会话作为协调者拆解派发。
- `/swarm status`：查看成员与消息板概况。
- `/swarm peek <名称>`：不抢焦点查看指定 worker 最近一次工具调用、最新回复、卡死/阻塞/报错时的屏幕尾段，以及按需翻档用的 `sessionFile` 路径。
- `/swarm diff <名称>`：查看隔离工作区（`share` / `branch`）中的未合并提交与文件改动统计。
- `/swarm merge <名称>`：将隔离工作区中已提交的分支安全合入主分支 `HEAD`（若遇冲突自动中止，不污染工作区）。
- `/swarm title <名称>`：重命名 swarm。
- `/swarm post <内容>`：向消息板发帖（如 `/swarm post @worker-1 跑一下测试`）。
- `/swarm interrupt <名称|all>`：软中断运行中或卡死的 worker，保留其对话与隔离工作区。
- `/swarm kill <名称|all> [--force|-f]`：终止指定 worker、`<前缀>-*` 分组或 `all`（一键结束整个 swarm 并隐藏底部 Widget）。若隔离工作区存在未提交或未合并的 git 变更会拒绝销毁，传入 `--force` / `-f` 可先软中断卡死标签页再强制清理。
- `/swarm close [--force|-f]`：`/swarm kill all` 的别名。
- `/swarm help` / `/swarm --help` / `/swarm -h`：显示帮助。

在交互界面执行 `kill` 或 `close` 时，如果 Git 检查未通过，所有标签页都会保留。面板列出受影响的成员、文件路径和未合并的提交数。用 `j` / `k` 选择成员，`/` 筛选，`Tab` 切换列表和详情。筛选不会改变关闭范围。按 `F` 进入二次确认，按 `Esc` 取消。只有按 `Shift+Y` 或点击 **Discard and close** 才会强制清理。命令中直接指定 `--force` 会跳过检查和确认。
