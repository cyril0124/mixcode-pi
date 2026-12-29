import type { EventBus, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Input,
  Key,
  parseKey,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { LIVE_STATUSES, type ProcessInfo } from "../../../src/types.js";
import { formatRuntime } from "../../../src/utils/format.js";
import { Panel, Stack, truncateToWidth } from "../../../vendor/dependencies.js";
import { plainTextForDisplay, truncateForDisplay } from "../../shared/display-text.js";
import { buildDroppedOutputLine } from "../../shared/line-buffer.js";
import { renderProcessTab } from "../../shared/process-tabs.js";
import {
  CHANNELS,
  type ProcessesChangedPayload,
  type ProcessesOutputChangedPayload,
  type ProcessProtocolConfig,
  type ProcessProtocolNotificationPayload,
} from "../../shared/protocol/index.js";
import {
  renderShortcutHints,
  SHORTCUTS_KEY,
  type ShortcutHint,
} from "../../shared/shortcut-hints.js";
import { type ShortcutGroup, showShortcutsOverlay } from "../../shared/shortcuts-overlay.js";
import { LineComponent, LinesComponent, RuleComponent } from "../../shared/ui.js";
import { requestProcessList } from "../client.js";
import { connectToProcessLogs, type LogsConnection, type ProcessLogLine } from "../logs-client.js";
import { LogFileViewer } from "./log-file-viewer.js";

interface TspNode {
  id: string;
  k: string;
  p?: Record<string, unknown>;
  c?: TspNode[];
}

interface TspContext {
  cols: number;
  rows: number;
  capabilities?: { viewportPx?: { w: number }; touch?: boolean };
}

interface TspEvent {
  ev: string;
  id?: string;
  item?: string;
  act?: string;
  value?: unknown;
  from?: number;
  to?: number;
  text?: string;
  cursor?: number;
  len?: number;
}

interface NativeInput {
  getTspInputSnapshot?(): { value: string; cursor: number };
  applyTspRangeEdit?(
    from: number,
    to: number,
    text: string,
    cursor?: number,
    len?: number,
  ): boolean;
  applyTspUndo?(): void;
}

const LOGS = "mpi.ps.logs";
const SEARCH = LOGS + ".query";
const TABS = LOGS + ".tabs";

function button(action: string, text: string, active = false): TspNode {
  return {
    id: LOGS + "." + action,
    k: "button",
    p: {
      ...(action === "up" || action === "down"
        ? { icon: "arrow-" + action, aria: text, title: text }
        : { text }),
      variant: active ? "primary" : "quiet",
      actions: { click: action },
    },
  };
}

type OverlayMode = "normal" | "search-typing" | "search-active";

interface LogOverlayOptions {
  events: EventBus;
  tui: TUI;
  theme: Theme;
  initialProcessId?: string;
  config: ProcessProtocolConfig;
  onClose: () => void;
}

const CHROME_LINES = 9;
const MIN_LOG_ROWS = 5;
const MIN_OVERLAY_WIDTH = 80;
const MIN_OVERLAY_HEIGHT = 12;
const OVERLAY_FRACTION = 0.9;
const MAX_NOTIFY_MARKERS_PER_PROCESS = 100;
const MAX_CACHED_VIEWERS = 12;
const RENDER_THROTTLE_MS = 100;

interface NotifyMatchMark {
  pattern: string;
  line: string;
  stream: "stdout" | "stderr";
  matcherIndex: number;
  timestamp: number;
}

export class LogOverlayComponent implements Component {
  private processes: ProcessInfo[] = [];
  private selectedIndex = 0;
  private tabViewOffset = 0;
  private connection: LogsConnection | null = null;
  private viewer: LogFileViewer | null = null;
  private message: string | null = null;
  private mode: OverlayMode = "normal";
  private searchInput = new Input();
  private tspRows: number | null = null;
  private classicTooSmall = false;
  private hasSeenRunningProcess = false;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly disposers: Array<() => void> = [];
  private disposed = false;
  private readonly notifyMarkers = new Map<string, NotifyMatchMark[]>();
  // Each tab keeps its viewport, search, stream filter and follow state while unsubscribed.
  private readonly viewers = new Map<string, LogFileViewer>();
  private shortcutsHelp: (() => void) | null = null;

  constructor(private readonly opts: LogOverlayOptions) {
    this.configureSearchInput();

    this.refreshProcesses(opts.initialProcessId);
    this.disposers.push(
      opts.events.on(CHANNELS.CHANGED, (payload) => {
        this.handleProcessesChanged(payload as ProcessesChangedPayload);
      }),
    );
    this.disposers.push(
      opts.events.on(CHANNELS.OUTPUT_CHANGED, (payload) => {
        const { id, appendedText = [], droppedLines } = payload as ProcessesOutputChangedPayload;
        const viewer = this.viewers.get(id);
        // The subscribed viewer receives the same output via LOGS_CHUNK.
        if (!viewer || viewer === this.viewer) return;
        viewer.appendLines(
          droppedLines ? [buildDroppedOutputLine(droppedLines), ...appendedText] : appendedText,
        );
      }),
    );
    this.disposers.push(
      opts.events.on(CHANNELS.NOTIFICATION, (payload) => {
        this.handleNotification(payload);
      }),
    );
  }

  private handleNotification(rawPayload: unknown): void {
    const payload = rawPayload as ProcessProtocolNotificationPayload;
    if (payload.kind !== "log_match" || !payload.logMatch) return;
    const mark: NotifyMatchMark = {
      pattern: payload.logMatch.pattern,
      line: payload.logMatch.line,
      stream: payload.logMatch.stream,
      matcherIndex: payload.logMatch.matcherIndex,
      timestamp: payload.timestamp,
    };

    const list = this.notifyMarkers.get(payload.processId) ?? [];
    list.push(mark);
    if (list.length > MAX_NOTIFY_MARKERS_PER_PROCESS) {
      list.splice(0, list.length - MAX_NOTIFY_MARKERS_PER_PROCESS);
    }
    this.notifyMarkers.set(payload.processId, list);

    const selected = this.selectedProcess();
    if (selected && selected.id === payload.processId) {
      this.viewer?.addNotifyMatch(mark);
      this.opts.tui.requestRender();
    }
  }

  getTspFocusId(): string | null {
    return !this.disposed && this.tspRows !== null && this.mode === "search-typing" ? SEARCH : null;
  }

  renderTsp(context: TspContext): TspNode {
    const viewportWidth = context.capabilities?.viewportPx?.w;
    const narrow =
      context.cols <= 64 ||
      (viewportWidth !== undefined && viewportWidth > 0 && viewportWidth <= 600);
    const width = Math.max(8, Math.min(context.cols - (narrow ? 6 : 14), narrow ? 54 : 104));
    this.tspRows = Math.max(
      1,
      Math.min(this.opts.config.processList.maxPreviewLines, context.rows - (narrow ? 13 : 10)),
    );
    const selected = this.selectedProcess();
    const close = button("close", "Close");
    const children: TspNode[] = [close];
    const root: TspNode = {
      id: LOGS,
      k: "overlay",
      p: {
        anchor: "center",
        modal: true,
        role: "mpi.dlg.sheet",
        size: narrow ? "full" : "lg",
        ...(narrow ? { mark: "narrow" } : {}),
        icon: "terminal",
        head: "Process Logs",
        meta: selected
          ? selected.status + " · " + formatRuntime(selected.startTime, selected.endTime)
          : undefined,
        end: close.id,
        actions: { outside: "close" },
      },
      c: children,
    };
    if (!selected) {
      children.push({
        id: LOGS + ".empty",
        k: "empty",
        p: { title: "No processes", detail: "Start a process with the process tool." },
      });
      return root;
    }
    const items = this.processes.map((process) => ({
      id: process.id,
      label: plainTextForDisplay(process.name),
      title: process.status,
    }));
    if (narrow || items.reduce((sum, item) => sum + visibleWidth(item.label) + 5, 0) > width) {
      children.push({
        id: TABS,
        k: "select",
        p: {
          aria: "Process",
          value: selected.id,
          options: items.map(({ id, label, title }) => ({ value: id, label, detail: title })),
        },
      });
    } else {
      children.push({ id: TABS, k: "tabs", p: { active: selected.id, items } });
    }
    children.push({
      id: LOGS + ".meta",
      k: "text",
      p: {
        wrap: "none",
        truncate: "end",
        spans: [
          { t: plainTextForDisplay(selected.command), s: "mono" },
          { t: "   " + selected.id + " · PID " + selected.pid, s: "muted" },
        ],
      },
    });
    const viewer = this.viewer;
    if (!viewer) {
      children.push({
        id: LOGS + ".error",
        k: "empty",
        p: { title: "Logs unavailable", detail: plainTextForDisplay(this.message ?? "") },
      });
      return root;
    }
    const row = (id: string, c: TspNode[]): TspNode => ({
      id: LOGS + "." + id,
      k: "row",
      p: { gap: "xs", wrap: true, align: "center" },
      c,
    });
    const status = viewer.getStatusParts();
    const follow = viewer.isFollowing();
    const info = [...status.left, ...status.right.slice(follow ? 1 : 0)];
    const toolbar: TspNode[] = [
      {
        id: LOGS + ".state",
        k: "badge",
        p: { text: follow ? "Following" : "Paused", tone: follow ? "success" : "neutral" },
      },
      {
        id: LOGS + ".status",
        k: "text",
        p: {
          role: "mpi.dlg.sub",
          text: plainTextForDisplay(info.join(" · ")),
          truncate: "end",
          min: { w: "0ch" },
          grow: 1,
        },
      },
    ];
    if (this.mode !== "search-typing")
      toolbar.push(
        button("up", "Page up"),
        button("down", "Page down"),
        button("follow", follow ? "Pause" : "Follow", !follow),
      );
    children.push(row("navigation", toolbar), viewer.renderTsp(width, this.tspRows, selected.id));
    if (this.mode === "search-typing") {
      const input = this.searchInput as NativeInput;
      const snapshot = input.getTspInputSnapshot?.();
      const text = this.searchInput.getValue();
      children.push({
        id: SEARCH,
        k: "input",
        p: {
          variant: "field",
          icon: "search",
          placeholder: "Search logs",
          text,
          cursor: snapshot?.cursor ?? text.length,
          clear: true,
        },
      });
      children.push(row("edit", [button("apply", "Find", true), button("cancel", "Cancel")]));
    } else {
      if (this.mode === "search-active")
        children.push(
          row("matches", [
            button("previous", "Previous"),
            button("next", "Next"),
            button("clear", "Clear"),
          ]),
        );
      children.push(
        row("controls", [
          button("search", "Search"),
          { id: LOGS + ".space", k: "spacer", p: { grow: 1 } },
          button(
            "stream",
            viewer.getStreamFilter() === "both" ? "Both streams" : viewer.getStreamFilter(),
          ),
          button("wrap", viewer.isWrapEnabled() ? "Unwrap" : "Wrap"),
        ]),
      );
    }
    return root;
  }

  handleTspEvent(event: TspEvent): boolean {
    const { id, ev, act } = event;
    if (this.disposed || !id) return false;
    if (id === TABS && (ev === "select" || ev === "change")) {
      const target = ev === "select" ? event.item : event.value;
      const index = this.processes.findIndex((process) => process.id === target);
      if (index < 0) return false;
      if (index !== this.selectedIndex) this.selectRelative(index - this.selectedIndex);
    } else if (ev === "scroll") {
      if (!this.viewer?.handleScroll(id, event.value)) return false;
    } else if (id === SEARCH && this.mode === "search-typing") {
      const input = this.searchInput as NativeInput;
      if (
        ev === "edit" &&
        typeof event.from === "number" &&
        typeof event.to === "number" &&
        typeof event.text === "string"
      ) {
        if (!input.applyTspRangeEdit) return false;
        input.applyTspRangeEdit(event.from, event.to, event.text, event.cursor, event.len);
      } else if (ev === "undo") input.applyTspUndo?.();
      else if (ev === "action" && act === "clear") this.searchInput.setValue("");
      else if (ev === "submit") this.searchInput.onSubmit?.(this.searchInput.getValue());
      else if (ev !== "focus") return false;
    } else if (ev === "action" && act === "close" && (id === LOGS || id === LOGS + ".close")) {
      this.close();
      return true;
    } else if (ev === "action" && this.viewer && act && id === LOGS + "." + act) {
      if (this.mode === "search-typing") {
        if (act === "apply") this.searchInput.onSubmit?.(this.searchInput.getValue());
        else if (act === "cancel") this.searchInput.onEscape?.();
        else return false;
      } else {
        const keys = new Map([
          ["search", "/"],
          ["follow", "f"],
          ["stream", "s"],
          ["wrap", "w"],
          ["up", "\x1b[5~"],
          ["down", "\x1b[6~"],
          ["previous", "N"],
          ["next", "n"],
          ["clear", "\x1b"],
        ]);
        const key = keys.get(act);
        if (!key || (["previous", "next", "clear"].includes(act) && this.mode !== "search-active"))
          return false;
        this.handleInput(key);
        return true;
      }
    } else return false;
    this.opts.tui.requestRender();
    return true;
  }

  render(width: number): string[] {
    this.tspRows = null;
    const terminalSize = this.getTerminalSize(width);
    const tooSmall =
      terminalSize.columns < MIN_OVERLAY_WIDTH || terminalSize.rows < MIN_OVERLAY_HEIGHT;
    this.classicTooSmall = tooSmall;
    const panel = new Panel({
      title: "Process Logs",
      body: tooSmall
        ? this.buildTooSmallBody(terminalSize.columns, terminalSize.rows)
        : this.buildBody(),
      footer: tooSmall ? undefined : this.buildFooter(),
      border: "round",
      padding: 0,
      borderStyle: (text) => this.opts.theme.fg("dim", text),
      titleStyle: (text) => this.opts.theme.fg("accent", this.opts.theme.bold(text)),
    });

    return panel.render(width);
  }

  private readonly keyActions: Record<string, () => void> = {
    [Key.tab]: () => this.selectRelative(1),
    [Key.left]: () => this.selectRelative(-1),
    [Key.right]: () => this.selectRelative(1),
    h: () => this.selectRelative(-1),
    l: () => this.selectRelative(1),
    [Key.ctrl("f")]: () => this.viewer?.scrollBy(-this.logRows()),
    [Key.ctrl("b")]: () => this.viewer?.scrollBy(this.logRows()),
    [Key.home]: () => this.viewer?.scrollToTop(),
    [Key.end]: () => this.viewer?.scrollToBottom(),
    [Key.shift("tab")]: () => this.selectRelative(-1),
    [Key.down]: () => this.viewer?.scrollBy(-1),
    [Key.up]: () => this.viewer?.scrollBy(1),
    [Key.pageDown]: () => this.viewer?.scrollBy(-this.logRows()),
    [Key.pageUp]: () => this.viewer?.scrollBy(this.logRows()),
    [Key.ctrl("d")]: () => this.viewer?.scrollBy(-this.halfPageRows()),
    [Key.ctrl("u")]: () => this.viewer?.scrollBy(this.halfPageRows()),
    j: () => this.viewer?.scrollBy(-1),
    k: () => this.viewer?.scrollBy(1),
    g: () => this.viewer?.scrollToTop(),
    G: () => this.viewer?.scrollToBottom(),
    s: () => this.viewer?.cycleStreamFilter(),
    f: () => this.viewer?.toggleFollow(),
    w: () => this.viewer?.toggleWrap(),
    "/": () => this.startSearch(),
    [SHORTCUTS_KEY]: () => this.openShortcutsHelp(),
  };

  handleInput(data: string): void {
    if (this.disposed) return;
    const key = parseKey(data);
    const closeKey = key === "escape" || key === "ctrl+c" || key === "q" || key === "Q";
    if (this.tspRows === null && this.classicTooSmall) {
      if (closeKey) this.close();
      return;
    }
    if (this.mode === "search-typing") {
      this.searchInput.handleInput?.(data);
      this.opts.tui.requestRender();
      return;
    }

    if (this.mode === "search-active") {
      if (key === "escape") {
        this.viewer?.clearSearch();
        this.searchInput.setValue("");
        this.mode = "normal";
        this.opts.tui.requestRender();
        return;
      }
      if (key === "n") {
        this.viewer?.nextMatch();
        this.opts.tui.requestRender();
        return;
      }
      if (key === "N") {
        this.viewer?.previousMatch();
        this.opts.tui.requestRender();
        return;
      }
      if (key === "/") {
        this.searchInput.setValue(this.viewer?.getSearchInfo()?.query ?? "");
        this.mode = "search-typing";
        this.opts.tui.requestRender();
        return;
      }
    }

    if (closeKey) {
      this.close();
      return;
    }

    this.keyActions[key ?? ""]?.();

    this.opts.tui.requestRender();
  }

  invalidate(): void {
    return;
  }

  // Throttle only stream-driven redraws. Search and keyboard input need immediate feedback.
  private scheduleRender(): void {
    if (this.disposed || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.opts.tui.requestRender();
    }, RENDER_THROTTLE_MS);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.shortcutsHelp?.();
    this.shortcutsHelp = null;
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.connection?.unsubscribe();
    this.connection = null;
    this.viewer = null;
    this.viewers.clear();
    this.notifyMarkers.clear();
    for (const dispose of this.disposers.splice(0)) dispose();
  }

  private configureSearchInput(): void {
    this.searchInput.onSubmit = (query) => {
      const trimmed = query.trim();
      if (trimmed) {
        this.viewer?.setSearch(trimmed);
        this.mode = "search-active";
      } else {
        this.viewer?.clearSearch();
        this.mode = "normal";
      }
      this.opts.tui.requestRender();
    };

    this.searchInput.onEscape = () => {
      this.searchInput.setValue("");
      this.mode = this.viewer?.getSearchInfo() ? "search-active" : "normal";
      this.opts.tui.requestRender();
    };
  }

  private getTerminalSize(renderWidth: number): {
    columns: number;
    rows: number;
  } {
    return {
      columns: this.opts.tui.terminal.columns ?? process.stdout.columns ?? renderWidth,
      rows: this.opts.tui.terminal.rows ?? process.stdout.rows ?? 0,
    };
  }

  private buildTooSmallBody(columns: number, rows: number): Component {
    return new LinesComponent(() => [
      this.opts.theme.fg("warning", "Terminal size too small:"),
      `   Width = ${columns} Height = ${rows}`,
      "",
      "Needed for current config:",
      `  Width = ${MIN_OVERLAY_WIDTH} Height = ${MIN_OVERLAY_HEIGHT}`,
    ]);
  }

  private buildBody(): Component {
    const body = new Stack({ gap: 0 });
    const selected = this.selectedProcess();
    body.addChild(new LineComponent((width) => this.renderTabBar(width)));
    body.addChild(new LineComponent((width) => this.renderMetaLine(width, selected)));
    body.addChild(new RuleComponent(this.opts.theme));
    body.addChild(
      new LinesComponent((width) => {
        const logRows = this.logRows();
        if (!selected) return this.renderNoProcesses(width, logRows);
        if (!this.viewer) return this.renderUnavailable(width, logRows);
        return this.viewer.render(width, logRows);
      }),
    );
    return body;
  }

  private buildFooter(): Component {
    return new LineComponent((width) => this.renderFooter(width));
  }

  private renderSearchInput(): string {
    const rendered = this.searchInput.render(80)[0] ?? "";
    return `${this.opts.theme.fg("dim", "/")}${rendered.startsWith("> ") ? rendered.slice(2) : rendered}`;
  }

  private logRows(): number {
    if (this.tspRows !== null) return this.tspRows;
    const rows = this.opts.tui.terminal.rows ?? 24;
    const fromTerminal = Math.floor(rows * OVERLAY_FRACTION) - CHROME_LINES;
    return Math.max(
      MIN_LOG_ROWS,
      Math.min(this.opts.config.processList.maxPreviewLines, fromTerminal),
    );
  }

  private close(): void {
    this.dispose();
    this.opts.onClose();
  }

  private halfPageRows(): number {
    return Math.max(1, Math.floor(this.logRows() / 2));
  }

  // Auto-hide can close the log view while its shortcuts overlay still has focus.
  private openShortcutsHelp(): void {
    this.shortcutsHelp?.();
    this.shortcutsHelp = showShortcutsOverlay(this.opts.tui, {
      theme: this.opts.theme,
      groups: this.shortcutGroups(),
    });
  }

  private refreshProcesses(preferredProcessId?: string): void {
    const previousId = this.selectedProcess()?.id;
    this.processes = this.sortProcesses(requestProcessList(this.opts.events));
    if (this.processes.some((process) => process.status === "running")) {
      this.hasSeenRunningProcess = true;
    }

    if (this.processes.length === 0) {
      this.selectedIndex = 0;
      this.connection?.unsubscribe();
      this.connection = null;
      this.viewer = null;
      this.mode = "normal";
      this.pruneRemovedProcesses();
      return;
    }

    const currentId = preferredProcessId ?? previousId;
    const nextIndex = currentId
      ? this.processes.findIndex((process) => process.id === currentId)
      : -1;
    this.selectedIndex =
      nextIndex >= 0 ? nextIndex : Math.min(this.selectedIndex, this.processes.length - 1);
    this.ensureTabVisible();
    if (!this.connection || this.selectedProcess()?.id !== previousId) this.subscribeToSelected();
    this.pruneRemovedProcesses();
  }

  private pruneRemovedProcesses(): void {
    const live = new Set(this.processes.map((process) => process.id));
    for (const id of [...this.viewers.keys()]) {
      if (!live.has(id) && this.viewers.get(id) !== this.viewer) {
        this.viewers.delete(id);
      }
    }
    for (const id of [...this.notifyMarkers.keys()]) {
      if (!live.has(id) && id !== this.selectedProcess()?.id) {
        this.notifyMarkers.delete(id);
      }
    }
  }

  private sortProcesses(processes: ProcessInfo[]): ProcessInfo[] {
    return [...processes].sort((a, b) => {
      const aLive = LIVE_STATUSES.has(a.status) ? 1 : 0;
      const bLive = LIVE_STATUSES.has(b.status) ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      return b.startTime - a.startTime;
    });
  }

  private handleProcessesChanged(change?: ProcessesChangedPayload): void {
    this.refreshProcesses();
    if (this.processes.length === 0 && change?.reason === "cleared") {
      this.opts.tui.requestRender();
      return;
    }
    if (
      this.opts.config.follow.autoHideOnFinish &&
      this.hasSeenRunningProcess &&
      this.processes.every((process) => !LIVE_STATUSES.has(process.status))
    ) {
      this.close();
      return;
    }
    this.opts.tui.requestRender();
  }

  private selectRelative(delta: number): void {
    if (this.processes.length === 0) return;
    this.selectedIndex =
      (this.selectedIndex + delta + this.processes.length) % this.processes.length;
    this.tabViewOffset = this.selectedIndex;
    this.subscribeToSelected();
  }

  private ensureTabVisible(): void {
    if (this.selectedIndex < this.tabViewOffset) {
      this.tabViewOffset = this.selectedIndex;
    }
    this.tabViewOffset = Math.max(0, Math.min(this.tabViewOffset, this.selectedIndex));
  }

  private selectedProcess(): ProcessInfo | null {
    return this.processes[this.selectedIndex] ?? null;
  }

  private subscribeToSelected(): void {
    const selected = this.selectedProcess();
    this.connection?.unsubscribe();
    this.connection = null;
    this.viewer?.detachTsp();
    this.viewer = null;
    this.mode = "normal";
    if (!selected) return;

    const connection = connectToProcessLogs(this.opts.events, selected.id, {
      tailLines: this.opts.config.output.defaultTailLines,
    });

    if (isLogsConnectionError(connection)) {
      this.message = this.opts.theme.fg("warning", connection.error);
      return;
    }

    this.message = null;
    this.connection = connection;

    let viewer = this.viewers.get(selected.id);
    if (!viewer) {
      viewer = new LogFileViewer(connection.initialLines, this.opts.theme, {
        followEnabled: this.opts.config.follow.enabledByDefault,
        maxBufferLines: this.opts.config.output.maxOutputLines,
        maxBufferBytes: this.opts.config.output.maxOutputBytes,
      });
      this.viewers.set(selected.id, viewer);
      this.pruneCachedViewers();
    }
    // Cached viewers already received the intervening output via OUTPUT_CHANGED.
    this.viewer = viewer;
    if (viewer.getSearchInfo()) this.mode = "search-active";

    // A tab can receive watch markers while inactive. Replaying them is idempotent.
    const stored = this.notifyMarkers.get(selected.id);
    if (stored) for (const mark of stored) viewer.addNotifyMatch(mark);

    connection.onChunk((lines: ProcessLogLine[]) => {
      this.viewer?.appendLines(lines);
      this.scheduleRender();
    });
  }

  private pruneCachedViewers(): void {
    while (this.viewers.size > MAX_CACHED_VIEWERS) {
      const oldest = this.viewers.keys().next().value;
      if (oldest === undefined) break;
      const removed = this.viewers.get(oldest);
      if (removed && removed === this.viewer) {
        // Never evict the currently-displayed viewer; rotate it to the end
        // so a fresher entry is evicted instead.
        this.viewers.delete(oldest);
        this.viewers.set(oldest, removed);
        continue;
      }
      this.viewers.delete(oldest);
    }
  }

  private startSearch(): void {
    if (!this.viewer) return;
    this.searchInput.setValue("");
    this.mode = "search-typing";
  }

  private renderTabBar(width: number): string {
    if (this.processes.length === 0) return this.opts.theme.fg("dim", "No processes");

    const parts = this.processes.map((process, index) =>
      renderProcessTab(process, index === this.selectedIndex, this.opts.theme),
    );

    const separator = " ";
    const allTabs = parts.join(separator);
    if (visibleWidth(allTabs) <= width) return truncateToWidth(allTabs, width);

    const window = this.renderTabWindow(parts, separator, width);
    return truncateToWidth(window, width, "", true);
  }

  private renderTabWindow(parts: string[], separator: string, width: number): string {
    const dim = (value: string) => this.opts.theme.fg("dim", value);
    const activeIndex = Math.max(0, this.selectedIndex);
    let start = activeIndex;
    let end = activeIndex;

    while (true) {
      const canGrowLeft = start > 0;
      const canGrowRight = end < parts.length - 1;
      if (!canGrowLeft && !canGrowRight) break;

      const leftFits = canGrowLeft && this.tabWindowFits(parts, separator, start - 1, end, width);
      const rightFits = canGrowRight && this.tabWindowFits(parts, separator, start, end + 1, width);

      if (!leftFits && !rightFits) break;

      if (leftFits && rightFits) {
        if (activeIndex - start <= end - activeIndex) start--;
        else end++;
      } else if (leftFits) start--;
      else end++;
    }

    const left = start > 0 ? dim("← ") : "";
    const right = end < parts.length - 1 ? dim(" →") : "";
    return `${left}${parts.slice(start, end + 1).join(separator)}${right}`;
  }

  private tabWindowFits(
    parts: string[],
    separator: string,
    start: number,
    end: number,
    width: number,
  ): boolean {
    const left = start > 0 ? this.opts.theme.fg("dim", "← ") : "";
    const right = end < parts.length - 1 ? this.opts.theme.fg("dim", " →") : "";
    const rendered = `${left}${parts.slice(start, end + 1).join(separator)}${right}`;
    return visibleWidth(rendered) <= width;
  }

  private renderMetaLine(width: number, process: ProcessInfo | null): string {
    if (!process) return "";
    const dim = (value: string) => this.opts.theme.fg("dim", value);
    const duration = dim(formatRuntime(process.startTime, process.endTime));
    const durationWidth = visibleWidth(duration);
    const separator = ` ${dim("·")} `;
    const leftPrefix = `${dim(process.id)}${separator}`;
    const availableCommandWidth = Math.max(4, width - visibleWidth(leftPrefix) - durationWidth - 1);
    const command = dim(truncateForDisplay(process.command, availableCommandWidth));
    const left = `${leftPrefix}${command}`;
    const gap = Math.max(1, width - visibleWidth(left) - durationWidth);
    return truncateToWidth(`${left}${" ".repeat(gap)}${duration}`, width);
  }

  private renderNoProcesses(width: number, height: number): string[] {
    return centeredBlock(
      width,
      height,
      this.opts.theme.fg("muted", "Start a process with the process tool."),
    );
  }

  private renderUnavailable(width: number, height: number): string[] {
    return centeredBlock(width, height, this.opts.theme.fg("warning", "Logs unavailable."));
  }

  private renderFooter(width: number): string {
    const status = this.viewer?.getStatusParts() ?? { left: [], right: [] };
    const right = status.right.join("  ");
    const rightWidth = visibleWidth(right);
    const leftWidth = Math.max(1, width - rightWidth - 1);
    const left = this.renderFooterLeft(leftWidth, status.left);
    const gap = Math.max(1, width - visibleWidth(left) - rightWidth);
    return truncateToWidth(`${left}${" ".repeat(gap)}${right}`, width);
  }

  private renderFooterLeft(width: number, statusLeft: string[]): string {
    if (this.mode === "search-typing") {
      return truncateToWidth(
        `${this.renderSearchInput()}  ${this.opts.theme.fg("dim", "enter")} apply  ${this.opts.theme.fg("dim", "esc")} cancel`,
        width,
      );
    }

    const leftPrefix = this.message ?? statusLeft.join("  ");
    const prefix = leftPrefix ? `${leftPrefix}  ` : "";
    const keys = renderShortcutHints(
      this.footerHints(),
      this.opts.theme,
      Math.max(1, width - visibleWidth(prefix)),
    );
    return truncateToWidth(`${prefix}${keys}`, width);
  }

  private footerHints(): ShortcutHint[] {
    if (!this.viewer) return [{ key: "q", label: "close" }];
    const hints: ShortcutHint[] = [];
    if (this.mode === "search-active") {
      hints.push(
        { key: "n", label: "next" },
        { key: "N", label: "prev" },
        { key: "/", label: "edit" },
        { key: "esc", label: "clear" },
      );
    }
    const streamFilter = this.viewer?.getStreamFilter() ?? "both";
    const stream = (on: boolean) => (on ? "accent" : "dim");
    const wrapOn = this.viewer?.isWrapEnabled() ?? false;
    hints.push(
      {
        key: "w",
        label: [{ text: "wrap", style: wrapOn ? "accent" : "dim" }],
      },
      { key: "f", label: "follow" },
      { key: "/", label: "search" },
      {
        key: "s",
        label: [
          { text: "stdout", style: stream(streamFilter !== "stderr") },
          { text: "+", style: "dim" },
          { text: "stderr", style: stream(streamFilter !== "stdout") },
        ],
      },
      { key: "j/k", label: "scroll" },
      { key: "pgup/pgdn", label: "page" },
      { key: "^u/^d", label: "half-page" },
      { key: "q", label: "close" },
      { key: "g/G", label: "top/bot" },
      { key: "tab/shift+tab", label: "switch" },
    );
    return hints;
  }

  private shortcutGroups(): ShortcutGroup[] {
    const groups: ShortcutGroup[] = [];
    if (this.mode === "search-active") {
      groups.push({
        title: "search",
        rows: [
          { keys: "n / N", description: "next / previous match" },
          { keys: "/", description: "edit query" },
          { keys: "esc", description: "clear search" },
        ],
      });
    }
    groups.push(
      {
        title: "scrolling",
        rows: [
          { keys: "j / k", description: "line down / up" },
          { keys: "pgup / pgdn", description: "page up / down" },
          { keys: "ctrl+u / ctrl+d", description: "half page up / down" },
          { keys: "g / G", description: "top / bottom" },
        ],
      },
      {
        title: "view",
        rows: [
          { keys: "w", description: "wrap long lines" },
          { keys: "f", description: "follow newest output" },
          { keys: "s", description: "stream: stdout + stderr" },
          { keys: "/", description: "search" },
        ],
      },
      {
        title: "tabs",
        rows: [{ keys: "tab / shift+tab", description: "switch process" }],
      },
      {
        title: "general",
        rows: [{ keys: "q", description: "close" }],
      },
    );
    return groups;
  }
}

function isLogsConnectionError(
  connection: LogsConnection | { ok: false; error: string },
): connection is { ok: false; error: string } {
  return "ok" in connection && connection.ok === false;
}

function centeredBlock(width: number, height: number, content: string): string[] {
  const lines = Array.from({ length: height }, () => "");
  const row = Math.max(0, Math.floor((height - 1) / 2));
  const leftPad = Math.max(0, Math.floor((width - visibleWidth(content)) / 2));
  lines[row] = truncateToWidth(`${" ".repeat(leftPad)}${content}`, width);
  return lines;
}
