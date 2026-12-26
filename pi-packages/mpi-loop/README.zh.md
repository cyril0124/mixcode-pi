# mpi-loop

[English Documentation](README.md)

MixCode 内置的定时循环 Prompt 执行引擎，支持时间间隔调度、冲突处理策略、编辑器底部状态挂件与全屏交互式管理浮层。

## 命令与使用

```bash
/loop                          # 打开全屏管理浮层
/loop help | --help | -h       # 查看命令用法和示例
/loop [interval] [--max-runs N] [--] <prompt> # 创建定时任务
/loop max-runs <id|name> <N|unlimited>      # 设置总执行次数
/loop stop <id|name>           # 停止指定定时任务
/loop interval <id> <interval> # 调整已有任务的时间间隔
/loop prompt <id> <prompt>     # 修改已有任务的 Prompt 文本
```

- **时间间隔**：支持秒 `s`、分 `m`、时 `h`、天 `d`（例如 `10s`, `5m`, `1h`）。最小 `10s`，默认 `10m`。
- **下次执行时间**：挂件和浮层显示小时及剩余分钟（`in 1h59m`），或天数及剩余小时（`in 1d23h`）。余数为零时省略；不足一小时显示整分钟或整秒。该显示不改变定时器间隔。
- **总执行次数**：创建时、通过 `/loop max-runs` 或在详情页设置上限，见[执行次数上限](#执行次数上限)。
- **冲突处理模式**：`skip`（繁忙时跳过）或 `defer`（繁忙时合并并在空闲后立即执行）。如果运行以 `agent_settled.aborted` 结束，等待中的投递会继续保留，不会在取消后立即重启工作；后续正常 settled 或定时触发仍可投递。
- **Prompt 展开**：定时 Prompt 按照手输输入的方式投递 —— 斜杠命令会被派发，`/skill:<name>` 与 Prompt 模板会被展开，与你在编辑器里亲手输入完全一致。
- **Prompt 历史**：Pi 在发出 `input` 事件之前就执行 `/loop`，所以 prompt 记录器看不到它。创建任务时，本包会在 `pi.events` 上发出 `mpi:prompt-history:record`，载荷为 `{ text: "/loop <args>" }`，由 `mpi-prompt-history` 记录。管理类用法（`stop`、`interval`、`prompt`、`max-runs`、`help`、不带参数的 `/loop`）和校验失败的输入不会发出该事件。

## 执行次数上限

```bash
/loop 2h --max-runs 3 check deploy status
/loop --max-runs 3 check deploy status
/loop max-runs 1 5
/loop max-runs 1 unlimited
```

`--max-runs N` 在创建时设置总次数，放在 Prompt 之前；时间间隔可放在其前或其后，因此 `30m --max-runs 3 x` 与 `--max-runs 3 30m x` 等价。省略该参数时不限次数。`N` 必须是十进制正安全整数，最大为 `9007199254740991`。缺少参数值、非法次数或 Prompt 之前重复指定参数，均报 `Error:`，不创建任务。

创建时立即执行的第一轮，以及后续定时或延后投递的轮次，均计入总次数。达到上限后移除任务并清理定时器。跳过的定时触发和手动按 `f` 执行不改变计数。上限为 `1` 时只投递创建时的第一轮。

`/loop max-runs <id|name> <N|unlimited>` 修改已有任务的总次数，不是剩余次数。修改保留已执行次数、时间间隔、下次执行时间和等待状态，不触发执行。设置值低于已执行次数时报 `Error:`；等于已执行次数时立即停止任务并丢弃等待中的投递。`unlimited` 取消次数限制；现有自动过期和冲突规则仍然适用。

详情页使用同一套校验：运行 `/loop`，选择任务，按 `Enter` 后按 `c`。输入总次数，留空则取消限制。命令与界面修改同一个上限，并在 `RUNS` 中显示。

参数仅在 Prompt 开始之前解析；`check --max-runs 3` 保持为原始 Prompt 文本。使用 `--` 可让其后全部内容保持原样，包括末尾的 `every` 子句：

```bash
/loop 2h -- --max-runs 3
/loop --max-runs 3 -- check every 2h
```

未使用 `--` 时，省略开头时间间隔的形式支持末尾时间子句，例如 `/loop --max-runs 3 check every 2 hours`。紧随 `--max-runs N` 之后的时间间隔 token，或明确指定的开头时间间隔，优先于末尾子句。

## 管理页布局

底部挂件使用自适应表格，包含 `ID`、`MODE`、`INTERVAL`、`PROMPT`、`NEXT` 和 `RUNS` 列。`PROMPT` 占满剩余宽度；窄窗口下依次隐藏 `MODE`、`INTERVAL`、`RUNS`，避免单行折行。`NEXT` 显示倒计时（如 `in 1h59m`），等待 Agent 空闲时以警告色显示 `waiting`；有限次数显示为 `1/3`。鼠标悬停高亮任务行，点击直接打开 `/loop` 并定位到对应详情页。

管理列表每个任务占两行。第一行显示 ID、随可用宽度截断的 Prompt 摘要和靠右的下次执行时间；第二行显示间隔、执行次数和冲突模式。窄窗口先省略模式，再省略间隔，倒计时和次数优先于摘要。没有任何任务时，列表隐藏搜索栏并给出 `/loop` 创建示例；搜索无结果时，显示未命中的关键词和 `Ctrl+U` 清空提示。选中任务的两行共享选中背景，`waiting` 使用警告色。点击任务选中，再次点击已选中任务进入详情；滚轮在列表切换选中项，在详情页滚动 Prompt。

详情页将下次执行时间和总次数放在对齐的 Prompt 文本框上方。高度不足时先省略次要元数据，再缩减 Prompt 区域。面板高度预算包含边框和提示，滚动时完整保留任务条目和底部提示；宽度不足时隐藏次要快捷键提示，对应按键仍然可用。

删除与清空确认替换底部提示，同时保留当前任务内容。只有 `y` 确认，其他任何按键均取消确认，且不会同时执行该按键原来的操作。

## 管理浮层快捷键

| 快捷键 | 行为 |
|---|---|
| `Down` / `Up` 或 `Tab` / `Shift+Tab` | 在列表中选择定时任务 |
| `Enter` | 打开选中任务的详情页 |
| `f` | 立即执行选中任务 |
| `x` | 删除选中任务 |
| `c` | 确认后删除全部任务 |
| `Escape` / `q` | 关闭管理浮层 |
| `Ctrl+U`（列表） | 清空搜索文本 |
| `Down` / `Up`、`j` / `k`（详情页） | Prompt 滚动一行 |
| `Ctrl+D` / `Ctrl+U`（详情页） | Prompt 滚动半页 |
| `PageDown` / `PageUp`（详情页） | Prompt 滚动一页 |
| `End` / `Home`、`G` / `g`（详情页） | 跳到末尾 / 开头 |
| `q`（详情页） | 关闭管理页 |
| `y`（确认中） | 确认删除或清空；其他任何按键均取消 |
| `c`（详情页） | 设置总执行次数；留空表示无限 |
| `i`（详情页） | 修改时间间隔（`Ns`/`Nm`/`Nh`/`Nd`，最小 `10s`） |
| `p`（详情页） | 行内修改 Prompt 文本 |
| `m`（详情页） | 切换冲突处理模式（`skip` / `defer`） |
| `f`（详情页） | 立即执行当前任务 |
| `x`（详情页） | 删除当前任务 |
| `Left` / `Escape`（详情页） | 返回任务列表 |

## Tern TSP 原生界面

`/loop` 管理浮层与底部挂件通过鸭子类型实现 `renderTsp`、`handleTspEvent` 与 `getTspFocusId`，不引入 MixCode 专属运行时依赖。在 Tern 中自动渲染为原生界面（支持实时搜索、行内编辑、可滚动详情、鼠标/触控操作与深浅色同步）；在普通终端和纯上游 Pi 中保持原样 TUI。
