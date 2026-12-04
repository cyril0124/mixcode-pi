# mpi-system-inspect

[中文](README.zh.md)

Inspect the effective system prompt and active tool definitions from inside a session, with per-section and per-tool token estimates. Uses only the public extension API and works under both MixCode (`mpi`) and bare Pi.

## Commands

| Command | Action |
| --- | --- |
| `/system-prompt [--editor[=<cmd>\|false]]` | Show the effective system prompt (replayed from recorded transcript system messages, or the base prompt before the first request) with a per-section token breakdown |
| `/system-tools [--editor[=<cmd>\|false]]` | Show every active tool's description, source metadata, and JSON schema with a per-tool token breakdown |
| `/system-prompt help`, `--help`, `-h` | Print command usage |
| `/system-tools help`, `--help`, `-h` | Print command usage |

## Output Viewer

- By default, output opens in the first available editor in this order: `externalEditor` setting, `$VISUAL`, `$EDITOR`, then `nvim` or `vim`. A configured or env-specified editor that fails `--version` does not fall back to `nvim`/`vim`.
- Pass `--editor=<cmd>` to open with a specific command, or `--editor=false` to view in-app via `ctx.ui.editor`.
- Token counts are heuristic (~4 characters per token for Latin text, ~1 token per CJK character).
