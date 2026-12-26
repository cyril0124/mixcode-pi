import * as fs from "node:fs";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Text,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { type DetachedRun, type DetachedStart, formatElapsed, formatRunningJobs } from "./exec.js";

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
}

/**
 * Surfaces for background commands: the widget above the editor, the rows of
 * the `/bash-jobs` overlay, and the session's record of what has been detached.
 */

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 80;

/**
 * Tree above the editor: a `Jobs` header, then one branch per run.
 * A wrapped row would silently double the widget's height.
 */
export function renderBackgroundWidget(
  runs: readonly DetachedStart[],
  theme: Theme,
  width: number,
  now = Date.now(),
  hoveredId?: number,
): string[] {
  if (runs.length === 0) return [];

  const container = new Container();
  const inner = Math.max(24, width - 3);
  const sorted = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  const count = sorted.length === 1 ? "1 running" : `${sorted.length} running`;
  const header = truncateToWidth(
    `${theme.fg("dim", "○")} ${theme.fg("muted", "Jobs")} ${theme.fg("dim", `· ${count} · click or /bash-jobs to inspect`)}`,
    inner,
    "…",
  );
  container.addChild(new Text(header, 1, 0));

  for (const [index, run] of sorted.entries()) {
    const time = formatElapsed(now - run.startedAt);
    const spin =
      SPINNER_FRAMES[
        Math.floor(Math.max(0, now - run.startedAt) / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length
      ]!;
    const branch = index === sorted.length - 1 ? "└" : "├";
    const command = run.command.replace(/\s+/g, " ").trim();
    const suffix = ` · #${run.id}`;
    const text = truncateToWidth(
      command,
      Math.max(4, inner - 6 - time.length - suffix.length),
      "…",
    );
    const row = `${theme.fg("dim", branch)} ${theme.fg("warning", spin)} ${theme.bold(theme.fg("accent", time))} ${theme.fg("dim", text)}${theme.fg("dim", suffix)}`;
    const bg =
      hoveredId !== undefined && run.id === hoveredId && typeof theme.bg === "function"
        ? (line: string) => theme.bg("selectedBg", line)
        : undefined;
    container.addChild(new Text(row, 1, 0, bg));
  }

  return container.render(width).map((line) => truncateToWidth(line, Math.max(1, width)));
}

/** Structured fields on the `bash-detached-exit` custom message. */
export interface DetachedExitDetails {
  /** Child PID; absent in stored messages created before PID details were added. */
  id?: number;
  /** Send-time snapshot, absent in stored messages without a running count. */
  runningPids?: readonly number[];
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  tail: string;
  /** Total output lines; used to number the tail and to mark a cut. */
  lineCount: number;
  elapsedMs: number;
  logPath: string;
  logError?: string;
}

/** Last lines of output shown under the status row. */
const COMPLETION_TAIL_LINES = 10;

function completionLogLines(details: DetachedExitDetails, theme: Theme, inner: number): string[] {
  if (details.logError) {
    return [theme.fg("error", truncateToWidth(details.logError, inner, "…"))];
  }
  const lines = details.tail.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const shown = lines.slice(-COMPLETION_TAIL_LINES);
  if (shown.length === 0) return [];
  const total = details.lineCount;
  const start = Math.max(1, total - shown.length + 1);
  const gutter = String(Math.max(total, start + shown.length - 1)).length;
  const textWidth = Math.max(4, inner - gutter - 3);
  const body = shown.map((line, index) => {
    const number = theme.fg("dim", String(start + index).padStart(gutter));
    return `${number} │ ${theme.fg("dim", truncateToWidth(line, textWidth, "…"))}`;
  });
  const omitted = total - shown.length;
  if (omitted > 0) {
    const label = omitted === 1 ? "1 line omitted" : `${omitted} lines omitted`;
    return [
      theme.fg("dim", truncateToWidth(`… ${label} (full log at ${details.logPath})`, inner, "…")),
      ...body,
    ];
  }
  return body;
}

/**
 * Chat panel shared by every background-job message: a title, a status row
 * (icon, elapsed, command, right-aligned marker), then an optional body under
 * a rule. `body` receives the usable inner width.
 */
function renderJobPanel(
  theme: Theme,
  width: number,
  panel: {
    title: string;
    icon: string;
    color: ThemeColor;
    elapsedMs: number;
    command: string;
    right: string;
    body: (inner: number) => string[];
  },
): string[] {
  const container = new Container();
  const inner = Math.max(24, width - 3);
  const command = panel.command.replace(/\s+/g, " ").trim();
  const time = formatElapsed(panel.elapsedMs);
  // `⏳` is East-Asian Wide while `✓`/`✗`/`⏱` are not, so the icon costs one
  // column in some panels and two in others, and the right column has to land
  // in the same place in all of them.
  const iconWidth = visibleWidth(panel.icon);
  const text = truncateToWidth(
    command,
    Math.max(4, inner - 4 - iconWidth - time.length - panel.right.length),
    "…",
  );
  const gap = panel.right
    ? Math.max(2, inner - 2 - iconWidth - time.length - visibleWidth(text) - panel.right.length)
    : 0;
  const status =
    `${theme.fg(panel.color, panel.icon)} ${theme.bold(theme.fg("accent", time))} ${theme.fg("text", text)}` +
    (panel.right ? `${" ".repeat(gap)}${theme.fg(panel.color, panel.right)}` : "");

  const body = panel.body(inner);
  const rule = body.length > 0 ? [theme.fg("dim", "─".repeat(inner))] : [];
  const title = theme.bold(theme.fg("accent", panel.title));

  container.addChild(new Text([title, status, ...rule, ...body].join("\n"), 1, 0));
  return container.render(width).map((line) => truncateToWidth(line, Math.max(1, width)));
}

function renderRunningJobs(
  pids: readonly number[] | undefined,
  theme: Theme,
  width: number,
): readonly string[] {
  if (!pids) return [];
  // Pi Text wraps long lists so narrow terminals retain every PID.
  return new Text(theme.fg("dim", formatRunningJobs(pids)), 1, 0).render(width);
}

/** Chat render of a finished background command. */
export function renderCompletionMessage(
  details: DetachedExitDetails,
  theme: Theme,
  width: number,
): string[] {
  const [icon, color, right] = details.timedOut
    ? (["⏱", "warning", "timeout"] as const)
    : details.exitCode === 0
      ? (["✓", "success", ""] as const)
      : (["✗", "error", String(details.exitCode ?? "?")] as const);

  const panel = renderJobPanel(theme, width, {
    title:
      details.id === undefined
        ? "Background job finished"
        : `Background job finished · PID ${details.id}`,
    icon,
    color,
    elapsedMs: details.elapsedMs,
    command: details.command,
    right,
    body: (inner) => completionLogLines(details, theme, inner),
  });
  return [...panel, ...renderRunningJobs(details.runningPids, theme, width)];
}

/** Structured fields on the `bash-detached-stall` message, one per job. */
export interface StallDetails {
  id: number;
  command: string;
  /** How long the log has not grown. */
  silenceMs: number;
  elapsedMs: number;
  /** Last bytes of the log, header already stripped. */
  tail: string;
}

/** One stall batch shares a single send-time snapshot across all its jobs. */
export interface StallMessageDetails {
  jobs: StallDetails[];
  runningPids: readonly number[];
}

/** Lines of output quoted under a stalled job's status row. */
const STALL_TAIL_LINES = 3;

/**
 * Chat render of jobs that stopped writing. Reuses the completion panel's
 * layout, putting the silence where a finished job shows its exit code.
 */
export function renderStallMessage(
  jobs: StallDetails[],
  theme: Theme,
  width: number,
  runningPids?: readonly number[],
): string[] {
  const panels = jobs.flatMap((job, index) => [
    // One check can report several jobs in one message; without this the next
    // title sits directly under the previous panel's output.
    ...(index > 0 ? [""] : []),
    ...renderJobPanel(theme, width, {
      title: `Background job stalled · PID ${job.id}`,
      icon: "⏳",
      color: "warning",
      elapsedMs: job.elapsedMs,
      command: job.command,
      right: `silent ${formatElapsed(job.silenceMs)}`,
      body: (inner) => {
        const lines = job.tail.split(/\r?\n/).filter((line) => line.trim() !== "");
        const shown = lines.slice(-STALL_TAIL_LINES);
        if (shown.length === 0) return [theme.fg("dim", "no output yet")];
        return shown.map((line) => theme.fg("dim", truncateToWidth(line, inner, "…")));
      },
    }),
  ]);
  return [...panels, ...renderRunningJobs(runningPids, theme, width)];
}

/** Native TSP card for a finished background command (`bash-detached-exit`). */
export function renderCompletionMessageTsp(details: DetachedExitDetails): TspNode {
  const [icon, tone, badgeText] = details.timedOut
    ? (["clock", "warning", "timeout"] as const)
    : details.exitCode === 0
      ? (["check", "success", "exit 0"] as const)
      : (["x-circle", "error", `exit ${details.exitCode ?? "?"}`] as const);

  const command = details.command.replace(/\s+/g, " ").trim();
  const children: TspNode[] = [
    {
      id: "badge",
      k: "badge",
      p: { text: badgeText, tone },
    },
    {
      id: "cmd",
      k: "row",
      p: { gap: "sm", align: "center" },
      c: [
        { id: "cmd.ic", k: "icon", p: { name: "terminal", tone: "muted" } },
        {
          id: "cmd.t",
          k: "text",
          p: { spans: [{ t: command, s: "code" }], wrap: "word", grow: 1, min: { w: "0ch" } },
        },
      ],
    },
  ];

  if (details.logError) {
    children.push({
      id: "log-error",
      k: "text",
      p: { text: details.logError, tone: "error", wrap: "word" },
    });
  } else {
    const lines = details.tail.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const shown = lines.slice(-COMPLETION_TAIL_LINES);
    if (shown.length > 0) {
      const total = details.lineCount;
      const start = Math.max(1, total - shown.length + 1);
      const omitted = total - shown.length;
      if (omitted > 0) {
        const label = omitted === 1 ? "1 line omitted" : `${omitted} lines omitted`;
        children.push({
          id: "omitted",
          k: "text",
          p: {
            spans: [{ t: `… ${label} (full log: ${details.logPath})`, s: "muted" }],
            wrap: "word",
          },
        });
      }
      children.push({
        id: "tail",
        k: "code",
        p: {
          text: shown.join("\n"),
          start,
          numbers: true,
          wrap: true,
          path: details.logPath,
          preview: { lines: 8 },
        },
      });
    }
  }

  if (details.runningPids !== undefined) {
    children.push({
      id: "running",
      k: "text",
      p: { spans: [{ t: formatRunningJobs(details.runningPids), s: "muted" }], wrap: "word" },
    });
  }

  return {
    id: "card",
    k: "card",
    p: {
      icon,
      tone,
      head:
        details.id === undefined
          ? "Background job finished"
          : `Background job finished · PID ${details.id}`,
      meta: formatElapsed(details.elapsedMs),
      end: "badge",
    },
    c: children,
  };
}

/** Native TSP card for stalled background commands (`bash-detached-stall`). */
export function renderStallMessageTsp(
  jobs: StallDetails[],
  runningPids?: readonly number[],
): TspNode {
  const children: TspNode[] = [
    {
      id: "badge",
      k: "badge",
      p: { text: jobs.length === 1 ? "stalled" : `${jobs.length} stalled`, tone: "warning" },
    },
  ];

  for (const [index, job] of jobs.entries()) {
    const command = job.command.replace(/\s+/g, " ").trim();
    const lines = job.tail.split(/\r?\n/).filter((line) => line.trim() !== "");
    const shown = lines.slice(-STALL_TAIL_LINES);
    const jobChildren: TspNode[] = [
      {
        id: `job.${index}.head`,
        k: "row",
        p: { gap: "sm", align: "center" },
        c: [
          {
            id: `job.${index}.silent`,
            k: "badge",
            p: { text: `silent ${formatElapsed(job.silenceMs)}`, tone: "warning" },
          },
          {
            id: `job.${index}.elapsed`,
            k: "badge",
            p: { text: formatElapsed(job.elapsedMs), tone: "neutral" },
          },
          ...(jobs.length > 1
            ? [
                {
                  id: `job.${index}.pid`,
                  k: "text",
                  p: { spans: [{ t: `PID ${job.id}`, s: "muted" }], wrap: "none" },
                } satisfies TspNode,
              ]
            : []),
          {
            id: `job.${index}.cmd`,
            k: "text",
            p: { spans: [{ t: command, s: "code" }], wrap: "word", grow: 1, min: { w: "0ch" } },
          },
        ],
      },
      shown.length > 0
        ? {
            id: `job.${index}.tail`,
            k: "code",
            p: { text: shown.join("\n"), numbers: false, wrap: true },
          }
        : {
            id: `job.${index}.empty`,
            k: "text",
            p: { spans: [{ t: "no output yet", s: "muted" }] },
          },
    ];
    children.push({
      id: `job.${index}`,
      k: "col",
      p: { gap: "xs" },
      c: jobChildren,
    });
  }

  if (runningPids !== undefined) {
    children.push({
      id: "running",
      k: "text",
      p: { spans: [{ t: formatRunningJobs(runningPids), s: "muted" }], wrap: "word" },
    });
  }

  return {
    id: "card",
    k: "card",
    p: {
      icon: "warn",
      tone: "warning",
      head:
        jobs.length === 1
          ? `Background job stalled · PID ${jobs[0]!.id}`
          : `${jobs.length} background jobs stalled`,
      end: "badge",
    },
    c: children,
  };
}

/** A detached run that has ended; kept so `/bash-jobs` can still reach its log. */
export interface FinishedRun extends DetachedStart {
  exitCode: number | null;
  timedOut: boolean;
  endedAt: number;
  /** Process ended, but the log can still grow until its stream closes. */
  logPending: boolean;
}

export function hasEnded(run: DetachedStart | FinishedRun): run is FinishedRun {
  return "endedAt" in run;
}

/** Detached runs remembered per session for `/bash-jobs`. */
const HISTORY_LIMIT = 50;
/** Log bytes shown by `/bash-jobs`; the file itself keeps everything. */
const LOG_VIEW_BYTES = 200_000;

/**
 * Read up to the last `limit` bytes of a log. `size` and `mtimeMs` come from
 * the stat snapshot taken before the read.
 *
 * Throws the underlying fs error (e.g. ENOENT for a log the user deleted).
 */
export async function readLogTail(
  logPath: string,
  limit: number,
): Promise<{ text: string; bytes: number; size: number; mtimeMs: number }> {
  const handle = await fs.promises.open(logPath, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const length = Math.min(size, limit);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return { text: buffer.toString("utf8"), bytes: length, size, mtimeMs };
  } finally {
    await handle.close();
  }
}

/**
 * Log text for the viewer. Reads at most the last `LOG_VIEW_BYTES` and says so,
 * so a huge log cannot stall the TUI. That banner is a reader affordance; code
 * that quotes a log back to the model wants `readLogTail`.
 *
 * Throws the underlying fs error (e.g. ENOENT for a log the user deleted).
 */
export async function readLogForView(logPath: string, limit = LOG_VIEW_BYTES): Promise<string> {
  const { text, bytes, size } = await readLogTail(logPath, limit);
  if (bytes === size) return text;
  return `[mpi-bash] Showing the last ${bytes} of ${size} bytes. Full log: ${logPath}\n\n${text}`;
}

/**
 * Re-read `logPath` only when it changed since `stamp` (size and mtime).
 * Returns the new text with its stamp, or undefined when nothing moved.
 */
export async function reloadLogIfChanged(
  logPath: string,
  stamp: string,
): Promise<{ text: string; stamp: string } | undefined> {
  const stats = await fs.promises.stat(logPath);
  const current = `${stats.size}:${stats.mtimeMs}`;
  if (current === stamp) return undefined;
  return { text: await readLogForView(logPath), stamp: current };
}

/** Status key for the background-command footer entry. */
const BACKGROUND_WIDGET_KEY = "mpi-bash-background";
/** Widget refresh cadence; matches the spinner interval so the glyph moves. */
const STATUS_REFRESH_MS = SPINNER_INTERVAL_MS;
/** Rows above the first job entry in the background widget. */
const WIDGET_HEADER_ROWS = 1;

/** Options for `BackgroundStatus`. */
export interface BackgroundStatusOptions {
  /** Called when the user clicks a running job row in the background widget. */
  onSelect?: (runId: number, ctx: ExtensionContext) => void;
}

/** Running-jobs tree above the editor with per-row hover and click handling. */
class BackgroundWidgetComponent implements Component {
  private renderedRunIds: number[] = [];
  private hoveredRunId: number | undefined;
  private pressedRunId: number | undefined;

  constructor(
    private readonly getRuns: () => DetachedStart[],
    private readonly theme: Theme,
    private readonly onSelect: (runId: number) => void,
    private readonly onDispose: () => void,
  ) {}

  render(width: number): string[] {
    const sorted = this.getRuns();
    this.renderedRunIds = sorted.map((run) => run.id);
    if (this.hoveredRunId !== undefined && !this.renderedRunIds.includes(this.hoveredRunId)) {
      this.hoveredRunId = undefined;
    }
    return renderBackgroundWidget(sorted, this.theme, width, Date.now(), this.hoveredRunId);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const x = Math.floor(event.x);
    const y = Math.floor(event.y);
    const insideX = x >= 0 && x < event.width;
    const runIndex = y - WIDGET_HEADER_ROWS;
    const rowRunId =
      insideX && runIndex >= 0 && runIndex < this.renderedRunIds.length
        ? this.renderedRunIds[runIndex]
        : undefined;

    const isPassiveMove = event.type === "move" && event.button === "none";
    if (isPassiveMove) {
      this.pressedRunId = undefined;
      const changed = rowRunId !== this.hoveredRunId;
      this.hoveredRunId = rowRunId;
      if (rowRunId !== undefined) return { handled: true, render: changed };
      return changed ? { handled: true, render: true } : undefined;
    }

    if (event.type === "drag") {
      this.pressedRunId = undefined;
      return undefined;
    }

    const isPrimaryPressOrClick =
      event.button === "left" && (event.type === "press" || event.type === "click");
    if (!isPrimaryPressOrClick) return undefined;

    if (event.type === "press") {
      if (rowRunId === undefined) return undefined;
      // Handle press so non-selection dock surfaces still synthesize a click on release.
      this.pressedRunId = rowRunId;
      this.hoveredRunId = undefined;
      return { handled: true, render: false };
    }

    const runId = this.pressedRunId ?? rowRunId;
    this.pressedRunId = undefined;
    if (runId === undefined) return undefined;
    this.onSelect(runId);
    return { handled: true };
  }

  invalidate(): void {}

  renderTsp(): TspNode | null {
    const sorted = this.getRuns();
    if (sorted.length === 0) return null;
    const now = Date.now();
    const count = sorted.length === 1 ? "1 running" : `${sorted.length} running`;
    return {
      id: "root",
      k: "section",
      p: {
        head: "Jobs",
        meta: `${count} · click or /bash-jobs`,
        mark: "live",
      },
      c: [
        {
          id: "jobs",
          k: "table",
          p: {
            selectable: true,
            cols: [
              { id: "pid", head: "Job", mono: true, priority: 3 },
              { id: "elapsed", head: "Elapsed", align: "end", mono: true, priority: 4 },
              { id: "command", head: "Command", grow: 1, truncate: "end", priority: 5 },
              { id: "inspect", align: "end", priority: 1 },
            ],
            rows: sorted.map((run) => ({
              id: String(run.id),
              cells: {
                pid: { text: `#${run.id}`, dot: "accent" },
                elapsed: formatElapsed(now - run.startedAt),
                command: run.command.replace(/\s+/g, " ").trim(),
                inspect: {
                  button: { text: "Logs", act: "inspect", icon: "terminal", variant: "quiet" },
                },
              },
            })),
          },
        },
      ],
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (
      event.id === "jobs" &&
      typeof event.item === "string" &&
      (event.ev === "select" ||
        event.ev === "activate" ||
        (event.ev === "action" && event.act === "inspect"))
    ) {
      const runId = Number.parseInt(event.item, 10);
      if (!Number.isInteger(runId)) return false;
      this.onSelect(runId);
      return true;
    }
    return false;
  }

  dispose(): void {
    this.hoveredRunId = undefined;
    this.pressedRunId = undefined;
    this.onDispose();
  }
}

/**
 * Footer entry listing the commands this session left running in the background.
 *
 * Ticks only while at least one command is detached, so an idle session pays
 * nothing.
 */
export class BackgroundStatus {
  private readonly runs = new Map<number, DetachedStart>();
  /** Detached runs of this session, newest last, for `/bash-jobs`. */
  private readonly history: FinishedRun[] = [];
  private ticker: ReturnType<typeof setInterval> | undefined;
  private ctx: ExtensionContext | undefined;
  /** Set by `dispose`, cleared by `bind`; guards a dead session's registry. */
  private disposed = false;
  private mounted = false;
  private mountedTui: TUI | undefined;
  private activeComponent: BackgroundWidgetComponent | undefined;
  private readonly onSelect: BackgroundStatusOptions["onSelect"];

  constructor(options: BackgroundStatusOptions = {}) {
    this.onSelect = options.onSelect;
  }

  /** Mounted once while runs are active; ticks repaint via `tui.requestRender()` so hover and click state survive repaints. */
  private readonly widget = (tui: TUI, theme: Theme): BackgroundWidgetComponent => {
    const component = new BackgroundWidgetComponent(
      () => this.running(),
      theme,
      (runId) => {
        if (this.disposed || !this.ctx) return;
        this.onSelect?.(runId, this.ctx);
      },
      () => {
        if (this.activeComponent !== component) return;
        this.resetMount();
      },
    );
    this.activeComponent = component;
    this.mountedTui = tui;
    return component;
  };

  bind(ctx: ExtensionContext): void {
    this.disposed = false;
    this.ctx = ctx;
    this.resetMount();
    if (this.runs.size === 0) this.clearWidget();
    else this.syncWidget();
  }

  add(start: DetachedStart): void {
    if (this.disposed) return;
    this.runs.set(start.id, start);
    this.ticker ??= setInterval(() => this.tick(), STATUS_REFRESH_MS);
    this.ticker.unref?.();
    this.syncWidget();
  }

  finish(run: DetachedRun): void {
    // A command outlives the session that started it; its exit must not
    // repopulate a registry that was already cleared.
    if (this.disposed) return;
    const start = this.runs.get(run.id);
    this.runs.delete(run.id);
    if (this.runs.size === 0) this.stopTicker();
    this.history.push({
      id: run.id,
      command: run.command,
      startedAt: start?.startedAt ?? Date.now(),
      logPath: run.logPath,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      endedAt: Date.now(),
      logPending: true,
    });
    // Bounded so a long session cannot grow the history without limit.
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.syncWidget();
  }

  /** Stop log following after flush, without reviving an evicted or closed job. */
  completeLog(logPath: string): void {
    const run = this.history.find((run) => run.logPath === logPath);
    if (run) run.logPending = false;
  }

  /** Runs still executing, oldest first. */
  running(): DetachedStart[] {
    return [...this.runs.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Running runs first (newest last), then finished ones. */
  list(): Array<DetachedStart | FinishedRun> {
    return [...this.running(), ...this.history];
  }

  dispose(): void {
    this.disposed = true;
    this.runs.clear();
    this.history.length = 0;
    this.stopTicker();
    this.clearWidget();
    this.ctx = undefined;
  }

  private resetMount(): void {
    this.mounted = false;
    this.mountedTui = undefined;
    this.activeComponent = undefined;
  }

  private stopTicker(): void {
    if (!this.ticker) return;
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private tick(): void {
    if (this.runs.size === 0) {
      this.stopTicker();
      return;
    }
    this.syncWidget();
  }

  private clearWidget(): void {
    const ctx = this.ctx;
    this.resetMount();
    if (!ctx) return;
    try {
      ctx.ui.setWidget(BACKGROUND_WIDGET_KEY, undefined, { placement: "aboveEditor" });
    } catch {
      this.handleDeadContext();
    }
  }

  private syncWidget(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (this.runs.size === 0) {
      if (this.mounted) this.clearWidget();
      return;
    }
    try {
      if (!this.mounted) {
        this.mounted = true;
        ctx.ui.setWidget(BACKGROUND_WIDGET_KEY, this.widget, { placement: "aboveEditor" });
        return;
      }
      this.mountedTui?.requestRender();
    } catch {
      this.handleDeadContext();
    }
  }

  private handleDeadContext(): void {
    // The captured context died with its session (replace/reload); stop
    // painting into it and let the next session_start rebind.
    this.ctx = undefined;
    this.resetMount();
    this.stopTicker();
  }
}
