# mpi-prompt-history

Sole producer of MixCode's prompt-recall files, plus the `/prompt-history` browser.

## Files

Prompt-recall data and lock files live in `<agentDir>/mpi-prompt-history/` (`agentDir` follows `PI_CODING_AGENT_DIR`, default `~/.pi/agent`):

| File | Shape | Written when |
| --- | --- | --- |
| `history.jsonl` | `{"session_id": string, "ts": number (unix seconds), "text": string}` | every recorded submit, and on backfill |
| `session_index.jsonl` | `{"id", "title", "updated_at", "path", "cwd"}`, newest `updated_at` first | index missing, a scanned session path is absent, a session file is newer than the index, or the current session is upserted |
| `.locks/prompt-history.lock` | PID lock record | held during every read-modify-write of `history.jsonl` |

New prompts append to `history.jsonl`. History rewrites and index updates use a temporary file and atomic rename. Data files have mode `0600`; the data directory is `0700`. `title` falls back through session name -> first user message -> session id.

Where the filesystem refuses both link(2) and exclusive create, writes continue without the lock. Each write is still a single append or an atomic rename, so only concurrent merges can be lost.

## Behavior

| Event | Action |
| --- | --- |
| `input` (`source: "interactive"`) | append the raw submitted text to `history.jsonl`, then trim to the byte budget |
| `pi.events` `mpi:prompt-history:record` with `{ text: string }` | append `text` the same way, attributed to the tab's current session |
| `session_start` | once per sessions root per process: backfill the last 30 days from session JSONL (deduplicated on `session_id`+`ts`+`text`), rebuild a stale index, and upsert the current session record |
| `before_agent_start` | set `systemPromptOptions.sections["mpi-prompt-history"]` to a section naming both file paths |

Live recording, backfill and history views skip prompts whose first line is an `mpi ctl` origin notice, a Swarm board message header or a Swarm watchdog alert header. A header quoted later in the prompt does not trigger the filter. History views hide matching records without deleting them. Backfill also skips messages marked as non-interactive. Without a header or source metadata, backfill cannot distinguish automated messages from typed input.

Startup covers both the active session's file directory and the current workdir's default Pi session directory, scanning each distinct root once per process. A scan reads only the root's top-level `.jsonl` files; subagent sessions persisted under `<root>/<parentSessionId>/` are skipped. Changing workdir can leave the active session file in its original directory. The index is shared across workdirs. A newer index timestamp does not establish coverage: missing session paths also trigger a rebuild. Rebuilds merge records by session id under the shared lock, retaining the newest metadata and preserving other workdirs and live sessions not yet flushed to disk.

Background scans and prompt writes capture the originating session's identity before I/O and may finish after session replacement or reload. `session_shutdown` disables notifications for that session. Shared scans store results independently of UI contexts; each active session waiting for a scan reports its warnings.

A rebuild processes one session file at a time and retains only user-prompt candidates and index metadata between files. Retained strings are copied out of the file's backing storage. Parsing yields to the event loop between JSONL rows after roughly 10 ms of work; parsing an individual row remains synchronous. The 30-day cutoff is evaluated once after the scan. Both recording and backfill trim history with a linear UTF-8 byte count, preserving complete newest rows within the configured budget. Backfill serializes only the rows that survive trimming.

Pi dispatches registered extension commands before it emits `input`, so this package never sees them as input. A command whose arguments are a reusable prompt can emit `mpi:prompt-history:record` on its own tab's `pi.events` bus. Payloads without a string `text` field are ignored. `/loop` in `mpi-cron` emits it when it creates a loop. Pure Pi has no listener, so the emit does nothing there.

The pointer block contains paths only, never history content. Pi persists it with the structured prompt, so later extension contributions remain effective and unchanged pointers do not produce repeated prompt updates.

## Commands

| Command | Effect |
| --- | --- |
| `/prompt-history` | Open the browser in Session scope. |
| `/prompt-history config` | Edit the config below: pick `maxBytes` to enter a new size, or reset it to the default. |

Press `/` to search with a case-insensitive JavaScript regular expression. As you type, visible matches get a highlight background. The current theme sets the color, with bright yellow as the fallback. Invalid expressions are shown in the browser. Arrow keys still move. `j`, `k`, `c`, and `q` type into the query. `Ctrl+G` cycles Session, Workdir, and Global while keeping the query.

| Key | Action |
| --- | --- |
| `j` / `k` or ↑ / ↓ | Next / previous item |
| `Ctrl+D` / `Ctrl+U` | Half page down / up |
| `g` / `G` | First / last item |
| `/` | Open search |
| Enter | Insert the selected prompt |
| `c` | Copy the selected prompt to the clipboard and close |
| `Ctrl+G` | Cycle Session / Workdir / Global |
| Esc | Cancel search, or close |
| `q` | Close |

| Scope | Source | Notes |
| --- | --- | --- |
| Session | `ctx.sessionManager` entries | Current session only; never touches `history.jsonl`. |
| Workdir | `session_index.jsonl` joined to `history.jsonl` | Sessions whose normalized `cwd` matches the current workdir exactly; excludes subdirectories and other worktrees. Distinct text at its most recent time within this scope, newest first. |
| Global | `history.jsonl` | Every recorded prompt, one entry per distinct text at its most recent time, newest first. |

Workdir and Global load on first switch and show a loading message while reading. Workdir waits for session-start backfill and indexing before taking its snapshot; tabs sharing a root join the same pending scan. Each scope keeps its snapshot until the browser closes; a failed load retries when re-entered. Switching keeps the search query and selects the first result, and the Workdir title shows the current path. Both scopes read the data files only, so the browser opens no session transcript, and neither locks nor rewrites a file. The session index is refreshed when a session starts, so a new session appears in Workdir on the next open; rows missing from the index are not inferred. Matching resolves `.` / `..` and trailing separators without resolving symlinks. Repeats dominate the raw log, so both scopes collapse them to the most recent occurrence within the scope.

`config` accepts plain bytes or a unit suffix (`20mb`, `512 KB`, `1048576`) and rejects anything that is not a positive whole number of bytes.

## Activation gate

Recording (including `mpi:prompt-history:record`), backfill, and injection run only when all three hold:

- `MIXCODE` is set and not `0`/`false`/`off`. This excludes upstream `pi`, which also loads this package.
- `MIXCODE_PID` equals this process's PID. This excludes child processes that inherit the host environment.
- `ctx.mode === "tui"`. In-process subagents are created without a mode and report `"print"`. Their `input` events also report `source: "interactive"`, so the source filter alone cannot exclude them.

`/prompt-history` is available regardless of these conditions.

Subagent prompts are not recorded. Subagents can inherit the history file paths through their parent system prompt, even though this package does not inject them into subagent sessions.

## Configuration

`<agentDir>/mpi-prompt-history.json`, owned entirely by this package. The file is optional.

```jsonc
{
  "$schema": "./mpi-prompt-history.schema.json",
  "maxBytes": 52428800
}
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `maxBytes` | positive integer | `52428800` (50 MiB) | Byte budget for `history.jsonl`. Oldest rows are trimmed once the file exceeds it. |
| `$schema` | string | none | Optional editor hint; ignored at runtime. |

A missing file or missing `maxBytes` uses the default. Invalid JSON, a non-object root, an unknown key, or a `maxBytes` that is not a positive integer produces an error naming the configuration file.

Use `/prompt-history config` or edit the file directly. This package's configuration is separate from `mixcode_settings.json` and `/settings`.

## Tern TSP rendering

The `/prompt-history` browser duck-types `renderTsp`, `handleTspEvent`, and `getTspFocusId` with no MixCode-only runtime imports. Inside Tern, it renders natively with live regex highlight search, scope switching (`Ctrl+G`), paged list navigation, mouse/touch controls, and dark/light sync; in plain terminals and upstream Pi, it stays standard TUI unchanged.
