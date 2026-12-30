---
name: mpi-tasks
description: Configure /tasks storage, completion visibility or agent reminders. Use for taskScope, PI_TASKS and tasks-config.json.
---

Run /tasks config to identify the effective store. Check PI_TASKS before changing scope: it overrides JSON. Ask which scope is intended if the request does not distinguish a project change from a global default.

Edit only the requested keys in .pi/tasks-config.json (project) or <agentDir>/tasks-config.json (global). Preserve unrelated keys. The project overrides global settings.

- taskScope: session (default), session-global, project or memory.
- reminders: boolean; true by default. Controls both in-progress nudges and the final follow-up.
- hideAfterSeconds: integer from 0 through 86400, or -1 to keep the bar visible. Defaults to 60 unless autoClearCompleted is never.

Reload and check /tasks config. Changing the scope selects another store; it does not move task files. Do not delete old lists or disable packages without permission.
