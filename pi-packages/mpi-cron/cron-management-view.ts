/**
 * mpi-cron: the `/cron` management overlay.
 *
 * Keyboard-first, in the shape of the other MixCode management views: arrows and
 * j/k move, Enter opens a job, n starts the create wizard, space pauses or
 * resumes, d removes, f fires now, c cleans up finished jobs. Destructive keys
 * ask for `y` first.
 */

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
  CronParseError,
  describeSchedule,
  formatRunCount,
  formatSince,
  formatUntil,
  parseSchedule,
} from "./cron-engine.js";
import {
  nextCronRefreshMs,
  sortJobs,
  statusGlyph,
  type TspEvent,
  type TspNode,
} from "./cron-widget.js";
import type { CronJob, CronJobInput } from "./types.js";

const TSP_OV_ID = "mpi.cron.ov";
const TSP_HEAD_END_ID = `${TSP_OV_ID}.head-end`;
const TSP_CLOSE_ID = `${TSP_OV_ID}.close`;
const TSP_SEARCH_ID = `${TSP_OV_ID}.search`;
const TSP_TABLE_ID = `${TSP_OV_ID}.table`;
const TSP_ADD_INPUT_ID = `${TSP_OV_ID}.add-input`;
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

type CronTheme = Pick<Theme, "fg" | "bg">;

/** Top frame border row above the list search header and rows. */
const TOP_BORDER_ROWS = 1;

export interface CronViewActions {
  /** Current job list; re-read on every refresh so the view never goes stale. */
  getJobs: () => CronJob[];
  /** Create a new job. */
  add: (input: CronJobInput) => Promise<CronJob> | CronJob;
  /** Resume or pause a job. */
  setEnabled: (id: string, enabled: boolean) => Promise<void> | void;
  /** Fire a job now, still honouring the store claim. */
  fireNow: (id: string) => Promise<void> | void;
  remove: (id: string) => Promise<void> | void;
  /** Delete jobs whose run is finished. */
  cleanup: () => Promise<number> | number;
}

type ConfirmState = { kind: "remove"; id: string; name: string } | { kind: "cleanup" };

/** Steps in the inline job-creation flow. */
type AddStep = "schedule" | "prompt" | "name";

interface AddState {
  step: AddStep;
  input: Input;
  /** Accumulated fields. */
  schedule?: string;
  prompt?: string;
  /** Error shown below the input on a validation failure. */
  error: string | null;
}

export class CronManagementView implements Component {
  private jobs: CronJob[];
  private query = "";
  private selectedIndex = 0;
  private mode: "list" | "detail" = "list";
  private detailJobId: string | null = null;
  private promptScrollOffset = 0;
  private detailPromptLineCount = 0;
  private detailPromptRows = 1;
  private confirm: ConfirmState | null = null;
  private adding: AddState | null = null;
  private status: string | null = null;
  private busy = false;
  private searchFocused = false;
  private queryCursor = 0;
  private renderedRowJobIndex: Array<number | undefined> = [];
  private pressedListIndex: number | undefined;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private theme: CronTheme,
    private requestRender: () => void,
    private done: () => void,
    /** Total panel rows available, including borders and footer. */
    private getMaxHeight: () => number,
    private actions: CronViewActions,
    initialJobId?: string,
  ) {
    this.jobs = sortJobs(actions.getJobs());
    if (initialJobId !== undefined) {
      const index = this.jobs.findIndex((job) => job.id === initialJobId);
      if (index >= 0) {
        this.selectedIndex = index;
        this.mode = "detail";
        this.detailJobId = initialJobId;
      }
    }
    this.scheduleRefresh();
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed = true;
    this.clearRefreshTimer();
  }

  /** Sync external job updates (e.g. a job firing while `/cron` is open) without disrupting active edits. */
  refreshExternal(): void {
    if (this.disposed || this.busy || this.adding) return;
    this.syncJobs();
    this.requestRender();
    this.scheduleRefresh();
  }

  private close(): void {
    this.dispose();
    this.done();
  }

  private clearRefreshTimer(): void {
    if (!this.refreshTimer) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private scheduleRefresh(): void {
    this.clearRefreshTimer();
    if (this.disposed) return;
    const delayMs = nextCronRefreshMs(this.jobs, Date.now(), { includeLastRun: true });
    if (delayMs === null) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.disposed) return;
      if (!this.adding && !this.busy) {
        this.syncJobs();
        this.requestRender();
      }
      this.scheduleRefresh();
    }, delayMs);
    this.refreshTimer.unref?.();
  }

  private syncJobs(): void {
    const prevSelectedId = this.selectedJob()?.id;
    this.jobs = sortJobs(this.actions.getJobs());
    const filtered = this.filteredJobs();
    if (prevSelectedId !== undefined) {
      const nextIndex = filtered.findIndex((job) => job.id === prevSelectedId);
      if (nextIndex >= 0) {
        this.selectedIndex = nextIndex;
        return;
      }
    }
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, filtered.length - 1));
  }

  private filteredJobs(): CronJob[] {
    return fuzzyFilter(
      this.jobs,
      this.query,
      (job) => `${job.name} ${job.id} ${job.prompt} ${describeSchedule(job.schedule)}`,
    );
  }

  private selectedJob(): CronJob | undefined {
    return this.filteredJobs()[this.selectedIndex];
  }

  private detailJob(): CronJob | undefined {
    return this.jobs.find((job) => job.id === this.detailJobId);
  }

  private refresh(): void {
    this.syncJobs();
    this.requestRender();
    this.scheduleRefresh();
  }

  private moveSelection(delta: number): void {
    const count = this.filteredJobs().length;
    if (count === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + count) % count;
    this.requestRender();
  }

  /** Run an action that awaits the store, then re-read and repaint. */
  private async run(action: () => Promise<void> | void, busy: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.status = busy;
    this.requestRender();
    try {
      await action();
      this.status = null;
    } catch (error) {
      this.status = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  handleInput(data: string): void {
    if (this.adding) {
      this.handleAddInput(data);
      return;
    }
    if (this.confirm) {
      this.handleConfirmInput(data);
      return;
    }
    if (this.mode === "detail") {
      this.handleDetailInput(data);
      return;
    }
    this.handleListInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.adding || this.confirm) return undefined;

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
      row >= 0 && row < this.renderedRowJobIndex.length ? this.renderedRowJobIndex[row] : undefined;

    if (event.type === "press") {
      if (hitIndex === undefined) return undefined;
      // Handle press so click fires on release without shifting selection early.
      this.pressedListIndex = hitIndex;
      return { handled: true, render: false };
    }

    const targetIndex = this.pressedListIndex ?? hitIndex;
    this.pressedListIndex = undefined;
    if (targetIndex === undefined) return undefined;

    const job = this.filteredJobs()[targetIndex];
    if (!job) return undefined;

    if (targetIndex === this.selectedIndex) {
      this.openDetail(job.id);
    } else {
      this.selectedIndex = targetIndex;
      this.requestRender();
    }
    return { handled: true };
  }

  private openDetail(jobId: string): void {
    this.searchFocused = false;
    this.mode = "detail";
    this.detailJobId = jobId;
    this.promptScrollOffset = 0;
    this.status = null;
    this.requestRender();
  }

  private beginAdd(): void {
    const input = new Input({
      prompt: "›  ",
      placeholder: "e.g.  0 9 * * *   every 5m   +30s   2026-10-01T09:00",
    });
    input.focused = true;
    input.onEscape = () => {
      this.adding = null;
      this.requestRender();
    };
    input.onSubmit = (value) => this.advanceAdd(value.trim());
    this.searchFocused = false;
    this.adding = { step: "schedule", input, error: null };
    this.requestRender();
  }

  private stepAddBack(): void {
    const state = this.adding;
    if (!state) return;
    if (state.step === "schedule") {
      this.adding = null;
      this.requestRender();
      return;
    }
    if (state.step === "prompt") {
      const prev = state.schedule ?? "";
      this.beginAdd();
      if (this.adding && prev) {
        this.adding.input.setValue(prev);
        this.requestRender();
      }
      return;
    }
    const prevPrompt = state.prompt ?? "";
    state.step = "prompt";
    state.error = null;
    state.input = new Input({
      prompt: "›  ",
      placeholder: "Text sent as a user message when the job fires.",
    });
    state.input.focused = true;
    if (prevPrompt) state.input.setValue(prevPrompt);
    state.input.onEscape = () => this.beginAdd();
    state.input.onSubmit = (v) => this.advanceAdd(v.trim());
    this.requestRender();
  }

  private advanceAdd(value: string): void {
    const state = this.adding;
    if (!state) return;

    if (state.step === "schedule") {
      if (!value) return;
      try {
        parseSchedule(value, Date.now());
      } catch (error) {
        state.error = error instanceof CronParseError ? error.message : String(error);
        this.requestRender();
        return;
      }
      state.schedule = value;
      state.error = null;
      state.step = "prompt";
      state.input = new Input({
        prompt: "›  ",
        placeholder: "Text sent as a user message when the job fires.",
      });
      state.input.focused = true;
      state.input.onEscape = () => {
        // Go back to schedule step.
        this.beginAdd();
      };
      state.input.onSubmit = (v) => this.advanceAdd(v.trim());
      this.requestRender();
      return;
    }

    if (state.step === "prompt") {
      if (!value) return;
      state.prompt = value;
      state.error = null;
      state.step = "name";
      state.input = new Input({
        prompt: "›  ",
        placeholder: "optional, blank uses the first words of the prompt",
      });
      state.input.focused = true;
      state.input.onEscape = () => {
        // Go back to prompt step.
        if (state.schedule) {
          state.step = "prompt";
          state.input = new Input({
            prompt: "›  ",
            placeholder: "Text sent as a user message when the job fires.",
          });
          state.input.focused = true;
          state.input.onEscape = () => this.beginAdd();
          state.input.onSubmit = (v) => this.advanceAdd(v.trim());
        }
        this.requestRender();
      };
      state.input.onSubmit = (v) => this.advanceAdd(v.trim());
      this.requestRender();
      return;
    }

    if (state.step === "name") {
      // Name is optional: blank triggers auto-naming from hub.add.
      const name = value || undefined;
      const input: CronJobInput = {
        name,
        schedule: parseSchedule(state.schedule!, Date.now()),
        prompt: state.prompt!,
      };
      this.adding = null;
      void this.run(async () => {
        await this.actions.add(input);
      }, "Creating job…");
    }
  }

  private handleAddInput(data: string): void {
    const state = this.adding;
    if (!state) return;
    if (matchesKey(data, "ctrl+c")) {
      this.adding = null;
      this.requestRender();
      return;
    }
    state.input.handleInput(data);
    this.requestRender();
  }

  private handleConfirmInput(data: string): void {
    const confirm = this.confirm;
    if (!confirm) return;
    this.confirm = null;
    if (!matchesKey(data, "y")) {
      // Every other key cancels; destructive keys must never fall through to
      // the list bindings (pressing "d" twice must not delete without a "y").
      this.requestRender();
      return;
    }
    if (confirm.kind === "remove") {
      void this.run(() => this.actions.remove(confirm.id), `Removing ${confirm.name}…`);
    } else {
      void this.run(async () => {
        const removed = await this.actions.cleanup();
        this.status = removed === 0 ? "Nothing to clean up." : `Removed ${removed} job(s).`;
      }, "Cleaning up…");
    }
  }

  private handleListInput(data: string): void {
    if (this.searchFocused) {
      if (matchesKey(data, "escape")) {
        this.searchFocused = false;
        this.requestRender();
        return;
      }
      if (matchesKey(data, "ctrl+c")) {
        this.close();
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
        const job = this.selectedJob();
        if (job) {
          this.searchFocused = false;
          this.openDetail(job.id);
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
      if (matchesKey(data, "backspace") || data === "\u007f") {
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

    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.close();
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j") || matchesKey(data, "tab")) {
      this.moveSelection(1);
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k") || matchesKey(data, "shift+tab")) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, "enter")) {
      const job = this.selectedJob();
      if (job) this.openDetail(job.id);
      return;
    }
    if (matchesKey(data, "space")) {
      const job = this.selectedJob();
      if (job) {
        void this.run(
          () => this.actions.setEnabled(job.id, !job.enabled),
          job.enabled ? `Pausing ${job.name}…` : `Resuming ${job.name}…`,
        );
      }
      return;
    }
    if (matchesKey(data, "f")) {
      const job = this.selectedJob();
      if (job) void this.run(() => this.actions.fireNow(job.id), `Firing ${job.name}…`);
      return;
    }
    if (matchesKey(data, "d")) {
      const job = this.selectedJob();
      if (job) {
        this.confirm = { kind: "remove", id: job.id, name: job.name };
        this.requestRender();
      }
      return;
    }
    if (matchesKey(data, "n")) {
      this.beginAdd();
      return;
    }
    if (matchesKey(data, "c")) {
      if (this.jobs.some((job) => !job.enabled)) {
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
    if (matchesKey(data, "backspace") || data === "\u007f") {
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
    if (matchesKey(data, "escape") || matchesKey(data, "left") || matchesKey(data, "q")) {
      this.mode = "list";
      this.status = null;
      this.requestRender();
      return;
    }
    const job = this.detailJob();
    if (matchesKey(data, "space")) {
      if (job) {
        void this.run(
          () => this.actions.setEnabled(job.id, !job.enabled),
          job.enabled ? `Pausing ${job.name}…` : `Resuming ${job.name}…`,
        );
      }
      return;
    }
    if (matchesKey(data, "f")) {
      if (job) void this.run(() => this.actions.fireNow(job.id), `Firing ${job.name}…`);
      return;
    }
    if (matchesKey(data, "d")) {
      if (job) {
        this.confirm = { kind: "remove", id: job.id, name: job.name };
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

  private scrollPrompt(delta: number): void {
    const maxOffset = Math.max(0, this.detailPromptLineCount - this.detailPromptRows);
    this.promptScrollOffset = Math.min(maxOffset, Math.max(0, this.promptScrollOffset + delta));
    this.requestRender();
  }

  render(width: number): string[] {
    this.renderedRowJobIndex = [];
    if (this.adding) return this.renderAdd(width);
    if (this.mode === "detail") return this.renderDetail(width);
    // Every inner helper pads to the panel's inner width: padding to the outer
    // width would make the panel itself clip the line and append an ellipsis.
    const innerWidth = headerWidth(width);
    const footer = this.renderFooter(innerWidth, false);
    const bodyRows = this.availableBodyRows(footer.length);
    const header = bodyRows >= 4 ? this.renderSearch(innerWidth) : [];
    const bodyStartRow = TOP_BORDER_ROWS + header.length;
    const body = this.renderRows(innerWidth, Math.max(0, bodyRows - header.length), bodyStartRow);
    return this.renderPanel([...header, ...body], footer, width, `Cron jobs (${this.jobs.length})`);
  }

  private renderSearch(width: number): string[] {
    return [
      this.theme.fg("dim", this.pad(` Filter: ${this.query || "_"}`, width)),
      this.separator(width),
    ];
  }

  private renderDetail(width: number): string[] {
    const job = this.detailJob();
    if (!job) {
      this.mode = "list";
      return this.render(width);
    }
    const innerWidth = Math.max(1, width - 2);
    const footer = this.renderFooter(innerWidth, true);
    const bodyRows = this.availableBodyRows(footer.length);
    const next =
      job.claim !== undefined
        ? "running now"
        : !job.enabled
          ? "paused"
          : job.nextRun !== undefined
            ? `${formatUntil(job.nextRun, Date.now())} (${new Date(job.nextRun).toLocaleString()})`
            : "finished";
    const metadata = [
      ` State: ${job.enabled ? "enabled" : "paused"}`,
      ` Schedule: ${describeSchedule(job.schedule)}`,
      ` Next: ${next}`,
      ` Runs: ${job.runCount}${job.gateSkippedCount ? ` (${job.gateSkippedCount} gated)` : ""}  Last: ${lastRunLabel(job, Date.now())}`,
      ...(job.gate ? [` Gate: [${job.gate.when ?? "exit_zero"}] ${job.gate.cmd}`] : []),
      ...(job.description ? [` Notes: ${job.description}`] : []),
    ];
    const promptBoxWidth = Math.max(4, innerWidth - 2);
    const promptContentWidth = Math.max(1, promptBoxWidth - 4);
    const wrapped = wrapTextWithAnsi(job.prompt, promptContentWidth);
    const promptLines = wrapped.length > 0 ? wrapped : [""];
    const capacity = Math.max(0, bodyRows - metadata.length - 2);
    const promptRows = Math.max(1, capacity);
    this.detailPromptLineCount = promptLines.length;
    this.detailPromptRows = promptRows;
    this.promptScrollOffset = Math.min(
      this.promptScrollOffset,
      Math.max(0, promptLines.length - promptRows),
    );
    const visible = promptLines.slice(
      this.promptScrollOffset,
      this.promptScrollOffset + promptRows,
    );
    const range = `${this.promptScrollOffset + 1}-${this.promptScrollOffset + visible.length}/${promptLines.length}`;
    const title = ` Prompt ${range} `;
    // The frame sits one column inside the panel borders: its corners plus an
    // edge of `promptBoxWidth - 2` columns fill the row exactly. Content rows
    // repeat the right edge so the box is closed on both sides.
    const frameInner = Math.max(0, promptBoxWidth - 2);
    const top = `${title}${"─".repeat(Math.max(0, frameInner - visibleWidth(title)))}`;
    return this.renderPanel(
      [
        ...metadata.slice(0, Math.max(0, bodyRows - 3)),
        this.theme.fg("border", ` ┌${top}┐ `),
        ...visible.map((line) => ` │ ${this.pad(line, promptContentWidth)} │ `),
        this.theme.fg("border", ` └${"─".repeat(frameInner)}┘ `),
      ],
      footer,
      width,
      job.name,
    );
  }

  private renderRows(width: number, rowBudget: number, bodyStartRow: number): string[] {
    const jobs = this.filteredJobs();
    if (jobs.length === 0) {
      return [
        this.theme.fg(
          "dim",
          this.pad(this.query ? " No matching jobs" : " No cron jobs yet", width),
        ),
      ];
    }
    const perItem = rowBudget >= jobs.length * 3 ? 2 : 1;
    const maxVisible = Math.max(1, Math.floor(rowBudget / (perItem + 1)));
    const start = Math.min(
      Math.max(0, this.selectedIndex - maxVisible + 1),
      Math.max(0, jobs.length - maxVisible),
    );
    const selectedBg = (line: string) => this.theme.bg("selectedBg", line);
    const rows: string[] = [];
    for (const [index, job] of jobs.slice(start, start + maxVisible).entries()) {
      const itemIndex = start + index;
      const selected = itemIndex === this.selectedIndex;
      const { glyph, tone } = statusGlyph(job);
      const label = `${selected ? "›" : " "} ${glyph} ${job.name}`;
      const right =
        job.claim !== undefined
          ? "running"
          : job.enabled && job.nextRun !== undefined
            ? formatUntil(job.nextRun, Date.now())
            : job.enabled
              ? "—"
              : "paused";
      const labelWidth = Math.max(4, width - visibleWidth(right) - 2);
      const nameText = this.theme.fg(tone, truncateToWidth(label, labelWidth, "…"));
      const rightWidth = Math.max(0, width - labelWidth - 1);
      const rightText = this.theme.fg(job.enabled ? "accent" : "dim", this.pad(right, rightWidth));
      const top = `${nameText} ${rightText}`;
      this.renderedRowJobIndex[bodyStartRow + rows.length] = itemIndex;
      rows.push(selected ? selectedBg(this.pad(top, width)) : this.pad(top, width));
      if (perItem === 2) {
        const last =
          job.lastRun !== undefined ? `last ${formatSince(job.lastRun, Date.now())}` : "never run";
        const meta = `    ${describeSchedule(job.schedule)}  ${formatRunCount(job.runCount)}  ${last}`;
        const line = this.theme.fg("dim", meta);
        this.renderedRowJobIndex[bodyStartRow + rows.length] = itemIndex;
        rows.push(selected ? selectedBg(this.pad(line, width)) : this.pad(line, width));
        // Blank separator between jobs when there is enough vertical space.
        rows.push("");
      }
    }
    if (jobs.length > maxVisible) {
      rows.push(this.theme.fg("dim", this.pad(` … ${jobs.length - maxVisible} more`, width)));
    }
    return rows;
  }

  private renderAdd(width: number): string[] {
    const state = this.adding;
    if (!state) return this.render(width);
    const innerWidth = Math.max(1, width - 2);

    const steps: AddStep[] = ["schedule", "prompt", "name"];
    const stepIndex = steps.indexOf(state.step);
    const stepLabels: Record<AddStep, string> = {
      schedule: "Schedule",
      prompt: "Prompt",
      name: "Name",
    };
    // Completed fields shown above the separator.
    const done: string[] = [];
    if (state.step !== "schedule" && state.schedule)
      done.push(this.theme.fg("dim", ` ✓ schedule  ${state.schedule}`));
    if (state.step === "name" && state.prompt) {
      const preview = state.prompt.length > 48 ? `${state.prompt.slice(0, 48)}…` : state.prompt;
      done.push(this.theme.fg("dim", ` ✓ prompt    ${preview}`));
    }

    // Blank line above the content, plus a second blank line between the
    // completed fields and the active one.
    const topPad = [""];
    const sep = done.length > 0 ? [""] : [];

    // Active field: label only, hint lives in the Input placeholder.
    const labelLine = this.theme.fg("accent", ` ${stepLabels[state.step]}`);
    const inputLines = state.input.render(Math.max(1, innerWidth - 2)).map((line) => `  ${line}`);
    const errorLines = state.error
      ? wrapTextWithAnsi(state.error, Math.max(1, innerWidth - 4)).map((line) =>
          this.theme.fg("warning", `  ! ${line}`),
        )
      : [];

    const footer = [
      this.fitHints(
        innerWidth,
        "Enter confirm",
        stepIndex > 0 ? ["Esc back"] : [],
        "Ctrl+C cancel",
        "Enter  Esc  Ctrl+C",
      ),
    ];

    return this.renderPanel(
      [
        ...topPad,
        ...done,
        ...sep,
        labelLine,
        ...inputLines,
        ...(errorLines.length > 0 ? ["", ...errorLines] : []),
      ],
      footer,
      width,
      `New cron job (${stepIndex + 1}/3)`,
    );
  }

  private renderFooter(width: number, detail: boolean): string[] {
    if (this.status && !this.confirm) {
      return [this.theme.fg("dim", this.pad(` ${this.status}`, width))];
    }
    if (this.confirm) {
      const question =
        this.confirm.kind === "remove"
          ? `Remove cron job "${this.confirm.name}"?`
          : "Remove all finished jobs?";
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
      return [
        this.fitHints(
          width,
          "↑↓/jk select",
          ["n add", "Enter view", "space pause", "f fire", "d remove", "c cleanup"],
          "q close",
          "n add  q close",
        ),
      ];
    }
    return [
      this.fitHints(
        width,
        "↑↓/jk scroll",
        ["^D/U half", "g/G ends", "space pause", "f fire", "d remove"],
        "esc back",
        "↑↓  esc back",
      ),
    ];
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
    let text = [first, ...options, last].join("  ");
    while (visibleWidth(text) > contentWidth && options.length > 0) {
      options.pop();
      text = [first, ...options, last].join("  ");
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

  private renderPanel(body: string[], footer: string[], width: number, title: string): string[] {
    const maxHeight = Math.max(0, Math.floor(this.getMaxHeight()));
    if (width <= 0 || maxHeight === 0) return [];
    if (width < 2 || maxHeight < 3) {
      return [...body, ...footer].slice(-maxHeight).map((line) => this.pad(line, width));
    }
    const innerWidth = width - 2;
    const footerRows = Math.min(footer.length, maxHeight - 2);
    const lines = [...body.slice(0, maxHeight - 2 - footerRows), ...footer.slice(-footerRows)];
    const heading = ` ${title} `;
    const top = `${heading}${"─".repeat(Math.max(0, innerWidth - visibleWidth(heading)))}`;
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
    if (this.adding) return TSP_ADD_INPUT_ID;
    if (this.mode === "list" && this.searchFocused) return TSP_SEARCH_ID;
    return null;
  }

  renderTsp(context: { readonly cols: number; readonly rows: number }): TspNode {
    const isNarrow = context.cols < 84;
    if (this.adding) return this.renderAddTsp(isNarrow);
    if (this.mode === "detail") return this.renderDetailTsp(isNarrow, context.cols);
    return this.renderListTsp(isNarrow);
  }

  private renderListTsp(isNarrow: boolean): TspNode {
    const now = Date.now();
    const filtered = this.filteredJobs();
    const selected = filtered[this.selectedIndex];
    const hasPaused = this.jobs.some((job) => !job.enabled);
    const activeCount = this.jobs.filter((job) => job.enabled).length;

    const bodyNodes: TspNode[] = [];

    if (this.jobs.length > 0) {
      bodyNodes.push({
        id: TSP_SEARCH_ID,
        k: "input",
        p: {
          variant: "field",
          icon: "search",
          clear: true,
          text: this.query,
          cursor: Math.max(0, Math.min(this.queryCursor, this.query.length)),
          placeholder: "Filter cron jobs by name, schedule, or prompt…",
          aria: "Filter cron jobs",
        },
      });
    }

    if (this.confirm) {
      const question =
        this.confirm.kind === "remove"
          ? `Remove cron job "${this.confirm.name}"?`
          : "Remove all paused/finished jobs?";
      bodyNodes.push(this.renderConfirmCardTsp(question));
    } else if (this.status) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.status`,
        k: "card",
        p: { tone: "info", icon: "info", head: this.status },
      });
    }

    if (this.jobs.length === 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.empty`,
        k: "empty",
        p: {
          icon: "clock",
          title: "No cron jobs yet",
          text: "Schedule recurring or delayed prompts for this session.",
        },
        c: [
          {
            id: `${TSP_OV_ID}.empty.add`,
            k: "button",
            p: {
              text: "New Job",
              icon: "plus",
              variant: "primary",
              keys: ["n"],
              actions: { click: "add" },
            },
          },
        ],
      });
    } else if (filtered.length === 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.nomatch`,
        k: "empty",
        p: {
          variant: "inline",
          frame: true,
          icon: "search",
          title: "No matching jobs",
          text: `No cron jobs match "${this.query}".`,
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
            { id: "state", head: "State", priority: 4 },
            { id: "name", head: "Job", grow: 1, truncate: "end", priority: 5 },
            { id: "schedule", head: "Schedule", mono: true, priority: 3 },
            { id: "next", head: "Next", align: "end", mono: true, priority: 4 },
            { id: "runs", head: "Runs", align: "end", mono: true, priority: 2 },
          ],
          rows: filtered.map((job) => {
            const stateBadge =
              job.claim !== undefined
                ? { text: "running", tone: "warning" }
                : !job.enabled
                  ? { text: "paused", tone: "neutral" }
                  : job.lastStatus === "error"
                    ? { text: "error", tone: "error" }
                    : { text: "active", tone: "success" };
            const next =
              job.claim !== undefined
                ? "running"
                : !job.enabled
                  ? "paused"
                  : job.nextRun !== undefined
                    ? formatUntil(job.nextRun, now)
                    : "—";
            return {
              id: job.id,
              cells: {
                state: { badge: stateBadge },
                name: job.name,
                schedule: describeSchedule(job.schedule),
                next,
                runs: formatRunCount(job.runCount),
              },
            };
          }),
        },
      });

      if (selected) {
        const last =
          selected.lastRun !== undefined
            ? `${selected.lastStatus ?? "ok"} · ${formatSince(selected.lastRun, now)}`
            : "never";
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
                  p: { spans: [{ t: selected.name, s: "strong" }], truncate: "end", grow: 1 },
                },
                {
                  id: `${TSP_OV_ID}.preview.last`,
                  k: "text",
                  p: { spans: [{ t: `Last: ${last}`, s: "muted" }], wrap: "none" },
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
                  id: `${TSP_OV_ID}.act.toggle`,
                  k: "button",
                  p: {
                    text: selected.enabled ? "Pause" : "Resume",
                    icon: selected.enabled ? "pause" : "play",
                    size: "sm",
                    variant: "quiet",
                    keys: ["space"],
                    disabled: this.busy,
                    actions: { click: "toggle-enabled" },
                  },
                },
                {
                  id: `${TSP_OV_ID}.act.fire`,
                  k: "button",
                  p: {
                    text: "Fire Now",
                    icon: "play",
                    size: "sm",
                    variant: "quiet",
                    keys: ["f"],
                    disabled: this.busy,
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
                    keys: ["d"],
                    disabled: this.busy,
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
        icon: "clock",
        head: "Cron Jobs",
        meta: `${activeCount}/${this.jobs.length} active`,
        end: TSP_HEAD_END_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "close" },
      },
      c: [
        {
          id: TSP_HEAD_END_ID,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            {
              id: `${TSP_OV_ID}.head.add`,
              k: "button",
              p: {
                text: "New Job",
                icon: "plus",
                size: "sm",
                variant: "primary",
                keys: ["n"],
                actions: { click: "add" },
              },
            },
            {
              id: TSP_CLOSE_ID,
              k: "button",
              p: {
                icon: "x",
                variant: "quiet",
                size: "sm",
                aria: "Close cron manager",
                title: "Close (Esc)",
                actions: { click: "close" },
              },
            },
          ],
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
                      text: "↑↓/jk select · Enter inspect · Space pause · f fire · n add · q close",
                      truncate: "end",
                      grow: 1,
                      min: { w: "0ch" },
                    },
                  } satisfies TspNode,
                ]
              : [{ id: `${TSP_OV_ID}.foot-sp`, k: "spacer", p: { size: "xs", grow: 1 } }]),
            ...(hasPaused
              ? [
                  {
                    id: `${TSP_OV_ID}.cleanup`,
                    k: "button",
                    p: {
                      text: "Cleanup Paused",
                      icon: "trash",
                      variant: "quiet",
                      keys: ["c"],
                      disabled: this.busy,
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
    const job = this.detailJob();
    if (!job) {
      this.mode = "list";
      return this.renderListTsp(isNarrow);
    }
    const now = Date.now();
    const next =
      job.claim !== undefined
        ? "running now"
        : !job.enabled
          ? "paused"
          : job.nextRun !== undefined
            ? `${formatUntil(job.nextRun, now)} (${new Date(job.nextRun).toLocaleString()})`
            : "finished";

    const bodyNodes: TspNode[] = [];
    if (this.confirm) {
      bodyNodes.push(this.renderConfirmCardTsp(`Remove cron job "${job.name}"?`));
    } else if (this.status) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.status`,
        k: "card",
        p: { tone: "info", icon: "info", head: this.status },
      });
    }

    bodyNodes.push({
      id: `${TSP_OV_ID}.detail.kv`,
      k: "kv",
      p: {
        role: "mpi.dlg.kv",
        items: [
          {
            k: "State",
            v:
              job.claim !== undefined
                ? [{ t: "running", s: "warning strong" }]
                : job.enabled
                  ? [{ t: "enabled", s: "success strong" }]
                  : [{ t: "paused", s: "muted" }],
          },
          { k: "Schedule", v: [{ t: describeSchedule(job.schedule), s: "code" }] },
          { k: "Next run", v: next },
          {
            k: "Runs",
            v: `${job.runCount}${job.gateSkippedCount ? ` (${job.gateSkippedCount} gated)` : ""} · Last: ${lastRunLabel(job, now)}`,
          },
          ...(job.gate
            ? [
                {
                  k: "Gate",
                  v: [{ t: `[${job.gate.when ?? "exit_zero"}] ${job.gate.cmd}`, s: "code" }],
                },
              ]
            : []),
          ...(job.description ? [{ k: "Notes", v: job.description }] : []),
        ],
      },
    });

    const wrapWidth = isNarrow ? Math.max(24, cols - 10) : 72;
    const wrappedPrompt = wrapTextWithAnsi(job.prompt, wrapWidth);
    const promptLines = wrappedPrompt.length > 0 ? wrappedPrompt : [""];
    const promptRows = isNarrow ? 10 : 12;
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
            text: promptLines.length > promptRows ? visiblePrompt.join("\n") : job.prompt,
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
        icon: "clock",
        head: job.name,
        meta: job.id,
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
            aria: "Close cron manager",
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
              id: `${TSP_OV_ID}.detail.toggle`,
              k: "button",
              p: {
                text: job.enabled ? "Pause" : "Resume",
                icon: job.enabled ? "pause" : "play",
                variant: "default",
                keys: ["space"],
                disabled: this.busy,
                actions: { click: "toggle-enabled" },
              },
            },
            {
              id: `${TSP_OV_ID}.detail.fire`,
              k: "button",
              p: {
                text: "Fire Now",
                icon: "play",
                variant: "primary",
                keys: ["f"],
                disabled: this.busy,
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
                keys: ["d"],
                disabled: this.busy,
                actions: { click: "remove-arm" },
              },
            },
          ],
        },
      ],
    };
  }

  private renderAddTsp(isNarrow: boolean): TspNode {
    const state = this.adding!;
    const steps: AddStep[] = ["schedule", "prompt", "name"];
    const stepIndex = steps.indexOf(state.step);
    const stepTitles: Record<AddStep, string> = {
      schedule: "Schedule expression",
      prompt: "Prompt to execute",
      name: "Job name (optional)",
    };
    const placeholders: Record<AddStep, string> = {
      schedule: "e.g. 0 9 * * *, every 5m, +30s, 2026-10-01T09:00",
      prompt: "Text sent as a user message when the job fires",
      name: "Leave blank to auto-derive from the prompt",
    };

    const donePairs: Array<{ k: string; v: string }> = [];
    if (state.step !== "schedule" && state.schedule) {
      donePairs.push({ k: "Schedule", v: state.schedule });
    }
    if (state.step === "name" && state.prompt) {
      donePairs.push({ k: "Prompt", v: state.prompt });
    }

    const { value: currentValue, cursor: currentCursor } = readInputSnapshot(state.input);
    const bodyNodes: TspNode[] = [];
    if (donePairs.length > 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.add.done`,
        k: "kv",
        p: { role: "mpi.dlg.kv", items: donePairs },
      });
    }
    bodyNodes.push({
      id: `${TSP_OV_ID}.add.label`,
      k: "text",
      p: { role: "mpi.dlg.prompt", text: stepTitles[state.step] },
    });
    bodyNodes.push({
      id: TSP_ADD_INPUT_ID,
      k: "input",
      p: {
        variant: "field",
        clear: true,
        mono: state.step === "schedule",
        text: currentValue,
        cursor: Math.max(0, Math.min(currentCursor, currentValue.length)),
        placeholder: placeholders[state.step],
        aria: stepTitles[state.step],
      },
    });
    if (state.error) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.add.err`,
        k: "card",
        p: { tone: "warning", icon: "warn", head: state.error },
      });
    }

    return {
      id: TSP_OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: isNarrow ? "full" : "md",
        modal: true,
        role: "mpi.dlg.sheet",
        ...(isNarrow ? { mark: "narrow" } : {}),
        icon: "plus",
        head: "New Cron Job",
        meta: `Step ${stepIndex + 1} of 3`,
        end: TSP_CLOSE_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "add-cancel" },
      },
      c: [
        {
          id: TSP_CLOSE_ID,
          k: "button",
          p: {
            icon: "x",
            variant: "quiet",
            size: "sm",
            aria: "Cancel new cron job",
            actions: { click: "add-cancel" },
          },
        },
        ...bodyNodes,
        {
          id: TSP_FOOT_ID,
          k: "row",
          p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
          c: [
            {
              id: `${TSP_OV_ID}.add.back`,
              k: "button",
              p: {
                text: stepIndex > 0 ? "Back" : "Cancel",
                variant: "quiet",
                keys: ["esc"],
                actions: { click: "add-back" },
              },
            },
            { id: `${TSP_OV_ID}.add-sp`, k: "spacer", p: { size: "xs", grow: 1 } },
            {
              id: `${TSP_OV_ID}.add.next`,
              k: "button",
              p: {
                text: state.step === "name" ? "Create Job" : "Next",
                icon: state.step === "name" ? "check" : undefined,
                variant: "primary",
                keys: ["enter"],
                actions: { click: "add-submit" },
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
        const job = this.selectedJob();
        if (job) {
          this.searchFocused = false;
          this.openDetail(job.id);
        }
        return true;
      }
      return false;
    }

    if (id === TSP_ADD_INPUT_ID && this.adding) {
      if (event.ev === "edit") {
        const inserted = typeof event.text === "string" ? event.text : "";
        applyInputTspEdit(
          this.adding.input,
          event.from ?? 0,
          event.to ?? event.from ?? 0,
          inserted,
          event.cursor,
        );
        this.adding.error = null;
        this.requestRender();
        return true;
      }
      if (event.ev === "undo") {
        applyInputTspUndo(this.adding.input);
        this.adding.error = null;
        this.requestRender();
        return true;
      }
      if (event.ev === "action" && event.act === "clear") {
        this.adding.input.setValue("");
        this.adding.error = null;
        this.requestRender();
        return true;
      }
      if (event.ev === "submit") {
        this.advanceAdd(this.adding.input.getValue().trim());
        return true;
      }
      return false;
    }

    if (
      id === TSP_TABLE_ID &&
      (event.ev === "select" || event.ev === "activate") &&
      typeof event.item === "string"
    ) {
      const idx = this.filteredJobs().findIndex((job) => job.id === event.item);
      if (idx < 0) return false;
      this.selectedIndex = idx;
      if (event.ev === "activate") {
        this.openDetail(event.item);
      } else {
        this.requestRender();
      }
      return true;
    }

    if (event.ev === "action" && typeof event.act === "string") {
      const activeJob = this.mode === "detail" ? this.detailJob() : this.selectedJob();
      switch (event.act) {
        case "clear-filter": {
          this.query = "";
          this.queryCursor = 0;
          this.searchFocused = false;
          this.selectedIndex = 0;
          this.requestRender();
          return true;
        }
        case "add": {
          this.beginAdd();
          return true;
        }
        case "add-back": {
          this.stepAddBack();
          return true;
        }
        case "add-cancel": {
          this.adding = null;
          this.requestRender();
          return true;
        }
        case "add-submit": {
          if (this.adding) this.advanceAdd(this.adding.input.getValue().trim());
          return true;
        }
        case "inspect": {
          if (activeJob) this.openDetail(activeJob.id);
          return true;
        }
        case "back": {
          this.mode = "list";
          this.status = null;
          this.confirm = null;
          this.requestRender();
          return true;
        }
        case "toggle-enabled": {
          if (activeJob) {
            void this.run(
              () => this.actions.setEnabled(activeJob.id, !activeJob.enabled),
              activeJob.enabled ? `Pausing ${activeJob.name}…` : `Resuming ${activeJob.name}…`,
            );
          }
          return true;
        }
        case "fire": {
          if (activeJob) {
            void this.run(() => this.actions.fireNow(activeJob.id), `Firing ${activeJob.name}…`);
          }
          return true;
        }
        case "remove-arm": {
          if (!this.busy && activeJob) {
            this.confirm = { kind: "remove", id: activeJob.id, name: activeJob.name };
            this.requestRender();
          }
          return true;
        }
        case "cleanup-arm": {
          if (!this.busy && this.jobs.some((job) => !job.enabled)) {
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
          if (this.busy) return true;
          const confirm = this.confirm;
          this.confirm = null;
          if (confirm?.kind === "remove") {
            void this.run(() => this.actions.remove(confirm.id), `Removing ${confirm.name}…`);
          } else if (confirm?.kind === "cleanup") {
            void this.run(async () => {
              const removed = await this.actions.cleanup();
              this.status = removed === 0 ? "Nothing to clean up." : `Removed ${removed} job(s).`;
            }, "Cleaning up…");
          }
          return true;
        }
        case "close": {
          this.close();
          return true;
        }
      }
    }

    return false;
  }
}

/** Column width for headers that live inside the panel border. */
function headerWidth(width: number): number {
  return Math.max(0, width - 2);
}

/**
 * Detail-view last-run summary: outcome, age, and the absolute time. The age
 * shows whether the schedule is still being honoured; the stamp is for precision.
 */
function lastRunLabel(job: CronJob, now: number): string {
  if (job.lastRun === undefined) return "never";
  const status = job.lastStatus ?? "unknown";
  return `${status}, ${formatSince(job.lastRun, now)} (${new Date(job.lastRun).toLocaleString()})`;
}
