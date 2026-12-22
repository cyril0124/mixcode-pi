# mpi-session-sync

[English](README.md)

检测其他进程对当前会话 `.jsonl` 文件的外部写入，支持手动执行 `/session-sync` 重载，或按当前会话开启定时自动同步。扩展仅使用公开扩展 API，在 MixCode（`mpi`）与裸 Pi 下均可运行。

## 行为说明

- **轮询检测：** 关闭自动同步时，会话空闲状态下每 2 秒对当前会话文件执行一次 `statSync` 检查；用轮询替代 `fs.watch`，避免在 NFS 等网络文件系统上漏掉 `inotify` 事件。
- **忽略本地写入：** 由当前进程引起的写入会同步推进内存里的 `entryCount` 或 `leafId`，扩展会自动刷新基线，不触发误报。
- **Footer 提示：** 外部进程（例如另一个普通 `pi`）向同一个 `.jsonl` 文件追加消息后，footer 会在 `mpi-session-sync` 状态键下显示 `↻ external update (/session-sync)`。开启自动同步后，footer 显示 `↻ auto-sync <间隔>`（若有待重载更新则显示 `↻ external update (auto <间隔>)`）。
- **手动重载：** 执行 `/session-sync` 调用 `ctx.switchSession(sessionFile)` 从磁盘重新载入该会话文件；新会话启动后自动清除待更新提示。
- **按会话自动同步：** 执行 `/session-sync auto on [间隔]`（或简写 `/session-sync auto <间隔>`）开启。每次到期时，若磁盘文件有外部变化且会话空闲、无排队消息，会自动触发 `/session-sync` 重载。开关与间隔按会话保存在当前进程内存中，跨重载保留且不修改共享的 `.jsonl` 文件。在 MixCode 多标签模式下，后台标签会原地重载自己的会话，不打扰当前聚焦标签。

## 命令

| 命令 | 说明 |
| --- | --- |
| `/session-sync` | 从磁盘重新加载当前已持久化的会话文件（运行中、未落盘或文件不存在时拒绝执行并提示） |
| `/session-sync auto` | 切换当前会话的自动同步开关（默认 `5s`，再次开启时沿用本会话上次设置的间隔） |
| `/session-sync auto on [间隔]` | 开启当前会话的自动同步（支持 `5s`、`10s`、`1m`、`1m30s` 或纯秒数，范围 `1s`–`24h`） |
| `/session-sync auto <间隔>` | `/session-sync auto on <间隔>` 的简写 |
| `/session-sync auto off` | 关闭当前会话的自动同步 |
| `/session-sync auto status` | 查看当前会话的自动同步开关、间隔与待同步状态 |
| `/session-sync help`、`/session-sync --help`、`/session-sync -h` | 查看命令用法 |
| `/session-sync-auto` | `/session-sync auto on 2s` 的简写，按每 `2s` 开启当前会话自动同步 |
| `/session-sync-auto help`、`/session-sync-auto --help`、`/session-sync-auto -h` | 查看快捷命令用法 |
