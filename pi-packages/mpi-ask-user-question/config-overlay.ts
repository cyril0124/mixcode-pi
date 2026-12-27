import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AskUserQuestionConfig, TimeoutFallbackMode } from "./config.js";
import type { ThemeLike } from "./dialog.js";
import type { TspEvent, TspNode, TspRenderContext } from "./types.js";

const OV_ID = "mpi.ask.cfg";
const CLOSE_ID = `${OV_ID}.close`;
const TIMEOUT_INPUT_ID = `${OV_ID}.timeout-input`;
const FALLBACK_SWITCH_ID = `${OV_ID}.fallback`;
const FOOT_ID = `${OV_ID}.foot`;
const PRESET_PREFIX = `${OV_ID}.preset.`;

const TIMEOUT_PRESETS = [0, 30, 60, 120, 300] as const;
const ROW_COUNT = 2;

export interface AskUserQuestionConfigOverlayOptions {
  readonly theme: ThemeLike;
  readonly requestRender: () => void;
  readonly done: () => void;
  readonly configPath: string;
  readonly initial: AskUserQuestionConfig;
  readonly persist: (
    config: AskUserQuestionConfig,
  ) =>
    | { readonly ok: true; readonly config: AskUserQuestionConfig }
    | { readonly ok: false; readonly error: string };
  readonly onError: (message: string) => void;
}

function padLine(text: string, width: number): string {
  const singleLine = text.replace(/[\r\n]+/g, " ");
  const clipped =
    visibleWidth(singleLine) <= width ? singleLine : truncateToWidth(singleLine, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function formatTimeoutValue(seconds: number): string {
  if (seconds <= 0) return "off (0s)";
  if (seconds % 60 === 0) return `${seconds}s (${seconds / 60}m)`;
  return `${seconds}s`;
}

function nextPresetTimeout(current: number): number {
  const idx = TIMEOUT_PRESETS.indexOf(current as (typeof TIMEOUT_PRESETS)[number]);
  if (idx >= 0) return TIMEOUT_PRESETS[(idx + 1) % TIMEOUT_PRESETS.length]!;
  for (const preset of TIMEOUT_PRESETS) {
    if (preset > current) return preset;
  }
  return TIMEOUT_PRESETS[0]!;
}

/**
 * Dual-skin configuration overlay for `mpi-ask-user-question` (TUI + Tern TSP).
 * Row 0: Timeout seconds (`0` disables; presets or direct digit entry).
 * Row 1: Fallback when no `(Recommended)` option exists (`cancel` | `first`).
 */
export class AskUserQuestionConfigOverlay {
  private readonly theme: ThemeLike;
  private readonly requestRender: () => void;
  private readonly done: () => void;
  private readonly configPath: string;
  private readonly persistFn: AskUserQuestionConfigOverlayOptions["persist"];
  private readonly onError: (message: string) => void;

  private draft: AskUserQuestionConfig;
  private selectedRow = 0;
  private editingTimeout = false;
  private timeoutBuffer: string;
  private timeoutCursor: number;
  private statusMessage: string | undefined;
  private statusTone: "info" | "error" = "info";

  constructor(options: AskUserQuestionConfigOverlayOptions) {
    this.theme = options.theme;
    this.requestRender = options.requestRender;
    this.done = options.done;
    this.configPath = options.configPath;
    this.persistFn = options.persist;
    this.onError = options.onError;
    this.draft = { ...options.initial };
    this.timeoutBuffer = String(options.initial.timeoutSeconds);
    this.timeoutCursor = this.timeoutBuffer.length;
  }

  private save(next: AskUserQuestionConfig): boolean {
    const res = this.persistFn(next);
    if (!res.ok) {
      this.statusMessage = res.error;
      this.statusTone = "error";
      this.onError(res.error);
      this.requestRender();
      return false;
    }
    this.draft = { ...res.config };
    this.timeoutBuffer = String(this.draft.timeoutSeconds);
    this.timeoutCursor = this.timeoutBuffer.length;
    this.statusMessage = `Saved to ${this.configPath}`;
    this.statusTone = "info";
    this.requestRender();
    return true;
  }

  private commitTimeoutBuffer(): boolean {
    const raw = this.timeoutBuffer.trim();
    if (!/^\d+$/.test(raw)) {
      const msg = "timeoutSeconds must be an integer >= 0";
      this.statusMessage = msg;
      this.statusTone = "error";
      this.onError(msg);
      this.requestRender();
      return false;
    }
    const seconds = Number.parseInt(raw, 10);
    return this.save({ ...this.draft, timeoutSeconds: seconds });
  }

  private toggleFallback(next?: TimeoutFallbackMode): void {
    const fallback: TimeoutFallbackMode =
      next ?? (this.draft.fallback === "cancel" ? "first" : "cancel");
    this.save({ ...this.draft, fallback });
  }

  private moveSelection(delta: number): void {
    this.selectedRow = (this.selectedRow + delta + ROW_COUNT) % ROW_COUNT;
    this.requestRender();
  }

  // Tern TSP interface

  getTspFocusId(): string | null {
    return this.editingTimeout ? TIMEOUT_INPUT_ID : null;
  }

  renderTsp(context: TspRenderContext): TspNode {
    const isNarrow = context.cols < 72;
    const presetButtons: TspNode[] = TIMEOUT_PRESETS.map((seconds) => ({
      id: `${PRESET_PREFIX}${seconds}`,
      k: "button",
      p: {
        text: seconds === 0 ? "Off" : `${seconds}s`,
        size: "sm",
        variant: this.draft.timeoutSeconds === seconds ? "primary" : "quiet",
        actions: { click: "cfg-preset" },
      },
    }));

    const body: TspNode[] = [
      {
        id: `${OV_ID}.timeout-section`,
        k: "col",
        p: { gap: "xs" },
        c: [
          {
            id: `${OV_ID}.timeout-label`,
            k: "text",
            p: {
              text: `Auto-answer timeout: ${formatTimeoutValue(this.draft.timeoutSeconds)}`,
              role: "mpi.dlg.option.label",
            },
          },
          {
            id: `${OV_ID}.timeout-desc`,
            k: "text",
            p: {
              text: "Wait N seconds with no interaction before auto-selecting recommended options. 0 disables.",
              role: "mpi.dlg.desc",
            },
          },
          {
            id: `${OV_ID}.presets`,
            k: "row",
            p: { gap: "xs", wrap: true },
            c: presetButtons,
          },
          {
            id: TIMEOUT_INPUT_ID,
            k: "input",
            p: {
              text: this.timeoutBuffer,
              cursor: this.timeoutCursor,
              placeholder: "Custom seconds (0 = off)...",
              role: "mpi.dlg.input",
            },
          },
        ],
      },
      {
        id: FALLBACK_SWITCH_ID,
        k: "switch",
        p: {
          label: "Fallback to first option when no (Recommended) tag",
          hint:
            this.draft.fallback === "first"
              ? "Currently: first (selects option 1 if no option is marked Recommended)"
              : "Currently: cancel (declines questionnaire if no option is marked Recommended)",
          on: this.draft.fallback === "first",
        },
      },
      {
        id: `${OV_ID}.path`,
        k: "text",
        p: { text: `Config: ${this.configPath}`, role: "mpi.dlg.desc" },
      },
    ];

    if (this.statusMessage) {
      body.push({
        id: `${OV_ID}.status`,
        k: "text",
        p: {
          text: this.statusMessage,
          tone: this.statusTone === "error" ? "error" : "success",
        },
      });
    }

    return {
      id: OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: isNarrow ? "full" : "md",
        modal: true,
        icon: "clock",
        head: "Ask User Question Settings",
        meta: this.draft.timeoutSeconds > 0 ? `${this.draft.timeoutSeconds}s` : "Off",
        end: CLOSE_ID,
        foot: FOOT_ID,
        role: "mpi.dlg.sheet",
        actions: { outside: "cfg-close" },
      },
      c: [
        {
          id: CLOSE_ID,
          k: "button",
          p: {
            icon: "x",
            size: "sm",
            variant: "quiet",
            aria: "Close settings",
            title: "Close (Esc)",
            actions: { click: "cfg-close" },
          },
        },
        ...body,
        {
          id: FOOT_ID,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            { id: `${FOOT_ID}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
            {
              id: `${OV_ID}.apply`,
              k: "button",
              p: {
                text: "Apply seconds",
                size: "sm",
                variant: "quiet",
                actions: { click: "cfg-apply-timeout" },
              },
            },
            {
              id: `${OV_ID}.done`,
              k: "button",
              p: {
                text: "Done",
                size: "sm",
                variant: "primary",
                keys: ["esc"],
                actions: { click: "cfg-close" },
              },
            },
          ],
        },
      ],
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    const id = typeof event.id === "string" ? event.id : "";

    if (id === FALLBACK_SWITCH_ID && event.ev === "change") {
      this.toggleFallback(event.value ? "first" : "cancel");
      return true;
    }

    if (id === TIMEOUT_INPUT_ID) {
      if (event.ev === "focus") {
        this.editingTimeout = true;
        this.requestRender();
        return true;
      }
      if (event.ev === "edit") {
        const from = typeof event.from === "number" ? Math.max(0, Math.floor(event.from)) : 0;
        const to = typeof event.to === "number" ? Math.max(from, Math.floor(event.to)) : from;
        const text = typeof event.text === "string" ? event.text : "";
        const clampedFrom = Math.min(from, this.timeoutBuffer.length);
        const clampedTo = Math.min(to, this.timeoutBuffer.length);
        this.timeoutBuffer =
          this.timeoutBuffer.slice(0, clampedFrom) + text + this.timeoutBuffer.slice(clampedTo);
        this.timeoutCursor =
          typeof event.cursor === "number"
            ? Math.max(0, Math.min(Math.floor(event.cursor), this.timeoutBuffer.length))
            : clampedFrom + text.length;
        this.requestRender();
        return true;
      }
      if (event.ev === "submit" || event.ev === "enter") {
        this.editingTimeout = false;
        this.commitTimeoutBuffer();
        return true;
      }
      if (event.ev === "blur") {
        this.editingTimeout = false;
        this.requestRender();
        return true;
      }
      return false;
    }

    if (event.ev === "action" && typeof event.act === "string") {
      switch (event.act) {
        case "cfg-preset": {
          if (!id.startsWith(PRESET_PREFIX)) return false;
          const seconds = Number.parseInt(id.slice(PRESET_PREFIX.length), 10);
          if (!Number.isInteger(seconds) || seconds < 0) return false;
          this.editingTimeout = false;
          this.save({ ...this.draft, timeoutSeconds: seconds });
          return true;
        }
        case "cfg-apply-timeout": {
          this.editingTimeout = false;
          this.commitTimeoutBuffer();
          return true;
        }
        case "cfg-close":
        case "close": {
          this.done();
          return true;
        }
      }
    }

    return false;
  }

  // Standard TUI interface

  invalidate(): void {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.ctrl("c"))) {
      this.done();
      return;
    }

    if (this.editingTimeout) {
      if (matchesKey(data, Key.escape)) {
        this.editingTimeout = false;
        this.timeoutBuffer = String(this.draft.timeoutSeconds);
        this.timeoutCursor = this.timeoutBuffer.length;
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        if (this.commitTimeoutBuffer()) {
          this.editingTimeout = false;
          this.requestRender();
        }
        return;
      }
      if (matchesKey(data, Key.backspace)) {
        if (this.timeoutBuffer.length > 0) {
          this.timeoutBuffer = this.timeoutBuffer.slice(0, -1);
          this.timeoutCursor = this.timeoutBuffer.length;
          this.requestRender();
        }
        return;
      }
      if (/^\d+$/.test(data)) {
        this.timeoutBuffer += data;
        this.timeoutCursor = this.timeoutBuffer.length;
        this.requestRender();
      }
      return;
    }

    if (matchesKey(data, Key.escape) || data === "q") {
      this.done();
      return;
    }
    if (matchesKey(data, Key.up) || data === "k") {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.moveSelection(1);
      return;
    }
    if (data === "g") {
      this.selectedRow = 0;
      this.requestRender();
      return;
    }
    if (data === "G") {
      this.selectedRow = ROW_COUNT - 1;
      this.requestRender();
      return;
    }
    if (this.selectedRow === 0) {
      if (data === " ") {
        this.save({ ...this.draft, timeoutSeconds: nextPresetTimeout(this.draft.timeoutSeconds) });
        return;
      }
      if (matchesKey(data, Key.enter)) {
        this.editingTimeout = true;
        this.timeoutBuffer = String(this.draft.timeoutSeconds);
        this.timeoutCursor = this.timeoutBuffer.length;
        this.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.enter) || data === " ") {
      this.toggleFallback();
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(32, width);
    const innerWidth = Math.max(24, safeWidth - 2);
    const title = " Ask User Question Settings ";
    const top = `${title}${"─".repeat(Math.max(0, innerWidth - visibleWidth(title)))}`;
    const border = (text: string) => this.theme.fg("border", text);

    const row0Selected = this.selectedRow === 0;
    const row1Selected = this.selectedRow === 1;
    const timeoutVal = this.editingTimeout
      ? `${this.timeoutBuffer}${this.theme.fg("accent", "▏")}`
      : formatTimeoutValue(this.draft.timeoutSeconds);

    const body: string[] = [
      this.theme.fg(
        "dim",
        " Changes apply immediately · Enter edit/toggle · Space cycle · q/Esc close",
      ),
      "",
      `${row0Selected ? this.theme.fg("accent", "› ") : "  "}${this.theme.bold("Timeout (seconds)".padEnd(24))} ${this.theme.fg("accent", timeoutVal)}`,
      this.theme.fg(
        "muted",
        "  Idle seconds before auto-selecting recommended answers (0 disables).",
      ),
      "",
      `${row1Selected ? this.theme.fg("accent", "› ") : "  "}${this.theme.bold("No-recommended fallback".padEnd(24))} ${this.theme.fg("accent", this.draft.fallback)}`,
      this.theme.fg(
        "muted",
        this.draft.fallback === "cancel"
          ? "  cancel: decline questionnaire when no (Recommended) option exists."
          : "  first: pick option 1 when no (Recommended) option exists.",
      ),
      "",
      this.theme.fg("dim", ` Config: ${this.configPath}`),
    ];

    if (this.statusMessage) {
      body.push(
        this.theme.fg(this.statusTone === "error" ? "error" : "success", ` ${this.statusMessage}`),
      );
    }

    return [
      `${border("╭")}${border(padLine(top, innerWidth))}${border("╮")}`,
      ...body.map((line) => `${border("│")}${padLine(line, innerWidth)}${border("│")}`),
      `${border("╰")}${border("─".repeat(innerWidth))}${border("╯")}`,
    ];
  }
}
