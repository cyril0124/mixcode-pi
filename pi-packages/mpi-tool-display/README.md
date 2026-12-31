# mpi-tool-display

[中文文档](README.zh.md)

Render-only transcript presentation for `bash`, `read`, `edit`, `write`, and Thinking blocks. Native tool definitions, ownership, execution, settings, and session environment remain unchanged. An optional global debug setting appends formatted JSON arguments beneath every tool call.

## Behavior

| Surface              | Collapsed / idle                                                                                                                                                                    | Expanded / running                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `bash`               | One line: `bash <label>`, a dim excerpt of the command, and right-aligned status meta; the result region is empty. A failure keeps its tail below the row. See _Collapsed bash row_ | 10-frame spinner with elapsed time; live output streams uncollapsed; expanded preview is capped at 4000 lines |
| `read`               | `↳ loaded N lines • Ctrl+O to expand`                                                                                                                                               | Expanded preview is capped at 4000 lines                                                                      |
| `read` of `SKILL.md` | `[skill] <parent directory>`; collapsed result is empty                                                                                                                             | File body                                                                                                     |
| `edit`               | Diff capped at 24 content lines before wrapping, with a remainder hint                                                                                                              | Pending diff preview while running; expanded diff capped at 4000 terminal rows                                |
| `write`              | Overwrite diff against pre-execution content; new files render as additions; same diff limits as `edit`                                                                             | Pending diff preview while running; expanded diff capped at 4000 terminal rows                                |
| Thinking             | Themed `Thinking:` prefix                                                                                                                                                           | Streaming updates remain labeled                                                                              |

Call rows use `bash <label>`, `read path[:range]`, `edit path (N lines)`, and `write path (N lines • size)`, so the leading word always names the tool. Expanding a row (click or `ctrl+o`) restores the shell form: `$ <command>`. Expand hints follow the configured `app.tools.expand` keybinding; examples use the default `ctrl+o`.

### Collapsed bash row

The collapsed row is always exactly one line, whatever the label length and the terminal width. The
label ranks highest: it keeps its columns while any meta part can still fit beside it, and elides
only once nothing else is left to shed. The meta sheds one part at a time, in this order: `ctrl+o`,
then `timeout Ns` and `shell <path>`, then the output line count, then the duration, then the whole
status. The command excerpt ranks lowest and takes only the columns the label and its meta leave
over.

The label is the call's own `description` argument, which `mpi-bash` asks for while this row is on,
or the elided command when the call carries none:

| Label source                                        | Row                                 |
| --------------------------------------------------- | ----------------------------------- |
| The call's `description` argument                   | `bash Find callers of the parser`   |
| A call without one falls back to its elided command | `bash rg -n parser src \| head -30` |

The row carries a dim one-line excerpt of the command beside the label, with runs of whitespace
collapsed:

```text
bash Find callers of the parser  rg -n parser src | head -30        ok · 0s · 40 lines · ctrl+o
```

The excerpt takes only what the label and its meta leave, so it can neither squeeze the label nor
push out a status part: it needs twelve columns plus its two-column gap, and disappears when the row
cannot spare them. A command the label already carries shows no excerpt, so a row never prints the
same text twice, which covers a call whose label falls back to its command.

A running call shows `~ <elapsed>`. A finished call shows `ok`, or `!! exit N`, `!! timed out`,
`!! aborted`, or `!! failed`, followed by Pi's recorded execution duration when available (otherwise
the row's measured duration), then by the output
line count (`1 line`, `32 lines`). Status comes from the last line of the result, where Pi appends
it. A failed call keeps at most `bashFailureTailLines` (3) non-empty output lines below the row,
taken from the end of the output; a failure without a status line (a validation or spawn error)
keeps the first three instead, because its message sits at the head. Expanding shows the full
command and the full output preview.

Diff presentation uses bars, split layout at widths of 120 columns or more, unified layout below 120 columns, word wrapping, and Pi syntax highlighting. The collapsed budget counts each content line once, including all its wrapped rows; a left/right pair counts once in split view. Headers and hunk/file metadata do not consume that budget. The remainder hint counts hidden content lines when collapsed and hidden terminal rows when expanded. Diff knobs and the bash failure tail (`bashFailureTailLines`) live in `DEFAULT_TOOL_DISPLAY_CONFIG`. Raw argument display is configured separately.

### Compact mode

Compact rows use the tool definition’s optional [summary renderer](../../vendor/pi/docs/upstream-drift.md) for the main label and metadata. Failed calls keep the error text. If the renderer is missing, throws or returns an invalid label, the usual preset or generic summary applies.

When `compactMode` is enabled, every tool call (built-in, extension, MCP, or historical unregistered tools) collapses to a single row rendered with `renderShell: "self"`. Consecutive tool calls without assistant text, thinking blocks, or user messages between them coalesce into one tight block with zero blank lines between rows:

```text
 ok    read   src/config.ts:1-80                                     12ms
 ok    edit   src/config.ts (+14 -3)                                 48ms
 run   bash   Run unit tests  bun test pi-packages/...               ~ 3s
 fail  bash   Build binary (exit 1) · error: Cannot find module ...  2.4s
 ok    grep   "renderShell" in vendor/pi/                            85ms
```

- The left column is a fixed 4-column status badge: `ok  ` (success), `fail` (error), or `run ` (in progress).
- Tool names stay verbatim and align with a minimum 5-column slot (`read`, `edit`, `write`, `bash`, `grep`, `find`) followed by a single-line summary. Built-in presets cover structured tools (`web_search`, `fetch_content`, `get_search_content`, `ask_user_question`, `Agent`, `process`, `TaskUpdate`, `cron`, `codemode`) using their key arguments and structured `details`; other extension and MCP tools use a generic fallback that shortens paths/URLs and formats string arrays as `<first> (+N)`. Failed calls stay on one line and append the exit status or first error line inline.
- The right column shows dim execution duration from Pi's `durationMs` (or live `~ <elapsed>` while running), and omits the duration when historical entries carry none.
- When `hideThinkingBlock` is enabled, hidden Thinking blocks collapse to a single `Thinking...` row via `ctx.ui.setHiddenThinkingLabel("Thinking...")` and expand to the full reasoning text when clicked; turning `compactMode` off restores the default hidden thinking display.
- On MixCode hosts (which dispatch pointer-leave events), hovering highlights the single row under the cursor; pure Pi skips row hover so highlights never stick. Clicking any settled row (in fullscreen mouse mode) expands only that tool in place via its full renderer (including diffs, full bash output, and raw JSON arguments if enabled); clicking it again collapses it back to one row. Pressing the expand keybinding (`ctrl+o` by default) toggles every tool in the group together.

## Configuration

Run `/mpi-tool-display config` to open the global settings overlay. `j`/`k` or the arrow keys select a setting, Enter toggles it, and Esc closes. Changes persist immediately to `<agentDir>/mpi-tool-display.json`, where `<agentDir>` follows `PI_CODING_AGENT_DIR` and otherwise defaults to `~/.pi/agent`.

```json
{
  "compactMode": true,
  "showRawToolArguments": false,
  "compactBashCallRow": true
}
```

`compactMode` defaults to `true`. Toggling it switches existing and new tool calls and hidden Thinking blocks in the current tab immediately without `/reload`. When `compactMode` is on, `mpi-bash` also keeps its `description` label requirement enabled regardless of `compactBashCallRow`.

`compactBashCallRow` defaults to `true` and selects the collapsed bash row described above when `compactMode` is off. Turning it off restores the two-row presentation: the call row shows the full command and the result row shows `↳ N lines returned • Ctrl+O to expand` (a failure keeps its `↳ command failed` header and a head preview). The settings panel writes the file and repaints existing rows immediately; `mpi-bash` reads the flag on `session_start` to decide whether `description` is required (see `pi-packages/mpi-bash/README.md`).

`compactBashCommandHint` is accepted and ignored, so a configuration file that still carries it loads unchanged; the excerpt itself has no setting.

`showRawToolArguments` defaults to `false`. When enabled, every tool call keeps its specialized, native, or title fallback presentation and appends `JSON.stringify(args, null, 2)`. Tool results are unchanged. Toggling it in the settings panel repaints existing and later calls in the current tab immediately. Other tabs reread the file before their next agent turn.

Arguments can include credentials, prompts, file contents, or large payloads. Invalid JSON, unknown keys, and non-boolean values are rejected; the ignored key above is the only exception.

## Thinking contract

The extension labels Thinking blocks through Pi's display-only `registerMarkdownTransformer()` hook for `assistant-thinking`. Live messages, persisted session transcripts, thinking signatures, and provider prompt-cache digests stay unchanged. Hosts without `registerMarkdownTransformer()` skip labeling without error.

Before each model call, the `context` handler strips persisted `Thinking:` labels and their ANSI SGR sequences from legacy assistant Thinking blocks. Genuine reasoning text without a `Thinking:` prefix stays byte-exact, including embedded ANSI escape sequences.

## Execution contract

The package does not call `registerTool`, create tool definitions, wrap `execute`, read shell settings, or claim tool ownership. It registers Pi's public `registerToolRenderer()` resolver for `bash`, `read`, `edit`, and `write`. When `read` targets `SKILL.md`, the resolver uses the tool definition's native renderer, which draws `[skill] <parent directory>` when collapsed. Other defined tools keep their own renderers. The call wrapper preserves each renderer's `lastComponent` state while optionally appending raw arguments. Tools without a registered definition receive a title fallback plus Pi's native result text; arguments stay hidden unless `showRawToolArguments` is enabled. Pi's render context supplies the configured expand keybinding and final `durationMs`.

Native definitions preserve cwd, shell path/prefix, permission wrappers, and the bash child environment (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`). The public `tool_call` event captures write's previous file content for display only; it does not block or mutate tool input.

## Tern TSP behavior

When MixCode renders through Tern Surface Protocol (TSP), `mpi-tool-display` stays inactive: the tool renderer resolver passes through `next()` unchanged, background timers, `write` pre-capture, compact grouping, and thinking-label hooks do not run, and `/mpi-tool-display config` notifies that TSP uses native tool cards. This lets TSP render built-in tools, extension `renderTsp()` cards (such as `cron` and `ask_user_question`), and MCP tools natively. Plain terminals and upstream Pi keep standard TUI rendering unchanged.

## License notices

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
