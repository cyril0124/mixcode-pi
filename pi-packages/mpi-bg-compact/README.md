# mpi-bg-compact

[中文](README.zh.md)

Run `/bg-compact on` to prepare a summary while the agent keeps working. Pi auto-compaction must be enabled.

Use `/bg-compact config` to select **On** or **Off**. The choice applies immediately and to future sessions. Esc cancels. The initial default is **Off**. The `on`, `off` and `model` commands only affect the current session. Reloading extensions restores the saved default and follows the session model.

The settings file is `mpi-bg-compact.json` under `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Set its contents to `{"enabled":true}` or `{"enabled":false}` and reload extensions. Missing or invalid settings leave preparation off. Correct invalid JSON before using the configuration page.

Background requests can cost tokens even if the summary is never used. By default they use the session model. Choosing another provider sends the conversation prefix to that provider. Use a model with enough input capacity.

## Commands

| Command | Result |
| --- | --- |
| `/bg-compact config` | Save the default for this and future sessions. |
| `/bg-compact` | Show the current thresholds, usage estimate, summary model and job status. |
| `/bg-compact on` | Enable preparation and check the current context. |
| `/bg-compact off` | Cancel the job, discard its summary and clear the footer. Native compaction stays enabled. |
| `/bg-compact model provider/model` | Choose a registered model. Use `/bg-compact model session` to follow the session again. Either change requires another `on`. |
| `/bg-compact help` | Show help. Also accepts `-h` and `--help`. |

In the details view, use / to filter, Enter to leave the filter, j/k or arrow keys to scroll, Ctrl+D/U for half pages, Ctrl+F/B for pages, g/G for the ends, and q or Esc to close. Esc clears an active filter first. Touch users can filter, page and close with the on-screen controls.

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
