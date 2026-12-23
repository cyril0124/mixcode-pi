# mpi-subagent-watchdog

With `@tintinweb/pi-subagents`, the parent gets an alert after 5 idle minutes, then after another 10 and another 20 minutes. Each `usage`, `compacted` or `steered` event resets the cycle. There is no runtime limit.

Only direct background `Agent` tasks count, including detached resumes and foreground tasks moved to the background. Queue time, nested agents and workflow tasks are excluded. Task completion or session shutdown cancels reminders.

Long tool calls can be quiet. Alerts never stop tasks automatically. Where available, alerts show up to three requests without recorded results from the latest assistant message, recent tool names and the transcript path. The snapshot covers the last 32 messages, not live output or execution state. Only selected shell program names are shown, never arguments. If the process registry lacks this task, check the original Agent output file before redirecting with `steer_subagent` or stopping with `stop_subagent({ agent_id })`. If the reply says `still settling`, tools may still be writing files. Confirm termination before taking over.
