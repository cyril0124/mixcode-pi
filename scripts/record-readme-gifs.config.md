# GIF recorder model configuration

[中文文档](record-readme-gifs.config.zh.md)

Copy `scripts/record-readme-gifs.example.json` to `scripts/record-readme-gifs.local.json` and replace the placeholders with your provider and model IDs. Git ignores the local file. Run `python3 scripts/record-readme-gifs.py` for all shots, or append shot names such as `zen`.

The local JSON accepts only `provider` and `model`, both non-empty strings. `MIXCODE_GIF_PROVIDER` and `MIXCODE_GIF_MODEL` override their respective fields. No model defaults are built in. The file is optional if both environment variables are set. Invalid JSON, unknown keys, invalid types, or missing effective values stop execution before recording; an invalid file is rejected even when environment overrides exist.

Do not store API keys here. Authentication uses the existing agent directory. The recorder does not print the configured provider/model IDs at startup. Tool diagnostics, model responses, and recorded UI may still contain private values; inspect generated GIFs before publishing.

## Recording resources

Install `python3`, `git`, `bun`, `tmux`, `asciinema`, and `agg` before running the recorder. The demo input is `demo/readme-todo/`. The recorder builds `dist/mpi` incrementally via `./run.sh --version` and writes GIFs to `assets/readme-<shot>.gif` (or `MIXCODE_GIF_OUT_DIR` when set).

Each shot uses a private temporary directory, a generated minimal `tmux.conf` (enabling `extended-keys` and `csi-u` with `status off`), a private `bin/mpi` symlink prepended to `PATH` pointing to `dist/mpi`, and a unique tmux server name. It links `auth.json`, `keys`, and `models.json` from `MIXCODE_GIF_SOURCE_AGENT_DIR`, which defaults to `~/.pi/agent`. Relative paths resolve against the recorder's launch directory; `~` is expanded. These source files stay outside the repository. On launch, `dist/mpi` installs embedded built-in `mpi-*` extensions into the shot's temporary `PI_CODING_AGENT_DIR`. Widget shots also link `npm` and `node_modules` from the source agent directory to load `npm:@tintinweb/pi-tasks`.

Each shot sets `MPI_DISPLAY_MODEL=demo/model`, `MPI_DISPLAY_THINKING=Off`, `MPI_DISPLAY_WORKDIR=/demo/todo`, `MPI_PROJECT_SKILLS_ONLY=1`, and `MIXCODE_PROJECT_SKILLS_ONLY=1`, pre-trusts the temporary workdir (`defaultProjectTrust: "always"`), and disables the Home launch shimmer (`ui.homeAnimation: false`). Because inline widgets are on by default in the fork, `right-widget` and `inline-widget` start with `ui.inlineWidgets: false`.

The `agents`, `vim`, `compact`, `inline-widget`, and `skill` shots load `scripts/readme-recorder-observer.ts` from their temporary agent directory. Each waited model turn runs sequentially (including multi-tab seeding in `agents`). Before each submitted prompt, the recorder assigns a request ID. The observer binds that ID at `before_agent_start` and publishes the final assistant response only at `agent_settled`, after retries and automatic continuations. Completion files stay in the shot's private directory and are removed during cleanup.

Each model request has a 120-second deadline. Old completions, user-message echoes, and `Working` text cannot complete a request. Errors, cancellation, truncated or empty answers fail the shot. Chat seeding requires at least 5 non-empty lines per turn so the transcript overflows the viewport; `tab-collab` requires peer completion (`✓ Reviewer`), both open demo TODO titles, and `Lead` returning to idle; the `skill` shot requires both open demo TODO titles in the completed answer. Widget shots require task content, and an agent-focus timeout fails the scenario.

On completion, failure, SIGINT, or SIGTERM, the recorder stops its child process groups and its own tmux servers, then removes temporary authentication links, sessions, and casts. Other tmux servers and the source authentication files are not deleted. SIGKILL and machine failure cannot run this cleanup. A scenario timeout fails the shot; the recorder writes the success stamp only after all requested shots succeed.

## Tern TSP GIF recorder

`python3 scripts/record-tsp-gifs.py` records the three Tern Surface Protocol (TSP) showcase GIFs (`desktop`, `agents`, `mobile`) into `assets/readme-tsp-<shot>.gif` (or `MIXCODE_GIF_OUT_DIR`). Append shot names to run a subset, e.g. `python3 scripts/record-tsp-gifs.py desktop mobile`.

Prerequisites: `python3` with Pillow (`PIL`), `git`, and `tern` on `PATH` (no `ffmpeg` required). It shares `scripts/record-readme-gifs.local.json`, `MIXCODE_GIF_PROVIDER`, `MIXCODE_GIF_MODEL`, `MIXCODE_GIF_SOURCE_AGENT_DIR`, and `MIXCODE_GIF_OUT_DIR`, and builds/uses `dist/mpi` via `./run.sh --version` (override with `MIXCODE_TSP_GIF_BIN`).

To avoid leaking private provider names, model IDs, or local paths in native TSP pickers and sheets, each run starts a local `127.0.0.1` alias proxy that rewrites public demo model IDs (`anthropic`/`openai`/`google`) to the configured upstream model on requests and back on SSE responses, runs inside an isolated `HOME/projects/demo-todo` workspace, crops Tern's outer window chrome (39 px desktop, 52 px mobile), and runs a per-frame `tern ctl tree` sanitization gate that fails the shot if any private provider name, upstream model ID, OS username, `/tmp/` path, or console warning appears on screen.
