# mpi-system-inspect

[English](README.md)

在会话中查看实际生效的系统提示词和已启用的工具定义，并附带分节、分工具的 token 估算表。仅使用公开扩展 API，在 MixCode（`mpi`）和裸 Pi 下都能运行。

## 命令

| 命令 | 说明 |
| --- | --- |
| `/system-prompt [--editor[=<cmd>\|false]]` | 查看当前生效的系统提示词（从会话记录重放所有系统消息补丁；首轮请求前显示基础提示词）及各节 token 占比 |
| `/system-tools [--editor[=<cmd>\|false]]` | 查看每个已启用工具的说明、来源与参数 schema，及各工具定义 token 占比 |
| `/system-prompt help`、`--help`、`-h` | 查看命令用法 |
| `/system-tools help`、`--help`、`-h` | 查看命令用法 |

## 查看方式

- 默认按以下顺序选择外部编辑器：`externalEditor` 配置、`$VISUAL`、`$EDITOR`，最后尝试 `nvim` 或 `vim`。显式配置或环境变量指定的编辑器如果未通过 `--version` 探测，不会退回 `nvim`/`vim`。
- 传 `--editor=<cmd>` 可指定查看命令；传 `--editor=false` 在应用内通过 `ctx.ui.editor` 打开。
- token 数为启发式估算（拉丁字符约 4 字符/token，CJK 字符约 1 字符/token）。
