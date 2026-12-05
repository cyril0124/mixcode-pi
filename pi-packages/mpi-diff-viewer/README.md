# mpi-diff-viewer

[中文文档](README.zh.md)

MixCode built-in terminal-native interactive diff inspection and code review component registered under `/diff`.

## Core Capabilities

- **Unified Session Diffing**: Reconstructs file modifications across direct and codemode-nested `edit` and `write` calls on the active session branch.
- **Git Reference Inspection**: Compares tracked text changes in the working tree and index against Git refs (`HEAD`, branches, or commits).
- **In-TUI Interactive Code Review**: Attach inline review comments (`fix` / `discuss`) to specific hunk lines and compose structured follow-up prompts back to the agent.

## Usage

| Command | Description |
|---|---|
| `/diff` | Opens interactive Diff Viewer comparing current session modifications. |
| `/diff last` (alias `/dl`) | Last user turn only (`/diff 1`). |
| `/diff N` / `/diff N-M` | Session changes from the Nth-to-last turn, or a turn range. |
| `/diff HEAD` | Uncommitted tracked text changes against `HEAD`. |
| `/diff <ref>` | Tracked text changes in the working tree and index against a branch or commit. |
| `/diff help` / `/diff --help` / `/diff -h` | Prints `/diff` usage. |

Refs named `help`, `last`, digits, or `N-M` must use a full name such as `refs/heads/last`; those short forms are reserved for help and session turns.
Invalid Git refs are reported as error notifications.
Codemode changes are captured when the extension is active; older codemode calls lack the complete results needed for reliable reconstruction.

## Keybindings

| Key | Action |
|---|---|
| `j` / `k` or `Down` / `Up` | Navigate the file tree, or scroll the diff when the navigator is hidden (`e`). |
| `n` / `p` (or `N`) | Jump to next / previous changed file (skipping folders). |
| `Enter` | Collapse or expand the selected navigator folder. |
| `Ctrl+D` / `Ctrl+U`, `PageDown` / `PageUp`, `g` / `G` | Scroll the diff half-page, full-page, or jump to top / bottom (`Home` / `End`). |
| `e` | Toggle the file navigator pane. |
| `v` | Switch between side-by-side and unified diff views. |
| `w` | Wrap or truncate long lines. |
| `t` or `/` | Filter files in the navigator. |
| `c` | Enter changed-line comment mode (`j`/`k` move lines, `Left`/`Right` switch side, `V` range, `Enter` edit, `x` delete, `Esc` exit). |
| `l` / `a` | Add or edit a file-level (`l`) or entire-diff (`a`) comment (`Ctrl+O` toggles `fix` / `discuss` in the editor). |
| `r` | Open the review comment list (`Enter` edit, `x` delete, `Esc` close). |
| `s` | Submit review comments into the main editor. |
| `?` | Toggle keybinding help. |
| `q` / `Esc` / `Ctrl+C` | Close Diff Viewer (confirms before discarding unsent comments). |
