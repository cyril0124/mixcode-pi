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
import sessionSync, { EXTERNAL_UPDATE_STATUS, SESSION_SYNC_STATUS_KEY } from "./index.js";

interface StatusWrite {
  key: string;
  text: string | undefined;
}

interface Notification {
  message: string;
  level: string | undefined;
}

interface SessionHarness {
  session: SessionManager;
  writes: StatusWrite[];
  notifications: Notification[];
  switchedPaths: string[];
  setIdle(idle: boolean): void;
  setSwitchResult(result: { cancelled: boolean }): void;
  latestStatus(): string | undefined;
  fire(event: string, payload?: unknown): void;
  runSync(args?: string): Promise<void>;
}

interface Harness {
  openSession(session: SessionManager): SessionHarness;
  tick(): void;
  liveTimerCount(): number;
  dispose(): void;
}

function createHarness(): Harness {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  let syncHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;

  globalThis.setInterval = ((fn: () => void) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => {
    timers.delete(id as number);
  }) as typeof clearInterval;

  const pi = {
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
      handlers.set(event, handler);
    },
    registerCommand: (
      name: string,
      options: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
    ) => {
      if (name === "session-sync") syncHandler = options.handler;
    },
  } as unknown as ExtensionAPI;

  sessionSync(pi);

  const openSession = (session: SessionManager): SessionHarness => {
    const writes: StatusWrite[] = [];
    const notifications: Notification[] = [];
    const switchedPaths: string[] = [];
    let idle = true;
    let switchResult = { cancelled: false };

    const ctx = {
      sessionManager: session,
      isIdle: () => idle,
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

    return {
      session,
      writes,
      notifications,
      switchedPaths,
      setIdle: (nextIdle) => {
        idle = nextIdle;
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
    };
  };

  return {
    openSession,
    tick: () => {
      for (const fn of [...timers.values()]) fn();
    },
    liveTimerCount: () => timers.size,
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
    await tab.runSync("auto");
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
