import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import sessionSync, {
  DEFAULT_AUTO_SYNC_INTERVAL_MS,
  EXTERNAL_UPDATE_STATUS,
  formatAutoSyncStatus,
  formatInterval,
  POLL_INTERVAL_MS,
  parseIntervalInput,
  SESSION_SYNC_STATUS_KEY,
} from "./index.js";

interface StatusWrite {
  key: string;
  text: string | undefined;
}

interface Notification {
  message: string;
  level: string | undefined;
}

interface SentMessage {
  content: unknown;
  options: unknown;
}

interface RegisteredTimer {
  fn: () => void;
  delayMs: number;
}

interface SessionHarness {
  session: SessionManager;
  writes: StatusWrite[];
  notifications: Notification[];
  switchedPaths: string[];
  sentMessages: SentMessage[];
  setIdle(idle: boolean): void;
  setPendingMessages(pending: boolean): void;
  setSwitchResult(result: { cancelled: boolean }): void;
  latestStatus(): string | undefined;
  fire(event: string, payload?: unknown): void;
  runSync(args?: string): Promise<void>;
  runSyncAuto(args?: string): Promise<void>;
  completions(prefix: string): Array<{ label: string; value: string; description?: string }> | null;
  syncAutoCompletions(
    prefix: string,
  ): Array<{ label: string; value: string; description?: string }> | null;
}

interface Harness {
  openSession(session: SessionManager): SessionHarness;
  tick(): void;
  flushAsync(): Promise<void>;
  liveTimerCount(): number;
  timerDelays(): number[];
  dispose(): void;
}

function createHarness(options: { dispatchCommands?: boolean } = {}): Harness {
  const dispatchCommands = options.dispatchCommands ?? true;
  const timers = new Map<number, RegisteredTimer>();
  let nextTimerId = 1;

  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;

  globalThis.setInterval = ((fn: () => void, delay?: number) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delayMs: Number(delay ?? 0) });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => {
    timers.delete(id as number);
  }) as typeof clearInterval;

  const pendingPromises: Promise<void>[] = [];

  const openSession = (session: SessionManager): SessionHarness => {
    // Each session instantiates its own ExtensionAPI + extension closure, matching how Pi's
    // extension loader binds one ExtensionRunner per AgentSession with `moduleCache: false`.
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
    let syncHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    let completionFn:
      | ((prefix: string) => Array<{ label: string; value: string; description?: string }> | null)
      | undefined;
    let syncAutoHandler:
      | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
      | undefined;
    let syncAutoCompletionFn:
      | ((prefix: string) => Array<{ label: string; value: string; description?: string }> | null)
      | undefined;

    const writes: StatusWrite[] = [];
    const notifications: Notification[] = [];
    const switchedPaths: string[] = [];
    const sentMessages: SentMessage[] = [];
    let idle = true;
    let pendingMessages = false;
    let switchResult = { cancelled: false };

    const ctx = {
      sessionManager: session,
      isIdle: () => idle,
      hasPendingMessages: () => pendingMessages,
      ui: {
        setStatus: (key: string, text: string | undefined) => {
          writes.push({ key, text });
        },
        notify: (message: string, level?: string) => {
          notifications.push({ message, level });
        },
      },
      switchSession: async (sessionPath: string) => {
        switchedPaths.push(sessionPath);
        return switchResult;
      },
    } as unknown as ExtensionCommandContext;

    const pi = {
      on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
        handlers.set(event, handler);
      },
      registerCommand: (
        name: string,
        opts: {
          handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
          getArgumentCompletions?: (
            prefix: string,
          ) => Array<{ label: string; value: string; description?: string }> | null;
        },
      ) => {
        if (name === "session-sync") {
          syncHandler = opts.handler;
          completionFn = opts.getArgumentCompletions;
        } else if (name === "session-sync-auto") {
          syncAutoHandler = opts.handler;
          syncAutoCompletionFn = opts.getArgumentCompletions;
        }
      },
      sendUserMessage: (content: unknown, msgOptions?: { expandPromptTemplates?: boolean }) => {
        sentMessages.push({ content, options: msgOptions });
        if (
          dispatchCommands &&
          msgOptions?.expandPromptTemplates === true &&
          typeof content === "string" &&
          content.startsWith("/session-sync") &&
          syncHandler
        ) {
          const rest = content.slice("/session-sync".length).trim();
          pendingPromises.push(syncHandler(rest, ctx));
        }
      },
    } as unknown as ExtensionAPI;

    sessionSync(pi);

    return {
      session,
      writes,
      notifications,
      switchedPaths,
      sentMessages,
      setIdle: (nextIdle) => {
        idle = nextIdle;
      },
      setPendingMessages: (nextPending) => {
        pendingMessages = nextPending;
      },
      setSwitchResult: (result) => {
        switchResult = result;
      },
      latestStatus: () => writes.at(-1)?.text,
      fire: (event, payload = {}) => {
        const handler = handlers.get(event);
        assert.ok(handler, `no handler registered for ${event}`);
        handler(payload, ctx);
      },
      runSync: async (args = "") => {
        assert.ok(syncHandler, "no /session-sync command registered");
        await syncHandler(args, ctx);
      },
      runSyncAuto: async (args = "") => {
        assert.ok(syncAutoHandler, "no /session-sync-auto command registered");
        await syncAutoHandler(args, ctx);
      },
      completions: (prefix) => completionFn?.(prefix) ?? null,
      syncAutoCompletions: (prefix) => syncAutoCompletionFn?.(prefix) ?? null,
    };
  };

  return {
    openSession,
    tick: () => {
      for (const timer of [...timers.values()]) timer.fn();
    },
    flushAsync: async () => {
      while (pendingPromises.length > 0) {
        const batch = pendingPromises.splice(0, pendingPromises.length);
        await Promise.all(batch);
      }
    },
    liveTimerCount: () => timers.size,
    timerDelays: () => [...timers.values()].map((timer) => timer.delayMs),
    dispose: () => {
      timers.clear();
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

function createPersistedSession(dir: string): { session: SessionManager; filePath: string } {
  const session = SessionManager.create(dir, dir);
  session.appendMessage({
    role: "user",
    content: "hello",
    timestamp: Date.now(),
  });
  const filePath = session.getSessionFile();
  assert.ok(filePath, "expected persisted session file");
  return { session, filePath };
}

function appendExternalUserMessage(filePath: string, parentId: string | null, text: string): void {
  const entry = {
    type: "message",
    id: `ext-${Math.random().toString(36).slice(2, 10)}`,
    parentId,
    timestamp: new Date().toISOString(),
    message: {
      role: "user",
      content: text,
      timestamp: Date.now(),
    },
  };
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`);
}

test("detects external writes while idle without repeating status updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");
    assert.equal(tab.latestStatus(), undefined);

    harness.tick();
    assert.equal(tab.writes.length, 1);

    appendExternalUserMessage(filePath, session.getLeafId(), "from ordinary pi");
    harness.tick();

    assert.equal(tab.latestStatus(), EXTERNAL_UPDATE_STATUS);
    assert.equal(tab.writes.at(-1)?.key, SESSION_SYNC_STATUS_KEY);
    const writeCount = tab.writes.length;

    // Subsequent polls keep the badge without redundant setStatus calls.
    harness.tick();
    assert.equal(tab.writes.length, writeCount);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defers external write detection while busy and absorbs local writes without false alerts", () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");

    // Local idle metadata append (e.g. /name) changes entryCount/leafId: must not alert.
    session.appendSessionInfo("Renamed locally");
    harness.tick();
    assert.equal(tab.latestStatus(), undefined);

    // Local turn completion followed by agent_settled: must not alert.
    tab.setIdle(false);
    session.appendMessage({
      role: "user",
      content: "local turn",
      timestamp: Date.now(),
    });
    tab.fire("agent_settled");
    tab.setIdle(true);
    harness.tick();
    assert.equal(tab.latestStatus(), undefined);

    // External write while busy waits until idle.
    tab.setIdle(false);
    appendExternalUserMessage(filePath, session.getLeafId(), "external while busy");
    harness.tick();
    assert.equal(tab.latestStatus(), undefined);

    tab.fire("agent_settled");
    tab.setIdle(true);
    harness.tick();
    assert.equal(tab.latestStatus(), EXTERNAL_UPDATE_STATUS);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/session-sync reloads the persisted session file and clears status after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");

    appendExternalUserMessage(filePath, session.getLeafId(), "external update");
    harness.tick();
    assert.equal(tab.latestStatus(), EXTERNAL_UPDATE_STATUS);

    await tab.runSync();
    assert.deepEqual(tab.switchedPaths, [filePath]);

    // Simulate host session replacement teardown + reload from disk.
    tab.fire("session_shutdown");
    assert.equal(harness.liveTimerCount(), 0);

    const reloaded = SessionManager.open(filePath, dir);
    const nextTab = harness.openSession(reloaded);
    nextTab.fire("session_start");
    assert.equal(nextTab.latestStatus(), undefined);
    harness.tick();
    assert.equal(nextTab.latestStatus(), undefined);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/session-sync handles cancellation, help flags, unknown args, busy, unpersisted, and missing files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    // Unpersisted in-memory session.
    const memTab = harness.openSession(SessionManager.inMemory());
    memTab.fire("session_start");
    await memTab.runSync();
    assert.equal(memTab.switchedPaths.length, 0);
    assert.match(memTab.notifications.at(-1)?.message ?? "", /not persisted/i);

    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");

    // Help flags.
    for (const flag of ["help", "--help", "-h"]) {
      await tab.runSync(flag);
      assert.match(tab.notifications.at(-1)?.message ?? "", /Usage: \/session-sync/);
    }
    assert.equal(tab.switchedPaths.length, 0);

    // Unknown argument.
    await tab.runSync("bogus");
    assert.equal(tab.notifications.at(-1)?.level, "error");
    assert.match(tab.notifications.at(-1)?.message ?? "", /Unknown argument/);
    assert.equal(tab.switchedPaths.length, 0);

    // Active run guard.
    tab.setIdle(false);
    await tab.runSync();
    assert.equal(tab.notifications.at(-1)?.level, "warning");
    assert.match(tab.notifications.at(-1)?.message ?? "", /run is active/i);
    assert.equal(tab.switchedPaths.length, 0);
    tab.setIdle(true);

    // Cancelled switch.
    tab.setSwitchResult({ cancelled: true });
    await tab.runSync();
    assert.deepEqual(tab.switchedPaths, [filePath]);
    assert.match(tab.notifications.at(-1)?.message ?? "", /cancelled/i);

    // Deleted file guard.
    unlinkSync(filePath);
    await tab.runSync();
    assert.equal(tab.notifications.at(-1)?.level, "error");
    assert.match(tab.notifications.at(-1)?.message ?? "", /not found/i);
    assert.equal(tab.switchedPaths.length, 1);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isolates multiple tabs and cleans up all timers on session_shutdown", () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    const first = createPersistedSession(dir);
    const second = createPersistedSession(dir);
    const tabA = harness.openSession(first.session);
    const tabB = harness.openSession(second.session);

    tabA.fire("session_start");
    tabB.fire("session_start");
    assert.equal(harness.liveTimerCount(), 2);

    appendExternalUserMessage(first.filePath, first.session.getLeafId(), "only tab A");
    harness.tick();

    assert.equal(tabA.latestStatus(), EXTERNAL_UPDATE_STATUS);
    assert.equal(tabB.latestStatus(), undefined);

    tabA.fire("session_shutdown");
    assert.equal(harness.liveTimerCount(), 1);
    assert.equal(tabA.latestStatus(), undefined);

    tabB.fire("session_shutdown");
    assert.equal(harness.liveTimerCount(), 0);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parses and formats auto-sync intervals with explicit bounds", () => {
  assert.deepEqual(parseIntervalInput("5"), { ok: true, ms: 5_000 });
  assert.deepEqual(parseIntervalInput("10s"), { ok: true, ms: 10_000 });
  assert.deepEqual(parseIntervalInput("1m30s"), { ok: true, ms: 90_000 });
  assert.deepEqual(parseIntervalInput("2500ms"), { ok: true, ms: 2_500 });
  assert.deepEqual(parseIntervalInput("1h"), { ok: true, ms: 3_600_000 });

  assert.equal(formatInterval(5_000), "5s");
  assert.equal(formatInterval(90_000), "1m30s");
  assert.equal(formatInterval(3_600_000), "1h");
  assert.equal(formatInterval(2_500), "2500ms");

  const tooSmall = parseIntervalInput("500ms");
  assert.equal(tooSmall.ok, false);
  assert.match(tooSmall.error, /at least 1s/i);

  const tooLarge = parseIntervalInput("25h");
  assert.equal(tooLarge.ok, false);
  assert.match(tooLarge.error, /at most 24h/i);

  const invalid = parseIntervalInput("abc");
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /Invalid interval/i);
});

test("/session-sync auto reloads on external writes and survives fresh extension reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");
    assert.deepEqual(harness.timerDelays(), [POLL_INTERVAL_MS]);

    // Enable auto-sync with explicit 10s interval.
    await tab.runSync("auto on 10s");
    assert.deepEqual(harness.timerDelays(), [10_000]);
    assert.equal(tab.latestStatus(), formatAutoSyncStatus(10_000, false));
    assert.match(tab.notifications.at(-1)?.message ?? "", /Auto-sync enabled \(every 10s\)/);

    // No external change -> no reload dispatched.
    harness.tick();
    await harness.flushAsync();
    assert.equal(tab.sentMessages.length, 0);
    assert.equal(tab.switchedPaths.length, 0);

    // External write -> auto-sync dispatches `/session-sync` and reloads.
    appendExternalUserMessage(filePath, session.getLeafId(), "external update 1");
    harness.tick();
    await harness.flushAsync();
    assert.equal(tab.sentMessages.length, 1);
    assert.deepEqual(tab.sentMessages[0], {
      content: "/session-sync",
      options: { expandPromptTemplates: true },
    });
    assert.deepEqual(tab.switchedPaths, [filePath]);

    // Simulate switchSession teardown + fresh extension module load on the reloaded session.
    tab.fire("session_shutdown");
    assert.equal(harness.liveTimerCount(), 0);

    const reloaded = SessionManager.open(filePath, dir);
    const nextTab = harness.openSession(reloaded);
    nextTab.fire("session_start");

    // Auto-sync toggle, 10s cadence, and footer badge survive the reload.
    assert.deepEqual(harness.timerDelays(), [10_000]);
    assert.equal(nextTab.latestStatus(), formatAutoSyncStatus(10_000, false));

    // A second external write auto-reloads again without manual intervention.
    appendExternalUserMessage(filePath, reloaded.getLeafId(), "external update 2");
    harness.tick();
    await harness.flushAsync();
    assert.deepEqual(nextTab.switchedPaths, [filePath]);

    // Turn auto-sync off -> timer reverts to default poll cadence and status clears.
    await nextTab.runSync("auto off");
    assert.deepEqual(harness.timerDelays(), [POLL_INTERVAL_MS]);
    assert.equal(nextTab.latestStatus(), EXTERNAL_UPDATE_STATUS);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto-sync defers while busy or pending messages exist, and syncs immediately if already dirty on enable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");

    // External update detected while auto-sync is off.
    appendExternalUserMessage(filePath, session.getLeafId(), "already pending");
    harness.tick();
    assert.equal(tab.latestStatus(), EXTERNAL_UPDATE_STATUS);

    // Enabling auto-sync while already dirty and idle triggers immediate reload.
    await tab.runSync("auto 15s");
    assert.deepEqual(tab.switchedPaths, [filePath]);
    assert.deepEqual(harness.timerDelays(), [15_000]);

    // Reload cleanly into next session instance.
    tab.fire("session_shutdown");
    const reloaded = SessionManager.open(filePath, dir);
    const nextTab = harness.openSession(reloaded);
    nextTab.fire("session_start");

    // External write arrives while user has queued pending messages -> marks dirty, defers reload.
    nextTab.setPendingMessages(true);
    appendExternalUserMessage(filePath, reloaded.getLeafId(), "while pending");
    harness.tick();
    await harness.flushAsync();
    assert.equal(nextTab.latestStatus(), formatAutoSyncStatus(15_000, true));
    assert.equal(nextTab.switchedPaths.length, 0);
    assert.equal(nextTab.notifications.length, 0);

    // Once pending messages drain, next tick auto-reloads.
    nextTab.setPendingMessages(false);
    harness.tick();
    await harness.flushAsync();
    assert.deepEqual(nextTab.switchedPaths, [filePath]);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/session-sync auto toggle, status, validation, in-memory guard, multi-tab isolation, and completions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-"));
  const harness = createHarness();
  try {
    // In-memory session refuses auto-sync.
    const memTab = harness.openSession(SessionManager.inMemory());
    memTab.fire("session_start");
    await memTab.runSync("auto on");
    assert.equal(memTab.notifications.at(-1)?.level, "warning");
    assert.match(memTab.notifications.at(-1)?.message ?? "", /not persisted/i);

    const first = createPersistedSession(dir);
    const second = createPersistedSession(dir);
    const tabA = harness.openSession(first.session);
    const tabB = harness.openSession(second.session);
    tabA.fire("session_start");
    tabB.fire("session_start");

    // Toggle on uses default interval; only tab A gets auto-sync.
    await tabA.runSync("auto");
    assert.equal(tabA.latestStatus(), formatAutoSyncStatus(DEFAULT_AUTO_SYNC_INTERVAL_MS, false));
    assert.equal(tabB.latestStatus(), undefined);

    // Change interval, toggle off, toggle back on -> remembers previous interval.
    await tabA.runSync("auto 20s");
    await tabA.runSync("auto");
    assert.equal(tabA.latestStatus(), undefined);
    await tabA.runSync("auto status");
    assert.match(tabA.notifications.at(-1)?.message ?? "", /off \(last interval: 20s\)/);

    await tabA.runSync("auto");
    assert.equal(tabA.latestStatus(), formatAutoSyncStatus(20_000, false));
    await tabA.runSync("auto status");
    assert.match(tabA.notifications.at(-1)?.message ?? "", /on \(every 20s\)/);

    // Help and explicit validation errors.
    await tabA.runSync("auto --help");
    assert.equal(tabA.notifications.at(-1)?.level, "info");
    assert.match(tabA.notifications.at(-1)?.message ?? "", /Usage: \/session-sync/);

    await tabA.runSync("auto 500ms");
    assert.equal(tabA.notifications.at(-1)?.level, "error");
    assert.match(tabA.notifications.at(-1)?.message ?? "", /at least 1s/i);

    await tabA.runSync("auto bogus");
    assert.equal(tabA.notifications.at(-1)?.level, "error");
    assert.match(tabA.notifications.at(-1)?.message ?? "", /Unknown auto-sync argument/);

    await tabA.runSync("auto off extra");
    assert.equal(tabA.notifications.at(-1)?.level, "error");

    // Tab completions.
    assert.deepEqual(
      tabA.completions("")?.map((item) => item.label),
      ["auto", "help"],
    );
    assert.ok(tabA.completions("auto ")?.some((item) => item.value === "auto on "));
    assert.ok(tabA.completions("auto on ")?.some((item) => item.value === "auto on 10s"));
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uses O(1) getEntryCount() instead of cloning entries via getEntries()", () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-count-"));
  const harness = createHarness();
  try {
    const session = SessionManager.create(dir, dir);
    session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    let getEntriesCalls = 0;
    session.getEntries = () => {
      getEntriesCalls++;
      throw new Error("should not call getEntries() when getEntryCount() exists");
    };

    const tab = harness.openSession(session);
    tab.fire("session_start");
    harness.tick();
    assert.equal(getEntriesCalls, 0);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/session-sync-auto enables 2s auto-sync, overrides previous interval, survives reload, and guards args", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-session-sync-auto-"));
  const harness = createHarness();
  try {
    // Unpersisted in-memory session refuses auto-sync.
    const memTab = harness.openSession(SessionManager.inMemory());
    memTab.fire("session_start");
    await memTab.runSyncAuto();
    assert.equal(memTab.notifications.at(-1)?.level, "warning");
    assert.match(memTab.notifications.at(-1)?.message ?? "", /not persisted/i);
    memTab.fire("session_shutdown");

    const { session, filePath } = createPersistedSession(dir);
    const tab = harness.openSession(session);
    tab.fire("session_start");

    // Overrides an existing slower interval down to 2s and keeps auto-sync enabled on repeated calls.
    await tab.runSync("auto on 10s");
    assert.deepEqual(harness.timerDelays(), [10_000]);

    await tab.runSyncAuto();
    assert.deepEqual(harness.timerDelays(), [2_000]);
    assert.equal(tab.latestStatus(), formatAutoSyncStatus(2_000, false));
    assert.match(tab.notifications.at(-1)?.message ?? "", /Auto-sync enabled \(every 2s\)/);

    await tab.runSyncAuto();
    assert.deepEqual(harness.timerDelays(), [2_000]);
    assert.equal(tab.latestStatus(), formatAutoSyncStatus(2_000, false));

    // External write triggers auto-reload via `/session-sync`.
    appendExternalUserMessage(filePath, session.getLeafId(), "external update via shortcut");
    harness.tick();
    await harness.flushAsync();
    assert.deepEqual(tab.sentMessages, [
      {
        content: "/session-sync",
        options: { expandPromptTemplates: true },
      },
    ]);
    assert.deepEqual(tab.switchedPaths, [filePath]);

    // Survives session reload at 2s cadence.
    tab.fire("session_shutdown");
    const reloaded = SessionManager.open(filePath, dir);
    const nextTab = harness.openSession(reloaded);
    nextTab.fire("session_start");
    assert.deepEqual(harness.timerDelays(), [2_000]);
    assert.equal(nextTab.latestStatus(), formatAutoSyncStatus(2_000, false));

    // Help flags and explicit error on unknown args.
    for (const flag of ["help", "--help", "-h"]) {
      await nextTab.runSyncAuto(flag);
      assert.equal(nextTab.notifications.at(-1)?.level, "info");
      assert.match(nextTab.notifications.at(-1)?.message ?? "", /Usage: \/session-sync-auto/);
    }
    await nextTab.runSyncAuto("5s");
    assert.equal(nextTab.notifications.at(-1)?.level, "error");
    assert.match(nextTab.notifications.at(-1)?.message ?? "", /Unknown argument: 5s/);
    assert.match(nextTab.notifications.at(-1)?.message ?? "", /Usage: \/session-sync-auto/);

    // Completions expose only help.
    assert.deepEqual(
      nextTab.syncAutoCompletions("")?.map((item) => item.label),
      ["help"],
    );
    assert.deepEqual(
      nextTab.syncAutoCompletions("he")?.map((item) => item.label),
      ["help"],
    );
    assert.equal(nextTab.syncAutoCompletions("help "), null);
    assert.equal(nextTab.syncAutoCompletions("x"), null);
  } finally {
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
