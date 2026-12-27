---
name: mpi-ask-user-question
description: Configure timeout auto-answer behavior for ask_user_question so unattended sessions can pick recommended answers instead of blocking forever.
disable-model-invocation: true
---

# Ask User Question Timeout Configuration

`mpi-ask-user-question` optionally auto-submits unanswered questions after an idle timeout.

## Config File

`<agentDir>/mpi-ask-user-question.json`

```json
{
  "$schema": "./extensions/mpi-ask-user-question/mpi-ask-user-question.schema.json",
  "timeoutSeconds": 0,
  "fallback": "cancel"
}
```

- `timeoutSeconds` (integer `>= 0`, default `0`): seconds before auto-answering when no user interaction occurs. `0` disables timeout.
- `fallback` (`"cancel"` | `"first"`, default `"cancel"`): what to do on timeout if an unanswered question has no `(Recommended)` option.
  - `"cancel"`: cancel the questionnaire instead of guessing.
  - `"first"`: select the first option when no `(Recommended)` option is present.
- Unknown keys or invalid values fail explicitly rather than silently falling back.

## Behavior

- Any user interaction in the dialog (navigation, selection, typing, tab switch, toggling hide/notes, or pressing Pause) stops the countdown for that prompt.
- On timeout, already answered questions keep the user's choices; unanswered questions pick `(Recommended)` options (or apply `fallback`).
- Auto-submitted results explicitly mark `autoSubmitted: true` in tool output and transcript receipts so both the assistant and the user can distinguish them from human confirmation.
- RPC fallback (`ui.select` / `ui.input`) does not apply a timeout.

## Slash Command

- `/ask-user-question` or `/ask-user-question status` — show current config and path.
- `/ask-user-question config` — open interactive configuration (TUI and Tern TSP).
- `/ask-user-question timeout <seconds|off>` — set `timeoutSeconds` (`off` sets `0`).
- `/ask-user-question fallback <cancel|first>` — set `fallback`.
- `/ask-user-question help` — show usage.
