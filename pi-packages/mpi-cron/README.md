# mpi-cron

[中文文档](README.zh.md)

Schedule prompts per MixCode tab. Jobs are persisted under `<cwd>/.pi/cron/jobs.json` and bound to the creating tab's session (`createdBy`), so each tab has its own `cron` tool scope, `/cron` list, timers, and widget, while restoring automatically when that tab is resumed or reopened. Unowned jobs (created by a subagent or stored before `createdBy` existed) remain visible across interactive tabs.


## Surfaces

| Surface | Purpose |
|---|---|
| `cron` tool | Agents create, list, update, remove, enable/disable, fire, and clean up jobs for the current tab (plus unowned jobs). |
| `/cron` | Management overlay for the current tab's jobs (plus unowned jobs): filtered job list with schedule, run count, and last-run age; an inline create wizard; job detail with the prompt, pause/resume, fire now, remove, cleanup. |
| `/cron stop <id\|name>` | Remove a job owned by the current tab by id or name without opening the overlay. Tab-completion lists this tab's active jobs. |
| Widget | `belowEditor` dock showing this tab's own jobs and subagent-created jobs, with status, schedule, time to next run, and run count. Hovering a job row highlights it; clicking opens `/cron` directly on that job's detail view, and clicking `… N more` opens the full list. Hidden while it has none to show. |
| Transcript marker | Every finished run appends a `scheduled_prompt` entry to the session that received the prompt, with the run outcome. |

The widget and the list share one set of run-state glyphs: `~` running, `!` the last run failed, `*` enabled, `x` paused.

## Schedule formats

Times are local; a 5-field expression means second 0.

| Form | Examples | Notes |
|---|---|---|
| Cron, 5 fields | `0 9 * * *`, `*/15 * * * *`, `0 9-17 * * MON-FRI` | `*`, `n`, `n-m`, `n-m/s`, `*/s`, comma lists, month and day names. Day-of-month and day-of-week are OR'ed when both are restricted, as in cron. |
| Cron, 6 fields | `0 */5 * * * *`, `*/10 * * * * *` | Leading seconds field. |
| Interval | `5m`, `every 2h`, `90s` | Anchored to the epoch grid: fire times are multiples of the interval, so a restart or another tab does not shift them. |
| Relative | `+30s`, `+5m`, `+2h`, `+1d` | Fires once, then the job disables itself. |
| ISO timestamp | `2026-09-23T09:00:00Z`, `2026-09-23 09:00` | A value without a timezone designator is local time. Fires once, then disables. |

## Job ownership and the exactly-once claim

```text
tab A ─┐
tab B ─┼─► per-cwd hub (one per working directory) ─► timers for live tabs' jobs
child ─┘         │
                 ▼  fire
     <cwd>/.pi/cron/jobs.json   claim(id, token) under an exclusive lock
                 │
        winner ──┴── loser: token already stored, run skipped
```

- The store is `<cwd>/.pi/cron/jobs.json`, written through a `<jobs.json>.lock` sidecar and an atomic rename, so concurrent tabs and separate `mpi` processes never interleave a read-modify-write.
- A fire claims the job with a token (the planned fire time for timer runs). The hub writes the claim before it delivers the prompt, so a second tab or a second process sees the token and skips the run. A claim is also refused when the stored `nextRun` has already moved past the tick being fired, so a plan that went stale while a peer ran the same tick cannot deliver it twice.
- A claim left behind by a crashed run is recoverable once it is 30 minutes old; until then the job stays claimed. A crash can therefore delay a run, not drop it.
- A run with no live session still records its outcome in the store and keeps the schedule moving.

## Delivery

- The prompt is injected with `expandPromptTemplates`, so a job may hold `/command`, `$skill`, or a prompt template, exactly like typed input.
- A busy agent receives the prompt as a follow-up instead of losing it.
- Delivery sends a session-owned job strictly to the tab that created it. While that tab is closed or deleted, its jobs stay inert in the store instead of firing into an unrelated tab, and resume automatically if the session is restored. Unowned jobs (subagent-created or legacy) deliver to the first interactive tab. A subagent session is never a delivery target, because subagent sessions do not register.
- One run reaches one session: the store claim picks the delivering process first, and that process picks the target above.

## Subagent sessions

`pi-subagents` names a child session `<type>#<8 characters>`. A session with that name may create and read jobs. The job lands in the parent directory's store and appears in the interactive tabs' widgets, but that session owns no timers and no widget.

## Tool actions

Agents use `cron` for user-requested reminders, future work, and recurring checks, even without naming the tool. If the run time or monitoring interval is missing, they ask before adding a job. Work due now runs immediately; agents do not invent follow-up jobs.

| Action | Required parameters | Notes |
|---|---|---|
| `add` | `schedule`, `prompt` | Optional `name`, `description`, and Smart Gate options (`gateCmd`, `gateWhen`, `gateTimeoutMs`, `gateInjectOutput`). Refused from inside a fired prompt, which prevents a job from scheduling its own chain. |
| `list` | none | Summarises this tab's jobs (plus unowned jobs). |
| `update` | `jobId` | Any of `name`, `description`, `prompt`, `schedule`, `enabled`, `gateCmd` (`""` removes the gate), `gateWhen`, `gateTimeoutMs`, `gateInjectOutput`. |
| `remove` | `jobId` | Deletes the job. |
| `enable` / `disable` | `jobId` | Resumes or pauses without deleting. |
| `fire` | `jobId` | Runs now; still claims and evaluates any configured gate, so a manual fire cannot duplicate a pending run. |
| `cleanup` | none | Deletes this tab's paused jobs (plus unowned paused jobs). |

## Smart Gate

Attach a lightweight pre-flight shell probe to a polling job so the agent wakes only when a condition is met (zero tokens and no transcript noise on closed ticks):

- `gateCmd`: shell command run in the workspace (`store.cwd`) after the store claim and before prompt delivery.
- `gateWhen`:
  - `exit_zero` (default): open on exit code `0`, skip silently otherwise.
  - `exit_nonzero`: open on non-zero exit code (useful for health checks), skip silently on `0`.
  - `changed`: hash `exitCode + stdout + stderr` (SHA-256); the first tick silently records the baseline hash, and later ticks open only when the hash changes.
- `gateTimeoutMs`: probe timeout in ms (`100`–`60000`, default `10000`); timed-out probes are killed by process group and recorded as `error` without waking the agent or overwriting `lastGateHash`.
- `gateInjectOutput`: defaults to `true`, appending up to 4 KB of probe output after `prompt` so leading `/command` or `$skill` templates still expand.

`jobId` accepts an exact id, a unique name, or a unique id prefix. A job with an exhausted schedule (a spent one-shot, or a cron form that will never match again) disables itself instead of firing forever.

Every action returns the same data as `details` and `structuredContent`, with a declared `outputSchema`. Codemode and nested tool callers therefore receive the job objects directly, while the model-facing `content` keeps its readable summary. Business errors such as an unknown `jobId` also carry structured details.

## Overlay keys

| Key | Action |
|---|---|
| `↑` `↓`, `j` `k` | Move the selection |
| `Enter` | Open the job; the detail view scrolls the prompt with `↑`/`↓`, `j`/`k`, `Ctrl+D`/`Ctrl+U`, `g`/`G` |
| `n` | Create a job: schedule, then prompt, then an optional name |
| `space` | Pause or resume the selected job |
| `f` | Fire the selected job now |
| `d` | Remove the selected job. Asks for `y` first |
| `c` | Clean up paused jobs. Asks for `y` first |
| printable characters | Filter; `Ctrl+U` clears the filter |
| `q`, `Esc`, `Ctrl+C` | Close (in the detail view `Esc` returns to the list) |

Inside the create wizard, `Enter` confirms the field and `Esc` returns to the previous field. In the list view, clicking a row selects it, clicking the selected row opens its detail view, and scrolling the mouse wheel moves selection or scrolls the prompt in detail view.

## Tern TSP rendering

The `/cron` management overlay, dock widget, and `cron` tool cards duck-type `renderTsp`, `handleTspEvent`, and `getTspFocusId` with no MixCode-only runtime imports. Inside Tern, they render natively with filter search, inline create wizard, scrollable prompt detail, mouse/touch controls, and dark/light sync; in plain terminals and upstream Pi, they stay standard TUI unchanged.

## Related

- Built-in package folders: [pi-packages](../).
