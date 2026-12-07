import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionFactory,
  getAgentDir,
  type MessageEndEvent,
  type MessageStartEvent,
  type MessageUpdateEvent,
  type SessionShutdownEvent,
  type SessionStartEvent,
  type SessionTreeEvent,
  type ToolExecutionStartEvent,
  type TurnEndEvent,
  type TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_TPS_METRICS,
  loadTpsConfig,
  parseMetricsArgument,
  TPS_CONFIG_FILENAME,
  TPS_METRIC_DESCRIPTIONS,
  TPS_METRICS,
  type TpsConfig,
  type TpsMetric,
  tpsConfigPath,
  writeTpsConfig,
} from "./config.js";
import { createTpsConfigOverlay } from "./config-overlay.js";

/** Footer status key. Pi and MixCode both sort extension statuses alphabetically by key. */
export const TPS_STATUS_KEY = "mpi-tps";

/** Minimum gap between streaming updates to count as an inference stall (ms). */
const STALL_THRESHOLD_MS = 500;

const MIN_STREAM_MS = 1;
const MIN_STREAM_UPDATES = 5;
const MIN_FALLBACK_UPDATES = 2;
const MIN_INTER_CHUNK_MS = 1;
const MIN_GENERATION_MS = 200;
const ACTIVE_TIME_THRESHOLD_MS = 200;
const STALL_REDUCTION_DENOM = 2;
const STALL_DOMINANCE_RATIO = 0.85;
/** Upper plausibility bound; rates above this indicate buffer-flush dispatch rather than streaming. */
const MAX_PLAUSIBLE_TPS = 10_000;

export interface TurnTelemetry {
  model: { provider: string; modelId: string };
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  timing: {
    ttftMs: number | null;
    totalMs: number;
    generationMs: number;
    streamMs: number | null;
    stallMs: number;
    stallCount: number;
    messageCount: number;
  };
  tps: number | null;
  isPrimaryBranch: boolean;
  rateUsdPerMTokens: number | null;
}

interface TurnTiming {
  turnStartMs: number;
  lastUpdateMs: number;
  firstTokenMs: number | null;
  currentMessageStartMs: number | null;
  assistantMessages: AssistantMessage[];
  totalGenerationMs: number;
  updateCount: number;
  firstStreamUpdateMs: number | null;
  lastStreamUpdateMs: number;
  stallMs: number;
  stallCount: number;
  inStall: boolean;
  messageCount: number;
  isToolCall: boolean;
}

interface SessionTpsState {
  currentTiming: TurnTiming | null;
  /** Per-model highest reliable primary-branch TPS used to clamp fallback tool-call turns. */
  tpsCaps: Map<string, number>;
  lastTelemetry: TurnTelemetry | null;
  activeMetrics: readonly TpsMetric[];
  lastConfigError: string | null;
}

function isAssistantMessage(message: unknown): message is AssistantMessage {
  if (!message || typeof message !== "object") return false;
  const candidate = message as Record<string, unknown>;
  if (candidate.role !== "assistant") return false;
  if (!candidate.usage || typeof candidate.usage !== "object") return false;
  const usage = candidate.usage as Record<string, unknown>;
  return typeof usage.input === "number" && typeof usage.output === "number";
}

/** Format token counts compactly: 567, 1.2K, 2K, 1.5M. */
export function formatTokenCount(count: number): string {
  if (count < 1_000) return String(Math.max(0, Math.round(count)));
  let value: number;
  let suffix: string;
  if (count >= 1_000_000_000) {
    value = count / 1_000_000_000;
    suffix = "B";
  } else if (count >= 1_000_000) {
    value = count / 1_000_000;
    suffix = "M";
  } else {
    value = count / 1_000;
    suffix = "K";
  }
  const formatted = value.toFixed(1);
  return formatted.endsWith(".0") ? `${value.toFixed(0)}${suffix}` : `${formatted}${suffix}`;
}

/** Format duration in seconds: sub-minute with 1 decimal (1.2s), >=60s as compact units (1m 5s). */
export function formatDuration(totalSeconds: number): string {
  const clamped = Math.max(0, totalSeconds);
  if (clamped < 60) {
    return `${clamped.toFixed(1)}s`;
  }
  const wholeSeconds = Math.round(clamped);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m ${seconds}s`;
}

function computeRateUsdPerM(costUsd: number | null, totalTokens: number): number | null {
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0) return null;
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return null;
  const rate = costUsd / (totalTokens / 1_000_000);
  if (!Number.isFinite(rate)) return null;
  return Math.round(rate * 100) / 100;
}

function buildTelemetry(timing: TurnTiming, turnEndMs: number): TurnTelemetry | null {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalTokens = 0;
  let costTotal = 0;
  let hasCost = false;
  let model: { provider: string; modelId: string } | null = null;

  for (const message of timing.assistantMessages) {
    const msgInput = message.usage.input || 0;
    const msgOutput = message.usage.output || 0;
    const msgCacheRead = message.usage.cacheRead || 0;
    const msgCacheWrite = message.usage.cacheWrite || 0;
    input += msgInput;
    output += msgOutput;
    cacheRead += msgCacheRead;
    cacheWrite += msgCacheWrite;
    totalTokens += message.usage.totalTokens || msgInput + msgOutput + msgCacheRead + msgCacheWrite;
    if (message.usage.cost && typeof message.usage.cost.total === "number") {
      costTotal += message.usage.cost.total || 0;
      hasCost = true;
    }
    if (!model && message.provider && message.model) {
      model = { provider: message.provider, modelId: message.model };
    }
  }

  if (output <= 0 || timing.firstTokenMs === null || !model) return null;

  const totalMs = Math.max(0, turnEndMs - timing.turnStartMs);
  const ttftMs = Math.max(0, timing.firstTokenMs - timing.turnStartMs);

  const streamMs =
    timing.updateCount > 0 && timing.firstStreamUpdateMs !== null
      ? Math.max(0, timing.lastStreamUpdateMs - timing.firstStreamUpdateMs)
      : null;

  const avgInterChunkGap =
    streamMs !== null && timing.updateCount > 1 ? streamMs / (timing.updateCount - 1) : 0;

  // Reliability gate: prefer active streaming span excluding TTFT and stalls;
  // fall back to full generation time (conservative, includes TTFT); otherwise null.
  let tps: number | null = null;
  let isPrimaryBranch = false;

  const activeStreamMs = streamMs !== null ? streamMs - timing.stallMs : 0;
  const hasReliableStream =
    streamMs !== null &&
    streamMs >= MIN_STREAM_MS &&
    timing.updateCount >= MIN_STREAM_UPDATES &&
    avgInterChunkGap >= MIN_INTER_CHUNK_MS &&
    timing.stallMs < streamMs &&
    activeStreamMs >= MIN_GENERATION_MS &&
    timing.stallMs < activeStreamMs;

  if (hasReliableStream) {
    tps = Math.round((output / (activeStreamMs / 1000)) * 10) / 10;
    isPrimaryBranch = true;
  } else if (
    timing.updateCount >= MIN_FALLBACK_UPDATES &&
    timing.totalGenerationMs >= MIN_GENERATION_MS
  ) {
    let effectiveGenMs = timing.totalGenerationMs - timing.stallMs;
    const stallsDominate =
      effectiveGenMs < ACTIVE_TIME_THRESHOLD_MS ||
      timing.stallMs > timing.totalGenerationMs * STALL_DOMINANCE_RATIO;
    if (stallsDominate) {
      effectiveGenMs = Math.max(
        timing.totalGenerationMs - timing.stallMs / STALL_REDUCTION_DENOM,
        MIN_GENERATION_MS,
      );
    } else {
      effectiveGenMs = Math.max(effectiveGenMs, MIN_GENERATION_MS);
    }
    tps = Math.round((output / (effectiveGenMs / 1000)) * 10) / 10;
  }

  if (tps !== null && tps > MAX_PLAUSIBLE_TPS) {
    tps = null;
    isPrimaryBranch = false;
  }

  const listPriceCost = hasCost && Number.isFinite(costTotal) && costTotal > 0 ? costTotal : null;

  return {
    model,
    tokens: { input, output, cacheRead, cacheWrite, total: totalTokens },
    timing: {
      ttftMs,
      totalMs,
      generationMs: timing.totalGenerationMs,
      streamMs,
      stallMs: timing.stallMs,
      stallCount: timing.stallCount,
      messageCount: timing.messageCount,
    },
    tps,
    isPrimaryBranch,
    rateUsdPerMTokens: computeRateUsdPerM(listPriceCost, totalTokens),
  };
}

/** Compose a compact single-line status text from telemetry and the selected metric order. */
export function formatTpsStatus(
  telemetry: TurnTelemetry,
  metrics: readonly TpsMetric[],
): string | undefined {
  if (metrics.length === 0) return undefined;

  const parts: string[] = [];
  for (const metric of metrics) {
    switch (metric) {
      case "tps":
        parts.push(telemetry.tps !== null ? `${telemetry.tps.toFixed(1)} tok/s` : "— tok/s");
        break;
      case "ttft":
        if (telemetry.timing.ttftMs !== null) {
          parts.push(`TTFT ${formatDuration(telemetry.timing.ttftMs / 1000)}`);
        }
        break;
      case "stall":
        if (telemetry.timing.stallCount > 0) {
          parts.push(
            `stall ${formatDuration(telemetry.timing.stallMs / 1000)}×${telemetry.timing.stallCount}`,
          );
        }
        break;
      case "duration":
        parts.push(formatDuration(telemetry.timing.totalMs / 1000));
        break;
      case "tokens":
        parts.push(
          `in ${formatTokenCount(telemetry.tokens.input)} · out ${formatTokenCount(telemetry.tokens.output)}`,
        );
        break;
      case "cost":
        if (telemetry.rateUsdPerMTokens !== null) {
          parts.push(`$${telemetry.rateUsdPerMTokens.toFixed(2)}/M`);
        }
        break;
    }
  }

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function completeSetMetrics(trimmedLeft: string) {
  const match = /^(set\s+)(.*)$/i.exec(trimmedLeft);
  if (!match) return null;

  const prefix = match[1]!;
  const rest = match[2]!;
  const parts = rest.split(",");
  const currentToken = (parts.pop() ?? "").trim().toLowerCase();
  const alreadyPicked = new Set(parts.map((part) => part.trim().toLowerCase()));
  const base = parts.length > 0 ? `${parts.join(",")},` : "";

  const candidates = [...TPS_METRICS, "none"].filter(
    (name) => !alreadyPicked.has(name) && name.startsWith(currentToken),
  );
  if (candidates.length === 0) return null;

  return candidates.map((name) => ({
    value: `${prefix}${base}${name}`,
    label: name,
    description:
      name === "none" ? "Hide statusline entry" : TPS_METRIC_DESCRIPTIONS[name as TpsMetric],
  }));
}

function formatUsageHelp(agentDir: string): string {
  const metricList = TPS_METRICS.map((m) => `  ${m.padEnd(10)} ${TPS_METRIC_DESCRIPTIONS[m]}`).join(
    "\n",
  );
  return [
    "Usage: /tps [config | set <metrics|none> | reset | help]",
    `Default metrics: ${DEFAULT_TPS_METRICS.join(", ")}`,
    `Config file: ${tpsConfigPath(agentDir)}`,
    "Metrics:",
    metricList,
  ].join("\n");
}

const extension: ExtensionFactory = (pi: ExtensionAPI) => {
  // Key all mutable state by session id because hosts like MixCode can route
  // multiple sessions through one extension instance.
  const states = new Map<string, SessionTpsState>();

  const sessionIdOf = (ctx: ExtensionContext): string => ctx.sessionManager.getSessionId();

  const stateFor = (ctx: ExtensionContext): SessionTpsState => {
    const sessionId = sessionIdOf(ctx);
    const existing = states.get(sessionId);
    if (existing) return existing;
    const created: SessionTpsState = {
      currentTiming: null,
      tpsCaps: new Map<string, number>(),
      lastTelemetry: null,
      activeMetrics: [...DEFAULT_TPS_METRICS],
      lastConfigError: null,
    };
    states.set(sessionId, created);
    return created;
  };

  const renderSession = (ctx: ExtensionContext, state: SessionTpsState): void => {
    const text = state.lastTelemetry
      ? formatTpsStatus(state.lastTelemetry, state.activeMetrics)
      : undefined;
    ctx.ui.setStatus(TPS_STATUS_KEY, text);
  };

  /** Reload config at session/turn boundaries; surface parse/validation errors once per error text. */
  const reloadConfigForSession = (ctx: ExtensionContext, state: SessionTpsState): void => {
    const loaded = loadTpsConfig(getAgentDir());
    if (!loaded.ok) {
      const errorMessage = `mpi-tps config error (${loaded.path}): ${loaded.error}`;
      if (state.lastConfigError !== errorMessage) {
        state.lastConfigError = errorMessage;
        if (ctx.hasUI) ctx.ui.notify(errorMessage, "error");
      }
      return;
    }
    state.lastConfigError = null;
    state.activeMetrics = loaded.config.metrics;
  };

  const applySavedConfig = (ctx: ExtensionContext, config: TpsConfig): void => {
    const state = stateFor(ctx);
    state.lastConfigError = null;
    state.activeMetrics = config.metrics;
    renderSession(ctx, state);
  };

  const persistMetrics = (ctx: ExtensionCommandContext, metrics: TpsMetric[]): TpsConfig | null => {
    const agentDir = getAgentDir();
    const existing = loadTpsConfig(agentDir);
    const schemaRef = existing.ok ? existing.config.schemaRef : undefined;
    const written = writeTpsConfig(agentDir, {
      metrics,
      ...(schemaRef !== undefined ? { schemaRef } : {}),
    });
    if (!written.ok) {
      ctx.ui.notify(`failed to write ${written.path}: ${written.error}`, "error");
      return null;
    }
    applySavedConfig(ctx, written.config);
    return written.config;
  };

  const resetSession = (ctx: ExtensionContext): void => {
    const state = stateFor(ctx);
    state.currentTiming = null;
    state.lastTelemetry = null;
    reloadConfigForSession(ctx, state);
    renderSession(ctx, state);
  };

  pi.on("session_start", (_event: SessionStartEvent, ctx) => resetSession(ctx));
  pi.on("session_tree", (_event: SessionTreeEvent, ctx) => resetSession(ctx));

  pi.on("session_shutdown", (_event: SessionShutdownEvent, ctx) => {
    states.delete(sessionIdOf(ctx));
    ctx.ui.setStatus(TPS_STATUS_KEY, undefined);
  });

  pi.on("turn_start", (_event: TurnStartEvent, ctx) => {
    const state = stateFor(ctx);
    reloadConfigForSession(ctx, state);
    const now = performance.now();
    state.currentTiming = {
      turnStartMs: now,
      lastUpdateMs: now,
      firstTokenMs: null,
      currentMessageStartMs: null,
      assistantMessages: [],
      totalGenerationMs: 0,
      updateCount: 0,
      firstStreamUpdateMs: null,
      lastStreamUpdateMs: 0,
      stallMs: 0,
      stallCount: 0,
      inStall: false,
      messageCount: 0,
      isToolCall: false,
    };
  });

  pi.on("message_start", (event: MessageStartEvent, ctx) => {
    const timing = states.get(sessionIdOf(ctx))?.currentTiming;
    if (!timing || !isAssistantMessage(event.message)) return;

    const now = performance.now();
    timing.currentMessageStartMs = now;
    timing.messageCount++;
    // Reset stall clock so tool-execution gaps between messages are not counted as stalls.
    timing.lastUpdateMs = now;
    timing.inStall = false;
  });

  // Hot path: O(1) timestamp arithmetic only — no I/O, no allocations, no setStatus writes.
  pi.on("message_update", (event: MessageUpdateEvent, ctx) => {
    const timing = states.get(sessionIdOf(ctx))?.currentTiming;
    if (!timing || !isAssistantMessage(event.message)) return;

    const now = performance.now();
    if (timing.firstTokenMs === null) {
      timing.firstTokenMs = now;
      timing.lastUpdateMs = now;
      return;
    }

    timing.updateCount++;
    if (timing.firstStreamUpdateMs === null) {
      timing.firstStreamUpdateMs = now;
    }
    timing.lastStreamUpdateMs = now;

    const gap = now - timing.lastUpdateMs;
    if (gap >= STALL_THRESHOLD_MS) {
      if (!timing.inStall) timing.stallCount++;
      timing.inStall = true;
      timing.stallMs += gap;
    } else {
      timing.inStall = false;
    }

    timing.lastUpdateMs = now;
  });

  pi.on("tool_execution_start", (_event: ToolExecutionStartEvent, ctx) => {
    const timing = states.get(sessionIdOf(ctx))?.currentTiming;
    if (timing) timing.isToolCall = true;
  });

  pi.on("message_end", (event: MessageEndEvent, ctx) => {
    const timing = states.get(sessionIdOf(ctx))?.currentTiming;
    if (!timing || !isAssistantMessage(event.message)) return;

    const now = performance.now();
    if (timing.currentMessageStartMs !== null) {
      timing.totalGenerationMs += Math.max(0, now - timing.currentMessageStartMs);
      timing.currentMessageStartMs = null;
    }
    timing.assistantMessages.push(event.message);
    timing.lastUpdateMs = now;
  });

  pi.on("turn_end", (_event: TurnEndEvent, ctx) => {
    const state = states.get(sessionIdOf(ctx));
    const timing = state?.currentTiming;
    if (!state || !timing) return;
    state.currentTiming = null;

    const telemetry = buildTelemetry(timing, performance.now());
    if (!telemetry) return;

    const modelKey = `${telemetry.model.provider}:${telemetry.model.modelId}`;
    if (telemetry.isPrimaryBranch && telemetry.tps !== null) {
      const currentCap = state.tpsCaps.get(modelKey);
      if (currentCap === undefined || telemetry.tps > currentCap) {
        state.tpsCaps.set(modelKey, telemetry.tps);
      }
    }

    if (timing.isToolCall && telemetry.tps !== null) {
      const cap = state.tpsCaps.get(modelKey);
      telemetry.tps = cap !== undefined ? Math.min(telemetry.tps, cap) : null;
    }

    state.lastTelemetry = telemetry;
    renderSession(ctx, state);
  });

  async function runInteractiveConfig(ctx: ExtensionCommandContext): Promise<void> {
    if (!ctx.hasUI) {
      ctx.ui.notify("/tps config requires interactive UI", "error");
      return;
    }

    const agentDir = getAgentDir();
    const loaded = loadTpsConfig(agentDir);
    if (!loaded.ok) {
      ctx.ui.notify(`${TPS_CONFIG_FILENAME} (${loaded.path}): ${loaded.error}`, "error");
      return;
    }

    const initial: TpsConfig = {
      metrics: [...loaded.config.metrics],
      ...(loaded.config.schemaRef !== undefined ? { schemaRef: loaded.config.schemaRef } : {}),
    };

    await ctx.ui.custom(
      (tui, theme, _kb, done) =>
        createTpsConfigOverlay({
          theme,
          requestRender: () => tui.requestRender(),
          done: () => done(undefined),
          initial,
          persist: (next) => {
            const written = writeTpsConfig(agentDir, next);
            if (!written.ok) {
              return { ok: false, error: `failed to write ${written.path}: ${written.error}` };
            }
            applySavedConfig(ctx, written.config);
            return { ok: true, config: written.config };
          },
          onError: (message) => ctx.ui.notify(message, "error"),
        }),
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: "72%",
          maxHeight: "80%",
          margin: 1,
        },
      },
    );
  }

  pi.registerCommand("tps", {
    description: "Configure statusline inference speed metrics (config|set|reset|help)",
    ...({ argumentHint: "[config|set <metrics>|reset|help]" } as Record<string, unknown>),
    getArgumentCompletions: (argumentPrefix: string) => {
      const trimmedLeft = argumentPrefix.trimStart();
      if (/^set\s+/i.test(trimmedLeft)) {
        return completeSetMetrics(trimmedLeft);
      }

      const items = [
        {
          value: "config",
          label: "config",
          description: `Toggle metrics in ${TPS_CONFIG_FILENAME}`,
        },
        {
          value: "set ",
          label: "set <metrics>",
          description: `Set ordered metrics (${TPS_METRICS.join(", ")}, or none)`,
        },
        {
          value: "reset",
          label: "reset",
          description: `Reset to default (${DEFAULT_TPS_METRICS.join(", ")})`,
        },
        { value: "help", label: "help", description: "Show /tps usage and metric names" },
      ];
      const lowered = trimmedLeft.toLowerCase();
      const filtered = items.filter((item) => item.value.trim().startsWith(lowered));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const trimmed = args.trim();
      const [rawSub, ...restParts] = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
      const sub = rawSub?.toLowerCase();

      if (!sub || sub === "config") {
        if (restParts.length > 0) {
          ctx.ui.notify("/tps config takes no arguments. Use /tps help for usage.", "error");
          return;
        }
        await runInteractiveConfig(ctx);
        return;
      }

      if (sub === "help" || sub === "--help" || sub === "-h") {
        ctx.ui.notify(formatUsageHelp(getAgentDir()), "info");
        return;
      }

      if (sub === "set") {
        const parsed = parseMetricsArgument(restParts.join(" "));
        if (!parsed.ok) {
          ctx.ui.notify(parsed.error, "error");
          return;
        }
        const saved = persistMetrics(ctx, parsed.metrics);
        if (!saved) return;
        const summary =
          saved.metrics.length > 0 ? saved.metrics.join(", ") : "none (statusline hidden)";
        ctx.ui.notify(`mpi-tps metrics set to: ${summary}`, "info");
        return;
      }

      if (sub === "reset") {
        if (restParts.length > 0) {
          ctx.ui.notify("/tps reset takes no arguments. Use /tps help for usage.", "error");
          return;
        }
        const saved = persistMetrics(ctx, [...DEFAULT_TPS_METRICS]);
        if (!saved) return;
        ctx.ui.notify(`mpi-tps reset to default (${DEFAULT_TPS_METRICS.join(", ")})`, "info");
        return;
      }

      ctx.ui.notify(`unknown /tps subcommand "${rawSub}". Use /tps help for usage.`, "error");
    },
  });
};

export default extension;
