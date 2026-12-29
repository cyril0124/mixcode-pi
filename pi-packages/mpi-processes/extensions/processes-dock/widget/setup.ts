import type { EventBus, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { LIVE_STATUSES, type ProcessInfo } from "../../../src/types.js";
import { buildDroppedOutputLine, trimToBudget } from "../../shared/line-buffer.js";
import {
  CHANNELS,
  type CommandPinPayload,
  type ProcessesEndedPayload,
  type ProcessesOutputChangedPayload,
  type ProcessProtocolNotificationPayload,
} from "../../shared/protocol/index.js";
import {
  type ProcessLogLine,
  requestCombinedOutput,
  requestConfig,
  requestProcess,
  requestProcessList,
} from "../client.js";
import {
  ALL_RUNNING,
  DOCK,
  type DockTspContext,
  type DockTspEvent,
  renderLogDock,
  renderLogDockTsp,
} from "../components/log-dock-component.js";
import { createDockState } from "../dock-state.js";
import { connectToProcessLogs, type LogsConnection } from "../logs-client.js";
import { renderStatusStrip, renderStatusTsp, renderStatusWidget, STATUS } from "./status.js";
import type { DockActions, DockState } from "./types.js";

const DOCK_WIDGET_KEY = "processes-dock";
const STATUS_WIDGET_KEY = "processes-status";
const MAX_NOTIFY_MARKERS_PER_PROCESS = 100;
const MAX_PREVIEW_PROCESSES = 8;
const REFRESH_THROTTLE_MS = 125;

interface NotifyMatchMark {
  line: string;
  timestamp: number;
}

export interface DockController {
  actions: DockActions;
  refresh: () => void;
  dispose: () => void;
}

export function setupDockWidgets(ctx: ExtensionContext, events: EventBus): DockController | null {
  if (!ctx.hasUI) return null;

  const config = requestConfig(events);
  const state = createDockState({
    visibility: config.widget.dockDefaultState,
    followEnabled: config.follow.enabledByDefault,
  });

  const notifyMarkers = new Map<string, NotifyMatchMark[]>();
  const previews = new Map<string, ProcessLogLine | null>();
  const disposers: Array<() => void> = [];

  let disposed = false;
  let processes: ProcessInfo[] = [];
  let pinnedLines: ProcessLogLine[] = [];
  let processLogStream: Array<{ processId: string; line: ProcessLogLine }> = [];
  let pinnedConnection: LogsConnection | null = null;
  let pinnedConnectionId: string | null = null;
  const pendingTerminalIds = new Set<string>();

  let hasSeenRunningProcess = false;
  let pendingRefresh: NodeJS.Timeout | null = null;
  let pendingRender: NodeJS.Timeout | null = null;

  const isTsp = () => (ctx.ui as { isTsp?: boolean }).isTsp === true;
  const panelVisible = (showStatus: boolean) => {
    const { visibility } = state.getState();
    return (
      processes.length > 0 &&
      (visibility === "expanded" || (visibility === "collapsed" && !showStatus))
    );
  };
  const render = () => {
    // A direct render supersedes any pending throttled render.
    if (pendingRender) {
      clearTimeout(pendingRender);
      pendingRender = null;
    }
    if (disposed) return;
    const liveConfig = requestConfig(events);
    const current = state.getState();
    const pinned = selectPinnedProcess(processes, current);
    const pinnedId = pinned?.id ?? null;

    if (!panelVisible(liveConfig.widget.showStatusWidget)) {
      ctx.ui.setWidget(DOCK_WIDGET_KEY, undefined, {
        placement: "aboveEditor",
      });
      return;
    }

    const markerLines = new Set(
      (pinnedId ? notifyMarkers.get(pinnedId) : undefined)?.map((mark) => mark.line) ?? [],
    );
    const notifyCounts = new Map(
      [...notifyMarkers.entries()].map(([processId, marks]) => [processId, marks.length]),
    );

    const snapshot = () => ({
      processes,
      pinnedProcess: pinned,
      pinnedLines,
      processLogStream,
      previews,
      notifyLines: markerLines,
      notifyCounts,
      state: current,
    });
    ctx.ui.setWidget(
      DOCK_WIDGET_KEY,
      (_tui, theme: Theme) => ({
        render: (width: number) =>
          renderLogDock(snapshot(), theme, width, liveConfig.widget.dockHeight),
        renderTsp: (context: DockTspContext) =>
          renderLogDockTsp(snapshot(), context, liveConfig.widget.dockHeight),
        getTspFocusId: () => null,
        handleTspEvent: (event: DockTspEvent) => {
          if (disposed || state.getState().visibility === "closed") return false;
          if (event.id === DOCK + ".tabs" && (event.ev === "select" || event.ev === "change")) {
            const target = event.ev === "select" ? event.item : event.value;
            if (typeof target !== "string" || state.getState().visibility !== "expanded")
              return false;
            return pinFromWidget(target === ALL_RUNNING ? null : target);
          }
          if (event.ev !== "action" || event.id !== DOCK + "." + event.act) return false;
          switch (event.act) {
            case "expand":
              actions.expand();
              break;
            case "collapse":
              actions.collapse();
              break;
            case "close":
              actions.close();
              break;
            case "unpin":
              return pinFromWidget(null);
            default:
              return false;
          }
          return true;
        },
        invalidate: () => undefined,
        handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
          if (event.type !== "click") return undefined;
          if (state.getState().visibility === "collapsed") actions.expand();
          else actions.collapse();
          return { handled: true };
        },
      }),
      { placement: "aboveEditor" },
    );
  };

  const renderStatus = () => {
    if (disposed) return;
    const liveConfig = requestConfig(events);
    if (
      !processes.length ||
      !liveConfig.widget.showStatusWidget ||
      state.getState().visibility === "expanded"
    ) {
      ctx.ui.setWidget(STATUS_WIDGET_KEY, undefined, {
        placement: "belowEditor",
      });
      return;
    }
    // A custom widget gets a section header. Pi promotes a single interactive line
    // into its native shared status/seg strip instead, including in narrow layouts.
    if (isTsp()) {
      ctx.ui.setWidget(
        STATUS_WIDGET_KEY,
        (_tui, theme) => ({
          render: (width: number) => renderStatusStrip(processes, pendingTerminalIds, theme, width),
          handleMouse: (event: TuiMouseEvent) => {
            if (disposed || event.type !== "click") return undefined;
            actions.expand();
            return { handled: true };
          },
          invalidate: () => undefined,
        }),
        { placement: "belowEditor" },
      );
      return;
    }
    ctx.ui.setWidget(
      STATUS_WIDGET_KEY,
      (_tui, theme: Theme) => ({
        render: (width: number) => renderStatusWidget(processes, theme, width, pendingTerminalIds),
        handleMouse: (event: TuiMouseEvent) => {
          if (disposed || event.type !== "click") return undefined;
          actions.expand();
          return { handled: true };
        },
        renderTsp: (context: DockTspContext) =>
          renderStatusTsp(processes, pendingTerminalIds, context),
        getTspFocusId: () => null,
        handleTspEvent: (event: DockTspEvent) => {
          if (
            disposed ||
            event.ev !== "action" ||
            !event.id?.startsWith(STATUS + ".") ||
            event.act !== "expand"
          )
            return false;
          actions.expand();
          return true;
        },
        invalidate: () => undefined,
      }),
      { placement: "belowEditor" },
    );
  };

  const hardRefresh = () => {
    if (disposed) return;
    processes = sortProcesses(requestProcessList(events));
    const liveIds = new Set(processes.map((process) => process.id));
    for (const id of previews.keys()) {
      if (!liveIds.has(id)) previews.delete(id);
    }
    for (const id of notifyMarkers.keys()) {
      if (!liveIds.has(id)) notifyMarkers.delete(id);
    }
    for (const id of pendingTerminalIds) {
      if (!liveIds.has(id)) pendingTerminalIds.delete(id);
    }
    if (processes.some((process) => process.status === "running")) {
      hasSeenRunningProcess = true;
    }

    const current = state.getState();
    if (current.focusedProcessId) {
      const pinned = selectPinnedProcess(processes, current);
      if (!pinned) {
        state.actions.setFocus(null);
      }
    }

    for (const process of processes.slice(0, MAX_PREVIEW_PROCESSES)) {
      const lines = requestCombinedOutput(events, process.id, 1);
      previews.set(process.id, lines.at(-1) ?? null);
    }

    if (
      (!processes.length && current.visibility === "expanded") ||
      (hasSeenRunningProcess && processes.every((process) => !LIVE_STATUSES.has(process.status)))
    ) {
      hasSeenRunningProcess = false;
      state.actions.setFocus(null);
      if (requestConfig(events).widget.showStatusWidget) state.actions.collapse();
      else state.actions.close();
    }
    syncView();
  };

  const scheduleRefresh = () => {
    if (disposed || pendingRefresh) return;
    pendingRefresh = setTimeout(() => {
      pendingRefresh = null;
      hardRefresh();
    }, REFRESH_THROTTLE_MS);
  };

  // Coalesce widget redraws, not output. Direct user actions render immediately.
  const scheduleRender = () => {
    if (disposed || pendingRender) return;
    pendingRender = setTimeout(() => {
      pendingRender = null;
      render();
    }, REFRESH_THROTTLE_MS);
  };

  const seedProcessLogStream = () => {
    const current = state.getState();
    if (!panelVisible(requestConfig(events).widget.showStatusWidget) || current.focusedProcessId) {
      processLogStream = [];
      return;
    }
    if (processLogStream.length > 0) return;

    processLogStream = trimToBudget(
      processes
        .filter((process) => LIVE_STATUSES.has(process.status))
        .flatMap((process) =>
          requestCombinedOutput(events, process.id, 4).map((line) => ({
            processId: process.id,
            line,
          })),
        ),
      config.output.maxOutputLines,
      config.output.maxOutputBytes,
      (entry) => entry.line.text,
    );
  };

  const appendPinnedLines = (lines: ProcessLogLine[]) => {
    pinnedLines.push(...lines);
    pinnedLines = trimToBudget(
      pinnedLines,
      config.output.maxOutputLines,
      config.output.maxOutputBytes,
    );
  };

  const syncPinnedConnection = () => {
    const current = state.getState();
    const pinned = selectPinnedProcess(processes, current);
    const shouldStream = current.visibility === "expanded" && pinned;

    if (!shouldStream) {
      pinnedConnection?.unsubscribe();
      pinnedConnection = null;
      pinnedConnectionId = null;
      pinnedLines = trimToBudget(
        pinned ? requestCombinedOutput(events, pinned.id, config.output.defaultTailLines) : [],
        config.output.maxOutputLines,
        config.output.maxOutputBytes,
      );
      return;
    }

    if (pinnedConnection && pinnedConnectionId === pinned.id) return;

    pinnedConnection?.unsubscribe();
    pinnedConnection = null;
    pinnedConnectionId = null;

    const connection = connectToProcessLogs(events, pinned.id, {
      tailLines: config.output.defaultTailLines,
    });
    if (isLogsConnectionError(connection)) {
      pinnedLines = trimToBudget(
        requestCombinedOutput(events, pinned.id, config.output.defaultTailLines),
        config.output.maxOutputLines,
        config.output.maxOutputBytes,
      );
      return;
    }

    pinnedConnection = connection;
    pinnedConnectionId = pinned.id;
    pinnedLines = trimToBudget(
      connection.initialLines,
      config.output.maxOutputLines,
      config.output.maxOutputBytes,
    );

    connection.onChunk((lines: ProcessLogLine[]) => {
      if (disposed) return;
      const id = pinnedConnectionId;
      if (!id) return;
      appendPinnedLines(lines);
      const last = lines.at(-1);
      if (last) previews.set(id, last);
      scheduleRender();
    });
  };

  function syncView() {
    seedProcessLogStream();
    syncPinnedConnection();
    render();
    renderStatus();
  }

  const actions: DockActions = {
    getFocusedProcessId: state.actions.getFocusedProcessId,
    isFollowEnabled: state.actions.isFollowEnabled,
    setFocus(processId) {
      state.actions.setFocus(processId);
      syncView();
    },
    expand() {
      if (!processes.length) processes = sortProcesses(requestProcessList(events));
      if (!processes.length) return;
      state.actions.expand();
      syncView();
    },
    collapse() {
      state.actions.collapse();
      syncView();
    },
    close() {
      state.actions.setFocus(null);
      state.actions.close();
      syncView();
    },
  };

  const handleStarted = () => {
    hasSeenRunningProcess = true;
    pendingTerminalIds.clear();
    const initial = requestConfig(events).widget.dockDefaultState;
    if (initial === "expanded") state.actions.expand();
    else if (initial === "collapsed" && state.getState().visibility === "closed")
      state.actions.collapse();
    scheduleRefresh();
  };

  const isTerminalFailure = (process: ProcessInfo): boolean => {
    if (LIVE_STATUSES.has(process.status)) return false;
    return !(process.status === "exited" && process.success);
  };

  const handleEnded = (rawPayload: unknown) => {
    const process = rawPayload as ProcessesEndedPayload;
    if (isTerminalFailure(process)) pendingTerminalIds.add(process.id);
    scheduleRefresh();
  };

  const handleOutputChanged = (rawPayload: unknown) => {
    const payload = rawPayload as ProcessesOutputChangedPayload;
    if ((!payload.appendedText || payload.appendedText.length === 0) && !payload.droppedLines) {
      scheduleRefresh();
      return;
    }

    const appended = [
      ...(payload.droppedLines ? [buildDroppedOutputLine(payload.droppedLines)] : []),
      ...(payload.appendedText ?? []),
    ];
    if (!pinnedConnection && state.actions.getFocusedProcessId() === payload.id) {
      appendPinnedLines(appended);
    }
    for (const line of appended) {
      previews.set(payload.id, line);
      processLogStream.push({ processId: payload.id, line });
    }
    processLogStream = trimToBudget(
      processLogStream,
      config.output.maxOutputLines,
      config.output.maxOutputBytes,
      (entry) => entry.line.text,
    );
    scheduleRender();
  };

  const handlePin = (payload: unknown) => {
    const command = payload as CommandPinPayload;
    // Pinning can precede the throttled refresh for a newly started process.
    processes = sortProcesses(requestProcessList(events));
    // id: null unpins the dock (mirrors `/ps pin clear`).
    if (command.id === null) {
      state.actions.setFocus(null);
      actions.expand();
      safeReply(command.reply, { ok: true });
      return;
    }
    const process = requestProcess(events, command.id);
    if (!process) {
      safeReply(command.reply, { ok: false, error: "Process not found" });
      return;
    }
    if (!LIVE_STATUSES.has(process.status) && actions.getFocusedProcessId() !== process.id) {
      safeReply(command.reply, {
        ok: false,
        error: "Only running processes can be pinned",
      });
      return;
    }
    state.actions.setFocus(process.id);
    actions.expand();
    safeReply(command.reply, { ok: true });
  };

  function pinFromWidget(id: string | null): boolean {
    let accepted = false;
    const payload: CommandPinPayload = {
      id,
      reply: (result) => {
        accepted = result.ok;
      },
    };
    handlePin(payload);
    return accepted;
  }

  disposers.push(
    events.on(CHANNELS.CONFIG_CHANGED, () => {
      const { dockDefaultState } = requestConfig(events).widget;
      if (dockDefaultState === "closed") actions.close();
      else if (dockDefaultState === "expanded" && processes.length) actions.expand();
      else actions.collapse();
    }),
  );
  disposers.push(events.on(CHANNELS.STARTED, handleStarted));
  disposers.push(events.on(CHANNELS.ENDED, handleEnded));
  disposers.push(events.on(CHANNELS.CHANGED, scheduleRefresh));
  disposers.push(events.on(CHANNELS.OUTPUT_CHANGED, handleOutputChanged));
  disposers.push(
    events.on(CHANNELS.COMMAND_PIN, (payload) => {
      handlePin(payload);
    }),
  );
  disposers.push(
    events.on(CHANNELS.NOTIFICATION, (rawPayload) => {
      const payload = rawPayload as ProcessProtocolNotificationPayload;
      if (payload.kind !== "log_match" || !payload.logMatch) return;
      const list = notifyMarkers.get(payload.processId) ?? [];
      list.push({ line: payload.logMatch.line, timestamp: payload.timestamp });
      if (list.length > MAX_NOTIFY_MARKERS_PER_PROCESS) {
        list.splice(0, list.length - MAX_NOTIFY_MARKERS_PER_PROCESS);
      }
      notifyMarkers.set(payload.processId, list);
      render();
    }),
  );

  hardRefresh();

  return {
    actions,
    refresh: hardRefresh,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (pendingRefresh) clearTimeout(pendingRefresh);
      if (pendingRender) clearTimeout(pendingRender);
      pinnedConnection?.unsubscribe();
      for (const dispose of disposers.splice(0)) dispose();
      ctx.ui.setWidget(DOCK_WIDGET_KEY, undefined, {
        placement: "aboveEditor",
      });
      ctx.ui.setWidget(STATUS_WIDGET_KEY, undefined, {
        placement: "belowEditor",
      });
    },
  };
}

function selectPinnedProcess(processes: ProcessInfo[], state: DockState): ProcessInfo | null {
  return state.focusedProcessId
    ? (processes.find((process) => process.id === state.focusedProcessId) ?? null)
    : null;
}

function sortProcesses(processes: ProcessInfo[]): ProcessInfo[] {
  return [...processes].sort((a, b) => {
    const aLive = LIVE_STATUSES.has(a.status) ? 1 : 0;
    const bLive = LIVE_STATUSES.has(b.status) ? 1 : 0;
    if (bLive !== aLive) return bLive - aLive;
    return b.startTime - a.startTime;
  });
}

function isLogsConnectionError(
  connection: LogsConnection | { ok: false; error: string },
): connection is { ok: false; error: string } {
  return "ok" in connection && connection.ok === false;
}

function safeReply<T>(reply: (result: T) => void, result: T): void {
  try {
    reply(result);
  } catch {
    // Reply callbacks are owned by the requester.
    return;
  }
}
