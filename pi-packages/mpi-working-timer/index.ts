import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type {
  AgentSettledEvent,
  AgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  MessageEndEvent,
  MessageStartEvent,
  MessageUpdateEvent,
  SessionEntry,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";

/** Footer status key. Both hosts sort extension statuses by key. */
export const WORKING_TIMER_STATUS_KEY = "mpi-working-timer";

/** Active-run refresh cadence. Events already refresh during streaming; the
 *  interval keeps the seconds moving through long silent tool calls. */
const TICK_INTERVAL_MS = 1000;

function padTwoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Render a duration as `7s` / `2m 05s` / `1h 02m 03s`. Sub-second remainders are
 * floored, so the label never rounds up past the real elapsed time.
 */
export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${padTwoDigits(minutes)}m ${padTwoDigits(seconds)}s`;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${padTwoDigits(seconds)}s`;
}

/** Render an epoch timestamp as local `YYYY-MM-DD HH:MM:SS`. */
export function formatClockTime(finishedAtMs: number): string {
  const finishedAt = new Date(finishedAtMs);
  return `${finishedAt.getFullYear()}-${padTwoDigits(finishedAt.getMonth() + 1)}-${padTwoDigits(finishedAt.getDate())} ${padTwoDigits(finishedAt.getHours())}:${padTwoDigits(finishedAt.getMinutes())}:${padTwoDigits(finishedAt.getSeconds())}`;
}

/** Whether a message has visible content or a visible transcript container. */
function isVisibleMessage(message: AgentMessage, isMixCode: boolean): boolean {
  switch (message.role) {
    case "system":
      return false;
    case "custom":
      return message.display;
    case "user":
      if (typeof message.content === "string") return message.content.trim().length > 0;
      return message.content.some(
        (block) =>
          (isMixCode && block.type === "image") ||
          (block.type === "text" && block.text.trim().length > 0),
      );
    case "assistant": {
      const hasVisibleContent = message.content.some(
        (block) =>
          block.type === "toolCall" ||
          (block.type === "text" && block.text.trim().length > 0) ||
          (block.type === "thinking" &&
            ((isMixCode && block.redacted === true) || block.thinking.trim().length > 0)),
      );
      if (hasVisibleContent) return true;
      if (isMixCode) return false;

      // Pi restores failure/truncation notices even when the assistant has no content.
      return (
        message.stopReason === "error" ||
        message.stopReason === "aborted" ||
        message.stopReason === "length"
      );
    }
    case "toolResult":
    case "bashExecution":
    case "compactionSummary":
    case "branchSummary":
      return true;
    default:
      return false;
  }
}

/** Match the fork transcript order; bare Pi keeps the context entry order. */
function displayedHistoryEntries(ctx: ExtensionContext, isMixCode: boolean): SessionEntry[] {
  const entries = ctx.sessionManager.buildContextEntries();
  const compaction = entries[0];
  if (!isMixCode || compaction?.type !== "compaction") return entries;

  const branch = ctx.sessionManager.getBranch();
  const compactionIndex = branch.findIndex((entry) => entry.id === compaction.id);
  if (compactionIndex < 0) return entries;

  const laterIds = new Set(branch.slice(compactionIndex + 1).map((entry) => entry.id));
  const retained = entries.slice(1);
  const firstLaterEntry = retained.findIndex((entry) => laterIds.has(entry.id));
  const insertionIndex = firstLaterEntry < 0 ? retained.length : firstLaterEntry;
  return [...retained.slice(0, insertionIndex), compaction, ...retained.slice(insertionIndex)];
}

/** Read the last visible message time in display order, without applying model-only context edits. */
function lastVisibleMessageTimestamp(
  entries: readonly SessionEntry[],
  isMixCode: boolean,
): number | undefined {
  let timestamp: number | undefined;
  const visibleToolCalls = new Set<string>();
  for (const entry of entries) {
    for (const message of sessionEntryToContextMessages(entry)) {
      if (
        message.role === "assistant" &&
        (isMixCode || (message.stopReason !== "aborted" && message.stopReason !== "error"))
      ) {
        for (const block of message.content) {
          if (block.type === "toolCall") visibleToolCalls.add(block.id);
        }
      }
      // Pi consumes a pending call once; MixCode keeps the row available for later result updates.
      if (message.role === "toolResult") {
        if (!visibleToolCalls.has(message.toolCallId)) continue;
        if (!isMixCode) visibleToolCalls.delete(message.toolCallId);
      }
      if (!isVisibleMessage(message, isMixCode) || !Number.isFinite(message.timestamp)) continue;
      timestamp = message.timestamp;
    }
  }
  return timestamp;
}

interface WorkingTimerState {
  /** Epoch ms the current run started, absent when no run is in flight. */
  workingSince?: number;
  /** Epoch ms the last streaming activity occurred in the current run (message_update, tool events). */
  lastActivityAt?: number;
  /** Start time for the pending or streaming assistant response. */
  assistantTimingStartedAtMs?: number;
  completedAssistantDurationMs: number;
  completedAssistantMessageCount: number;
  /** Last status text written for this session; skips redundant host renders when unchanged. */
  lastRenderedText?: string;
  /** True once a status value (including undefined) has been synced for this session. */
  hasRenderedStatus?: boolean;
  /** Last settled run or restored visible message, absent when neither exists. */
  settled?: {
    /** Wall-clock run duration, unavailable when restoring message history. */
    durationMs?: number;
    /** Epoch ms the run settled, or the restored visible message's own timestamp. */
    finishedAtMs: number;
    /** True only for a live run that ended through user cancellation. */
    aborted?: boolean;
  };
}

/** Return the status text, or undefined to clear the footer entry. */
function workingTimerText(state: WorkingTimerState, now: number): string | undefined {
  const { workingSince, lastActivityAt, settled, assistantTimingStartedAtMs } = state;
  let totalDurationMs = state.completedAssistantDurationMs;
  let messageCount = state.completedAssistantMessageCount;
  if (workingSince !== undefined && assistantTimingStartedAtMs !== undefined) {
    totalDurationMs += Math.max(0, now - assistantTimingStartedAtMs);
    messageCount++;
  }
  const average =
    messageCount > 0 ? ` · avg ${formatElapsed(totalDurationMs / messageCount)}/msg` : "";
  if (workingSince !== undefined) {
    const elapsed = `⏱ ${formatElapsed(now - workingSince)}`;
    if (lastActivityAt !== undefined) {
      return `${elapsed}${average} · ${formatElapsed(now - lastActivityAt)} idle`;
    }
    return `${elapsed}${average}`;
  }
  if (settled === undefined) return undefined;
  const duration = settled.durationMs === undefined ? "" : ` ${formatElapsed(settled.durationMs)}`;
  const label = settled.aborted ? "✋ aborted" : "✔ done";
  return `${label}${duration}${average} at ${formatClockTime(settled.finishedAtMs)}`;
}

const extension: ExtensionFactory = (pi: ExtensionAPI) => {
  const hostFlag = process.env.MIXCODE?.trim().toLowerCase();
  const isMixCode = Boolean(
    hostFlag && hostFlag !== "0" && hostFlag !== "false" && hostFlag !== "off",
  );
  // Pi loads a fresh factory instance per session, but a host that reuses
  // extension services (MixCode does for in-tab session replacement) routes more
  // than one session through one instance. Key every timer and ticker by session
  // id so no session can read another's clock or stop another's ticker.
  const states = new Map<string, WorkingTimerState>();
  const tickers = new Map<string, ReturnType<typeof setInterval>>();

  const sessionIdOf = (ctx: ExtensionContext): string => ctx.sessionManager.getSessionId();

  /** Timer state for the session that owns `ctx`, created on first use. */
  const stateFor = (ctx: ExtensionContext): WorkingTimerState => {
    const sessionId = sessionIdOf(ctx);
    const existing = states.get(sessionId);
    if (existing) return existing;
    const created: WorkingTimerState = {
      completedAssistantDurationMs: 0,
      completedAssistantMessageCount: 0,
    };
    states.set(sessionId, created);
    return created;
  };

  const stopTicker = (sessionId: string): void => {
    const ticker = tickers.get(sessionId);
    if (ticker === undefined) return;
    clearInterval(ticker);
    tickers.delete(sessionId);
  };

  const render = (ctx: ExtensionContext): void => {
    const state = stateFor(ctx);
    const nextText = workingTimerText(state, Date.now());
    if (state.hasRenderedStatus && state.lastRenderedText === nextText) return;
    state.hasRenderedStatus = true;
    state.lastRenderedText = nextText;
    ctx.ui.setStatus(WORKING_TIMER_STATUS_KEY, nextText);
  };

  const startTicker = (ctx: ExtensionContext): void => {
    const sessionId = sessionIdOf(ctx);
    stopTicker(sessionId);
    const ticker = setInterval(() => {
      const state = states.get(sessionId);
      if (state?.workingSince === undefined) {
        stopTicker(sessionId);
        return;
      }
      try {
        render(ctx);
      } catch {
        stopTicker(sessionId);
      }
    }, TICK_INTERVAL_MS);
    // Cosmetic status updates must not keep the process alive.
    ticker.unref?.();
    tickers.set(sessionId, ticker);
  };

  /** Clear measurements before a new run or history restoration. */
  const resetState = (state: WorkingTimerState): void => {
    state.workingSince = undefined;
    state.lastActivityAt = undefined;
    state.assistantTimingStartedAtMs = undefined;
    state.completedAssistantDurationMs = 0;
    state.completedAssistantMessageCount = 0;
    state.settled = undefined;
  };

  /** Restore the visible message time with no measured duration or active ticker. */
  const restoreState = (ctx: ExtensionContext): void => {
    stopTicker(sessionIdOf(ctx));
    const state = stateFor(ctx);
    resetState(state);
    state.hasRenderedStatus = false;
    state.lastRenderedText = undefined;
    const entries = displayedHistoryEntries(ctx, isMixCode);
    const finishedAtMs = lastVisibleMessageTimestamp(entries, isMixCode);
    if (finishedAtMs !== undefined) state.settled = { finishedAtMs };
    render(ctx);
  };

  pi.on("session_start", (_event: SessionStartEvent, ctx) => restoreState(ctx));
  pi.on("session_tree", (_event: SessionTreeEvent, ctx) => restoreState(ctx));

  pi.on("agent_start", (_event: AgentStartEvent, ctx) => {
    const state = stateFor(ctx);
    if (state.workingSince === undefined) resetState(state);
    // Retry, compaction, and queued continuations share one clock until agent_settled.
    const now = Date.now();
    state.workingSince ??= now;
    state.lastActivityAt = now;
    state.assistantTimingStartedAtMs = undefined;
    state.settled = undefined;
    render(ctx);
    startTicker(ctx);
  });

  /** Mark activity and re-render; no-op when no run is in flight for this session. */
  const recordActivity = (ctx: ExtensionContext): void => {
    const state = states.get(sessionIdOf(ctx));
    if (state?.workingSince === undefined) return;
    state.lastActivityAt = Date.now();
    render(ctx);
  };

  // Start assistant timing at turn_start rather than `context`, avoiding the host's
  // full transcript clone and per-handler filtering on every model request.
  pi.on("turn_start", (_event: TurnStartEvent, ctx) => {
    const state = states.get(sessionIdOf(ctx));
    if (state?.workingSince === undefined) return;
    const now = Date.now();
    state.lastActivityAt = now;
    state.assistantTimingStartedAtMs = now;
    render(ctx);
  });
  pi.on("message_start", (event: MessageStartEvent, ctx) => {
    if (event.message.role !== "assistant") return;
    const state = states.get(sessionIdOf(ctx));
    if (state?.workingSince === undefined) return;
    state.assistantTimingStartedAtMs ??= Date.now();
    render(ctx);
  });
  pi.on("message_update", (_event: MessageUpdateEvent, ctx) => recordActivity(ctx));
  pi.on("message_end", (event: MessageEndEvent, ctx) => {
    if (event.message.role !== "assistant") return;
    const state = states.get(sessionIdOf(ctx));
    if (state?.workingSince === undefined) return;
    const startedAtMs = state.assistantTimingStartedAtMs;
    if (startedAtMs === undefined) return;

    state.assistantTimingStartedAtMs = undefined;
    if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
      state.completedAssistantDurationMs += Math.max(0, Date.now() - startedAtMs);
      state.completedAssistantMessageCount++;
    }
    render(ctx);
  });
  pi.on("tool_execution_start", (_event: ToolExecutionStartEvent, ctx) => recordActivity(ctx));
  pi.on("tool_execution_end", (_event: ToolExecutionEndEvent, ctx) => recordActivity(ctx));

  pi.on("agent_settled", (event: AgentSettledEvent, ctx) => {
    stopTicker(sessionIdOf(ctx));
    const state = stateFor(ctx);
    if (state.workingSince !== undefined) {
      const finishedAtMs = Date.now();
      state.settled = {
        durationMs: Math.max(0, finishedAtMs - state.workingSince),
        finishedAtMs,
        aborted: event.aborted,
      };
      state.workingSince = undefined;
      state.lastActivityAt = undefined;
      state.assistantTimingStartedAtMs = undefined;
    }
    render(ctx);
  });

  pi.on("session_shutdown", (_event: SessionShutdownEvent, ctx) => {
    const sessionId = sessionIdOf(ctx);
    stopTicker(sessionId);
    states.delete(sessionId);
    ctx.ui.setStatus(WORKING_TIMER_STATUS_KEY, undefined);
  });
};

export default extension;
