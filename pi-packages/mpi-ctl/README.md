# mpi-ctl

[中文文档](README.zh.md)

Built-in Pi package for MixCode Agent Tab collaboration:

- **Skill (`skills/mpi-ctl/SKILL.md`)**: Discovered via `resources_discover` so agents know how to inspect live instances with `mpi status` and drive peer tabs with `mpi ctl` (`--tab`/`--session` + `--focus`, `last-message --role <a|u>`, `--json`).
- **`@tab` autocomplete**: Wraps Pi's `@` completion provider (`ctx.ui.addAutocompleteProvider`) and prepends peer tabs read from the current process's instance snapshot (`<agentDir>/mixcode-pi/instances/<hostname>/<pid>.json`), excluding the active tab itself.
- **`@tab` reference injection**: Detects `@TabTitle` mentions in interactive prompts (skipping code fences, inline backticks, and `!`/`/` commands), rejects ambiguous tab titles or workspace file conflicts before sending while preserving editor text, and injects a hidden `<mpi-tab-references>` context message (`display: false`) containing the target `pid`, `sessionId`, and `SKILL.md` path.
- **`/copy-session-info` command**: Takes no arguments and copies the current session summary (`tabTitle`, `sessionId`, `sessionFile`, `cwd`, `pid`, `ctl`) as multi-line `key: value` text to the system clipboard (with OSC 52 support over remote terminals). Missing fields such as `sessionFile` in ephemeral sessions are omitted.

## Pure Pi Compatibility

Outside a MixCode host (`MIXCODE` unset/falsy) or when no instance snapshot exists, `@tab` completion and reference resolution no-op cleanly without errors, and `/copy-session-info` omits MixCode-only fields (`tabTitle`, `pid`, `ctl`) while still copying `sessionId`, `sessionFile`, and `cwd`.
