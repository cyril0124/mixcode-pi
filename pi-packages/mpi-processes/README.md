# mpi-processes

[中文](README.zh.md)

Use the `process` tool for a dev server, watcher or interactive command that should keep running while the agent works. Open `/ps` to manage this session's processes. Ordinary shell commands that detach automatically belong to `/bash-jobs`, not this list.

## Loading

MixCode embeds this extension. On plain Pi, run `pi install /absolute/path/to/pi-packages/mpi-processes` from a checkout. It uses the host's Pi SDK and TypeBox. Process groups require a POSIX host; Windows is not supported.

The [mpi-processes skill](skills/mpi-processes/SKILL.md) covers tool calls, notification limits and `/ps config`. Open it with `/skill:mpi-processes` when skill commands are enabled.

If `npm:@aliou/pi-processes` is enabled globally, it takes precedence over the embedded version. Both versions read `extensions/processes.json` in the active agent directory.

Pi loads the embedded version when its filters exclude all extensions from the npm package. To switch without uninstalling the package, replace its entry in the `packages` array of the agent's `settings.json` with the following object and restart:

~~~json
{ "source": "npm:@aliou/pi-processes", "extensions": [], "skills": [] }
~~~

## Commands

| Command | Action |
| --- | --- |
| `/ps [id]` | Select a process. Use `j/k` to move, `/` to filter, `i` to send a line to stdin, Enter to pin, or `x` to stop. |
| `/ps logs [id]` | Switch with `h/l`, search with `/` and toggle follow with `f`. Scrolling up pauses follow; returning to the bottom resumes it. |
| `/ps dock [expand\|collapse\|close]` · `/ps pin [id\|clear]` | Show output near the editor or focus the dock on one process. |
| `/ps kill [id]` · `/ps clear` | Stop a live process or remove finished entries and their logs. Without an ID, kill stops the only live process or opens a picker. |
| `/ps config` | Change settings for this session (`memory`), a trusted project (`local`, `.pi/extensions/processes.json`) or all sessions (`global`), in descending priority. Tool exposure is global and takes effect next session. |

In Tern, the desktop list and output sit side by side. On narrow or touch screens, select a process to open its details. Use Back, `q` or Esc to return. Closing a view does not terminate processes. Shutting down the session stops its process groups.

The dock stays hidden until the first process starts. It then shows a single status line by default. Clearing the last entry with `/ps clear` hides it again. Click it or run `/ps dock` to expand the logs. Collapse keeps the pin; close clears it. When the last process exits, the dock returns to the status line. To hide both, turn off **Show status widget** and set **Initial dock state** to **closed** in `/ps config`.

Type `/ps ` to see subcommands or `/ps help` for usage. Separate subcommands with spaces, as in `/ps logs`. Type a process name and select a match to insert its ID.

## Source

Adapted from [@aliou/pi-processes 0.15.0](https://github.com/aliou/pi-processes/tree/v0.15.0) under the [MIT license](LICENSE). The vendored ESM and declarations bundle the used exports of @aliou/pi-utils-settings 0.24.1, @aliou/pi-utils-ui 0.6.0 (MIT) and @aliou/sh 0.4.1 ([MIT and BSD-3-Clause](vendor/sh.LICENSE)). No additional runtime install is needed.
