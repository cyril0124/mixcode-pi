# mpi-bg-compact

[中文](README.zh.md)

Run `/bg-compact on` to prepare a summary while the agent keeps working. Pi auto-compaction must be enabled.

Open `/bg-compact config`. **Enabled by default** starts off. Under **Summary model**, choose **Search models…** to filter by provider or model, or **Follow session** to use the session model. **Thinking** sets the reasoning level for background summaries only. It defaults to `off` (no explicit reasoning request). Pi adjusts unsupported levels when the model changes. Each selection saves immediately. Changing the model or thinking level preserves the current switch, cancels pending preparation and rechecks usage. `on` and `off` override the switch for this session only.

The file is `mpi-bg-compact.json` under `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Example: `{"enabled":true,"model":"provider/model-id","thinking":"low"}`. Replace the example model or omit `model` to follow the session. Reload extensions after manual edits. Missing or invalid settings leave preparation off.

Background requests can cost tokens even if the summary is never used. By default they use the session model. Choosing another provider sends the conversation prefix to that provider. Use a model with enough input capacity.

## Commands

| Command | Result |
| --- | --- |
| `/bg-compact config` | Save the default switch, summary model and thinking level across sessions. |
| `/bg-compact` | Show thresholds, usage, summary model, job status and session statistics. |
| `/bg-compact on` | Enable preparation and check the current context. |
| `/bg-compact off` | Cancel the job, discard its summary and clear the footer. Native compaction stays enabled. |
| `/bg-compact help` | Show help. Also accepts `-h` and `--help`. |

In the details view, use / to filter, Enter to leave the filter, j/k or arrow keys to scroll, Ctrl+D/U for half pages, Ctrl+F/B for pages, g/G for the ends, and q or Esc to close. Esc clears an active filter first. Touch users can filter, page and close with the on-screen controls.

## Session statistics

In `/bg-compact`, filter by `triggers` to compare background requests with automatic threshold compactions. Counts are in memory only. Turning preparation off or changing the model or thinking level preserves them. Starting or switching sessions or reloading extensions resets them.

- Cache hits count summaries actually applied, divided by threshold triggers while enabled. Manual and overflow compactions are excluded. Native fallbacks count successful native completions. Average wait runs from the pre-compaction hook to completion for each path.
- Failed / Cancelled counts background preparations, with timeouts counted as failures. Generation time, token usage (including cached input) and estimated cost cover completed preparations even if unused. A dash means no data or no reported price.
- Context freed estimates tokens removed by cache hits, not billing savings.

## Reading the footer

The bar measures token usage within the current phase, not model completion. Pi estimates usage at turn boundaries. With a 200,000-token window and 16,384 reserved tokens:

- At 140,000 tokens, `23.6K to prepare` means 23,616 tokens until preparation.
- At 168,000 tokens, `15.6K to compact` and `Preparing 2s` shows headroom before automatic compaction and elapsed generation time. `Ready` means a summary is available, not that context has already been freed.
- After compaction, the footer briefly shows estimated savings when positive. Pi may report unknown usage until the next response. On narrow terminals, the footer omits the bar; open the details for full counts.

Preparation starts up to 10% of the window (at most 64,000 tokens) before Pi's threshold of window minus reserve, once there is older history to summarize. The summary stays in memory. Only a matching automatic threshold request can use it. Pi keeps the recent tail and messages added during generation. A branch change, context edit or changed budget can invalidate the summary.

Manual compaction, overflow recovery and requests without a usable summary follow the native path without waiting.

## When something goes wrong

- `Summary failed` or `Timed out`: background preparation failed or exceeded five minutes. Pi can still compact normally. To retry preparation, run `/bg-compact off`, then `/bg-compact on`.
- `Compact failed`: Pi could not finish compaction. Check Pi's error before retrying with `/compact`. `1K over` means 1,000 tokens past the **compaction threshold**, not past the full model window.
- `Cancelled`: compaction stopped. Run `/compact` when ready. The plugin does not automatically restart paid preparation after a failure or cancellation.
