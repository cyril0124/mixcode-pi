# MixCode Pi (`mpi`)

[中文文档](README.zh.md)

MixCode runs the [Pi fork](vendor/pi) as its CLI and interactive host. This repository owns the single-binary build, installer, and 24 built-in extensions in [`pi-packages/`](pi-packages/). The fork revision is pinned by the Git submodule; this repository no longer carries a second host implementation or Pi package patches.

## Highlights

- **One installed executable.** `install.sh` places one executable (named `mpi` by default) in the selected `bin/` directory; Bun and Node/npm are build dependencies, not runtime requirements.
- **Fork-native multi-tab workspace.** Tabs, sessions, themes, and batch execution run in the pinned fork rather than a separate UI.
- **Built-in extensions.** The executable embeds 24 `mpi-*` packages, their skills, and the fork's runtime documentation, examples, and assets.
- **Agent tab collaboration.** `@tab` mentions autocomplete live peer tabs and inject hidden reference context paired with the built-in `mpi-ctl` skill for `mpi status` / `mpi ctl`, plus `/copy-session-info` to copy the current session summary to the clipboard. [Details](pi-packages/mpi-ctl/README.md).
- **Codex relay provider.** Adds the `codex-relay` provider for a relay's Codex-style endpoint using local Codex credentials. [Setup](pi-packages/mpi-codex-relay/README.md).
- **Path picker.** Use `/fzf` to insert a relative file or directory path at the cursor. [Usage](pi-packages/mpi-fzf/README.md).
- **Prompt history.** `/prompt-history` adds a highlight background to matching text as you search. [Usage](pi-packages/mpi-prompt-history/README.md).
- **Nested tool transcript.** `/transcript chatlog` shows recorded calls made inside `codemode` and other tools. [Details](pi-packages/mpi-transcript/README.md#nested-tool-calls).
- **Loop protection.** Normal read pagination, successful edits/writes, new search targets, and distinct outputs stay quiet; repeated non-progressing call sequences receive advisory reminders. [Details](pi-packages/mpi-stuck-guard/README.md#doom-loop).
- **Assistant response timing.** The footer shows elapsed run time and a live average response time per assistant message in the current run. [Details](pi-packages/mpi-working-timer/README.md).
- **Inference speed statusline.** Shows configurable per-turn metrics (`tok/s` and `TTFT` by default, plus optional `stall`, `duration`, `tokens`, and `cost`) via `/tps` and `mpi-tps.json`. [Details](pi-packages/mpi-tps/README.md).
- **External session sync.** Polls the active session file for external writes and reloads it on demand or on a per-session auto-sync timer with `/session-sync`. [Details](pi-packages/mpi-session-sync/README.md).
- **System prompt & tool inspection.** Inspect the effective system prompt and active tool definitions with token breakdowns via `/system-prompt` and `/system-tools`. [Details](pi-packages/mpi-system-inspect/README.md).

## Install

From this checkout, including its `vendor/pi` submodule:

```sh
git submodule update --init vendor/pi
./install.sh
~/.local/bin/mpi
```

Use `./install.sh --prefix /your/prefix` to install to `/your/prefix/bin/mpi`. Pass `--name custom-mpi` to install to `/your/prefix/bin/custom-mpi` instead; only the filename changes, not the app identity. Set `VENDOR_PI=/path/to/pi` to build against a local Pi fork checkout instead of `vendor/pi`. The installer needs Bun, Node.js >= 22.19, and npm. Each fork build needs network access to refresh the model catalog; a failed refresh stops the build. The installed executable does not need the checkout or adjacent asset files. On Linux, runtime assets are extracted to `$XDG_CACHE_HOME/mpi/tmp/mixcode-pi-*` (default `~/.cache/mpi/tmp/mixcode-pi-*`; relative cache paths are ignored), and the per-launch directory is removed on normal exit. macOS and Windows keep their OS temporary directories. Built-in extensions and fork-specific docs persist in `extensions/` and `mixcode-docs/` under the Pi agent directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`); coding-agent docs and examples are unpacked only into the per-launch runtime directory.

## Development

```sh
git submodule update --init vendor/pi
./run.sh
```

`run.sh` builds the fork and recompiles the local binary when inputs change. Development runs and the installer reuse fork dependencies only while the lockfile checksum matches their last successful install. `bun run check` builds, typechecks, lints, and runs extension tests. `release.sh` builds platform-specific single-file executables. To advance Pi, update the fork repository and then the pinned submodule commit here; do not patch registry packages in this repository.

## Features And References

- [Fork features and commands](vendor/pi/docs/README.md) describe the actual host behavior.
- [Built-in extensions](pi-packages/) each carry their own package manifest and, where applicable, README and skill instructions.

The source build and removed implementation remain available in the `master` branch's Git history, not in this branch's runtime tree.
