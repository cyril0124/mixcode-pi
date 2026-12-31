# mpi-tool-display

[English](README.md)

为 `bash`、`read`、`edit`、`write` 与 Thinking 块提供 render-only 转写展示。原生工具定义、ownership、执行逻辑、settings 和会话环境保持不变。可选的全局调试设置可在每个工具调用下追加格式化 JSON 参数。

## 行为

| 界面                   | 折叠态 / 空闲态                                                                                                           | 展开态 / 运行态                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `bash`                 | 一行：`bash <label>`、命令的 dim 摘录，加右对齐的状态 meta；结果区为空。失败时在行下方保留其尾部输出。详见「bash 折叠行」 | 10 帧 spinner + 运行耗时；实时输出不折叠；展开预览上限 4000 行 |
| `read`                 | `↳ loaded N lines • Ctrl+O to expand`                                                                                     | 展开预览上限 4000 行                                           |
| `read` 指向 `SKILL.md` | `[skill] <父目录>`；折叠结果为空                                                                                          | 文件正文                                                       |
| `edit`                 | diff 折叠上限为换行前的 24 个内容行，超出部分给出提示                                                                     | 运行中显示 pending diff；展开上限为 4000 个终端行              |
| `write`                | 基于执行前内容显示覆写 diff；新文件显示为纯新增；diff 上限与 `edit` 相同                                                  | 运行中显示 pending diff；展开上限为 4000 个终端行              |
| Thinking               | 带主题色的 `Thinking:` 前缀                                                                                               | 流式更新持续保留标签                                           |

调用行格式为 `bash <label>`、`read path[:range]`、`edit path (N lines)` 和 `write path (N lines • size)`，行首的词始终是工具名。展开一行（点击或 `ctrl+o`）后回到 shell 形式：`$ <command>`。展开提示跟随用户配置的 `app.tools.expand` 键位；文中示例使用默认的 `ctrl+o`。

### bash 折叠行

无论 label 多长、终端多窄，折叠行始终恰好一行。label 优先级最高：只要还有 meta 部分能与它同行，label
就不会少一列；只有其他部分全部舍弃之后，label 才开始被省略。meta 逐项舍弃，顺序是：`ctrl+o`，然后
`timeout Ns` 与 `shell <path>`，然后输出行数，然后耗时，最后舍弃整个状态。命令摘录优先级最低，只占
label 和 meta 剩下的列。

label 就是调用自己的 `description` 参数（折叠行开启时 `mpi-bash` 要求提供它），没有该参数时退回到截断后的命令：

| label 来源                         | 该行                                |
| ---------------------------------- | ----------------------------------- |
| 调用自己的 `description` 参数      | `bash Find callers of the parser`   |
| 没有该参数的调用退回到截断后的命令 | `bash rg -n parser src \| head -30` |

行内 label 之后还有命令的 dim 单行摘录，连续空白会折叠成一个空格：

```text
bash Find callers of the parser  rg -n parser src | head -30        ok · 0s · 40 lines · ctrl+o
```

摘录只占 label 和 meta 剩下的列，因此既不会挤压 label，也不会挤掉任何状态项。它的底线是本身 12 列宽度，
加上与 label 之间的两列间隔；行内腾不出这些列时，摘录整体消失。label 已经带着的命令不再重复显示为摘录，
一行里不会出现两遍同样的文字，label 退回命令文本的调用也因此不显示摘录。

运行中的调用显示 `~ <elapsed>`。已结束的调用显示 `ok`，或 `!! exit N`、`!! timed out`、
`!! aborted`、`!! failed`，后接 Pi 记录的执行耗时（缺失时使用行内测得的耗时），再后接输出行数（`1 line`、`32 lines`）。状态取自结果
的最后一行，Pi 把状态追加在那里。失败调用在行下方保留至多 `bashFailureTailLines`（3）行非空输出，取自
输出的末尾；没有状态行的失败（参数校验或启动失败）改取开头三行，因为它的信息在开头。展开后显示
完整命令与完整输出预览。

diff 使用 bars 指示；宽度不小于 120 列时左右分栏，低于 120 列时使用 unified；支持 word wrap 和 Pi 语法高亮。折叠预算中每个内容行只计一次，其换行后的所有终端行均完整保留；分栏中左右配对的一行计一次。表头和 hunk/文件元信息不占预算。余量提示在折叠时统计隐藏的内容行，在展开时统计隐藏的终端行。diff 参数与 bash 失败尾行数（`bashFailureTailLines`）由 `DEFAULT_TOOL_DISPLAY_CONFIG` 定义。原始参数展示另行配置。

### Compact mode

紧凑行优先显示工具定义提供的[自定义摘要](../../vendor/pi/docs/upstream-drift.zh.md)。调用失败时保留错误信息。如果工具没有提供摘要，或摘要方法抛出异常、返回无效内容，就沿用原来的预设或通用摘要。

开启 `compactMode` 后，所有工具调用（内置工具、扩展工具、MCP 和历史未注册工具）都会收成单行，并通过 `renderShell: "self"` 渲染。相邻的工具调用只要中间没有插着助手正文、思考块或用户消息，就会合并到同一个紧凑块里，行与行之间不留空行：

```text
 ok    read   src/config.ts:1-80                                     12ms
 ok    edit   src/config.ts (+14 -3)                                 48ms
 run   bash   Run unit tests  bun test pi-packages/...               ~ 3s
 fail  bash   Build binary (exit 1) · error: Cannot find module ...  2.4s
 ok    grep   "renderShell" in vendor/pi/                            85ms
```

- 最左侧固定占 4 列显示状态：`ok  `（成功）、`fail`（失败）或 `run `（执行中）。
- 工具名按原名显示，至少占 5 列对齐（`read`、`edit`、`write`、`bash`、`grep`、`find`），后面跟单行摘要。包内为带结构化参数或结果 `details` 的常用扩展工具（`web_search`、`fetch_content`、`get_search_content`、`ask_user_question`、`Agent`、`process`、`TaskUpdate`、`cron`、`codemode`）内置了单行摘要；其余扩展与 MCP 工具走通用回退，支持路径与 URL 缩略，字符串数组自动显示首项与 `(+N)`。失败调用仍保持一行，并在行内附加退出码或首行错误信息。
- 右侧以 dim 样式显示耗时，优先取 Pi 提供的 `durationMs`（运行中显示实时 `~ <elapsed>`）；历史记录没有 `durationMs` 时直接省略。
- 启用 `hideThinkingBlock` 时，隐藏的思考块会通过 `ctx.ui.setHiddenThinkingLabel("Thinking...")` 收成单行 `Thinking...`，点击原地展开完整思考；关闭 `compactMode` 后恢复默认展示。
- 在支持离开事件的 MixCode 宿主下，光标悬停只高亮当前这一行；在纯 Pi 下不绘制悬停底色以避免移出后残留。全屏鼠标模式下，点击任一已结束的行会就地展开这一条工具的完整视图（包括 diff、完整 bash 输出和开启后的原始 JSON 参数），再点一次折回单行；按展开快捷键（默认 `ctrl+o`）则会一起展开或折叠整组工具。

## 配置

运行 `/mpi-tool-display config` 打开全局设置 overlay。用 `j`/`k` 或方向键选中某一项，Enter 切换，Esc 关闭。修改会立即持久化到 `<agentDir>/mpi-tool-display.json`；`<agentDir>` 优先使用 `PI_CODING_AGENT_DIR`，否则默认为 `~/.pi/agent`。

```json
{
  "compactMode": true,
  "showRawToolArguments": false,
  "compactBashCallRow": true
}
```

`compactMode` 默认为 `true`。在设置面板开启或关闭后，当前标签页里已有和新增的工具调用与隐藏思考块都会立即重绘生效，无需 `/reload`。`compactMode` 开启时，即使 `compactBashCallRow` 关闭，`mpi-bash` 也会继续要求 `description` 参数。

`compactBashCallRow` 默认为 `true`，在 `compactMode` 关闭时控制上文的 bash 折叠行。关闭后回到两行展示：调用行显示完整命令，结果行显示 `↳ N lines returned • Ctrl+O to expand`（失败时保留 `↳ command failed` 表头和头部预览）。在设置面板切换后会立即重绘已有行；`mpi-bash` 则在 `session_start` 时读取该开关以决定是否要求 `description` 参数（见 `pi-packages/mpi-bash/README.md`）。

`compactBashCommandHint` 会被接受并忽略：仍带有该键的配置文件照常加载；摘录本身没有开关。

`showRawToolArguments` 默认为 `false`。启用后，每个工具调用保留其专用、原生或标题 fallback 展示，并追加 `JSON.stringify(args, null, 2)`。工具结果不变。在设置面板切换后会立即重绘当前标签页的已有行与后续调用；其他标签页在下一次 agent turn 前重新读取配置。

参数可能包含凭据、prompt、文件内容或大型 payload。错误 JSON、未知字段和非布尔值会被拒绝；上述被忽略的键是唯一例外。

## Thinking 契约

扩展通过 Pi 仅作用于展示层的 `registerMarkdownTransformer()` 为 `assistant-thinking` 添加 `Thinking:` 标签。实时消息、持久化会话记录、thinking 签名与模型侧 prompt cache 摘要保持原样。宿主未提供 `registerMarkdownTransformer()` 时会跳过标签且不报错。

每次模型调用前，`context` handler 只清理旧会话里已落盘的 `Thinking:` 标签及对应 ANSI SGR 序列。不含 `Thinking:` 前缀的原始思考文本会原字节保留，其中包括正文里自带的 ANSI 转义序列。

## 执行契约

包不调用 `registerTool`，不创建工具定义、不包装 `execute`、不读取 shell settings、不抢工具 ownership。它通过 Pi 公开的 `registerToolRenderer()` resolver 为 `bash`、`read`、`edit`、`write` 选择 renderer。当 `read` 目标为 `SKILL.md` 时，resolver 交回工具定义的原生 renderer；折叠时渲染 `[skill] <父目录>`。其他有定义工具使用各自的 renderer。call wrapper 在可选地追加原始参数时仍保持每个 renderer 的 `lastComponent` 状态。没有注册定义的工具得到标题 fallback 和 Pi 原生结果文本；只有开启 `showRawToolArguments` 才显示参数。Pi 的 render context 提供配置的展开键位与最终 `durationMs`。

原生定义继续负责 cwd、shell path/prefix、permission wrapper 和 bash 子进程环境（`PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`）。公开 `tool_call` 事件只为显示而捕获 write 执行前的文件内容，不 block、不修改工具输入。

## Tern TSP 行为

当 MixCode 通过 Tern Surface Protocol（TSP）渲染时，`mpi-tool-display` 自动停用：tool renderer resolver 直接透传 `next()`，后台定时器、`write` 预读、紧凑分组和 Thinking 标签钩子均不执行，`/mpi-tool-display config` 会提示当前为 TSP 原生工具卡片模式。这样可以避免吞掉扩展工具的 `renderTsp()`（如 `cron`、`ask_user_question`）和普通 MCP 工具的原生渲染。普通终端与纯上游 Pi 保持原样 TUI 渲染不变。

## 许可证声明

参见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
