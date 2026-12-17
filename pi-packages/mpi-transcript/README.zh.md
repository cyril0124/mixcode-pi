# `mpi-transcript`

[English Documentation](README.md)

`mpi-transcript` 提供 `/transcript`，用于查看 LLM 实际上下文、完整对话、Thinking 区块、逐回合上下文增长，以及最近一条用户或 assistant 消息。

## 命令

```text
/transcript [context|chatlog|growth|thinking|latest-agent|latest-user|raw|raw-edit] [N] [full]
/transcript config
```

`/transcript config` 打开 transcript 设置面板。编辑器选项包括 `auto` 与 `builtin`；对应命令的 `--version` 检查成功时才显示 `nvim` 或 `vim`。

选中 `Fold threshold` 并按 Enter 编辑折叠阈值。Ctrl+U 清空输入，Enter 保存，Esc 取消编辑。

`N` 适用于 `context`、`chatlog` 和 `thinking`。`full` 适用于 `context` 和 `chatlog`。每个视图顶部都会显示 transcript 统计信息，其中包含当前 session 文件路径；未持久化的 session 显示 `In-memory`。

`/transcript raw` 用配置好的编辑器以只读方式打开持久化的 session JSONL 文件本身：磁盘上原样的整个文件（包含当前分支之外的其它分支），不做任何渲染，也不生成临时副本。`/transcript raw-edit` 以可写方式打开同一文件，保存会改写该 session。`jsonl` 是 `raw` 的别名。`N` 与 `full` 不适用。未持久化的 session 或无法读取的文件会报告为错误。

`/transcript context` 从 Pi 的 canonical session projection 渲染生效上下文：分支解析、compaction、以及 Pi 0.87 的 `context_edit` 条目（被省略的目标不再出现；被替换的目标显示替换后的内容；保留但不参与上下文的旧 compaction 检查点会被丢弃）。其他目标渲染原始分支，被编辑的条目保持原始内容。在所有聊天式视图（`context`、`chatlog`）中，`✏️ Context Edit` 小节会标出目标条目（角色 + 摘要片段；目标不在切片内时回退为原始 entry id），替换场景还会引用替换后的文本。

## 工具调用

每次工具调用渲染为一个标题，标出状态和耗时，下面接输入和输出。携带代码或文件内容的参数按原文显示，不再是转义过的 JSON：

| 工具 | 标题后缀 | 输入块 |
| --- | --- | --- |
| `bash` | `description` | `command`，标记为 `bash` |
| `codemode` | 无 | `code`，标记为 `js` |
| `read` | 路径 | 无 |
| `write` | 路径 | `content`，按文件扩展名标记语言 |
| `edit` | 路径 | `edits` 渲染成 `diff`（`-` 为旧文本，`+` 为新文本，多处编辑之间用 `@@` 分隔） |

表中未处理的参数，以及其他工具的全部参数，仍以格式化 JSON 显示在后面。输出中如果某一行是完整的 JSON 对象且含多行字符串（例如 codemode 的嵌套结果），会被展开：标量字段合并到一行，每个多行字符串单独显示在 `── key ──` 分隔线下。

## 嵌套工具调用

`/transcript chatlog` 在外层调用之后，按记录顺序列出 `codemode` 或其他工具内部的调用。每项显示可用的参数、状态、耗时与错误，用 `via` 标明外层工具；外层脚本及其筛选后的输出仍然保留。

session 不保存嵌套工具的输出，`full` 无法恢复这些输出或已省略的参数。记录不完整时会显示提示；参数被省略时显示其字节数。数据约定见宿主的[嵌套调用说明](../../vendor/pi/packages/coding-agent/docs/extensions.md#calling-other-tools)。

统计同时包含外层和已记录的嵌套调用，包括技能读取；未完成调用计入 pending。嵌套记录不完整时，工具次数标为 `recorded (incomplete)`，不作为完整总数。没有嵌套记录的旧 session 保持外层显示，不会从脚本文本猜测调用。

`/transcript context` 不展开嵌套记录，因为这些元数据没有发送给模型。

## Context 增长

`/transcript growth` 按 assistant 回合绘制上下文规模（读取每次请求的 usage）：头部汇总（turn 数、窗口、峰值）、三行堆叠 sparkline，以及列出每回合窗口占比、占比条、相对上一回合带符号增量和该步百分比增长（`%delta`）的表格。行尾标记 `<- compaction`（该行与上一回合之间存在 compaction）和 `(!) cache miss`（该回合重新计费的 token 达到阈值）。该视图始终覆盖整个 session；`N` 与 `full` 不适用。没有 usage 的回合（如中止的请求）会被跳过；占比条以最新模型的上下文窗口为基准，窗口未知时以 session 峰值为基准。

## 配置

使用同一 `<agentDir>` 的工作目录共享设置，配置文件位于 `<agentDir>/mpi-transcript.json`：

```json
{
  "$schema": "./extensions/mpi-transcript/mpi-transcript.schema.json",
  "editor": "auto",
  "foldThreshold": 20
}
```

`editor` 的可选值：

| 值 | 行为 |
| --- | --- |
| `auto` | 优先使用可用的 `nvim`，然后是 `vim`，最后使用内置查看器。 |
| `nvim` | 使用 nvim 以只读方式打开 transcript，并启用 transcript 导航与样式。 |
| `vim` | 使用 vim 以只读方式打开 transcript，并启用 transcript 导航与样式。 |
| `builtin` | 使用内置多行查看器。 |

`nvim` 与 `vim` 打开渲染后的 transcript 视图时以 `--clean` 启动，不加载 init 配置、插件与配色。`/transcript raw` 与 `/transcript raw-edit` 是例外：它们用你正常的编辑器配置打开 session 文件，因为它们没有自己的视图样式需要保护。transcript 视图自带样式、快捷键和剪贴板（`unnamedplus`；`$TMUX` 未设置时 nvim 用 OSC 52 把 yank 交给外层终端）。即使 transcript 有数 MB 也能快速打开。

每次执行 `/transcript` 时都会读取该文件。`editor` 缺失时使用 `auto`，`foldThreshold` 缺失时使用下文的默认值；配置无效时报告错误并停止打开 transcript。指定的外部编辑器无法启动时，先报告错误，再使用内置查看器。

本包随扩展提供 `mpi-transcript.schema.json`。可选的 `$schema` 字段会在配置写回时保留。

## 工具折叠

`foldThreshold` 默认 20，接受 0 到 9007199254740991 的整数。在 nvim/vim 中，工具输入和输出正文分别计数，行数超过该值时才折叠。默认情况下，20 行展开，21 行折叠。设为 0 时，每个非空且闭合的工具正文块都会折叠。

正文空行计入行数，标题和代码围栏不计入，屏幕自动换行也不增加行数。工具标题和状态保持可见。用户和助手正文、Thinking、Skill 卡片以及未闭合的工具代码块保持展开。内置查看器不支持折叠。

工具输出先截断，再判断是否折叠。默认成功输出保留前 20 行，失败输出保留后 20 行，因此两者在默认阈值下都保持展开。使用 `/transcript chatlog full` 或 `/transcript context full` 保留完整输出，并按完整行数判断。

在 nvim/vim 中，`za` 切换光标下的折叠，`zR` 全部展开，`zM` 全部折叠。正文行数不超过阈值的块没有可切换的自动折叠。
