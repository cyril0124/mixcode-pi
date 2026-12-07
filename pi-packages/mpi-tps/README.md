# mpi-tps

[中文文档](README.zh.md)

Statusline entry showing configurable per-turn inference metrics (`tok/s`, `TTFT`, and optional `stall`, `duration`, `tokens`, `cost`). Uses only public Pi extension APIs and Node built-ins, so it works in both MixCode and bare Pi.

## Display

By default, `mpi-tps` displays `tps` and `ttft` (`["tps", "ttft"]`):

| Case | Statusline entry |
| --- | --- |
| Measured streaming turn | `42.5 tok/s · TTFT 1.2s` |
| Burst or unmeasurable turn | `— tok/s · TTFT 0.8s` |
| All metrics enabled (with stall and pricing) | `42.5 tok/s · TTFT 1.2s · stall 0.6s×1 · 2.7s · in 567 · out 80 · $3.09/M` |
| Empty metric list (`[]`) or before first turn | Entry removed |

### Available metrics

| Key | Default | Format | Behavior |
| --- | --- | --- | --- |
| `tps` | On | `42.5 tok/s` / `— tok/s` | Active streaming generation speed excluding TTFT and `>=500ms` stalls |
| `ttft` | On | `TTFT 1.2s` | Wall-clock time from `turn_start` to the first `message_update` |
| `stall` | Off | `stall 4.3s×1` | Accumulated streaming pauses `>=500ms` and stall count; omitted when 0 |
| `duration` | Off | `29.7s` / `1m 5s` | Total turn wall-clock duration (`turn_start` to `turn_end`) |
| `tokens` | Off | `in 567 · out 1.2K` | Summed input and output tokens for the turn |
| `cost` | Off | `$3.60/M` | Blended USD per million tokens from `usage.cost.total`; omitted when unpriced |

Even when `stall` is hidden from the statusline, pauses `>=500ms` are still detected and subtracted from active streaming time so `tps` stays accurate. Tool-execution gaps between assistant messages reset the stall clock and are never counted as inference stalls.

## Measurement

- Uses `performance.now()` on `turn_start`, `message_start`, `message_update`, `message_end`, and `turn_end`.
- `message_update` performs only O(1) timestamp arithmetic with zero file I/O and zero `setStatus` writes; the statusline updates once per turn at `turn_end`.
- Applies a three-branch reliability gate (primary streaming span, conservative generation-time fallback, or `—` for burst/degenerate responses) and a `10,000 tok/s` plausibility ceiling.
- Tracks a per-session, per-model reliable TPS ceiling from primary-branch turns to clamp noisy fallback-branch tool-call turns.
- Keeps everything in memory: never calls `ctx.ui.notify` on turn completion and never appends custom entries to session JSONL files.

## Configuration

Config file: `<agentDir>/mpi-tps.json` (where `<agentDir>` is `$PI_CODING_AGENT_DIR` or `~/.pi/agent`).

```json
{
  "$schema": "<agentDir>/extensions/mpi-tps/mpi-tps.schema.json",
  "metrics": ["tps", "ttft"]
}
```

- `metrics` controls both which metrics appear and their display order.
- Unknown keys, unknown or duplicate metric names, and malformed JSON fail explicitly with an error notification rather than silently dropping mistakes.
- Manual edits to `mpi-tps.json` are picked up on the next `session_start` or `turn_start`.

### `/tps` command

- `/tps` or `/tps config` — interactive toggle menu; saves changes immediately and re-renders the current session's statusline from the last turn's cached telemetry.
- `/tps set <m1,m2,...>` — set the exact metric order (comma or space separated), or `/tps set none` to hide the statusline entry.
- `/tps reset` — restore the default `["tps", "ttft"]` (removes `mpi-tps.json` if no `$schema` header is present).
- `/tps help`, `/tps --help`, `/tps -h` — print usage, metric names, and config path.

## Status key and width

The entry is written under the status key `mpi-tps`. Both Pi and MixCode sort extension statuses alphabetically by key on a single clipped line, so `mpi-tps` appears before `mpi-working-timer`. The default `["tps", "ttft"]` stays around 22 columns so it leaves room for sibling status entries.

## Lifecycle

State is keyed by `sessionId`, so hosts that reuse one extension instance across tabs keep sessions isolated.

- `session_start` / `session_tree`: clears active timing and cached telemetry, reloads `mpi-tps.json`, and clears the statusline entry.
- `turn_start` -> `turn_end`: reloads `mpi-tps.json` at turn start, records streaming timing in memory, and writes the formatted status at `turn_end`.
- `session_shutdown`: deletes the session's state and removes the statusline entry.
- Non-interactive modes (print / RPC): `setStatus` is a no-op; `/tps config` reports an explicit error requiring interactive UI.
