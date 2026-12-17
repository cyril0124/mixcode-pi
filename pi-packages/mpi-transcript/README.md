# `mpi-transcript`

[中文文档](README.zh.md)

`mpi-transcript` provides `/transcript` for viewing effective LLM context, chatlog, thinking blocks, per-turn context growth, and the latest user or assistant message.

## Commands

```text
/transcript [context|chatlog|growth|thinking|latest-agent|latest-user|raw|raw-edit] [N] [full]
/transcript config
```

`/transcript config` opens the transcript settings panel. The editor choices include `auto` and `builtin`; `nvim` and `vim` appear when their `--version` checks succeed.

To change the folding threshold, select `Fold threshold` and press Enter. Ctrl+U clears the input, Enter saves, and Esc cancels the edit.

`N` applies to `context`, `chatlog`, and `thinking`. `full` applies to `context` and `chatlog`. Every view starts with transcript statistics, including the current session file path or `In-memory` for an unpersisted session.

`/transcript raw` opens the persisted session JSONL file itself with the configured editor, read-only: the whole file as written on disk (including branches outside the current one), with no rendering and no temp copy. `/transcript raw-edit` opens the same file writable, so saving rewrites the session. `jsonl` is accepted as an alias for `raw`. `N` and `full` do not apply. An unpersisted session or a file that cannot be read is reported as an error.

`/transcript context` renders the effective context from Pi's canonical session projection: branch resolution, compaction, and Pi 0.87 `context_edit` entries (omitted targets disappear; replaced targets show their replacement content; retained non-contributing compaction checkpoints are dropped). Other targets render the raw branch, where edited entries keep their original content. In every chat-style view (`context`, `chatlog`), a `✏️ Context Edit` section names the target entry. The label is the target's role plus a snippet of its content, or the raw entry id when the target is outside the slice. For replacements the section also quotes the replacement text.

## Tool calls

Each tool call renders as a heading with its status and duration, followed by its input and output. Arguments that carry code or file content print verbatim instead of as escaped JSON:

| Tool | Heading suffix | Input block |
| --- | --- | --- |
| `bash` | `description` | `command` as `bash` |
| `codemode` | none | `code` as `js` |
| `read` | path | none |
| `write` | path | `content`, tagged by file extension |
| `edit` | path | `edits` as a `diff` (`-` old, `+` new, `@@` between edits) |

Arguments the table does not consume, and all arguments of other tools, follow as pretty-printed JSON. Output lines that are whole JSON objects carrying multi-line strings, such as codemode's nested results, expand: scalar fields join on one line, and each multi-line string prints under a `── key ──` rule.

## Nested tool calls

`/transcript chatlog` lists recorded calls made inside `codemode` or another tool after the outer call. Calls keep their recorded order and show available arguments, status, duration, and error. The `via` label identifies the outer tool, whose script and filtered output remain visible.

Nested outputs are not stored in the session. `full` cannot recover them or omitted arguments. Incomplete records and omitted argument sizes are marked explicitly. See the host's [nested-call contract](../../vendor/pi/packages/coding-agent/docs/extensions.md#calling-other-tools).

Statistics include both outer and recorded nested calls, including skill reads. Unfinished calls count as pending. When the nested record is incomplete, the tool count is labeled `recorded (incomplete)` rather than presented as a complete total. Older sessions without nested records keep their outer-call display; calls are never inferred from script text.

`/transcript context` does not expand nested records, because this metadata is not sent to the model.

## Context growth

`/transcript growth` charts the context size of every assistant turn, read from its request usage: a summary header (turn count, window, peak), a three-row sparkline of per-turn sizes, and a table listing each turn's window share, a bar, the signed delta vs the previous turn, and that step's percentage growth (`%delta`). Rows carry `<- compaction` when a compaction entry sits between the row and the previous turn, and `(!) cache miss` when the turn re-billed enough tokens to count. The view always covers the whole session; `N` and `full` do not apply. Turns without usage (aborted requests) are skipped, and the bars scale to the latest model's context window, or to the session peak when the window is unknown.

## Configuration

Settings are shared across workdirs that use the same `<agentDir>` and stored at `<agentDir>/mpi-transcript.json`:

```json
{
  "$schema": "./extensions/mpi-transcript/mpi-transcript.schema.json",
  "editor": "auto",
  "foldThreshold": 20
}
```

`editor` values:

| Value | Behavior |
| --- | --- |
| `auto` | Use `nvim` when available, then `vim`, then the in-app viewer. |
| `nvim` | Open the read-only transcript in nvim with transcript navigation and styling. |
| `vim` | Open the read-only transcript in vim with transcript navigation and styling. |
| `builtin` | Use the in-app multi-line viewer. |

`nvim` and `vim` open the rendered transcript views with `--clean`, so your init config, plugins, and colorscheme are not loaded. `/transcript raw` and `/transcript raw-edit` are the exception: they open the session file with your normal editor config, since they have no view styling to protect. The transcript view brings its own styling, keybindings, and clipboard (`unnamedplus`; nvim uses OSC 52 when `$TMUX` is unset so the outer terminal receives yanks). Startup stays fast even on multi-megabyte transcripts.

The package reads this file when `/transcript` runs. A missing `editor` uses `auto`; a missing `foldThreshold` uses the default described below. Invalid configuration is reported as an error and the transcript does not open. If a selected external editor cannot start, the package reports the error and opens the in-app viewer.

The package ships `mpi-transcript.schema.json` next to the extension. The optional `$schema` field is preserved when the configuration is written.

## Tool folding

`foldThreshold` defaults to 20 and accepts integers from 0 through 9007199254740991. In nvim/vim, tool input and output bodies fold independently when their text line count exceeds this value. With the default, 20 lines stay expanded and 21 lines fold. Zero folds every non-empty, closed tool body.

The count includes blank body lines and excludes titles and code fences. Screen wrapping does not add lines. Tool titles and statuses remain visible. User and assistant prose, Thinking, Skill cards, and unterminated tool fences stay expanded. Folding is unavailable in the built-in viewer.

Tool output is truncated before folding. By default, successful output keeps the first 20 lines and failed output keeps the last 20, so both stay expanded at the default threshold. Use `/transcript chatlog full` or `/transcript context full` to retain all output and apply the threshold to its full length.

In nvim/vim, `za` toggles the fold under the cursor, `zR` opens all folds, and `zM` closes all folds. Bodies at or below the threshold have no automatic fold to toggle.
