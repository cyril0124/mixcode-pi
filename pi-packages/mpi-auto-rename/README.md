# mpi-auto-rename

[中文文档](README.zh.md)

Generate a short kebab-case session title from the current conversation.

## Commands

```bash
/auto-rename                 # Generate a title from recent conversation
/auto-rename-force           # Generate a title and overwrite any existing one without asking
/auto-rename config          # Settings list: model, thinking, first-message auto, max context chars
/auto-rename help            # Show command usage (--help, -h)
/auto-rename-cancel          # Abort an in-flight generate
```

Unknown subcommands or extra arguments report a usage error.

If the session already has a title, `/auto-rename` asks: **Yes** to overwrite, **No** to keep it, or **Regenerate** for another title. Every rejected title in the current run is tracked so repeated regenerations avoid repeating earlier candidates. `/auto-rename-force` skips the question and overwrites directly.

Pi's model registry sends each request through the selected model's configured provider. It resolves authentication on every attempt, including title-format retries, and applies OAuth refresh, base URLs, headers, and environment settings. Local providers can run without API keys.

Request or authentication errors appear as `Auto-rename failed: ...` and leave the title unchanged. While title generation is running, an `aboveEditor` progress widget shows elapsed time and model info; hovering highlights the row and clicking it cancels the run (equivalent to `/auto-rename-cancel`). Cancelling clears progress immediately. A late response cannot rename the session or clear another request's progress widget.

## Config (`<agentDir>/mpi-auto-rename.json`)

The package ships `mpi-auto-rename.schema.json` (installed to `<agentDir>/extensions/mpi-auto-rename/`); reference the schema via `$schema` for editor completion. The `$schema` key is accepted and preserved on writes. Unknown keys, invalid types, malformed `model` values, and unknown `thinking` values are rejected at load time.

```json
{
  "model": "provider/modelId",
  "thinking": "low",
  "onFirstMessage": true,
  "maxContextChars": 4000
}
```

| Field | Default | Notes |
| --- | --- | --- |
| `model` | inherit active session model | `"inherit"` or `"provider/modelId"` |
| `thinking` | inherit active session thinking | One of `inherit`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Clamped at runtime to the target model's supported levels. |
| `onFirstMessage` | `false` (omit) | If `true`, generate a title when the session's first user message is sent. Skips named sessions (including ones named while generation is in-flight), later turns, and custom-message starts such as background command notifications. |
| `maxContextChars` | `4000` (omit) | Positive integer. Caps both session excerpts (preserving the opening user intent alongside recent messages) and first-message prompts. |

`/auto-rename config` opens a settings list. Use arrows or `j`/`k`/`g`/`G` to navigate, `Enter` or `Space` to edit or toggle, and `Esc`/`q` to close. Inside pickers (`model`, `thinking`, `maxContextChars`), type directly to filter, use `Up`/`Down` or `Ctrl+J`/`Ctrl+K` to move, `Ctrl+D`/`Ctrl+U` or `Ctrl+F`/`Ctrl+B` to scroll, `Enter` to apply, and `Esc` to go back. Switching `model` automatically resets an incompatible `thinking` override to `inherit`. Changes write immediately. Omit `model` / `thinking` (or `"inherit"`) to follow the active session. Omit `maxContextChars` (or set `4000`) to use the default. JSON accepts any positive integer.
