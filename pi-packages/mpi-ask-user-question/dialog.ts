import {
  decodePrintableKey,
  isKeyRelease,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { TimeoutFallbackMode } from "./config.js";
import { QuestionnaireStore } from "./state.js";
import {
  CUSTOM_OPTION_LABEL,
  type NormalizedQuestionnaire,
  type QuestionnaireResult,
  splitRecommendedLabel,
  type TspEvent,
  type TspNode,
  type TspRenderContext,
} from "./types.js";

const OV_ID = "mpi.ask.ov";
const OV_MIN_ID = `${OV_ID}.min`;
const HEAD_END_ID = `${OV_ID}.head-end`;
const PAUSE_TIMEOUT_ID = `${OV_ID}.pause-timeout`;
const HIDE_ID = `${OV_ID}.hide`;
const SHOW_ID = `${OV_ID}.show`;
const CLOSE_ID = `${OV_ID}.close`;
const FOOT_ID = `${OV_ID}.foot`;
const TABS_ID = `${OV_ID}.tabs`;
const TAB_PREFIX = `${OV_ID}.tab.`;
const TAB_REVIEW_ID = `${TAB_PREFIX}review`;
const OPT_PREFIX = `${OV_ID}.opt.`;
const SWITCH_PREFIX = `${OV_ID}.sw.`;
const CUSTOM_INPUT_PREFIX = `${OV_ID}.custom.`;
const NOTES_INPUT_PREFIX = `${OV_ID}.notes.`;
const GLOBAL_NOTE_ID = `${OV_ID}.global-note`;
const EDIT_TAB_PREFIX = `${OV_ID}.edit.`;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const DEFAULT_TICK_INTERVAL_MS = 1000;

export interface ThemeLike {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
}

export interface KeybindingsLike {
  matches?(data: string, action: string): boolean;
}

export interface QuestionnaireDialogOptions {
  readonly data: NormalizedQuestionnaire;
  readonly theme: ThemeLike;
  readonly keybindings?: KeybindingsLike;
  readonly requestRender: () => void;
  readonly done: (result: QuestionnaireResult) => void;
  /** Seconds to wait without user interaction before auto-selecting recommended answers. 0 disables. */
  readonly timeoutSeconds?: number;
  /** Strategy when an unanswered question has no `(Recommended)` option on timeout. */
  readonly timeoutFallback?: TimeoutFallbackMode;
  /** Countdown tick interval in milliseconds (default 1000). */
  readonly tickIntervalMs?: number;
}

function unwrapSingleMarkdownFence(preview: string): string[] {
  const raw = preview.trim().split("\n");
  const isSingleFence =
    raw.length >= 2 &&
    raw[0]!.trimStart().startsWith("```") &&
    raw[raw.length - 1]!.trim() === "```" &&
    raw.filter((line) => line.trimStart().startsWith("```")).length === 2;
  return isSingleFence ? raw.slice(1, -1) : raw;
}

function wrapPlainText(text: string, width: number): string[] {
  const safeWidth = Math.max(8, width);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.length === 0) {
      out.push("");
      continue;
    }
    let current = "";
    const pushCharWrapped = (token: string): void => {
      for (const ch of token) {
        const candidate = current + ch;
        if (visibleWidth(candidate) > safeWidth && current.length > 0) {
          out.push(current);
          current = ch;
        } else {
          current = candidate;
        }
      }
    };

    const tokens = paragraph.match(/\S+\s*|\s+/g) ?? [paragraph];
    for (const token of tokens) {
      const candidate = current + token;
      if (visibleWidth(candidate) <= safeWidth) {
        current = candidate;
        continue;
      }
      const trimmed = token.trimEnd();
      if (current.length > 0 && visibleWidth(current + trimmed) <= safeWidth) {
        out.push((current + trimmed).trimEnd());
        current = "";
        continue;
      }
      if (current.length > 0) {
        out.push(current.trimEnd());
        current = "";
      }
      if (visibleWidth(trimmed) <= safeWidth) {
        current = token.trimStart();
      } else {
        pushCharWrapped(token.trimStart());
      }
    }
    if (current.trimEnd().length > 0) out.push(current.trimEnd());
  }
  return out;
}

/**
 * Wrap custom editor text into visible lines while keeping the line containing the caret visible.
 */
function wrapEditableLines(
  text: string,
  cursor: number,
  width: number,
  maxLines: number,
  caret: string,
): string[] {
  const safeWidth = Math.max(8, width);
  const clampedCursor = Math.max(0, Math.min(cursor, text.length));
  const sentinel = "\uE000";
  const withSentinel = `${text.slice(0, clampedCursor)}${sentinel}${text.slice(clampedCursor)}`;

  const rawLines: string[] = [];
  for (const para of withSentinel.split("\n")) {
    if (para.length === 0) {
      rawLines.push("");
      continue;
    }
    let current = "";
    let currentWidth = 0;
    for (const ch of para) {
      const chWidth = ch === sentinel ? (caret ? 1 : 0) : visibleWidth(ch);
      if (currentWidth + chWidth > safeWidth && current.length > 0) {
        rawLines.push(current);
        current = ch;
        currentWidth = chWidth;
      } else {
        current += ch;
        currentWidth += chWidth;
      }
    }
    rawLines.push(current);
  }

  let cursorLine = rawLines.findIndex((line) => line.includes(sentinel));
  if (cursorLine === -1) cursorLine = Math.max(0, rawLines.length - 1);

  const windowStart = Math.max(
    0,
    Math.min(cursorLine - maxLines + 1, Math.max(0, rawLines.length - maxLines)),
  );
  return rawLines
    .slice(windowStart, windowStart + maxLines)
    .map((line) => line.replace(sentinel, caret));
}

function padCell(content: string, width: number): string {
  const safeWidth = Math.max(1, width);
  const clipped = truncateToWidth(content, safeWidth, "…");
  const gap = Math.max(0, safeWidth - visibleWidth(clipped));
  return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

function isPrintableInput(data: string): boolean {
  if (data.length === 0) return false;
  if (data.startsWith("\x1b")) return false;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * Dual-skin interactive questionnaire dialog:
 * - Standard TUI via `render(width)` + `handleInput(data)` (rounded panel, wide 2-col preview, Vim keys, temporary hide)
 * - Native Tern TSP via `renderTsp(ctx)` + `handleTspEvent(ev)` + `getTspFocusId()`
 */
export class QuestionnaireDialogComponent {
  readonly store: QuestionnaireStore;
  private readonly theme: ThemeLike;
  private readonly keybindings?: KeybindingsLike;
  private readonly requestRender: () => void;
  private readonly done: (result: QuestionnaireResult) => void;

  private readonly timeoutSeconds: number;
  private readonly timeoutFallback: TimeoutFallbackMode;
  private remainingSeconds: number | undefined;
  private timeoutStopped = false;
  private countdownTimer: ReturnType<typeof setInterval> | undefined;

  private settled = false;
  private inBracketedPaste = false;
  private pasteBuffer = "";

  constructor(options: QuestionnaireDialogOptions) {
    this.store = new QuestionnaireStore(options.data);
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.requestRender = options.requestRender;
    this.done = options.done;
    const configuredTimeout = options.timeoutSeconds;
    this.timeoutSeconds =
      typeof configuredTimeout === "number" &&
      Number.isInteger(configuredTimeout) &&
      configuredTimeout > 0
        ? configuredTimeout
        : 0;
    this.timeoutFallback = options.timeoutFallback ?? "cancel";

    if (this.timeoutSeconds > 0) {
      this.remainingSeconds = this.timeoutSeconds;
      const tickMs =
        typeof options.tickIntervalMs === "number" && options.tickIntervalMs > 0
          ? options.tickIntervalMs
          : DEFAULT_TICK_INTERVAL_MS;
      this.countdownTimer = setInterval(() => this.onCountdownTick(), tickMs);
      this.countdownTimer.unref?.();
    }
  }

  private clearCountdownTimer(): void {
    if (this.countdownTimer !== undefined) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = undefined;
    }
  }

  /** Stop the countdown for this prompt (triggered by any user interaction or explicit pause). */
  stopTimeout(): boolean {
    if (this.timeoutStopped || this.remainingSeconds === undefined) return false;
    this.timeoutStopped = true;
    this.remainingSeconds = undefined;
    this.clearCountdownTimer();
    return true;
  }

  private onCountdownTick(): void {
    if (this.settled || this.timeoutStopped || this.remainingSeconds === undefined) {
      this.clearCountdownTimer();
      return;
    }
    this.remainingSeconds = Math.max(0, this.remainingSeconds - 1);
    if (this.remainingSeconds === 0) {
      this.clearCountdownTimer();
      this.finish(this.store.buildTimeoutResult(this.timeoutFallback, this.timeoutSeconds));
      return;
    }
    this.requestRender();
  }

  dispose(): void {
    this.clearCountdownTimer();
  }

  private finish(result: QuestionnaireResult): void {
    if (this.settled) return;
    this.settled = true;
    this.clearCountdownTimer();
    this.done(result);
  }

  private trySubmit(): void {
    const missing = this.store.missingQuestionIndexes();
    if (missing.length > 0) {
      const firstMissing = missing[0]!;
      this.store.selectTab(firstMissing);
      const q = this.store.questions[firstMissing];
      this.store.setStatus(
        `Please answer "${q?.header ?? `Q${firstMissing + 1}`}" before submitting.`,
        "warning",
      );
      this.requestRender();
      return;
    }
    this.finish(this.store.buildResult(false));
  }

  private handleTextPaste(pastedText: string): void {
    const cleaned = pastedText.replace(/\r\n?/g, "\n");
    if (cleaned.length === 0) return;

    if (this.store.inputFocus === "notes") {
      const draft = this.store.currentDraft();
      if (!draft) return;
      this.store.applyNotesEdit(draft.notesCursor, draft.notesCursor, cleaned.replace(/\n/g, " "));
      this.requestRender();
      return;
    }

    if (this.store.inputFocus === "global-note") {
      this.store.applyGlobalNoteEdit(
        this.store.globalNoteCursor,
        this.store.globalNoteCursor,
        cleaned.replace(/\n/g, " "),
      );
      this.requestRender();
      return;
    }

    if (!this.store.isOnReviewTab) {
      if (this.store.inputFocus !== "custom") {
        this.store.enterCustomReply(this.store.activeTab);
      }
      this.store.insertCustomText(cleaned, this.store.activeTab);
      this.requestRender();
    }
  }

  private matchesCustomNewLineShortcut(data: string): boolean {
    if (this.keybindings?.matches) {
      return this.keybindings.matches(data, "tui.input.newLine");
    }
    return matchesKey(data, Key.shift("enter")) || matchesKey(data, Key.ctrl("j"));
  }

  private matchesCustomUndoShortcut(data: string): boolean {
    if (this.keybindings?.matches) {
      return this.keybindings.matches(data, "tui.editor.undo") || matchesKey(data, Key.ctrl("z"));
    }
    return matchesKey(data, "ctrl+-") || matchesKey(data, Key.ctrl("z"));
  }

  // ---------------------------------------------------------------------------
  // Tern TSP duck-typed interface (`TspRenderable`)
  // ---------------------------------------------------------------------------

  getTspFocusId(): string | null {
    if (this.store.hidden) return null;
    if (this.store.inputFocus === "global-note") return GLOBAL_NOTE_ID;
    if (this.store.isOnReviewTab) return null;
    if (this.store.inputFocus === "custom") return `${CUSTOM_INPUT_PREFIX}${this.store.activeTab}`;
    if (this.store.inputFocus === "notes") return `${NOTES_INPUT_PREFIX}${this.store.activeTab}`;
    return null;
  }

  renderTsp(context: TspRenderContext): TspNode {
    const answered = this.store.answeredCount();
    const total = this.store.questions.length;
    const isNarrow = context.cols < 76;

    // Temporarily minimized non-modal peek pill: no backdrop dim so the user can scroll chat freely.
    if (this.store.hidden) {
      return this.buildTspMinimizedPill(answered, total, isNarrow);
    }

    const q = this.store.currentQuestion();
    const draft = this.store.currentDraft();
    const hasPreview = Boolean(
      q &&
        !q.multiSelect &&
        q.options.some((opt) => typeof opt.preview === "string" && opt.preview.length > 0),
    );
    const customPanelVisible = Boolean(
      q &&
        draft &&
        (draft.useCustom ||
          this.store.inputFocus === "custom" ||
          this.store.hasCustomContent(this.store.activeTab)),
    );

    const head = this.store.isMultiQuestion
      ? this.store.isOnReviewTab
        ? "Review & Submit"
        : (q?.header ?? "Questions")
      : (q?.header ?? "Question");
    const meta =
      total > 1
        ? isNarrow
          ? `${answered}/${total}`
          : `${answered} / ${total} answered`
        : q?.multiSelect
          ? "Multi-select"
          : "Single choice";

    const bodyChildren: TspNode[] = [];

    if (this.store.isMultiQuestion) {
      bodyChildren.push(this.buildTspTabBar(context));
    }

    if (this.store.isOnReviewTab) {
      bodyChildren.push(...this.buildTspReviewBody());
    } else if (q && draft) {
      bodyChildren.push(
        ...this.buildTspQuestionBody(this.store.activeTab, q, draft, {
          isNarrow,
          customPanelVisible,
          hasPreview,
        }),
      );
    }

    if (this.store.statusMessage) {
      const tone =
        this.store.statusTone === "error"
          ? "error"
          : this.store.statusTone === "warning"
            ? "warning"
            : "accent";
      const iconName =
        this.store.statusTone === "error"
          ? "x-circle"
          : this.store.statusTone === "warning"
            ? "warn"
            : "info";
      bodyChildren.push({
        id: `${OV_ID}.status`,
        k: "row",
        p: { gap: "xs", align: "center", role: "mpi.dlg.warn" },
        c: [
          { id: `${OV_ID}.status.ic`, k: "icon", p: { name: iconName, tone } },
          { id: `${OV_ID}.status.t`, k: "text", p: { text: this.store.statusMessage, tone } },
        ],
      });
    }

    const size: "md" | "lg" | "full" = isNarrow ? "full" : "lg";

    const headEndButtons: TspNode[] = [];
    if (this.remainingSeconds !== undefined && !this.timeoutStopped) {
      headEndButtons.push({
        id: PAUSE_TIMEOUT_ID,
        k: "button",
        p: {
          icon: "clock",
          text: isNarrow ? `${this.remainingSeconds}s` : `Auto ${this.remainingSeconds}s · Pause`,
          size: "sm",
          variant: "quiet",
          aria: `Auto-select in ${this.remainingSeconds} seconds. Activate to pause countdown.`,
          title: "Auto-select countdown active. Click or press any key to pause.",
          actions: { click: "ask-pause-timeout" },
        },
      });
    }
    headEndButtons.push(
      {
        id: HIDE_ID,
        k: "button",
        p: {
          icon: "eye-off",
          ...(!isNarrow ? { text: "Hide", keys: ["H"] } : {}),
          size: "sm",
          variant: "quiet",
          aria: "Hide temporarily to read chat",
          title: "Hide temporarily to read chat (H / Ctrl+H / Alt+H)",
          actions: { click: "ask-hide" },
        },
      },
      {
        id: CLOSE_ID,
        k: "button",
        p: {
          icon: "x",
          size: "sm",
          variant: "quiet",
          aria: "Cancel questionnaire",
          title: "Cancel (Esc)",
          actions: { click: "ask-cancel" },
        },
      },
    );

    return {
      id: OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size,
        modal: true,
        icon: "help",
        head,
        meta,
        end: HEAD_END_ID,
        foot: FOOT_ID,
        role: "mpi.dlg.sheet",
        ...(isNarrow ? { mark: "narrow" } : {}),
        actions: { outside: "ask-cancel" },
      },
      c: [
        {
          id: HEAD_END_ID,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: headEndButtons,
        },
        ...bodyChildren,
        this.buildTspFooter(isNarrow),
      ],
    };
  }

  private buildTspMinimizedPill(answered: number, total: number, isNarrow: boolean): TspNode {
    const progressText =
      total > 1 ? `${answered}/${total} answered` : answered > 0 ? "Draft ready" : "Waiting";
    return {
      id: OV_MIN_ID,
      k: "overlay",
      p: {
        anchor: "bottom",
        size: "md",
        modal: false,
        role: "mpi.dlg.minimized",
      },
      c: [
        {
          id: `${OV_MIN_ID}.row`,
          k: "row",
          p: { gap: "sm", align: "center" },
          c: [
            { id: `${OV_MIN_ID}.ic`, k: "icon", p: { name: "help", tone: "accent" } },
            {
              id: `${OV_MIN_ID}.info`,
              k: "col",
              p: { gap: "none", grow: 1 },
              c: [
                {
                  id: `${OV_MIN_ID}.title`,
                  k: "text",
                  p: { text: "Questions hidden", role: "mpi.dlg.option.label" },
                },
                {
                  id: `${OV_MIN_ID}.sub`,
                  k: "text",
                  p: {
                    text: isNarrow
                      ? `${progressText} · Scroll freely`
                      : `${progressText} · Scroll chat freely`,
                    role: "mpi.dlg.sub",
                  },
                },
              ],
            },
            {
              id: SHOW_ID,
              k: "button",
              p: {
                text: "Show",
                icon: "eye",
                size: "sm",
                variant: "primary",
                ...(!isNarrow ? { keys: ["H"] } : {}),
                actions: { click: "ask-show" },
              },
            },
            {
              id: CLOSE_ID,
              k: "button",
              p: {
                icon: "x",
                size: "sm",
                variant: "quiet",
                aria: "Cancel questionnaire",
                title: "Cancel questionnaire",
                actions: { click: "ask-cancel" },
              },
            },
          ],
        },
      ],
    };
  }

  private buildTspTabBar(context: TspRenderContext): TspNode {
    if (context.capabilities.kinds.has("tabs")) {
      const items = [
        ...this.store.questions.map((q, idx) => {
          const answered = this.store.isQuestionAnswered(idx);
          return {
            id: `tab-${idx}`,
            label: `${idx + 1}. ${q.header}`,
            ...(answered ? { icon: "check", tone: "success" } : {}),
          };
        }),
        {
          id: "review",
          label: "Review",
          ...(this.store.canSubmit() ? { icon: "check", tone: "success" } : {}),
        },
      ];
      return {
        id: TABS_ID,
        k: "tabs",
        p: {
          variant: "segmented",
          active: this.store.isOnReviewTab ? "review" : `tab-${this.store.activeTab}`,
          items,
        },
      };
    }

    const buttons: TspNode[] = this.store.questions.map((q, idx) => {
      const active = this.store.activeTab === idx;
      const answered = this.store.isQuestionAnswered(idx);
      return {
        id: `${TAB_PREFIX}${idx}`,
        k: "button",
        p: {
          text: `${idx + 1}. ${q.header}`,
          ...(answered ? { icon: "check" } : {}),
          size: "sm",
          variant: active ? "primary" : "quiet",
          actions: { click: "ask-tab" },
        },
      };
    });
    buttons.push({
      id: TAB_REVIEW_ID,
      k: "button",
      p: {
        text: "Review",
        ...(this.store.canSubmit() ? { icon: "check" } : {}),
        size: "sm",
        variant: this.store.isOnReviewTab ? "primary" : "quiet",
        actions: { click: "ask-tab" },
      },
    });
    return {
      id: TABS_ID,
      k: "row",
      p: { gap: "xs", align: "center", wrap: true },
      c: buttons,
    };
  }

  private buildTspQuestionBody(
    qi: number,
    q: NormalizedQuestionnaire["questions"][number],
    draft: QuestionnaireStore["drafts"][number],
    opts: {
      readonly isNarrow: boolean;
      readonly customPanelVisible: boolean;
      readonly hasPreview: boolean;
    },
  ): TspNode[] {
    const nodes: TspNode[] = [
      {
        id: `${OV_ID}.q.${qi}`,
        k: "text",
        p: { text: q.question, role: "mpi.dlg.prompt" },
      },
    ];

    if (q.multiSelect) {
      nodes.push({
        id: `${OV_ID}.hint.${qi}`,
        k: "text",
        p: {
          text: "Select one or more options, or write a custom reply below.",
          role: "mpi.dlg.sub",
        },
      });
    }

    const selectorNode = q.multiSelect
      ? this.buildTspMultiSelect(qi, q, draft, opts.isNarrow)
      : this.buildTspSingleSelectCards(qi, q, draft, opts.isNarrow);

    if (opts.hasPreview) {
      const previewOpt =
        q.options[draft.cursor] ??
        (draft.selectedOption !== undefined ? q.options[draft.selectedOption] : undefined) ??
        q.options.find((o) => Boolean(o.preview)) ??
        q.options[0];
      const previewTitle = previewOpt ? splitRecommendedLabel(previewOpt.label).text : "Preview";
      const previewPane: TspNode = {
        id: `${OV_ID}.preview.${qi}`,
        k: "col",
        p: { role: "mpi.dlg.preview" },
        c: [
          {
            id: `${OV_ID}.preview.${qi}.head`,
            k: "text",
            p: { text: `PREVIEW · ${previewTitle.toUpperCase()}`, role: "mpi.dlg.preview.head" },
          },
          previewOpt?.preview
            ? {
                id: `${OV_ID}.preview.${qi}.md`,
                k: "md",
                p: { text: previewOpt.preview },
              }
            : {
                id: `${OV_ID}.preview.${qi}.empty`,
                k: "text",
                p: { text: "Select an option to preview its layout.", role: "mpi.dlg.sub" },
              },
        ],
      };

      if (opts.isNarrow) {
        nodes.push(selectorNode, previewPane);
      } else {
        nodes.push({
          id: `${OV_ID}.cols.${qi}`,
          k: "row",
          p: { role: "mpi.dlg.columns", gap: "md", align: "stretch" },
          c: [selectorNode, previewPane],
        });
      }
    } else {
      nodes.push(selectorNode);
    }

    if (opts.customPanelVisible) {
      nodes.push(this.buildTspCustomReplyPanel(qi, draft, opts.isNarrow));
    }

    if (this.store.inputFocus === "notes" || draft.notes.length > 0) {
      nodes.push({
        id: `${NOTES_INPUT_PREFIX}${qi}`,
        k: "input",
        p: {
          text: draft.notes,
          cursor: draft.notesCursor,
          placeholder: "Optional note for this question...",
          role: "mpi.dlg.input",
        },
      });
    }

    return nodes;
  }

  private buildTspSingleSelectCards(
    qi: number,
    q: NormalizedQuestionnaire["questions"][number],
    draft: QuestionnaireStore["drafts"][number],
    isNarrow: boolean,
  ): TspNode {
    const optionCards: TspNode[] = q.options.map((opt, oi) => {
      const isChosen = !draft.useCustom && draft.selectedOption === oi;
      const isFocused = draft.cursor === oi;
      const parsed = splitRecommendedLabel(opt.label);
      const headerChildren: TspNode[] = [
        {
          id: `${OPT_PREFIX}${qi}.${oi}.ic`,
          k: "icon",
          p: {
            name: isChosen ? "check" : parsed.recommended ? "sparkle" : "minus",
            tone: isChosen ? "accent" : parsed.recommended ? "success" : "muted",
          },
        },
        {
          id: `${OPT_PREFIX}${qi}.${oi}.lbl`,
          k: "text",
          p: { text: parsed.text, role: "mpi.dlg.option.label" },
        },
      ];
      if (parsed.recommended) {
        headerChildren.push({
          id: `${OPT_PREFIX}${qi}.${oi}.rec`,
          k: "badge",
          p: { text: "Recommended", tone: "success" },
        });
      }
      headerChildren.push({
        id: `${OPT_PREFIX}${qi}.${oi}.sp`,
        k: "spacer",
        p: { size: "xs", grow: 1 },
      });
      if (!isNarrow) {
        headerChildren.push({
          id: `${OPT_PREFIX}${qi}.${oi}.kbd`,
          k: "kbd",
          p: { keys: [`${oi + 1}`] },
        });
      }

      const cardChildren: TspNode[] = [
        {
          id: `${OPT_PREFIX}${qi}.${oi}.top`,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: headerChildren,
        },
      ];
      if (opt.description) {
        cardChildren.push({
          id: `${OPT_PREFIX}${qi}.${oi}.desc`,
          k: "text",
          p: { text: opt.description, role: "mpi.dlg.option.desc" },
        });
      }

      return {
        id: `${OPT_PREFIX}${qi}.${oi}`,
        k: "col",
        p: {
          role: "mpi.dlg.option",
          ...(isChosen ? { mark: "selected" } : isFocused ? { mark: "focused" } : {}),
          actions: { click: "ask-pick-opt" },
        },
        c: cardChildren,
      };
    });

    optionCards.push(this.buildTspCustomOptionRow(qi, q.options.length, draft, isNarrow));

    return {
      id: `${OV_ID}.opts.${qi}`,
      k: "col",
      p: { role: "mpi.dlg.options" },
      c: optionCards,
    };
  }

  private buildTspCustomOptionRow(
    qi: number,
    optionCount: number,
    draft: QuestionnaireStore["drafts"][number],
    isNarrow: boolean,
  ): TspNode {
    const customId = `${OPT_PREFIX}${qi}.custom`;
    const isActive = draft.useCustom || this.store.inputFocus === "custom";
    const isFocused = draft.cursor === optionCount;
    const headerChildren: TspNode[] = [
      {
        id: `${customId}.ic`,
        k: "icon",
        p: { name: "pen", tone: isActive ? "accent" : "muted" },
      },
      {
        id: `${customId}.lbl`,
        k: "text",
        p: { text: CUSTOM_OPTION_LABEL, role: "mpi.dlg.option.label" },
      },
      { id: `${customId}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
    ];
    if (!isNarrow) {
      headerChildren.push({
        id: `${customId}.kbd`,
        k: "kbd",
        p: { keys: [`${optionCount + 1}`] },
      });
    }

    const subtitle =
      this.store.hasCustomContent(qi) && this.store.inputFocus !== "custom"
        ? draft.customText.trim()
        : "Write your own answer";

    return {
      id: customId,
      k: "col",
      p: {
        role: "mpi.dlg.option",
        ...(isActive ? { mark: "selected" } : isFocused ? { mark: "focused" } : {}),
        actions: { click: "ask-pick-custom" },
      },
      c: [
        { id: `${customId}.top`, k: "row", p: { gap: "xs", align: "center" }, c: headerChildren },
        { id: `${customId}.desc`, k: "text", p: { text: subtitle, role: "mpi.dlg.option.desc" } },
      ],
    };
  }

  private buildTspMultiSelect(
    qi: number,
    q: NormalizedQuestionnaire["questions"][number],
    draft: QuestionnaireStore["drafts"][number],
    isNarrow: boolean,
  ): TspNode {
    const switches: TspNode[] = q.options.map((opt, oi) => ({
      id: `${SWITCH_PREFIX}${qi}.${oi}`,
      k: "switch",
      p: {
        label: opt.label,
        ...(opt.description ? { hint: opt.description } : {}),
        on: draft.checkedOptions.has(oi),
        ...(draft.cursor === oi ? { mark: "selected" } : {}),
      },
    }));

    return {
      id: `${OV_ID}.multi.${qi}`,
      k: "col",
      p: { gap: "xs" },
      c: [
        {
          id: `${OV_ID}.switches.${qi}`,
          k: "col",
          p: { role: "mpi.dlg.switch-list", gap: "none" },
          c: switches,
        },
        this.buildTspCustomOptionRow(qi, q.options.length, draft, isNarrow),
      ],
    };
  }

  private buildTspCustomReplyPanel(
    qi: number,
    draft: QuestionnaireStore["drafts"][number],
    isNarrow: boolean,
  ): TspNode {
    return {
      id: `${OV_ID}.custom-box.${qi}`,
      k: "col",
      p: {
        role: "mpi.dlg.composer",
        ...(this.store.inputFocus === "custom" ? { mark: "focused" } : {}),
      },
      c: [
        {
          id: `${CUSTOM_INPUT_PREFIX}${qi}`,
          k: "editor",
          p: {
            text: draft.customText,
            cursor: draft.customCursor,
            placeholder: isNarrow ? "Type your answer..." : "Type a custom answer...",
            maxLines: isNarrow ? 4 : 5,
            role: "mpi.dlg.editor.compact",
          },
        },
      ],
    };
  }

  private buildTspReviewBody(): TspNode[] {
    const rows: TspNode[] = this.store.questions.map((q, qi) => {
      const draft = this.store.drafts[qi]!;
      const answered = this.store.isQuestionAnswered(qi);
      const rowChildren: TspNode[] = [
        {
          id: `${OV_ID}.rev.${qi}.top`,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            {
              id: `${OV_ID}.rev.${qi}.ic`,
              k: "icon",
              p: { name: answered ? "check" : "warn", tone: answered ? "success" : "warning" },
            },
            {
              id: `${OV_ID}.rev.${qi}.hdr`,
              k: "text",
              p: { text: `${qi + 1}. ${q.header}`, role: "mpi.dlg.option.label" },
            },
            { id: `${OV_ID}.rev.${qi}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
            {
              id: `${EDIT_TAB_PREFIX}${qi}`,
              k: "button",
              p: {
                text: "Edit",
                size: "sm",
                variant: "quiet",
                actions: { click: "ask-edit-tab" },
              },
            },
          ],
        },
        {
          id: `${OV_ID}.rev.${qi}.ans`,
          k: "text",
          p: {
            text: this.store.summarizeAnswer(qi),
            ...(answered ? { role: "mpi.dlg.body" } : { tone: "warning" }),
          },
        },
      ];

      if (draft.notes.trim()) {
        rowChildren.push({
          id: `${OV_ID}.rev.${qi}.note`,
          k: "text",
          p: { text: `Note: ${draft.notes.trim()}`, role: "mpi.dlg.desc" },
        });
      }

      return {
        id: `${OV_ID}.rev.${qi}`,
        k: "col",
        p: { role: "mpi.dlg.review-row" },
        c: rowChildren,
      };
    });

    return [
      {
        id: `${OV_ID}.rev.list`,
        k: "col",
        p: { role: "mpi.dlg.review-list" },
        c: rows,
      },
      {
        id: GLOBAL_NOTE_ID,
        k: "input",
        p: {
          text: this.store.globalNote,
          cursor: this.store.globalNoteCursor,
          placeholder: "Optional overall note for the assistant...",
          role: "mpi.dlg.input",
        },
      },
    ];
  }

  private buildTspFooter(isNarrow: boolean): TspNode {
    const leftNodes: TspNode[] = [];
    if (!this.store.isOnReviewTab) {
      leftNodes.push({
        id: `${OV_ID}.note-btn`,
        k: "button",
        p: {
          text: isNarrow ? "Note" : this.store.inputFocus === "notes" ? "Hide note" : "Add note",
          icon: "note",
          size: "sm",
          variant: "quiet",
          actions: { click: "ask-toggle-note" },
        },
      });
    }

    const rightNodes: TspNode[] = [];
    if (this.store.isMultiQuestion && this.store.activeTab > 0) {
      rightNodes.push({
        id: `${OV_ID}.prev`,
        k: "button",
        p: {
          text: "Back",
          ...(isNarrow ? { size: "sm" } : {}),
          variant: "quiet",
          actions: { click: "ask-prev" },
        },
      });
    }
    rightNodes.push({
      id: `${OV_ID}.cancel`,
      k: "button",
      p: {
        text: "Cancel",
        ...(isNarrow ? { size: "sm" } : {}),
        variant: "quiet",
        ...(!isNarrow ? { keys: ["esc"] } : {}),
        actions: { click: "ask-cancel" },
      },
    });

    const showNext = this.store.isMultiQuestion && !this.store.isOnReviewTab;
    rightNodes.push({
      id: showNext ? `${OV_ID}.next` : `${OV_ID}.submit`,
      k: "button",
      p: {
        text: showNext ? "Next" : "Submit",
        ...(isNarrow ? { size: "sm" } : {}),
        variant: "primary",
        ...(!isNarrow ? { keys: ["enter"] } : {}),
        disabled: !showNext && !this.store.canSubmit(),
        actions: { click: showNext ? "ask-next" : "ask-submit" },
      },
    });

    return {
      id: FOOT_ID,
      k: "row",
      p: { align: "center", gap: isNarrow ? "xs" : "sm", wrap: true, role: "mpi.dlg.foot" },
      c: [
        ...leftNodes,
        { id: `${OV_ID}.foot.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
        ...rightNodes,
      ],
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (this.settled) return false;
    const id = typeof event.id === "string" ? event.id : "";

    if (event.ev === "action" && event.act === "ask-pause-timeout") {
      if (this.stopTimeout()) {
        this.requestRender();
      }
      return true;
    }

    const handled = this.dispatchTspEvent(event, id);
    if (handled && !this.settled && this.stopTimeout()) {
      this.requestRender();
    }
    return handled;
  }

  private dispatchTspEvent(event: TspEvent, id: string): boolean {
    if (id === TABS_ID && event.ev === "select") {
      const item = typeof event.item === "string" ? event.item : "";
      if (item === "review") {
        this.store.selectTab(this.store.questions.length);
        this.requestRender();
        return true;
      }
      if (item.startsWith("tab-")) {
        const idx = Number.parseInt(item.slice(4), 10);
        if (Number.isInteger(idx)) {
          this.store.selectTab(idx);
          this.requestRender();
          return true;
        }
      }
      return false;
    }

    if (id.startsWith(SWITCH_PREFIX) && event.ev === "change") {
      const parts = id.slice(SWITCH_PREFIX.length).split(".");
      const qi = Number.parseInt(parts[0] ?? "", 10);
      const oi = Number.parseInt(parts[1] ?? "", 10);
      if (Number.isInteger(qi) && Number.isInteger(oi)) {
        this.store.toggleMultiOption(qi, oi, Boolean(event.value));
        this.requestRender();
        return true;
      }
      return false;
    }

    if (id.startsWith(CUSTOM_INPUT_PREFIX)) {
      const qi = Number.parseInt(id.slice(CUSTOM_INPUT_PREFIX.length), 10);
      if (!Number.isInteger(qi)) return false;
      if (event.ev === "focus") {
        this.store.enterCustomReply(qi);
        this.requestRender();
        return true;
      }
      if (event.ev === "edit") {
        const from = typeof event.from === "number" ? event.from : 0;
        const to = typeof event.to === "number" ? event.to : from;
        const text = typeof event.text === "string" ? event.text : "";
        const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
        this.store.applyCustomEdit(from, to, text, cursor, qi);
        this.requestRender();
        return true;
      }
      if (event.ev === "cursor") {
        const draft = this.store.drafts[qi];
        if (draft && typeof event.cursor === "number") {
          draft.customCursor = Math.max(
            0,
            Math.min(Math.floor(event.cursor), draft.customText.length),
          );
          this.requestRender();
          return true;
        }
        return false;
      }
      if (event.ev === "submit" || event.ev === "enter") {
        if (this.store.isMultiQuestion) {
          this.store.selectTab(qi + 1);
          this.requestRender();
        } else {
          this.trySubmit();
        }
        return true;
      }
      if (event.ev === "blur") {
        if (this.store.inputFocus === "custom") {
          this.store.inputFocus = "none";
          this.requestRender();
        }
        return true;
      }
      return false;
    }

    if (id.startsWith(NOTES_INPUT_PREFIX)) {
      const qi = Number.parseInt(id.slice(NOTES_INPUT_PREFIX.length), 10);
      if (!Number.isInteger(qi)) return false;
      if (event.ev === "focus") {
        this.store.inputFocus = "notes";
        this.requestRender();
        return true;
      }
      if (event.ev === "edit") {
        const from = typeof event.from === "number" ? event.from : 0;
        const to = typeof event.to === "number" ? event.to : from;
        const text = typeof event.text === "string" ? event.text : "";
        const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
        this.store.applyNotesEdit(from, to, text, cursor, qi);
        this.requestRender();
        return true;
      }
      if (event.ev === "submit") {
        this.store.inputFocus = "none";
        this.requestRender();
        return true;
      }
      if (event.ev === "blur") {
        if (this.store.inputFocus === "notes") {
          this.store.inputFocus = "none";
          this.requestRender();
        }
        return true;
      }
      return false;
    }

    if (id === GLOBAL_NOTE_ID) {
      if (event.ev === "focus") {
        this.store.inputFocus = "global-note";
        this.requestRender();
        return true;
      }
      if (event.ev === "edit") {
        const from = typeof event.from === "number" ? event.from : 0;
        const to = typeof event.to === "number" ? event.to : from;
        const text = typeof event.text === "string" ? event.text : "";
        const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
        this.store.applyGlobalNoteEdit(from, to, text, cursor);
        this.requestRender();
        return true;
      }
      if (event.ev === "submit") {
        this.trySubmit();
        return true;
      }
      if (event.ev === "blur") {
        if (this.store.inputFocus === "global-note") {
          this.store.inputFocus = "none";
          this.requestRender();
        }
        return true;
      }
      return false;
    }

    if (event.ev === "action" && typeof event.act === "string") {
      switch (event.act) {
        case "ask-hide": {
          this.store.setHidden(true);
          this.requestRender();
          return true;
        }
        case "ask-show": {
          this.store.setHidden(false);
          this.requestRender();
          return true;
        }
        case "ask-pick-opt": {
          if (!id.startsWith(OPT_PREFIX)) return false;
          const parts = id.slice(OPT_PREFIX.length).split(".");
          const qi = Number.parseInt(parts[0] ?? "", 10);
          const oi = Number.parseInt(parts[1] ?? "", 10);
          const q = this.store.questions[qi];
          const draft = this.store.drafts[qi];
          if (!q || !draft || !Number.isInteger(oi) || oi < 0 || oi >= q.options.length) {
            return false;
          }
          const alreadyChosen = !draft.useCustom && draft.selectedOption === oi;
          this.store.chooseSingleOption(qi, oi);
          if (alreadyChosen) {
            if (this.store.isMultiQuestion) {
              this.store.selectTab(qi + 1);
            } else {
              this.trySubmit();
            }
          }
          this.requestRender();
          return true;
        }
        case "ask-pick-custom": {
          if (!id.startsWith(OPT_PREFIX)) return false;
          const parts = id.slice(OPT_PREFIX.length).split(".");
          const qi = Number.parseInt(parts[0] ?? "", 10);
          if (!Number.isInteger(qi)) return false;
          this.store.enterCustomReply(qi);
          this.requestRender();
          return true;
        }
        case "ask-tab": {
          if (id === TAB_REVIEW_ID) {
            this.store.selectTab(this.store.questions.length);
          } else if (id.startsWith(TAB_PREFIX)) {
            const idx = Number.parseInt(id.slice(TAB_PREFIX.length), 10);
            if (Number.isInteger(idx)) this.store.selectTab(idx);
          }
          this.requestRender();
          return true;
        }
        case "ask-edit-tab": {
          if (id.startsWith(EDIT_TAB_PREFIX)) {
            const idx = Number.parseInt(id.slice(EDIT_TAB_PREFIX.length), 10);
            if (Number.isInteger(idx)) this.store.selectTab(idx);
            this.requestRender();
            return true;
          }
          return false;
        }
        case "ask-toggle-note": {
          this.store.toggleNotesFocus();
          this.requestRender();
          return true;
        }
        case "ask-prev": {
          this.store.selectTab(this.store.activeTab - 1);
          this.requestRender();
          return true;
        }
        case "ask-next": {
          this.store.selectTab(this.store.activeTab + 1);
          this.requestRender();
          return true;
        }
        case "ask-submit": {
          this.trySubmit();
          return true;
        }
        case "ask-cancel":
        case "close": {
          if (event.act === "close" && id !== OV_ID && id !== OV_MIN_ID && id !== CLOSE_ID) {
            return false;
          }
          this.finish(this.store.buildResult(true));
          return true;
        }
      }
    }

    return false;
  }

  // ---------------------------------------------------------------------------
  // Standard TUI interface (`render`, `handleInput`, `invalidate`)
  // ---------------------------------------------------------------------------

  invalidate(): void {}

  handleInput(data: string): void {
    if (this.settled) return;

    // Assemble bracketed text paste payloads across chunks.
    if (this.inBracketedPaste || data.includes(PASTE_START)) {
      this.stopTimeout();
      let chunk = data;
      if (!this.inBracketedPaste) {
        const idx = chunk.indexOf(PASTE_START);
        this.inBracketedPaste = true;
        this.pasteBuffer = "";
        chunk = chunk.slice(idx + PASTE_START.length);
      }
      const endIdx = chunk.indexOf(PASTE_END);
      if (endIdx === -1) {
        this.pasteBuffer += chunk;
        return;
      }
      this.pasteBuffer += chunk.slice(0, endIdx);
      const pasted = this.pasteBuffer;
      this.pasteBuffer = "";
      this.inBracketedPaste = false;
      if (!this.store.hidden) {
        this.handleTextPaste(pasted);
      }
      const remainder = chunk.slice(endIdx + PASTE_END.length);
      if (remainder.length > 0) this.handleInput(remainder);
      return;
    }

    if (isKeyRelease(data)) return;

    // Any real user key input stops the auto-answer countdown for this prompt.
    const pausedByKey = this.stopTimeout();

    if (matchesKey(data, Key.ctrl("c"))) {
      this.finish(this.store.buildResult(true));
      return;
    }

    const key = decodePrintableKey(data) ?? data;

    // Alt+H toggles temporary hide/peek from anywhere (including while typing).
    if (matchesKey(data, Key.alt("h"))) {
      this.store.toggleHidden();
      this.requestRender();
      return;
    }

    // While temporarily hidden, restore on Enter / Space / Esc / H / h / Ctrl+H.
    if (this.store.hidden) {
      if (
        key === "H" ||
        key === "h" ||
        key === " " ||
        matchesKey(data, Key.shift("h")) ||
        matchesKey(data, Key.ctrl("h")) ||
        matchesKey(data, Key.enter) ||
        matchesKey(data, Key.escape)
      ) {
        this.store.setHidden(false);
        this.requestRender();
      } else if (pausedByKey) {
        this.requestRender();
      }
      return;
    }

    if (this.store.inputFocus !== "none") {
      this.handleTextFocusInput(data);
      return;
    }

    if (key === "H" || matchesKey(data, Key.shift("h")) || matchesKey(data, Key.ctrl("h"))) {
      this.store.setHidden(true);
      this.requestRender();
      return;
    }

    if (matchesKey(data, Key.escape) || key === "q") {
      this.finish(this.store.buildResult(true));
      return;
    }

    if (this.store.isMultiQuestion) {
      if (matchesKey(data, Key.tab) || matchesKey(data, Key.right) || key === "l") {
        this.store.moveTab(1);
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left) || key === "h") {
        this.store.moveTab(-1);
        this.requestRender();
        return;
      }
    }

    if (key === "n") {
      this.store.toggleNotesFocus();
      this.requestRender();
      return;
    }

    if (this.store.isOnReviewTab) {
      if (matchesKey(data, Key.enter)) {
        this.trySubmit();
      } else if (pausedByKey) {
        this.requestRender();
      }
      return;
    }

    const q = this.store.currentQuestion();
    const draft = this.store.currentDraft();
    if (!q || !draft) {
      if (pausedByKey) this.requestRender();
      return;
    }

    if (matchesKey(data, Key.up) || key === "k") {
      this.store.moveCursor(-1);
      this.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || key === "j") {
      this.store.moveCursor(1);
      this.requestRender();
      return;
    }
    if (key === "g") {
      this.store.setCursor(0);
      this.requestRender();
      return;
    }
    if (key === "G" || matchesKey(data, Key.shift("g"))) {
      this.store.setCursor(q.options.length);
      this.requestRender();
      return;
    }

    if (key.length === 1 && key >= "1" && key <= "9") {
      const idx = Number.parseInt(key, 10) - 1;
      if (idx < q.options.length) {
        if (q.multiSelect) {
          this.store.toggleMultiOption(this.store.activeTab, idx);
        } else {
          this.store.chooseSingleOption(this.store.activeTab, idx);
        }
        this.requestRender();
        return;
      }
      if (idx === q.options.length) {
        this.store.enterCustomReply(this.store.activeTab);
        this.requestRender();
        return;
      }
    }

    if (key === " " && q.multiSelect) {
      if (this.store.isCustomRow()) {
        this.store.enterCustomReply(this.store.activeTab);
      } else {
        this.store.toggleMultiOption(this.store.activeTab, draft.cursor);
      }
      this.requestRender();
      return;
    }

    if (matchesKey(data, Key.enter)) {
      if (this.store.isCustomRow()) {
        this.store.enterCustomReply(this.store.activeTab);
        this.requestRender();
        return;
      }
      if (q.multiSelect) {
        if (!this.store.isQuestionAnswered(this.store.activeTab)) {
          this.store.toggleMultiOption(this.store.activeTab, draft.cursor);
        }
        if (this.store.isMultiQuestion) {
          this.store.selectTab(this.store.activeTab + 1);
          this.requestRender();
        } else {
          this.trySubmit();
        }
        return;
      }
      this.store.chooseSingleOption(this.store.activeTab, draft.cursor);
      if (this.store.isMultiQuestion) {
        this.store.selectTab(this.store.activeTab + 1);
        this.requestRender();
      } else {
        this.trySubmit();
      }
      return;
    }

    if (pausedByKey) {
      this.requestRender();
    }
  }

  private handleTextFocusInput(data: string): void {
    const mode = this.store.inputFocus;
    if (matchesKey(data, Key.escape)) {
      this.store.inputFocus = "none";
      this.requestRender();
      return;
    }

    if (mode === "custom") {
      const draft = this.store.currentDraft();
      if (!draft) return;
      if (this.matchesCustomNewLineShortcut(data)) {
        this.store.insertCustomText("\n");
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        if (this.store.isMultiQuestion) {
          this.store.selectTab(this.store.activeTab + 1);
          this.requestRender();
        } else {
          this.trySubmit();
        }
        return;
      }
      if (matchesKey(data, Key.backspace)) {
        this.store.deleteCustomBackward();
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.delete)) {
        this.store.deleteCustomForward();
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.left)) {
        draft.customCursor = Math.max(0, draft.customCursor - 1);
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.right)) {
        draft.customCursor = Math.min(draft.customText.length, draft.customCursor + 1);
        this.requestRender();
        return;
      }
      if (this.matchesCustomUndoShortcut(data)) {
        this.store.undoCustomEdit();
        this.requestRender();
        return;
      }
      const printable = decodePrintableKey(data) ?? (isPrintableInput(data) ? data : undefined);
      if (printable) {
        this.store.insertCustomText(printable);
        this.requestRender();
      }
      return;
    }

    if (mode === "notes") {
      const draft = this.store.currentDraft();
      if (!draft) return;
      if (matchesKey(data, Key.enter)) {
        this.store.inputFocus = "none";
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.backspace) && draft.notesCursor > 0) {
        this.store.applyNotesEdit(
          draft.notesCursor - 1,
          draft.notesCursor,
          "",
          draft.notesCursor - 1,
        );
        this.requestRender();
        return;
      }
      const printable = decodePrintableKey(data) ?? (isPrintableInput(data) ? data : undefined);
      if (printable) {
        this.store.applyNotesEdit(draft.notesCursor, draft.notesCursor, printable);
        this.requestRender();
      }
      return;
    }

    if (mode === "global-note") {
      if (matchesKey(data, Key.enter)) {
        this.store.inputFocus = "none";
        this.requestRender();
        return;
      }
      if (matchesKey(data, Key.backspace) && this.store.globalNoteCursor > 0) {
        this.store.applyGlobalNoteEdit(
          this.store.globalNoteCursor - 1,
          this.store.globalNoteCursor,
          "",
          this.store.globalNoteCursor - 1,
        );
        this.requestRender();
        return;
      }
      const printable = decodePrintableKey(data) ?? (isPrintableInput(data) ? data : undefined);
      if (printable) {
        this.store.applyGlobalNoteEdit(
          this.store.globalNoteCursor,
          this.store.globalNoteCursor,
          printable,
        );
        this.requestRender();
      }
    }
  }

  private styleHighlightRow(content: string, width: number): string {
    const padded = padCell(content, width);
    return this.theme.bg ? this.theme.bg("selectedBg", padded) : padded;
  }

  private buildTuiTabsText(isNarrow: boolean): string {
    const tabs = this.store.questions.map((q, idx) => {
      const active = idx === this.store.activeTab;
      const done = this.store.isQuestionAnswered(idx);
      const glyph = done
        ? this.theme.fg("success", "✓")
        : active
          ? this.theme.fg("accent", "●")
          : `${idx + 1}`;
      const label = isNarrow ? q.header.slice(0, 8) : q.header;
      const body = `${glyph} ${label}`;
      return active
        ? this.theme.bold(this.theme.fg("accent", `[${body}]`))
        : this.theme.fg("muted", body);
    });
    const revGlyph = this.store.canSubmit() ? this.theme.fg("success", "✓") : "○";
    const revBody = `${revGlyph} Review`;
    tabs.push(
      this.store.isOnReviewTab
        ? this.theme.bold(this.theme.fg("accent", `[${revBody}]`))
        : this.theme.fg("muted", revBody),
    );
    return tabs.join("  ");
  }

  private renderTuiOptionLines(
    q: NormalizedQuestionnaire["questions"][number],
    draft: QuestionnaireStore["drafts"][number],
    colWidth: number,
    isNarrow: boolean,
  ): string[] {
    const out: string[] = [];
    const descIndent = isNarrow ? "   " : "    ";
    const descWidth = Math.max(12, colWidth - descIndent.length);

    for (let oi = 0; oi < q.options.length; oi++) {
      const opt = q.options[oi]!;
      const focused = draft.cursor === oi;
      const chosen = q.multiSelect
        ? draft.checkedOptions.has(oi)
        : !draft.useCustom && draft.selectedOption === oi;
      const parsed = splitRecommendedLabel(opt.label);
      const pointer = focused ? this.theme.fg("accent", "▸") : " ";
      const mark = q.multiSelect
        ? chosen
          ? this.theme.fg("accent", "[x]")
          : this.theme.fg("muted", "[ ]")
        : chosen
          ? this.theme.fg("accent", "●")
          : this.theme.fg("muted", "○");
      const titleText = focused
        ? this.theme.bold(this.theme.fg("accent", parsed.text))
        : parsed.text;
      const recBadge = parsed.recommended ? ` ${this.theme.fg("success", "★ Rec")}` : "";
      const headLine = `${pointer} ${mark} ${oi + 1}. ${titleText}${recBadge}`;
      out.push(focused ? this.styleHighlightRow(headLine, colWidth) : padCell(headLine, colWidth));

      if (opt.description) {
        for (const dLine of wrapPlainText(opt.description, descWidth).slice(0, 2)) {
          const lineText = `${descIndent}${this.theme.fg("muted", dLine)}`;
          out.push(
            focused ? this.styleHighlightRow(lineText, colWidth) : padCell(lineText, colWidth),
          );
        }
      }
      out.push(padCell("", colWidth));
    }

    const customFocused = draft.cursor === q.options.length;
    const customActive = draft.useCustom || this.store.inputFocus === "custom";
    const customPtr = customFocused ? this.theme.fg("accent", "▸") : " ";
    const customMark = customActive ? this.theme.fg("accent", "●") : this.theme.fg("muted", "○");
    const customLbl = customFocused
      ? this.theme.bold(this.theme.fg("accent", CUSTOM_OPTION_LABEL))
      : CUSTOM_OPTION_LABEL;
    const customHead = `${customPtr} ${customMark} ${q.options.length + 1}. ${customLbl}`;
    out.push(
      customFocused ? this.styleHighlightRow(customHead, colWidth) : padCell(customHead, colWidth),
    );

    const showCustomBox =
      this.store.inputFocus === "custom" ||
      draft.useCustom ||
      this.store.hasCustomContent(this.store.activeTab);
    if (showCustomBox) {
      const boxIndent = isNarrow ? "  " : "    ";
      const boxWidth = Math.max(18, colWidth - boxIndent.length);
      const inner = Math.max(12, boxWidth - 4);
      const borderColor = this.store.inputFocus === "custom" ? "borderAccent" : "border";
      const title = " Custom reply ";
      const topFill = Math.max(1, boxWidth - 3 - visibleWidth(title));
      out.push(
        padCell(
          `${boxIndent}${this.theme.fg(borderColor, "┌─")}${this.theme.fg("muted", title)}${this.theme.fg(borderColor, `${"─".repeat(topFill)}┐`)}`,
          colWidth,
        ),
      );

      const caret = this.store.inputFocus === "custom" ? this.theme.fg("accent", "▏") : "";
      const editorLines =
        draft.customText.length > 0
          ? wrapEditableLines(draft.customText, draft.customCursor, inner, 3, caret)
          : [
              `${caret}${this.theme.fg("dim", isNarrow ? "Type answer..." : "Type your custom answer...")}`,
            ];
      for (const eLine of editorLines) {
        out.push(
          padCell(
            `${boxIndent}${this.theme.fg(borderColor, "│")} ${padCell(eLine, inner)} ${this.theme.fg(borderColor, "│")}`,
            colWidth,
          ),
        );
      }
      out.push(
        padCell(
          `${boxIndent}${this.theme.fg(borderColor, `└${"─".repeat(Math.max(1, boxWidth - 2))}┘`)}`,
          colWidth,
        ),
      );
    }

    return out;
  }

  private renderTuiPreviewLines(
    previewOpt: NormalizedQuestionnaire["questions"][number]["options"][number],
    colWidth: number,
    maxBodyLines: number,
  ): string[] {
    const cleanTitle = splitRecommendedLabel(previewOpt.label).text;
    const out: string[] = [
      padCell(this.theme.bold(this.theme.fg("muted", `Preview · ${cleanTitle}`)), colWidth),
      padCell(this.theme.fg("borderMuted", "─".repeat(Math.max(6, colWidth))), colWidth),
    ];
    for (const rawLine of unwrapSingleMarkdownFence(previewOpt.preview ?? "").slice(
      0,
      maxBodyLines,
    )) {
      out.push(padCell(this.theme.fg("dim", rawLine), colWidth));
    }
    return out;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(28, width);
    const isNarrow = safeWidth < 60;
    const answered = this.store.answeredCount();
    const total = this.store.questions.length;

    if (this.store.hidden) {
      const left = isNarrow
        ? ` ${this.theme.fg("accent", "?")} Hidden (${answered}/${total}) `
        : ` ${this.theme.fg("accent", "?")} Ask hidden · ${answered}/${total} answered `;
      const right = isNarrow
        ? ` ${this.theme.bold(this.theme.fg("accent", "[Enter: Show]"))} `
        : ` ${this.theme.bold(this.theme.fg("accent", "[Enter / H: Show]"))} · ${this.theme.fg("dim", "PageUp/Dn scroll")} `;
      const fill = Math.max(1, safeWidth - 2 - visibleWidth(left) - visibleWidth(right));
      return [
        truncateToWidth(
          `${this.theme.fg("borderAccent", "╭")}${left}${this.theme.fg("border", "─".repeat(fill))}${right}${this.theme.fg("borderAccent", "╮")}`,
          safeWidth,
          "…",
        ),
      ];
    }

    const innerWidth = Math.max(22, safeWidth - 4);
    const borderCol = this.theme.fg("border", "│");
    const frameLine = (content: string): string =>
      `${borderCol} ${padCell(content, innerWidth)} ${borderCol}`;
    const dividerLine = (): string =>
      `${this.theme.fg("border", "├")}${this.theme.fg("borderMuted", "─".repeat(safeWidth - 2))}${this.theme.fg("border", "┤")}`;

    const lines: string[] = [];

    const progressTag = total > 1 ? ` · ${answered}/${total}` : "";
    const countdownTag =
      this.remainingSeconds !== undefined && !this.timeoutStopped
        ? ` · ${this.theme.fg("warning", `auto ${this.remainingSeconds}s`)}`
        : "";
    const topLeft = ` ${this.theme.bold(this.theme.fg("accent", `Ask${progressTag}`))}${countdownTag} `;
    const inlineTabs =
      this.store.isMultiQuestion && safeWidth >= 74 ? ` ${this.buildTuiTabsText(false)} ` : "";
    const availableTopFill = safeWidth - 4 - visibleWidth(topLeft) - visibleWidth(inlineTabs);
    if (inlineTabs && availableTopFill >= 2) {
      lines.push(
        truncateToWidth(
          `${this.theme.fg("border", "╭─")}${topLeft}${this.theme.fg("border", "─".repeat(availableTopFill))}${inlineTabs}${this.theme.fg("border", "─╮")}`,
          safeWidth,
          "…",
        ),
      );
    } else {
      const fill = Math.max(1, safeWidth - 3 - visibleWidth(topLeft));
      lines.push(
        truncateToWidth(
          `${this.theme.fg("border", "╭─")}${topLeft}${this.theme.fg("border", `${"─".repeat(fill)}╮`)}`,
          safeWidth,
          "…",
        ),
      );
      if (this.store.isMultiQuestion) {
        lines.push(frameLine(this.buildTuiTabsText(isNarrow)));
        lines.push(dividerLine());
      }
    }

    if (this.store.isOnReviewTab) {
      const readyText = this.store.canSubmit()
        ? this.theme.fg("success", `${answered}/${total} ready`)
        : this.theme.fg("warning", `${answered}/${total} answered`);
      lines.push(frameLine(`${this.theme.bold("Review & Submit")}  ${readyText}`));
      lines.push(dividerLine());

      for (let i = 0; i < this.store.questions.length; i++) {
        const q = this.store.questions[i]!;
        const isAns = this.store.isQuestionAnswered(i);
        const mark = isAns ? this.theme.fg("success", "✓") : this.theme.fg("warning", "!");
        lines.push(
          frameLine(`${mark} ${this.theme.bold(q.header)}: ${this.store.summarizeAnswer(i)}`),
        );
        const draft = this.store.drafts[i]!;
        if (draft.notes.trim()) {
          lines.push(frameLine(`  ${this.theme.fg("muted", `Note: ${draft.notes.trim()}`)}`));
        }
      }

      if (this.store.globalNote || this.store.inputFocus === "global-note") {
        const caret = this.store.inputFocus === "global-note" ? this.theme.fg("accent", "▏") : "";
        lines.push(frameLine(""));
        lines.push(
          frameLine(`${this.theme.fg("muted", "Note:")} ${this.store.globalNote}${caret}`),
        );
      }

      lines.push(dividerLine());
      const leftHint = isNarrow
        ? "h/l tab · H hide · Esc"
        : "←/→/h/l switch tab · n note · H hide · Esc cancel";
      const submitBadge = this.store.canSubmit()
        ? this.styleHighlightRow(this.theme.bold(this.theme.fg("accent", " ↵ Submit ")), 10)
        : this.theme.fg("dim", " ↵ Submit ");
      const leftRoom = Math.max(8, innerWidth - visibleWidth(submitBadge) - 1);
      lines.push(frameLine(`${padCell(this.theme.fg("dim", leftHint), leftRoom)} ${submitBadge}`));
    } else {
      const q = this.store.currentQuestion()!;
      const draft = this.store.currentDraft()!;

      for (const qLine of wrapPlainText(q.question, innerWidth)) {
        lines.push(frameLine(this.theme.bold(qLine)));
      }
      if (q.multiSelect) {
        lines.push(
          frameLine(this.theme.fg("muted", "Select one or more options, or enter a custom reply.")),
        );
      }
      lines.push(dividerLine());

      const previewOpt = !q.multiSelect
        ? (q.options[draft.cursor] ??
          (draft.selectedOption !== undefined ? q.options[draft.selectedOption] : undefined))
        : undefined;
      const hasPreview = Boolean(previewOpt?.preview && this.store.inputFocus !== "custom");
      const useTwoColumn = hasPreview && safeWidth >= 92;

      if (useTwoColumn && previewOpt) {
        const leftWidth = Math.floor((innerWidth - 3) * 0.54);
        const rightWidth = innerWidth - 3 - leftWidth;
        const leftLines = this.renderTuiOptionLines(q, draft, leftWidth, false);
        const rightLines = this.renderTuiPreviewLines(
          previewOpt,
          rightWidth,
          Math.max(7, leftLines.length - 2),
        );
        const rows = Math.max(leftLines.length, rightLines.length);
        const sep = ` ${this.theme.fg("borderMuted", "│")} `;
        for (let r = 0; r < rows; r++) {
          const l = leftLines[r] ?? " ".repeat(leftWidth);
          const rr = rightLines[r] ?? " ".repeat(rightWidth);
          lines.push(frameLine(`${l}${sep}${rr}`));
        }
      } else {
        for (const optLine of this.renderTuiOptionLines(q, draft, innerWidth, isNarrow)) {
          lines.push(frameLine(optLine));
        }
        if (hasPreview && previewOpt) {
          lines.push(frameLine(""));
          const boxWidth = Math.max(20, innerWidth);
          const cleanTitle = splitRecommendedLabel(previewOpt.label).text;
          const headerTitle = truncateToWidth(
            ` Preview: ${cleanTitle} `,
            Math.max(8, boxWidth - 4),
            "…",
          );
          const fillLen = Math.max(1, boxWidth - 3 - visibleWidth(headerTitle));
          lines.push(
            frameLine(
              `${this.theme.fg("borderMuted", "╭─")}${this.theme.fg("muted", headerTitle)}${this.theme.fg("borderMuted", `${"─".repeat(fillLen)}╮`)}`,
            ),
          );
          const previewInner = Math.max(12, boxWidth - 4);
          for (const rawLine of unwrapSingleMarkdownFence(previewOpt.preview ?? "").slice(0, 7)) {
            lines.push(
              frameLine(
                `${this.theme.fg("borderMuted", "│")} ${padCell(this.theme.fg("dim", rawLine), previewInner)} ${this.theme.fg("borderMuted", "│")}`,
              ),
            );
          }
          lines.push(
            frameLine(this.theme.fg("borderMuted", `╰${"─".repeat(Math.max(1, boxWidth - 2))}╯`)),
          );
        }
      }

      if (this.store.inputFocus === "notes" || draft.notes.length > 0) {
        const caret = this.store.inputFocus === "notes" ? this.theme.fg("accent", "▏") : "";
        lines.push(frameLine(`${this.theme.fg("muted", "Note:")} ${draft.notes}${caret}`));
      }

      if (this.store.statusMessage) {
        const tone =
          this.store.statusTone === "error"
            ? "error"
            : this.store.statusTone === "warning"
              ? "warning"
              : "accent";
        lines.push(frameLine(this.theme.fg(tone, this.store.statusMessage)));
      }

      lines.push(dividerLine());

      const actionText = this.store.isMultiQuestion ? " ↵ Next " : " ↵ Submit ";
      const actionPill = this.styleHighlightRow(
        this.theme.bold(this.theme.fg("accent", actionText)),
        visibleWidth(actionText),
      );
      const tabHintWide = this.store.isMultiQuestion ? " · ←/→/h/l tab" : "";
      const tabHintNarrow = this.store.isMultiQuestion ? " · h/l tab" : "";
      const hint = isNarrow
        ? this.store.inputFocus === "custom"
          ? "Alt+H hide · Esc"
          : q.multiSelect
            ? `j/k · Space${tabHintNarrow} · H hide`
            : `j/k${tabHintNarrow} · H hide · Esc`
        : this.store.inputFocus === "custom"
          ? "Shift+Enter/^J newline · Alt+H hide · Esc back"
          : q.multiSelect
            ? `j/k move · Space toggle${tabHintWide} · H hide · Esc`
            : `j/k move${tabHintWide} · n note · H hide · Esc`;

      if (isNarrow) {
        lines.push(frameLine(this.theme.fg("dim", hint)));
      } else {
        const leftRoom = Math.max(8, innerWidth - visibleWidth(actionPill) - 1);
        lines.push(frameLine(`${padCell(this.theme.fg("dim", hint), leftRoom)} ${actionPill}`));
      }
    }

    lines.push(this.theme.fg("border", `╰${"─".repeat(safeWidth - 2)}╯`));
    return lines;
  }
}
