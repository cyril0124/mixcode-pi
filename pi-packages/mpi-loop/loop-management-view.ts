import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  fuzzyFilter,
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  formatInterval,
  formatRelativeTime,
  type LoopConflictMode,
  LoopInputError,
  MIN_INTERVAL_MS,
  parseIntervalToken,
  parseMaxRuns,
} from "./loop-helpers.js";

/** Theme surface used by the loop management overlay. */
type LoopTheme = Pick<Theme, "fg" | "bg">;

/** Minimal structural TSP types so pure Pi stays free of host-only imports. */
export interface TspNode {
  readonly id: string;
  readonly k: string;
  readonly p?: Record<string, unknown>;
  readonly c?: readonly TspNode[];
}

export interface TspEvent {
  readonly ev: string;
  readonly id?: string;
  readonly act?: string;
  readonly item?: string;
  readonly text?: string;
  readonly from?: number;
  readonly to?: number;
  readonly cursor?: number;
}

const TSP_OV_ID = "mpi.loop.ov";
const TSP_CLOSE_ID = `${TSP_OV_ID}.close`;
const TSP_SEARCH_ID = `${TSP_OV_ID}.search`;
const TSP_TABLE_ID = `${TSP_OV_ID}.table`;
const TSP_EDIT_INPUT_ID = `${TSP_OV_ID}.edit-input`;
const TSP_FOOT_ID = `${TSP_OV_ID}.foot`;

interface TspAwareInput {
  getValue(): string;
  setValue(value: string): void;
  getTspInputSnapshot?(): { readonly value: string; readonly cursor: number };
  applyTspRangeEdit?(from: number, to: number, text: string, cursor?: number): boolean;
  applyTspUndo?(): void;
}

function readInputSnapshot(input: Input): { readonly value: string; readonly cursor: number } {
  const aware = input as unknown as TspAwareInput;
  if (typeof aware.getTspInputSnapshot === "function") {
    return aware.getTspInputSnapshot();
  }
  const value = input.getValue();
  return { value, cursor: value.length };
}

function applyInputTspEdit(
  input: Input,
  from: number,
  to: number,
  inserted: string,
  cursor?: number,
): void {
  const aware = input as unknown as TspAwareInput;
  if (typeof aware.applyTspRangeEdit === "function") {
    aware.applyTspRangeEdit(from, to, inserted, cursor);
    return;
  }
  const cur = input.getValue();
  const s = Math.max(0, Math.min(cur.length, from));
  const e = Math.max(s, Math.min(cur.length, to));
  input.setValue(cur.slice(0, s) + inserted + cur.slice(e));
}

function applyInputTspUndo(input: Input): void {
  const aware = input as unknown as TspAwareInput;
  aware.applyTspUndo?.();
}

/** Top frame border row above the list search header and rows. */
const TOP_BORDER_ROWS = 1;

export interface LoopViewEntry {
  id: string;
  name: string;
  prompt: string;
  intervalLabel: string;
  fireCount: number;
  maxFireCount: number | null;
  nextRunAt: number;
  mode: LoopConflictMode;
  pending: boolean;
}

interface LoopManagementActions {
  getLoops: () => LoopViewEntry[];
  fire: (prompt: string) => void;
  setMode: (id: string, mode: LoopConflictMode) => void;
  setMaxFireCount: (id: string, maxFireCount: number | null) => void;
  setInterval?: (id: string, intervalMs: number) => void;
  setPrompt?: (id: string, prompt: string) => void;
  remove: (id: string) => void;
  clear: () => void;
}

type ConfirmState = { kind: "remove"; id: string; name: string } | { kind: "cleanup" };
type DetailEditorState = {
  kind: "count" | "interval" | "prompt";
  input: Input;
  error: string | null;
};

export class LoopManagementView implements Component {
  private loops: LoopViewEntry[];
  private query = "";
  private selectedIndex = 0;
  private mode: "list" | "detail" = "list";
  private detailLoopId: string | null = null;
  private promptScrollOffset = 0;
  private detailPromptLineCount = 0;
  private detailPromptRows = 1;
  private detailEditor: DetailEditorState | null = null;
  private confirm: ConfirmState | null = null;
  private searchFocused = false;
  private queryCursor = 0;
  private renderedRowLoopIndex: Array<number | undefined> = [];
  private pressedListIndex: number | undefined;

  constructor(
    private theme: LoopTheme,
    private requestRender: () => void,
    private done: () => void,
    /** Total panel rows, including borders, metadata and footer. */
    private getMaxHeight: () => number,
    private actions: LoopManagementActions,
    initialLoopId?: string,
  ) {
    this.loops = actions.getLoops();
    if (initialLoopId !== undefined) {
      const index = this.loops.findIndex((loop) => loop.id === initialLoopId);
      if (index >= 0) {
        this.selectedIndex = index;
        this.mode = "detail";
        this.detailLoopId = initialLoopId;
      }
    }
  }

  invalidate(): void {}

  private filteredLoops(): LoopViewEntry[] {
    return fuzzyFilter(
      this.loops,
      this.query,
      (loop) => `${loop.id} ${loop.name} ${loop.intervalLabel} ${loop.prompt}`,
    );
  }

  private selectedLoop(): LoopViewEntry | undefined {
    return this.filteredLoops()[this.selectedIndex];
  }

  private refresh(): void {
    this.loops = this.actions.getLoops();
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredLoops().length - 1));
    this.requestRender();
  }

  private moveSelection(delta: number): void {
    const count = this.filteredLoops().length;
    if (count === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + count) % count;
    this.requestRender();
  }

  handleInput(data: string): void {
    if (this.confirm) {
      this.handleConfirmInput(data);
      return;
    }
    if (this.mode === "detail") {
      this.handleDetailInput(data);
      return;
    }
    this.handleNormalInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.confirm || this.detailEditor) return undefined;

    if (event.type === "wheel" && event.wheelDelta) {
      if (this.mode === "detail") {
        this.scrollPrompt(event.wheelDelta);
        return { handled: true };
      }
      this.moveSelection(event.wheelDelta > 0 ? 1 : -1);
      return { handled: true };
    }

    if (this.mode !== "list") return undefined;

    const isPassiveMove = event.type === "move" && event.button === "none";
    if (event.type === "drag" || isPassiveMove) {
      this.pressedListIndex = undefined;
      return undefined;
    }

    const isPrimaryPressOrClick =
      event.button === "left" && (event.type === "press" || event.type === "click");
    if (!isPrimaryPressOrClick) return undefined;

    const row = Math.floor(event.y);
    const hitIndex =
      row >= 0 && row < this.renderedRowLoopIndex.length
        ? this.renderedRowLoopIndex[row]
        : undefined;

    if (event.type === "press") {
      if (hitIndex === undefined) return undefined;
      // Handle press so click fires on release without shifting selection early.
      this.pressedListIndex = hitIndex;
      return { handled: true, render: false };
    }

    const targetIndex = this.pressedListIndex ?? hitIndex;
    this.pressedListIndex = undefined;
    if (targetIndex === undefined) return undefined;

    const loop = this.filteredLoops()[targetIndex];
    if (!loop) return undefined;

    if (targetIndex === this.selectedIndex) {
      this.mode = "detail";
      this.detailLoopId = loop.id;
      this.promptScrollOffset = 0;
    } else {
      this.selectedIndex = targetIndex;
    }
    this.requestRender();
    return { handled: true };
  }

  private handleConfirmInput(data: string): void {
    const confirm = this.confirm;
    if (!confirm) return;
    this.confirm = null;
    if (matchesKey(data, "y")) {
      if (confirm.kind === "remove") this.actions.remove(confirm.id);
      else this.actions.clear();
      this.refresh();
      return;
    }
    // Every other key cancels without falling through to search or another action.
    this.requestRender();
  }

  private handleNormalInput(data: string): void {
    if (this.searchFocused) {
      if (matchesKey(data, "escape")) {
        this.searchFocused = false;
        this.requestRender();
        return;
      }
      if (matchesKey(data, "ctrl+c")) {
        this.done();
        return;
      }
      if (matchesKey(data, "down") || matchesKey(data, "tab")) {
        this.moveSelection(1);
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
        this.moveSelection(-1);
        return;
      }
      if (matchesKey(data, "enter")) {
        const loop = this.selectedLoop();
        if (loop) {
          this.searchFocused = false;
          this.mode = "detail";
          this.detailLoopId = loop.id;
          this.promptScrollOffset = 0;
          this.requestRender();
        }
        return;
      }
      if (matchesKey(data, "left")) {
        this.queryCursor = Math.max(0, this.queryCursor - 1);
        this.requestRender();
        return;
      }
      if (matchesKey(data, "right")) {
        this.queryCursor = Math.min(this.query.length, this.queryCursor + 1);
        this.requestRender();
        return;
      }
      if (matchesKey(data, "home")) {
        this.queryCursor = 0;
        this.requestRender();
        return;
      }
      if (matchesKey(data, "end")) {
        this.queryCursor = this.query.length;
        this.requestRender();
        return;
      }
      if (matchesKey(data, "ctrl+u")) {
        this.query = "";
        this.queryCursor = 0;
        this.selectedIndex = 0;
        this.requestRender();
        return;
      }
      if (data === "\u007f" || matchesKey(data, "backspace")) {
        if (this.queryCursor > 0) {
          this.query =
            this.query.slice(0, this.queryCursor - 1) + this.query.slice(this.queryCursor);
          this.queryCursor -= 1;
          this.selectedIndex = 0;
          this.requestRender();
        }
        return;
      }
      if (data.length > 0 && !/[\x00-\x1f\x7f]/.test(data)) {
        this.query =
          this.query.slice(0, this.queryCursor) + data + this.query.slice(this.queryCursor);
        this.queryCursor += data.length;
        this.selectedIndex = 0;
        this.requestRender();
      }
      return;
    }

    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.done();
      return;
    }
    if (this.loops.length === 0) return;
    if (matchesKey(data, "down") || matchesKey(data, "tab")) {
      this.moveSelection(1);
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, "enter")) {
      const loop = this.selectedLoop();
      if (loop) {
        this.mode = "detail";
        this.detailLoopId = loop.id;
        this.promptScrollOffset = 0;
        this.requestRender();
      }
      return;
    }
    if (matchesKey(data, "f")) {
      const loop = this.selectedLoop();
      if (loop) {
        this.actions.fire(loop.prompt);
        this.done();
      }
      return;
    }
    if (matchesKey(data, "x")) {
      const loop = this.selectedLoop();
      if (loop) {
        this.confirm = { kind: "remove", id: loop.id, name: loop.name };
        this.requestRender();
      }
      return;
    }
    if (matchesKey(data, "c")) {
      if (this.loops.length > 0) {
        this.confirm = { kind: "cleanup" };
        this.requestRender();
      }
      return;
    }
    if (matchesKey(data, "ctrl+u")) {
      this.query = "";
      this.queryCursor = 0;
      this.selectedIndex = 0;
      this.requestRender();
      return;
    }
    if (data === "\u007f" || matchesKey(data, "backspace")) {
      this.query = this.query.slice(0, -1);
      this.queryCursor = this.query.length;
      this.selectedIndex = 0;
      this.requestRender();
      return;
    }
    if (data.length > 0 && !/[\x00-\x1f\x7f]/.test(data)) {
      this.query += data;
      this.queryCursor = this.query.length;
      this.selectedIndex = 0;
      this.requestRender();
    }
  }

  private handleDetailInput(data: string): void {
    if (this.detailEditor) {
      this.detailEditor.input.handleInput(data);
      this.requestRender();
      return;
    }
    if (matchesKey(data, "q")) {
      this.done();
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "left")) {
      this.mode = "list";
      this.requestRender();
      return;
    }
    if (matchesKey(data, "c")) {
      const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
      if (loop) this.beginCountEdit(loop);
      return;
    }
    if (matchesKey(data, "i")) {
      const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
      if (loop && this.actions.setInterval) this.beginIntervalEdit(loop);
      return;
    }
    if (matchesKey(data, "p")) {
      const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
      if (loop && this.actions.setPrompt) this.beginPromptEdit(loop);
      return;
    }
    if (matchesKey(data, "m")) {
      const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
      if (loop) {
        const nextMode = loop.mode === "defer" ? "skip" : "defer";
        this.actions.setMode(loop.id, nextMode);
        this.refresh();
      }
      return;
    }
    if (matchesKey(data, "f")) {
      const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
      if (loop) {
        this.actions.fire(loop.prompt);
        this.done();
      }
      return;
    }
    if (matchesKey(data, "x")) {
      const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
      if (loop) {
        this.confirm = { kind: "remove", id: loop.id, name: loop.name };
        this.requestRender();
      }
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j")) {
      this.scrollPrompt(1);
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      this.scrollPrompt(-1);
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollPrompt(this.detailPromptRows);
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollPrompt(-this.detailPromptRows);
      return;
    }
    if (matchesKey(data, "ctrl+d")) {
      this.scrollPrompt(Math.max(1, Math.floor(this.detailPromptRows / 2)));
      return;
    }
    if (matchesKey(data, "ctrl+u")) {
      this.scrollPrompt(-Math.max(1, Math.floor(this.detailPromptRows / 2)));
      return;
    }
    if (matchesKey(data, "home") || data === "g") {
      this.promptScrollOffset = 0;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "end") || data === "G") {
      this.promptScrollOffset = Math.max(0, this.detailPromptLineCount - this.detailPromptRows);
      this.requestRender();
    }
  }

  private beginCountEdit(loop: LoopViewEntry): void {
    const input = new Input();
    input.focused = true;
    input.onEscape = () => {
      this.detailEditor = null;
    };
    input.onSubmit = (value) => {
      let maxFireCount: number | null;
      try {
        maxFireCount = parseMaxRuns(value.trim() || "unlimited", loop.fireCount);
      } catch (error) {
        if (!(error instanceof LoopInputError)) throw error;
        if (this.detailEditor) this.detailEditor.error = error.message;
        return;
      }
      this.actions.setMaxFireCount(loop.id, maxFireCount);
      this.detailEditor = null;
      this.refresh();
    };
    this.detailEditor = { kind: "count", input, error: null };
    this.requestRender();
  }

  private beginIntervalEdit(loop: LoopViewEntry): void {
    const input = new Input();
    input.focused = true;
    input.setValue(loop.intervalLabel);
    input.onEscape = () => {
      this.detailEditor = null;
    };
    input.onSubmit = (value) => {
      const trimmed = value.trim();
      const intervalMs = parseIntervalToken(trimmed);
      if (intervalMs === null) {
        if (this.detailEditor) {
          this.detailEditor.error = `Error: Invalid interval "${trimmed}". Use Ns/Nm/Nh/Nd (e.g. 30s, 5m).`;
        }
        return;
      }
      if (intervalMs < MIN_INTERVAL_MS) {
        if (this.detailEditor) {
          this.detailEditor.error = `Error: Interval must be at least ${formatInterval(MIN_INTERVAL_MS)}.`;
        }
        return;
      }
      this.actions.setInterval?.(loop.id, intervalMs);
      this.detailEditor = null;
      this.refresh();
    };
    this.detailEditor = { kind: "interval", input, error: null };
    this.requestRender();
  }

  private beginPromptEdit(loop: LoopViewEntry): void {
    const input = new Input();
    input.focused = true;
    const flatPrompt = loop.prompt.replace(/[\r\n]+/g, " ");
    input.setValue(flatPrompt);
    input.onEscape = () => {
      this.detailEditor = null;
    };
    input.onSubmit = (value) => {
      const trimmed = value.trim();
      if (!trimmed) {
        if (this.detailEditor) {
          this.detailEditor.error = "Error: Prompt cannot be empty.";
        }
        return;
      }
      this.actions.setPrompt?.(loop.id, trimmed);
      this.detailEditor = null;
      this.promptScrollOffset = 0;
      this.refresh();
    };
    this.detailEditor = { kind: "prompt", input, error: null };
    this.requestRender();
  }

  private scrollPrompt(delta: number): void {
    const maxOffset = Math.max(0, this.detailPromptLineCount - this.detailPromptRows);
    this.promptScrollOffset = Math.min(maxOffset, Math.max(0, this.promptScrollOffset + delta));
    this.requestRender();
  }

  render(width: number): string[] {
    this.renderedRowLoopIndex = [];
    const innerWidth = Math.max(0, width - 2);
    if (this.mode === "detail") return this.renderDetail(innerWidth, width);
    const footer = this.renderFooter(innerWidth, false);
    const bodyRows = this.availableBodyRows(footer.length);
    const header =
      this.loops.length > 0 && bodyRows >= 4
        ? [this.theme.fg("dim", ` Search: ${this.query || "_"}`), this.separator(innerWidth)]
        : [];
    const bodyStartRow = TOP_BORDER_ROWS + header.length;
    return this.renderPanel(
      [...header, ...this.renderRows(innerWidth, bodyRows - header.length, bodyStartRow)],
      footer,
      width,
      `Loops (${this.loops.length})`,
    );
  }

  private renderDetail(innerWidth: number, width: number): string[] {
    const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
    if (!loop) {
      this.mode = "list";
      return this.render(width);
    }
    if (this.detailEditor) {
      const { kind, input, error } = this.detailEditor;
      const errorLines = error
        ? wrapTextWithAnsi(error, Math.max(1, innerWidth - 2)).map((line) =>
            this.theme.fg("error", ` ${line}`),
          )
        : [];
      let infoLines: string[];
      let titleSuffix: string;
      if (kind === "count") {
        const current = loop.maxFireCount === null ? "unlimited" : String(loop.maxFireCount);
        infoLines = [
          ` Executed: ${loop.fireCount}  Current total: ${current}`,
          " Total runs (blank = unlimited):",
        ];
        titleSuffix = "Count";
      } else if (kind === "interval") {
        infoLines = [
          ` Current interval: ${loop.intervalLabel}  (min: ${formatInterval(MIN_INTERVAL_MS)})`,
          " New interval (e.g. 30s, 5m, 2h, 1d):",
        ];
        titleSuffix = "Interval";
      } else {
        infoLines = [
          loop.prompt.includes("\n")
            ? " Edit prompt (multiline flattened; use /loop prompt for newlines):"
            : " Edit prompt:",
        ];
        titleSuffix = "Prompt";
      }
      return this.renderPanel(
        [
          ...infoLines,
          ...input.render(Math.max(1, innerWidth - 2)).map((line) => ` ${line}`),
          ...errorLines,
        ],
        [this.fitHints(innerWidth, "Enter save", [], "esc cancel", "Enter  esc")],
        width,
        `Loop ${loop.id} - ${titleSuffix}`,
      );
    }
    const footer = this.renderFooter(innerWidth, true);
    const bodyRows = this.availableBodyRows(footer.length);
    const next = this.theme.fg(loop.pending ? "warning" : "accent", this.nextLabel(loop));
    // Drop secondary metadata on short terminals before sacrificing prompt rows.
    const metadata = [
      ` Next: ${next}  Runs: ${this.runCount(loop)}`,
      this.theme.fg("dim", ` Interval: ${loop.intervalLabel}  When busy: ${loop.mode}`),
    ].slice(0, Math.max(0, bodyRows - 4));
    const promptMargin = innerWidth >= 8 ? "  " : innerWidth >= 6 ? " " : "";
    const promptBoxWidth = Math.max(4, innerWidth - promptMargin.length * 2);
    const promptContentWidth = Math.max(1, promptBoxWidth - 4);
    const wrapped = wrapTextWithAnsi(loop.prompt, promptContentWidth);
    const promptLines = wrapped.length > 0 ? wrapped : [""];
    const hasSpacer = metadata.length > 0 && bodyRows - metadata.length >= 4;
    const promptRows = Math.max(1, bodyRows - metadata.length - (hasSpacer ? 1 : 0) - 2);
    this.promptScrollOffset = Math.min(
      this.promptScrollOffset,
      Math.max(0, promptLines.length - promptRows),
    );
    this.detailPromptLineCount = promptLines.length;
    this.detailPromptRows = promptRows;
    const visiblePrompt = promptLines.slice(
      this.promptScrollOffset,
      this.promptScrollOffset + promptRows,
    );
    const range = `${this.promptScrollOffset + 1}-${this.promptScrollOffset + visiblePrompt.length}/${promptLines.length}`;
    const fullHeader = `─ Prompt ${this.theme.fg("dim", `Lines ${range}`)} `;
    const compactHeader = `─ ${this.theme.fg("dim", range)} `;
    const headerMax = Math.max(0, promptBoxWidth - 2);
    const rawHeader =
      visibleWidth(fullHeader) <= headerMax
        ? fullHeader
        : visibleWidth(compactHeader) <= headerMax
          ? compactHeader
          : truncateToWidth(compactHeader, headerMax, "");
    const topFill = "─".repeat(Math.max(0, headerMax - visibleWidth(rawHeader)));
    const topBoxLine = `${promptMargin}┌${rawHeader}${topFill}┐`;
    const bottomBoxLine = `${promptMargin}└${"─".repeat(headerMax)}┘`;
    return this.renderPanel(
      [
        ...metadata,
        ...(hasSpacer ? [""] : []),
        topBoxLine,
        ...visiblePrompt.map((line) => `${promptMargin}│ ${this.pad(line, promptContentWidth)} │`),
        bottomBoxLine,
      ],
      footer,
      width,
      `Loop ${loop.id}`,
    );
  }

  private renderRows(width: number, rowBudget: number, bodyStartRow: number): string[] {
    if (this.loops.length === 0) {
      const lines = [
        this.theme.fg("dim", " No active loops."),
        this.theme.fg("dim", " Start one: /loop 5m <prompt>"),
        this.theme.fg("dim", " Example:   /loop 30m --max-runs 3 check deploy"),
      ];
      return lines.slice(0, Math.max(1, rowBudget));
    }
    const loops = this.filteredLoops();
    if (loops.length === 0) {
      return [this.theme.fg("dim", ` No loops matching "${this.query}" (Ctrl+U to clear)`)];
    }
    // Each selection is one complete two-line item; never clip its second row.
    const maxVisible = Math.min(15, Math.max(0, Math.floor(rowBudget / (rowBudget >= 6 ? 3 : 2))));
    if (maxVisible === 0) return [];
    const start = Math.min(
      Math.max(0, this.selectedIndex - maxVisible + 1),
      Math.max(0, loops.length - maxVisible),
    );
    const rows: string[] = [];
    for (const [index, loop] of loops.slice(start, start + maxVisible).entries()) {
      const itemIndex = start + index;
      const selected = itemIndex === this.selectedIndex;
      const nextLabel = this.nextLabel(loop);
      const rowWidth = Math.max(0, width - 1);
      const nextWidth = Math.min(visibleWidth(nextLabel), rowWidth);
      const summaryWidth = Math.max(0, rowWidth - nextWidth - 1);
      const prefix = `${selected ? "› " : "  "}#${loop.id} `;
      const promptBudget = Math.max(0, summaryWidth - visibleWidth(prefix));
      const summaryText = truncateToWidth(loop.prompt.replace(/[\r\n]+/g, " "), promptBudget, "…");
      const summary = `${prefix}${summaryText}`;
      const next = this.theme.fg(
        loop.pending ? "warning" : "accent",
        this.pad(nextLabel, nextWidth),
      );
      const top = summaryWidth > 0 ? `${this.pad(summary, summaryWidth)} ${next}` : next;
      const runs = `Runs: ${this.runCount(loop)}`;
      const interval = `Every ${loop.intervalLabel}`;
      const mode = `When busy: ${loop.mode}`;
      let metadata = `${interval}  ${runs}  ${mode}`;
      const metadataWidth = Math.max(0, width - 4);
      if (visibleWidth(metadata) > metadataWidth) metadata = `${interval}  ${runs}`;
      if (visibleWidth(metadata) > metadataWidth) metadata = runs;
      if (visibleWidth(metadata) > metadataWidth) {
        metadata = loop.maxFireCount === null ? `${loop.fireCount} runs` : this.runCount(loop);
      }
      const bottom = this.theme.fg("dim", `    ${metadata}`);
      for (const line of [top, bottom]) {
        const padded = this.pad(line, width);
        this.renderedRowLoopIndex[bodyStartRow + rows.length] = itemIndex;
        rows.push(selected ? this.theme.bg("selectedBg", padded) : padded);
      }
      if (index < maxVisible - 1 && rowBudget >= maxVisible * 3) {
        rows.push(this.pad("", width));
      }
    }
    return rows;
  }

  private nextLabel(loop: LoopViewEntry): string {
    return loop.pending ? "waiting" : formatRelativeTime(loop.nextRunAt);
  }

  private runCount(loop: LoopViewEntry): string {
    return loop.maxFireCount === null
      ? `${loop.fireCount}/unlimited`
      : `${loop.fireCount}/${loop.maxFireCount}`;
  }

  private renderFooter(width: number, detail: boolean): string[] {
    if (this.confirm) {
      const question =
        this.confirm.kind === "remove"
          ? `Remove loop "${this.confirm.name}"?`
          : `Remove all ${this.loops.length} loops?`;
      return [
        this.theme.fg("warning", this.pad(` ${question}`, width)),
        this.theme.fg(
          "warning",
          this.pad(
            width >= 34 ? " y confirm  any other key cancels" : "y yes  other cancel",
            width,
          ),
        ),
      ];
    }
    if (!detail) {
      if (this.loops.length === 0) {
        return [this.fitHints(width, "q/esc close", [], "", "q close")];
      }
      return [
        this.fitHints(
          width,
          "↑↓ select",
          ["Enter view", "f fire", "x remove", "c clear"],
          "q close",
          "↑↓  q close",
        ),
      ];
    }
    const navigation = this.fitHints(
      width,
      "↑↓/jk scroll",
      ["^D/U half", "g/G ends"],
      "q close",
      "↑↓/jk  q close",
    );
    if (this.getMaxHeight() < 10) return [navigation];
    const editHints = [
      ...(this.actions.setInterval ? ["i interval"] : []),
      ...(this.actions.setPrompt ? ["p prompt"] : []),
      "m mode",
      "f fire",
      "x remove",
    ];
    return ["", navigation, this.fitHints(width, "c runs", editHints, "←/esc back", "c  esc back")];
  }

  private fitHints(
    width: number,
    first: string,
    middle: string[],
    last: string,
    compact: string,
  ): string {
    const options = [...middle];
    const contentWidth = Math.max(0, width - 2);
    const join = () => [first, ...options, last].filter(Boolean).join("  ");
    let text = join();
    while (visibleWidth(text) > contentWidth && options.length > 0) {
      options.pop();
      text = join();
    }
    if (visibleWidth(text) > contentWidth) text = compact;
    return this.theme.fg("dim", this.pad(` ${text}`, width));
  }

  private availableBodyRows(footerRows: number): number {
    return Math.max(0, Math.floor(this.getMaxHeight()) - 2 - footerRows);
  }

  private separator(width: number): string {
    return this.theme.fg("border", "─".repeat(Math.max(0, width)));
  }

  private renderPanel(
    body: string[],
    footer: string[],
    width: number,
    panelTitle: string,
  ): string[] {
    const maxHeight = Math.max(0, Math.floor(this.getMaxHeight()));
    if (width <= 0 || maxHeight === 0) return [];
    if (width < 2 || maxHeight < 3) {
      return [...body, ...footer].slice(-maxHeight).map((line) => this.pad(line, width));
    }
    const innerWidth = width - 2;
    const footerRows = Math.min(footer.length, maxHeight - 2);
    const lines = [...body.slice(0, maxHeight - 2 - footerRows), ...footer.slice(-footerRows)];
    const title = ` ${panelTitle} `;
    const top = `${title}${"─".repeat(Math.max(0, innerWidth - visibleWidth(title)))}`;
    const border = (text: string) => this.theme.fg("border", text);
    return [
      `${border("┌")}${border(this.pad(top, innerWidth))}${border("┐")}`,
      ...lines.map((line) => `${border("│")}${this.pad(line, innerWidth)}${border("│")}`),
      `${border("└")}${this.separator(innerWidth)}${border("┘")}`,
    ];
  }

  private pad(text: string, width: number): string {
    const singleLine = text.replace(/[\r\n]+/g, " ");
    const clipped =
      visibleWidth(singleLine) <= width ? singleLine : truncateToWidth(singleLine, width, "…");
    return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  }

  getTspFocusId(): string | null {
    if (this.mode === "detail" && this.detailEditor) return TSP_EDIT_INPUT_ID;
    if (this.mode === "list" && this.searchFocused) return TSP_SEARCH_ID;
    return null;
  }

  renderTsp(context: { readonly cols: number; readonly rows: number }): TspNode {
    const isNarrow = context.cols < 84;
    if (this.mode === "detail") return this.renderDetailTsp(isNarrow, context.cols);
    return this.renderListTsp(isNarrow);
  }

  private renderListTsp(isNarrow: boolean): TspNode {
    const filtered = this.filteredLoops();
    const selected = filtered[this.selectedIndex];
    const bodyNodes: TspNode[] = [];

    if (this.loops.length > 0) {
      bodyNodes.push({
        id: TSP_SEARCH_ID,
        k: "input",
        p: {
          variant: "field",
          icon: "search",
          clear: true,
          text: this.query,
          cursor: Math.max(0, Math.min(this.queryCursor, this.query.length)),
          placeholder: "Filter active loops by id, interval, or prompt…",
          aria: "Filter active loops",
        },
      });
    }

    if (this.confirm) {
      const question =
        this.confirm.kind === "remove"
          ? `Remove loop "${this.confirm.name}"?`
          : `Remove all ${this.loops.length} active loops?`;
      bodyNodes.push(this.renderConfirmCardTsp(question));
    }

    if (this.loops.length === 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.empty`,
        k: "empty",
        p: {
          icon: "repeat",
          title: "No active loops",
          text: "Start one with /loop 5m <prompt> or /loop 30m --max-runs 3 <prompt>.",
        },
      });
    } else if (filtered.length === 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.nomatch`,
        k: "empty",
        p: {
          variant: "inline",
          frame: true,
          icon: "search",
          title: "No matching loops",
          text: `No active loops match "${this.query}".`,
        },
        c: [
          {
            id: `${TSP_OV_ID}.nomatch.clear`,
            k: "button",
            p: {
              text: "Clear filter",
              size: "sm",
              variant: "quiet",
              actions: { click: "clear-filter" },
            },
          },
        ],
      });
    } else {
      bodyNodes.push({
        id: TSP_TABLE_ID,
        k: "table",
        p: {
          selectable: true,
          ...(selected ? { selected: selected.id } : {}),
          cols: [
            { id: "id", head: "ID", mono: true, priority: 3 },
            { id: "prompt", head: "Prompt", grow: 1, truncate: "end", priority: 5 },
            { id: "interval", head: "Interval", mono: true, priority: 2 },
            { id: "mode", head: "Busy", priority: 1 },
            { id: "next", head: "Next", align: "end", priority: 4 },
            { id: "runs", head: "Runs", align: "end", mono: true, priority: 3 },
          ],
          rows: filtered.map((loop) => ({
            id: loop.id,
            cells: {
              id: `#${loop.id}`,
              prompt: loop.prompt.replace(/\s+/g, " ").trim(),
              interval: `Every ${loop.intervalLabel}`,
              mode: {
                badge: {
                  text: loop.mode,
                  tone: loop.mode === "defer" ? "accent" : "neutral",
                },
              },
              next: {
                badge: {
                  text: this.nextLabel(loop),
                  tone: loop.pending ? "warning" : "accent",
                },
              },
              runs: this.runCount(loop),
            },
          })),
        },
      });

      if (selected) {
        const promptPreview = selected.prompt.replace(/\s+/g, " ").trim();
        bodyNodes.push({
          id: `${TSP_OV_ID}.preview`,
          k: "col",
          p: { role: "mpi.dlg.preview", gap: "xs" },
          c: [
            {
              id: `${TSP_OV_ID}.preview.head`,
              k: "row",
              p: { role: "mpi.dlg.preview.head", gap: "sm", align: "center" },
              c: [
                {
                  id: `${TSP_OV_ID}.preview.name`,
                  k: "text",
                  p: {
                    spans: [{ t: `Loop #${selected.id} · ${selected.name}`, s: "strong" }],
                    truncate: "end",
                    grow: 1,
                  },
                },
                {
                  id: `${TSP_OV_ID}.preview.meta`,
                  k: "text",
                  p: {
                    spans: [
                      {
                        t: `Every ${selected.intervalLabel} · Runs ${this.runCount(selected)}`,
                        s: "muted",
                      },
                    ],
                    wrap: "none",
                  },
                },
              ],
            },
            {
              id: `${TSP_OV_ID}.preview.prompt`,
              k: "text",
              p: {
                text:
                  promptPreview.length > 220 ? `${promptPreview.slice(0, 219)}…` : promptPreview,
                wrap: "word",
              },
            },
            {
              id: `${TSP_OV_ID}.preview.acts`,
              k: "row",
              p: { gap: "xs", align: "center" },
              c: [
                {
                  id: `${TSP_OV_ID}.act.inspect`,
                  k: "button",
                  p: {
                    text: "Inspect",
                    size: "sm",
                    variant: "default",
                    keys: ["enter"],
                    actions: { click: "inspect" },
                  },
                },
                {
                  id: `${TSP_OV_ID}.act.fire`,
                  k: "button",
                  p: {
                    text: "Fire Now",
                    icon: "play",
                    size: "sm",
                    variant: "primary",
                    keys: ["f"],
                    actions: { click: "fire" },
                  },
                },
                {
                  id: `${TSP_OV_ID}.act.remove`,
                  k: "button",
                  p: {
                    text: "Remove",
                    icon: "trash",
                    size: "sm",
                    variant: "danger",
                    keys: ["x"],
                    actions: { click: "remove-arm" },
                  },
                },
              ],
            },
          ],
        });
      }
    }

    return {
      id: TSP_OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: isNarrow ? "full" : "lg",
        modal: true,
        role: "mpi.dlg.sheet",
        ...(isNarrow ? { mark: "narrow" } : {}),
        icon: "repeat",
        head: "Loops",
        meta: `${this.loops.length} active`,
        end: TSP_CLOSE_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "close" },
      },
      c: [
        {
          id: TSP_CLOSE_ID,
          k: "button",
          p: {
            icon: "x",
            variant: "quiet",
            size: "sm",
            aria: "Close loops manager",
            title: "Close (Esc)",
            actions: { click: "close" },
          },
        },
        ...bodyNodes,
        {
          id: TSP_FOOT_ID,
          k: "row",
          p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
          c: [
            ...(!isNarrow
              ? [
                  {
                    id: `${TSP_OV_ID}.hint`,
                    k: "text",
                    p: {
                      role: "mpi.dlg.sub",
                      text:
                        this.loops.length > 0
                          ? "↑↓ select · Enter inspect · f fire · x remove · c clear · q close"
                          : "Esc / q close",
                      truncate: "end",
                      grow: 1,
                      min: { w: "0ch" },
                    },
                  } satisfies TspNode,
                ]
              : [{ id: `${TSP_OV_ID}.foot-sp`, k: "spacer", p: { size: "xs", grow: 1 } }]),
            ...(this.loops.length > 0
              ? [
                  {
                    id: `${TSP_OV_ID}.clear`,
                    k: "button",
                    p: {
                      text: "Clear All",
                      icon: "trash",
                      variant: "quiet",
                      keys: ["c"],
                      actions: { click: "cleanup-arm" },
                    },
                  } satisfies TspNode,
                ]
              : []),
            {
              id: `${TSP_OV_ID}.done`,
              k: "button",
              p: { text: "Close", variant: "quiet", keys: ["esc"], actions: { click: "close" } },
            },
          ],
        },
      ],
    };
  }

  private renderDetailTsp(isNarrow: boolean, cols: number): TspNode {
    const loop = this.loops.find((entry) => entry.id === this.detailLoopId);
    if (!loop) {
      this.mode = "list";
      return this.renderListTsp(isNarrow);
    }

    if (this.detailEditor) {
      const { kind, input, error } = this.detailEditor;
      const { value, cursor } = readInputSnapshot(input);
      const titleSuffix = kind === "count" ? "Runs" : kind === "interval" ? "Interval" : "Prompt";
      const label =
        kind === "count"
          ? "Total runs (blank = unlimited)"
          : kind === "interval"
            ? `New interval (min ${formatInterval(MIN_INTERVAL_MS)}, e.g. 30s, 5m, 2h)`
            : loop.prompt.includes("\n")
              ? "Edit prompt (multiline flattened; use /loop prompt for newlines)"
              : "Edit prompt";
      const contextPairs =
        kind === "count"
          ? [
              { k: "Executed", v: String(loop.fireCount) },
              {
                k: "Current limit",
                v: loop.maxFireCount === null ? "unlimited" : String(loop.maxFireCount),
              },
            ]
          : kind === "interval"
            ? [{ k: "Current interval", v: loop.intervalLabel }]
            : [{ k: "Loop", v: `#${loop.id} · ${loop.name}` }];

      return {
        id: TSP_OV_ID,
        k: "overlay",
        p: {
          anchor: "center",
          size: isNarrow ? "full" : "md",
          modal: true,
          role: "mpi.dlg.sheet",
          ...(isNarrow ? { mark: "narrow" } : {}),
          icon: "pen",
          head: `Loop #${loop.id} — ${titleSuffix}`,
          meta: loop.name,
          end: TSP_CLOSE_ID,
          foot: TSP_FOOT_ID,
          actions: { outside: "edit-cancel" },
        },
        c: [
          {
            id: TSP_CLOSE_ID,
            k: "button",
            p: {
              icon: "x",
              variant: "quiet",
              size: "sm",
              aria: "Cancel edit",
              actions: { click: "edit-cancel" },
            },
          },
          {
            id: `${TSP_OV_ID}.edit.kv`,
            k: "kv",
            p: { role: "mpi.dlg.kv", items: contextPairs },
          },
          {
            id: `${TSP_OV_ID}.edit.label`,
            k: "text",
            p: { role: "mpi.dlg.prompt", text: label },
          },
          {
            id: TSP_EDIT_INPUT_ID,
            k: "input",
            p: {
              variant: "field",
              clear: true,
              mono: kind !== "prompt",
              text: value,
              cursor: Math.max(0, Math.min(cursor, value.length)),
              placeholder:
                kind === "count"
                  ? "e.g. 5 or leave blank for unlimited"
                  : kind === "interval"
                    ? "e.g. 30s, 5m, 2h"
                    : "Enter loop prompt…",
              aria: label,
            },
          },
          ...(error
            ? [
                {
                  id: `${TSP_OV_ID}.edit.err`,
                  k: "card",
                  p: { tone: "error", icon: "warn", head: error },
                } satisfies TspNode,
              ]
            : []),
          {
            id: TSP_FOOT_ID,
            k: "row",
            p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
            c: [
              {
                id: `${TSP_OV_ID}.edit.cancel`,
                k: "button",
                p: {
                  text: "Cancel",
                  variant: "quiet",
                  keys: ["esc"],
                  actions: { click: "edit-cancel" },
                },
              },
              { id: `${TSP_OV_ID}.edit-sp`, k: "spacer", p: { size: "xs", grow: 1 } },
              {
                id: `${TSP_OV_ID}.edit.save`,
                k: "button",
                p: {
                  text: "Save",
                  icon: "check",
                  variant: "primary",
                  keys: ["enter"],
                  actions: { click: "edit-save" },
                },
              },
            ],
          },
        ],
      };
    }

    const bodyNodes: TspNode[] = [];
    if (this.confirm) {
      bodyNodes.push(this.renderConfirmCardTsp(`Remove loop "${loop.name}"?`));
    }

    bodyNodes.push({
      id: `${TSP_OV_ID}.detail.kv`,
      k: "kv",
      p: {
        role: "mpi.dlg.kv",
        items: [
          { k: "Loop", v: [{ t: `#${loop.id} · ${loop.name}`, s: "strong" }] },
          {
            k: "Next run",
            v: [{ t: this.nextLabel(loop), s: loop.pending ? "warning strong" : "accent strong" }],
          },
          { k: "Interval", v: [{ t: `Every ${loop.intervalLabel}`, s: "code" }] },
          { k: "Runs", v: this.runCount(loop) },
          {
            k: "When busy",
            v: loop.mode === "defer" ? "defer (run once idle)" : "skip (wait next tick)",
          },
        ],
      },
    });

    bodyNodes.push({
      id: `${TSP_OV_ID}.detail.edits`,
      k: "row",
      p: { gap: "xs", align: "center" },
      c: [
        {
          id: `${TSP_OV_ID}.btn.count`,
          k: "button",
          p: {
            text: "Edit Runs",
            size: "sm",
            variant: "default",
            keys: ["c"],
            actions: { click: "edit-count" },
          },
        },
        ...(this.actions.setInterval
          ? [
              {
                id: `${TSP_OV_ID}.btn.interval`,
                k: "button",
                p: {
                  text: "Edit Interval",
                  size: "sm",
                  variant: "default",
                  keys: ["i"],
                  actions: { click: "edit-interval" },
                },
              } satisfies TspNode,
            ]
          : []),
        ...(this.actions.setPrompt
          ? [
              {
                id: `${TSP_OV_ID}.btn.prompt`,
                k: "button",
                p: {
                  text: "Edit Prompt",
                  icon: "pen",
                  size: "sm",
                  variant: "default",
                  keys: ["p"],
                  actions: { click: "edit-prompt" },
                },
              } satisfies TspNode,
            ]
          : []),
        {
          id: `${TSP_OV_ID}.btn.mode`,
          k: "button",
          p: {
            text: `Busy: ${loop.mode}`,
            size: "sm",
            variant: "quiet",
            keys: ["m"],
            actions: { click: "toggle-mode" },
          },
        },
      ],
    });

    const wrapWidth = isNarrow ? Math.max(24, cols - 10) : 72;
    const wrappedPrompt = wrapTextWithAnsi(loop.prompt, wrapWidth);
    const promptLines = wrappedPrompt.length > 0 ? wrappedPrompt : [""];
    const promptRows = isNarrow ? 9 : 12;
    this.detailPromptLineCount = promptLines.length;
    this.detailPromptRows = promptRows;
    this.promptScrollOffset = Math.min(
      this.promptScrollOffset,
      Math.max(0, promptLines.length - promptRows),
    );
    const visiblePrompt = promptLines.slice(
      this.promptScrollOffset,
      this.promptScrollOffset + promptRows,
    );
    const promptHead =
      promptLines.length > promptRows
        ? `Prompt · Lines ${this.promptScrollOffset + 1}-${this.promptScrollOffset + visiblePrompt.length}/${promptLines.length}`
        : "Prompt";

    bodyNodes.push({
      id: `${TSP_OV_ID}.detail.prompt`,
      k: "col",
      p: { role: "mpi.dlg.preview", gap: "xs" },
      c: [
        {
          id: `${TSP_OV_ID}.detail.prompt.head`,
          k: "text",
          p: { role: "mpi.dlg.preview.head", text: promptHead },
        },
        {
          id: `${TSP_OV_ID}.detail.prompt.text`,
          k: "text",
          p: {
            text: promptLines.length > promptRows ? visiblePrompt.join("\n") : loop.prompt,
            wrap: "word",
            selectable: true,
          },
        },
      ],
    });

    return {
      id: TSP_OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: isNarrow ? "full" : "lg",
        modal: true,
        role: "mpi.dlg.sheet",
        ...(isNarrow ? { mark: "narrow" } : {}),
        icon: "repeat",
        head: `Loop #${loop.id}`,
        meta: loop.name,
        end: TSP_CLOSE_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "close" },
      },
      c: [
        {
          id: TSP_CLOSE_ID,
          k: "button",
          p: {
            icon: "x",
            variant: "quiet",
            size: "sm",
            aria: "Close loops manager",
            actions: { click: "close" },
          },
        },
        ...bodyNodes,
        {
          id: TSP_FOOT_ID,
          k: "row",
          p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
          c: [
            {
              id: `${TSP_OV_ID}.back`,
              k: "button",
              p: { text: "Back", variant: "quiet", keys: ["esc"], actions: { click: "back" } },
            },
            { id: `${TSP_OV_ID}.detail-sp`, k: "spacer", p: { size: "xs", grow: 1 } },
            {
              id: `${TSP_OV_ID}.detail.fire`,
              k: "button",
              p: {
                text: "Fire Now",
                icon: "play",
                variant: "primary",
                keys: ["f"],
                actions: { click: "fire" },
              },
            },
            {
              id: `${TSP_OV_ID}.detail.remove`,
              k: "button",
              p: {
                text: "Remove",
                icon: "trash",
                variant: "danger",
                keys: ["x"],
                actions: { click: "remove-arm" },
              },
            },
          ],
        },
      ],
    };
  }

  private renderConfirmCardTsp(question: string): TspNode {
    return {
      id: `${TSP_OV_ID}.confirm`,
      k: "card",
      p: {
        tone: "warning",
        icon: "warn",
        head: question,
        end: `${TSP_OV_ID}.confirm.btns`,
      },
      c: [
        {
          id: `${TSP_OV_ID}.confirm.btns`,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            {
              id: `${TSP_OV_ID}.confirm.no`,
              k: "button",
              p: {
                text: "Cancel",
                size: "sm",
                variant: "quiet",
                actions: { click: "confirm-cancel" },
              },
            },
            {
              id: `${TSP_OV_ID}.confirm.yes`,
              k: "button",
              p: {
                text: "Confirm",
                size: "sm",
                variant: "danger",
                keys: ["y"],
                actions: { click: "confirm-yes" },
              },
            },
          ],
        },
      ],
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    const id = typeof event.id === "string" ? event.id : "";

    if (id === TSP_SEARCH_ID) {
      if (event.ev === "focus") {
        this.searchFocused = true;
        this.queryCursor = this.query.length;
        this.requestRender();
        return true;
      }
      if (event.ev === "blur") {
        this.searchFocused = false;
        this.requestRender();
        return true;
      }
      if (event.ev === "edit") {
        const from = Math.max(0, Math.min(this.query.length, event.from ?? 0));
        const to = Math.max(from, Math.min(this.query.length, event.to ?? from));
        const inserted = typeof event.text === "string" ? event.text : "";
        const nextQuery = this.query.slice(0, from) + inserted + this.query.slice(to);
        const changed = nextQuery !== this.query;
        this.query = nextQuery;
        this.queryCursor =
          typeof event.cursor === "number"
            ? Math.max(0, Math.min(this.query.length, event.cursor))
            : from + inserted.length;
        this.searchFocused = true;
        if (changed) this.selectedIndex = 0;
        this.requestRender();
        return true;
      }
      if (event.ev === "action" && event.act === "clear") {
        this.query = "";
        this.queryCursor = 0;
        this.selectedIndex = 0;
        this.requestRender();
        return true;
      }
      if (event.ev === "submit") {
        const loop = this.selectedLoop();
        if (loop) {
          this.searchFocused = false;
          this.mode = "detail";
          this.detailLoopId = loop.id;
          this.promptScrollOffset = 0;
          this.requestRender();
        }
        return true;
      }
      return false;
    }

    if (id === TSP_EDIT_INPUT_ID && this.detailEditor) {
      if (event.ev === "edit") {
        const inserted = typeof event.text === "string" ? event.text : "";
        applyInputTspEdit(
          this.detailEditor.input,
          event.from ?? 0,
          event.to ?? event.from ?? 0,
          inserted,
          event.cursor,
        );
        this.detailEditor.error = null;
        this.requestRender();
        return true;
      }
      if (event.ev === "undo") {
        applyInputTspUndo(this.detailEditor.input);
        this.detailEditor.error = null;
        this.requestRender();
        return true;
      }
      if (event.ev === "action" && event.act === "clear") {
        this.detailEditor.input.setValue("");
        this.detailEditor.error = null;
        this.requestRender();
        return true;
      }
      if (event.ev === "submit") {
        this.detailEditor.input.onSubmit?.(this.detailEditor.input.getValue());
        this.requestRender();
        return true;
      }
      return false;
    }

    if (
      id === TSP_TABLE_ID &&
      (event.ev === "select" || event.ev === "activate") &&
      typeof event.item === "string"
    ) {
      const idx = this.filteredLoops().findIndex((loop) => loop.id === event.item);
      if (idx < 0) return false;
      this.selectedIndex = idx;
      if (event.ev === "activate") {
        this.searchFocused = false;
        this.mode = "detail";
        this.detailLoopId = event.item;
        this.promptScrollOffset = 0;
      }
      this.requestRender();
      return true;
    }

    if (event.ev === "action" && typeof event.act === "string") {
      const activeLoop =
        this.mode === "detail"
          ? this.loops.find((entry) => entry.id === this.detailLoopId)
          : this.selectedLoop();
      switch (event.act) {
        case "clear-filter": {
          this.query = "";
          this.queryCursor = 0;
          this.searchFocused = false;
          this.selectedIndex = 0;
          this.requestRender();
          return true;
        }
        case "inspect": {
          if (activeLoop) {
            this.searchFocused = false;
            this.mode = "detail";
            this.detailLoopId = activeLoop.id;
            this.promptScrollOffset = 0;
            this.requestRender();
          }
          return true;
        }
        case "back": {
          this.mode = "list";
          this.detailEditor = null;
          this.confirm = null;
          this.requestRender();
          return true;
        }
        case "fire": {
          if (activeLoop) {
            this.actions.fire(activeLoop.prompt);
            this.done();
          }
          return true;
        }
        case "remove-arm": {
          if (activeLoop) {
            this.confirm = { kind: "remove", id: activeLoop.id, name: activeLoop.name };
            this.requestRender();
          }
          return true;
        }
        case "cleanup-arm": {
          if (this.loops.length > 0) {
            this.confirm = { kind: "cleanup" };
            this.requestRender();
          }
          return true;
        }
        case "confirm-cancel": {
          this.confirm = null;
          this.requestRender();
          return true;
        }
        case "confirm-yes": {
          const confirm = this.confirm;
          this.confirm = null;
          if (confirm?.kind === "remove") this.actions.remove(confirm.id);
          else if (confirm?.kind === "cleanup") this.actions.clear();
          this.refresh();
          return true;
        }
        case "edit-count": {
          if (activeLoop) this.beginCountEdit(activeLoop);
          return true;
        }
        case "edit-interval": {
          if (activeLoop && this.actions.setInterval) this.beginIntervalEdit(activeLoop);
          return true;
        }
        case "edit-prompt": {
          if (activeLoop && this.actions.setPrompt) this.beginPromptEdit(activeLoop);
          return true;
        }
        case "edit-cancel": {
          this.detailEditor = null;
          this.requestRender();
          return true;
        }
        case "edit-save": {
          if (this.detailEditor) {
            this.detailEditor.input.onSubmit?.(this.detailEditor.input.getValue());
            this.requestRender();
          }
          return true;
        }
        case "toggle-mode": {
          if (activeLoop) {
            const nextMode = activeLoop.mode === "defer" ? "skip" : "defer";
            this.actions.setMode(activeLoop.id, nextMode);
            this.refresh();
          }
          return true;
        }
        case "close": {
          this.done();
          return true;
        }
      }
    }

    return false;
  }
}
