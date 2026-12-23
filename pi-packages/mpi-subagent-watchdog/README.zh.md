# mpi-subagent-watchdog

与 `@tintinweb/pi-subagents` 一起使用。子代理连续 5 分钟没有活动时，扩展会唤醒主代理。若仍无活动，再等 10 分钟、20 分钟各提醒一次。收到 `usage`、`compacted` 或 `steered` 事件后，从头计时。运行总时长不限。

只监控主会话通过 `Agent` 派到后台的直属子代理，包括恢复运行和从前台转入后台的任务。排队时间不计入，嵌套任务和工作流任务不触发提醒。任务结束或会话关闭时停止计时。

耗时较长的工具也可能没有活动事件。提醒不会自动停止任务。主代理可先用 `get_subagent_result({ agent_id, verbose: true })` 查看进度，再用 `steer_subagent` 调整方向，或用 `stop_subagent({ agent_id })` 请求停止。若返回 `still settling`，工具可能还在写文件，确认停止后再接手。
