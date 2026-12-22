import { existsSync, statSync } from "node:fs";
import type {
  AgentEndEvent,
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionFactory,
  SessionCompactEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";

/** Footer status key. Both hosts sort extension statuses by key. */
export const SESSION_SYNC_STATUS_KEY = "mpi-session-sync";

/** Footer indicator shown when the session file changes outside this process. */
export const EXTERNAL_UPDATE_STATUS = "↻ external update (/session-sync)";

/** Poll cadence in milliseconds when auto-sync is off. Polling avoids missed inotify events on NFS. */
export const POLL_INTERVAL_MS = 2_000;

/** Default auto-sync cadence when enabled without an explicit interval. */
export const DEFAULT_AUTO_SYNC_INTERVAL_MS = 5_000;

/** Fixed auto-sync cadence used by the `/session-sync-auto` shortcut command. */
export const SESSION_SYNC_AUTO_INTERVAL_MS = 2_000;

/** Minimum allowed auto-sync interval to avoid tight reload loops. */
export const MIN_AUTO_SYNC_INTERVAL_MS = 1_000;

/** Maximum allowed auto-sync interval (24 hours, safely below 32-bit timer overflow). */
export const MAX_AUTO_SYNC_INTERVAL_MS = 86_400_000;

const SYNC_USAGE =
  "Usage: /session-sync [auto [on [interval] | off | status | <interval>] | help|--help|-h]";

const SYNC_AUTO_USAGE = "Usage: /session-sync-auto [help|--help|-h]";

/**
 * Process-scoped store for per-session auto-sync settings.
 *
 * Pi's extension loader imports modules with `moduleCache: false`, so every
 * `switchSession()` reload instantiates a fresh module closure. Storing the
 * enabled toggle and interval on `globalThis` preserves auto-sync across reloads
 * without mutating the shared `.jsonl` session file.
 */
const AUTO_SYNC_STORE_KEY = Symbol.for("mpi-session-sync.auto-configs");

interface AutoSyncConfig {
  enabled: boolean;
  intervalMs: number;
}

interface FileFingerprint {
  size: number;
  mtimeMs: number;
}

interface SessionSyncState {
  sessionFile: string | undefined;
  baseline: FileFingerprint | undefined;
  entryCount: number;
  leafId: string | null;
  dirty: boolean;
  syncInFlight: boolean;
  pendingAutoSync: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
}

type IntervalParseResult = { ok: true; ms: number } | { ok: false; error: string };

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

function getAutoSyncStore(): Map<string, AutoSyncConfig> {
  const holder = globalThis as Record<symbol, Map<string, AutoSyncConfig> | undefined>;
  let store = holder[AUTO_SYNC_STORE_KEY];
  if (!store) {
    store = new Map<string, AutoSyncConfig>();
    holder[AUTO_SYNC_STORE_KEY] = store;
  }
  return store;
}

export function formatInterval(ms: number): string {
  if (ms < 1_000 || ms % 1_000 !== 0) {
    return `${ms}ms`;
  }
  let remainingSeconds = Math.floor(ms / 1_000);
  const hours = Math.floor(remainingSeconds / 3_600);
  remainingSeconds %= 3_600;
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;

  let out = "";
  if (hours > 0) out += `${hours}h`;
  if (minutes > 0) out += `${minutes}m`;
  if (seconds > 0 || out.length === 0) out += `${seconds}s`;
  return out;
}

export function parseIntervalInput(raw: string): IntervalParseResult {
  const value = raw.trim().toLowerCase();
  if (value.length === 0) {
    return { ok: false, error: "Interval cannot be empty." };
  }

  let totalMs = 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    totalMs = Math.round(Number(value) * 1_000);
  } else if (/^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(value)) {
    const tokenPattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
    for (const match of value.matchAll(tokenPattern)) {
      const amount = Number(match[1]);
      const unit = match[2];
      const multiplier = unit ? UNIT_MS[unit] : undefined;
      if (!Number.isFinite(amount) || multiplier === undefined) {
        return {
          ok: false,
          error: `Invalid interval "${raw}". Use e.g. 5s, 30s, 1m, or 1m30s.`,
        };
      }
      totalMs += Math.round(amount * multiplier);
    }
  } else {
    return {
      ok: false,
      error: `Invalid interval "${raw}". Use e.g. 5s, 30s, 1m, or 1m30s.`,
    };
  }

  if (!Number.isFinite(totalMs) || totalMs < MIN_AUTO_SYNC_INTERVAL_MS) {
    return {
      ok: false,
      error: `Interval must be at least ${formatInterval(MIN_AUTO_SYNC_INTERVAL_MS)} (got ${raw}).`,
    };
  }
  if (totalMs > MAX_AUTO_SYNC_INTERVAL_MS) {
    return {
      ok: false,
      error: `Interval must be at most ${formatInterval(MAX_AUTO_SYNC_INTERVAL_MS)} (got ${raw}).`,
    };
  }

  return { ok: true, ms: totalMs };
}

export function formatAutoSyncStatus(intervalMs: number, dirty: boolean): string {
  const cadence = formatInterval(intervalMs);
  return dirty ? `↻ external update (auto ${cadence})` : `↻ auto-sync ${cadence}`;
}

function statFile(filePath: string | undefined): FileFingerprint | undefined {
  if (!filePath) return undefined;
  try {
    const stats = statSync(filePath);
    return { size: stats.size, mtimeMs: stats.mtimeMs };
  } catch {
    return undefined;
  }
}

function fingerprintsEqual(
  a: FileFingerprint | undefined,
  b: FileFingerprint | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function sessionIdOf(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionId();
}

function isHelpToken(token: string): boolean {
  return token === "help" || token === "--help" || token === "-h";
}

const AUTO_INTERVAL_COMPLETIONS = [
  { label: "5s", description: "Auto-sync every 5 seconds", value: "5s" },
  { label: "10s", description: "Auto-sync every 10 seconds", value: "10s" },
  { label: "30s", description: "Auto-sync every 30 seconds", value: "30s" },
  { label: "1m", description: "Auto-sync every 1 minute", value: "1m" },
];

const extension: ExtensionFactory = (pi: ExtensionAPI) => {
  const states = new Map<string, SessionSyncState>();
  const autoConfigs = getAutoSyncStore();

  const stopPolling = (state: SessionSyncState): void => {
    if (state.timer === undefined) return;
    clearInterval(state.timer);
    state.timer = undefined;
  };

  const activeAutoConfig = (sessionId: string): AutoSyncConfig | undefined => {
    const config = autoConfigs.get(sessionId);
    return config?.enabled ? config : undefined;
  };

  const updateStatus = (ctx: ExtensionContext, state: SessionSyncState): void => {
    const auto = activeAutoConfig(sessionIdOf(ctx));
    if (auto) {
      ctx.ui.setStatus(SESSION_SYNC_STATUS_KEY, formatAutoSyncStatus(auto.intervalMs, state.dirty));
      return;
    }
    ctx.ui.setStatus(SESSION_SYNC_STATUS_KEY, state.dirty ? EXTERNAL_UPDATE_STATUS : undefined);
  };

  const entryCountOf = (ctx: ExtensionContext): number => {
    const manager = ctx.sessionManager as typeof ctx.sessionManager & {
      getEntryCount?: () => number;
    };
    return typeof manager.getEntryCount === "function"
      ? manager.getEntryCount()
      : manager.getEntries().length;
  };

  const resetBaseline = (ctx: ExtensionContext, state: SessionSyncState): void => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    state.sessionFile = sessionFile;
    state.baseline = statFile(sessionFile);
    state.entryCount = entryCountOf(ctx);
    state.leafId = ctx.sessionManager.getLeafId();
    state.dirty = false;
    state.syncInFlight = false;
    state.pendingAutoSync = false;
    updateStatus(ctx, state);
  };

  const rescheduleTimer = (ctx: ExtensionContext, state: SessionSyncState): void => {
    stopPolling(state);
    const auto = activeAutoConfig(sessionIdOf(ctx));
    const cadenceMs = auto ? auto.intervalMs : POLL_INTERVAL_MS;
    const timer = setInterval(() => {
      try {
        pollSession(ctx);
      } catch {
        stopPolling(state);
      }
    }, cadenceMs);
    // Keep polling non-blocking on process exit.
    timer.unref?.();
    state.timer = timer;
  };

  const syncAfterLocalEvent = (ctx: ExtensionContext): void => {
    const state = states.get(sessionIdOf(ctx));
    if (!state || state.dirty) return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    const entryCount = entryCountOf(ctx);
    const leafId = ctx.sessionManager.getLeafId();
    if (
      sessionFile === state.sessionFile &&
      entryCount === state.entryCount &&
      leafId === state.leafId
    ) {
      return;
    }
    state.sessionFile = sessionFile;
    state.baseline = statFile(sessionFile);
    state.entryCount = entryCount;
    state.leafId = leafId;
  };

  const triggerAutoSync = (ctx: ExtensionContext, state: SessionSyncState): void => {
    if (state.syncInFlight || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile || !existsSync(sessionFile)) return;

    state.syncInFlight = true;
    state.pendingAutoSync = true;
    // Dispatching `/session-sync` asks the host to construct a fresh ExtensionCommandContext
    // for this session; timer callbacks only hold ExtensionContext without switchSession().
    pi.sendUserMessage("/session-sync", { expandPromptTemplates: true });
  };

  const pollSession = (ctx: ExtensionContext): void => {
    const sessionId = sessionIdOf(ctx);
    const state = states.get(sessionId);
    if (!state || !ctx.isIdle()) return;

    const sessionFile = ctx.sessionManager.getSessionFile();
    const entryCount = entryCountOf(ctx);
    const leafId = ctx.sessionManager.getLeafId();

    // Local metadata changes (/name, /label, model changes, or completed turns)
    // advance the in-memory session state; absorb those writes without alerting.
    if (
      sessionFile !== state.sessionFile ||
      entryCount !== state.entryCount ||
      leafId !== state.leafId
    ) {
      state.sessionFile = sessionFile;
      state.entryCount = entryCount;
      state.leafId = leafId;
      if (!state.dirty) {
        state.baseline = statFile(sessionFile);
        return;
      }
    }

    if (!sessionFile) return;

    if (!state.dirty) {
      const current = statFile(sessionFile);
      if (!current || fingerprintsEqual(current, state.baseline)) return;
      state.dirty = true;
      updateStatus(ctx, state);
    }

    if (activeAutoConfig(sessionId)) {
      triggerAutoSync(ctx, state);
    }
  };

  const ensureState = (ctx: ExtensionContext): SessionSyncState => {
    const sessionId = sessionIdOf(ctx);
    let state = states.get(sessionId);
    if (!state) {
      state = {
        sessionFile: undefined,
        baseline: undefined,
        entryCount: 0,
        leafId: null,
        dirty: false,
        syncInFlight: false,
        pendingAutoSync: false,
        timer: undefined,
      };
      states.set(sessionId, state);
    }
    return state;
  };

  const startSession = (ctx: ExtensionContext): void => {
    const state = ensureState(ctx);
    resetBaseline(ctx, state);
    rescheduleTimer(ctx, state);
  };

  const performReload = async (ctx: ExtensionCommandContext, isAuto: boolean): Promise<void> => {
    const state = states.get(sessionIdOf(ctx));

    if (!ctx.isIdle() || (isAuto && ctx.hasPendingMessages())) {
      if (state) state.syncInFlight = false;
      if (!isAuto) {
        ctx.ui.notify(
          "Cannot sync while a run is active. Wait for it to finish or abort first.",
          "warning",
        );
      }
      return;
    }

    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      if (state) state.syncInFlight = false;
      if (!isAuto) {
        ctx.ui.notify("Current session is not persisted yet; nothing to sync.", "warning");
      }
      return;
    }
    if (!existsSync(sessionFile)) {
      if (state) state.syncInFlight = false;
      if (!isAuto) {
        ctx.ui.notify(`Session file not found on disk: ${sessionFile}`, "error");
      }
      return;
    }

    if (state) state.syncInFlight = true;
    try {
      const result = await ctx.switchSession(sessionFile);
      if (result.cancelled && !isAuto) {
        ctx.ui.notify("Session sync cancelled.", "info");
      }
    } finally {
      if (state) state.syncInFlight = false;
    }
  };

  const enableAutoSync = async (
    ctx: ExtensionCommandContext,
    intervalArg?: string,
  ): Promise<void> => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      ctx.ui.notify("Current session is not persisted yet; auto-sync is unavailable.", "warning");
      return;
    }

    const sessionId = sessionIdOf(ctx);
    const existing = autoConfigs.get(sessionId);
    let intervalMs = existing?.intervalMs ?? DEFAULT_AUTO_SYNC_INTERVAL_MS;
    if (intervalArg !== undefined) {
      const parsed = parseIntervalInput(intervalArg);
      if (!parsed.ok) {
        ctx.ui.notify(`${parsed.error} ${SYNC_USAGE}`, "error");
        return;
      }
      intervalMs = parsed.ms;
    }

    autoConfigs.set(sessionId, { enabled: true, intervalMs });
    const state = ensureState(ctx);
    rescheduleTimer(ctx, state);
    updateStatus(ctx, state);
    ctx.ui.notify(`Auto-sync enabled (every ${formatInterval(intervalMs)}).`, "info");

    // If an external change was already detected before enabling, reload immediately when idle.
    if (state.dirty && ctx.isIdle() && !ctx.hasPendingMessages() && existsSync(sessionFile)) {
      await performReload(ctx, true);
    }
  };

  const disableAutoSync = (ctx: ExtensionCommandContext): void => {
    const sessionId = sessionIdOf(ctx);
    const existing = autoConfigs.get(sessionId);
    autoConfigs.set(sessionId, {
      enabled: false,
      intervalMs: existing?.intervalMs ?? DEFAULT_AUTO_SYNC_INTERVAL_MS,
    });
    const state = states.get(sessionId);
    if (state) {
      rescheduleTimer(ctx, state);
      updateStatus(ctx, state);
    } else {
      ctx.ui.setStatus(SESSION_SYNC_STATUS_KEY, undefined);
    }
    ctx.ui.notify("Auto-sync disabled.", "info");
  };

  const handleAutoCommand = async (
    tokens: string[],
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    const sub = tokens[0];
    if (sub === undefined) {
      const current = autoConfigs.get(sessionIdOf(ctx));
      if (current?.enabled) {
        disableAutoSync(ctx);
      } else {
        await enableAutoSync(ctx);
      }
      return;
    }

    if (isHelpToken(sub) && tokens.length === 1) {
      ctx.ui.notify(
        `${SYNC_USAGE} — Toggle or configure automatic session reload (default ${formatInterval(DEFAULT_AUTO_SYNC_INTERVAL_MS)}, min ${formatInterval(MIN_AUTO_SYNC_INTERVAL_MS)}).`,
        "info",
      );
      return;
    }

    const lowered = sub.toLowerCase();
    if (lowered === "on") {
      if (tokens.length > 2) {
        ctx.ui.notify(`Too many arguments for "auto on". ${SYNC_USAGE}`, "error");
        return;
      }
      await enableAutoSync(ctx, tokens[1]);
      return;
    }

    if (lowered === "off") {
      if (tokens.length > 1) {
        ctx.ui.notify(
          `Unexpected argument for "auto off": ${tokens.slice(1).join(" ")}. ${SYNC_USAGE}`,
          "error",
        );
        return;
      }
      disableAutoSync(ctx);
      return;
    }

    if (lowered === "status") {
      if (tokens.length > 1) {
        ctx.ui.notify(
          `Unexpected argument for "auto status": ${tokens.slice(1).join(" ")}. ${SYNC_USAGE}`,
          "error",
        );
        return;
      }
      const sessionId = sessionIdOf(ctx);
      const config = autoConfigs.get(sessionId);
      const state = states.get(sessionId);
      const suffix = state?.dirty ? " (external update pending)" : "";
      if (config?.enabled) {
        ctx.ui.notify(
          `Auto-sync is on (every ${formatInterval(config.intervalMs)})${suffix}.`,
          "info",
        );
      } else {
        const saved = config ? ` (last interval: ${formatInterval(config.intervalMs)})` : "";
        ctx.ui.notify(`Auto-sync is off${saved}${suffix}.`, "info");
      }
      return;
    }

    if (tokens.length === 1 && /^\d/.test(sub)) {
      await enableAutoSync(ctx, sub);
      return;
    }

    ctx.ui.notify(`Unknown auto-sync argument: ${tokens.join(" ")}. ${SYNC_USAGE}`, "error");
  };

  const handleSyncCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const trimmed = args.trim();
    const state = states.get(sessionIdOf(ctx));

    if (trimmed.length === 0) {
      const isAuto = state?.pendingAutoSync ?? false;
      if (state) state.pendingAutoSync = false;
      await performReload(ctx, isAuto);
      return;
    }

    const tokens = trimmed.split(/\s+/);
    const first = tokens[0] ?? "";
    if (isHelpToken(first) && tokens.length === 1) {
      ctx.ui.notify(
        `${SYNC_USAGE} — Reload the current session file from disk, or toggle automatic periodic reload for this session.`,
        "info",
      );
      return;
    }

    if (first.toLowerCase() === "auto") {
      await handleAutoCommand(tokens.slice(1), ctx);
      return;
    }

    ctx.ui.notify(`Unknown argument: ${trimmed}. ${SYNC_USAGE}`, "error");
  };

  const handleSyncAutoCommand = async (
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    const trimmed = args.trim();
    const intervalLabel = formatInterval(SESSION_SYNC_AUTO_INTERVAL_MS);

    if (trimmed.length === 0) {
      await enableAutoSync(ctx, intervalLabel);
      return;
    }

    const tokens = trimmed.split(/\s+/);
    const first = tokens[0] ?? "";
    if (isHelpToken(first) && tokens.length === 1) {
      ctx.ui.notify(
        `${SYNC_AUTO_USAGE} — Shortcut for /session-sync auto on ${intervalLabel}.`,
        "info",
      );
      return;
    }

    ctx.ui.notify(`Unknown argument: ${trimmed}. ${SYNC_AUTO_USAGE}`, "error");
  };

  pi.on("session_start", (_event: SessionStartEvent, ctx) => startSession(ctx));
  pi.on("session_tree", (_event: SessionTreeEvent, ctx) => syncAfterLocalEvent(ctx));
  pi.on("session_compact", (_event: SessionCompactEvent, ctx) => syncAfterLocalEvent(ctx));
  pi.on("agent_end", (_event: AgentEndEvent, ctx) => syncAfterLocalEvent(ctx));
  pi.on("agent_settled", (_event: AgentSettledEvent, ctx) => syncAfterLocalEvent(ctx));

  pi.on("session_shutdown", (_event: SessionShutdownEvent, ctx) => {
    const sessionId = sessionIdOf(ctx);
    const state = states.get(sessionId);
    if (state) {
      stopPolling(state);
      states.delete(sessionId);
    }
    ctx.ui.setStatus(SESSION_SYNC_STATUS_KEY, undefined);
  });

  pi.registerCommand("session-sync", {
    description: "Reload the current session file from disk or configure auto-sync",
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trim();
      if (!trimmed) {
        return [
          {
            label: "auto",
            description: "Toggle or configure auto-sync for this session",
            value: "auto ",
          },
          { label: "help", description: "Show usage", value: "help" },
        ];
      }

      const trailingSpace = /\s$/.test(prefix);
      const tokens = trimmed.split(/\s+/);
      const first = (tokens[0] ?? "").toLowerCase();

      if (tokens.length === 1 && !trailingSpace) {
        const top = [
          {
            label: "auto",
            description: "Toggle or configure auto-sync for this session",
            value: "auto ",
          },
          { label: "help", description: "Show usage", value: "help" },
        ].filter((item) => item.label.startsWith(first));
        return top.length > 0 ? top : null;
      }

      if (first !== "auto") return null;

      if (tokens.length === 1 && trailingSpace) {
        return [
          {
            label: "on",
            description: "Enable auto-sync (optionally with interval)",
            value: "auto on ",
          },
          { label: "off", description: "Disable auto-sync", value: "auto off" },
          { label: "status", description: "Show auto-sync status", value: "auto status" },
          ...AUTO_INTERVAL_COMPLETIONS.map((item) => ({ ...item, value: `auto ${item.value}` })),
          { label: "help", description: "Show usage", value: "auto help" },
        ];
      }

      const second = (tokens[1] ?? "").toLowerCase();
      if (tokens.length === 2 && !trailingSpace) {
        const sub = [
          {
            label: "on",
            description: "Enable auto-sync (optionally with interval)",
            value: "auto on ",
          },
          { label: "off", description: "Disable auto-sync", value: "auto off" },
          { label: "status", description: "Show auto-sync status", value: "auto status" },
          ...AUTO_INTERVAL_COMPLETIONS.map((item) => ({ ...item, value: `auto ${item.value}` })),
          { label: "help", description: "Show usage", value: "auto help" },
        ].filter((item) => item.label.startsWith(second));
        return sub.length > 0 ? sub : null;
      }

      if (second === "on") {
        const partial = trailingSpace ? "" : (tokens[2] ?? "").toLowerCase();
        if (tokens.length > 3 || (tokens.length === 3 && trailingSpace)) return null;
        const intervals = AUTO_INTERVAL_COMPLETIONS.filter((item) =>
          item.label.startsWith(partial),
        ).map((item) => ({ ...item, value: `auto on ${item.value}` }));
        return intervals.length > 0 ? intervals : null;
      }

      return null;
    },
    handler: handleSyncCommand,
  });

  pi.registerCommand("session-sync-auto", {
    description: `Enable auto-sync every ${formatInterval(SESSION_SYNC_AUTO_INTERVAL_MS)} for this session`,
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trim();
      if (!trimmed) {
        return [{ label: "help", description: "Show usage", value: "help" }];
      }
      const trailingSpace = /\s$/.test(prefix);
      const tokens = trimmed.split(/\s+/);
      if (tokens.length === 1 && !trailingSpace) {
        const first = (tokens[0] ?? "").toLowerCase();
        if ("help".startsWith(first)) {
          return [{ label: "help", description: "Show usage", value: "help" }];
        }
      }
      return null;
    },
    handler: handleSyncAutoCommand,
  });
};

export default extension;
