# mpi-tasks

[中文](README.zh.md)

Track a plan without launching work. Open `/tasks` to create, search, edit, complete or delete tasks. Click the task bar above the editor to preview the current phase and nearby phase titles. Use `/tasks expand` or `/tasks collapse` without a mouse. An empty plan has no bar. By default it disappears 60 seconds after the last task closes, without deleting the list.

The panel selects the active task by default. Click a phase heading or use `h/l` to collapse or expand a phase. Move with the up/down arrows or `j/k`. Search with `/` to include tasks in collapsed phases.

Use `n` to add a task, `Enter` or `e` to edit it, `x` to complete it and `d` to delete it with confirmation. Use `Esc` or `q` to go back. The editor uses the first line as the title and the rest as the description.

## Agent tool

The single `task` tool accepts one action per call. For example, in a new list:

```json
{"action":"init","phases":[{"name":"Build","tasks":["Implement the change"]},{"name":"Check","tasks":["Run tests"]}]}
```

- `init` takes either phases or a flat `tasks` array of titles. It replaces a closed plan but refuses to overwrite unfinished work.
- `add` appends one `subject` or multiple `tasks`, optionally in a `phase`.
- `list` returns IDs, statuses and descriptions. IDs do not restart when replacing a closed plan.
- `update` takes a string `id` and changes to `subject`, `description`, `phase`, `owner`, `blockedBy` (replace the prerequisite IDs) or `status` (`pending`, `in_progress`, `completed`, `abandoned`). Clear an owner with an empty string before reassigning.
- `remove` accepts only `action` and `id`. It deletes the task and removes its dependency links.

If a model sends both forms of a plan, `init` keeps the phases only when the flattened titles match `tasks` in order, including duplicates. For `add`, a subject and a one-item list with the same title create one task. Both comparisons ignore surrounding whitespace. Conflicting titles fail before any write.

Omit unused fields or pass `null`. `list` ignores extra schema-valid fields. To change status, send only `action`, `id` and `status`. Edit other fields in a separate call without `status`: an empty string clears the description, phase or owner, and `blockedBy: []` clears prerequisites.

If a model sends extra fields with a status change, the tool checks the ID and title under the write lock. A missing or mismatched title rejects the request. A match applies only the status, so extra values cannot silently clear dependencies or overwrite notes.

When no item is active, a write advances the first ready item. Explicitly deferred items skip that promotion for this write. Parallel work is allowed. Only completion satisfies a dependency; abandoning a task does not. Phases group tasks, not enforce dependencies. The tool does not run commands or start agents.

## Reminders

With unfinished tasks, the agent can receive two kinds of hidden reminders during an interactive request:

- **During work:** After 12 successful calls to `bash`, `edit`, `write`, `eval` or `ast_edit`, the next model request includes a progress check. This waits for the current tool batch and makes no extra request. Every successful `task` call, including `list`, resets the interval. A new user prompt also resets the two-reminder limit. Idle time and `read` calls do not count. A successful `bash` call counts even if it only inspected files.
- **Before stopping:** After a successful task change, the agent can receive one additional follow-up. The plugin skips known waits, questions and interrupted turns. It does not check whether work actually ran.

## Storage and coexistence

MixCode embeds the package. Plain Pi can load this directory as an extension. If the global npm package `@tintinweb/pi-tasks` is enabled, this extension steps aside. Disable that package and reload to switch. The new tool replaces the seven original tool names. It reads existing task files, not the old execution, cascading or widget settings. Keep a backup before switching; do not use both writers on one list.

`/tasks config` shows effective settings and paths. Edit `<agentDir>/tasks-config.json` or the project override `.pi/tasks-config.json` and reload:

| Setting | Default | Meaning |
| --- | --- | --- |
| `taskScope` | `session` | `.pi/tasks/tasks-<sessionId>.json`; `session-global` prefers an existing local list, otherwise uses the agent directory. Both use memory without a saved session. `project` shares `.pi/tasks/tasks.json`; `memory` never writes. |
| `hideAfterSeconds` | `60` | 0–86400, or -1 to keep the bar. Legacy `autoClearCompleted: "never"` defaults to -1. |
| `reminders` | `true` | Enable both progress and stop reminders. |

`PI_TASKS` overrides the scope: `off` for memory, an absolute or dot-relative file path, or a name for `~/.pi/tasks/<name>.json`.

Derived from [@tintinweb/pi-tasks](https://github.com/tintinweb/pi-tasks) 0.9.1. [MIT license](LICENSE).
