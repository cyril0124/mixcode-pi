---
name: mpi-ctl
description: Use to inspect live MixCode instances or control their tabs with mpi status or mpi ctl.
---

# mpi status / ctl

Use only a running MixCode TUI listening on the [ctl socket](#agentdir-and-instance-files). If the tab is missing, ask the user to open it. Never launch a TUI.

## Destructive actions

Before irreversible actions on a live TUI, recheck the target with `mpi status --json` and get explicit user approval **in the same turn**. This includes `/delete-*`, `/delete-session yes`, `/delete-all-sessions`, `/close-all-sessions` and `--focus send-keys C-q` followed by `y` (quits the entire TUI). Plain prompts, reads, `wait`, `/model` and `/thinking` need no approval.

## Send to a peer

**1. Identify yourself and the target.**

```text
echo "$MIXCODE" "$MIXCODE_TAB_TITLE" "$MIXCODE_FOCUSED_TAB_TITLE"
mpi status --json
```

`MIXCODE_TAB_TITLE` is you. Never prompt yourself. Select the peer's `pid` and `tabs[].tabTitle` or `sessionId` from status. Use [background targeting](#targeting-and-focus) unless switching focus intentionally.

**2. Send text and slash commands with `send-prompt`.** It attributes plain prompts automatically; omit “I am <title>”. `send-keys` loses attribution and breaks multiline text.

```text
mpi ctl --pid <n> --tab <title> send-prompt 'Review the current diff for risks only.'
mpi ctl --tab <title> send-prompt <<'EOF'
line1
line2
EOF
```

**3. Choose one completion mode.** ACK means accepted, not done.

- **Reply requested** (`--expect-response` or in the prompt): after ACK, check at most once (`wait --timeout 5`). Unblock `wait-for-input` first. Say which tab you're waiting for and **end your turn**. Replies queue until the tool returns; long waits delay delivery and can stall both tabs.
- **No reply requested** (default): poll with `mpi ctl --tab <title> wait --timeout 90 --json`.

| Poll result | Action |
|---|---|
| `finished` | Read `last-message --role a --json` or `last-tool --json`. |
| `wait-for-input` | Read the question at the **tail of `dump-screen`**, not in chat history. Answer as below. |
| `error` / `Not Ready` | Command failed. Check `last-message --role a` or `dump-screen`. |
| `running` / `thinking` | Timeout (`timedOut: true`); turn still live. |

For open overlays use `--tab <title> send-keys`, never `send-prompt`. Read before answering: `y`/`n` for confirmation, `delete` for DELETE-all (ignores `y`), `Escape` to leave a picker unchanged. For questions/settings, send keys and wait again.

## Receive from a peer

Your prompt starts with `This prompt came from another MixCode tab (<title>, pid <n>) via \`mpi ctl\`, not from the human user.`

Handle as a peer request. If `--expect-response` instructions are present, finish the task and reply to the exact `--pid` and `--tab` provided:

```text
mpi ctl --pid <n> --tab '<sender title>' send-prompt <<'EOF'
<your result>
EOF
```

Omit `--expect-response` unless explicitly requested. After ACK, **end your turn** without waiting on the sender.

## Slash commands

- Prefer background arguments: `/model <id>`, `/thinking <level>`, `/context-limit <value>`, `/load-extension <path...>`, `/new-session --no-focus <title>`. Check `mpi --list-models` before `/model` or `/thinking`.
- Mounted UI changes and pickers reject background `--tab`: use `--focus` for `/close-session yes`, `/delete-session yes`, `/settings`, bare `/model`, etc.
- Execution is asynchronous. After ACK, check `wait` and the `dump-screen` tail for errors.

## Compact or load extensions

- Prefer native `compact [provider/modelId] [instructions]` (same syntax as `/compact`; the model override applies only to this summary and does not change the tab's active model). Run `mpi --list-models [search]` and combine the `provider` and `model` columns into `provider/modelId` — a leading word without `provider/` is treated as instruction text. Idle tabs start immediately. `send-prompt '/compact ...'` is rejected on self or busy tabs because it aborts the turn without resuming.
- `load-extension` temporarily loads local files/directories in one tab without editing `settings.json` or changing focus by default. Prefer one self-contained file in `/tmp/` for easy cleanup. Avoid project and user `.pi/` unless explicitly requested: Pi auto-discovers extensions across tabs/sessions.
- **Busy tab:** both return immediately with `queued: true`. Pass `--continue <prompt>` and **end your turn immediately**. At the turn boundary the host compacts or reloads, then resumes with compacted context or new tools and skills. Only these two operations with `--continue` safely target `--tab "$MIXCODE_TAB_TITLE"`. Never wait on yourself.

## Tab lifecycle

Prefer ctl over `/new-session` and `/close-session`. Confirm before closing a tab you didn't create. Create/clone: one optional title (positional or `--title`), existing `--cwd` directory, `--after-session <id>` for placement.

`abort-tab` stops the current turn, not the tab. Verify `--pid` and `--session`; interrupt only on explicit user request.

# Reference

See `mpi ctl --help` for authoritative commands and flags.

## agentDir and instance files

```text
agentDir = $PI_CODING_AGENT_DIR   # if set, non-empty; leading ~ is expanded
         | ~/.pi/agent            # default

<agentDir>/mixcode-pi/instances/<hostname>/<pid>.sock    # ctl socket (mode 0600)
<agentDir>/mixcode-pi/instances/<hostname>/<pid>.json    # status snapshot
```

## Environment variables

| Variable | Meaning |
|---|---|
| `MIXCODE` | Set (`1`) inside MixCode, unset/falsy in bare `pi`. |
| `MIXCODE_PID` | PID of the owning `mpi` host process. Acts as implicit `--pid` when neither `--pid` nor `--workdir` is passed. |
| `MIXCODE_TAB_TITLE` | Live title of **this** agent tab (injected per `bash` tool call; unset in `!` shells). |
| `MIXCODE_FOCUSED_TAB_TITLE` | Title of the UI-focused agent tab (unset when Home is focused). |

## Targeting and focus

- Choose `--tab <title>` or `--session <id>` (`home` for Home). Use `--session` for duplicate titles or across renames. Neither switches focus by default.
- `--focus` switches to the target before execution (required for live keys without a waiting overlay). It requires a target except on create/clone, where it focuses the new tab.
- `set-color`, `rename-tab` and `abort-tab` ignore `--focus` and reject Home.
- No target: live UI focus (`live focus` / `reason`). `create-tab` forbids a target; `close-tab` requires one.
- `Not Ready`: wait for extensions to load before sending commands.

## Commands

Use `mpi ctl [--pid <n>] [--tab <title> | --session <id>] [--focus] <command> [--json]` subject to the targeting rules above.

```text
last-message --role <assistant|a|user|u> [--from <n> --to <m>]
last-tool [--from <n> --to <m>]
wait [--timeout <sec>]
dump-screen [--ansi] [--width <n>]
send-keys [-l|--literal] [key...]
send-prompt [--expect-response] [text...]
compact [provider/modelId] [instructions] [--continue <prompt>]
load-extension <path...> [--continue <prompt>]
create-tab [title | --title <title>] [--cwd <path>] [--after-session <id>]
clone-tab [title | --title <title>] [--cwd <path>] [--after-session <id>]
close-tab
set-color <color|clear>
rename-tab <title> | --title <title>
abort-tab
```

- `last-message` requires `--role`; count from 1, newest first.
- `wait` defaults to 60s; `0` checks once. For stdin, omit `send-prompt` text or pass `-`.
- `clone-tab` creates a sibling and rejects Home or `Not Ready`. `close-tab` runs in the background and refuses Home, the last tab or a busy tab.

## Output truncation & `--json`

- **Text mode (default)**: outputs over 8192 bytes for `last-message`, `last-tool`, and `dump-screen` are truncated to a 4096-byte UTF-8 tail on stdout, with the full ANSI-free text written to `/tmp/mpi-ctl-<pid>-<command>-<ms>.txt` (`mode 0600`).
- **JSON mode (`--json`)**: supported on **every** `mpi ctl` command and on `mpi status`. Emits complete, untruncated JSON on stdout. On errors, `mpi ctl ... --json` emits `{ "ok": false, ..., "error": "..." }` to stdout and exits with status `1`.

### `mpi status --json`

```json
{
  "instances": [
    {
      "pid": 1234,
      "workdir": "~/proj",
      "createdAt": "2026-12-08T08:00:00.000Z",
      "focus": "tab",
      "activeTabTitle": "Agent-01",
      "tabs": [
        {
          "state": "idle",
          "status": "idle",
          "tabTitle": "Agent-01",
          "sessionId": "01a0...",
          "lastActivity": "2026-12-08T08:05:00.000Z"
        }
      ]
    }
  ]
}
```

### `mpi ctl ... --json`

Envelope: `{ ok, op, pid, tab, session, reason? }` plus `error` on failure.

- `last-message --role a|u`: `role`, `from`, `to`, `messages: [{ role, text, timestamp?, time }]`.
- `last-tool`: `from`, `to`, `tools: [{ title, status, command?, text, timestamp?, time }]`.
- `wait`: `status`, `timeout`, `timedOut`.
- `dump-screen`: `width`, `text` (ANSI stripped unless `--ansi`).
- `compact`: `status` (`"started" | "queued"`), `queued`, `continued`, and optional `modelRef`.
- `load-extension`: `status` (`"loaded" | "queued"`), `paths`, `queued`, `continued`.
- `create-tab` / `clone-tab`: `tab` and `session` identify the newly created/cloned tab; adds `workdir`.
- `close-tab`: `workdir`, `closed: true`.
- `set-color` / `rename-tab`: `workdir`.
- `send-prompt` / `send-keys` / `abort-tab`: envelope only (`ok: true`).
