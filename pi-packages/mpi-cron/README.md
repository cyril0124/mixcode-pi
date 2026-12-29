# mpi-cron

[中文文档](README.zh.md)

`/cron` and `/loop` share one manager and dock widget. Persistent jobs live in `<cwd>/.pi/cron/jobs.json` and resume with their creating tab’s session (`createdBy`). Unowned jobs (subagent-created or legacy) remain visible across interactive tabs.


## Surfaces

| Surface | Purpose |
|---|---|
| `cron` tool | Agents create, list, update, remove, enable/disable, fire, and clean up jobs for the current tab (plus unowned jobs). |
| `/cron` | Management overlay for the current tab's jobs (plus unowned jobs): filtered job list with schedule, run count/cap, and last-run age; inline create and in-place edit wizards with live next-3-run preview and optional `maxRuns`/`expiresAt` limits; job detail with prompt, failure reason, recent runs, pause/resume, fire now, remove, cleanup. |
| `/cron stop <id\|name>` | Remove a job owned by the current tab by id or name without opening the overlay. Tab-completion lists this tab's active jobs. |
| Widget | `belowEditor` dock showing this tab's own jobs and subagent-created jobs, with status, schedule, time to next run, and run count. Hovering a job row highlights it; clicking opens `/cron` directly on that job's detail view, and clicking `… N more` opens the full list. Hidden while it has none to show. |
| Transcript marker | Every finished run appends a `scheduled_prompt` entry to the session that received the prompt, with the run outcome. |

The widget and the list share one set of run-state glyphs: `~` running, `!` the last run failed, `*` enabled, `x` paused.

## Temporary loops: /loop

`/loop 5m --max-runs 3 /review` runs now and twice more at five-minute intervals. Intervals default to `10m`, have a `10s` minimum, and accept decimals with `s`, `m`, `h`, or `d`. Loops default to `defer`, expire after seven days, and disappear when the tab closes. They live in memory, never in `jobs.json`.

Bare `/loop` and `/cron` open the same list. The widget and manager share tab-local display numbers. Loop numbers also work in `/loop` subcommands; those commands and their completions target only this tab's loops. Other display numbers can change when a loop reserves a number. Use the job name or UUID for `/cron stop`. Prompts can span multiple lines.

```text
/loop help | --help | -h
/loop [interval] [--max-runs N] [--] <prompt>
/loop interval <id|name> <interval>
/loop prompt <id|name> <prompt>
/loop max-runs <id|name> <N|unlimited>
/loop stop <id|name>
```

Only successful creation emits `mpi:prompt-history:record` with `{ text: "/loop <args>" }`. Management commands and invalid input stay out of prompt history.

### Loop run limits

```bash
/loop 2h --max-runs 3 check deploy status
/loop --max-runs 3 check deploy status
/loop max-runs 1 5
/loop max-runs 1 unlimited
```

`--max-runs N` sets the total at creation. Place it before the prompt; the interval may appear before or after it, so `30m --max-runs 3 x` and `--max-runs 3 30m x` are equivalent. Omitting the option means unlimited runs. `N` must be a decimal positive safe integer, at most `9007199254740991`. Missing values, invalid counts, and duplicate options before the prompt report `Error:` without creating a loop.

The immediate first run and subsequent timer or deferred deliveries count toward the total. Reaching the limit removes the loop and cancels its timers. Skipped ticks and manual `f` fires do not change the counter. A limit of `1` delivers only the immediate first run.

`/loop max-runs <id|name> <N|unlimited>` changes an active loop's total, not its remaining runs. It preserves the executed count, interval, next run time, and pending state, without firing. A total below the executed count reports `Error:`; a total equal to it stops the loop and discards any pending delivery. `unlimited` removes the count limit. Existing expiry and conflict rules still apply.

The detail view uses the same validation: open `/loop`, select a loop, press `Enter`, then `c`. Enter a total, or leave it blank to remove the limit. Both interfaces update the same limit shown as `1/3`.

Options are parsed only before the prompt; `check --max-runs 3` remains literal prompt text. Use `--` to make everything after it literal, including a trailing `every` clause:

```bash
/loop 2h -- --max-runs 3
/loop --max-runs 3 -- check every 2h
```

Without `--`, the default-interval form can use a trailing interval clause, such as `/loop --max-runs 3 check every 2 hours`. An interval token right after `--max-runs N`, or an explicit leading interval, takes precedence.

## Schedule formats

Times are local; a 5-field expression means second 0.

| Form | Examples | Notes |
|---|---|---|
| Cron, 5 fields | `0 9 * * *`, `*/15 * * * *`, `0 9-17 * * MON-FRI` | `*`, `n`, `n-m`, `n-m/s`, `*/s`, comma lists, month and day names. Day-of-month and day-of-week are OR'ed when both are restricted, as in cron. |
| Cron, 6 fields | `0 */5 * * * *`, `*/10 * * * * *` | Leading seconds field. |
| Interval | `5m`, `every 2h`, `90s` | By default, anchored to the epoch grid: fire times are multiples of the interval, so a restart or another tab does not shift them. |
| Relative | `+30s`, `+5m`, `+2h`, `+1d` | Fires once, then the job disables itself. |
| ISO timestamp | `2026-09-23T09:00:00Z`, `2026-09-23 09:00` | A value without a timezone designator is local time. Fires once, then disables. |

## Persistent job ownership and claims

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
- `whenBusy`: `followUp` queues the prompt, `skip` drops the tick, and `defer` combines missed ticks into one `waiting` delivery. An aborted `agent_settled` leaves it pending until a normal settlement or an idle timer tick.
- Delivery sends a session-owned job strictly to the tab that created it. While that tab is closed or deleted, its persistent jobs stay inert in the store instead of firing into an unrelated tab, and resume automatically if the session is restored. Unowned jobs (subagent-created or legacy) deliver to the first interactive tab. A subagent session is never a delivery target, because subagent sessions do not register.
- Each persistent run reaches one session: the store claim picks the delivering process first, and that process picks the target above.

## Subagent sessions

`pi-subagents` names a child session `<type>#<8 characters>`. A session with that name may create and read jobs. The job lands in the parent directory's store and appears in the interactive tabs' widgets, but that session owns no timers and no widget.

## Tool actions

Agents use `cron` for user-requested reminders, future work, and recurring checks, even without naming the tool. If the run time or monitoring interval is missing, they ask before adding a job. Work due now runs immediately; agents do not invent follow-up jobs.

| Action | Required parameters | Notes |
|---|---|---|
| `add` | `schedule`, `prompt` | Optional `name`, `description`, stop limits (`expiresAt` as `+2h`/`+1d`/ISO timestamp, `maxRuns` positive integer), and Smart Gate options (`gateCmd`, `gateWhen`, `gateTimeoutMs`, `gateInjectOutput`). Refused from inside a fired prompt, which prevents a job from scheduling its own chain. |
| `list` | none | Summarises this tab's jobs (plus unowned jobs), including `maxRuns`, `expiresAt`, and `lastError`. |
| `update` | `jobId` | Any of `name`, `description`, `prompt`, `schedule`, `enabled`, `expiresAt` (`""` removes), `maxRuns` (`0` removes), `gateCmd` (`""` removes the gate), `gateWhen`, `gateTimeoutMs`, `gateInjectOutput`. |
| `remove` | `jobId` | Deletes the job. |
| `enable` / `disable` | `jobId` | Resumes or pauses without deleting. |
| `fire` | `jobId` | Runs now; still claims and evaluates any configured gate, so a manual fire cannot duplicate a pending run. |
| `cleanup` | none | Removes paused jobs visible to this tab, excluding loops created with `/loop`. |

`add` accepts `ephemeral: true` (memory only) and `runImmediately: true` (fire on creation). Both default to `false`. `add` and `update` accept `whenBusy` (default `followUp`) and `intervalAnchor` (default `aligned`). For a `5m` job created at 12:03, the next tick is 12:05 with `aligned` or 12:08 with `relative`. `/loop` uses `relative`.

## Stop limits and run history

- `maxRuns`: stop a repeating job automatically after `N` deliveries (Smart Gate skipped ticks do not count toward `maxRuns`). Shown as `runs/max` in the tool, widget, and `/cron` view.
- `expiresAt`: stop a job automatically once its next scheduled run would pass this deadline (`+30m`, `+2h`, `+1d`, or ISO timestamp).
- `lastError` and `runHistory`: failed deliveries and gate errors persist the failure reason in `lastError` (cleared on the next successful run) and keep up to 10 recent execution records (`ok`/`error`, newest first) in `runHistory`, surfaced in `cron list` and the `/cron` detail view.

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
| `h` / `l` | Switch between All, Active, Paused and Failed. Failed includes jobs whose last run failed, even if paused. |
| `Enter` | Open the job; the detail view shows metadata, `lastError`, recent runs, and scrolls the prompt with `↑`/`↓`, `j`/`k`, `Ctrl+D`/`Ctrl+U`, `g`/`G` |
| `n` | Create a job: schedule (with live next-3-run preview), prompt, optional name, and for repeating schedules optional `maxRuns` and `expiresAt` |
| `e` | Edit the selected or open job in place (schedule, prompt, name, `maxRuns`, `expiresAt`) |
| `/` | Focus the filter input (disables single-letter shortcuts while typing) |
| `space` | Pause or resume the selected job |
| `f` | Fire the selected job now |
| `d` | Remove the selected job. Asks for `y` first |
| `c` | In the list, confirm cleanup of paused jobs with `y` (excludes `/loop`). In details, set total runs; leave blank for unlimited. |
| `i`, `p`, `m`, `x` (details) | Edit schedule, edit prompt, cycle busy policy, or remove the job. |
| printable characters | Filter; `Ctrl+U` clears the filter |
| `q`, `Esc`, `Ctrl+C` | Close (in the detail view `Esc` returns to the list) |

Inside the create wizard, `Enter` confirms the field and `Esc` returns to the previous field. In the list view, clicking a row selects it, clicking the selected row opens its detail view, and scrolling the mouse wheel moves selection or scrolls the prompt in detail view.

## Tern TSP rendering

The `/cron` management overlay, dock widget, and `cron` tool cards duck-type `renderTsp`, `handleTspEvent`, and `getTspFocusId` with no MixCode-only runtime imports. Inside Tern, they render natively with filter search, inline create wizard, scrollable prompt detail, mouse/touch controls, and dark/light sync; in plain terminals and upstream Pi, they stay standard TUI unchanged.

## Related

- Built-in package folders: [pi-packages](../).
