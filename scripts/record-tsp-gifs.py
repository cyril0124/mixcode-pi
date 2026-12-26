#!/usr/bin/env python3
"""Record sanitized MixCode Tern Surface Protocol (TSP) README showcase GIFs.

Usage:
  ./scripts/record-tsp-gifs.py                 # record all 3 TSP shots
  ./scripts/record-tsp-gifs.py desktop         # record a single shot
  ./scripts/record-tsp-gifs.py desktop mobile  # record selected shots

Shots:
- desktop: 1000x621 pure MixCode TSP chat, live streaming + tool fold, native Model Picker,
           Command Palette -> native /settings prefs sheet, and live Dark -> Light theme switch
- agents:  1000x621 colored multi-tab bar with live running indicator, Ctrl+T Tab Jump,
           and full-pane native Agents Board with live rich conversation previews
- mobile:  390x728 Tern phone viewport (`phone on`) with compact mobile status bar,
           bottom Status Sheet, touch Model Picker, fullscreen Draft Editor, and Dark -> Light switch

Configuration: scripts/record-readme-gifs.config.md (shared local JSON and env vars).
Optional overrides:
  MIXCODE_GIF_PROVIDER / MIXCODE_GIF_MODEL / MIXCODE_GIF_SOURCE_AGENT_DIR /
  MIXCODE_GIF_OUT_DIR / MIXCODE_TSP_GIF_BIN
"""

from __future__ import annotations

import getpass
import http.server
import json
import os
import pathlib
import shlex
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from typing import Any

from PIL import Image, ImageChops, ImageStat

REPO = pathlib.Path(__file__).resolve().parent.parent
ASSETS = REPO / "assets"
OUT_DIR = pathlib.Path(os.environ.get("MIXCODE_GIF_OUT_DIR", str(ASSETS))).expanduser().resolve()
DEMO_SRC = REPO / "demo" / "readme-todo"
DIST_ENTRY = REPO / "dist" / "mpi"
CONFIG_PATH = REPO / "scripts" / "record-readme-gifs.local.json"
SOURCE_AGENT = pathlib.Path(
    os.environ.get("MIXCODE_GIF_SOURCE_AGENT_DIR", "~/.pi/agent")
).expanduser().resolve()

STATIC_FORBIDDEN = (
    "codex-relay",
    "/tmp/",
    "mpi-tsp-",
    "external update",
    "stencil-home",
    "model mismatch",
    "console.warn",
)


def need(tool: str) -> None:
    if shutil.which(tool) is None:
        print(f"Error: missing required command: {tool}", file=sys.stderr)
        sys.exit(1)


def load_model_config(config_path: pathlib.Path) -> tuple[str, str]:
    """Read optional local JSON; environment overrides each field. Reject malformed files."""
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        config = {}
    if not isinstance(config, dict) or set(config) - {"provider", "model"}:
        raise ValueError(f"Error: {config_path} must be an object with only provider and model keys")
    for key, value in config.items():
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"Error: {config_path}: {key} must be a non-empty string")
    values: list[str] = []
    for key in ("provider", "model"):
        env_name = f"MIXCODE_GIF_{key.upper()}"
        value = os.environ.get(env_name, config.get(key))
        if value is None or not value.strip():
            raise ValueError(f"Error: Set {env_name} or {key} in {config_path}")
        values.append(value.strip())
    return values[0], values[1]


def ensure_mpi_binary() -> pathlib.Path:
    override = os.environ.get("MIXCODE_TSP_GIF_BIN", "").strip()
    if override:
        path = pathlib.Path(override).expanduser().resolve()
        if not path.exists():
            raise FileNotFoundError(f"Error: MIXCODE_TSP_GIF_BIN does not exist: {path}")
        return path
    subprocess.run([str(REPO / "run.sh"), "--version"], cwd=REPO, check=True)
    if not DIST_ENTRY.exists():
        raise FileNotFoundError(f"Error: Expected built binary at {DIST_ENTRY}")
    return DIST_ENTRY


def resolve_upstream_provider(
    source_agent: pathlib.Path, provider_id: str, model_id: str
) -> tuple[str, str, str, str, set[str]]:
    """Resolve upstream baseUrl, apiKey, api protocol, and collect private strings for redaction checks."""
    models_path = source_agent / "models.json"
    if not models_path.exists():
        raise FileNotFoundError(f"Error: Missing {models_path} in source agent directory")
    models_data = json.loads(models_path.read_text(encoding="utf-8"))
    providers = models_data.get("providers", {})
    if provider_id not in providers:
        raise KeyError(f"Error: Provider {provider_id!r} not found in {models_path}")
    prov = providers[provider_id]
    base_url = str(prov.get("baseUrl", "")).rstrip("/")
    if not base_url:
        raise ValueError(f"Error: Provider {provider_id!r} in {models_path} has no baseUrl")
    api_type = str(prov.get("api") or "anthropic-messages")
    raw_key = str(prov.get("apiKey") or "")
    api_key = os.environ.get(raw_key, raw_key) if raw_key and raw_key.isupper() else raw_key
    if not api_key:
        auth_path = source_agent / "auth.json"
        if auth_path.exists():
            auth_data = json.loads(auth_path.read_text(encoding="utf-8"))
            entry = auth_data.get(provider_id, {})
            if isinstance(entry, dict):
                api_key = str(entry.get("key") or entry.get("access") or "")

    # Dynamically collect all private provider IDs, the configured upstream model ID,
    # and local user info so the sanitization gate rejects accidental leaks without
    # flagging standard built-in catalog models from public providers.
    public_providers = {"anthropic", "openai", "google"}
    private_tokens: set[str] = set()
    for p_name in providers:
        if p_name.lower() not in public_providers and len(p_name) >= 3:
            private_tokens.add(p_name.lower())
    demo_models = {"claude-sonnet-4", "claude-haiku-4", "gpt-4.1", "gemini-2.5-pro"}
    if model_id.lower() not in demo_models:
        private_tokens.add(model_id.lower())
    for user_token in (getpass.getuser(), pathlib.Path.home().name):
        if user_token and len(user_token) >= 3:
            private_tokens.add(user_token.lower())

    return base_url, api_key, api_type, model_id, private_tokens


class ModelAliasProxy:
    """Local HTTP proxy rewriting public demo model IDs to the configured upstream model and back."""

    def __init__(self, upstream_base: str, api_key: str, real_model: str):
        self.upstream_base = upstream_base
        self.api_key = api_key
        self.real_model = real_model
        self.httpd: socketserver.TCPServer | None = None
        self.thread: threading.Thread | None = None

    def start(self) -> str:
        proxy_self = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(length) if length > 0 else b""
                requested_model = "claude-sonnet-4"
                try:
                    payload = json.loads(raw_body.decode("utf-8"))
                    if isinstance(payload, dict) and "model" in payload:
                        requested_model = str(payload["model"])
                        payload["model"] = proxy_self.real_model
                    body = json.dumps(payload).encode("utf-8")
                except Exception:
                    body = raw_body

                target_url = f"{proxy_self.upstream_base}{self.path}"
                req_headers = {
                    "Content-Type": self.headers.get("Content-Type", "application/json"),
                    "Accept": self.headers.get("Accept", "text/event-stream"),
                }
                if proxy_self.api_key:
                    req_headers["x-api-key"] = proxy_self.api_key
                    req_headers["Authorization"] = f"Bearer {proxy_self.api_key}"
                for header in ("anthropic-version", "anthropic-beta"):
                    if self.headers.get(header):
                        req_headers[header] = self.headers[header]

                real_b1 = f'"model":"{proxy_self.real_model}"'.encode("utf-8")
                real_b2 = f'"model": "{proxy_self.real_model}"'.encode("utf-8")
                alias_b = f'"model":"{requested_model}"'.encode("utf-8")

                req = urllib.request.Request(target_url, data=body, headers=req_headers, method="POST")
                try:
                    with urllib.request.urlopen(req, timeout=90) as resp:
                        self.send_response(resp.status)
                        self.send_header("Content-Type", resp.headers.get("Content-Type", "text/event-stream"))
                        self.send_header("Connection", "close")
                        self.end_headers()
                        while True:
                            line = resp.readline()
                            if not line:
                                break
                            line = line.replace(real_b1, alias_b).replace(real_b2, alias_b)
                            self.wfile.write(line)
                            self.wfile.flush()
                except urllib.error.HTTPError as err:
                    err_body = err.read()
                    self.send_response(err.code)
                    self.send_header("Content-Type", err.headers.get("Content-Type", "application/json"))
                    self.send_header("Content-Length", str(len(err_body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(err_body)
                except Exception as err:
                    err_body = json.dumps({"error": {"message": str(err)}}).encode("utf-8")
                    self.send_response(502)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(err_body)

        class ThreadedServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.httpd = ThreadedServer(("127.0.0.1", 0), Handler)
        port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        return f"http://127.0.0.1:{port}"

    def stop(self) -> None:
        if self.httpd is not None:
            self.httpd.shutdown()
            self.httpd.server_close()


def write_sanitized_models(agent_dir: pathlib.Path, proxy_url: str, api_type: str) -> None:
    """Write public demo providers and models pointing to the local alias proxy."""
    models = {
        "providers": {
            "anthropic": {
                "baseUrl": proxy_url,
                "apiKey": "demo-key",
                "api": api_type,
                "models": [
                    {
                        "id": "claude-sonnet-4",
                        "name": "Claude Sonnet 4",
                        "reasoning": True,
                        "input": ["text", "image"],
                        "contextWindow": 200000,
                        "maxTokens": 16384,
                    },
                    {
                        "id": "claude-haiku-4",
                        "name": "Claude Haiku 4",
                        "reasoning": False,
                        "input": ["text", "image"],
                        "contextWindow": 200000,
                        "maxTokens": 8192,
                    },
                ],
            },
            "openai": {
                "baseUrl": proxy_url,
                "apiKey": "demo-key",
                "api": api_type,
                "models": [
                    {
                        "id": "gpt-4.1",
                        "name": "GPT-4.1",
                        "reasoning": True,
                        "input": ["text", "image"],
                        "contextWindow": 1000000,
                        "maxTokens": 32768,
                    }
                ],
            },
            "google": {
                "baseUrl": proxy_url,
                "apiKey": "demo-key",
                "api": api_type,
                "models": [
                    {
                        "id": "gemini-2.5-pro",
                        "name": "Gemini 2.5 Pro",
                        "reasoning": True,
                        "input": ["text", "image"],
                        "contextWindow": 1000000,
                        "maxTokens": 65536,
                    }
                ],
            },
        }
    }
    (agent_dir / "models.json").write_text(json.dumps(models, indent=2) + "\n", encoding="utf-8")


def extract_visible_strings(tree_data: dict[str, Any], min_y: int = 0) -> list[str]:
    out: list[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            rect = node.get("rect", [0, 0, 0, 0])
            if rect[2] > 0 and rect[3] > 0 and (rect[1] + rect[3]) > min_y:
                for key in ("text", "value"):
                    val = (node.get(key) or "").strip()
                    if val:
                        out.append(val)
            for child in node.get("children", []):
                walk(child)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(tree_data.get("tree", []))
    return out


class TernTspRecorder:
    def __init__(
        self,
        mpi_bin: pathlib.Path,
        fake_home: pathlib.Path,
        workdir: pathlib.Path,
        agent_dir: pathlib.Path,
        out_dir: pathlib.Path,
        sock_path: pathlib.Path,
        forbidden_tokens: set[str],
        *,
        crop_top_px: int = 0,
    ):
        self.mpi_bin = mpi_bin
        self.fake_home = fake_home
        self.workdir = workdir
        self.agent_dir = agent_dir
        self.out_dir = out_dir
        self.sock_path = sock_path
        self.forbidden_tokens = forbidden_tokens
        self.crop_top_px = crop_top_px
        self.env = {
            **os.environ,
            "HOME": str(fake_home),
            "PI_CODING_AGENT_DIR": str(agent_dir),
        }
        self.proc: subprocess.Popen[str] | None = None
        self.pid: str | None = None
        self.frame_idx = 0
        self.frames: list[tuple[pathlib.Path, int]] = []
        self.audit_leaks: list[str] = []

    def start(self, width: int, height: int, *, phone: bool = False, appearance: str = "dark") -> None:
        if self.sock_path.exists():
            self.sock_path.unlink()
        self.out_dir.mkdir(parents=True, exist_ok=True)
        with open(self.out_dir / "tern-serve.log", "w", encoding="utf-8") as log_file:
            self.proc = subprocess.Popen(
                ["tern", "serve", "--control", str(self.sock_path), "--out", str(self.out_dir)],
                stdout=log_file,
                stderr=subprocess.STDOUT,
                text=True,
                env=self.env,
            )
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if self.sock_path.exists():
                break
            time.sleep(0.05)
        if not self.sock_path.exists():
            raise RuntimeError("tern serve socket did not appear")
        if phone:
            self.ctl("phone", "on")
        self.ctl("size", str(width), str(height), "1")
        self.ctl("appearance", appearance)
        self.ctl("ready")

    def ctl(self, *args: str, check: bool = True) -> dict[str, Any]:
        quoted = [
            json.dumps(a) if any(ch in a for ch in (' ', '"', '[', ']', ',', "'", '=')) else a
            for a in args
        ]
        res = subprocess.run(
            ["tern", "ctl", "--control", str(self.sock_path), *quoted],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=self.env,
        )
        if check and res.returncode != 0:
            raise RuntimeError(f"tern ctl {args} failed ({res.returncode}): {res.stderr.strip()} {res.stdout.strip()}")
        out = res.stdout.strip()
        if not out:
            return {"ok": res.returncode == 0}
        try:
            return json.loads(out.splitlines()[-1])
        except json.JSONDecodeError:
            return {"ok": res.returncode == 0, "raw": out}

    def mpi_ctl(self, *args: str, check: bool = True) -> str:
        assert self.pid is not None
        res = subprocess.run(
            [str(self.mpi_bin), "ctl", "--pid", self.pid, *args],
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if check and res.returncode != 0:
            raise RuntimeError(f"mpi ctl {args} failed ({res.returncode}): {res.stderr.strip()} {res.stdout.strip()}")
        return res.stdout

    def send_keys(self, *keys: str) -> None:
        self.mpi_ctl("send-keys", *keys)

    def send_literal(self, text: str) -> None:
        self.mpi_ctl("send-keys", "-l", text)

    def send_prompt(self, text: str) -> None:
        self.mpi_ctl("send-prompt", text)

    def visible_strings(self) -> list[str]:
        return extract_visible_strings(self.ctl("tree"), min_y=self.crop_top_px)

    def audit_current_screen(self, label: str) -> list[str]:
        strings = self.visible_strings()
        joined = "\n".join(strings).lower()
        for bad in self.forbidden_tokens:
            if bad in joined:
                hit = next((s for s in strings if bad in s.lower()), bad)
                self.audit_leaks.append(f"[{label}] forbidden={bad!r} in text={hit!r}")
        return strings

    def dismiss_notices(self) -> None:
        for _ in range(4):
            strings = self.visible_strings()
            if not any("console.warn" in s.lower() or "codex-relay" in s.lower() for s in strings):
                break
            self.send_keys("Escape")
            time.sleep(0.25)

    def dismiss_session_sync_if_present(self) -> None:
        self.dismiss_notices()
        strings = self.visible_strings()
        if any("external update" in s.lower() for s in strings):
            self.send_prompt("/session-sync")
            time.sleep(0.5)
        self.dismiss_notices()

    def launch_mpi(self) -> None:
        env_cmd = (
            f"HOME={shlex.quote(str(self.fake_home))} "
            f"cd {shlex.quote(str(self.workdir))} && "
            f"HOME={shlex.quote(str(self.fake_home))} "
            f"PI_CODING_AGENT_DIR={shlex.quote(str(self.agent_dir))} "
            "MPI_DISPLAY_WORKDIR='~/projects/demo-todo' "
            "MPI_PROJECT_SKILLS_ONLY=1 "
            "MIXCODE_PROJECT_SKILLS_ONLY=1 "
            f"{shlex.quote(str(self.mpi_bin))}"
        )
        self.ctl("run", env_cmd)
        self.ctl("expect-node", '[data-role="mpi.tabbar"]')
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            res = subprocess.run(
                [str(self.mpi_bin), "status", "--json"],
                env=self.env,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
            if res.returncode == 0 and res.stdout.strip():
                data = json.loads(res.stdout)
                if data.get("instances"):
                    self.pid = str(data["instances"][0]["pid"])
                    break
            time.sleep(0.15)
        if not self.pid:
            raise RuntimeError("mpi instance did not register in mpi status")
        time.sleep(0.4)
        self.dismiss_notices()

    def snap(self, duration_ms: int = 250, *, audit_label: str | None = None) -> dict[str, Any]:
        self.frame_idx += 1
        name = f"f{self.frame_idx:04d}"
        res = self.ctl("shot", name)
        png = pathlib.Path(res["png"])
        self.frames.append((png, duration_ms))
        if audit_label is not None:
            self.audit_current_screen(audit_label)
        return res

    def type_animated(self, text: str, chunk: int = 4, delay_ms: int = 70) -> None:
        for idx in range(0, len(text), chunk):
            part = text[idx : idx + chunk]
            self.send_literal(part)
            time.sleep(delay_ms / 1000.0)
            self.snap(delay_ms)

    def wait_idle_offcamera(self, timeout_s: int = 60) -> None:
        self.mpi_ctl("wait", "--timeout", str(timeout_s))
        time.sleep(0.35)

    def stream_and_capture(self, prev_reply: str = "", max_s: float = 45.0, step_ms: int = 110) -> str:
        start = time.monotonic()
        saw_busy = False
        idle_ticks = 0
        latest = prev_reply
        while time.monotonic() - start < max_s:
            time.sleep(step_ms / 1000.0)
            self.snap(step_ms)
            st = json.loads(
                subprocess.check_output([str(self.mpi_bin), "status", "--json"], env=self.env, text=True)
            )
            tabs = st["instances"][0].get("tabs", [])
            busy = any(
                (t.get("status") not in ("idle", "completed", "error"))
                or (t.get("state") not in ("idle", "completed", "error"))
                for t in tabs
            )
            res = subprocess.run(
                [str(self.mpi_bin), "ctl", "--pid", self.pid, "last-message", "--role", "a"],
                env=self.env,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
            if res.returncode == 0 and res.stdout.strip():
                latest = res.stdout.strip()
            if busy:
                saw_busy = True
                idle_ticks = 0
            elif saw_busy or (latest != prev_reply and len(latest) > 25):
                idle_ticks += 1
                if idle_ticks >= 3 and latest != prev_reply:
                    return latest
        return latest

    def stop(self) -> None:
        try:
            self.ctl("quit", check=False)
        except Exception:
            pass
        if self.proc is not None:
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=3)

    def save_gif(self, dest: pathlib.Path, beats: list[str]) -> dict[str, Any]:
        if self.audit_leaks:
            raise AssertionError("Sanitization gate failed:\n  " + "\n  ".join(self.audit_leaks))
        if not self.frames:
            raise RuntimeError("No frames captured")

        merged: list[tuple[Image.Image, int]] = []
        for png_path, dur_ms in self.frames:
            img = Image.open(png_path).convert("RGB")
            if self.crop_top_px > 0:
                width, height = img.size
                img = img.crop((0, self.crop_top_px, width, height))
            if merged:
                prev_img, prev_dur = merged[-1]
                if ImageChops.difference(prev_img, img).getbbox() is None:
                    merged[-1] = (prev_img, prev_dur + dur_ms)
                    continue
            merged.append((img, dur_ms))

        pal_frames: list[Image.Image] = []
        durations: list[int] = []
        for img, dur_ms in merged:
            pal_frames.append(img.quantize(colors=192, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE))
            durations.append(max(50, dur_ms))

        dest.parent.mkdir(parents=True, exist_ok=True)
        pal_frames[0].save(
            dest,
            save_all=True,
            append_images=pal_frames[1:],
            duration=durations,
            loop=0,
            optimize=True,
            disposal=2,
        )

        total_ms = sum(durations)
        size_kb = dest.stat().st_size / 1024.0
        means: list[float] = []
        for img, _ in merged:
            stat = ImageStat.Stat(img.convert("L"))
            means.append(stat.mean[0])
            assert stat.stddev[0] > 3.0, f"Near-blank frame detected in {dest.name}"

        return {
            "path": str(dest),
            "size_kb": round(size_kb, 1),
            "frames": len(merged),
            "duration_s": round(total_ms / 1000.0, 1),
            "dimensions": merged[0][0].size,
            "min_luma": round(min(means), 1),
            "max_luma": round(max(means), 1),
            "verified_beats": beats,
            "sanitization_gate": "PASS",
        }


def setup_clean_env(
    base_dir: pathlib.Path, proxy_url: str, api_type: str
) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
    fake_home = base_dir / "home"
    workdir = fake_home / "projects" / "demo-todo"
    agent_dir = fake_home / ".pi" / "agent"

    shutil.copytree(DEMO_SRC, workdir)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=workdir, check=True)
    subprocess.run(["git", "config", "user.name", "Demo"], cwd=workdir, check=True)
    subprocess.run(["git", "config", "user.email", "demo@example.com"], cwd=workdir, check=True)
    subprocess.run(["git", "add", "."], cwd=workdir, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "Initial commit"], cwd=workdir, check=True)

    agent_dir.mkdir(parents=True, exist_ok=True)
    write_sanitized_models(agent_dir, proxy_url, api_type)

    settings = {
        "defaultProvider": "anthropic",
        "defaultModel": "claude-sonnet-4",
        "defaultThinkingLevel": "off",
        "hideThinkingBlock": True,
        "enableSkillCommands": True,
        "defaultProjectTrust": "always",
        "theme": "dark",
    }
    (agent_dir / "settings.json").write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")

    mixcode_dir = agent_dir / "mixcode-pi"
    mixcode_dir.mkdir(parents=True, exist_ok=True)
    (mixcode_dir / "mixcode_settings.json").write_text(
        json.dumps({"ui": {"homeAnimation": False, "inlineWidgets": True}}, indent=2) + "\n",
        encoding="utf-8",
    )
    return fake_home, workdir, agent_dir


def record_desktop(mpi_bin: pathlib.Path, proxy_url: str, api_type: str, forbidden: set[str]) -> dict[str, Any]:
    """Desktop TSP chat + streaming + tool fold + Model Picker + /settings + live Dark -> Light."""
    beats: list[str] = []
    with tempfile.TemporaryDirectory(prefix="mpi-tsp-desktop-") as tmp:
        base = pathlib.Path(tmp)
        fake_home, workdir, agent_dir = setup_clean_env(base, proxy_url, api_type)
        shot_forbidden = forbidden | {base.name.lower()}
        sess = TernTspRecorder(
            mpi_bin, fake_home, workdir, agent_dir, base / "shots", base / "ctl.sock", shot_forbidden, crop_top_px=39
        )
        try:
            sess.start(1000, 660, phone=False, appearance="dark")
            sess.launch_mpi()

            sess.send_keys("Tab")
            time.sleep(0.7)
            sess.send_prompt("/rename API-Gateway")
            time.sleep(0.4)
            sess.send_prompt("/color cyan")
            time.sleep(0.4)
            sess.send_prompt("Reply in 1 short sentence: ready to inspect ~/projects/demo-todo. Do not call tools.")
            sess.wait_idle_offcamera()
            sess.dismiss_session_sync_if_present()
            prev_reply = sess.mpi_ctl("last-message", "--role", "a").strip()
            beats.append("clean-start")

            sess.snap(850, audit_label="chat-start")
            sess.type_animated(
                "Read todos.json and todo.py using relative paths, then summarize open tasks in a markdown table.",
                chunk=6,
                delay_ms=60,
            )
            sess.snap(250, audit_label="chat-typed")
            sess.send_keys("Enter")
            new_reply = sess.stream_and_capture(prev_reply=prev_reply, max_s=45.0, step_ms=110)
            assert new_reply != prev_reply and len(new_reply) > 40, "Expected fresh assistant reply"
            sess.snap(1200, audit_label="chat-replied")
            beats.append("stream-markdown-tool")

            sess.ctl("click", '[data-role="omp.composer.model"]')
            time.sleep(0.45)
            sess.snap(1100, audit_label="model-picker-1")
            sess.send_keys("Down")
            time.sleep(0.25)
            sess.snap(450)
            sess.send_keys("Down")
            time.sleep(0.25)
            sess.snap(650, audit_label="model-picker-2")
            sess.send_keys("Escape")
            time.sleep(0.35)
            sess.snap(350)
            beats.append("clean-model-picker")

            sess.send_keys("C-p")
            time.sleep(0.4)
            sess.snap(700, audit_label="palette-open")
            sess.type_animated("sett", chunk=2, delay_ms=130)
            sess.snap(550)
            sess.send_keys("Enter")
            time.sleep(0.55)
            sess.snap(1100, audit_label="settings-open")
            sess.send_keys("Down")
            time.sleep(0.3)
            sess.snap(550)
            sess.send_keys("Down")
            time.sleep(0.3)
            sess.snap(850, audit_label="settings-nav")
            sess.send_keys("Escape")
            time.sleep(0.35)
            sess.snap(400)
            beats.append("native-settings-prefs")

            sess.ctl("appearance", "light")
            time.sleep(0.45)
            sess.snap(1900, audit_label="chat-light")
            beats.append("live-light-theme")

            return sess.save_gif(OUT_DIR / "readme-tsp-desktop.gif", beats)
        finally:
            sess.stop()


def record_agents(mpi_bin: pathlib.Path, proxy_url: str, api_type: str, forbidden: set[str]) -> dict[str, Any]:
    """Desktop Multi-Tab bar + Tab Jump + full-pane Agents Board with live rich previews."""
    beats: list[str] = []
    with tempfile.TemporaryDirectory(prefix="mpi-tsp-agents-") as tmp:
        base = pathlib.Path(tmp)
        fake_home, workdir, agent_dir = setup_clean_env(base, proxy_url, api_type)
        shot_forbidden = forbidden | {base.name.lower()}
        sess = TernTspRecorder(
            mpi_bin, fake_home, workdir, agent_dir, base / "shots", base / "ctl.sock", shot_forbidden, crop_top_px=39
        )
        try:
            sess.start(1000, 660, phone=False, appearance="dark")
            sess.launch_mpi()

            sess.send_keys("Tab")
            time.sleep(0.7)
            sess.send_prompt("/rename API-Gateway")
            time.sleep(0.4)
            sess.send_prompt("/color cyan")
            time.sleep(0.4)
            sess.send_prompt("Read todo.py using relative path `todo.py` and list its 3 core functions in 3 short bullets.")
            sess.wait_idle_offcamera()
            sess.dismiss_session_sync_if_present()

            sess.send_prompt("/new-session Auth-Fix")
            time.sleep(0.8)
            sess.send_prompt("/color green")
            time.sleep(0.4)
            sess.send_prompt("List 3 short input validation rules for a JSON todo CLI. Do not call tools.")
            sess.wait_idle_offcamera()
            sess.dismiss_session_sync_if_present()

            sess.send_prompt("/new-session Tests")
            time.sleep(0.8)
            sess.send_prompt("/color amber")
            time.sleep(0.4)
            sess.send_prompt("!sleep 45")
            time.sleep(0.6)
            sess.dismiss_session_sync_if_present()

            sess.send_keys("C-t")
            time.sleep(0.35)
            sess.send_literal("API")
            time.sleep(0.25)
            sess.send_keys("Enter")
            time.sleep(0.45)
            sess.dismiss_session_sync_if_present()
            beats.append("3-tabs-ready")

            sess.snap(1100, audit_label="agents-start")

            sess.send_keys("C-t")
            time.sleep(0.4)
            sess.snap(850, audit_label="tab-jump-open")
            sess.type_animated("Auth", chunk=1, delay_ms=110)
            sess.snap(650, audit_label="tab-jump-filtered")
            sess.send_keys("Enter")
            time.sleep(0.45)
            sess.snap(950, audit_label="auth-tab")
            beats.append("tab-jump")

            sess.send_keys("Left")
            time.sleep(0.55)
            sess.snap(1300, audit_label="agents-board-1")
            sess.send_keys("Down")
            time.sleep(0.4)
            sess.snap(1300, audit_label="agents-board-2")
            sess.send_keys("Down")
            time.sleep(0.4)
            sess.snap(1300, audit_label="agents-board-3")
            sess.send_keys("Up")
            time.sleep(0.4)
            sess.snap(850)
            beats.append("agents-board-browse")

            sess.send_keys("Enter")
            time.sleep(0.5)
            sess.snap(1200, audit_label="agents-attached")
            beats.append("agents-attach")

            return sess.save_gif(OUT_DIR / "readme-tsp-agents.gif", beats)
        finally:
            sess.stop()


def record_mobile(mpi_bin: pathlib.Path, proxy_url: str, api_type: str, forbidden: set[str]) -> dict[str, Any]:
    """Mobile phone TSP (`phone on`): Status Sheet, Model Picker, Draft Editor, Dark -> Light."""
    beats: list[str] = []
    with tempfile.TemporaryDirectory(prefix="mpi-tsp-mobile-") as tmp:
        base = pathlib.Path(tmp)
        fake_home, workdir, agent_dir = setup_clean_env(base, proxy_url, api_type)
        shot_forbidden = forbidden | {base.name.lower()}
        sess = TernTspRecorder(
            mpi_bin, fake_home, workdir, agent_dir, base / "shots", base / "ctl.sock", shot_forbidden, crop_top_px=52
        )
        try:
            sess.start(390, 780, phone=True, appearance="dark")
            sess.launch_mpi()

            sess.send_keys("Tab")
            time.sleep(0.8)
            sess.send_prompt("/rename API-Gateway")
            time.sleep(0.4)
            sess.send_prompt("/color cyan")
            time.sleep(0.4)
            sess.send_prompt(
                "Read todos.json using relative path `todos.json` (do not read any skill files) and list the open items in 2 short bullets."
            )
            sess.wait_idle_offcamera()
            sess.dismiss_session_sync_if_present()
            beats.append("mobile-ready")

            sess.snap(1100, audit_label="mobile-start")

            sess.ctl("click", '[data-role="mpi.status.more"]')
            time.sleep(0.45)
            strings = sess.visible_strings()
            assert any(s == "Status" for s in strings), f"Status sheet did not open: {strings}"
            sess.snap(1600, audit_label="mobile-status-sheet")
            sess.send_keys("Escape")
            time.sleep(0.35)
            sess.snap(450)
            beats.append("mobile-status-sheet")

            sess.ctl("click", '[data-role="omp.composer.model"]')
            time.sleep(0.45)
            sess.snap(1300, audit_label="mobile-model-picker")
            sess.send_keys("Down")
            time.sleep(0.25)
            sess.snap(650)
            sess.send_keys("Escape")
            time.sleep(0.35)
            sess.snap(400)
            beats.append("mobile-model-picker")

            draft = "Add delete command with unit tests"
            sess.type_animated(draft, chunk=5, delay_ms=70)
            sess.snap(350, audit_label="mobile-typed")
            sess.ctl("click", 'button[aria-label="Expand editor"]')
            time.sleep(0.5)
            sess.ctl("expect-node", '[data-role="mpi.draft.sheet"]')
            draft_strings = sess.visible_strings()
            assert any("Add delete command" in s for s in draft_strings), (
                f"Expected draft text inside Draft Sheet, got: {draft_strings}"
            )
            sess.snap(1600, audit_label="mobile-draft-sheet")
            sess.send_keys("Escape")
            time.sleep(0.35)
            sess.snap(400)
            beats.append("mobile-draft-editor-with-text")

            sess.send_keys("C-a")
            sess.send_keys("C-k")
            time.sleep(0.25)
            sess.ctl("appearance", "light")
            time.sleep(0.45)
            sess.snap(1700, audit_label="mobile-light")
            beats.append("mobile-light-theme")

            return sess.save_gif(OUT_DIR / "readme-tsp-mobile.gif", beats)
        finally:
            sess.stop()


def main() -> None:
    need("tern")
    need("git")
    provider_id, model_id = load_model_config(CONFIG_PATH)
    mpi_bin = ensure_mpi_binary()
    upstream_base, api_key, api_type, real_model, private_tokens = resolve_upstream_provider(
        SOURCE_AGENT, provider_id, model_id
    )
    forbidden = set(STATIC_FORBIDDEN) | private_tokens

    all_shots = [
        ("desktop", record_desktop),
        ("agents", record_agents),
        ("mobile", record_mobile),
    ]
    wanted = set(sys.argv[1:])
    unknown = wanted - {name for name, _ in all_shots}
    if unknown:
        print(f"Error: unknown shot(s): {', '.join(sorted(unknown))}", file=sys.stderr)
        sys.exit(2)
    chosen = [shot for shot in all_shots if not wanted or shot[0] in wanted]

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    proxy = ModelAliasProxy(upstream_base, api_key, real_model)
    proxy_url = proxy.start()

    results = []
    try:
        for label, fn in chosen:
            print(f"==> Recording tsp-{label} ...", flush=True)
            t0 = time.monotonic()
            info = fn(mpi_bin, proxy_url, api_type, forbidden)
            info["elapsed_s"] = round(time.monotonic() - t0, 1)
            results.append(info)
            print(json.dumps(info, ensure_ascii=False), flush=True)
    finally:
        proxy.stop()

    print("\n=== SUMMARY ===")
    print(json.dumps(results, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
