# mpi-swarm

[中文文档](README.zh.md)

Multi-agent shared-board swarm extension for MixCode (`mpi`) and Pi.

## Overview

- **Multi-Tab native workers & multi-swarm visual grouping on MixCode**: When running inside `mpi` (`MIXCODE=1`), each spawned worker becomes a live background agent tab (`S:<name>`) positioned beside its coordinator tab, and the entire swarm group shares a distinct native MixCode tab color (`/color`, automatically cleared on `/swarm close`). When multiple swarms run concurrently in one instance, worker tabs automatically switch to numbered prefixes (`S1:<name>`, `S2:<name>`) while each worker tab's dock widget and board overlay display `you: @<name> · coord: <tab>` with a one-click jump back to its coordinator.
- **Shared message board**: All swarm members share an append-only board (`<CONFIG_DIR_NAME>/swarm/<id>/board.jsonl`). Messages explicitly mentioning `@<worker>`, `@coordinator`, or `@all` wake only those targets while idle workers rest in zero-cost `waiting` state.
- **Workspace isolation**:
  - `inherit` — share the coordinator's working directory (ideal for read-only reviewers/verifiers).
  - `share` — dedicated `git worktree` under `.mpi-swarm-workspaces/<swarmId>/<worker>` on branch `swarm/<swarmId>/<worker>`.
  - `branch` — isolated `git clone` under `.mpi-swarm-workspaces/<swarmId>/<worker>`.
- **Live model switching & context forking**: Pin models on spawn (`model`), hot-switch waiting/stopped workers or groups (`action="model"`) while keeping conversation context, or fork a worker from an existing member (`fork="coordinator"` or worker name).
- **Classic TUI & TSP parity**: Below-editor dock widget (`SwarmWidgetComponent`) and interactive Swarm Board & Roster overlay (`SwarmBoardView`) with vim keybindings (`j`/`k`, `h`/`l`, `Ctrl+D`/`Ctrl+U`, `g`/`G`, `/`, `q`) and native TSP nodes (`renderTsp`, `handleTspEvent`, `getTspFocusId`) for both desktop and phone viewports.
- **Watchdog & compaction resilience**:
  - `session_compact` automatically injects a one-shot hidden `<mpi-swarm-identity>` anchor on the next turn so compacted workers retain their roster name, isolated branch/workdir, and `swarm_post` reply contract without breaking prompt cache on steady-state turns.
  - Built-in zero-token watchdog tracks tool/turn progress heartbeats and detects `needs-input` (dialog > 45s; suppresses LLM wakeup while the user is focused on that tab), `stalled` (no progress > 5m), `error` (tab error), unexpected `stopped` (tab missing for 15s and at least 30s since instance registration; loading tabs retain their previous status during the grace period), and `silent-finish` (no board post 10s after finishing an initial assignment or a `swarm_post` with `expectReply: true`; ordinary mentions only wake workers), waking the coordinator once with a bounded `peek` summary. Supports one-click/hotkey **Interrupt** (`/swarm interrupt <name|all>`) and force-kill recovery (`--force` / `force: true`).
- **Pure Pi fallback**: Outside MixCode, workers automatically fall back to in-process `createAgentSession` instances.

## Tools

Both tools register with `defaultActive: false` and activate when `/swarm` starts or the session joins an active swarm. They remain declared after `/swarm close` to preserve the prompt cache. In an already-activated session, `add` and `title` can start a new swarm. `models` lists available models without starting one. Other actions require an active swarm.

- `swarm`: Manage swarm lifecycle (`status`, `models`, `add`, `model`, `peek`, `diff`, `merge`, `interrupt`, `kill`, `title`). Each `add` creates one worker. For parallel work, issue separate `add` calls with distinct names (e.g. `frontend` and `backend`) and a `brief` for each. Each call can choose its own `workspace`, `model`, and `fork` source.
- `swarm_post`: Post to the shared message board and wake explicitly `@mentioned` members.

## Commands

- `/swarm` or `/swarm board` — Open the Swarm Board & Roster overlay.
- `/swarm <goal>` — Start a swarm for `<goal>` and ask the coordinator to orchestrate.
- `/swarm status` — Show live member counts and board message count.
- `/swarm peek <name>` — Inspect a worker's latest tool call, reply, screen tail (when blocked/stalled/errored), and on-disk `sessionFile` path without stealing tab focus.
- `/swarm diff <name>` — Show committed and uncommitted git changes in a worker's isolated workspace.
- `/swarm merge <name>` — Safely merge an isolated worker's committed branch into root `HEAD` (aborts cleanly on conflicts).
- `/swarm title <name>` — Rename the swarm.
- `/swarm post <message>` — Post directly to the shared board (e.g. `/swarm post @worker-1 run tests`).
- `/swarm interrupt <name|all>` — Soft-interrupt a running or stuck worker without deleting its workspace.
- `/swarm kill <name|all> [--force|-f]` — Kill a worker, `<base>-*` group, or `all` (closing the swarm and hiding its widget). Refuses when an isolated workspace has uncommitted or unmerged git changes unless `--force` / `-f` is passed (which also soft-interrupts any stuck running tab before closing).
- `/swarm close [--force|-f]` — Alias for `/swarm kill all`.
- `/swarm help` / `/swarm --help` / `/swarm -h` — Show usage.

If Git blocks an interactive `kill` or `close`, review the affected workers, paths and unmerged commit counts before any tab closes. Use `j`/`k` to select, `/` to filter, and `Tab` to switch panes. Filtering does not narrow the command. `F` opens a second confirmation; only `Shift+Y` or **Discard and close** authorizes removal. `Esc` cancels confirmation. Explicit `--force` skips review.
