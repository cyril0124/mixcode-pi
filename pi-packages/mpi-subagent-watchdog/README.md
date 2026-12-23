# mpi-subagent-watchdog

With `@tintinweb/pi-subagents`, the parent gets an alert after 5 idle minutes, then after another 10 and another 20 minutes. Each `usage`, `compacted` or `steered` event resets the cycle. There is no runtime limit.

Only direct background `Agent` tasks count, including detached resumes and foreground tasks moved to the background. Queue time, nested agents and workflow tasks are excluded. Task completion or session shutdown cancels reminders.

Long tool calls can be quiet. Alerts never stop tasks automatically. Inspect progress with `get_subagent_result({ agent_id, verbose: true })` before redirecting with `steer_subagent` or stopping with `stop_subagent({ agent_id })`. If the reply says `still settling`, tools may still be writing files. Confirm termination before taking over.
