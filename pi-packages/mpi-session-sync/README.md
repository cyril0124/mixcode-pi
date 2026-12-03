# mpi-session-sync

[中文](README.zh.md)

Detect external writes to the active session `.jsonl` file and reload it on demand with `/session-sync`. Uses only the public extension API and works under both MixCode (`mpi`) and bare Pi.

## Behavior

- **Change detection:** While a session is idle, polls `statSync` on the active session file every 2 seconds (polling avoids missed `inotify` events on network filesystems such as NFS).
- **Local writes ignored:** Changes that also advance the in-memory session (`entryCount` or `leafId`) refresh the local baseline silently without showing an alert.
- **Footer indicator:** When another process (such as another `pi` instance) updates the same `.jsonl` file, the footer displays `↻ external update (/session-sync)` under the status key `mpi-session-sync`.
- **Manual reload:** Run `/session-sync` to reload the current session file from disk via `ctx.switchSession(sessionFile)`. Reloading clears the footer indicator once the refreshed session starts.

## Command

| Command | Action |
| --- | --- |
| `/session-sync` | Reload the active persisted session file from disk (refuses while a run is active, when unpersisted, or when the file is missing) |
| `/session-sync help`, `/session-sync --help`, `/session-sync -h` | Print command usage |

Automatic background reloading is intentionally omitted: in multi-tab MixCode sessions, `switchSession` targets the focused tab rather than a background tab, so manual `/session-sync` keeps tab focus and extension state predictable.
