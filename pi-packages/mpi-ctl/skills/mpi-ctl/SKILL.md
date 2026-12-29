---
name: mpi-ctl
description: Use to inspect live MixCode instances or control their tabs with mpi status or mpi ctl.
---

# mpi status / ctl

Agent Tab collaboration: drive a **live** MixCode TUI. Never start a new TUI for this. The target process must already be running and listening on `<agentDir>/mixcode-pi/instances/<hostname>/<pid>.sock`.

Two roles, two flows. Flow A covers driving another tab. Flow B covers answering a prompt that arrived via ctl. The reference sections after the flows carry the command, flag, and JSON schema details.

## Flow A: drive another tab (sender)

**1. Locate.** Read your env, then list live instances:

```text
echo "$MIXCODE" "$MIXCODE_TAB_TITLE" "$MIXCODE_FOCUSED_TAB_TITLE"
mpi status --json
```

Use `MIXCODE_TAB_TITLE` as "me"; never default a target to your own title. Pick the target instance's `pid` and the target `tabs[].tabTitle` / `sessionId` from the status output. Target with `--tab` or `--session`, which **never changes UI focus by default**. Add `--focus` only when you intentionally want to switch the human's UI to that target or inject live keys with no overlay waiting. Full rules: [Targeting and focus](#targeting-and-focus).

**2. Send.** Use `send-prompt` (not `send-keys`) for every text prompt or `/slash` command. Multi-line via heredoc:

```text
mpi ctl --pid <n> --tab <title> send-prompt 'Review the current diff for risks only.'
mpi ctl --tab <title> send-prompt <<'EOF'
line1
line2
EOF
```

Plain prompts are auto-wrapped so the receiver sees they came from another tab via ctl. Do not write "I am <title>" yourself.

**3. Close the loop in exactly one mode per prompt.** ACK from `send-prompt` means accepted, not done. Fire-and-forget is a bug.

**Poll** (default, when you did not request a reply):

```text
mpi ctl --tab <title> wait --timeout 90 --json
# finished            -> last-message --role a --json (or last-tool --json)
# wait-for-input      -> dump-screen, read from the tail. The question lives on the
#                        screen, not in chat history, so answer from the tail.
#                        An open overlay is answered with keys, never with send-prompt:
#                        Y/N confirm  -> --tab send-keys y  (STOP: read the question first) or n
#                        DELETE-all confirm -> --tab send-keys delete (ignores y)
#                        picker       -> --tab send-keys Escape to leave it unchanged
#                        question / settings -> --tab send-keys, then wait again
# error | Not Ready   -> command failed; read last-message --role a / dump-screen for cause
# running | thinking  -> timed out (timedOut: true); the turn is still live
```

**Callback** (`--expect-response`, or your prompt asks for a reply): the peer pushes the result back to your tab. After the ACK, at most one short check (`wait --timeout 5`; on `wait-for-input`, unblock the peer first), then **end your turn** and say you are waiting for that tab's reply. Never sit in a long `wait` for it: the reply is a queued message injected only after your current tool call returns, so a long wait delays your own wake-up and risks a mutual wait.

**Slash commands.** Send with `send-prompt`, and prefer direct argument forms so no overlay opens: `/model <id>`, `/thinking <level>`, `/context-limit <value>`, `/load-extension <path...>`, `/new-session --no-focus <title>` all work in background `--tab` mode (for `/compact`, prefer native `mpi ctl compact`; `send-prompt '/compact ...'` is rejected on your own tab or any busy tab because it aborts the turn without resuming). Commands that mutate the mounted UI or open interactive pickers/selectors (including `/close-session yes`, `/delete-session yes`, `/settings`, `/model` without arguments) reject in background `--tab` mode and require `--focus`. Slash execution is asynchronous after ACK; check `wait` and `dump-screen` tail for errors. Before `/model` or `/thinking`, read valid IDs with `mpi --list-models`.

**Context compaction (`compact`).** Use `mpi ctl [--tab <title>] compact [args...] [--continue <prompt>] [--json]` to compact a tab without aborting an active turn (supports the same optional leading `provider/modelId` + custom instructions syntax as `/compact`). If the target tab is idle, compaction starts immediately (`status: "started"`). If the target tab is busy (including compacting **your own** tab via `--tab "$MIXCODE_TAB_TITLE"`), `compact` returns immediately with `queued: true`; pass `--continue <prompt>` and **end your turn immediately** (never run `wait` on yourself) so the host compacts at the turn boundary and resumes you with the compacted context.

**Dynamic extension loading (`load-extension`).** Use `mpi ctl [--tab <title>] load-extension <path...> [--continue <prompt>] [--json]` to temporarily load local file/directory extensions into one tab without touching `settings.json` or stealing focus. When writing a temporary extension for this, prefer a single self-contained file for easier management and cleanup, and do **not** put it inside `.pi/` (project `.pi/` or `~/.pi/`) unless the user explicitly asks, so Pi does not auto-discover it across other tabs or sessions. If the target tab is currently busy (including loading an extension into **your own** tab via `--tab "$MIXCODE_TAB_TITLE"`), `load-extension` returns immediately with `queued: true`; pass `--continue <prompt>` and **end your turn immediately** (never run `wait` on yourself) so the host reloads the tab at the turn boundary and resumes you with the new extension's tools and skills active.

**Tab lifecycle (`create-tab`, `clone-tab`, `close-tab`).** Prefer native ctl subcommands over `/new-session` or `/close-session` when creating, cloning, or closing tabs: all three keep UI focus unchanged by default (`--focus` switches to the created/cloned tab), and `create-tab` / `clone-tab` accept `[title]` or `--title <title>` (not both), `--cwd <path>` (existing directory), and `--after-session <id>` for placement. `create-tab` rejects `--tab`/`--session`; `close-tab` requires `--tab` or `--session` and refuses Home, the last remaining tab, or a busy tab. Confirm with the user before closing a tab you did not create.

**STOP: confirm with the user before sending destructive commands.** They affect a live tab a human may be watching and cannot be undone: `/delete-session yes`, `/delete-all-sessions`, `/close-all-sessions`, and `--focus send-keys C-q` + `y` (quits the whole TUI). Re-read the target from `mpi status --json` and get an explicit OK in the same turn. Plain prompts, reads, `wait`, `/model`, and `/thinking` need no confirmation.

## Flow B: you received a prompt via ctl (receiver)

Your prompt starts with `This prompt came from another MixCode tab (<title>, pid <n>) via \`mpi ctl\`, not from the human user.`

- **Without reply instructions.** Treat it as a normal request from a peer agent. Do not add "I am <tab>" prefaces; ctl adds attribution automatically when you send.
- **With `--expect-response` instructions.** Finish the request, then send the result back using the exact `--pid` and `--tab` shown in the prompt:

  ```text
  mpi ctl --pid <n> --tab '<sender title>' send-prompt <<'EOF'
  <your result>
  EOF
  ```

  - Do **not** pass `--expect-response` on that reply unless explicitly asked.
  - After the reply is ACKed, **end your turn**. Do not `wait` on the requester.

---

## Red lines

| Never | Why | Instead |
|---|---|---|
| Start a new TUI to get a target | ctl only drives an already-running instance | Ask the user to open the tab |
| `send-keys` to submit a prompt | Unwrapped, unattributed, breaks multi-line text | `send-prompt` |
| Stop at the ACK | ACK means accepted, not done | Poll or callback, exactly one per prompt |
| Long `wait` for an `--expect-response` reply | Mutual wait stalls both tabs until timeout | Short check, then end your turn |
| Answer `wait-for-input` from `last-message` | The prompt lives on screen, not in chat history | `dump-screen`, read the tail |
| Target your own `MIXCODE_TAB_TITLE` | You prompt yourself (only `load-extension --continue` and `compact --continue` safely self-target) | Pick the target from `mpi status --json`, or use `compact --continue` / `load-extension --continue` for self |
| Send `/compact` via `send-prompt` to yourself or a busy tab | Aborts the active turn without resuming (and ctl rejects it) | Use `mpi ctl --tab "$MIXCODE_TAB_TITLE" compact [args...] --continue "<prompt>"` and end your turn |
| Pass `--focus` by default | Steals UI focus from the human | Use `--tab` / `--session` without `--focus` |
| Omit `--role` on `last-message` | `last-message` requires `--role <a\|u>` | Pass `--role a` (assistant) or `--role u` (user) |
| Send destructive commands without user OK | `/delete-*` and `*-all-sessions` are irreversible | Confirm with the user first |
| Put ad-hoc `load-extension` files inside `.pi/` without user request | Pi auto-discovers `.pi/` across tabs/sessions | Keep it as a single file outside `.pi/` (e.g., `/tmp/`), unless the user asks for `.pi/` |

---

# Reference

Run `mpi ctl --help` for the authoritative command and flag list.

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

- `--tab <title>` and `--session <id>` (`home` for Home) are mutually exclusive and **do not switch UI focus** by default.
- Add `--focus` alongside `--tab` or `--session` to switch UI focus before executing (`--focus` alone is an error except on `create-tab` and `clone-tab`, where it focuses the new tab).
- Omit `--tab` and `--session` to target the live UI focus (output notes `live focus` / `reason`). Exceptions: `create-tab` rejects `--tab`/`--session` (use `--after-session <id>` for placement), and `close-tab` requires `--tab` or `--session`.
- Duplicate tab titles require `--session <id>`.
- A tab still loading extensions has status `Not Ready` and rejects ctl commands until ready.

## Commands

| Command | Usage |
|---|---|
| `last-message` | `mpi ctl [--tab <title>] last-message --role <assistant\|a\|user\|u> [--from <n> --to <m>] [--json]` (`--role` is required; 1-based from newest) |
| `last-tool` | `mpi ctl [--tab <title>] last-tool [--from <n> --to <m>] [--json]` |
| `wait` | `mpi ctl [--tab <title>] wait [--timeout <sec>] [--json]` (default 60s; `0` checks once) |
| `dump-screen` | `mpi ctl [--tab <title>] [--focus] dump-screen [--ansi] [--width <n>] [--json]` |
| `send-keys` | `mpi ctl [--tab <title>] [--focus] send-keys [-l\|--literal] [key...] [--json]` |
| `send-prompt` | `mpi ctl [--tab <title>] [--focus] send-prompt [--expect-response] [text...] [--json]` (omit text or pass `-` to read stdin; rejects `/compact` on self or busy tab) |
| `compact` | `mpi ctl [--tab <title>] [--focus] compact [args...] [--continue <prompt>] [--json]` (starts if idle, queues until turn end if busy) |
| `load-extension` | `mpi ctl [--tab <title>] [--focus] load-extension <path...> [--continue <prompt>] [--json]` (local paths only; queues until turn end when busy) |
| `create-tab` | `mpi ctl [--focus] create-tab [title] [--title <title>] [--cwd <path>] [--after-session <id>] [--json]` (background by default; rejects `--tab`/`--session`) |
| `close-tab` | `mpi ctl (--tab <title> \| --session <id>) close-tab [--json]` (background; refuses Home, last tab, or busy tab) |
| `clone-tab` | `mpi ctl [--tab <title> \| --session <id>] [--focus] clone-tab [title] [--title <title>] [--cwd <path>] [--after-session <id>] [--json]` (clones into sibling tab; background by default; rejects Home / `Not Ready`) |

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

Common envelope: `{ "ok", "op", "pid", "tab", "session", "reason"?, ... }` (plus `"error"` when `ok` is `false`).

- `last-message --role a|u --json`: adds `role`, `from`, `to`, `messages: [{ role, text, timestamp?, time }]`.
- `last-tool --json`: adds `from`, `to`, `tools: [{ title, status, command?, text, timestamp?, time }]`.
- `wait --json`: adds `status`, `timeout`, `timedOut`.
- `dump-screen --json`: adds `width`, `text` (ANSI stripped unless `--ansi`).
- `compact --json`: adds `status` (`"started" | "queued"`), `queued`, `continued`, and optional `modelRef`.
- `load-extension --json`: adds `status` (`"loaded" | "queued"`), `paths`, `queued`, `continued`.
- `create-tab --json` / `clone-tab --json`: `tab` and `session` identify the newly created/cloned tab; adds `workdir`.
- `close-tab --json`: adds `workdir`, `closed: true`.
- `send-prompt --json` / `send-keys --json`: envelope only (`ok: true`).
