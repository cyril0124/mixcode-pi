---
name: record-tui-gif
description: Use to record or verify MixCode TUI GIFs.
---

# Record TUI GIF (asciinema + agg)

One command records all README showcase GIFs; the second half of the job is per-frame
verification. A GIF that records "successfully" can still ship wrong (blank frames,
`[detached]` text, tmux banner, missing key overlay). Never claim done from the recorder's
exit code alone.

## Toolchain

```
tmux -L mixcode-readme-gif-<shot>-* -f <tmp_tmux_conf>  (isolated socket, status off, csi-u)
        │  dist/mpi (built via ./run.sh --version; off-camera setup → wait MixCode / HOME)
        ▼
asciinema rec --cols 120 --rows 36 -c "tmux attach-session"
        │  driver sends keys through tmux send-keys
        ▼
python trim (drop boot, rebase times)
        ▼
agg --theme 000000,d4d4d4,000000,cd3131,... (pure-black bg 18-color theme)
        ▼
assets/readme-<shot>.gif
```

- **Sequential vs parallel**: `PARALLEL=1` (default) runs shots concurrently — faster, but
  busy-indicator redraws (0.1s) from concurrent TUIs inflate frame counts (e.g. multi-tab
  141 → 269 frames) and GIF size. `PARALLEL=0` gives compact GIFs; use it for final assets
  when size matters.
- Why not ttyd/agent-browser/Pillow: stay on asciinema + agg.

## Record

```sh
./scripts/record-readme-gifs.py                    # all 11 shots, parallel
./scripts/record-readme-gifs.py multi-tab vim      # subset
PARALLEL=0 ./scripts/record-readme-gifs.py         # sequential, compact
MIXCODE_GIF_OUT_DIR=/tmp/gif-check ./scripts/record-readme-gifs.py zen  # dry run to temp dir
```

Shots: `multi-tab agents tab-collab vim zen compact command-palette right-widget inline-widget skill batch`.
Model configuration: [English](../../../scripts/record-readme-gifs.config.md) / [中文](../../../scripts/record-readme-gifs.config.zh.md).
Output: `assets/readme-<shot>.gif` (or `MIXCODE_GIF_OUT_DIR`); stamp in `.readme-gif-stamp`.

### Recording protocol invariants (script implements; respect when hand-driven)

1. Each shot gets its own tmux socket, workdir copy, and agent dir. Only `auth.json`,
   `keys`, and `models.json` are read-only symlinks to `~/.pi/agent` (plus `npm`/`node_modules`
   for widget shots) — never shared mutable state. `dist/mpi` installs embedded `mpi-*`
   packages into the shot's temporary `PI_CODING_AGENT_DIR`.
2. MixCode starts in tmux (`-c <workdir>`) with `MPI_DISPLAY_*`, `MPI_PROJECT_SKILLS_ONLY=1`,
   `MIXCODE_PROJECT_SKILLS_ONLY=1`, `"defaultProjectTrust": "always"`, and
   `"ui": {"homeAnimation": false}`; wait for `MixCode / HOME` before off-camera setup and
   attach.
3. `asciinema rec` wraps `tmux attach-session`; a resize (COLS-1 → COLS) forces a full TUI
   redraw into the cast so the first frame is a complete MixCode screen.
4. **Clear the editor with `C-a` + `C-k`**, not double `C-c` (double `C-c` exits `mpi`).
5. **Kill the recorder before detaching** (`kill -INT` → `kill -KILL` fallback → `wait` →
   `detach-client` → `kill-server`) so the GIF never shows `[detached]`.
6. Trim: anchor = last pre-drive full MixCode frame; keep events after it, rebase times to 0;
   drop boot errors (`Not Ready`, `Extension loading failed`, `EACCES`, `permission denied`);
   stop at detach/quits. Fails loudly if cast has no MixCode UI.
7. tmux startup must pass `-f <tmp_tmux_conf>` (or `-f /dev/null`) **after** `-L <label>` —
   `-f` before `-L` silently fails and the user's `~/.tmux.conf` tpm check injects a
   "GitHub doesn't seem to be reachable" banner into the first frames. The minimal config
   enables `extended-keys on` and `extended-keys-format csi-u` so startup never prints a
   tmux key-format warning.

## Verify every frame

GIF quality gates — run all of these before declaring a record finished.

### 1. Frame count & duration sanity

```python
from PIL import Image
im = Image.open('assets/readme-multi-tab.gif')
tot = 0
for i in range(im.n_frames):
    im.seek(i)
    tot += im.info.get('duration', 0)
print(im.n_frames, 'frames', round(tot / 1000, 1), 's')
```

Baselines (sequential, correct): multi-tab ~220f/21s, agents ~105f/11s, tab-collab ~240f/19s,
skill ~160f/14s, vim ~120f/12.5s, zen ~160f/12s, compact ~165f/13.5s, command-palette ~60f/7.5s,
right-widget ~42f/7s, inline-widget ~75f/9.5s, batch ~110f/11s.
Parallel runs legitimately inflate 2–3x — a 2x inflation with same duration is fine; a 10x
jump on a short shot with inflated duration means the trim anchor missed and boot was kept.

### 2. No blank frames

```python
from PIL import Image
for i in range(im.n_frames):
    im.seek(i)
    gray = im.convert('L')
    data = gray.getdata()
    # sample every 4th pixel: full scan is ~1M px/frame and slow across 250+ frames
    bright = sum(1 for k in range(0, len(data), 4) if data[k] > 20)
    assert bright > 500, f'blank frame {i}'   # ~2000 full-px equivalent
```

Threshold: a real MixCode frame always has tab bar/footer text (>15k bright px full-scan).
Do not use "fraction of dark pixels > 97%" — TUI background is black by design and flags
every frame.

### 3. No tmux banner / detach text

```python
for i in range(im.n_frames):
    im.seek(i)
    px = im.convert('RGB').getpixel((600, 30))   # top strip
    assert not (px[0] > 150 and px[2] < 150 and px[0] - px[2] > 40), f'banner frame {i}'
```

Banner = yellow-ish text row at top from `~/.tmux.conf` tpm check. `[detached]`/`[exited]`
appears bottom-left; scan mid/last frames for `detached` substring via the cast (see 4)
instead of pixels.

### 4. Key story beats present (cast-level, cheap)

If keeping the cast during debugging, grep stripped ANSI event text for the beats the GIF
must show:

```python
import json, re
ansi = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\(B")
cast = [json.loads(l) for l in open(cast_path)][1:]
# Strip ANSI before matching: palette fuzzy-highlight inserts SGR codes inside
# matched words, so raw-substring checks miss beats.
text = ansi.sub("", "".join(e[2] for e in cast))
assert 'Home › AGENTS' in text              # agents
assert 'mpi-ctl' in text                    # tab-collab
assert 'Command Palette' in text            # command-palette
assert 'toggle-zen-mode' in text            # command-palette filter
assert '· ZEN' in text                      # zen
assert '✓' in text                          # zen peer done marker
assert '2/3 · Worker-A' in text             # compact tab-switch toast
assert 'VIM' in text                        # vim
assert 'Tab Jump' in text                   # multi-tab
assert 'list-open-todos' in text            # skill: $ completion popup
assert 'core-lint' in text                  # batch
```

For overlay visuals not separable by text (Tab Jump box, palette), render mid frames and
eyeball: `im.seek(i); im.convert('RGB').save('/tmp/inspect/i.png')`.

### 5. Per-GIF spot check frame grid

Extract first / mid / last for each GIF and read them in the chat — first=clean MixCode
screen, mid=key interaction, last=story end (e.g. multi-tab last frame must show
`API-Gateway ·`, not the pre-jump tab).

## Failure taxonomy (seen in the wild)

| Symptom | Root cause | Fix |
|---|---|---|
| Cast empty / no MixCode UI | parallel shots racing, or recorder started before Home ready | sequential, or wait for `MixCode / HOME` before setup/attach |
| Stuck on `Trust project folder?` | `defaultProjectTrust` missing from temp `settings.json` | set `"defaultProjectTrust": "always"` |
| Banner on first frames | `~/.tmux.conf` tpm check ran (`-f` missing or before `-L`) | `tmux -L <label> -f <tmp_tmux_conf>` (order matters) |
| `extended-keys` warning in chat | tmux server started without `extended-keys on` + `csi-u` | pass them in `-f <tmp_tmux_conf>` before `new-session` |
| `mpi` exits mid-scenario | `clear_editor` sent double `C-c` on empty editor | clear with `C-a` + `C-k` |
| 10x frame inflation | trim anchor missed → boot kept | check anchor: last pre-drive frame with `MixCode` + `len>400` |
| `[detached]` in last frames | recorder killed after detach | kill recorder → wait → detach → kill-server |
| agg: `No such file or directory` | output dir doesn't exist, or cast missing | mkdir output dir; dir name matches shot |
| Lockup at model call | source auth/proxy unreachable; or stale `dist/mpi` | run `./run.sh --version` and check `auth.json`/`models.json` |
| `$` autocomplete popup missing | `mpi-skill-refs` failed to unpack into temp agent dir or `MIXCODE_PROJECT_SKILLS_ONLY` unset | verify `ensure-package-extensions.ts` installed `mpi-skill-refs` and `demo/readme-todo/.agents/skills/list-open-todos` exists |
| `inline-widget` already inline at frame 0 | fork defaults `ui.inlineWidgets` to `true` | write `ui.inlineWidgets: false` into temp `mixcode-pi/mixcode_settings.json` |

## Cleanup

- `/tmp/mixcode-readme-gif-*` dirs and inspection frames are scratch — remove when done
  (script's ExitStack kills tmux sockets and deletes temp dirs; `rm -rf` any manual scratch).
- Never `pkill -f` a pattern that also appears in your own command line (self-kill).
- Verified GIFs are committed assets; if re-recording changes nothing behavioral, keep the
  previous GIF rather than churning.

## Tern TSP GIFs (`tern serve` + `tern ctl`)

Classic TUI shots stay on `asciinema + agg`; native Tern TSP shots (`assets/readme-tsp-*.gif`)
are recorded headless through `scripts/record-tsp-gifs.py` (requires `tern` and Pillow, no `ffmpeg`).

```sh
python3 scripts/record-tsp-gifs.py                  # all 3 TSP shots: desktop, agents, mobile
python3 scripts/record-tsp-gifs.py desktop mobile   # subset
MIXCODE_GIF_OUT_DIR=/tmp/tsp-check python3 scripts/record-tsp-gifs.py desktop
```

- Shares `scripts/record-readme-gifs.local.json` and `MIXCODE_GIF_*` env vars; defaults to `dist/mpi`
  (`MIXCODE_TSP_GIF_BIN` overrides).
- Runs a local `127.0.0.1` model-alias proxy (rewriting request + SSE response `model` fields) so
  native TSP Model Pickers and Agents Board never expose private provider or model names.
- Enforces a per-frame `tern ctl tree` sanitization gate (rejects private provider IDs, upstream
  model ID, OS username, `/tmp/`, `codex-relay`, `external update`, `console.warn`, `Model mismatch`)
  and non-blank frame checks before writing each GIF.
