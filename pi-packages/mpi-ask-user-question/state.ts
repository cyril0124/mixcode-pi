import type { TimeoutFallbackMode } from "./config.js";
import {
  type AskUserQuestionDetails,
  isRecommendedOptionLabel,
  type NormalizedQuestion,
  type NormalizedQuestionnaire,
  type QuestionAnswer,
  type QuestionnaireResult,
  type SerializedQuestionAnswer,
} from "./types.js";

const MAX_UNDO_HISTORY = 32;

interface CustomUndoSnapshot {
  readonly text: string;
  readonly cursor: number;
}

export interface QuestionDraftState {
  /** Index of highlighted row: `0..options.length - 1` are options, `options.length` is custom row. */
  cursor: number;
  /** Single-select chosen option index, or undefined if unset / custom. */
  selectedOption?: number;
  /** True when the single-select answer is explicitly the custom reply row. */
  useCustom: boolean;
  /** Multi-select checked option indices. */
  checkedOptions: Set<number>;
  /** Custom reply text. */
  customText: string;
  /** UTF-16 caret offset in `customText`. */
  customCursor: number;
  /** Optional per-question note text. */
  notes: string;
  /** UTF-16 caret offset in `notes`. */
  notesCursor: number;
  /** Undo history for `customText`. */
  undoStack: CustomUndoSnapshot[];
}

export type ActiveInputFocus = "none" | "custom" | "notes" | "global-note";

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snapUtf16Boundary(text: string, offset: number, roundUp: boolean): number {
  const safe = Number.isFinite(offset) ? Math.floor(offset) : 0;
  const clamped = Math.max(0, Math.min(safe, text.length));
  if (clamped > 0 && clamped < text.length) {
    const prev = text.charCodeAt(clamped - 1);
    const curr = text.charCodeAt(clamped);
    if (isHighSurrogate(prev) && isLowSurrogate(curr)) {
      return roundUp ? clamped + 1 : clamped - 1;
    }
  }
  return clamped;
}

function applyUtf16RangeEdit(
  full: string,
  from: number,
  to: number,
  replacement: string,
  cursor?: number,
): { readonly text: string; readonly cursor: number; readonly changed: boolean } {
  const clampedFrom = Math.max(
    0,
    Math.min(Number.isFinite(from) ? Math.floor(from) : 0, full.length),
  );
  const clampedTo = Math.max(
    clampedFrom,
    Math.min(Number.isFinite(to) ? Math.floor(to) : clampedFrom, full.length),
  );
  const start = snapUtf16Boundary(full, clampedFrom, false);
  const end =
    clampedTo === clampedFrom ? start : Math.max(start, snapUtf16Boundary(full, clampedTo, true));
  const isCaretOnly = start === end && replacement.length === 0;
  const next = isCaretOnly ? full : full.slice(0, start) + replacement + full.slice(end);
  const defaultCaret = start + (isCaretOnly ? 0 : replacement.length);
  const nextCursor =
    cursor !== undefined && Number.isFinite(cursor)
      ? snapUtf16Boundary(next, cursor, false)
      : snapUtf16Boundary(next, defaultCaret, false);
  return { text: next, cursor: nextCursor, changed: next !== full };
}

/** Pure, UI-agnostic state machine shared by both the TUI and Tern TSP skins. */
export class QuestionnaireStore {
  readonly questions: readonly NormalizedQuestion[];
  readonly drafts: QuestionDraftState[];
  activeTab = 0;
  inputFocus: ActiveInputFocus = "none";
  /** True when the user temporarily minimized/hid the questionnaire to inspect the chat transcript. */
  hidden = false;
  globalNote = "";
  globalNoteCursor = 0;
  statusMessage: string | undefined;
  statusTone: "info" | "warning" | "error" = "info";

  constructor(data: NormalizedQuestionnaire) {
    this.questions = data.questions;
    this.drafts = data.questions.map(() => ({
      cursor: 0,
      selectedOption: undefined,
      useCustom: false,
      checkedOptions: new Set<number>(),
      customText: "",
      customCursor: 0,
      notes: "",
      notesCursor: 0,
      undoStack: [],
    }));
  }

  get isMultiQuestion(): boolean {
    return this.questions.length > 1;
  }

  get tabCount(): number {
    return this.isMultiQuestion ? this.questions.length + 1 : 1;
  }

  get isOnReviewTab(): boolean {
    return this.isMultiQuestion && this.activeTab === this.questions.length;
  }

  currentQuestion(): NormalizedQuestion | undefined {
    return this.questions[this.activeTab];
  }

  currentDraft(): QuestionDraftState | undefined {
    return this.drafts[this.activeTab];
  }

  clearStatus(): void {
    this.statusMessage = undefined;
  }

  setStatus(message: string, tone: "info" | "warning" | "error" = "info"): void {
    this.statusMessage = message;
    this.statusTone = tone;
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (hidden) {
      this.clearStatus();
    }
  }

  toggleHidden(): void {
    this.setHidden(!this.hidden);
  }

  selectTab(index: number): void {
    const clamped = Math.max(0, Math.min(index, this.tabCount - 1));
    if (clamped === this.activeTab) return;
    this.activeTab = clamped;
    this.inputFocus = "none";
    this.clearStatus();
  }

  moveTab(delta: number): void {
    const next = (this.activeTab + delta + this.tabCount) % this.tabCount;
    this.selectTab(next);
  }

  moveCursor(delta: number): void {
    const q = this.currentQuestion();
    const draft = this.currentDraft();
    if (!q || !draft) return;
    const totalRows = q.options.length + 1;
    draft.cursor = (draft.cursor + delta + totalRows) % totalRows;
    this.clearStatus();
  }

  setCursor(index: number): void {
    const q = this.currentQuestion();
    const draft = this.currentDraft();
    if (!q || !draft) return;
    const totalRows = q.options.length + 1;
    draft.cursor = Math.max(0, Math.min(index, totalRows - 1));
    this.clearStatus();
  }

  isCustomRow(questionIndex = this.activeTab): boolean {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft) return false;
    return draft.cursor === q.options.length;
  }

  /** Choose a preset option on a single-select question. */
  chooseSingleOption(questionIndex: number, optionIndex: number): void {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft || q.multiSelect) return;
    if (optionIndex < 0 || optionIndex >= q.options.length) return;
    draft.cursor = optionIndex;
    draft.selectedOption = optionIndex;
    draft.useCustom = false;
    this.inputFocus = "none";
    this.clearStatus();
  }

  /** Activate the custom reply row for a question. */
  enterCustomReply(questionIndex = this.activeTab): void {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft) return;
    this.activeTab = questionIndex;
    draft.cursor = q.options.length;
    if (!q.multiSelect) {
      draft.useCustom = true;
      draft.selectedOption = undefined;
    }
    this.inputFocus = "custom";
    draft.customCursor = draft.customText.length;
    this.clearStatus();
  }

  /** Toggle a preset option on a multi-select question. */
  toggleMultiOption(questionIndex: number, optionIndex: number, explicit?: boolean): void {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft || !q.multiSelect) return;
    if (optionIndex < 0 || optionIndex >= q.options.length) return;
    draft.cursor = optionIndex;
    const next = explicit ?? !draft.checkedOptions.has(optionIndex);
    if (next) draft.checkedOptions.add(optionIndex);
    else draft.checkedOptions.delete(optionIndex);
    this.clearStatus();
  }

  toggleNotesFocus(): void {
    if (this.isOnReviewTab) {
      this.inputFocus = this.inputFocus === "global-note" ? "none" : "global-note";
      return;
    }
    const draft = this.currentDraft();
    if (!draft) return;
    if (this.inputFocus === "notes") {
      this.inputFocus = "none";
    } else {
      this.inputFocus = "notes";
      draft.notesCursor = draft.notes.length;
    }
    this.clearStatus();
  }

  private pushUndo(draft: QuestionDraftState): void {
    draft.undoStack.push({ text: draft.customText, cursor: draft.customCursor });
    if (draft.undoStack.length > MAX_UNDO_HISTORY) {
      draft.undoStack.shift();
    }
  }

  applyCustomEdit(
    from: number,
    to: number,
    replacement: string,
    cursor?: number,
    questionIndex = this.activeTab,
  ): void {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft) return;
    if (!q.multiSelect) {
      draft.useCustom = true;
      draft.selectedOption = undefined;
    }
    const edited = applyUtf16RangeEdit(draft.customText, from, to, replacement, cursor);
    if (edited.changed) this.pushUndo(draft);
    draft.customText = edited.text;
    draft.customCursor = edited.cursor;
    this.clearStatus();
  }

  insertCustomText(text: string, questionIndex = this.activeTab): void {
    const draft = this.drafts[questionIndex];
    if (!draft) return;
    this.applyCustomEdit(draft.customCursor, draft.customCursor, text, undefined, questionIndex);
  }

  deleteCustomBackward(questionIndex = this.activeTab): void {
    const draft = this.drafts[questionIndex];
    if (!draft || draft.customCursor <= 0) return;
    const start = snapUtf16Boundary(draft.customText, draft.customCursor - 1, false);
    this.applyCustomEdit(start, draft.customCursor, "", start, questionIndex);
  }

  deleteCustomForward(questionIndex = this.activeTab): void {
    const draft = this.drafts[questionIndex];
    if (!draft || draft.customCursor >= draft.customText.length) return;
    const end = snapUtf16Boundary(draft.customText, draft.customCursor + 1, true);
    this.applyCustomEdit(draft.customCursor, end, "", draft.customCursor, questionIndex);
  }

  undoCustomEdit(questionIndex = this.activeTab): boolean {
    const draft = this.drafts[questionIndex];
    if (!draft || draft.undoStack.length === 0) return false;
    const snap = draft.undoStack.pop()!;
    draft.customText = snap.text;
    draft.customCursor = snap.cursor;
    return true;
  }

  applyNotesEdit(
    from: number,
    to: number,
    replacement: string,
    cursor?: number,
    questionIndex = this.activeTab,
  ): void {
    const draft = this.drafts[questionIndex];
    if (!draft) return;
    const edited = applyUtf16RangeEdit(draft.notes, from, to, replacement, cursor);
    draft.notes = edited.text;
    draft.notesCursor = edited.cursor;
  }

  applyGlobalNoteEdit(from: number, to: number, replacement: string, cursor?: number): void {
    const edited = applyUtf16RangeEdit(this.globalNote, from, to, replacement, cursor);
    this.globalNote = edited.text;
    this.globalNoteCursor = edited.cursor;
  }

  hasCustomContent(questionIndex: number): boolean {
    const draft = this.drafts[questionIndex];
    if (!draft) return false;
    return draft.customText.trim().length > 0;
  }

  isQuestionAnswered(questionIndex: number): boolean {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft) return false;
    if (q.multiSelect) {
      return draft.checkedOptions.size > 0 || this.hasCustomContent(questionIndex);
    }
    if (draft.useCustom) {
      return this.hasCustomContent(questionIndex);
    }
    return draft.selectedOption !== undefined;
  }

  answeredCount(): number {
    let count = 0;
    for (let i = 0; i < this.questions.length; i++) {
      if (this.isQuestionAnswered(i)) count++;
    }
    return count;
  }

  missingQuestionIndexes(): number[] {
    const missing: number[] = [];
    for (let i = 0; i < this.questions.length; i++) {
      if (!this.isQuestionAnswered(i)) missing.push(i);
    }
    return missing;
  }

  canSubmit(): boolean {
    return this.missingQuestionIndexes().length === 0;
  }

  summarizeAnswer(questionIndex: number): string {
    const q = this.questions[questionIndex];
    const draft = this.drafts[questionIndex];
    if (!q || !draft) return "(unanswered)";
    const parts: string[] = [];
    if (q.multiSelect) {
      const sorted = [...draft.checkedOptions].sort((a, b) => a - b);
      for (const idx of sorted) {
        const opt = q.options[idx];
        if (opt) parts.push(opt.label);
      }
      const custom = draft.customText.trim();
      if (custom) parts.push(custom);
    } else if (draft.useCustom) {
      const custom = draft.customText.trim();
      if (custom) parts.push(custom);
    } else if (draft.selectedOption !== undefined) {
      const opt = q.options[draft.selectedOption];
      if (opt) parts.push(opt.label);
    }
    return parts.length > 0 ? parts.join(", ") : "(unanswered)";
  }

  private extractDraftAnswer(questionIndex: number): QuestionAnswer {
    const q = this.questions[questionIndex]!;
    const draft = this.drafts[questionIndex]!;
    const selectedOptions: string[] = [];
    let customText: string | undefined;

    if (q.multiSelect) {
      const sorted = [...draft.checkedOptions].sort((a, b) => a - b);
      for (const idx of sorted) {
        const opt = q.options[idx];
        if (opt) selectedOptions.push(opt.label);
      }
      const trimmed = draft.customText.trim();
      if (trimmed) customText = trimmed;
    } else if (draft.useCustom) {
      const trimmed = draft.customText.trim();
      if (trimmed) customText = trimmed;
    } else if (draft.selectedOption !== undefined) {
      const opt = q.options[draft.selectedOption];
      if (opt) selectedOptions.push(opt.label);
    }

    const trimmedNotes = draft.notes.trim();
    return {
      questionIndex,
      header: q.header,
      question: q.question,
      selectedOptions,
      ...(customText ? { customText } : {}),
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
    };
  }

  /**
   * Resolve unanswered questions on timeout using `(Recommended)` options and `fallback`.
   * Already-answered questions keep the user's selections intact.
   * Returns a cancelled timeout result if any unanswered question has no recommendation and `fallback === "cancel"`.
   */
  buildTimeoutResult(fallback: TimeoutFallbackMode, timeoutSeconds: number): QuestionnaireResult {
    const filledAnswers: QuestionAnswer[] = [];

    for (let qi = 0; qi < this.questions.length; qi++) {
      if (this.isQuestionAnswered(qi)) {
        filledAnswers.push(this.extractDraftAnswer(qi));
        continue;
      }

      const q = this.questions[qi]!;
      const draft = this.drafts[qi]!;
      const trimmedNotes = draft.notes.trim();
      const recommendedIndexes = q.options
        .map((opt, oi) => (isRecommendedOptionLabel(opt.label) ? oi : -1))
        .filter((oi) => oi >= 0);

      let chosenIndexes: number[];
      if (recommendedIndexes.length > 0) {
        chosenIndexes = q.multiSelect ? recommendedIndexes : [recommendedIndexes[0]!];
      } else if (fallback === "first" && q.options.length > 0) {
        chosenIndexes = [0];
      } else {
        return {
          cancelled: true,
          answers: [],
          timedOut: true,
          timeoutSeconds,
        };
      }

      filledAnswers.push({
        questionIndex: qi,
        header: q.header,
        question: q.question,
        selectedOptions: chosenIndexes.map((idx) => q.options[idx]!.label),
        ...(trimmedNotes ? { notes: trimmedNotes } : {}),
      });
    }

    const trimmedGlobal = this.globalNote.trim();
    return {
      cancelled: false,
      answers: filledAnswers,
      autoSubmitted: true,
      timedOut: true,
      timeoutSeconds,
      ...(trimmedGlobal ? { globalNote: trimmedGlobal } : {}),
    };
  }

  buildResult(cancelled = false): QuestionnaireResult {
    if (cancelled) {
      return { cancelled: true, answers: [] };
    }
    const answers: QuestionAnswer[] = this.questions.map((_q, qi) => this.extractDraftAnswer(qi));

    const trimmedGlobal = this.globalNote.trim();
    return {
      cancelled: false,
      answers,
      ...(trimmedGlobal ? { globalNote: trimmedGlobal } : {}),
    };
  }
}

export interface FormattedToolResult {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: AskUserQuestionDetails;
}

/** Build the LLM-facing tool result from structured questionnaire answers. */
export function formatQuestionnaireToolResult(result: QuestionnaireResult): FormattedToolResult {
  if (result.error) {
    return {
      content: [{ type: "text", text: result.error }],
      details: { cancelled: true, answers: [], error: result.error },
    };
  }
  if (result.cancelled) {
    if (result.timedOut) {
      const waitLabel =
        typeof result.timeoutSeconds === "number" && result.timeoutSeconds > 0
          ? ` after ${result.timeoutSeconds}s`
          : "";
      return {
        content: [
          {
            type: "text",
            text: `Questionnaire timed out${waitLabel} with no user response and no recommended default to auto-select (cancelled by fallback policy).`,
          },
        ],
        details: {
          cancelled: true,
          answers: [],
          timedOut: true,
          ...(typeof result.timeoutSeconds === "number"
            ? { timeoutSeconds: result.timeoutSeconds }
            : {}),
        },
      };
    }
    return {
      content: [{ type: "text", text: "User declined the questionnaire without answering." }],
      details: { cancelled: true, answers: [] },
    };
  }

  const lines: string[] = [];
  if (result.autoSubmitted) {
    const waitLabel =
      typeof result.timeoutSeconds === "number" && result.timeoutSeconds > 0
        ? ` after ${result.timeoutSeconds}s`
        : "";
    lines.push(
      `[Auto-selected on timeout${waitLabel} — not confirmed by the user; treat as policy default]`,
    );
  }
  const serializedAnswers: SerializedQuestionAnswer[] = [];

  for (const answer of result.answers) {
    const parts: string[] = [];
    if (answer.selectedOptions.length > 0) {
      parts.push(answer.selectedOptions.join(", "));
    }
    if (answer.customText) {
      parts.push(answer.customText);
    }

    const answerLine = parts.join(" | ") || "(no answer)";
    lines.push(`${answer.header} (${answer.question}): ${answerLine}`);
    if (answer.notes) {
      lines.push(`  Note: ${answer.notes}`);
    }

    serializedAnswers.push({
      questionIndex: answer.questionIndex,
      header: answer.header,
      question: answer.question,
      selectedOptions: answer.selectedOptions,
      ...(answer.customText ? { customText: answer.customText } : {}),
      ...(answer.notes ? { notes: answer.notes } : {}),
    });
  }

  if (result.globalNote) {
    lines.push(`Global note: ${result.globalNote}`);
  }

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      cancelled: false,
      answers: serializedAnswers,
      ...(result.autoSubmitted ? { autoSubmitted: true } : {}),
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(typeof result.timeoutSeconds === "number"
        ? { timeoutSeconds: result.timeoutSeconds }
        : {}),
      ...(result.globalNote ? { globalNote: result.globalNote } : {}),
    },
  };
}
