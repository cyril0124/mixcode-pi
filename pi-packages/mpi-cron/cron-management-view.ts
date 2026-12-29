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
  formatLocalStamp,
  formatRunCount,
  formatSince,
  formatUntil,
  nextRuns,
  parseExpiresAt,
  parseSchedule,
} from "./cron-engine.js";
import {
  jobLabel,
  nextCronRefreshMs,
  sortJobs,
  statusGlyph,
  type TspEvent,
  type TspNode,
} from "./cron-widget.js";
import { parseIntervalToken, parseMaxRuns } from "./loop-helpers.js";
import type { CronJob, CronJobInput, CronJobPatch, JobSchedule } from "./types.js";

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
  /** Patch an existing job (schedule, prompt, name, maxRuns, expiresAt). */
  update?: (id: string, patch: CronJobPatch) => Promise<CronJob> | CronJob;
  /** Resume or pause a job. */
  setEnabled: (id: string, enabled: boolean) => Promise<void> | void;
  /** Fire a job now, still honouring the store claim. */
  fireNow: (id: string) => Promise<void> | void;
  remove: (id: string) => Promise<void> | void;
  cleanup: () => Promise<number> | number;
}
const FILTERS = ["all", "active", "paused", "failed"] as const;
type Filter = (typeof FILTERS)[number];
type ConfirmState = { kind: "remove"; id: string; name: string } | { kind: "cleanup" };
function questionFor(confirm: ConfirmState): string {
  if (confirm.kind === "remove") return 'Remove cron job "' + confirm.name + '"?';
  return "Remove paused jobs eligible for cleanup?";
}
function policy(job: CronJob) {
  return job.whenBusy ?? "followUp";
}
function lifetime(job: CronJob) {
  return job.ephemeral ? "Temporary" : "Persistent";
}

function nextLabel(job: CronJob, now: number, detailed = false): string {
  if (job.claim !== undefined) return detailed ? "running now" : "running";
  if (!job.enabled) return "paused";
  if (job.pending) return "waiting";
  if (job.nextRun === undefined) return detailed ? "finished" : "—";
  const until = formatUntil(job.nextRun, now);
  return detailed ? `${until} (${new Date(job.nextRun).toLocaleString()})` : until;
}

function parseJobSchedule(source: string, now: number, job?: CronJob): JobSchedule {
  if (job && source === job.schedule.source) return job.schedule;
  if (!job?.minIntervalMs) return parseSchedule(source, now);
  const intervalMs = parseIntervalToken(source);
  if (intervalMs === null || !Number.isSafeInteger(intervalMs))
    throw new Error("Invalid interval. Use 10s, 5m, 1h or 1d.");
  if (intervalMs < job.minIntervalMs)
    throw new Error("Interval must be at least " + job.minIntervalMs / 1000 + "s.");
  return { kind: "interval", intervalMs, source };
}

/** Steps in the inline create/edit wizard. */
type WizardStep = "schedule" | "prompt" | "name" | "maxRuns" | "expiresAt";

interface WizardState {
  mode: "add" | "edit";
  quick?: boolean;
  editJob?: CronJob;
  step: WizardStep;
  input: Input;
  schedule?: string;
  parsedSchedule?: JobSchedule;
  prompt?: string;
  name?: string;
  maxRuns?: number;
  maxRunsText?: string;
  expiresAtText?: string;
  initialExpiresAtText?: string;
  initialExpiresAtMs?: number;
  /** Error shown below the input on a validation failure. */
  error: string | null;
}

function isRepeatingSchedule(schedule: JobSchedule | undefined): boolean {
  return schedule === undefined || schedule.kind === "cron" || schedule.kind === "interval";
}

export class CronManagementView implements Component {
  private jobs: CronJob[];
  private filter: Filter;
  private query = "";
  private selectedIndex = 0;
  private mode: "list" | "detail" = "list";
  private detailJobId: string | null = null;
  private promptScrollOffset = 0;
  private detailPromptLineCount = 0;
  private detailPromptRows = 1;
  private confirm: ConfirmState | null = null;
  private adding: WizardState | null = null;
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
    this.filter = "all";
    this.jobs = sortJobs(actions.getJobs());
    if (initialJobId !== undefined) {
      const index = this.filteredJobs().findIndex((job) => job.id === initialJobId);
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

  private jobsFor(filter: Filter): CronJob[] {
    switch (filter) {
      case "all":
        return this.jobs;
      case "active":
        return this.jobs.filter((job) => job.enabled);
      case "failed":
        return this.jobs.filter((job) => job.lastStatus === "error");
      case "paused":
        return this.jobs.filter((job) => !job.enabled);
    }
  }

  private switchFilter(filter: Filter): void {
    this.filter = filter;
    this.selectedIndex = 0;
    this.searchFocused = false;
    this.confirm = null;
    this.status = null;
    this.requestRender();
  }

  private filteredJobs(): CronJob[] {
    return fuzzyFilter(
      this.jobsFor(this.filter),
      this.query,
      (job) => `${jobLabel(job)} ${job.id} ${job.prompt} ${describeSchedule(job.schedule)}`,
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

  private wizardSteps(state: WizardState, now = Date.now()): WizardStep[] {
    if (state.quick) return [state.step];
    let schedule = state.parsedSchedule;
    if (state.step === "schedule") {
      const raw = state.input.getValue().trim();
      if (raw) {
        try {
          schedule = parseJobSchedule(raw, now, state.editJob);
        } catch {
          schedule = undefined;
        }
      }
    }
    return isRepeatingSchedule(schedule)
      ? ["schedule", "prompt", "name", "maxRuns", "expiresAt"]
      : ["schedule", "prompt", "name"];
  }

  private makeWizardInput(step: WizardStep, initialValue: string, mode: "add" | "edit"): Input {
    const placeholders: Record<WizardStep, string> = {
      schedule: "e.g.  0 9 * * *   every 5m   +30s   2026-10-01T09:00",
      prompt: "Text sent as a user message when the job fires.",
      name:
        mode === "edit"
          ? "optional, blank keeps the current name"
          : "optional, blank uses the first words of the prompt",
      maxRuns: "optional, e.g. 10 (blank = unlimited)",
      expiresAt: "optional, e.g. +2h   +1d   2026-10-01T18:00 (blank = never)",
    };
    const input = new Input({ prompt: "›  ", placeholder: placeholders[step] });
    input.focused = true;
    if (initialValue) input.setValue(initialValue);
    input.onEscape = () => this.stepAddBack();
    input.onSubmit = (value) => this.advanceAdd(value.trim());
    return input;
  }

  private beginAdd(): void {
    this.searchFocused = false;
    this.adding = {
      mode: "add",
      step: "schedule",
      input: this.makeWizardInput("schedule", "", "add"),
      error: null,
    };
    this.requestRender();
  }

  private beginEdit(job: CronJob, field?: "schedule" | "prompt" | "maxRuns"): void {
    if (!this.actions.update) return;
    this.searchFocused = false;
    if (field) {
      const value =
        field === "schedule" ? job.schedule.source : field === "prompt" ? job.prompt : "";
      this.adding = {
        mode: "edit",
        quick: true,
        editJob: job,
        step: field,
        input: this.makeWizardInput(field, value, "edit"),
        error: null,
      };
      this.requestRender();
      return;
    }
    this.confirm = null;
    const initialExpiresAtText = job.expiresAt !== undefined ? formatLocalStamp(job.expiresAt) : "";
    this.adding = {
      mode: "edit",
      editJob: job,
      step: "schedule",
      input: this.makeWizardInput("schedule", job.schedule.source, "edit"),
      schedule: job.schedule.source,
      parsedSchedule: job.schedule,
      prompt: job.prompt,
      name: job.name,
      maxRuns: job.maxRuns,
      maxRunsText: job.maxRuns !== undefined ? String(job.maxRuns) : "",
      expiresAtText: initialExpiresAtText,
      initialExpiresAtText,
      initialExpiresAtMs: job.expiresAt,
      error: null,
    };
    this.requestRender();
  }

  private stepAddBack(): void {
    const state = this.adding;
    if (!state) return;
    const steps = this.wizardSteps(state);
    const index = steps.indexOf(state.step);
    if (index <= 0) {
      this.adding = null;
      this.requestRender();
      return;
    }
    // Preserve draft text for the step being left.
    const current = state.input.getValue().trim();
    if (state.step === "prompt") state.prompt = current;
    else if (state.step === "name") state.name = current;
    else if (state.step === "maxRuns") state.maxRunsText = current;
    else if (state.step === "expiresAt") state.expiresAtText = current;

    const prevStep = steps[index - 1]!;
    state.step = prevStep;
    state.error = null;
    const prevValue =
      prevStep === "schedule"
        ? (state.schedule ?? "")
        : prevStep === "prompt"
          ? (state.prompt ?? "")
          : prevStep === "name"
            ? (state.name ?? "")
            : prevStep === "maxRuns"
              ? (state.maxRunsText ?? "")
              : (state.expiresAtText ?? "");
    state.input = this.makeWizardInput(prevStep, prevValue, state.mode);
    this.requestRender();
  }

  private advanceAdd(value: string): void {
    const state = this.adding;
    if (!state) return;
    if (state.quick && state.editJob) {
      const job = state.editJob;
      try {
        let patch: CronJobPatch;
        if (state.step === "schedule")
          patch = { schedule: parseJobSchedule(value, Date.now(), job) };
        else if (state.step === "prompt") {
          if (!value) throw new Error("Prompt cannot be empty.");
          patch = { prompt: value };
        } else {
          const maxRuns = parseMaxRuns(value || "unlimited", job.runCount);
          patch = { maxRuns };
        }
        this.adding = null;
        this.updateJob(job, patch);
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error);
        this.requestRender();
      }
      return;
    }
    const now = Date.now();

    if (state.step === "schedule") {
      if (!value) return;
      let parsed: JobSchedule;
      try {
        parsed = parseJobSchedule(value, now, state.editJob);
      } catch (error) {
        state.error = error instanceof CronParseError ? error.message : String(error);
        this.requestRender();
        return;
      }
      state.schedule = value;
      state.parsedSchedule = parsed;
      state.error = null;
      state.step = "prompt";
      state.input = this.makeWizardInput("prompt", state.prompt ?? "", state.mode);
      this.requestRender();
      return;
    }

    if (state.step === "prompt") {
      if (!value) return;
      state.prompt = value;
      state.error = null;
      state.step = "name";
      state.input = this.makeWizardInput("name", state.name ?? "", state.mode);
      this.requestRender();
      return;
    }

    if (state.step === "name") {
      state.name = value;
      state.error = null;
      if (!isRepeatingSchedule(state.parsedSchedule)) {
        this.commitWizard(state, undefined, undefined);
        return;
      }
      state.step = "maxRuns";
      state.input = this.makeWizardInput("maxRuns", state.maxRunsText ?? "", state.mode);
      this.requestRender();
      return;
    }

    if (state.step === "maxRuns") {
      state.maxRunsText = value;
      if (value === "") {
        state.maxRuns = undefined;
      } else {
        if (!/^\d+$/.test(value)) {
          state.error = "Max runs must be a positive integer (or blank for unlimited).";
          this.requestRender();
          return;
        }
        const parsedMax = Number(value);
        if (!Number.isSafeInteger(parsedMax) || parsedMax < 1) {
          state.error = "Max runs must be at least 1 (or blank for unlimited).";
          this.requestRender();
          return;
        }
        if (state.mode === "edit" && state.editJob && parsedMax <= state.editJob.runCount) {
          state.error = `Max runs (${parsedMax}) must be greater than current runs (${state.editJob.runCount}).`;
          this.requestRender();
          return;
        }
        state.maxRuns = parsedMax;
      }
      state.error = null;
      state.step = "expiresAt";
      state.input = this.makeWizardInput("expiresAt", state.expiresAtText ?? "", state.mode);
      this.requestRender();
      return;
    }

    if (state.step === "expiresAt") {
      state.expiresAtText = value;
      let expiresAtMs: number | undefined;
      if (value !== "") {
        if (
          state.mode === "edit" &&
          value === state.initialExpiresAtText &&
          state.initialExpiresAtMs !== undefined
        ) {
          expiresAtMs = state.initialExpiresAtMs;
        } else {
          try {
            expiresAtMs = parseExpiresAt(value, now);
          } catch (error) {
            state.error = error instanceof CronParseError ? error.message : String(error);
            this.requestRender();
            return;
          }
        }
      }

      const schedule = this.resolveWizardSchedule(state, now);
      if (expiresAtMs !== undefined && (state.mode === "add" || state.editJob?.enabled)) {
        const target = state.editJob;
        const keepPlan = target?.ephemeral && target.schedule.source === schedule.source;
        const next =
          keepPlan && target.nextRun !== undefined
            ? target.nextRun
            : nextRuns(schedule, now, 1, { intervalAnchor: target?.intervalAnchor })[0];
        if (next === undefined || next > expiresAtMs) {
          state.error = `Job would never fire before ${formatLocalStamp(expiresAtMs)}.`;
          this.requestRender();
          return;
        }
      }
      this.commitWizard(state, state.maxRuns, expiresAtMs);
    }
  }

  private resolveWizardSchedule(state: WizardState, now: number): JobSchedule {
    if (
      state.mode === "edit" &&
      state.editJob &&
      state.schedule === state.editJob.schedule.source
    ) {
      return state.editJob.schedule;
    }
    return state.parsedSchedule ?? parseSchedule(state.schedule!, now);
  }

  private commitWizard(
    state: WizardState,
    maxRuns: number | undefined,
    expiresAt: number | undefined,
  ): void {
    const now = Date.now();
    const schedule = this.resolveWizardSchedule(state, now);
    this.adding = null;
    if (state.mode === "edit" && state.editJob && this.actions.update) {
      const target = state.editJob;
      const patch: CronJobPatch = {
        name: state.name || target.name,
        ...(schedule.source !== target.schedule.source ? { schedule } : {}),
        prompt: state.prompt!,
        maxRuns: maxRuns ?? null,
        expiresAt: expiresAt ?? null,
      };
      void this.run(async () => {
        await this.actions.update!(target.id, patch);
      }, `Updating ${target.name}…`);
      return;
    }
    const input: CronJobInput = {
      name: state.name || undefined,
      schedule,
      prompt: state.prompt!,
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    void this.run(async () => {
      await this.actions.add(input);
    }, "Creating job…");
  }

  private buildSchedulePreview(
    raw: string,
    now: number,
    editJob?: CronJob,
  ): { runs: number[]; oneShot: boolean } | { hint: string } | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = parseJobSchedule(trimmed, now, editJob);
      return {
        runs: nextRuns(parsed, now, 3, editJob),
        oneShot: parsed.kind === "once" || parsed.kind === "relative",
      };
    } catch (error) {
      return { hint: error instanceof CronParseError ? error.message : String(error) };
    }
  }

  private buildExpiresPreview(
    raw: string,
    now: number,
    state: WizardState,
  ): { at: number } | { hint: string } | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (
      state.mode === "edit" &&
      trimmed === state.initialExpiresAtText &&
      state.initialExpiresAtMs !== undefined
    ) {
      return { at: state.initialExpiresAtMs };
    }
    try {
      return { at: parseExpiresAt(trimmed, now) };
    } catch (error) {
      return { hint: error instanceof CronParseError ? error.message : String(error) };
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
    state.error = null;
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
        await this.actions.cleanup();
      }, "Cleaning up…");
    }
  }

  private canCleanup(): boolean {
    return this.jobs.some((job) => !job.enabled && job.cleanupEligible !== false);
  }
  private armCleanup(): void {
    if (this.canCleanup() && !this.busy) {
      this.confirm = { kind: "cleanup" };
      this.requestRender();
    }
  }

  private updateJob(job: CronJob, patch: CronJobPatch): void {
    const update = this.actions.update;
    if (update)
      void this.run(
        async () => {
          await update(job.id, patch);
        },
        `Updating ${jobLabel(job)}…`,
      );
  }

  private handleJobKey(data: string, job: CronJob): boolean {
    if (matchesKey(data, "space")) {
      void this.run(
        () => this.actions.setEnabled(job.id, !job.enabled),
        job.enabled ? "Pausing…" : "Resuming…",
      );
    } else if (matchesKey(data, "f")) {
      void this.run(
        async () => {
          await this.actions.fireNow(job.id);
          this.close();
        },
        `Firing ${jobLabel(job)}…`,
      );
    } else if (matchesKey(data, "d") || matchesKey(data, "x")) {
      this.confirm = { kind: "remove", id: job.id, name: jobLabel(job) };
      this.requestRender();
    } else if (matchesKey(data, "e")) {
      this.beginEdit(job);
    } else if (this.mode === "detail" && matchesKey(data, "m")) {
      const nextPolicy = { defer: "skip", skip: "followUp", followUp: "defer" } as const;
      this.updateJob(job, { whenBusy: nextPolicy[policy(job)] });
    } else if (this.mode === "detail" && ["i", "p", "c"].includes(data)) {
      this.beginEdit(job, data === "i" ? "schedule" : data === "p" ? "prompt" : "maxRuns");
    } else return false;
    return true;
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
    const left = matchesKey(data, "left") || data === "h";
    if (left || matchesKey(data, "right") || data === "l") {
      const index = FILTERS.indexOf(this.filter);
      this.switchFilter(FILTERS[(index + (left ? -1 : 1) + FILTERS.length) % FILTERS.length]!);
      return;
    }
    if (data === "g" || data === "G" || matchesKey(data, "home") || matchesKey(data, "end")) {
      this.selectedIndex =
        data === "g" || matchesKey(data, "home") ? 0 : Math.max(0, this.filteredJobs().length - 1);
      this.requestRender();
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
    const selected = this.selectedJob();
    if (selected && this.handleJobKey(data, selected)) return;
    if (matchesKey(data, "n")) {
      this.beginAdd();
      return;
    }
    if (data === "/") {
      this.searchFocused = true;
      this.queryCursor = this.query.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "c")) {
      this.armCleanup();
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
    const job = this.detailJob();
    if (matchesKey(data, "q")) {
      this.close();
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "left")) {
      this.mode = "list";
      this.status = null;
      this.requestRender();
      return;
    }
    if (job && this.handleJobKey(data, job)) return;
    if (matchesKey(data, "ctrl+f") || matchesKey(data, "pageDown")) {
      this.scrollPrompt(this.detailPromptRows);
      return;
    }
    if (matchesKey(data, "ctrl+b") || matchesKey(data, "pageUp")) {
      this.scrollPrompt(-this.detailPromptRows);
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
    const title = "Cron Jobs";
    return this.renderPanel([...header, ...body], footer, width, `${title} (${this.jobs.length})`);
  }

  private filterLabel(filter: Filter): string {
    return `${filter[0]!.toUpperCase()}${filter.slice(1)} ${this.jobsFor(filter).length}`;
  }

  private renderSearch(width: number): string[] {
    const tabs = FILTERS.map((filter) =>
      filter === this.filter ? `[${this.filterLabel(filter)}]` : this.filterLabel(filter),
    ).join("  ");
    return [
      this.theme.fg(
        "accent",
        width < visibleWidth(tabs) ? ` ${this.filterLabel(this.filter)}  h/l` : tabs,
      ),
      this.theme.fg("dim", this.pad(` Filter: ${this.query || "_"}`, width)),
    ];
  }

  private renderDetail(width: number): string[] {
    const job = this.detailJob();
    if (!job) {
      this.mode = "list";
      return this.render(width);
    }
    const now = Date.now();
    const innerWidth = Math.max(1, width - 2);
    const footer = this.renderFooter(innerWidth, true);
    const bodyRows = this.availableBodyRows(footer.length);
    const next = nextLabel(job, now);
    const runsSummary = `${job.runCount}${job.maxRuns !== undefined ? `/${job.maxRuns}` : ""}${job.gateSkippedCount ? ` (${job.gateSkippedCount} gated)` : ""}`;
    const metadata: string[] = [
      ` Next: ${next}  Runs: ${runsSummary}`,
      ` Schedule: ${describeSchedule(job.schedule)}  When busy: ${policy(job)}`,
      ` State: ${job.enabled ? "enabled" : "paused"}  Lifetime: ${lifetime(job)}`,
      ` Last: ${lastRunLabel(job, now)}`,
      ...(job.expiresAt !== undefined
        ? [
            ` Expires: ${job.expiresAt > now ? formatUntil(job.expiresAt, now) : "expired"} (${formatLocalStamp(job.expiresAt)})`,
          ]
        : []),
      ...(job.gate ? [` Gate: [${job.gate.when ?? "exit_zero"}] ${job.gate.cmd}`] : []),
      ...(job.lastError
        ? [this.theme.fg("error", ` Error: ${job.lastError.replace(/[\r\n]+/g, " ")}`)]
        : []),
      ...(job.description ? [` Notes: ${job.description}`] : []),
    ];
    // Show up to 3 recent runs below metadata when vertical space allows while
    // keeping at least 3 rows for the prompt box.
    const history = job.runHistory ?? [];
    const maxHistoryLines = Math.min(3, Math.max(0, bodyRows - metadata.length - 5));
    const historyLines =
      history.length > 0 && maxHistoryLines > 0
        ? [
            this.theme.fg("dim", ` Recent runs (${history.length}):`),
            ...history.slice(0, maxHistoryLines).map((rec) => {
              const glyph = rec.status === "error" ? "!" : rec.status === "ok" ? "*" : "·";
              const tone =
                rec.status === "error" ? "error" : rec.status === "ok" ? "success" : "dim";
              const detail = rec.detail ? `  ${rec.detail.replace(/[\r\n]+/g, " ")}` : "";
              return (
                `   ${this.theme.fg(tone, glyph)} ` +
                this.theme.fg("dim", `${formatSince(rec.at, now)}`) +
                `  ${this.theme.fg(tone, rec.status)}${detail}`
              );
            }),
          ]
        : [];
    const headerLines = [...metadata, ...historyLines];
    const promptBoxWidth = Math.max(4, innerWidth - 2);
    const promptContentWidth = Math.max(1, promptBoxWidth - 4);
    const wrapped = wrapTextWithAnsi(job.prompt, promptContentWidth);
    const promptLines = wrapped.length > 0 ? wrapped : [""];
    const capacity = Math.max(0, bodyRows - headerLines.length - 2);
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
        ...headerLines.slice(0, Math.max(0, bodyRows - 3)),
        this.theme.fg("border", ` ┌${top}┐ `),
        ...visible.map((line) => ` │ ${this.pad(line, promptContentWidth)} │ `),
        this.theme.fg("border", ` └${"─".repeat(frameInner)}┘ `),
      ],
      footer,
      width,
      jobLabel(job),
    );
  }

  private renderRows(width: number, rowBudget: number, bodyStartRow: number): string[] {
    const jobs = this.filteredJobs();
    if (jobs.length === 0) {
      return [
        this.theme.fg(
          "dim",
          this.pad(
            this.query
              ? " No matching jobs · Ctrl+U clear"
              : this.filter === "all"
                ? " No cron jobs yet"
                : ` No ${this.filter} jobs`,
            width,
          ),
        ),
      ];
    }
    const separate = rowBudget >= jobs.length * 3;
    const perItem = separate ? 3 : rowBudget >= 2 ? 2 : 1;
    const maxVisible = Math.max(1, Math.floor(rowBudget / perItem));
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
      const summary = `${glyph} ${jobLabel(job)}`;
      const label = `${selected ? "›" : " "} ${summary}`;
      const right = nextLabel(job, Date.now());
      const labelWidth = Math.max(4, width - visibleWidth(right) - 2);
      const nameText = this.theme.fg(tone, this.pad(label, labelWidth));
      const rightWidth = Math.max(0, width - labelWidth - 1);
      const rightText = this.theme.fg(job.enabled ? "accent" : "dim", this.pad(right, rightWidth));
      const top = `${nameText} ${rightText}`;
      this.renderedRowJobIndex[bodyStartRow + rows.length] = itemIndex;
      rows.push(selected ? selectedBg(this.pad(top, width)) : this.pad(top, width));
      if (perItem >= 2) {
        const last =
          job.lastRun !== undefined ? `last ${formatSince(job.lastRun, Date.now())}` : "never run";
        const counts = formatRunCount(job.runCount, job.maxRuns);
        const fields = [
          counts,
          describeSchedule(job.schedule),
          policy(job),
          lifetime(job).toLowerCase(),
          last,
        ];
        while (fields.length > 1 && visibleWidth(fields.join(" · ")) + 2 > width) fields.pop();
        const meta = "  " + fields.join(" · ");
        const line = this.theme.fg("dim", meta);
        this.renderedRowJobIndex[bodyStartRow + rows.length] = itemIndex;
        rows.push(selected ? selectedBg(this.pad(line, width)) : this.pad(line, width));
        if (separate) rows.push("");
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
    const now = Date.now();
    const innerWidth = Math.max(1, width - 2);

    const steps = this.wizardSteps(state, now);
    const stepIndex = Math.max(0, steps.indexOf(state.step));
    const stepLabels: Record<WizardStep, string> = {
      schedule: "Schedule",
      prompt: "Prompt",
      name: "Name",
      maxRuns: "Max runs (blank = unlimited)",
      expiresAt: "Expires at (optional)",
    };
    // Completed fields shown above the separator.
    const done: string[] = [];
    if (stepIndex > 0 && state.schedule)
      done.push(this.theme.fg("dim", ` ✓ schedule  ${state.schedule}`));
    if (stepIndex > 1 && state.prompt) {
      const preview = state.prompt.length > 48 ? `${state.prompt.slice(0, 48)}…` : state.prompt;
      done.push(this.theme.fg("dim", ` ✓ prompt    ${preview}`));
    }
    if (stepIndex > 2) {
      const nameLabel =
        state.name || (state.mode === "edit" ? (state.editJob?.name ?? "(auto)") : "(auto)");
      done.push(this.theme.fg("dim", ` ✓ name      ${nameLabel}`));
    }
    if (stepIndex > 3) {
      done.push(
        this.theme.fg(
          "dim",
          ` ✓ max runs  ${state.maxRuns !== undefined ? String(state.maxRuns) : "unlimited"}`,
        ),
      );
    }

    const topPad = [""];
    const sep = done.length > 0 ? [""] : [];

    const labelLine = this.theme.fg("accent", ` ${stepLabels[state.step]}`);
    const inputLines = state.input.render(Math.max(1, innerWidth - 2)).map((line) => `  ${line}`);

    // Live preview for schedule (next 3 trigger times) and expiresAt.
    const previewLines: string[] = [];
    if (state.step === "schedule") {
      const preview = this.buildSchedulePreview(state.input.getValue(), now, state.editJob);
      if (preview && "runs" in preview) {
        if (preview.runs.length > 0) {
          previewLines.push(
            this.theme.fg(
              "dim",
              preview.oneShot ? "  Next run (once):" : `  Next ${preview.runs.length} runs:`,
            ),
          );
          for (const [idx, ts] of preview.runs.entries()) {
            const rel = idx === 0 ? ` (${formatUntil(ts, now)})` : "";
            previewLines.push(
              this.theme.fg("dim", `    ${idx + 1}. ${formatLocalStamp(ts)}${rel}`),
            );
          }
        }
      } else if (preview && "hint" in preview && !state.error) {
        previewLines.push(this.theme.fg("dim", `  … ${preview.hint}`));
      }
    } else if (state.step === "expiresAt") {
      const preview = this.buildExpiresPreview(state.input.getValue(), now, state);
      if (preview && "at" in preview) {
        previewLines.push(
          this.theme.fg(
            "dim",
            `  Stops at ${formatLocalStamp(preview.at)} (${formatUntil(preview.at, now)})`,
          ),
        );
      } else if (preview && "hint" in preview && !state.error) {
        previewLines.push(this.theme.fg("dim", `  … ${preview.hint}`));
      }
    }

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

    const title =
      state.mode === "edit"
        ? `Edit "${state.editJob ? jobLabel(state.editJob) : "job"}" (${stepIndex + 1}/${steps.length})`
        : `New cron job (${stepIndex + 1}/${steps.length})`;

    return this.renderPanel(
      [
        ...topPad,
        ...done,
        ...sep,
        labelLine,
        ...inputLines,
        ...(previewLines.length > 0 ? ["", ...previewLines] : []),
        ...(errorLines.length > 0 ? ["", ...errorLines] : []),
      ],
      footer,
      width,
      title,
    );
  }

  private renderFooter(width: number, detail: boolean): string[] {
    if (this.status && !this.confirm) {
      return [this.theme.fg("dim", this.pad(` ${this.status}`, width))];
    }
    if (this.confirm) {
      const question = questionFor(this.confirm);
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
          [
            "h/l filter",
            "n add",
            ...(this.actions.update ? ["e edit"] : []),
            "Enter view",
            "space pause",
            "f fire",
            "d remove",
            "c cleanup",
          ],
          "q close",
          "n add  q close",
        ),
      ];
    }

    return [
      this.fitHints(
        width,
        "↑↓/jk scroll",
        [
          ...(this.actions.update ? ["e edit", "i schedule", "p prompt", "c runs", "m mode"] : []),
          "space pause",
          "f fire",
          "d remove",
        ],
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
    const canCleanup = this.canCleanup();
    const activeCount = this.jobs.filter((job) => job.enabled).length;

    const bodyNodes: TspNode[] = [
      {
        id: `${TSP_OV_ID}.filters`,
        k: "row",
        p: { gap: "xs", wrap: true },
        c: FILTERS.map((filter) => ({
          id: `${TSP_OV_ID}.filter.${filter}`,
          k: "button",
          p: {
            text: this.filterLabel(filter),
            size: "sm",
            variant: this.filter === filter ? "primary" : "quiet",
            actions: { click: `filter-${filter}` },
          },
        })),
      },
    ];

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
      bodyNodes.push(this.renderConfirmCardTsp(questionFor(this.confirm)));
    } else if (this.status) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.status`,
        k: "card",
        p: { tone: "info", icon: "info", head: this.status },
      });
    }

    if (!this.query && this.jobsFor(this.filter).length === 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.empty`,
        k: "empty",
        p: {
          icon: "clock",
          title: this.filter === "all" ? "No cron jobs yet" : `No ${this.filter} jobs`,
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
          text: `No jobs match "${this.query}".`,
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
            const next = nextLabel(job, now);
            return {
              id: job.id,
              cells: {
                state: { badge: stateBadge },
                name: jobLabel(job) + (job.ephemeral ? " · temp" : ""),
                schedule: `${describeSchedule(job.schedule)} · ${policy(job)}`,
                next,
                runs: formatRunCount(job.runCount, job.maxRuns),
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
                  p: { spans: [{ t: jobLabel(selected), s: "strong" }], truncate: "end", grow: 1 },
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
            ...(selected.lastError
              ? [
                  {
                    id: `${TSP_OV_ID}.preview.error`,
                    k: "text",
                    p: {
                      spans: [
                        { t: "Last error: ", s: "error strong" },
                        { t: selected.lastError.replace(/\s+/g, " "), s: "error" },
                      ],
                      wrap: "word",
                    },
                  } satisfies TspNode,
                ]
              : []),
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
                ...(this.actions.update
                  ? [
                      {
                        id: `${TSP_OV_ID}.act.edit`,
                        k: "button",
                        p: {
                          text: "Edit",
                          size: "sm",
                          variant: "quiet",
                          keys: ["e"],
                          disabled: this.busy,
                          actions: { click: "edit" },
                        },
                      } satisfies TspNode,
                    ]
                  : []),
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
                      text: "↑↓/jk select · Enter inspect · e edit · Space pause · f fire · n add · q close",
                      truncate: "end",
                      grow: 1,
                      min: { w: "0ch" },
                    },
                  } satisfies TspNode,
                ]
              : [{ id: `${TSP_OV_ID}.foot-sp`, k: "spacer", p: { size: "xs", grow: 1 } }]),
            ...(canCleanup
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
    const next = nextLabel(job, now, true);

    const bodyNodes: TspNode[] = [];
    if (this.confirm) {
      bodyNodes.push(this.renderConfirmCardTsp(questionFor(this.confirm)));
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
          { k: "Lifetime", v: lifetime(job) },
          { k: "When busy", v: policy(job) },
          { k: "Schedule", v: [{ t: describeSchedule(job.schedule), s: "code" }] },
          { k: "Next run", v: next },
          {
            k: "Runs",
            v: `${job.runCount}${job.maxRuns !== undefined ? `/${job.maxRuns}` : ""}${job.gateSkippedCount ? ` (${job.gateSkippedCount} gated)` : ""} · Last: ${lastRunLabel(job, now)}`,
          },
          ...(job.expiresAt !== undefined
            ? [
                {
                  k: "Expires",
                  v: `${job.expiresAt > now ? formatUntil(job.expiresAt, now) : "expired"} (${formatLocalStamp(job.expiresAt)})`,
                },
              ]
            : []),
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
    if (this.actions.update) {
      const controls = [
        ["interval", "Schedule", "i", "edit-interval"],
        ["prompt-edit", "Prompt", "p", "edit-prompt"],
        ["limit", "Runs", "c", "edit-limit"],
        ["mode", `Busy: ${policy(job)}`, "m", "toggle-mode"],
      ];
      bodyNodes.push({
        id: `${TSP_OV_ID}.detail.controls`,
        k: "row",
        p: { gap: "xs", wrap: true },
        c: controls.map(([id, text, key, action]) => ({
          id: `${TSP_OV_ID}.detail.${id}`,
          k: "button",
          p: { text, size: "sm", keys: [key], disabled: this.busy, actions: { click: action } },
        })),
      });
    }
    if (job.lastError) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.detail.error`,
        k: "card",
        p: { tone: "error", icon: "warn", head: "Last run failed" },
        c: [
          {
            id: `${TSP_OV_ID}.detail.error.text`,
            k: "text",
            p: { text: job.lastError, wrap: "word", selectable: true },
          },
        ],
      });
    }

    if (job.runHistory && job.runHistory.length > 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.detail.history`,
        k: "col",
        p: { role: "mpi.dlg.preview", gap: "xs" },
        c: [
          {
            id: `${TSP_OV_ID}.detail.history.head`,
            k: "text",
            p: {
              role: "mpi.dlg.preview.head",
              text: `Recent runs (${job.runHistory.length})`,
            },
          },
          {
            id: `${TSP_OV_ID}.detail.history.table`,
            k: "table",
            p: {
              cols: [
                { id: "status", head: "Status", priority: 5 },
                { id: "when", head: "When", mono: true, priority: 4 },
                { id: "detail", head: "Detail", grow: 1, truncate: "end", priority: 3 },
              ],
              rows: job.runHistory.slice(0, 5).map((rec, index) => ({
                id: `run-${index}`,
                cells: {
                  status: {
                    badge: {
                      text: rec.status,
                      tone:
                        rec.status === "error"
                          ? "error"
                          : rec.status === "ok"
                            ? "success"
                            : "neutral",
                    },
                  },
                  when: formatSince(rec.at, now),
                  detail: rec.detail ?? (rec.status === "ok" ? "delivered" : "—"),
                },
              })),
            },
          },
        ],
      });
    }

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
        head: job.displayName ?? job.name,
        meta: job.displayId ? `#${job.displayId}` : undefined,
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
            ...(this.actions.update
              ? [
                  {
                    id: `${TSP_OV_ID}.detail.edit`,
                    k: "button",
                    p: {
                      text: "Edit",
                      variant: "default",
                      keys: ["e"],
                      disabled: this.busy,
                      actions: { click: "edit" },
                    },
                  } satisfies TspNode,
                ]
              : []),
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
                text: isNarrow ? "Fire" : "Fire Now",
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
                ...(isNarrow ? { aria: "Remove job", title: "Remove job" } : { text: "Remove" }),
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
    const now = Date.now();
    const steps = this.wizardSteps(state, now);
    const stepIndex = Math.max(0, steps.indexOf(state.step));
    const isLastStep = stepIndex === steps.length - 1;
    const stepTitles: Record<WizardStep, string> = {
      schedule: "Schedule expression",
      prompt: "Prompt to execute",
      name: state.mode === "edit" ? "Job name" : "Job name (optional)",
      maxRuns: "Max runs (optional)",
      expiresAt: "Expires at (optional)",
    };
    const placeholders: Record<WizardStep, string> = {
      schedule: "e.g. 0 9 * * *, every 5m, +30s, 2026-10-01T09:00",
      prompt: "Text sent as a user message when the job fires",
      name:
        state.mode === "edit"
          ? "Leave blank to keep the current name"
          : "Leave blank to auto-derive from the prompt",
      maxRuns: "Positive integer, e.g. 10 (blank = unlimited)",
      expiresAt: "e.g. +2h, +1d, or 2026-10-01T18:00 (blank = never)",
    };

    const donePairs: Array<{ k: string; v: string }> = [];
    if (stepIndex > 0 && state.schedule) {
      donePairs.push({ k: "Schedule", v: state.schedule });
    }
    if (stepIndex > 1 && state.prompt) {
      donePairs.push({ k: "Prompt", v: state.prompt });
    }
    if (stepIndex > 2) {
      donePairs.push({
        k: "Name",
        v: state.name || (state.mode === "edit" ? (state.editJob?.name ?? "(auto)") : "(auto)"),
      });
    }
    if (stepIndex > 3) {
      donePairs.push({
        k: "Max runs",
        v: state.maxRuns !== undefined ? String(state.maxRuns) : "unlimited",
      });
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
        mono: state.step === "schedule" || state.step === "maxRuns" || state.step === "expiresAt",
        text: currentValue,
        cursor: Math.max(0, Math.min(currentCursor, currentValue.length)),
        placeholder: placeholders[state.step],
        aria: stepTitles[state.step],
      },
    });

    if (state.step === "schedule") {
      const preview = this.buildSchedulePreview(currentValue, now, state.editJob);
      if (preview && "runs" in preview && preview.runs.length > 0) {
        bodyNodes.push({
          id: `${TSP_OV_ID}.add.preview`,
          k: "col",
          p: { role: "mpi.dlg.preview", gap: "xs" },
          c: [
            {
              id: `${TSP_OV_ID}.add.preview.head`,
              k: "text",
              p: {
                role: "mpi.dlg.preview.head",
                text: preview.oneShot ? "Next run (once)" : `Next ${preview.runs.length} runs`,
              },
            },
            ...preview.runs.map(
              (ts, idx) =>
                ({
                  id: `${TSP_OV_ID}.add.preview.r${idx}`,
                  k: "text",
                  p: {
                    spans: [
                      { t: `${idx + 1}. ${formatLocalStamp(ts)}`, s: "code" },
                      ...(idx === 0 ? [{ t: ` · ${formatUntil(ts, now)}`, s: "muted" }] : []),
                    ],
                  },
                }) satisfies TspNode,
            ),
          ],
        });
      } else if (preview && "hint" in preview && !state.error) {
        bodyNodes.push({
          id: `${TSP_OV_ID}.add.hint`,
          k: "text",
          p: { spans: [{ t: preview.hint, s: "muted" }], wrap: "word" },
        });
      }
    } else if (state.step === "expiresAt") {
      const preview = this.buildExpiresPreview(currentValue, now, state);
      if (preview && "at" in preview) {
        bodyNodes.push({
          id: `${TSP_OV_ID}.add.preview`,
          k: "text",
          p: {
            spans: [
              { t: `Stops at ${formatLocalStamp(preview.at)}`, s: "code" },
              { t: ` · ${formatUntil(preview.at, now)}`, s: "muted" },
            ],
          },
        });
      } else if (preview && "hint" in preview && !state.error) {
        bodyNodes.push({
          id: `${TSP_OV_ID}.add.hint`,
          k: "text",
          p: { spans: [{ t: preview.hint, s: "muted" }], wrap: "word" },
        });
      }
    }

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
        icon: state.mode === "edit" ? "clock" : "plus",
        head:
          state.mode === "edit"
            ? `Edit "${state.editJob ? jobLabel(state.editJob) : "Job"}"`
            : "New Cron Job",
        meta: `Step ${stepIndex + 1} of ${steps.length}`,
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
            aria: state.mode === "edit" ? "Cancel editing cron job" : "Cancel new cron job",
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
                text: isLastStep ? (state.mode === "edit" ? "Save Changes" : "Create Job") : "Next",
                icon: isLastStep ? "check" : undefined,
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
      const filter = FILTERS.find((value) => event.act === `filter-${value}`);
      if (filter) {
        this.switchFilter(filter);
        return true;
      }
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
        case "edit": {
          if (activeJob && this.actions.update) this.beginEdit(activeJob);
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
        case "toggle-enabled":
        case "fire":
        case "remove-arm":
        case "edit-interval":
        case "edit-prompt":
        case "edit-limit":
        case "toggle-mode": {
          const keys = {
            "toggle-enabled": " ",
            fire: "f",
            "remove-arm": "d",
            "edit-interval": "i",
            "edit-prompt": "p",
            "edit-limit": "c",
            "toggle-mode": "m",
          };
          if (activeJob) this.handleJobKey(keys[event.act], activeJob);
          return true;
        }
        case "cleanup-arm": {
          this.armCleanup();
          return true;
        }
        case "confirm-cancel": {
          this.confirm = null;
          this.requestRender();
          return true;
        }
        case "confirm-yes": {
          if (!this.busy) this.handleConfirmInput("y");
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
