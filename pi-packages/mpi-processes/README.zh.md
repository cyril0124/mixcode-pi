# mpi-processes

[English](README.md)

让 Agent 用 `process` 工具启动开发服务器、文件监听器或需要持续接收输入的命令。输入 `/ps` 就能管理当前会话里的这些进程。普通 Bash 命令自动转入后台后，仍在 `/bash-jobs` 里查看。

## 加载与迁移

MixCode 已内置此扩展。普通 Pi 用户可在仓库检出后运行 `pi install /仓库绝对路径/pi-packages/mpi-processes`，直接使用宿主提供的 Pi SDK 和 TypeBox。进程管理依赖 POSIX 进程组，不支持 Windows。

[mpi-processes Skill](skills/mpi-processes/SKILL.md) 介绍了工具用法、通知频率限制和 `/ps config` 设置。启用 Skill 命令后，可用 `/skill:mpi-processes` 打开。

如果全局启用了 `npm:@aliou/pi-processes`，Pi 会优先加载 npm 版。两版都读取当前 Agent 目录下的 `extensions/processes.json`。

如果过滤规则排除了这个 npm 包的所有扩展，Pi 就会加载内置版。切换时无需卸载 npm 包，只需在 Agent 的 `settings.json` 中找到 `packages`，把对应条目替换为以下内容，再重启：

```json
{ "source": "npm:@aliou/pi-processes", "extensions": [], "skills": [] }
```

## 命令

| 命令 | 操作 |
| --- | --- |
| `/ps [id]` | `j/k` 选择进程，`/` 按名称筛选，`i` 向标准输入发送一行文字，回车固定到停靠栏，`x` 停止进程。 |
| `/ps logs [id]` | `h/l` 切换进程，`/` 搜索日志，`f` 切换跟随。向上滚动会暂停跟随，回到底部后恢复。 |
| `/ps dock [expand\|collapse\|close]` · `/ps pin [id\|clear]` | 在输入框旁显示日志，或固定查看一个进程。 |
| `/ps kill [id]` · `/ps clear` | 前者停止进程，省略 ID 时会直接停止唯一运行的进程，有多个时会让你选择。后者只移除已结束的进程及其日志。 |
| `/ps config` | 设置按当前会话（`memory`）、受信任项目（`local`，`.pi/extensions/processes.json`）、全局（`global`）的顺序生效，前者优先。工具可见性只能在全局设置，下次会话生效。 |

在 Tern 桌面端，进程列表和输出并排显示。窄屏或触屏上，点选进程即可查看详情。用返回按钮、`q` 或 Esc 返回。关闭面板不会停止进程，结束会话才会终止所属进程组。

进程列表为空时不显示停靠栏。启动第一个进程后，默认显示一行状态。用 `/ps clear` 清空记录后，停靠栏自动隐藏。点击这一行或输入 `/ps dock` 展开日志。折叠会保留固定的进程，关闭则取消固定。最后一个进程退出后，停靠栏自动回到单行。要完全隐藏它，在 `/ps config` 中关闭 **Show status widget**，并将 **Initial dock state** 设为 **closed**。

输入 `/ps ` 查看子命令，输入 `/ps help` 查看用法。子命令用空格分隔，例如 `/ps logs`。输入进程名并选中匹配项后，Pi 会自动填入进程 ID。

## 来源

基于 [@aliou/pi-processes 0.15.0](https://github.com/aliou/pi-processes/tree/v0.15.0) 改编，遵循 [MIT 许可证](LICENSE)。随包分发的 ESM 文件和类型声明包含扩展使用的 @aliou/pi-utils-settings 0.24.1、@aliou/pi-utils-ui 0.6.0（MIT）和 @aliou/sh 0.4.1（[MIT 与 BSD-3-Clause](vendor/sh.LICENSE)）接口，运行时无需另装依赖。
