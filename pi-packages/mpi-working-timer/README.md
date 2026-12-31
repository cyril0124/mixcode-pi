# mpi-working-timer

[中文](README.zh.md)

The Pi and MixCode footer shows elapsed run time. It adds idle time after 30 seconds without activity.

## Display

| State | Footer entry |
| --- | --- |
| Running | `⏱ 12s` |
| No activity for at least 30 seconds | `⏱ 1m 12s · 35s idle` |
| Finished | `✓ 18s · 15:39` |
| Cancelled by the user | `× aborted 4s` |
| Restored session | `10-03 15:39` |
| No visible message or completed run | Hidden |

`idle` counts from the last activity and disappears as soon as activity resumes. A tool can still be running while the footer shows `idle`.

Durations round down to whole seconds, as in `7s`, `2m 05s` or `1h 02m 03s`. Finish times use local hours and minutes. Restored timestamps also include the month and day (`MM-DD`).

At startup, reload, resume, fork, and tree navigation, the entry uses the last visible message in the selected branch's compaction-aware displayed history. The fork places a leading compaction summary between retained history and later entries; bare Pi leaves it at the head of `buildContextEntries()`. Context edits affect model input only and leave the original transcript message visible.

Ordinary messages use their own millisecond `timestamp`, rather than the enclosing session entry's timestamp or the current clock. Pi converts visible custom-message entries and summary entries into messages with timestamps derived from their entry timestamps. Restored history has no recorded run duration so the footer shows only the message timestamp.

Hidden custom messages (`display: false`), system messages, state-only entries, and messages with no visible content or container are excluded.

The visibility checks follow each host's transcript rules:

| Message | MixCode | Bare Pi |
| --- | --- | --- |
| empty redacted thinking | visible placeholder | hidden |
| user image without text | visible image | hidden |
| assistant error, abort, or truncation without content | hidden in restored chat | visible notice |
| tool result | updates any preceding call row, including repeated results | updates a pending call once; calls from aborted/error assistants and calls outside the displayed history do not match |

Under MixCode the working line already carries its own `(12s • esc to interrupt)`; the footer entry is an independent second display and both stay visible.

## Status key

The entry is written under the status key `mpi-working-timer`. Pi and MixCode both sort extension statuses by key, so its position among other extensions' entries is stable. `setStatus` is additive: sibling extensions keep their own keys, and `ctx.ui.setWorkingMessage`, the working indicator, and Pi's retry / compaction status lines are never touched.

Both hosts clip the end of the footer rather than wrapping it when space runs out.

## Lifecycle

State and tickers are keyed by session id: one extension instance can observe several sessions (MixCode reuses extension services for in-tab session replacement), so a run started for one session never renders into another or stops another session's ticker. `session_shutdown` deletes only its own state.

- `session_start` and `session_tree` stop the timer and restore the last visible message time on the selected branch. A missing or invalid timestamp clears the entry.
- `agent_start` starts the timer. Subsequent starts in the same run preserve elapsed time and reset idle time.
- `turn_start`, `message_update`, `tool_execution_start` and `tool_execution_end` reset idle time. The timer checks once a second and skips unchanged text.
- `agent_settled` stops the timer and shows the duration and finish time. If `event.aborted` is true, it shows the cancellation label and duration instead.
- `session_shutdown`: stops the interval and removes the entry.

A run ends at `agent_settled`, not `agent_end`: Pi can continue automatically after `agent_end` (retry, recovery, compaction, queued work), and the settled total includes that work. `agent_end` is deliberately not handled.

The interval exists only while a run is in flight, is `unref()`-ed, and is replaced rather than stacked if a second `agent_start` arrives mid-run. After restoring the status once, an idle session schedules no timers and requests no further renders.

## Scope

- No commands, no configuration file, no tools, no skills, no JSON Schema.
- In non-interactive modes (print / RPC) `setStatus` is a no-op, so the handlers stay side-effect free.
- Out of scope: per-turn or per-tool durations, cost and token telemetry, replacing the working indicator itself.
