import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { truncateToWidth } from "../../../vendor/dependencies.js";
import { plainTextForDisplay, sanitizeForDisplay } from "../../shared/display-text.js";
import { trimToBudget } from "../../shared/line-buffer.js";
import {
  displayTextOf,
  type LogLineEmphasis,
  renderLogLine,
  renderLogLineWrap,
} from "../../shared/log-line.js";
import type { ProcessLogLine } from "../logs-client.js";

interface DisplayRow {
  text: string;
  emphasis: LogLineEmphasis;
  stream: ProcessLogLine["type"];
}

export type StreamFilter = "both" | "stdout" | "stderr";

interface LogFileViewerOptions {
  followEnabled: boolean;
  maxBufferLines: number;
  maxBufferBytes?: number;
}

export class LogFileViewer {
  private lines: ProcessLogLine[];
  private anchorEnd: number | null = null;
  private follow: boolean;
  private streamFilter: StreamFilter = "both";
  private searchQuery = "";
  private searchMatches: number[] = [];
  private searchCurrentMatch = -1;
  private centerTarget: number | null = null;
  private wrapEnabled = false;
  private lastRenderWidth = 0;
  private lastRenderHeight = 1;
  private tspWindow: { id: string; start: number; count: number } | null = null;
  private tspJump = 0;
  private readonly notifyLines = new Set<string>();

  constructor(
    initialLines: ProcessLogLine[],
    private readonly theme: Theme,
    private readonly options: LogFileViewerOptions,
  ) {
    this.follow = options.followEnabled;
    this.lines = trimToBudget(
      initialLines.map(sanitizeLine),
      options.maxBufferLines,
      options.maxBufferBytes ?? Number.MAX_SAFE_INTEGER,
    );
    this.refreshMatches();
  }

  appendLines(lines: ProcessLogLine[]): void {
    if (lines.length === 0) return;
    if (!this.follow) this.anchorEnd ??= this.totalDisplayRows();
    const previous = this.lines;
    const combined = previous.concat(lines.map(sanitizeLine));
    this.lines = trimToBudget(
      combined,
      this.options.maxBufferLines,
      this.options.maxBufferBytes ?? Number.MAX_SAFE_INTEGER,
    );
    const removed = combined.length - this.lines.length;
    if (removed && (!this.follow || this.searchQuery)) {
      this.adjustForTrim(this.visibleLines(previous.slice(0, removed)));
    }
    this.refreshMatches();
    if (this.follow) this.anchorEnd = null;
  }

  private adjustForTrim(removed: ProcessLogLine[]): void {
    if (!removed.length) return;
    // Search indexes refer to logical lines, but the viewport counts wrapped rows.
    if (this.searchCurrentMatch >= 0) {
      const lost = this.searchMatches.filter((index) => index < removed.length).length;
      this.searchCurrentMatch = Math.max(0, this.searchCurrentMatch - lost);
    }
    if (this.centerTarget !== null) {
      this.centerTarget = Math.max(0, this.centerTarget - removed.length);
    }
    if (this.anchorEnd !== null) {
      this.anchorEnd = Math.max(
        this.lastRenderHeight,
        this.anchorEnd - this.totalDisplayRows(removed),
      );
      this.tspWindow = null;
    }
  }

  scrollBy(delta: number): void {
    const total = this.totalDisplayRows();
    const end = (this.anchorEnd ?? total) - delta;
    if (delta < 0 && end >= total) {
      this.scrollToBottom();
      return;
    }
    this.centerTarget = null;
    this.follow = false;
    this.anchorEnd = Math.min(total, Math.max(this.lastRenderHeight, end));
    this.tspWindow = null;
  }

  scrollToTop(): void {
    this.centerTarget = null;
    this.follow = false;
    this.anchorEnd = Math.min(this.lastRenderHeight, this.totalDisplayRows());
    this.tspWindow = null;
  }

  scrollToBottom(): void {
    this.centerTarget = null;
    this.follow = true;
    this.anchorEnd = null;
    this.tspWindow = null;
  }

  toggleFollow(): boolean {
    this.centerTarget = null;
    this.follow = !this.follow;
    this.anchorEnd = this.follow ? null : this.totalDisplayRows();
    return this.follow;
  }

  isFollowing(): boolean {
    return this.follow;
  }

  toggleWrap(): boolean {
    this.tspWindow = null;
    this.wrapEnabled = !this.wrapEnabled;
    // Reset anchor so the viewport snaps to the latest content in the new
    // display-row space (row counts change when wrap toggles).
    this.anchorEnd = this.follow ? null : this.totalDisplayRows();
    return this.wrapEnabled;
  }

  isWrapEnabled(): boolean {
    return this.wrapEnabled;
  }

  cycleStreamFilter(): StreamFilter {
    this.streamFilter =
      this.streamFilter === "both" ? "stdout" : this.streamFilter === "stdout" ? "stderr" : "both";
    this.tspWindow = null;
    this.anchorEnd = this.follow ? null : this.totalDisplayRows();
    this.refreshMatches();
    return this.streamFilter;
  }

  getStreamFilter(): StreamFilter {
    return this.streamFilter;
  }

  setSearch(query: string): void {
    this.follow = false;
    this.anchorEnd ??= this.totalDisplayRows();
    this.searchQuery = query;
    this.refreshMatches();
    if (this.searchMatches.length > 0) {
      this.searchCurrentMatch = this.searchMatches.length - 1;
      this.jumpToVisibleIndex(this.searchMatches[this.searchCurrentMatch] ?? 0);
    } else {
      this.searchCurrentMatch = -1;
    }
  }

  clearSearch(): void {
    this.searchQuery = "";
    this.searchMatches = [];
    this.searchCurrentMatch = -1;
  }

  /**
   * Records a notify log-match marker. Lines whose text equals the matched
   * line are highlighted distinctly from manual search matches and with lower
   * priority (search current match > search match > notify match > stream).
   */
  addNotifyMatch(match: { line: string }): void {
    // Stored as plain visible text so invisible escape bytes cannot be what
    // makes a notification marker match.
    const line = plainTextForDisplay(match.line);
    if (line) this.notifyLines.add(line);
  }

  clearNotifyMatches(): void {
    this.notifyLines.clear();
  }

  getNotifyMatchCount(): number {
    return this.notifyLines.size;
  }

  nextMatch(): void {
    if (this.searchMatches.length === 0) return;
    this.searchCurrentMatch = (this.searchCurrentMatch + 1) % this.searchMatches.length;
    this.jumpToVisibleIndex(this.searchMatches[this.searchCurrentMatch] ?? 0);
  }

  previousMatch(): void {
    if (this.searchMatches.length === 0) return;
    this.searchCurrentMatch =
      (this.searchCurrentMatch - 1 + this.searchMatches.length) % this.searchMatches.length;
    this.jumpToVisibleIndex(this.searchMatches[this.searchCurrentMatch] ?? 0);
  }

  getSearchInfo(): { query: string; current: number; total: number } | null {
    if (!this.searchQuery) return null;
    return {
      query: this.searchQuery,
      current: this.searchCurrentMatch + 1,
      total: this.searchMatches.length,
    };
  }

  render(width: number, height: number): string[] {
    this.lastRenderWidth = width;
    this.lastRenderHeight = height;
    const visible = this.visibleLines();
    if (visible.length === 0) return this.renderEmpty(width, height);
    const rows = this.buildRows(visible, width, height, false);
    const rendered = rows.map((row) => row.text);
    while (rendered.length < height) rendered.unshift("");
    return rendered;
  }

  private buildRows(
    visible: ProcessLogLine[],
    width: number,
    height: number,
    native: boolean,
  ): DisplayRow[] {
    const matches = new Set(this.searchMatches);
    const current = this.searchMatches[this.searchCurrentMatch];
    const rows: DisplayRow[] = [];
    const sliceBeforeRender = !native && !this.wrapEnabled;
    const start = sliceBeforeRender
      ? this.viewportStart(visible.length, height, this.centerTarget)
      : 0;
    const lines = sliceBeforeRender ? visible.slice(start, start + height) : visible;
    let target: number | null = null;
    for (const [offset, line] of lines.entries()) {
      const index = start + offset;
      if (index === this.centerTarget) target = rows.length;
      let emphasis: LogLineEmphasis = "none";
      if (index === current) emphasis = "search-current";
      else if (matches.has(index)) emphasis = "search";
      else if (this.notifyLines.has(line.text) || this.notifyLines.has(displayTextOf(line)))
        emphasis = "notify";
      const options = { theme: this.theme, width, emphasis, plain: native };
      const chunks = this.wrapEnabled
        ? renderLogLineWrap(line, options)
        : [renderLogLine(line, options)];
      for (const text of chunks) rows.push({ text, emphasis, stream: line.type });
    }
    if (sliceBeforeRender) return rows;
    const first = this.viewportStart(rows.length, height, target);
    return native ? rows : rows.slice(first, first + height);
  }

  private viewportStart(total: number, height: number, target: number | null): number {
    if (target !== null) this.anchorEnd = target + Math.floor(height / 2) + 1;
    this.centerTarget = null;
    const end = Math.min(total, Math.max(height, this.anchorEnd ?? total));
    if (!this.follow) this.anchorEnd = end;
    return Math.max(0, end - height);
  }

  renderTsp(width: number, height: number, processId: string) {
    this.lastRenderWidth = width;
    this.lastRenderHeight = height;
    const rows = this.buildRows(this.visibleLines(), width, height, true);
    // Preserve touch scroll between frames. Remount at a keyboard/search jump
    // because adapters cannot send Tern's imperative scroll operation.
    if (!this.tspWindow) this.tspJump++;
    const first = Math.max(0, (this.anchorEnd ?? rows.length) - height);
    const start = this.follow ? 0 : Math.min(this.tspWindow?.start ?? first, first);
    const id = ["mpi.ps.logs.scroll", processId, this.tspJump, start].join(".");
    this.tspWindow = { id, start, count: rows.length - start };
    const spans = rows.slice(start).map(({ text, emphasis, stream }, index) => {
      let s = stream === "stderr" ? "warning" : "mono";
      if (emphasis === "notify") s = "info";
      if (emphasis === "search") s = "warning";
      if (emphasis === "search-current") s = "accent";
      const line = plainTextForDisplay(text).trimEnd() || " ";
      return { t: (index ? "\n" : "") + line, s };
    });
    if (!rows.length) spans.push({ t: "No output yet", s: "muted" });
    return {
      id,
      k: "scroll",
      p: {
        role: "mpi.dlg.console-body",
        max: { h: height + "lines" },
        report: true,
        stick: "end",
        pinned: this.follow,
      },
      c: [{ id: id + ".lines", k: "text", p: { spans, wrap: "none", selectable: true } }],
    };
  }

  detachTsp(): void {
    this.tspWindow = null;
  }

  handleScroll(id: string, value: unknown): boolean {
    const window = this.tspWindow;
    if (!window || window.id !== id || !value || typeof value !== "object") return false;
    const report = value as { top?: number; view?: { h?: number }; content?: { h?: number } };
    const top = report.top;
    const height = report.view?.h;
    const total = report.content?.h;
    if (
      typeof top !== "number" ||
      !height ||
      !total ||
      ![top, height, total].every(Number.isFinite) ||
      height <= 0 ||
      total <= 0
    )
      return false;
    const remaining = total - height - top;
    if (remaining <= 1) {
      if (!this.follow) this.scrollToBottom();
    } else {
      this.follow = false;
      this.anchorEnd = window.start + Math.round((window.count * (top + height)) / total);
    }
    return true;
  }

  getStatusParts(): { left: string[]; right: string[] } {
    const dim = (value: string) => this.theme.fg("dim", value);
    const accent = (value: string) => this.theme.fg("accent", value);
    const error = (value: string) => this.theme.fg("error", value);
    const total = this.totalDisplayRows();

    const left: string[] = [];
    const search = this.getSearchInfo();
    if (search) {
      left.push(
        search.total === 0
          ? error(`no matches: "${search.query}"`)
          : `${dim("/")}${search.query} ${dim(`${search.current}/${search.total}`)}`,
      );
    }

    const right: string[] = [];
    if (this.follow) {
      right.push(accent("following"));
    } else if (total === 0) {
      right.push(dim("empty"));
    } else {
      const end = Math.min(total, Math.max(0, this.anchorEnd ?? total));
      const pct = Math.round((end / total) * 100);
      right.push(dim(`${pct}% L${end}/${total}`));
    }
    if (this.streamFilter !== "both") right.push(dim(`[${this.streamFilter}]`));
    if (this.wrapEnabled) right.push(dim("wrap"));

    return { left, right };
  }

  private renderEmpty(width: number, height: number): string[] {
    const title = this.theme.fg("muted", "No output yet");
    const top = Math.max(0, Math.floor((height - 1) / 2));
    const leftPad = Math.max(0, Math.floor((width - visibleWidth(title)) / 2));
    const lines = Array.from({ length: height }, () => "");
    lines[top] = truncateToWidth(`${" ".repeat(leftPad)}${title}`, width);
    return lines;
  }

  private visibleLines(lines = this.lines): ProcessLogLine[] {
    if (this.streamFilter === "both") return lines;
    return lines.filter((line) => line.type === this.streamFilter);
  }

  private totalDisplayRows(visible = this.visibleLines()): number {
    const width = this.lastRenderWidth;
    if (!this.wrapEnabled || width <= 0) return visible.length;
    let total = 0;
    for (const line of visible) {
      const wrapped = renderLogLineWrap(line, {
        theme: this.theme,
        width,
      });
      total += Math.max(1, wrapped.length);
    }
    return total;
  }

  private refreshMatches(): void {
    if (!this.searchQuery) {
      this.searchMatches = [];
      this.searchCurrentMatch = -1;
      return;
    }

    const query = this.searchQuery.toLowerCase();
    this.searchMatches = this.visibleLines().flatMap((line, index) =>
      displayTextOf(line).toLowerCase().includes(query) ? [index] : [],
    );
    if (this.searchCurrentMatch >= this.searchMatches.length) {
      this.searchCurrentMatch = this.searchMatches.length - 1;
    }
  }

  private jumpToVisibleIndex(index: number): void {
    this.follow = false;
    this.tspWindow = null;
    this.centerTarget = index;
  }
}

/**
 * Log lines are untrusted terminal output. Sanitize on ingest so search,
 * notify-match comparison, and rendering all see the same safe text.
 */
function sanitizeLine(line: ProcessLogLine): ProcessLogLine {
  const text = sanitizeForDisplay(line.text);
  return text === line.text ? line : { ...line, text };
}
