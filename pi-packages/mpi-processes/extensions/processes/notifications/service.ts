import type { EventBus } from "@earendil-works/pi-coding-agent";

import type { ProcessManager } from "../../../src/manager/index.js";
import type { ManagerEvent, ProcessInfo } from "../../../src/types.js";
import { CHANNELS, type ProcessProtocolWakeConditions } from "../../shared/protocol/index.js";
import { classifyProcessEnd } from "./classify.js";
import {
  type CompiledLogMatcher,
  compileLogMatchers,
  evaluateLogMatchers,
  type LogMatchResult,
} from "./log-matchers.js";
import type { NotifyConfig, WatchState } from "./registry.js";
import {
  createNotificationRegistry,
  DEFAULT_NOTIFY_CONFIG,
  type NotificationRegistry,
} from "./registry.js";
import type { Attention, ProcessNotificationDetails, ProcessNotificationKind } from "./types.js";

export interface NotificationServiceDeps {
  /** Delivery and log highlighting consume the same notification events. */
  events: EventBus;
  manager: ProcessManager;
  registry: NotificationRegistry;
  getProcess: (id: string) => ProcessInfo | null;
}

interface ProcessMatcherState {
  matchers: CompiledLogMatcher[];
  revision: number;
  generation: number;
}

export function createNotificationService(deps: NotificationServiceDeps): {
  dispose: () => void;
  getWakeConditions: (processId: string) => ProcessProtocolWakeConditions | null;
} {
  const { events, manager, registry, getProcess } = deps;
  let disposed = false;
  const matcherStates = new Map<string, ProcessMatcherState>();

  const unsubscribe = manager.onEvent(handleEvent);

  function handleEvent(event: ManagerEvent): void {
    if (disposed) return;

    if (event.type === "process_ended") {
      // killIntentionally clears its marker as soon as manager.kill() resolves.
      const intentional = registry.consumeIntentionalStop(event.info.id);
      // Let executeStart mark immediate exits before deciding whether to send a second notice.
      setImmediate(() => {
        if (disposed) return;
        handleProcessEnded(event.info, intentional);
      });
      return;
    }

    if (event.type === "process_output_changed") {
      handleOutputChanged(event);
      return;
    }
  }

  function handleProcessEnded(info: ProcessInfo, isIntentionalStop: boolean): void {
    const kind = classifyProcessEnd(info);

    if (isIntentionalStop) {
      const details = buildLifecycleDetails(info, kind, "context");
      events.emit(CHANNELS.NOTIFICATION, details);

      cleanupMatcherState(info.id);
      registry.unregister(info.id);
      return;
    }

    if (registry.consumeStartReported(info.id)) {
      cleanupMatcherState(info.id);
      registry.unregister(info.id);
      return;
    }

    const config = registry.get(info.id);
    const attention = resolveAttention(kind, config);

    const shouldForceDisplay = kind === "crash" || kind === "failure";

    if (attention === "ignore" && !shouldForceDisplay) {
      cleanupMatcherState(info.id);
      registry.unregister(info.id);
      return;
    }

    const effectiveAttention: Attention =
      attention === "ignore" && shouldForceDisplay ? "context" : attention;

    const details = buildLifecycleDetails(info, kind, effectiveAttention);
    events.emit(CHANNELS.NOTIFICATION, details);

    cleanupMatcherState(info.id);
    registry.unregister(info.id);
  }

  function handleOutputChanged(event: ManagerEvent & { type: "process_output_changed" }): void {
    if (!event.appendedText || event.appendedText.length === 0) return;

    const watchState = registry.getWatchState(event.id);
    if (!watchState) return;

    const state = syncMatcherState(event.id, watchState);
    if (!state) return;

    const matchTime = performance.now();
    const matches = evaluateLogMatchers(state.matchers, event.appendedText, matchTime);

    const processInfo = getProcess(event.id);
    const timestamp = Date.now();

    for (const match of matches) {
      const attention = match.on;
      const details = buildLogMatchDetails(event.id, processInfo, match, attention, timestamp);
      events.emit(CHANNELS.NOTIFICATION, details);
    }
  }

  function resolveAttention(kind: ProcessNotificationKind, config: NotifyConfig | null): Attention {
    switch (kind) {
      case "success":
        return config?.onSuccess ?? DEFAULT_NOTIFY_CONFIG.onSuccess;
      case "failure":
      case "crash":
        return config?.onFailure ?? DEFAULT_NOTIFY_CONFIG.onFailure;
      case "killed":
        return config?.onKilled ?? DEFAULT_NOTIFY_CONFIG.onKilled;
      case "log_match":
        return "turn";
      case "log_match_suppressed":
        return "context";
    }
  }

  function buildLifecycleDetails(
    info: ProcessInfo,
    kind: ProcessNotificationKind,
    attention: Attention,
  ): ProcessNotificationDetails {
    const elapsed =
      info.endTime !== null && info.startTime > 0
        ? Math.round((info.endTime - info.startTime) / 1000)
        : null;

    let summary: string;
    if (kind === "success") {
      summary =
        elapsed !== null
          ? `Process "${info.name}" succeeded after ${elapsed}s.`
          : `Process "${info.name}" succeeded.`;
    } else if (kind === "killed" && info.signal) {
      const number =
        info.signal.number === null ? "" : ` (${info.signal.number}, ${info.signal.description})`;
      summary = `Process "${info.name}" ended after receiving ${info.signal.name}${number}.`;
    } else if (info.exitCode !== null && info.exitCode !== 0) {
      summary =
        elapsed !== null
          ? `Process "${info.name}" failed with exit code ${info.exitCode} after ${elapsed}s.`
          : `Process "${info.name}" failed with exit code ${info.exitCode}.`;
    } else {
      summary = `Process "${info.name}" failed.`;
    }

    return {
      kind,
      processId: info.id,
      processName: info.name,
      command: info.command,
      timestamp: info.endTime ?? Date.now(),
      summary,
      status: info.status,
      exitCode: info.exitCode,
      endReason: info.endReason,
      signal: info.signal,
      attention,
    };
  }

  function buildLogMatchDetails(
    processId: string,
    processInfo: ProcessInfo | null,
    match: LogMatchResult,
    attention: Attention,
    timestamp: number,
  ): ProcessNotificationDetails {
    const name = processInfo?.name ?? processId;
    const command = processInfo?.command ?? "";
    const truncatedLine = match.line.length > 160 ? `${match.line.slice(0, 157)}...` : match.line;

    return {
      kind: "log_match",
      processId,
      processName: name,
      command,
      timestamp,
      summary: `Process "${name}" matched log pattern "${match.pattern}" on ${match.stream}.`,
      logMatch: {
        pattern: match.pattern,
        mode: match.mode,
        stream: match.stream,
        line: truncatedLine,
        matcherIndex: match.matcherIndex,
      },
      attention,
    };
  }

  function syncMatcherState(processId: string, watchState: WatchState): ProcessMatcherState | null {
    const existing = matcherStates.get(processId);

    if (existing?.revision === watchState.revision) return existing;

    const next = compileLogMatchers(
      { logMatches: watchState.logMatches },
      existing?.generation === watchState.generation ? existing.matchers : [],
    );

    if (next.length === 0) {
      matcherStates.delete(processId);
      return null;
    }

    const state: ProcessMatcherState = {
      matchers: next,
      revision: watchState.revision,
      generation: watchState.generation,
    };
    matcherStates.set(processId, state);
    return state;
  }

  function cleanupMatcherState(processId: string): void {
    matcherStates.delete(processId);
  }

  function getWakeConditions(processId: string): ProcessProtocolWakeConditions | null {
    const config = registry.get(processId);
    if (!config) return null;
    const watchState = registry.getWatchState(processId);
    const state = watchState ? syncMatcherState(processId, watchState) : null;
    const firedByIndex = new Map<number, boolean>();
    for (const matcher of state?.matchers ?? []) {
      firedByIndex.set(matcher.matcherIndex, matcher.fired);
    }
    return {
      exitAttention: {
        success: config.onSuccess ?? DEFAULT_NOTIFY_CONFIG.onSuccess,
        failure: config.onFailure ?? DEFAULT_NOTIFY_CONFIG.onFailure,
        killed: config.onKilled ?? DEFAULT_NOTIFY_CONFIG.onKilled,
      },
      watches: (watchState?.logMatches ?? []).map((entry, index) => ({
        pattern: entry.pattern,
        mode: entry.mode ?? "literal",
        stream: entry.stream ?? "both",
        repeat: entry.repeat ?? false,
        on: entry.on ?? "turn",
        fired: firedByIndex.get(index) ?? false,
      })),
    };
  }

  return {
    dispose() {
      disposed = true;
      unsubscribe();
      matcherStates.clear();
    },
    getWakeConditions,
  };
}

export { createNotificationRegistry };
