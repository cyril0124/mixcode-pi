---
name: mpi-processes
description: Manage long-running commands with the process tool or configure /ps, its dock, and log settings. Use for dev servers, watchers, builds, local APIs, and log tails that run while the conversation continues.
---

# mpi-processes

Use `process` for long-running commands, including dev servers, watchers, builds, local APIs and log tails. Start them directly rather than asking the user to run them or detaching them with `&`, `nohup`, `disown` or `setsid`.

## Running a command

1. Check `process list` when a duplicate could occupy a port or repeat work. Reuse a suitable process.
2. Call `process start` with a descriptive name such as `web-dev`, `api-dev`, `vitest-watch` or `tail-app-logs`. Set `notify.logMatches` for readiness, errors or progress.
3. Continue other work or end the turn. Even when the next step needs the server, let the watch wake you instead of sleeping or polling `process output`.
4. Use `process update` to adjust watches without restarting the command.
5. Stop obsolete processes. Clear finished entries only when you no longer need their logs.

## Actions

### `process start`

Supply `name` and `command`. Omit `cwd` to inherit the agent's working directory. For a dev server, watch for both successful startup and errors such as a port already in use.

```json
{
  "action": "start",
  "name": "web-dev",
  "command": "pnpm dev",
  "cwd": "/path/to/project",
  "notify": {
    "onSuccess": "context",
    "onFailure": "turn",
    "logMatches": [
      { "pattern": "ready", "mode": "literal", "stream": "both" },
      { "pattern": "EADDRINUSE", "mode": "literal", "stream": "stderr", "on": "turn" }
    ]
  }
}
```

Here `onSuccess: "context"` records a clean shutdown without waking the agent. Keep the default `turn` for builds and tests whose results need immediate attention.

A process that exits during the startup grace window is reported only by its `process start` result, with no later lifecycle notification. A clean exit returns the final process state; a failed exit rejects the start call.

Codemode scripts that start several processes in parallel and need every outcome should use `Promise.allSettled()`. `Promise.all()` rejects when one start fails and does not return the other outcomes, but it does not cancel the sibling processes.

```js
const results = await Promise.allSettled([
  tools.process({ action: "start", name: "quick-a", command: "exit 0" }),
  tools.process({ action: "start", name: "quick-b", command: "exit 7" }),
]);

for (const result of results) {
  if (result.status === "fulfilled") {
    console.log(result.value.process.name, result.value.process.status);
  } else {
    console.error(result.reason);
  }
}
```

Choose signals the command actually prints. Common examples include `ready`, `listening`, `compiled`, `EADDRINUSE`, `Error:` and `UnhandledPromiseRejection`. Prefer literal patterns and narrow the stream to avoid false positives. See the [notification reference](#notification-reference) for limits.

### `process list`

List managed processes and their log paths. Use the returned `id` for subsequent calls, not the process name. If the table is already visible, explain only the decision it informs.

Optional filters:

- `statuses`: `all`, `running`, `finished`, `failed`, `terminating`, `terminate_timeout`, `killed`
- `sortBy`: `startTime_desc`, `startTime_asc`, `name_asc`, `name_desc`, `status_asc`
- `limit`: maximum number of processes to return

```json
{ "action": "list", "statuses": ["running"] }
```

```json
{ "action": "list", "statuses": ["failed", "killed"], "sortBy": "startTime_desc", "limit": 10 }
```

### `process output`

Read recent stdout or stderr. Use `pattern` and `mode` for a targeted check. For longer histories, use `read` on the log paths returned by `process list`.

```json
{
  "action": "output",
  "id": "proc_1",
  "stream": "stderr",
  "pattern": "EADDRINUSE",
  "mode": "literal"
}
```

For a future signal, add a watch with `process update`.

### `process update`

Rename a live process, change its watches, or do both in one call. Supply `id` and at least one of `name` or `watches`.

`watches.mode` controls how the `items` are applied:

- `append`: add the items to the existing watches.
- `replace`: replace all watches with the items.
- `remove`: identify each watch by `index` or `pattern`. The index takes precedence when both are present.
- `clear`: remove all watches. This ignores `items`.

```json
{
  "action": "update",
  "id": "proc_1",
  "name": "api-dev",
  "watches": {
    "mode": "append",
    "items": [
      { "pattern": "Server listening", "mode": "literal" },
      { "pattern": "EADDRINUSE", "mode": "literal", "stream": "stderr" }
    ]
  }
}
```

### `process write`

Send `input` to an interactive command or REPL. Use `end: true` to close stdin and signal EOF, with or without a final input. The tool rejects a write that has neither text nor EOF.

```json
{ "action": "write", "id": "proc_1", "input": "quit\n" }
```

```json
{ "action": "write", "id": "proc_1", "end": true }
```

### `process stop`

Stop a managed process by ID, for example to release a port. An intentional stop produces a `context` notification.

```json
{ "action": "stop", "id": "proc_1" }
```

### `process clear`

Remove finished entries and their logs, including failed and stopped processes. Live processes stay in the list.

```json
{ "action": "clear" }
```

## Notification reference

Set exit behavior and initial watches with `notify` on `process start`. Use `watches` on `process update` to change log matches.

Exit attention:

- `notify.onSuccess`: clean exit. Defaults to `turn`.
- `notify.onFailure`: failure or crash. Defaults to `turn`. Pi treats `ignore` as `context` because failures always notify.
- `notify.onKilled`: external termination. Defaults to `context`. Intentional stops always produce `context` regardless of this setting.

Log match watches (`notify.logMatches`, up to 20, each pattern up to 500 chars):

- `pattern`: required. Start and update reject empty or whitespace-only patterns.
- `mode`: `literal` (default) or `regex`.
- `stream`: `stdout`, `stderr`, or `both` (default).
- `repeat`: `false` (default) fires once. With `true`, the watch fires at most once per output batch and waits 15 seconds before it can fire again.
- `on`: `turn` (default), `context`, or `ignore`. Applies to this watch only.

Pi delivers up to 20 log-match notifications per 60-second window across the session's processes. Extra matches count toward a context summary instead of waking the agent. Use the log files when you need every occurrence.

Attention levels:

- `turn`: wake an idle agent or steer an active run at the next safe boundary.
- `context`: record the message immediately without waking or steering the agent. During a run, Pi appends it after the current turn's tool results.
- `ignore`: suppress clean exit and external termination notices. Pi still records log matches, failures and crashes as context.

## Use cases

### Test watcher failures

Watch stdout and stderr separately for test failures.

```json
{
  "action": "start",
  "name": "vitest-watch",
  "command": "pnpm test --watch",
  "notify": {
    "logMatches": [
      { "pattern": "FAIL", "stream": "stdout", "repeat": true, "on": "turn" },
      { "pattern": "Error:", "stream": "stderr", "repeat": true, "on": "turn" }
    ]
  }
}
```

### Build errors from stderr

Match several error types with a regular expression on stderr.

```json
{
  "action": "start",
  "name": "builder",
  "command": "pnpm build --watch",
  "notify": {
    "logMatches": [
      { "pattern": "TypeError|ReferenceError", "mode": "regex", "stream": "stderr", "repeat": true }
    ]
  }
}
```

### Repeatable progress markers

Get recurring job completion notices, subject to the [notification limits](#notification-reference).

```json
{
  "action": "start",
  "name": "worker",
  "command": "pnpm worker",
  "notify": {
    "logMatches": [{ "pattern": "job completed", "stream": "stdout", "repeat": true }]
  }
}
```

### Interactive process that needs stdin

Start a process that waits for input, drive it, then close stdin.

```json
{ "action": "start", "name": "customer-import", "command": "npm run import:customer" }
```

```json
{ "action": "write", "id": "proc_1", "input": "ALFKI\n", "end": true }
```

After EOF, the importer can finish. Its exit notification follows `onFailure` or `onSuccess`.

## When a log watch is too noisy

`replace` overwrites the entire watch list. Include any watches you want to keep.

**Narrow the pattern or stream:**

```json
{
  "action": "update",
  "id": "proc_1",
  "watches": {
    "mode": "replace",
    "items": [{ "pattern": "EADDRINUSE", "stream": "stderr" }]
  }
}
```

**Notify only once:** replace the watch with the same pattern and omit `repeat`.

**Remove by pattern or index:**

```json
{
  "action": "update",
  "id": "proc_1",
  "watches": {
    "mode": "remove",
    "items": [{ "pattern": "ready" }]
  }
}
```

```json
{
  "action": "update",
  "id": "proc_1",
  "watches": {
    "mode": "remove",
    "items": [{ "index": 0 }]
  }
}
```

**Keep matches as context without waking the agent:**

```json
{
  "action": "update",
  "id": "proc_1",
  "watches": {
    "mode": "replace",
    "items": [{ "pattern": "job completed", "stream": "stdout", "repeat": true, "on": "ignore" }]
  }
}
```

**Remove all watches:**

```json
{ "action": "update", "id": "proc_1", "watches": { "mode": "clear" } }
```

## UI commands

- `/ps` for overview and control.
- `/ps logs` for focused logs.
- `/ps dock` to expand, `/ps dock collapse` to keep the pin and `/ps dock close` to clear it. Use `/ps pin [id|clear]` to change focus.
- `/ps kill` to stop a running process.
- `/ps clear` to remove finished entries.
- `/ps config` to change [process settings](#process-settings).

## Process settings

Choose the narrowest scope in `/ps config`. `memory` applies only to this session, `local` uses a trusted project's `.pi/extensions/processes.json`, and `global` uses `<agentDir>/extensions/processes.json`. Memory overrides local settings, which override global defaults. Set `toolExposure` globally; it takes effect in the next session.

For a smaller dock, set **Dock rows** to a positive integer. To start with both the status line and dock hidden, turn off **Show status widget** and choose **closed** for **Initial dock state**. The equivalent JSON is:

```json
{ "widget": { "showStatusWidget": false, "dockDefaultState": "closed", "dockHeight": 6 } }
```

When editing JSON, merge only the requested keys. Preserve other settings, `$schema`, and `version`. For `execution.shellPath`, use the absolute path of an executable file or remove the key to use the default shell.
