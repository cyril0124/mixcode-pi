import type { Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Text,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { describeSchedule, formatRunCount, formatUntil } from "./cron-engine.js";
import type { CronJob } from "./types.js";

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

export const CRON_WIDGET_ID = "mpi-cron-widget";

/** Rows shown at once; the widget stays compact even with many jobs. */
const MAX_ROWS = 6;
/** Cadence for relative timestamps displaying second-level precision (< 1h). */
export const LIVE_REFRESH_MS = 1_000;
/** Upper bound for periodic countdown refreshes when all visible times are >= 1h. */
export const WIDGET_REFRESH_MS = 30_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Delay (ms) until the next relative-time text change for `jobs`, capped at
 * `WIDGET_REFRESH_MS`, or `null` when nothing shown advances with wall-clock time.
 */
export function nextCronRefreshMs(
  jobs: readonly CronJob[],
  now: number,
  options?: { readonly includeLastRun?: boolean },
): number | null {
  let minDelay = Number.POSITIVE_INFINITY;

  for (const job of jobs) {
    if (job.enabled && job.claim === undefined && job.nextRun !== undefined) {
      const remaining = job.nextRun - now;
      if (remaining > 0) {
        if (remaining < HOUR_MS) {
          return LIVE_REFRESH_MS;
        }
        const unit = remaining < DAY_MS ? MINUTE_MS : HOUR_MS;
        const toBoundary = remaining % unit || unit;
        minDelay = Math.min(minDelay, Math.max(LIVE_REFRESH_MS, toBoundary));
      }
    }

    if (options?.includeLastRun && job.lastRun !== undefined) {
      const elapsed = now - job.lastRun;
      if (elapsed < 0) {
        const untilOneSecond = LIVE_REFRESH_MS - elapsed;
        minDelay = Math.min(minDelay, Math.max(LIVE_REFRESH_MS, untilOneSecond));
      } else if (elapsed < HOUR_MS) {
        return LIVE_REFRESH_MS;
      } else {
        const unit = elapsed < DAY_MS ? MINUTE_MS : HOUR_MS;
        const toBoundary = unit - (elapsed % unit);
        minDelay = Math.min(minDelay, Math.max(LIVE_REFRESH_MS, toBoundary));
      }
    }
  }

  if (!Number.isFinite(minDelay)) return null;
  return Math.min(WIDGET_REFRESH_MS, minDelay);
}

/** Refresh delay for the visible slice of jobs rendered in the dock widget. */
export function nextWidgetRefreshMs(jobs: readonly CronJob[], now: number): number | null {
  if (jobs.length === 0) return null;
  return nextCronRefreshMs(sortJobs([...jobs]).slice(0, MAX_ROWS), now);
}

/** Width of the run-count column, sized for `999999 runs`. */
const RUNS_WIDTH = 11;
/** Sentinel key for the `… N more` overflow row; its `jobId` is `undefined` so clicking opens the list. */
const MORE_ROW_KEY = "__more__";

interface WidgetHitRow {
  start: number;
  height: number;
  key: string;
  jobId: string | undefined;
}

interface RenderedCronWidget {
  lines: string[];
  hits: WidgetHitRow[];
}

/** Glyph and tone for a job's run state, shared by the widget and the job list. */
export function statusGlyph(job: CronJob): {
  glyph: string;
  tone: "success" | "warning" | "error" | "dim";
} {
  if (job.pending) return { glyph: "~", tone: "warning" };
  if (job.claim !== undefined) return { glyph: "~", tone: "warning" };
  if (!job.enabled) return { glyph: "x", tone: "dim" };
  if (job.lastStatus === "error") return { glyph: "!", tone: "error" };
  return { glyph: "*", tone: "success" };
}

function pad(text: string, width: number): string {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/** Same clipping rules as `pad`, aligned to the right so digits line up. */
function leftPad(text: string, width: number): string {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
  return " ".repeat(Math.max(0, width - visibleWidth(clipped))) + clipped;
}

function jobNext(job: CronJob, now: number) {
  if (job.claim) return "running";
  if (!job.enabled) return "paused";
  if (job.pending) return "waiting";
  if (job.nextRun === undefined) return "—";
  return formatUntil(job.nextRun, now);
}

export function jobLabel(job: CronJob): string {
  const name = job.displayName ?? job.name;
  return job.displayId ? `#${job.displayId} ${name}` : name;
}

function widgetLabel(job: CronJob): string {
  return jobLabel(job) + (job.ephemeral ? " · temp" : "");
}

function buildCronWidget(
  jobs: CronJob[],
  width: number,
  theme: Theme,
  now: number,
  hoveredKey?: string,
): RenderedCronWidget {
  if (jobs.length === 0) return { lines: [], hits: [] };
  const sorted = sortJobs(jobs);
  const shown = sorted.slice(0, MAX_ROWS);
  const hidden = sorted.length - shown.length;

  const borderColor = (text: string) => theme.fg("accent", text);
  const output: string[] = [];
  const hits: WidgetHitRow[] = [];
  const append = (component: Component) => {
    const start = output.length;
    const rendered = component.render(width);
    output.push(...rendered);
    return { start, height: rendered.length };
  };

  append(new DynamicBorder(borderColor));
  append(
    new Text(
      truncateToWidth(
        theme.fg("accent", theme.bold("Cron")) +
          theme.fg("dim", " (" + jobs.length + ")  ·  click or /cron to manage"),
        Math.max(1, width - 2),
        "",
      ),
      1,
      0,
    ),
  );
  const inner = Math.max(1, width - 2);
  const showMode = inner >= 64;
  const showSchedule = inner >= 52;
  const showRuns = inner >= 38;
  const scheduleWidth = inner >= 85 ? 16 : 12;
  const availableNameWidth = Math.max(
    1,
    inner -
      14 -
      (showMode ? 9 : 0) -
      (showSchedule ? scheduleWidth + 1 : 0) -
      (showRuns ? RUNS_WIDTH + 1 : 0),
  );
  const nameWidth = Math.min(
    availableNameWidth,
    Math.max(24, ...shown.map((job) => visibleWidth(widgetLabel(job)) + 2)),
  );
  const row = (
    status: string,
    mode: string,
    label: string,
    schedule: string,
    next: string,
    runs: string,
  ) =>
    truncateToWidth(
      [
        status,
        pad(label, nameWidth),
        ...(showSchedule ? [pad(schedule, scheduleWidth)] : []),
        ...(showMode ? [pad(mode, 8)] : []),
        pad(next, 11),
        ...(showRuns ? [leftPad(runs, RUNS_WIDTH)] : []),
      ].join(" "),
      inner,
      "",
    );
  append(new Text(theme.fg("dim", row(" ", "MODE", "TASK", "SCHEDULE", "NEXT", "RUNS")), 1, 0));

  const bgFor = (key: string) =>
    hoveredKey === key && typeof theme.bg === "function"
      ? (line: string) => theme.bg("selectedBg", line)
      : undefined;

  for (const job of shown) {
    const { glyph, tone } = statusGlyph(job);
    const status = theme.fg(tone, pad(glyph, 1));
    const rowLine = row(
      status,
      job.whenBusy ?? "followUp",
      widgetLabel(job),
      describeSchedule(job.schedule),
      theme.fg(job.pending ? "warning" : job.enabled ? "accent" : "dim", jobNext(job, now)),
      formatRunCount(job.runCount, job.maxRuns),
    );
    const { start, height } = append(new Text(rowLine, 1, 0, bgFor(job.id)));
    hits.push({ start, height, key: job.id, jobId: job.id });
  }
  if (hidden > 0) {
    const moreLine = theme.fg("dim", ` … ${hidden} more`);
    const { start, height } = append(new Text(moreLine, 1, 0, bgFor(MORE_ROW_KEY)));
    hits.push({ start, height, key: MORE_ROW_KEY, jobId: undefined });
  }

  append(new DynamicBorder(borderColor));
  return { lines: output, hits };
}

/** Rows the widget wants to show for these jobs, or an empty list when hidden. */
export function renderCronWidgetRows(
  jobs: CronJob[],
  width: number,
  theme: Theme,
  now: number,
): string[] {
  return buildCronWidget(jobs, width, theme, now).lines;
}

/** Interactive widget component with per-row hover highlight and click-to-open details. */
export class CronWidgetComponent implements Component {
  private hits: WidgetHitRow[] = [];
  private hoveredKey: string | undefined;
  private pressedHit: WidgetHitRow | undefined;

  constructor(
    private readonly getJobs: () => CronJob[],
    private readonly theme: Theme,
    private readonly onSelect: (jobId: string | undefined) => void,
    private readonly onDispose?: () => void,
  ) {}

  render(width: number): string[] {
    const jobs = this.getJobs();
    const rendered = buildCronWidget(jobs, width, this.theme, Date.now(), this.hoveredKey);
    this.hits = rendered.hits;
    if (
      this.hoveredKey !== undefined &&
      !this.hits.some((entry) => entry.key === this.hoveredKey)
    ) {
      this.hoveredKey = undefined;
    }
    return rendered.lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const x = Math.floor(event.x);
    const y = Math.floor(event.y);
    const insideX = x >= 0 && x < event.width;
    const hit = insideX
      ? this.hits.find((entry) => y >= entry.start && y < entry.start + entry.height)
      : undefined;

    const isPassiveMove = event.type === "move" && event.button === "none";
    if (isPassiveMove) {
      this.pressedHit = undefined;
      const nextKey = hit?.key;
      const changed = nextKey !== this.hoveredKey;
      this.hoveredKey = nextKey;
      if (nextKey !== undefined) return { handled: true, render: changed };
      return changed ? { handled: true, render: true } : undefined;
    }

    if (event.type === "drag") {
      this.pressedHit = undefined;
      return undefined;
    }

    const isPrimaryPressOrClick =
      event.button === "left" && (event.type === "press" || event.type === "click");
    if (!isPrimaryPressOrClick) return undefined;

    if (event.type === "press") {
      if (!hit) return undefined;
      // Handle press so non-selection dock surfaces still synthesize a click on release.
      this.pressedHit = hit;
      this.hoveredKey = undefined;
      return { handled: true, render: false };
    }

    const target = this.pressedHit ?? hit;
    this.pressedHit = undefined;
    if (!target) return undefined;
    this.onSelect(target.jobId);
    return { handled: true };
  }

  invalidate(): void {}

  renderTsp(): TspNode | null {
    const jobs = this.getJobs();
    if (jobs.length === 0) return null;
    const now = Date.now();
    const sorted = sortJobs(jobs);
    const shown = sorted.slice(0, MAX_ROWS);
    const hidden = sorted.length - shown.length;
    const activeCount = sorted.filter((job) => job.enabled).length;
    const hasRunning = sorted.some((job) => job.pending || job.claim !== undefined);
    const hasError = sorted.some((job) => job.enabled && job.lastStatus === "error");
    const mark = hasError ? "error" : hasRunning ? "warning" : activeCount > 0 ? "live" : "idle";

    const rows = shown.map((job) => {
      const stateDot =
        job.claim !== undefined
          ? "warning"
          : !job.enabled
            ? "muted"
            : job.lastStatus === "error"
              ? "error"
              : "success";
      const next = jobNext(job, now);
      return {
        id: job.id,
        cells: {
          name: { text: widgetLabel(job), dot: job.pending ? "warning" : stateDot },
          mode: job.whenBusy ?? "followUp",
          schedule: describeSchedule(job.schedule),
          next,
          runs: formatRunCount(job.runCount, job.maxRuns),
        },
      };
    });

    const children: TspNode[] = [
      {
        id: "jobs",
        k: "table",
        p: {
          selectable: true,
          cols: [
            { id: "name", head: "Task", grow: 1, truncate: "end", priority: 5 },
            { id: "schedule", head: "Schedule", mono: true, priority: 2 },
            { id: "mode", head: "Mode", priority: 1 },
            { id: "next", head: "Next", align: "end", mono: true, priority: 4 },
            { id: "runs", head: "Runs", align: "end", mono: true, priority: 1 },
          ],
          rows,
        },
      },
    ];

    if (hidden > 0) {
      children.push({
        id: "more",
        k: "button",
        p: {
          text: `View ${hidden} more…`,
          variant: "quiet",
          size: "sm",
          actions: { click: "open-list" },
        },
      });
    }

    return {
      id: "root",
      k: "section",
      p: {
        head: "Cron",
        meta: `${activeCount}/${jobs.length} active · click or /cron`,
        mark,
      },
      c: children,
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (
      event.id === "jobs" &&
      typeof event.item === "string" &&
      (event.ev === "select" || event.ev === "activate")
    ) {
      this.onSelect(event.item);
      return true;
    }
    if (event.ev === "action" && event.act === "open-list") {
      this.onSelect(undefined);
      return true;
    }
    return false;
  }

  dispose(): void {
    this.hoveredKey = undefined;
    this.pressedHit = undefined;
    this.onDispose?.();
  }
}

/** Enabled jobs first, then by soonest next run. */
export function sortJobs(jobs: CronJob[]): CronJob[] {
  return [...jobs].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const aNext = a.nextRun ?? Number.POSITIVE_INFINITY;
    const bNext = b.nextRun ?? Number.POSITIVE_INFINITY;
    if (aNext !== bNext) return aNext - bNext;
    if (a.displayId && b.displayId) return Number(a.displayId) - Number(b.displayId);
    return a.name.localeCompare(b.name);
  });
}

/**
 * Owns the widget registration for one session. The hub drives `update` after
 * every state change, and a timer keeps the relative-time column honest.
 */
export class CronWidget {
  private timer?: ReturnType<typeof setTimeout>;
  private live = false;

  constructor(
    private tui: TUI,
    private theme: Theme,
    private getJobs: () => CronJob[],
  ) {}

  /** Render once; returns [] so the caller can hide the widget when empty. */
  render(width: number): string[] {
    return renderCronWidgetRows(this.getJobs(), width, this.theme, Date.now());
  }

  /** Start (or keep) the periodic repaint. */
  start(): void {
    this.live = true;
    this.scheduleRefresh();
  }

  stop(): void {
    this.live = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Repaint now, e.g. after a job fired or the job list changed. */
  update(): void {
    if (!this.live) return;
    this.tui.requestRender();
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.live) return;
    const delayMs = nextWidgetRefreshMs(this.getJobs(), Date.now());
    if (delayMs === null) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.live) return;
      this.tui.requestRender();
      this.scheduleRefresh();
    }, delayMs);
    // A pending repaint must not keep the process alive at shutdown.
    this.timer.unref?.();
  }
}
