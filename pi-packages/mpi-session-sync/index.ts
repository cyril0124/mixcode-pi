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

/** Poll cadence in milliseconds. Polling avoids missed inotify events on NFS. */
export const POLL_INTERVAL_MS = 2_000;

const SYNC_USAGE = "Usage: /session-sync [help|--help|-h]";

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
  timer: ReturnType<typeof setInterval> | undefined;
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

const extension: ExtensionFactory = (pi: ExtensionAPI) => {
  const states = new Map<string, SessionSyncState>();

  const stopPolling = (state: SessionSyncState): void => {
    if (state.timer === undefined) return;
    clearInterval(state.timer);
    state.timer = undefined;
  };

  const resetBaseline = (ctx: ExtensionContext, state: SessionSyncState): void => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    state.sessionFile = sessionFile;
    state.baseline = statFile(sessionFile);
    state.entryCount = ctx.sessionManager.getEntries().length;
    state.leafId = ctx.sessionManager.getLeafId();
    state.dirty = false;
    ctx.ui.setStatus(SESSION_SYNC_STATUS_KEY, undefined);
  };

  const syncAfterLocalEvent = (ctx: ExtensionContext): void => {
    const state = states.get(sessionIdOf(ctx));
    if (!state || state.dirty) return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    const entryCount = ctx.sessionManager.getEntries().length;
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

  const pollSession = (ctx: ExtensionContext): void => {
    const state = states.get(sessionIdOf(ctx));
    if (!state || !ctx.isIdle()) return;

    const sessionFile = ctx.sessionManager.getSessionFile();
    const entryCount = ctx.sessionManager.getEntries().length;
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
      }
      return;
    }

    if (state.dirty || !sessionFile) return;

    const current = statFile(sessionFile);
    if (!current || fingerprintsEqual(current, state.baseline)) return;

    state.dirty = true;
    ctx.ui.setStatus(SESSION_SYNC_STATUS_KEY, EXTERNAL_UPDATE_STATUS);
  };

  const startSession = (ctx: ExtensionContext): void => {
    const sessionId = sessionIdOf(ctx);
    let state = states.get(sessionId);
    if (!state) {
      state = {
        sessionFile: undefined,
        baseline: undefined,
        entryCount: 0,
        leafId: null,
        dirty: false,
        timer: undefined,
      };
      states.set(sessionId, state);
    }

    stopPolling(state);
    resetBaseline(ctx, state);

    const timer = setInterval(() => pollSession(ctx), POLL_INTERVAL_MS);
    // Keep polling non-blocking on process exit.
    timer.unref?.();
    state.timer = timer;
  };

  const handleSyncCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const arg = args.trim();
    if (arg === "help" || arg === "--help" || arg === "-h") {
      ctx.ui.notify(
        `${SYNC_USAGE} — Reload the current session file from disk to pick up external changes.`,
        "info",
      );
      return;
    }
    if (arg.length > 0) {
      ctx.ui.notify(`Unknown argument: ${arg}. ${SYNC_USAGE}`, "error");
      return;
    }
    if (!ctx.isIdle()) {
      ctx.ui.notify(
        "Cannot sync while a run is active. Wait for it to finish or abort first.",
        "warning",
      );
      return;
    }

    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      ctx.ui.notify("Current session is not persisted yet; nothing to sync.", "warning");
      return;
    }
    if (!existsSync(sessionFile)) {
      ctx.ui.notify(`Session file not found on disk: ${sessionFile}`, "error");
      return;
    }

    const result = await ctx.switchSession(sessionFile);
    if (result.cancelled) {
      ctx.ui.notify("Session sync cancelled.", "info");
    }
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
    description: "Reload the current session file from disk",
    handler: handleSyncCommand,
  });
};

export default extension;
