# AGENTS.md

## Repository Boundary

- `vendor/pi/` (pinned Pi fork) owns the CLI, interactive UI, sessions and provider runtime. Read `vendor/pi/AGENTS.md` and `vendor/pi/MIXCODE.md` before changing it; keep its npm lockfile and upstream-sync conventions there.
- This repository owns `pi-packages/`, the single-file build/installer, and extension tests.
- Keep the fork at the commit recorded by the submodule gitlink. Never publish or commit either repository without explicit user authorization; a dirty submodule is not a reproducible dependency.

## Conversation And Documentation

- Concise, direct technical prose. No emojis in responses, PR comments or code. Answer before editing; state agreement or disagreement before describing feedback changes.
- Keep English and Chinese README/docs pairs in sync.
- Host behavior lives in `vendor/pi/docs/`; extension behavior lives in `pi-packages/<name>/README.md` and `README.zh.md`. Link to the authoritative description instead of copying fork docs here.
- Material user-visible features go in both root READMEs.

## Build And Dependencies

- `install.sh` installs one executable at `<prefix>/bin/<name>` (default `mpi`); `release.sh` cross-compiles it; `run.sh` rebuilds locally when inputs change. Bun and Node/npm are build-only, not runtime, prerequisites. `run.sh`, `install.sh` and both `scripts/ensure-*.sh` run on POSIX `sh` (`#!/bin/sh`, no `pipefail`, arrays or `BASH_SOURCE`) so bash-less images work; `release.sh` keeps bash for its target arrays.
- Run `npm ci --ignore-scripts` in the fork being built. Only `install.sh` accepts `VENDOR_PI` to override `vendor/pi`. Root extension checks use `bun install --ignore-scripts` with `bun.lock`; root overrides must resolve all Pi SDK packages, transitive included, to the pinned fork.
- `scripts/ensure-fork-dependencies.sh` reuses installed fork dependencies only when `tsc` exists and the lockfile SHA-256 matches the successful-install stamp in ignored `dist/`. Release and root checks force `npm ci`.
- `scripts/ensure-fork-model-data.sh` refreshes and validates the fork model catalog online on every fork build. Build, install, release and development share this step; a failed refresh stops the build.
- `scripts/generate-fork-docs.ts` and `scripts/generate-fork-examples.ts` generate ignored import manifests from fork docs and coding-agent examples; run both before bundling. `scripts/fork-binary-entry.ts` embeds docs, examples, themes, workers and built-in packages; `scripts/fork-binary-assets.ts` extracts them at runtime.
- Adding or moving an embedded extension file requires updating both the static imports and its `builtinPackages` entry in `scripts/fork-binary-entry.ts`. Directory name, manifest name and embed key must agree and start with `mpi-`.
- `scripts/ensure-package-extensions.ts` installs embedded packages into the effective `PI_CODING_AGENT_DIR` or `~/.pi/agent`. Retain its process-safe install lock and hash-based update. Package skills are discovered through each package's public resource declarations, not copied to `<agentDir>/skills`.

## First-Party Extensions

- Packages live under `pi-packages/<name>/` and declare extension/skill resources in `package.json`. Keep them decoupled from MixCode and usable with pure Pi under Node and jiti: use upstream Pi extension APIs/events and `node:*`, never MixCode-only or Bun-only APIs. Gate MixCode-specific behavior so pure Pi skips or degrades cleanly.
- Packages must not import or depend on one another. Reuse public Pi SDK APIs; product-specific behavior goes in packages while it stays host-independent. Host-only fixes belong in the fork's `mixcode/` areas.
- Commands with arguments support `help`, `--help`, `-h`, declare `argumentHint` (in a pure-Pi-compatible form), and implement `getArgumentCompletions` for subcommands, flags, and live targets. Commands backed by user-edited JSON also provide `config` and a matching configuration skill. Validation errors are explicit, never fake success.
- Interactive TUI views and overlays support vim keybindings alongside standard keys: `j`/`k` (or `Ctrl+J`/`Ctrl+K` when bare `j`/`k` are occupied, e.g. in text/filter inputs) and `h`/`l` for horizontal navigation where applicable, `Ctrl+D`/`Ctrl+U` and `Ctrl+F`/`Ctrl+B` to scroll, `g`/`G` for top/bottom, `/` for search/filter, and `q` alongside `Esc` to close or go back; keep bare letter keys disabled while editing text.
- Any extension UI (overlays, widgets, tool renderers, custom messages) runs on both classic TUI and Tern Surface Protocol (TSP). Implement duck-typed `renderTsp` (plus `handleTspEvent` and `getTspFocusId` for interactive views) using local structural types with no MixCode-only runtime imports so pure Pi ignores them cleanly. Prefer native TSP semantic nodes over `rows` fallback, keep scrolling/focus/cursor/undo and TUI-vs-TSP viewport state aligned across wide and narrow/touch layouts, and wire every visible control to a real action.
- Tests live beside each extension; shared fixtures still in use live in `test/helpers/`. Keep test-only helpers out of production exports and preserve real event, ordering and failure-path behavior.

## Verification

- Run `bun run check` after integration changes: it builds the fork and binary, refreshes local SDK dependencies, then typechecks, lints and runs package tests. Focused: `bun test --isolate --timeout=60000 pi-packages/<pkg>/<file>.test.ts`.
- Validate interactive behavior in an isolated tmux socket and capture a repeatable artifact. A successful boot alone never proves an extension works; exercise a command or tool.
- For extensions with UI, add or update TSP tests (e.g. `pi-packages/<pkg>/tsp.test.ts` covering `renderTsp`, `handleTspEvent`, and `getTspFocusId`), and verify layout or styling changes with real `tern shot` renders (dark/light, desktop and `phone`) when `tern` is installed.
- Keep existing tests when the behavior remains; never hide a product regression by skipping a test.
- Keep formatting and dependency edits scoped. Root changes use `bun install`; fork changes follow its own `AGENTS.md`. No `git reset --hard`, force push or broad staging across concurrent working trees.
