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
import { Stack, truncateToWidth } from "../../../vendor/dependencies.js";
import {
  plainTextForDisplay,
  sanitizeForDisplay,
  truncateForDisplay,
} from "../../shared/display-text.js";
import { buildDroppedOutputLine, trimToBudget } from "../../shared/line-buffer.js";
import { renderLogLine } from "../../shared/log-line.js";
import {
  CHANNELS,
  type CommandWritePayload,
  type ProcessesOutputChangedPayload,
  type ProcessProtocolConfig,
} from "../../shared/protocol/index.js";
import {
  SHORTCUTS_KEY,
  type ShortcutHint,
  ShortcutHintsComponent,
} from "../../shared/shortcut-hints.js";
import { type ShortcutGroup, showShortcutsOverlay } from "../../shared/shortcuts-overlay.js";
import { LineComponent, LinesComponent, statusColor } from "../../shared/ui.js";
import {
  type ProcessLogLine,
  requestClear,
  requestCombinedOutput,
  requestKill,
  requestPin,
  requestProcessList,
} from "../client.js";
import { OverviewPanel } from "./overview-panel.js";

export type OverviewSort = "status" | "started" | "name";

export type OverviewFilter = "all" | "running" | "finished";

export const OVERVIEW_SORTS: OverviewSort[] = ["status", "started", "name"];
export const OVERVIEW_FILTERS: OverviewFilter[] = ["all", "running", "finished"];

interface TspNode {
  readonly id: string;
  readonly k: string;
  readonly p?: Record<string, unknown>;
  readonly c?: readonly TspNode[];
}

interface TspContext {
  readonly cols: number;
  readonly rows: number;
  readonly capabilities?: {
    readonly touch?: boolean;
    readonly features?: ReadonlySet<string>;
    readonly viewportPx?: { readonly w: number; readonly h: number };
  };
}

interface TspEvent {
  readonly ev: string;
  readonly id?: string;
  readonly act?: string;
  readonly item?: string;
  readonly focused?: boolean;
  readonly text?: string;
  readonly from?: number;
  readonly to?: number;
  readonly cursor?: number;
  readonly len?: number;
}

interface TspInput {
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

const OVERVIEW_ID = "mpi.processes.ov";
const SEARCH_ID = OVERVIEW_ID + ".search";
const PICK_PREFIX = OVERVIEW_ID + ".pick.";

function node(id: string, k: string, p: Record<string, unknown>, c?: TspNode[]): TspNode {
  return { id: OVERVIEW_ID + "." + id, k, p, c };
}

function button(act: string, text: string, variant = "quiet", processId?: string): TspNode {
  const id = processId ? act + "." + processId : act;
  return node(id, "button", { text, variant, actions: { click: act } });
}

interface OverviewOptions {
  events: EventBus;
  tui: TUI;
  theme: Theme;
  config: ProcessProtocolConfig;
  getPinnedId: () => string | null;
  initialProcessId?: string;
  onClose: () => void;
}

const MAX_NAME_WIDTH = 16;
const MAX_ID_WIDTH = 10;
const STATUS_WIDTH = 10;
const RUNTIME_WIDTH = 6;
const PREVIEW_LOG_PREFIX = "  ";
const PIN_REPLY_TIMEOUT_MS = 200;
const MIN_OVERVIEW_WIDTH = 40;
const CLASSIC_CHROME_ROWS = 7;
const TSP_CHROME_ROWS = 14;

type Mode = "normal" | "filter-typing";

// Sorting and live updates can move the selected process. Restore selection by ID.
export class OverviewComponent implements Component {
  private processes: ProcessInfo[] = [];
  private selectedIndex = 0;
  private viewOffset = 0;
  private previewLines: ProcessLogLine[] = [];
  private previewOffset = 0;
  private mode: Mode = "normal";
  private stdin?: { target: string; field: Input & TspInput };
  private writeError?: string;
  private readonly filterInput: Input & TspInput = new Input();
  private tspCompact?: boolean;
  private classicTooSmall = false;
  private detailsOpen = false;
  private logsOpen = false;
  private logRows = 1;
  private paused = false;
  private stopError?: string;
  private showShortcuts = false;
  private sort: OverviewSort = "status";
  private filter: OverviewFilter = "all";
  private quickFilter = "";
  private pinUnavailable = false;
  private hasAnyProcesses = false;
  private totalProcessCount = 0;
  private runningProcessCount = 0;
  private readonly disposers: Array<() => void> = [];
  private disposed = false;
  private shortcutsHelp: (() => void) | null = null;

  constructor(private readonly opts: OverviewOptions) {
    this.detailsOpen = !!opts.initialProcessId;
    this.configureFilterInput();
    this.refresh(opts.initialProcessId);
    this.disposers.push(opts.events.on(CHANNELS.CHANGED, () => this.reapplyKeepSelection()));
    this.disposers.push(
      opts.events.on(CHANNELS.OUTPUT_CHANGED, (payload) => this.handleOutputChanged(payload)),
    );
  }

  getTspFocusId(): string | null {
    if (this.disposed || this.tspCompact === undefined) return null;
    if (this.stdin) return OVERVIEW_ID + ".input." + this.stdin.target;
    return this.mode === "filter-typing" ? SEARCH_ID : null;
  }

  renderTsp({ cols, rows, capabilities }: TspContext): TspNode {
    const compact =
      cols < 84 ||
      (capabilities?.viewportPx?.w ?? Infinity) <= 600 ||
      !!capabilities?.touch ||
      !!capabilities?.features?.has("touch");
    this.tspCompact = compact;
    this.logRows = Math.max(1, rows - TSP_CHROME_ROWS);
    this.clampViewOffset();
    this.alignPreview();
    if (compact && this.stdin) this.detailsOpen = true;
    if (this.mode === "filter-typing") this.detailsOpen = false;
    const selected = this.selectedProcess();
    const detail = this.logsOpen || (compact && this.detailsOpen);
    const body: TspNode[] = [];
    const footer: TspNode[] = [];
    if (detail) footer.push(button("back", "Back"));
    if (!detail) {
      const snapshot =
        this.mode === "filter-typing" ? this.filterInput.getTspInputSnapshot?.() : undefined;
      const search = node("search", "input", {
        variant: "field",
        icon: "search",
        clear: true,
        keys: ["/"],
        placeholder: "Filter by name",
        aria: "Filter processes by name",
        text: snapshot?.value ?? this.quickFilter,
        cursor: snapshot?.cursor ?? this.quickFilter.length,
        ...(!compact ? { grow: 1, min: { w: "0ch" } } : {}),
      });
      const counts = {
        all: this.totalProcessCount,
        running: this.runningProcessCount,
        finished: this.totalProcessCount - this.runningProcessCount,
      };
      const filters = node("filter", "tabs", {
        variant: "segmented",
        active: this.filter,
        items: OVERVIEW_FILTERS.map((id) => ({
          id,
          label: id.charAt(0).toUpperCase() + id.slice(1),
          badge: String(counts[id]),
        })),
      });
      if (compact) body.push(search, filters);
      else body.push(node("toolbar", "row", { align: "center", gap: "md" }, [search, filters]));
      if (!selected) {
        body.push(
          node("empty", "empty", {
            title: this.hasAnyProcesses ? "No matching processes" : "No managed processes",
            text: this.hasAnyProcesses
              ? "Change the filter or clear the search."
              : "Start a process with the process tool.",
          }),
        );
      } else {
        const list = this.renderTspProcesses(selected, compact);
        if (compact) body.push(...list);
        else {
          body.push(
            node("split", "row", { role: "mpi.dlg.columns", align: "start", gap: "md" }, [
              node("list", "col", { min: { w: "0ch" } }, list),
              this.renderTspDetails(selected),
            ]),
            this.renderTspOutput(),
          );
        }
      }
      footer.push(button("sort", "Sort: " + this.sort));
      if (this.runningProcessCount < this.totalProcessCount)
        footer.push(button("clear", "Clear finished"));
    } else if (selected) {
      body.push(this.renderTspDetails(selected), this.renderTspOutput());
    }
    if (this.showShortcuts) {
      body.unshift(
        node("shortcuts", "kv", {
          items: [
            { k: "j/k", v: detail ? "Scroll output" : "Move selection" },
            { k: "Ctrl+D/U · Ctrl+F/B", v: "Half page · full page" },
            { k: "g/G", v: "Top · bottom" },
            { k: "h/l", v: "Back · open" },
            { k: "/", v: "Filter by name" },
            { k: "f", v: detail ? "Toggle follow" : "Cycle status" },
            { k: "?", v: "Hide shortcuts" },
          ],
        }),
      );
    }
    footer.push(node("space", "spacer", { grow: 1 }));
    if (!compact)
      footer.push(button("shortcuts", this.showShortcuts ? "Hide shortcuts" : "Shortcuts"));
    footer.push(button("close", "Close"));
    return {
      id: OVERVIEW_ID,
      k: "overlay",
      p: {
        role: "mpi.dlg.sheet",
        anchor: "center",
        modal: true,
        size: compact ? "full" : "lg",
        ...(compact ? { mark: "narrow" } : {}),
        icon: "terminal",
        head: detail && selected ? plainTextForDisplay(selected.name) : "Processes",
        meta: detail ? (this.logsOpen ? "Logs" : "Details") : `${this.runningProcessCount} running`,
        foot: OVERVIEW_ID + ".foot",
        actions: { outside: "close" },
      },
      c: [
        ...body,
        node("foot", "row", { role: "mpi.dlg.foot", align: "center", gap: "sm" }, footer),
      ],
    };
  }

  private renderTspProcesses(selected: ProcessInfo, compact: boolean): TspNode[] {
    const end = Math.min(this.viewOffset + this.maxVisibleRows(), this.processes.length);
    const visible = this.processes.slice(this.viewOffset, end);
    const list = compact
      ? this.renderTspList(selected, visible)
      : this.renderTspTable(selected, visible);
    if (visible.length === this.processes.length) return [list];

    const controls: TspNode[] = [];
    if (this.viewOffset > 0) controls.push(button("previous", "Previous"));
    controls.push(
      node("process-range", "text", {
        role: "mpi.dlg.sub",
        text: `${this.viewOffset + 1}–${end} of ${this.processes.length}`,
      }),
    );
    if (end < this.processes.length) controls.push(button("next", "Next"));
    return [list, node("pages", "row", { align: "center", gap: "sm", wrap: true }, controls)];
  }

  private renderTspList(selected: ProcessInfo, visible: ProcessInfo[]): TspNode {
    const pinnedId = this.opts.getPinnedId();
    const items = visible.map((process) => {
      const key = "pick." + process.id;
      const name = plainTextForDisplay(process.name);
      const runtime = formatRuntime(process.startTime, process.endTime);
      return node(
        key,
        "col",
        {
          role: "mpi.dlg.option",
          mark: process.id === selected.id ? "selected" : undefined,
          actions: { click: "pick" },
          aria: "Open " + name,
        },
        [
          node(key + ".summary", "row", { align: "center", gap: "sm" }, [
            node(key + ".name", "text", {
              role: "mpi.dlg.option.label",
              text: (pinnedId === process.id ? "Pinned · " : "") + name,
              grow: 1,
              truncate: "end",
              min: { w: "0ch" },
            }),
            node(key + ".time", "text", { role: "mpi.dlg.sub", text: runtime }),
            node(key + ".state", "badge", {
              text: formatStatusShort(process),
              tone: statusColor(process),
            }),
          ]),
          node(key + ".command", "text", {
            role: "mpi.dlg.sub",
            truncate: "end",
            text: plainTextForDisplay(process.command),
          }),
        ],
      );
    });
    return node("items", "col", { role: "mpi.dlg.options" }, items);
  }

  private renderTspTable(selected: ProcessInfo, visible: ProcessInfo[]): TspNode {
    const pinnedId = this.opts.getPinnedId();
    return node("table", "table", {
      selectable: true,
      selected: selected.id,
      cols: [
        { id: "name", head: "Process", grow: 1, truncate: "end", priority: 5 },
        { id: "status", head: "State", priority: 5 },
        { id: "runtime", head: "Time", align: "end", mono: true, priority: 2 },
      ],
      rows: visible.map((process) => ({
        id: process.id,
        cells: {
          name: (process.id === pinnedId ? "Pinned · " : "") + plainTextForDisplay(process.name),
          status: { badge: { text: formatStatusShort(process), tone: statusColor(process) } },
          runtime: formatRuntime(process.startTime, process.endTime),
        },
      })),
    });
  }

  private renderTspDetails(selected: ProcessInfo): TspNode {
    const live = LIVE_STATUSES.has(selected.status);
    const controls: TspNode[] = [];
    if (!this.logsOpen) controls.push(button("logs", "Logs", "primary", selected.id));
    const pinned = this.opts.getPinnedId() === selected.id;
    if (live || pinned) {
      controls.push(button("pin", pinned ? "Unpin" : "Pin", "quiet", selected.id));
    }
    if (live) {
      if (!this.stdin && selected.status === "running")
        controls.push(button("stdin", "Stdin", "quiet", selected.id));
      controls.push(
        node("action-space", "spacer", { grow: 1 }),
        button("stop", "Stop", "danger", selected.id),
      );
    }
    const detail = this.tspCompact || this.logsOpen;
    const children = [
      node("summary", "row", { align: "center", gap: "sm" }, [
        node("identity", "text", {
          role: "mpi.dlg.prompt",
          text: plainTextForDisplay(detail ? selected.command : selected.name),
          grow: 1,
          ...(detail ? { wrap: "word", selectable: true } : { truncate: "end" }),
          min: { w: "0ch" },
        }),
        node("state", "badge", { text: formatStatusShort(selected), tone: statusColor(selected) }),
      ]),
      ...(!detail
        ? [
            node("command", "text", {
              spans: [{ t: plainTextForDisplay(selected.command), s: "mono" }],
              wrap: "word",
              selectable: true,
            }),
          ]
        : []),
      node("meta", "text", {
        role: "mpi.dlg.sub",
        text: [
          selected.id,
          "PID " + selected.pid,
          ...(detail ? [formatRuntime(selected.startTime, selected.endTime)] : []),
        ].join(" · "),
        selectable: true,
      }),
    ];
    if (controls.length) children.push(node("actions", "row", { gap: "sm", wrap: true }, controls));
    if (this.stdin) {
      const field = this.stdin.field;
      const snapshot = field.getTspInputSnapshot?.();
      children.push(
        node("input." + selected.id, "input", {
          variant: "field",
          placeholder: "Send a line to stdin",
          text: field.getValue(),
          cursor: snapshot?.cursor ?? field.getValue().length,
        }),
        node("send-actions", "row", { gap: "sm" }, [
          button("send", "Send", "primary", selected.id),
          button("cancel", "Cancel"),
        ]),
      );
    }
    if (this.writeError)
      children.push(node("write-error", "text", { text: this.writeError, tone: "error" }));
    if (this.pinUnavailable)
      children.push(
        node("pin-error", "text", { text: "Pin unavailable: dock not loaded", tone: "warning" }),
      );
    if (this.stopError)
      children.push(node("stop-error", "text", { text: this.stopError, tone: "error" }));
    return node(
      "preview",
      "col",
      { ...(detail ? {} : { role: "mpi.dlg.preview" }), gap: "sm", min: { w: "0ch" } },
      children,
    );
  }

  private renderTspOutput(): TspNode {
    const total = this.previewLines.length;
    const start = this.previewOffset;
    const lines = this.previewLines.slice(start, start + this.previewHeight());
    const navigation = [
      node("output-label", "text", { role: "mpi.dlg.option.label", text: "Output" }),
    ];
    if (total)
      navigation.push(
        node("range", "text", {
          role: "mpi.dlg.sub",
          text:
            total === lines.length
              ? `· ${total} ${total === 1 ? "line" : "lines"}`
              : `· ${start + 1}–${start + lines.length} of ${total}`,
        }),
      );
    navigation.push(node("output-space", "spacer", { grow: 1 }));
    if (start > 0) navigation.push(button("up", "Page up"));
    if (start + lines.length < total) navigation.push(button("down", "Page down"));
    navigation.push(
      button("follow", this.paused ? "Follow" : "Pause", this.paused ? "primary" : "quiet"),
    );
    const output = lines.map(
      (line) => (line.type === "stderr" ? "stderr: " : "") + plainTextForDisplay(line.text),
    );
    return node("console", "col", { gap: "xs" }, [
      node("scroll", "row", { gap: "sm", wrap: true, align: "center" }, navigation),
      node("output", "text", {
        role: "mpi.dlg.console-body",
        text: total ? output.join("\n") : "No output yet",
        selectable: true,
      }),
    ]);
  }

  handleTspEvent(event: TspEvent): boolean {
    if (this.disposed || this.tspCompact === undefined) return false;
    const { id, ev, act, item } = event;
    if (this.stdin && id === this.getTspFocusId()) {
      const { field } = this.stdin;
      if (ev === "submit") this.sendLine();
      else if (ev === "edit" && field.applyTspRangeEdit) {
        const from = event.from ?? 0;
        if (
          !field.applyTspRangeEdit(
            from,
            event.to ?? from,
            event.text ?? "",
            event.cursor,
            event.len,
          )
        )
          return false;
      } else if (ev === "undo") field.applyTspUndo?.();
      else if (ev !== "focus" && ev !== "blur") return false;
      this.requestRender();
      return true;
    }
    if (id === SEARCH_ID) return this.handleSearchEvent(event);
    if (id === OVERVIEW_ID + ".filter" && ev === "select") {
      const filter = OVERVIEW_FILTERS.find((value) => value === item);
      if (!filter) return false;
      this.filter = filter;
      this.reapplyKeepSelection();
      return true;
    }
    const pick =
      this.tspCompact && ev === "action" && act === "pick" && id?.startsWith(PICK_PREFIX);
    if (pick || (id === OVERVIEW_ID + ".table" && (ev === "select" || ev === "activate"))) {
      const targetId = pick ? id?.slice(PICK_PREFIX.length) : item;
      const index = this.processes.findIndex((process) => process.id === targetId);
      if (index < this.viewOffset || index >= this.viewOffset + this.maxVisibleRows()) return false;
      this.mode = "normal";
      if (index !== this.selectedIndex) this.moveSelection(index - this.selectedIndex);
      if (this.tspCompact) this.detailsOpen = true;
      else if (ev === "activate") this.openLogs();
      this.requestRender();
      return true;
    }
    if (ev !== "action" || !act) return false;
    const selected = this.selectedProcess();
    const processAction = ["pin", "stop", "logs", "stdin", "send"].includes(act);
    const target = OVERVIEW_ID + "." + act + (processAction ? "." + selected?.id : "");
    if (id !== target && !(id === OVERVIEW_ID && act === "close")) return false;
    switch (act) {
      case "close":
        this.close();
        break;
      case "back":
        this.goBack();
        break;
      case "shortcuts":
        this.showShortcuts = !this.showShortcuts;
        this.requestRender();
        break;
      case "previous":
      case "next": {
        const pageSize = this.maxVisibleRows();
        const start =
          act === "next" ? this.viewOffset + pageSize : Math.max(0, this.viewOffset - pageSize);
        if (start === this.viewOffset || start >= this.processes.length) return false;
        this.viewOffset = start;
        this.moveSelection(start - this.selectedIndex);
        break;
      }
      case "sort":
        this.cycleSort();
        break;
      case "clear":
        this.clearFinished();
        break;
      case "pin":
        void this.pinSelected();
        break;
      case "stdin":
        this.startInput();
        break;
      case "send":
        this.sendLine();
        break;
      case "cancel":
        this.stdin = undefined;
        this.requestRender();
        break;
      case "stop":
        this.killSelected();
        break;
      case "logs":
        this.openLogs();
        break;
      case "up":
        this.scrollPreview(-this.previewHeight());
        break;
      case "down":
        this.scrollPreview(this.previewHeight());
        break;
      case "follow":
        this.toggleFollow();
        break;
      default:
        return false;
    }
    return true;
  }

  private handleSearchEvent(event: TspEvent): boolean {
    if (this.logsOpen || (this.tspCompact && this.detailsOpen)) return false;
    if (event.ev === "focus" || event.ev === "edit" || event.ev === "undo") this.stdin = undefined;
    const input = this.filterInput;
    if (event.ev === "blur" || event.ev === "submit" || event.focused === false) {
      if (this.mode === "filter-typing") input.onSubmit?.(input.getValue());
      return true;
    }
    if (event.ev === "focus") {
      if (this.mode !== "filter-typing") this.startQuickFilter();
      return true;
    }
    if (event.ev === "action" && event.act === "clear") {
      input.setValue("");
    } else if (event.ev === "edit") {
      const from = event.from ?? 0;
      const to = event.to ?? from;
      const text = event.text ?? "";
      if (input.applyTspRangeEdit) {
        if (!input.applyTspRangeEdit(from, to, text, event.cursor, event.len)) return false;
      } else {
        input.setValue(this.quickFilter.slice(0, from) + text + this.quickFilter.slice(to));
      }
      this.mode = "filter-typing";
    } else if (event.ev === "undo" && input.applyTspUndo) {
      input.applyTspUndo();
      this.mode = "filter-typing";
    } else return false;
    this.syncSearch();
    return true;
  }

  private syncSearch(): void {
    const query = this.filterInput.getValue().trim();
    if (query !== this.quickFilter) {
      this.quickFilter = query;
      this.refresh();
    }
    this.requestRender();
  }

  private openLogs(): void {
    if (!this.selectedProcess()) return;
    this.mode = "normal";
    this.logsOpen = true;
    this.refreshPreview("newest");
    this.requestRender();
  }

  private goBack(): void {
    this.stdin = undefined;
    if (this.logsOpen) {
      this.logsOpen = false;
      if (!this.paused) this.previewOffset = this.lastPage();
    } else {
      this.detailsOpen = false;
    }
    this.requestRender();
  }

  private toggleFollow(): void {
    this.paused = !this.paused;
    if (!this.paused) this.previewOffset = this.lastPage();
    this.requestRender();
  }

  private lastPage(): number {
    return Math.max(0, this.previewLines.length - this.previewHeight());
  }

  private handleTspKey(key: string): boolean {
    const detail = this.logsOpen || (this.tspCompact && this.detailsOpen);
    const listOnly = this.tspCompact && !detail;
    if (key === SHORTCUTS_KEY || (this.showShortcuts && ["q", "escape"].includes(key))) {
      this.showShortcuts = !this.showShortcuts;
      this.requestRender();
      return true;
    }
    if (detail && ["escape", "q", "Q", "h", "left"].includes(key)) {
      this.goBack();
      return true;
    }
    if (key === "l" || key === "right" || (key === "enter" && listOnly)) {
      if (!this.selectedProcess()) return true;
      if (listOnly) {
        this.detailsOpen = true;
        this.requestRender();
      } else if (!this.logsOpen) this.openLogs();
      return true;
    }
    if (detail && ["j", "k", "down", "up"].includes(key)) {
      this.scrollPreview(key === "j" || key === "down" ? 1 : -1);
      return true;
    }
    if (detail && key === "f") {
      this.toggleFollow();
      return true;
    }
    if (detail && key === "/") {
      this.logsOpen = false;
      this.detailsOpen = false;
      if (!this.paused) this.previewOffset = this.lastPage();
    }
    if (listOnly && (key === "g" || key === "G")) {
      const index = key === "g" ? 0 : this.processes.length - 1;
      this.moveSelection(index - this.selectedIndex);
      return true;
    }
    return this.handlePagingKey(key, !!listOnly);
  }

  private handlePagingKey(key: string, listOnly: boolean): boolean {
    const page = listOnly ? this.maxVisibleRows() : this.previewHeight();
    const half = Math.max(1, Math.floor(page / 2));
    const deltas: Record<string, number> = {
      "ctrl+d": half,
      "ctrl+u": -half,
      "ctrl+f": page,
      "ctrl+b": -page,
      pageDown: page,
      pageUp: -page,
    };
    const delta = deltas[key];
    if (delta === undefined) return false;
    if (listOnly) {
      const index = Math.max(0, Math.min(this.processes.length - 1, this.selectedIndex + delta));
      this.moveSelection(index - this.selectedIndex);
    } else this.scrollPreview(delta);
    return true;
  }

  render(width: number): string[] {
    if (this.tspCompact !== undefined) {
      this.tspCompact = undefined;
      this.logsOpen = false;
      this.detailsOpen = false;
    }
    this.clampViewOffset();
    this.alignPreview();
    const tooSmall = width < MIN_OVERVIEW_WIDTH;
    this.classicTooSmall = tooSmall;
    const panel = new OverviewPanel({
      title: tooSmall ? undefined : "Processes",
      headerLeft: tooSmall ? undefined : this.renderHeaderLeft(),
      headerRight: tooSmall ? undefined : this.renderHeaderRight(),
      body: tooSmall ? this.buildTooSmallBody(width) : this.buildBody(),
      footer: tooSmall ? undefined : this.buildFooter(),
      padding: 0,
      borderStyle: (text) => this.opts.theme.fg("dim", text),
      titleStyle: (text) => this.opts.theme.fg("accent", this.opts.theme.bold(text)),
      metaStyle: (text) => this.opts.theme.fg("dim", text),
    });
    return panel.render(width);
  }

  private readonly keyActions: Record<string, () => void> = {
    [Key.down]: () => this.moveSelection(1),
    [Key.up]: () => this.moveSelection(-1),
    [Key.enter]: () => void this.pinSelected(),
    j: () => this.moveSelection(1),
    k: () => this.moveSelection(-1),
    J: () => this.scrollPreview(1),
    K: () => this.scrollPreview(-1),
    g: () => {
      this.scrollPreview(-this.previewLines.length);
    },
    G: () => {
      this.paused = false;
      this.previewOffset = this.lastPage();
      this.requestRender();
    },
    i: () => this.startInput(),
    x: () => this.killSelected(),
    c: () => this.clearFinished(),
    s: () => this.cycleSort(),
    f: () => this.cycleFilter(),
    "/": () => this.startQuickFilter(),
    [SHORTCUTS_KEY]: () => this.openShortcutsHelp(),
  };

  private startInput(): void {
    const selected = this.selectedProcess();
    if (selected?.status !== "running") return;
    this.mode = "normal";
    if (this.tspCompact) this.detailsOpen = true;
    this.writeError = undefined;
    this.stopError = undefined;
    const field = new Input();
    field.onEscape = () => {
      this.stdin = undefined;
    };
    field.onSubmit = () => this.sendLine();
    this.stdin = { target: selected.id, field };
    this.requestRender();
  }

  private sendLine(): void {
    if (!this.stdin || this.stdin.target !== this.selectedProcess()?.id) return;
    const { target, field } = this.stdin;
    this.stdin = undefined;
    this.opts.events.emit(CHANNELS.COMMAND_WRITE, {
      id: target,
      input: field.getValue() + "\n",
      reply: (result) => {
        if (this.disposed || this.selectedProcess()?.id !== target) return;
        this.writeError = result.ok ? undefined : "Write failed: " + result.reason;
        this.requestRender();
      },
    } satisfies CommandWritePayload);
    this.requestRender();
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    const key = parseKey(data) ?? "";
    const closeKey = key === "escape" || key === "ctrl+c" || key === "q" || key === "Q";
    if (this.tspCompact === undefined && this.classicTooSmall) {
      if (closeKey) this.close();
      return;
    }
    if (this.stdin) {
      this.stdin.field.handleInput(data);
      this.requestRender();
      return;
    }
    if (this.mode === "filter-typing") {
      if (key === "ctrl+j" || data === "\n" || key === "ctrl+k") {
        this.moveSelection(key === "ctrl+k" ? -1 : 1);
        return;
      }
      this.filterInput.handleInput(data);
      if (this.tspCompact !== undefined && this.mode === "filter-typing") this.syncSearch();
      else this.requestRender();
      return;
    }

    if (this.tspCompact === undefined ? this.handlePagingKey(key, false) : this.handleTspKey(key))
      return;
    if (closeKey) {
      this.close();
      return;
    }

    this.keyActions[key]?.();
  }

  invalidate(): void {}

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.shortcutsHelp?.();
    this.shortcutsHelp = null;
    for (const dispose of this.disposers.splice(0)) dispose();
  }

  private refresh(preferredId?: string): void {
    const keepId = preferredId ?? this.selectedProcess()?.id;
    const all = requestProcessList(this.opts.events);
    this.hasAnyProcesses = all.length > 0;
    this.totalProcessCount = all.length;
    this.runningProcessCount = all.filter((process) => LIVE_STATUSES.has(process.status)).length;
    this.processes = this.applyView(all);
    const nextIndex = this.processes.findIndex((process) => process.id === keepId);
    if (this.stdin && this.processes[nextIndex]?.status !== "running") this.stdin = undefined;
    if (nextIndex < 0) {
      this.writeError = undefined;
      this.detailsOpen = false;
      this.logsOpen = false;
      this.stopError = undefined;
    }
    if (this.processes.length === 0) {
      this.selectedIndex = 0;
      this.viewOffset = 0;
      this.previewLines = [];
      this.previewOffset = 0;
      return;
    }
    this.selectedIndex =
      nextIndex >= 0 ? nextIndex : Math.min(this.selectedIndex, this.processes.length - 1);
    this.clampViewOffset();
    this.refreshPreview(nextIndex < 0 || preferredId !== undefined ? "newest" : "keep");
  }

  private handleOutputChanged(rawPayload: unknown): void {
    const payload = rawPayload as ProcessesOutputChangedPayload;
    const selected = this.selectedProcess();
    if (!selected || selected.id !== payload.id) return;
    const appended = [
      ...(payload.droppedLines ? [buildDroppedOutputLine(payload.droppedLines)] : []),
      ...(payload.appendedText ?? []),
    ];
    if (appended.length === 0) return;

    const oldLength = this.previewLines.length;
    this.previewLines.push(...appended);
    const combinedLength = this.previewLines.length;
    this.previewLines = trimToBudget(
      this.previewLines,
      this.opts.config.output.maxOutputLines,
      this.opts.config.output.maxOutputBytes,
    );
    if (!this.paused) {
      this.previewOffset = this.lastPage();
    } else {
      const removedFromHead = Math.min(oldLength, combinedLength - this.previewLines.length);
      this.previewOffset = Math.min(
        Math.max(0, this.previewOffset - removedFromHead),
        Math.max(0, this.previewLines.length - 1),
      );
    }
    this.requestRender();
  }

  private applyView(processes: ProcessInfo[]): ProcessInfo[] {
    return applyOverviewView(processes, this.sort, this.filter, this.quickFilter);
  }

  private selectedProcess(): ProcessInfo | null {
    return this.processes[this.selectedIndex] ?? null;
  }

  private moveSelection(delta: number): void {
    if (this.processes.length === 0) return;
    this.stdin = undefined;
    this.writeError = undefined;
    this.stopError = undefined;
    this.selectedIndex =
      (this.selectedIndex + delta + this.processes.length) % this.processes.length;
    this.clampViewOffset();
    this.refreshPreview("newest");
    this.requestRender();
  }

  private clampViewOffset(): void {
    const maxVisible = this.maxVisibleRows();
    if (this.selectedIndex < this.viewOffset) {
      this.viewOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.viewOffset + maxVisible) {
      this.viewOffset = this.selectedIndex - maxVisible + 1;
    }
    this.viewOffset = Math.max(0, Math.min(this.viewOffset, this.processes.length - maxVisible));
  }

  private maxVisibleRows(): number {
    const limit = Math.min(this.processes.length, this.opts.config.processList.maxVisibleProcesses);
    if (this.tspCompact !== undefined) return Math.max(1, limit);
    const available = (this.opts.tui.terminal?.rows ?? 24) - CLASSIC_CHROME_ROWS;
    return Math.max(1, Math.min(limit, available - 1));
  }

  private alignPreview(): void {
    const last = this.lastPage();
    this.previewOffset = this.paused ? Math.min(this.previewOffset, last) : last;
  }

  private scrollPreview(delta: number): void {
    this.previewOffset = Math.max(0, Math.min(this.lastPage(), this.previewOffset + delta));
    this.paused = this.previewOffset < this.lastPage();
    this.requestRender();
  }

  private refreshPreview(align: "newest" | "keep" = "keep"): void {
    const selected = this.selectedProcess();
    if (!selected) {
      this.previewLines = [];
      this.previewOffset = 0;
      return;
    }

    const { defaultTailLines, maxOutputLines, maxOutputBytes } = this.opts.config.output;
    const tail = this.logsOpen ? maxOutputLines : Math.min(defaultTailLines, maxOutputLines);
    const lines = requestCombinedOutput(this.opts.events, selected.id, tail);
    this.previewLines = trimToBudget(lines, maxOutputLines, maxOutputBytes);
    if (align === "newest") {
      this.paused = !this.opts.config.follow.enabledByDefault;
      this.previewOffset = this.lastPage();
    } else {
      this.alignPreview();
    }
  }

  private cycleSort(): void {
    this.sort =
      OVERVIEW_SORTS[(OVERVIEW_SORTS.indexOf(this.sort) + 1) % OVERVIEW_SORTS.length] ?? "status";
    this.reapplyKeepSelection();
  }

  private cycleFilter(): void {
    this.filter =
      OVERVIEW_FILTERS[(OVERVIEW_FILTERS.indexOf(this.filter) + 1) % OVERVIEW_FILTERS.length] ??
      "all";
    this.reapplyKeepSelection();
  }

  private reapplyKeepSelection(): void {
    this.refresh();
    this.requestRender();
  }

  private killSelected(): void {
    const selected = this.selectedProcess();
    if (!selected || !LIVE_STATUSES.has(selected.status)) return;
    this.writeError = undefined;
    this.stopError = undefined;
    void requestKill(this.opts.events, selected.id).then((result) => {
      if (this.disposed || result.ok || this.selectedProcess()?.id !== selected.id) return;
      this.stopError = "Stop failed: " + result.reason;
      this.requestRender();
    });
  }

  private clearFinished(): void {
    requestClear(this.opts.events);
    // CHANNELS.CHANGED re-renders on clear completion.
  }

  private async pinSelected(): Promise<void> {
    const selected = this.selectedProcess();
    if (!selected) return;
    const isPinned = this.opts.getPinnedId() === selected.id;
    if (!isPinned && !LIVE_STATUSES.has(selected.status)) {
      this.requestRender();
      return;
    }
    const result = await requestPin(
      this.opts.events,
      isPinned ? null : selected.id,
      PIN_REPLY_TIMEOUT_MS,
    );
    if (this.disposed) return;
    this.pinUnavailable = !result.ok;
    this.requestRender();
  }

  private configureFilterInput(): void {
    this.filterInput.onSubmit = (query) => {
      this.quickFilter = query.trim();
      this.mode = "normal";
      this.reapplyKeepSelection();
    };
    this.filterInput.onEscape = () => {
      this.quickFilter = "";
      this.filterInput.setValue("");
      this.mode = "normal";
      this.reapplyKeepSelection();
    };
  }

  private startQuickFilter(): void {
    this.filterInput.setValue(this.quickFilter);
    this.mode = "filter-typing";
    this.requestRender();
  }

  private close(): void {
    this.dispose();
    this.opts.onClose();
  }

  // Dispose the stacked help overlay if its parent closes in the background.
  private openShortcutsHelp(): void {
    this.shortcutsHelp?.();
    this.shortcutsHelp = showShortcutsOverlay(this.opts.tui, {
      theme: this.opts.theme,
      groups: this.shortcutGroups(),
    });
  }

  private requestRender(): void {
    this.opts.tui.requestRender();
  }

  private buildBody(): Component {
    if (this.processes.length === 0) {
      return new LinesComponent((w) => this.renderEmptyState(w));
    }

    const body = new Stack({ gap: 0 });
    body.addChild(new LinesComponent((w) => this.renderListRows(w)));
    body.addChild(new LineComponent((w) => this.renderRule(w)));
    body.addChild(new LinesComponent((w) => this.renderPreview(w)));
    return body;
  }

  private buildTooSmallBody(width: number): Component {
    const t = this.opts.theme;
    return new LinesComponent(() => [
      t.fg("warning", "Terminal too small for /ps."),
      t.fg("dim", `Need ${MIN_OVERVIEW_WIDTH} columns, have ${width}.`),
      "",
      t.fg("dim", "Resize or press q/Esc to close."),
    ]);
  }

  private renderEmptyState(width: number): string[] {
    const t = this.opts.theme;
    const filtering = this.hasAnyProcesses;
    const title = t.fg("muted", "No managed processes");
    const description = t.fg(
      "dim",
      filtering
        ? "No processes match the current filter. Press f or / to change it."
        : "Start one with the process tool, then reopen /ps",
    );
    const titleW = visibleWidth(title);
    const descW = visibleWidth(description);

    const lines: string[] = ["", "", "", ""];

    const titleRow = 1;
    const descRow = 3;
    const titlePad = Math.max(0, Math.floor((width - titleW) / 2));
    const descPad = Math.max(0, Math.floor((width - descW) / 2));
    lines[titleRow] = truncateToWidth(`${" ".repeat(titlePad)}${title}`, width, "", true);
    lines[descRow] = truncateToWidth(`${" ".repeat(descPad)}${description}`, width, "", true);
    return lines;
  }

  private renderPinHint(): string {
    const t = this.opts.theme;
    const dim = (value: string) => t.fg("dim", value);
    const accent = (value: string) => t.fg("accent", value);
    if (this.pinUnavailable) return dim("pin (dock not loaded)");
    const selected = this.selectedProcess();
    if (selected && this.opts.getPinnedId() === selected.id) {
      return `${accent("unpin")}`;
    }
    if (selected && !LIVE_STATUSES.has(selected.status)) {
      return dim("pin running only");
    }
    return accent("pin");
  }

  private renderHeaderLeft(): string {
    const parts = [`${this.runningProcessCount}/${this.totalProcessCount} running`];
    if (this.sort !== "status") parts.push(`sort: ${this.sort}`);
    if (this.filter !== "all" || this.quickFilter) {
      const filter = `${this.filter}${this.quickFilter ? ` "${this.quickFilter}"` : ""}`;
      parts.push(`filter: ${filter}`);
    }
    return parts.join(" - ");
  }

  private renderHeaderRight(): string {
    const hiddenAbove = this.viewOffset;
    const hiddenBelow = Math.max(
      0,
      this.processes.length - (this.viewOffset + this.maxVisibleRows()),
    );
    return [
      hiddenAbove > 0 ? `↑ ${hiddenAbove} more` : "",
      hiddenBelow > 0 ? `↓ ${hiddenBelow} more` : "",
    ]
      .filter(Boolean)
      .join(" - ");
  }

  private renderRule(width: number): string {
    const t = this.opts.theme;
    return t.fg("dim", "─".repeat(Math.max(0, width)));
  }

  private renderListRows(width: number): string[] {
    const maxVisible = this.maxVisibleRows();
    const start = this.viewOffset;
    const rows: string[] = [];
    for (let offset = 0; offset < maxVisible; offset++) {
      const index = start + offset;
      const process = this.processes[index];
      rows.push(process ? this.renderRow(process, index === this.selectedIndex, width) : "");
    }
    return rows;
  }

  private renderRow(process: ProcessInfo, selected: boolean, width: number): string {
    const t = this.opts.theme;
    const name = truncateToWidth(sanitizeForDisplay(process.name), MAX_NAME_WIDTH, "", true);
    const id = truncateToWidth(process.id, MAX_ID_WIDTH, "", true);
    const status = truncateToWidth(formatColoredStatusShort(process, t), STATUS_WIDTH, "", true);
    const runtime = truncateToWidth(
      formatRuntime(process.startTime, process.endTime),
      RUNTIME_WIDTH,
      "",
      true,
    );

    const dim = (value: string) => t.fg("dim", value);
    const sep = dim("  ");

    // Leading marker: ◆ for the pinned process, a space otherwise, so every
    // row aligns with no offset when nothing is pinned.
    const marker = this.opts.getPinnedId() === process.id ? t.fg("accent", "◆") : " ";
    const cursor = selected ? t.fg("accent", "›") : " ";
    const shownName = selected ? t.bold(t.fg("accent", name)) : name;
    const left = `${cursor} ${marker} ${shownName}${sep}${dim(id)}${sep}${status}${sep}${runtime}`;
    const remaining = Math.max(0, width - visibleWidth(left) - 2);
    const command = dim(truncateForDisplay(process.command, remaining));
    const line = `${left}${sep}${command}`;

    if (selected) {
      const padded = truncateToWidth(line, width, "", true);
      const pad = Math.max(0, width - visibleWidth(padded));
      return t.bg("selectedBg", `${padded}${" ".repeat(pad)}`);
    }
    return truncateToWidth(line, width, "", true);
  }

  private renderPreview(width: number): string[] {
    const selected = this.selectedProcess();
    if (!selected) return [];
    const t = this.opts.theme;
    const dim = (value: string) => t.fg("dim", value);
    const accent = (value: string) => t.fg("accent", value);

    const header = `${dim(">")} ${accent(truncateForDisplay(selected.command, Math.max(1, width - 2)))}`;
    const body: string[] = [header];
    const available = this.previewHeight();
    const total = this.previewLines.length;
    const start = this.previewOffset;
    const slice = this.previewLines.slice(start, start + available);
    for (const line of slice) {
      body.push(
        renderLogLine(line, {
          theme: t,
          width,
          prefix: dim(PREVIEW_LOG_PREFIX),
        }),
      );
    }
    while (body.length < available + 1) body.push("");
    const pageHint =
      total > available
        ? `  ${start + 1}-${Math.min(start + available, total)} of ${total}  (J/K scroll)`
        : "";
    // Keep the overview stable while moving between processes. A short log
    // still reserves the page-hint row that a longer log uses for scrolling.
    body.push(truncateToWidth(dim(pageHint), width, "", true));
    return body;
  }

  private previewHeight(): number {
    const available =
      this.tspCompact === undefined
        ? (this.opts.tui.terminal?.rows ?? 24) - CLASSIC_CHROME_ROWS - this.maxVisibleRows()
        : this.logRows;
    return Math.max(
      1,
      Math.min(
        available,
        this.opts.config.processList.maxPreviewLines,
        this.opts.config.output.maxOutputLines,
      ),
    );
  }

  private buildFooter(): Component {
    if (this.stdin) {
      const { field } = this.stdin;
      return new LineComponent((width) =>
        truncateToWidth("stdin > " + (field.render(Math.max(1, width - 9))[0] ?? ""), width),
      );
    }
    if (this.mode === "filter-typing") {
      return new LineComponent((width) => {
        const dim = (value: string) => this.opts.theme.fg("dim", value);
        const hints = `  ${dim("enter")} apply  ${dim("esc")} cancel`;
        const rendered =
          this.filterInput.render(Math.max(1, width - visibleWidth(hints) - 1))[0] ?? "";
        return truncateToWidth(`${dim("/")}${rendered}${hints}`, width, "", true);
      });
    }
    const error = this.writeError ?? this.stopError;
    if (error)
      return new LineComponent((width) =>
        this.opts.theme.fg("error", truncateToWidth(error, width)),
      );
    return new ShortcutHintsComponent(() => this.overviewHints(), this.opts.theme);
  }

  private overviewHints(): ShortcutHint[] {
    return [
      { key: "j/k", label: "move" },
      { key: "J/K", label: "scroll" },
      { key: "enter", label: this.renderPinHint() },
      { key: "i", label: "stdin" },
      { key: "x", label: "kill" },
      { key: "c", label: "clear" },
      { key: "s", label: "sort" },
      { key: "f", label: "filter" },
      { key: "/", label: "find" },
      { key: "g/G", label: "top/bot" },
      { key: "q", label: "close" },
    ];
  }

  private shortcutGroups(): ShortcutGroup[] {
    return [
      {
        title: "list",
        rows: [
          { keys: "j / k", description: "move selection" },
          { keys: "g / G", description: "preview top / bottom" },
          { keys: "enter", description: this.renderPinHint() },
          { keys: "i", description: "send a line to stdin" },
          { keys: "x", description: "kill" },
          { keys: "c", description: "clear finished" },
          { keys: "s", description: "sort" },
          { keys: "f", description: "filter" },
          { keys: "/", description: "find by name" },
        ],
      },
      {
        title: "preview",
        rows: [{ keys: "J / K", description: "scroll output" }],
      },
      {
        title: "general",
        rows: [{ keys: "q", description: "close" }],
      },
    ];
  }
}

export function formatStatusShort(process: ProcessInfo): string {
  if (LIVE_STATUSES.has(process.status)) return process.status;
  if (process.status === "exited") {
    return process.success === false ? "failed" : "exited";
  }
  return process.status;
}

function formatColoredStatusShort(process: ProcessInfo, theme: Theme): string {
  return theme.fg(statusColor(process), formatStatusShort(process));
}

export function applyOverviewView(
  processes: ProcessInfo[],
  sort: OverviewSort,
  filter: OverviewFilter,
  quickFilter: string,
): ProcessInfo[] {
  const filtered =
    filter === "running"
      ? processes.filter((process) => LIVE_STATUSES.has(process.status))
      : filter === "finished"
        ? processes.filter((process) => !LIVE_STATUSES.has(process.status))
        : processes;
  const quick = quickFilter
    ? filtered.filter((process) => process.name.toLowerCase().includes(quickFilter.toLowerCase()))
    : filtered;
  const copy = [...quick];
  if (sort === "status") {
    copy.sort((a, b) => {
      const aLive = LIVE_STATUSES.has(a.status) ? 1 : 0;
      const bLive = LIVE_STATUSES.has(b.status) ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      return b.startTime - a.startTime;
    });
  } else if (sort === "started") {
    copy.sort((a, b) => b.startTime - a.startTime);
  } else {
    copy.sort((a, b) => a.name.localeCompare(b.name));
  }
  return copy;
}
