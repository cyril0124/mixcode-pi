# mpi-ask-user-question

Registers the `ask_user_question` tool for structured clarification prompts (1-4 questions, 2-4 options each) with dual native rendering:

- **Standard TUI**: Works in any terminal and in upstream Pi with a rounded panel, wide two-column previews, standard and Vim keybindings (`j`/`k`, `h`/`l`, `g`/`G`, `Space`, `Enter`, `n`, `H`/`Ctrl+H`/`Alt+H` temporary hide, `q`/`Esc`).
- **Tern TSP**: Duck-types `TspRenderable` (`renderTsp`, `handleTspEvent`, `getTspFocusId`) so Tern renders a native modal questionnaire with segmented tabs, two-line option cards, side-by-side Markdown previews, and non-modal temporary hide/peek (`Hide [H]` button or `H`/`Ctrl+H`/`Alt+H`) without host coupling.

Every question automatically appends a `Type something.` custom reply row alongside optional per-question and overall notes.

## Timeout Auto-Answer

Disabled by default (`timeoutSeconds: 0`). Configure `<agentDir>/mpi-ask-user-question.json` or run `/ask-user-question` to enable idle auto-selection for unattended sessions:

```json
{
  "$schema": "./extensions/mpi-ask-user-question/mpi-ask-user-question.schema.json",
  "timeoutSeconds": 120,
  "fallback": "cancel"
}
```

- `timeoutSeconds` (integer `>= 0`, default `0`): idle seconds before auto-submitting; `0` disables timeout.
- `fallback` (`"cancel"` | `"first"`, default `"cancel"`): behavior when an unanswered question has no `(Recommended)` option.
- Any user interaction in the dialog (keypress, click, typing, hiding, or clicking Pause) stops the countdown for that prompt.
- Auto-selected results preserve any already-answered questions and explicitly mark `autoSubmitted: true` in both the model-facing tool output and TUI/TSP receipts.

### Slash Command

- `/ask-user-question` or `/ask-user-question status` — show active config and file path.
- `/ask-user-question config` — open interactive settings (TUI & Tern TSP).
- `/ask-user-question timeout <seconds|off>` — set `timeoutSeconds`.
- `/ask-user-question fallback <cancel|first>` — set `fallback`.
- `/ask-user-question help` — show usage.
