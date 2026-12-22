# mpi-session-sync

[中文](README.zh.md)

Detect external writes to the active session `.jsonl` file and reload it on demand or automatically on a per-session timer with `/session-sync`. Uses only the public extension API and works under both MixCode (`mpi`) and bare Pi.

## Behavior

- **Change detection:** When auto-sync is off, polls `statSync` on the active session file every 2 seconds while idle (polling avoids missed `inotify` events on network filesystems such as NFS).
- **Local writes ignored:** Changes that also advance the in-memory session (`entryCount` or `leafId`) refresh the local baseline silently without showing an alert.
- **Footer indicator:** When another process (such as another `pi` instance) updates the same `.jsonl` file, the footer displays `↻ external update (/session-sync)` under the status key `mpi-session-sync`. When auto-sync is enabled, the footer shows `↻ auto-sync <interval>` (or `↻ external update (auto <interval>)` while a reload is deferred).
- **Manual reload:** Run `/session-sync` to reload the current session file from disk via `ctx.switchSession(sessionFile)`. Reloading clears the pending indicator once the refreshed session starts.
- **Per-session auto-sync:** Enable with `/session-sync auto on [interval]` (or `/session-sync auto <interval>`). On each tick, if the file changed on disk and the session is idle with no queued messages, the extension dispatches `/session-sync` to reload that session. Auto-sync state is kept per session in process memory so it survives reloads without modifying the shared `.jsonl` file. Under MixCode multi-tab sessions, background tabs reload their own runtime in place without affecting the focused tab.

## Command

| Command | Action |
| --- | --- |
| `/session-sync` | Reload the active persisted session file from disk (refuses while a run is active, when unpersisted, or when the file is missing) |
| `/session-sync auto` | Toggle auto-sync on/off for the current session (default `5s`, or reuses the last configured interval for this session) |
| `/session-sync auto on [interval]` | Enable auto-sync for the current session (e.g. `5s`, `10s`, `1m`, `1m30s`, or bare seconds; min `1s`, max `24h`) |
| `/session-sync auto <interval>` | Shorthand for `/session-sync auto on <interval>` |
| `/session-sync auto off` | Disable auto-sync for the current session |
| `/session-sync auto status` | Show whether auto-sync is enabled, its interval, and whether an external update is pending |
| `/session-sync help`, `/session-sync --help`, `/session-sync -h` | Print command usage |
| `/session-sync-auto` | Shortcut for `/session-sync auto on 2s` |
| `/session-sync-auto help`, `/session-sync-auto --help`, `/session-sync-auto -h` | Print shortcut command usage |
