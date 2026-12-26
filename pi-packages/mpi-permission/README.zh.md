# mpi-permission

用 `allow` / `ask` / `deny` 规则把关工具调用。每次 `tool_call` 都会按分层通配符规则求值；`ask` 弹出审批对话框，`deny` 直接拦截并在原因中给出命中的规则。

规则语义（allow/ask/deny 三动作、按工具的通配符规则对象、last-match-wins、ask 审批）参考 [opencode 的 permission 配置](https://opencode.ai/docs/zh-cn/permissions/)，并适配为 Pi 实际工具名与 MixCode 的配置层级。

[English](README.md)

## Skill

`$mpi-permission` 或 `/skill:mpi-permission` 用来写策略文件。它不进 system prompt（`disable-model-invocation`）。正常安装 Pi package 时由 `pi.skills` 加载。MixCode 把内置包安装到 `<agentDir>/extensions/` 时，`index.ts` 通过 `resources_discover` 提供同一个 `skills/` 目录。`$` 补全扫描该目录。Package skill 不会复制到 `<agentDir>/skills`。

手册：[skills/mpi-permission/SKILL.md](skills/mpi-permission/SKILL.md)。

## 配置

| 层级 | 文件 | 说明 |
|------|------|------|
| 全局 | `<agentDir>/mpi-permission.json`（`$PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`） | 存在即生效。 |
| 项目 | `<cwd>/.pi/mpi-permission.json`（目录名跟随发行版的 `CONFIG_DIR_NAME`） | 仅在项目受信任时生效；未受信任时整体忽略（包括解析错误）。 |
| 会话 | 内存 | ask 对话框的 "Always allow" 授权与 overlay 编辑；重启、`/reload`、关标签页即丢弃。 |

文件缺失即完全不介入：任何一层都没有配置时，该包不改变任何行为。配置文件存在但解析失败则**失败关闭**（fail closed）：所有工具调用都会被拦截，原因中带文件路径与错误，直到修复为止。

根值是动作字符串或对象。键为实际工具名（`bash`、`read`、`edit`、`write`、`grep`、`find`、`ls` 及任意扩展工具名）、`*`（工具自身无命中规则时的兜底），以及防护项 `external_directory`：

```json
{
  "$schema": "extensions/mpi-permission/mpi-permission.schema.json",
  "*": "allow",
  "bash": { "*": "ask", "git *": "allow", "git push*": "deny" },
  "read": { "*": "allow", "*.env": "deny", "*.env.example": "allow" },
  "edit": { "*": "deny", "src/*": "allow" },
  "external_directory": { "*": "ask", "~/notes/**": "allow" }
}
```

| 形式 | 含义 |
|------|------|
| `"<tool>": "allow" \| "ask" \| "deny"` | 该工具所有调用采用同一动作。 |
| `"<tool>": { "<模式>": 动作, ... }` | 对该工具 subject 的模式规则；**最后匹配的规则优先**，因此把 `"*"` 放最前、具体规则放后面。 |
| `"$schema": 字符串` | 可选的编辑器 schema 引用；解析接受、overlay 写回时保留，求值忽略。 |
| `"<tool>": {}` | 空模式对象合法，但不贡献任何规则，行为与省略该键完全一致。解析阶段即丢弃该键，`/permission list`、overlay 和保存后的配置文件中都不会出现它。 |

此文件不接受根键 `doom_loop`。重复调用防护通过全局 [mpi-stuck-guard.json](../mpi-stuck-guard/README.zh.md#doom-loop) 的 `doomLoop` 配置。

包内随带 `mpi-permission.schema.json`（安装于 `<agentDir>/extensions/mpi-permission/mpi-permission.schema.json`），供编辑器补全与校验。全局文件中直接使用上例的相对路径即可；项目文件请用绝对路径或编辑器的 schema 映射。

两个配置文件均支持 `//` 行注释与 `/* ... */` 块注释（JSONC）；字符串值内的注释符号会保留。注意 `/permission` overlay 保存时会以纯 JSON 重写文件，手写注释会丢失。

## 拒绝提示

模式值接受 `{ "action": ..., "message": ... }` 对象。`action` 必填，`message` 为可选字符串。未知字段或非字符串提示属于配置错误。根值及工具简写使用动作字符串；整个工具共用一条提示时，使用 `"*"` 模式。

```json
{
  "bash": {
    "git push*": { "action": "deny", "message": "请让用户手动推送。" }
  },
  "external_directory": {
    "*": { "action": "deny", "message": "请只访问项目目录内的文件。" }
  }
}
```

deny 时，返回给模型的工具错误包含命中规则说明，随后换行追加该规则的 `message`。文本按原样输出，包括换行，不做变量插值。空字符串有效；省略 `message` 时不改变拒绝原因。

提示仅来自获胜规则。被覆盖规则的文字不参与输出；同等严格度的决策保留先求值的获胜者。`allow` / `ask` 上的提示会保存但不显示，用户拒绝 ask 审批时也不显示。

提示文字通过 JSON 编辑。`/permission` 保存或切换动作时保留提示，删除规则时一并删除提示。

## 探针工具

`permission_probe` 在会话开始时未启用。输入 `/permission probe` 可在当前会话开启，不改变其他工具的启用状态，也不保存该设置；`/permission probe off` 可再次关闭。重复执行命令没有额外影响。

探针接收目标工具名和 input 对象，使用 Pi 自身的工具校验器（包括参数 coercion）校验输入，报告规范化输入的权限决策，但不执行目标工具。未知工具返回 `unknown_tool`，非法输入返回 `invalid_target_input`。codemode 等程序调用方通过 `structuredContent` 收到结果对象。探针调用跳过本包的权限规则，但仍受其他扩展约束。

```json
{
  "toolName": "read",
  "input": { "path": ".env" }
}
```

结果包含 `action`、布尔字段 `wouldAllow`、`wouldAsk`、`wouldBlock` 及命中的权限来源。deny 时还会返回获胜规则配置的 `message`，见[拒绝提示](#拒绝提示)。探针只预测本包规则，不预测其他防护，也不保证目标工具能够执行成功。

## 匹配

- `*` 匹配零个或多个任意字符（含 `/`），`?` 精确匹配一个字符，其余按字面值。
- 以 `regex:` 开头的模式按完整 subject 的 JavaScript 正则求值（`^(?:<source>)$`，启用 dotAll `s` 标志）。正则模式不做变量展开以保留 `$` 锚点语义；空正则或非法正则在配置解析阶段直接报错。
- 模式在求值时展开变量：开头的 `~` 与 `$HOME` 展开为主目录，`$PWD` 展开为会话工作目录，`$NAME` 与 `${NAME}` 展开为该环境变量的值。任意位置都可用，因此 `$TMPDIR/*` 和 `src/$NAME/*` 都会展开。替换值原样插入，因此值里若含 `*` 或 `?` 仍按通配符生效。
- 模式引用的变量未设置或为空时该模式永不命中：规则被跳过，而不会去匹配字面量 `$NAME` 文本。不构成变量名的 `$` 保持字面量（`a$1`、`a${}`）。
- `\$` 表示字面量 `$` 并阻止展开，用于匹配命令文本里带变量的情形（`rm \$TMPDIR/*` 匹配 Bash 段 `rm $TMPDIR/x`，而不是 `rm /tmp/x`）。JSON 中写作 `\\$`。
- 层级按 全局 → 项目 → 会话 拼接；在整个列表上最后匹配者胜，因此后面的层覆盖前面的层。
- 未命中任何规则默认 `allow`。

各工具的匹配 subject：

| 工具 | 匹配对象 |
|------|----------|
| `bash` | AST 解析出的每个命令分段，包括命令/进程替换及静态的 `bash` / `sh` / `zsh` / `dash` / `ksh -c` 嵌套脚本。去除引号、规整空白，并丢弃前导环境变量赋值与透明包装器 `sudo` / `env` / `command` / `builtin` / `exec`。复合命令取最严格分段的决策（`deny` > `ask` > `allow`）。 |
| `read` / `edit` / `write` / `ls` | 绝对文件路径。相对模式同时匹配 cwd 相对形式与绝对形式，所以 `*.env`、`src/*`、`/abs/*` 都可用。 |
| `grep` / `find` | 搜索 `pattern` 输入。 |
| 其他工具 | `JSON.stringify(input)`；字符串形式规则（`"tool": "deny"`）恒适用。 |

## 防护项

### `external_directory`

路径类工具（`read` / `edit` / `write` / `ls`，以及带 `path` 输入的 `grep` / `find`）解析到工作目录之外时，该路径会额外按 `external_directory` 规则求值。Bash AST 扫描也会把同一防护应用于常见文件命令（`cd`、`ls`、`cat`、`rm`、`cp`、`mv`、`mkdir`、`touch`、`chmod`、`chown`、`find` 及相关检查命令）的静态路径参数、重定向目标、命令/进程替换和静态嵌套 shell。containment 检查前会 realpath 最深的已存在祖先，因此项目内符号链接不能隐藏外部目标，末尾路径尚不存在时也能判定。同一命令的多项 ask 会合并成一次对话框。

最终决策取工具规则与防护规则中更严格者（`deny` > `ask` > `allow`）。没有 `external_directory` 规则时该防护关闭，键缺失或写空对象都一样；写 `"*": "ask"` 可把关所有检测到的外部路径。模式末尾 `/` 会被忽略，因此 `"../"` 匹配父目录本身，`"../*"` 匹配父目录中的内容。

## Ask 对话框

| 选项 | 效果 |
|------|------|
| Allow once | 仅放行本次调用。 |
| Always allow: `键[模式]` | 追加会话层 allow 规则并放行。单项决策显示具体规则，合并决策显示规则数量。bash 建议前一到两个命令词加 `*`；路径授予精确 subject。已存在的外部目录同时授予 `<目录>` 与 `<目录>/*`，文件或尚不存在的路径授予 `<父目录>/*`。 |
| Reject / Esc | 拦截调用，原因为 `rejected by user`。 |

无交互界面时（`-p` / JSON 模式、子代理），`ask` 以明确原因拦截——审批必须有 UI。

弹框期间命令**尚未**开始执行：进程在批准后才 spawn，bash 的 `timeout` 也从 spawn 才开始计时，不含审批等待。工具行的耗时显示与最终的 `Took …` 从 `tool_execution_start`（审批之前）起算，因此包含你停留在对话框的时间；等待期间工作行会显示 `waiting for permission approval…`。

## 命令

`/permission` 有三种形式：

| 形式 | 效果 |
|------|------|
| `/permission` | 覆盖三个层级的 settings 式 overlay。 |
| `/permission list [all \| global \| project \| session]` | 打印选定层级（默认 `all`）的规则，并标注来源文件，以及 `(not created)`、`(untrusted — ignored)`、加载错误，或模式变量无法解析时的 `(unresolved: NAME)`。展开结果与原文不同时显示 `原文 → 展开`。 |
| `/permission probe [on \| off]` | 在当前会话启用（默认）或关闭 `permission_probe`。 |

`list` 只写入聊天记录，文本不会进入模型上下文，再次执行会替换上一条列表。两个子命令都支持斜杠自动补全。未知子命令、范围或参数会提示 `Error: Usage: /permission [list [all|global|project|session] | probe [on|off]]`。

```text
global · /home/user/.pi/agent/mpi-permission.json
  bash                ask    *
  bash                allow  git *
  external_directory  allow  $TMPDIR/* → /tmp/*
  external_directory  ask    $OTHER_UNSET/*  (unresolved: OTHER_UNSET)
project · /repo/.pi/mpi-permission.json (not created)
  (no rules)
session · session (in-memory)
  (no rules)
```

不带参数时打开编辑器：

```text
┌─ Permission ───────────────────────────────────┐
│  /home/user/.pi/agent/mpi-permission.json          │
│  › Layer                           Global      │
│   bash ───────────────────────────────────     │
│    *                               ask         │
│    git *                           allow       │
│  ↑↓ select  ⏎ cycle allow/ask/deny  n new  d   │
└────────────────────────────────────────────────┘
```

| 按键 | 动作 |
|------|------|
| Enter / Space | 循环 Layer（Global → Project → Session）或循环规则动作。 |
| `n` | 新建规则三步向导：**1/3 键名** — 从候选列表选（`*`、`external_directory` 与已注册工具名；输入即过滤，↑↓ 选择，回车取高亮候选或自由文本）；**2/3 模式** — 预填 `*`，按键名给出示例；**3/3 动作** — Space/←→ 选 allow / ask / deny，回车添加。Esc 逐步回退。 |
| `d` | 删除选中规则（键下无规则时整键消失）。 |
| Esc | 取消输入行，或关闭。 |

Global 与 Project 的编辑立即写入对应文件；项目未受信任时 Project 层编辑被拒绝。Session 编辑仅存内存。

## Tern TSP 原生界面

`/permission` 管理浮层通过鸭子类型实现 `renderTsp`、`handleTspEvent` 与 `getTspFocusId`，不引入 MixCode 专属运行时依赖。在 Tern 中自动渲染为原生规则编辑器（支持 Global / Project / Session 分层标签、动作徽章、三步新建向导、鼠标/触控操作与深浅色同步）；在普通终端和纯上游 Pi 中保持原样 TUI。

## 限制

- 不支持按子代理定制规则集；子代理会话加载同样的配置文件，且因无 UI，`ask` 视为拦截。
- 变量只在规则模式里展开，bash 命令里不展开。`cat $TMPDIR/x` 不会给守卫提供可判定路径，`external_directory` 看不到它；这类命令文本要用 `\$` 写 `bash` 规则覆盖。
- Bash 路径扫描是静态 permission preflight，不是 OS sandbox；它无法推断任意程序内部的文件访问（如 `python -c 'open("../x")'`）、运行时定义的 alias/function 或无法解析的变量值。对内部 IO 不可见的命令应使用更严格的 Bash 规则。
- Bash 解析使用 vendored [`unbash` 4.0.10](https://github.com/webpro-nl/unbash) ESM runtime，遵循 ISC 许可证（`vendor/UNBASH-LICENSE`）。
- `bash` 规则匹配的是 AST 规整后的 token 形式（引号已去除），模式匹配 `git commit -m a b` 而非原始引号形式。
- 会话层 "always" 授权不持久化；需长期生效请改写全局或项目规则。
