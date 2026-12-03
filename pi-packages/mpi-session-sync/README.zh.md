# mpi-session-sync

[English](README.md)

检测其他进程对当前会话 `.jsonl` 文件的外部写入，并在需要时通过 `/session-sync` 重新加载会话。仅依赖公开扩展 API，在 MixCode（`mpi`）与裸 Pi 下均可运行。

## 行为说明

- **轮询检测：** 会话空闲时每 2 秒对当前会话文件执行一次 `statSync` 检查；使用轮询而不是 `fs.watch`，避免在 NFS 等网络文件系统上漏掉 `inotify` 事件。
- **忽略本地写入：** 由当前进程引起的写入会同步推进内存里的 `entryCount` 或 `leafId`，扩展会自动刷新基线，不触发误报。
- **Footer 提示：** 当外部进程（例如另一个普通 `pi`）向同一个 `.jsonl` 文件追加消息后，footer 会在 `mpi-session-sync` 状态键下显示 `↻ external update (/session-sync)`。
- **按需重载：** 执行 `/session-sync` 调用 `ctx.switchSession(sessionFile)` 从磁盘重新载入该会话文件；新会话启动后自动清除 footer 提示。

## 命令

| 命令 | 说明 |
| --- | --- |
| `/session-sync` | 从磁盘重新加载当前已持久化的会话文件（运行中、未落盘或文件不存在时拒绝执行并提示） |
| `/session-sync help`、`/session-sync --help`、`/session-sync -h` | 查看命令用法 |

扩展不会在后台自动调用 `switchSession`：在 MixCode 多标签场景下，`switchSession` 作用于当前聚焦标签而非后台标签，由用户主动执行 `/session-sync` 才能避免跨标签误切与状态丢失。
