# mpi-restart

[中文](README.zh.md)

Run `/restart` in an idle Linux terminal after installing an update. It restarts the CLI, not the installer. Use `/restart help`, `-h` or `--help` for usage. For extension or configuration changes alone, use `/reload`.

MixCode bundles the extension. Run the command in an agent tab, not Home. For standalone Pi, run `pi -e ./pi-packages/mpi-restart/index.ts` from this repository or install the local package with `pi install /absolute/path/to/mpi-restart`. The runtime must provide `process.execve` (tested with Node 26.15 and Bun 1.5).

Every 15 seconds the extension checks the executable or Node CLI entry file for changes. A footer notice can appear even if the version number stays the same. Changes to dependencies alone do not trigger it. Restart is always manual.

## What survives

Pi reopens the saved session file. MixCode uses the same file to focus the tab and restores the rest of its saved layout. An empty, unsaved Pi session can start fresh. In-memory jobs and drafts cannot be restored. Ephemeral sessions, batch runs, initial prompts and unsupported startup arguments are refused rather than replayed.

By default, the command checks loaded sessions, queued messages, editor text and direct child processes visible in Linux procfs. MixCode also checks each listed tab over its live control socket. A busy tab or missing status blocks restart immediately. If direct children are running, the command checks every 100 ms for up to 2 seconds. It rechecks sessions once the children exit or reports the names and PIDs of remaining children if the wait expires. These checks do not freeze new work or detect every external job. Finish background work first. If launch fails after shutdown, reopen the CLI manually.

`/restart --force` skips only the direct child check and its wait. Session, queue and draft checks still apply. Normal shutdown may interrupt background jobs or leave them running. Use this only after confirming that no important work depends on those processes.
