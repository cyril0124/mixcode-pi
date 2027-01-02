# MixCode Pi (`mpi`)

[中文文档](README.zh.md)

A **multi-tab**, terminal-native AI coding agent powered by the pinned [Pi fork](vendor/pi), packaged as a single standalone executable with 28 built-in extensions in [`pi-packages/`](pi-packages/).

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/cyril0124/mixcode-pi?style=for-the-badge" alt="License"></a>
  <a href="package.json"><img src="https://img.shields.io/github/package-json/v/cyril0124/mixcode-pi?style=for-the-badge" alt="Version"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/build-Bun%20%2B%20Node-black?style=for-the-badge" alt="Build: Bun + Node"></a>
  <a href="https://pi.dev"><img src="https://img.shields.io/badge/Pi-compatible-blue?style=for-the-badge" alt="Pi compatible"></a>
</p>

<p align="center">
  <img src="assets/readme-multi-tab.gif" alt="MixCode Pi multi-tab workspace" width="900">
</p>

> **Why MixCode Pi?**
> Standard terminal AI coding agents lock your terminal to one session; you cannot explore, review, or run parallel tasks while a model is working. MixCode brings fork-native multi-tab concurrency, Agent Tab collaboration, and full Pi package compatibility into one binary: run multiple agents side by side, send work between tabs, persist layouts across restarts, and load the full Pi ecosystem (`npm:...`, custom tools, widgets, and commands).

## Highlights

- **Single standalone executable.** `install.sh` installs one executable (named `mpi` by default) in `<prefix>/bin/`; Bun and Node/npm are build-only prerequisites, not runtime dependencies.
- **Fork-native multi-tab workspace.** Tabs, MixCode Home, sessions, themes, and batch execution run directly in the pinned [Pi fork](vendor/pi) rather than a separate UI layer.
- **Tern Native UI (TSP) for desktop & mobile.** Runs classic TUI in any terminal and automatically upgrades inside [Tern](https://github.com/stencil-hq/tern) (including tmux panes in Tern and mobile viewports) to native GPU-rendered surfaces: proportional typography, dark/light theme sync, clickable composer pills, native pickers/preferences, Agents Board, and touch-friendly mobile Status Sheet and fullscreen Draft Editor.
- **Agent Tab collaboration.** `@tab` mentions autocomplete live peer tabs and inject hidden reference context paired with `mpi status` / `mpi ctl`, plus `/copy-session-info` to copy the current session summary. [Details](pi-packages/mpi-ctl/README.md).
- **28 built-in extensions.** Embeds first-party `mpi-*` packages (also usable on plain [Pi](https://pi.dev)), their bundled skills, and the fork's runtime docs and examples.
- **Zen, compact & inline widget modes.** Hide the tab bar while keeping live peer status markers on the top rule, collapse all chrome into a single-row borderless bar for narrow terminals, or render widgets inline in the chat tail or right-hand side panel.
- **Terminal-first navigation.** Fullscreen windowed transcript with mouse selection, Vim transcript navigation, `Ctrl+P` command palette, `$skill` / `@file` / `@tab` autocomplete, and `/fzf` path insertion.
- **Declarative batch automation.** Open and dispatch a fleet of agent tabs from Lua or TypeScript scripts, with `--batch-dry-run` validation.
- **Runtime diagnostics & controls.** Per-turn inference speed (`tok/s`, `TTFT`, `stall`, `cost`) via [`/tps`](pi-packages/mpi-tps/README.md), elapsed run time and prolonged inactivity via [`mpi-working-timer`](pi-packages/mpi-working-timer/README.md), external session reload via [`/session-sync`](pi-packages/mpi-session-sync/README.md), system prompt/tool inspection via [`/system-prompt` and `/system-tools`](pi-packages/mpi-system-inspect/README.md), nested tool transcripts via [`/transcript chatlog`](pi-packages/mpi-transcript/README.md#nested-tool-calls), and loop protection via [`mpi-stuck-guard`](pi-packages/mpi-stuck-guard/README.md#doom-loop).

---

## Quick start

Requires Bun, Node.js >= 22.19, and npm to build (not at runtime):

```sh
git clone --recurse-submodules https://github.com/cyril0124/mixcode-pi.git
cd mixcode-pi
./install.sh
~/.local/bin/mpi
```

If cloned without `--recurse-submodules`, run `git submodule update --init vendor/pi` before `./install.sh`. Ensure `~/.local/bin` is on your `PATH`. Upgrade via `git pull && git submodule update --init vendor/pi && ./install.sh`.

Models and credentials share Pi's standard config under `PI_CODING_AGENT_DIR` (`~/.pi/agent` by default): `models.json` and `auth.json`. Run `/login` (or `mpi auth`) to authenticate built-in providers; an existing Pi setup works as-is.

---

## Key features

### 1. Multi-tab workspaces & MixCode Home

Run isolated agent sessions side by side in one terminal. Switch tabs with `Tab` / `Shift+Tab`, jump by fuzzy filter with `Ctrl+T`, color tabs with `/color`, and press `Left` on an empty composer to open the **Agents** overview — showing live `Board` counts, `Working` / `Completed` / `Idle` groups, token usage, and conversation previews for every open agent (press `Left` again for MixCode Home, `↑`/`↓` to browse, `Ctrl+F` to filter non-idle agents, and `Enter` to attach). Tab layouts, titles, colors, and unread badges persist across restarts. Reference: [Agent Tabs](vendor/pi/docs/tabs.md), [MixCode Home](vendor/pi/docs/home.md).

<p align="center">
  <img src="assets/readme-agents.gif" alt="MixCode Agents overview" width="900">
</p>

### 2. Agent Tab collaboration

Tabs communicate within the same `mpi` instance or across instances without stealing the keyboard. Mention `@tab` to autocomplete peer tabs and inject hidden reference context, or let an agent drive peers through `mpi status` and `mpi ctl` via the built-in `mpi-ctl` skill. See [Agent Tab collaboration](#agent-tab-collaboration) and [Instance Registry, `status`, and `ctl`](vendor/pi/docs/instance-registry.md).

<p align="center">
  <img src="assets/readme-tab-collab.gif" alt="Agent Tab collaboration with @tab and mpi ctl" width="900">
</p>

### 3. Tern Native UI (TSP) — desktop & mobile

Inside [Tern](https://github.com/stencil-hq/tern) (including tmux panes inside Tern), `mpi` detects Tern Surface Protocol (TSP) at startup with zero configuration and upgrades from the ANSI grid to native surfaces: proportional chat typography, syntax-highlighted tool folds, clickable model/thinking pills, native Model Picker / Command Palette / Settings sheets, and live dark/light appearance sync. In plain terminals it stays classic TUI unchanged.

<p align="center">
  <img src="assets/readme-tsp-desktop.gif" alt="MixCode Pi Tern TSP desktop chat, native pickers, and dark/light sync" width="900">
</p>

Multi-tab navigation and the full-pane **Agents** board also render natively in TSP, with live tab spinners, fuzzy Tab Jump (`Ctrl+T`), stacked Board and Usage meters, and structured conversation previews.

<p align="center">
  <img src="assets/readme-tsp-agents.gif" alt="MixCode Pi Tern TSP multi-tab bar and Agents board" width="900">
</p>

On phone-width viewports (Tern mobile / remote), the layout switches automatically to a compact status bar with a tappable bottom **Status Sheet**, touch-sized pickers, a slide-over widget drawer, and a fullscreen **Draft Editor** sheet. Eight built-in packages (`mpi-ask-user-question`, `mpi-bash`, `mpi-cron`, `mpi-permission`, `mpi-processes`, `mpi-prompt-history`, `mpi-swarm`, `mpi-todo`) ship native TSP overlays or widgets via duck-typed `renderTsp`. Extensions without `renderTsp` use automatic fallback.

<p align="center">
  <img src="assets/readme-tsp-mobile.gif" alt="MixCode Pi Tern TSP mobile touch Status Sheet, Model Picker, and Draft Editor" width="360">
</p>

### 4. Full Pi ecosystem & 28 built-in extensions

Install community Pi packages directly through `mpi install` or `settings.json` (`packages`, e.g. `npm:@tintinweb/pi-subagents`), or use the 28 embedded `mpi-*` packages:

- [`mpi-ask-user-question`](pi-packages/mpi-ask-user-question/README.md): Structured user questionnaire tool (`ask_user_question`) with native TUI and Tern TSP rendering.
- [`mpi-auto-rename`](pi-packages/mpi-auto-rename/README.md): Context-derived session titles (`/auto-rename`).
- [`mpi-bg-compact`](pi-packages/mpi-bg-compact/README.md): Use `/bg-compact config` to save the default switch, summary model and thinking level, or `/bg-compact on` for this session only. The footer shows tokens left until preparation or auto-compaction. `/bg-compact` shows trigger counts and cache hits for this session only.
- [`mpi-bash`](pi-packages/mpi-bash/README.md): Foreground window that auto-detaches long commands to the background with completion notices, `/bash-jobs`, and native Tern TSP widget/log overlay.
- [`mpi-batch-skill`](pi-packages/mpi-batch-skill/README.md): Bundled skill for authoring and validating batch scripts (`$mpi-batch`, `/skill:mpi-batch`).
- [`mpi-codex-relay`](pi-packages/mpi-codex-relay/README.md): Adds the `codex-relay` provider for a relay's Codex-style endpoint using local Codex credentials.
- [`mpi-command-router`](pi-packages/mpi-command-router/README.md): Routes selected Bash command names to configured executables or scripts through per-call `PATH` wrappers.
- [`mpi-cron`](pi-packages/mpi-cron/README.md): Manage persistent schedules (`/cron`, `cron` tool) and temporary loops (`/loop 5m /review`) in one overlay and dock widget, both native in Tern TSP.
- [`mpi-ctl`](pi-packages/mpi-ctl/README.md): `@tab` peer autocomplete, hidden reference context, built-in `mpi-ctl` skill (`mpi status` / `mpi ctl`), and `/copy-session-info`.
- [`mpi-diff-viewer`](pi-packages/mpi-diff-viewer/README.md): In-terminal visual diff viewer with line-level review comments and structured follow-up prompts (`/diff`).
- [`mpi-fzf`](pi-packages/mpi-fzf/README.md): Interactive path picker that inserts a relative file or directory path at the cursor (`/fzf`).
- [`mpi-goal`](pi-packages/mpi-goal/README.md): Long-running goal tracking with progressive tool disclosure and execution budgets.
- [`mpi-herdr-report`](pi-packages/mpi-herdr-report/README.md): Real-time pane status reporting to Herdr (`HERDR_ENV=1`).
- [`mpi-model-attach`](pi-packages/mpi-model-attach/README.md): Add or remove skills and load extra extensions per model (`/model-attach`).
- [`mpi-permission`](pi-packages/mpi-permission/README.md): Fine-grained `allow` / `ask` / `deny` tool execution permission rules (`/permission`) with native Tern TSP rule editor.
- [`mpi-processes`](pi-packages/mpi-processes/README.md): Manage long-running services and watchers with the `process` tool. Use `/ps` to inspect, send input, or stop them, with live logs and a one-line dock that hides when the process list is empty in classic TUI and Tern TSP.
- [`mpi-prompt-history`](pi-packages/mpi-prompt-history/README.md): Prompt recall log and interactive browser with highlighted regex search (`/prompt-history`, `Ctrl+G` cycles scope) and native Tern TSP browser.
- [`mpi-restart`](pi-packages/mpi-restart/README.md): Run `/restart` from an agent tab to apply an installed build and reopen the saved session in the same Linux terminal. Use `/restart --force` to skip only the child process check.
- [`mpi-session-sync`](pi-packages/mpi-session-sync/README.md): Polls the active session file for external writes and reloads on demand or on a timer (`/session-sync`).
- [`mpi-skill-refs`](pi-packages/mpi-skill-refs/README.md): Inline `$skill` autocomplete and prompt expansion.
- [`mpi-subagent-watchdog`](pi-packages/mpi-subagent-watchdog/README.md): Alerts the parent after five minutes of background subagent inactivity without stopping the task.
- [`mpi-stuck-guard`](pi-packages/mpi-stuck-guard/README.md): Guards oversized recursive searches, non-progressing repeated tool calls, stalled provider streams, and repeated parameter-validation failures (`/stuck-guard`).
- [`mpi-swarm`](pi-packages/mpi-swarm/README.md): Use `/swarm` to create named workers in parallel and coordinate them on a shared board. If Git blocks a close, inspect each worker’s files before deciding whether to discard changes.
- [`mpi-system-inspect`](pi-packages/mpi-system-inspect/README.md): Inspect the effective system prompt and active tool definitions with token breakdowns (`/system-prompt`, `/system-tools`).
- [`mpi-todo`](pi-packages/mpi-todo/README.md): Track phased plans with `todo`, open `/todo` to edit them, and check progress in a TUI tree or a native Tern checklist.
- [`mpi-tool-display`](pi-packages/mpi-tool-display/README.md): Compact terminal presentation and grouping presets for tool calls and thinking blocks.
- [`mpi-tool-toggle`](pi-packages/mpi-tool-toggle/README.md): Selectively hide or restore tools from model context (`/tool-toggle`).
- [`mpi-tps`](pi-packages/mpi-tps/README.md): Configurable statusline metrics (`tok/s`, `TTFT`, `stall`, `duration`, `tokens`, `cost`) via `/tps` and `mpi-tps.json`.
- [`mpi-transcript`](pi-packages/mpi-transcript/README.md): View effective LLM context, nested tool chatlog, thinking, and latest replies in nvim, vim, or the in-app viewer (`/transcript`).
- [`mpi-working-timer`](pi-packages/mpi-working-timer/README.md): Shows elapsed run time in the footer and adds idle time after 30 seconds without activity.

<p align="center">
  <img src="assets/readme-right-widget.gif" alt="Extension side panel" width="900">
</p>

### 5. Inline, docked & side-panel widgets

Extension widgets render inline at the tail of the chat by default so they scroll naturally with the conversation, or switch to the fixed editor dock per tab with `/toggle-inline-widgets` (and collapse/expand with `/widgets`). Press `Right` on an empty composer to open all widgets in the resizable right-hand side panel. Reference: [Inline Widgets](vendor/pi/docs/inline-widgets.md), [Widget Layout](vendor/pi/docs/widget-layout.md).

<p align="center">
  <img src="assets/readme-inline-widget.gif" alt="Inline widgets mode" width="900">
</p>

### 6. Vim navigation

Turn the fullscreen transcript into a modal reading surface: scroll with `j`/`k`, page with `Ctrl+U` / `Ctrl+D`, jump to top/bottom with `gg`/`G`, and step between user messages with `Right` / `Shift+Right` and the `User Messages` preview panel. Enter with `/vim` or empty-queue `Ctrl+U` then `u`; leave with `q`. Reference: [Vim Mode](vendor/pi/docs/vim-mode.md).

<p align="center">
  <img src="assets/readme-vim.gif" alt="Vim mode" width="900">
</p>

### 7. Zen mode & ambient status

Hide the tab bar with `/toggle-zen-mode`. Non-focused agents that are working, waiting, finished, or errored report compact markers (`⠋ ⠙ ⠹`, `?`, `✓`, `×`) left-anchored on the top separator, while `Ctrl+T` still switches tabs. Reference: [Zen Mode](vendor/pi/docs/zen-mode.md).

<p align="center">
  <img src="assets/readme-zen.gif" alt="Zen mode" width="900">
</p>

### 8. Compact mode

Maximize transcript rows on narrow or split terminals with `/toggle-compact-mode`. It hides the tab bar, dock footer, message send clocks, and editor borders, turning the composer into a borderless one-row bar (`▎`) with a right-aligned status strip (working status, background-tab markers, short model name, context meter, and mode badges) that yields in priority order as your draft grows. Switching tabs shows a brief toast naming the focused tab.

<p align="center">
  <img src="assets/readme-compact.gif" alt="Compact mode" width="900">
</p>

### 9. In-prompt skill references & autocomplete

Type `$` anywhere in the composer to fuzzy-complete project, global, and installed package skills and embed their instructions into the prompt payload. Set `MPI_PROJECT_SKILLS_ONLY=1` (and `MIXCODE_PROJECT_SKILLS_ONLY=1` for `$` scanning) to restrict sessions to project-local skills. Reference: [`mpi-skill-refs`](pi-packages/mpi-skill-refs/README.md), [Skill Isolation](vendor/pi/docs/skill-isolation.md).

<p align="center">
  <img src="assets/readme-skill.gif" alt="Skill references" width="900">
</p>

### 10. Command palette

Press `Ctrl+P` to fuzzy search and execute built-in slash commands, extension commands, skill commands, and prompt templates without losing your current input draft. Reference: [Command Palette and Quit Confirmation](vendor/pi/docs/command-palette.md).

<p align="center">
  <img src="assets/readme-command-palette.gif" alt="Command palette" width="900">
</p>

### 11. Batch automation

Open a fleet of agent tabs from one Lua or TypeScript script, with per-tab workdir, model, thinking level, and ordered `prompts`. Run inside a live TUI with `/batch script.ts -- <args>`, or from the CLI with `mpi --batch script.ts -- <args>`. Validate plans without opening the TUI via `--batch-dry-run`:

```sh
$ mpi --batch examples/batch/monorepo.ts --batch-dry-run -- packages/core packages/cli
Batch dry-run: 3 request(s)
1. name=core-lint thinking=low workdir=packages/core
   prompt: Run lint and typecheck for the `core` package. Fix all errors without changing behavior.
2. name=cli-lint thinking=low workdir=packages/cli
   prompt: Run lint and typecheck for the `cli` package. Fix all errors without changing behavior.
3. name=summary
   prompt: Summarize lint results across 2 package(s) in /repo.
```

Fourteen runnable examples live in [`examples/batch/`](examples/batch/). Reference: [Batch Scripts](vendor/pi/docs/batch-scripts.md).

<p align="center">
  <img src="assets/readme-batch.gif" alt="Batch automation" width="900">
</p>

---

## Common slash commands & shortcuts

Type `/` in the composer or press `Ctrl+P` to browse every command. The table lists the ones multi-tab work uses most; [Agent Tabs](vendor/pi/docs/tabs.md) has the full list:

| Command | Action |
| --- | --- |
| `/new-session [title]` | Open a new agent tab; `--no-focus` keeps the current tab in front. |
| `/clone` | Copy the active branch into a new tab; both tabs continue independently. |
| `/jump` | Open the Tab Jump switcher (same as `Ctrl+T`). |
| `/tab <index\|title>` | Focus an open tab directly. |
| `/close-session` / `/delete-session` | Close the current tab, keeping its session file or moving it to the trash. |
| `/resume` | Open a past session in a tab of its own. |
| `/rename <title>` / `/color [name]` | Rename the current tab or set its chip color. |
| `/save-tabs [path]` / `/load-tabs [path\|name]` | Save or restore a tab layout as a `.tabs.json` file. |
| `/toggle-zen-mode` / `/toggle-compact-mode` | Hide the tab bar, or collapse all chrome into a one-row bar. |

Core bindings only; run `/hotkeys` in-app or read [Keybindings](vendor/pi/docs/keybindings.md) for the full map and override syntax:

| Key | Scope | Action | Description |
| --- | --- | --- | --- |
| `Tab` / `Shift+Tab` | Global | Next / Previous Tab | Cycle `[Home, ...agents]`; swallowed in Zen mode (use `Ctrl+T`). |
| `Ctrl+P` | Global | Command Palette | Fuzzy search and execute slash commands. |
| `Ctrl+T` | Global | Tab Jump | Interactive switcher with search and `Ctrl+F` non-idle filter. |
| `Ctrl+Q` | Global | Quit Confirmation | Prompt before exiting (`Ctrl+Shift+Q` on Windows/WSL). |
| `Ctrl+U` | Input / Queue | Dequeue / Vim Arm | Edit a queued message (`s`/`f` if both queues hold items), or arm Vim mode (`u` confirms) when no message is queued. |
| `Alt+T` | Global | Cycle Thinking | Cycle thinking level (`Shift+Tab` is rebound to previous tab). |
| `Left` | Empty Input | Home / Agents | Open Agents roster from a tab, or return to MixCode Home from Agents. |
| `Right` | Empty Input | Side Panel | Toggle the right-hand extension widget panel. |
| `Escape` | Global | Smart Escape | Close overlay, cancel notice, or interrupt the active run. |
| `!` | Editor | Bash Command | Run a shell command directly from the composer. |
| `$` | Editor | Skill Autocomplete | Complete project, global, and package skills via `mpi-skill-refs`. |
| `@` | Editor | File / Tab Autocomplete | Complete workspace file paths and live peer tab titles. |

---

## Install & Development

### Install standalone executable

From this checkout, including its `vendor/pi` submodule:

```sh
git submodule update --init vendor/pi
./install.sh
~/.local/bin/mpi
```

- `./install.sh --prefix /your/prefix` installs to `/your/prefix/bin/mpi`.
- `--name custom-mpi` installs to `/your/prefix/bin/custom-mpi` (changes only the filename, not app identity).
- `VENDOR_PI=/path/to/pi ./install.sh` builds against a local Pi fork checkout instead of `vendor/pi`.

Each fork build requires network access to refresh and validate the model catalog; a failed refresh stops the build. The installed executable does not need this repository or adjacent asset files at runtime. On Linux, runtime assets unpack to `$XDG_CACHE_HOME/mpi/tmp/mixcode-pi-*` (default `~/.cache/mpi/tmp/mixcode-pi-*`; relative cache paths are ignored) and clean up on normal exit; macOS and Windows use OS temporary directories. Built-in extensions and fork docs persist in `extensions/` and `mixcode-docs/` under `PI_CODING_AGENT_DIR` (default `~/.pi/agent`).

### Local development & release

```sh
git submodule update --init vendor/pi
./run.sh
```

- `./run.sh` rebuilds the fork and local binary (`dist/mpi`) incrementally when inputs change, reusing fork dependencies while the lockfile checksum matches.
- `bun run check` builds the fork and binary, refreshes local SDK links, and runs typecheck, lint, and package tests.
- `./release.sh` cross-compiles platform-specific standalone executables (see `./release.sh --help` and [`.github/workflows/release.yml`](.github/workflows/release.yml)).
- To advance Pi, update the fork repository and then the pinned `vendor/pi` submodule commit here; do not patch registry packages in this repository.

---

## Usage

```sh
mpi                             # Start interactive TUI in current directory
mpi --batch script.ts -- arg1   # Run batch automation script (.lua or .ts)
mpi --batch script.ts --batch-dry-run
mpi --print "..."               # Non-interactive prompt mode
mpi --list-models               # List available models, then exit
mpi status                      # List live instances and tab states
mpi ctl --help                  # Control a live instance or tab
mpi auth --help                 # Manage provider credentials
mpi mcp --help                  # Manage MCP servers
```

## Agent Tab collaboration

An agent tab drives its own TUI, or any other live `mpi` instance, with `mpi status` / `mpi ctl` over a `0600` Unix socket. Send prompts or slash commands to a peer tab without stealing focus, wait for completion, and read the reply; target another instance with `--pid` or `--workdir`.

```sh
mpi status --json
mpi ctl --tab Agent-01 send-prompt '/compact'
mpi ctl --workdir ~/other-proj --tab Reviewer send-prompt 'review the diff'
mpi ctl --tab Agent-01 wait && mpi ctl --tab Agent-01 last-message
```

Full skill reference: [`pi-packages/mpi-ctl/skills/mpi-ctl/SKILL.md`](pi-packages/mpi-ctl/skills/mpi-ctl/SKILL.md) (installed at `<agentDir>/extensions/mpi-ctl/skills/mpi-ctl/SKILL.md` at runtime). Inspired by [Herdr](https://herdr.dev).

---

## Documentation

Host behavior lives in [`vendor/pi/docs/`](vendor/pi/docs/README.md); extension behavior lives beside each package in [`pi-packages/`](pi-packages/).

- [Fork Documentation Index](vendor/pi/docs/README.md)
- [Agent Tabs](vendor/pi/docs/tabs.md)
- [MixCode Home](vendor/pi/docs/home.md)
- [Keybindings](vendor/pi/docs/keybindings.md)
- [Command Palette & Quit Confirmation](vendor/pi/docs/command-palette.md)
- [Vim Mode](vendor/pi/docs/vim-mode.md)
- [Zen Mode](vendor/pi/docs/zen-mode.md)
- [Inline Widgets](vendor/pi/docs/inline-widgets.md)
- [Widget Layout & Side Panel](vendor/pi/docs/widget-layout.md)
- [Windowed Transcript](vendor/pi/docs/windowed-transcript.md) & [Mouse Selection](vendor/pi/docs/mouse-selection.md)
- [Input Dock](vendor/pi/docs/input-dock.md), [Icons](vendor/pi/docs/icons.md) & [Thinking Tail Preview](vendor/pi/docs/thinking-tail-preview.md)
- [Console History](vendor/pi/docs/console-history.md) & [Provider Error Diagnostics](vendor/pi/docs/provider-errors.md)
- [Batch Scripts](vendor/pi/docs/batch-scripts.md)
- [Skill Isolation](vendor/pi/docs/skill-isolation.md)
- [Instance Registry, `status`, and `ctl`](vendor/pi/docs/instance-registry.md)
- [Herdr Pane Reporting](vendor/pi/docs/herdr.md)
- [Upstream Drift](vendor/pi/docs/upstream-drift.md)

The previous standalone source build and removed host implementation remain available in the `master` branch's Git history.

---

## About this project

This is an AI-developed project used daily to develop `mpi` itself. If you only want reusable extensions, browse [`pi-packages/`](pi-packages/) — every `mpi-*` package works on plain [Pi](https://pi.dev) as well.

Licensed under the [MIT License](LICENSE).

## Acknowledgements

- [Pi](https://pi.dev) by Mario Zechner ([earendil-works/pi](https://github.com/earendil-works/pi)). MixCode builds on Pi's agent core, extension system, and TUI toolkit (`pi-coding-agent`, `pi-tui`, `pi-ai`, `pi-agent-core`).
- [Tern](https://github.com/stencil-hq/tern) by Stencil. MixCode's native desktop and mobile UI runs on Tern and the Tern Surface Protocol (TSP).
