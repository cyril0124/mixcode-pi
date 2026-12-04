/**
 * Editor flag parsing, editor resolution, and external editor launch for
 * read-only inspection reports.
 *
 * Resolution order: `externalEditor` setting, `$VISUAL`, `$EDITOR`, then
 * `nvim` and `vim`. A configured or env-specified editor that fails the
 * `--version` probe is not replaced by `nvim`/`vim`, so an explicit preference
 * wins over fallback.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const PROBE_TIMEOUT_MS = 1_000;
const FALLBACK_EDITORS = ["nvim", "vim"] as const;

/** Editor request parsed from an inspection command's arguments. */
export interface EditorFlagRequest {
  /** Explicit editor command; empty means "resolve the configured one". */
  editor?: string;
  /** True when the command asked to skip the editor and render in-app. */
  editorDisabled: boolean;
}

export type ExternalEditorResult = { ok: true } | { ok: false; error: string };

/**
 * Parse `--editor[=<cmd>]` arguments.
 *
 * `--editor` alone forces the configured editor, `--editor=<cmd>` runs that
 * command, and `--editor=false` renders the report in-app. Unrecognized tokens
 * are ignored here; use `parseStrictEditorFlag` to reject them.
 */
export function parseEditorFlag(args: string): EditorFlagRequest {
  let editor: string | undefined;
  let editorDisabled = false;
  for (const part of args.trim().split(/\s+/).filter(Boolean)) {
    if (part === "--editor") {
      editor = "";
      editorDisabled = false;
    } else if (part.startsWith("--editor=")) {
      const value = part.slice("--editor=".length);
      editorDisabled = value === "false";
      editor = editorDisabled ? undefined : value;
    }
  }
  return { editor, editorDisabled };
}

/** Strict variant that rejects non-`--editor` tokens for commands without positional args. */
export function parseStrictEditorFlag(args: string): EditorFlagRequest | undefined {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  for (const part of tokens) {
    if (part !== "--editor" && !part.startsWith("--editor=")) {
      return undefined;
    }
  }
  return parseEditorFlag(args);
}

/** Editor to open read-only command output in, or undefined when none answers the probe. */
export function resolveOutputEditor(
  configured: string | undefined,
  probe: (editor: string) => boolean = isEditorAvailable,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const editor = (configured?.trim() || env.VISUAL || env.EDITOR)?.trim();
  if (editor) return probe(editor) ? editor : undefined;
  return FALLBACK_EDITORS.find(probe);
}

/** Whether `editor --version` exits 0 within a second. */
export function isEditorAvailable(editor: string): boolean {
  const [command, ...args] = editor.split(" ").filter(Boolean);
  if (!command) return false;
  const probe = spawnSync(command, [...args, "--version"], {
    stdio: "ignore",
    timeout: PROBE_TIMEOUT_MS,
    killSignal: "SIGTERM",
  });
  return probe.error === undefined && probe.status === 0;
}

/**
 * Write `content` verbatim to a temporary file, suspend the TUI, launch
 * `editorCmd`, and restore the TUI afterwards.
 */
export function openInExternalEditor(
  ctx: Pick<ExtensionCommandContext, "ui">,
  editorCmd: string,
  content: string,
  filename: string,
): Promise<ExternalEditorResult> {
  return ctx.ui.custom<ExternalEditorResult>((tui, _theme, _keybindings, done) => {
    const t = tui as unknown as {
      stop: () => void;
      start: () => void;
      requestRender: (force?: boolean) => void;
    };
    t.stop();
    let directory: string | undefined;
    let resumed = false;
    const resume = (result: ExternalEditorResult) => {
      if (resumed) return;
      resumed = true;
      if (directory) {
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of temp file.
        }
      }
      t.start();
      t.requestRender(true);
      done(result);
    };
    void (async () => {
      try {
        const [cmd, ...cmdArgs] = editorCmd.split(" ").filter(Boolean);
        if (!cmd) throw new Error("External editor command is empty");
        directory = mkdtempSync(join(tmpdir(), "mpi-system-inspect-"));
        const filePath = join(directory, filename);
        writeFileSync(filePath, content, "utf-8");
        const exit = await new Promise<number | NodeJS.Signals | null>((resolve) => {
          const child = spawn(cmd, [...cmdArgs, filePath], {
            stdio: "inherit",
            shell: process.platform === "win32",
          });
          child.once("error", () => resolve(null));
          child.once("close", (code, signal) => resolve(code ?? signal));
        });
        if (exit === null) {
          throw new Error(`Failed to launch external editor: ${editorCmd}`);
        }
        if (exit !== 0) {
          const reason = typeof exit === "number" ? `code ${exit}` : exit;
          throw new Error(`External editor exited with ${reason}`);
        }
        resume({ ok: true });
      } catch (error) {
        resume({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return { render: () => [], invalidate: () => {}, handleInput: () => {} };
  });
}
