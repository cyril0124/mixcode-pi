/**
 * Hub contract tests: exactly-once firing across instances, delivery preference,
 * and the store round-trip a run performs. Everything runs on a fake clock and an
 * in-memory store, so no real timer or filesystem is involved.
 */

import { describe, expect, test } from "bun:test";
import type { GateRunner } from "./gate.js";
import { CronHub, type HubClock, MAX_TIMEOUT_MS, resetCronHubForTests } from "./hub.js";
import { CronStorageError } from "./storage.js";
import {
  type CronInstance,
  type CronJob,
  type CronRunRecord,
  type JobSchedule,
  MAX_RUN_HISTORY,
} from "./types.js";

/** Deterministic clock: timers only run when the test advances time. */
class FakeClock implements HubClock {
  nowMs = 1_000_000;
  readonly observedDelays: number[] = [];
  private scheduled = new Map<number, { fn: () => void; at: number }>();
  private nextId = 1;

  now(): number {
    return this.nowMs;
  }

  setTimeout(fn: () => void, delayMs: number): unknown {
    this.observedDelays.push(delayMs);
    const id = this.nextId++;
    this.scheduled.set(id, { fn, at: this.nowMs + delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.scheduled.delete(handle as number);
  }

  /** Advance time, running every timer that comes due in order. */
  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    for (;;) {
      const due = [...this.scheduled.entries()]
        .filter(([, entry]) => entry.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, entry] = due;
      this.scheduled.delete(id);
      this.nowMs = entry.at;
      entry.fn();
      await Bun.sleep(0);
    }
    this.nowMs = target;
    await Bun.sleep(0);
  }

  get pendingCount(): number {
    return this.scheduled.size;
  }
}

/**
 * In-memory stand-in for CronStore with the same claim semantics, so the hub can
 * be exercised without touching a real file. Claim exclusivity is what the real
 * store guarantees through its lock; here a synchronous check is enough.
 */
class FakeStore {
  jobs = new Map<string, CronJob>();
  private counter = 1;

  seed(job: Partial<CronJob> & { id: string; schedule: JobSchedule }): CronJob {
    const full: CronJob = {
      name: job.id,
      prompt: "seeded",
      enabled: true,
      runCount: 0,
      createdAt: 0,
      ...job,
    };
    this.jobs.set(full.id, full);
    return full;
  }

  async list(): Promise<CronJob[]> {
    return [...this.jobs.values()].map((job) => ({ ...job }));
  }

  async get(id: string): Promise<CronJob | undefined> {
    const job = this.jobs.get(id);
    return job ? { ...job } : undefined;
  }

  async add(input: Partial<CronJob> & { prompt: string; schedule: JobSchedule }, nextRun?: number) {
    const id = `job-${this.counter++}`;
    const job: CronJob = {
      ...input,
      id,
      name: input.name ?? id,
      prompt: input.prompt,
      schedule: input.schedule,
      enabled: input.enabled ?? true,
      runCount: input.runCount ?? 0,
      createdAt: input.createdAt ?? 0,
      ...(nextRun !== undefined ? { nextRun } : {}),
    };
    this.jobs.set(id, job);
    return { ...job };
  }

  async update(id: string, patch: Partial<CronJob> & { nextRun?: number | null }) {
    const job = this.jobs.get(id);
    if (!job) throw new CronStorageError(`No cron job with id "${id}".`);
    const { nextRun, expiresAt, maxRuns, gate, lastGateHash, lastError, ...rest } = patch as Record<
      string,
      unknown
    >;
    const merged: CronJob = { ...job, ...(rest as Partial<CronJob>) };
    if (nextRun === null) delete merged.nextRun;
    else if (nextRun !== undefined) merged.nextRun = nextRun as number;
    if (expiresAt === null) delete merged.expiresAt;
    else if (expiresAt !== undefined) merged.expiresAt = expiresAt as number;
    if (maxRuns === null) delete merged.maxRuns;
    else if (maxRuns !== undefined) merged.maxRuns = maxRuns as number;
    if (gate === null) delete merged.gate;
    else if (gate !== undefined) merged.gate = gate as CronJob["gate"];
    if (lastGateHash === null) delete merged.lastGateHash;
    else if (lastGateHash !== undefined) merged.lastGateHash = lastGateHash as string;
    if (lastError === null) delete merged.lastError;
    else if (lastError !== undefined) merged.lastError = lastError as string;
    this.jobs.set(id, merged);
    return { ...merged };
  }

  async remove(id: string): Promise<boolean> {
    return this.jobs.delete(id);
  }

  async claim(id: string, token: string, plannedFor?: number): Promise<CronJob | undefined> {
    const job = this.jobs.get(id);
    if (!job?.enabled) return undefined;
    if (job.claim !== undefined && job.claim !== token) return undefined;
    if (plannedFor !== undefined && job.nextRun !== undefined && job.nextRun !== plannedFor) {
      return undefined;
    }
    const claimed: CronJob = { ...job, claim: token, lastRun: job.lastRun ?? 0 };
    this.jobs.set(id, claimed);
    return { ...claimed };
  }

  async release(
    id: string,
    token: string,
    result: {
      status: string;
      runCount: number;
      lastRun: number;
      nextRun?: number | null;
      enabled?: boolean;
      remove?: boolean;
      lastGateHash?: string;
      gateSkippedCount?: number;
      lastError?: string | null;
      runHistory?: CronRunRecord[];
    },
  ): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.claim !== token) return;
    if (result.remove) {
      this.jobs.delete(id);
      return;
    }
    const merged: CronJob = {
      ...job,
      claim: undefined,
      runCount: result.runCount,
      lastStatus: result.status as CronJob["lastStatus"],
      lastRun: result.lastRun,
    };
    delete merged.claim;
    if (result.nextRun === null || result.nextRun === undefined) delete merged.nextRun;
    else merged.nextRun = result.nextRun;
    if (result.enabled !== undefined) merged.enabled = result.enabled;
    if (result.lastGateHash !== undefined) merged.lastGateHash = result.lastGateHash;
    if (result.gateSkippedCount !== undefined) merged.gateSkippedCount = result.gateSkippedCount;
    if (result.lastError === null) delete merged.lastError;
    else if (result.lastError !== undefined) merged.lastError = result.lastError;
    if (result.runHistory !== undefined) merged.runHistory = result.runHistory;
    this.jobs.set(id, merged);
  }

  async pruneFinished(_now: number): Promise<string[]> {
    // Mirrors the store: a job that can never fire again is removed.
    const removed = [...this.jobs.values()].filter((job) => !job.enabled).map((job) => job.id);
    for (const id of removed) this.jobs.delete(id);
    return removed;
  }
}

function makeInstance(overrides: Partial<CronInstance> & { sessionId: string }): CronInstance & {
  delivered: string[];
} {
  const delivered: string[] = [];
  return {
    isSubagent: false,
    cwd: "/repo",
    isIdle: () => true,
    deliver: (prompt: string) => {
      delivered.push(prompt);
      return true;
    },
    refresh: async () => {},
    delivered,
    ...overrides,
  };
}

function makeHub(options: {
  store: FakeStore;
  clock: FakeClock;
  gateRunner?: GateRunner;
  onRunFinished?: ConstructorParameters<typeof CronHub>[0]["onRunFinished"];
}) {
  return new CronHub({
    store: options.store as never,
    clock: options.clock,
    gateRunner: options.gateRunner,
    onRunFinished: options.onRunFinished,
    minDelayMs: 0,
  });
}

describe("CronHub scheduling", () => {
  test("plans a timer per enabled job and fires it exactly once at its next run", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "hourly",
      schedule: { kind: "interval", intervalMs: 3_600_000, source: "1h" },
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    expect(clock.pendingCount).toBe(1);

    await clock.advance(3_600_000);
    await Bun.sleep(0);
    expect(instance.delivered).toEqual(["seeded"]);
    const job = await store.get("hourly");
    expect(job?.runCount).toBe(1);
    expect(job?.claim).toBeUndefined();
    // Interval fire times live on the epoch grid, so the next run is the next
    // hour boundary after the run that just completed, not start + 2 intervals.
    const firedAt = 1_000_000 + 3_600_000;
    expect(job?.nextRun).toBe(Math.floor(firedAt / 3_600_000) * 3_600_000 + 3_600_000);
  });

  test("two instances in one process deliver a single run", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({ id: "shared", schedule: { kind: "interval", intervalMs: 60_000, source: "1m" } });
    const hub = makeHub({ store, clock });
    const first = makeInstance({ sessionId: "tab-a" });
    const second = makeInstance({ sessionId: "tab-b" });
    hub.register(first);
    hub.register(second);

    await hub.refresh();
    // One plan per job, regardless of how many instances registered.
    expect(clock.pendingCount).toBe(1);

    await clock.advance(60_000);
    await Bun.sleep(0);
    expect(first.delivered.length + second.delivered.length).toBe(1);
    expect((await store.get("shared"))?.runCount).toBe(1);
  });

  test("a stale claim in the store suppresses firing until it is released", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "busy",
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
      claim: "other-process",
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    expect(clock.pendingCount).toBe(0);
    expect(instance.delivered).toEqual([]);
  });

  test("a disabled job is never planned, and disabling stops a pending timer", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "paused",
      enabled: false,
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    expect(clock.pendingCount).toBe(0);
    await clock.advance(10_000);
    expect(instance.delivered).toEqual([]);

    const running = store.seed({
      id: "live",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    });
    void running;
    await hub.refresh();
    expect(clock.pendingCount).toBe(1);
    await hub.update("live", { enabled: false });
    expect(clock.pendingCount).toBe(0);
  });

  test("a one-shot job fires once and preserves paused jobs across tabs", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "once",
      createdBy: "tab-a",
      schedule: { kind: "once", atMs: 1_002_000, source: "2026-01-01T00:00:02" },
    });
    store.seed({
      id: "paused-same-tab",
      createdBy: "tab-a",
      enabled: false,
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
    });
    store.seed({
      id: "paused-other-tab",
      createdBy: "tab-b",
      enabled: false,
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(5_000);
    await Bun.sleep(0);

    expect(instance.delivered).toEqual(["seeded"]);
    expect(await store.get("once")).toBeUndefined();
    expect(await store.get("paused-same-tab")).toBeDefined();
    expect(await store.get("paused-other-tab")).toBeDefined();
    expect(clock.pendingCount).toBe(0);
  });

  test("chunks setTimeout delays exceeding MAX_TIMEOUT_MS and fires at the target time", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    const farDelay = MAX_TIMEOUT_MS * 2 + 500_000;
    const targetAt = clock.nowMs + farDelay;
    store.seed({
      id: "far-once",
      schedule: { kind: "once", atMs: targetAt, source: "2026-03-01T00:00:00Z" },
      nextRun: targetAt,
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    expect(clock.pendingCount).toBe(1);
    expect(Math.max(...clock.observedDelays)).toBeLessThanOrEqual(MAX_TIMEOUT_MS);

    // Advance past the first chunk: still waiting, must not fire early.
    await clock.advance(MAX_TIMEOUT_MS + 1000);
    expect(instance.delivered).toEqual([]);
    expect(clock.pendingCount).toBe(1);
    expect(Math.max(...clock.observedDelays)).toBeLessThanOrEqual(MAX_TIMEOUT_MS);

    // Advance past the target: fires once and removes itself.
    await clock.advance(MAX_TIMEOUT_MS + 500_000);
    await Bun.sleep(0);
    expect(instance.delivered).toEqual(["seeded"]);
    expect(await store.get("far-once")).toBeUndefined();
    expect(clock.pendingCount).toBe(0);
  });

  test("cancelling a far-future chunked timer stops it before firing", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    const targetAt = clock.nowMs + MAX_TIMEOUT_MS * 2 + 10_000;
    store.seed({
      id: "far-cancel",
      schedule: { kind: "once", atMs: targetAt, source: "2026-03-01T00:00:00Z" },
      nextRun: targetAt,
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(MAX_TIMEOUT_MS);
    await hub.remove("far-cancel");
    expect(clock.pendingCount).toBe(0);

    await clock.advance(MAX_TIMEOUT_MS * 2);
    await Bun.sleep(0);
    expect(instance.delivered).toEqual([]);
  });

  test("a tab's last repaint shows the pruned store, never the spent job", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({ id: "once", schedule: { kind: "relative", delayMs: 1_000, source: "+1s" } });
    const hub = makeHub({ store, clock });
    const painted: string[][] = [];
    const instance = makeInstance({
      sessionId: "tab-a",
      refresh: async () => {
        painted.push((await store.list()).map((job) => job.id));
      },
    });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(2_000);
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(painted.length).toBeGreaterThan(0);
    expect(painted.at(-1)).toEqual([]);
  });

  test("a timer whose tick the store already moved past does not deliver again", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "shared",
      schedule: { kind: "interval", intervalMs: 20_000, source: "20s" },
      nextRun: clock.nowMs,
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);
    await hub.refresh();

    // A peer process runs the same tick first and moves the plan forward.
    await store.update("shared", { nextRun: clock.nowMs + 20_000, runCount: 1 });

    await clock.advance(100);
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(instance.delivered).toEqual([]);
  });

  test("a run with no live instance still records the outcome in the store", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({ id: "orphan", schedule: { kind: "interval", intervalMs: 1_000, source: "1s" } });
    const hub = makeHub({ store, clock });

    await hub.refresh();
    await clock.advance(1_000);
    await Bun.sleep(0);

    const job = await store.get("orphan");
    expect(job?.runCount).toBe(1);
    expect(job?.lastStatus).toBe("error");
    expect(job?.claim).toBeUndefined();
    // The schedule keeps advancing so the job fires again once a tab appears.
    expect(job?.nextRun).toBe(1_000_000 + 2_000);
  });
});

describe("CronHub refresh serialization", () => {
  test("a refresh resolves on a read that began after the call, never a stale one", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    const hub = makeHub({ store, clock });
    const first = hub.refresh();
    // Mutate while the first read is in flight; the second call must observe it.
    await store.add({
      prompt: "added mid-flight",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    });
    const second = await hub.refresh();
    await first;
    expect(second.some((job) => job.prompt === "added mid-flight")).toBe(true);
  });

  test("concurrent refreshes both complete without losing a job", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({ id: "a", schedule: { kind: "interval", intervalMs: 1_000, source: "1s" } });
    const hub = makeHub({ store, clock });
    const [first, second] = await Promise.all([hub.refresh(), hub.refresh()]);
    expect(first.length).toBe(1);
    expect(second.length).toBe(1);
    expect(clock.pendingCount).toBe(1);
  });
});

describe("CronHub delivery", () => {
  test("prefers an interactive instance over a subagent one", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    const hub = makeHub({ store, clock });
    const subagent = makeInstance({ sessionId: "child", isSubagent: true });
    const tab = makeInstance({ sessionId: "parent" });
    hub.register(subagent);
    hub.register(tab);

    expect(hub.pickInstance()?.sessionId).toBe("parent");
    expect(hub.pickInstance(undefined)?.isSubagent).toBe(false);
  });

  test("a fired prompt goes back to the session that created the job", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    // The creating tab registered last, so registry order alone would pick the
    // other one; only `createdBy` can send the run back to where it was set up.
    store.seed({
      id: "job",
      createdBy: "creator",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    });
    const hub = makeHub({ store, clock });
    const other = makeInstance({ sessionId: "other" });
    const creator = makeInstance({ sessionId: "creator" });
    hub.register(other);
    hub.register(creator);

    await hub.refresh();
    await clock.advance(1_000);
    await Bun.sleep(0);

    expect(creator.delivered).toEqual(["seeded"]);
    expect(other.delivered).toEqual([]);
  });

  test("does not schedule or spill a session-owned job into another tab when its creator is closed", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "job",
      createdBy: "closed-tab",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    });
    const hub = makeHub({ store, clock });
    const live = makeInstance({ sessionId: "live" });
    hub.register(live);

    await hub.refresh();
    expect(clock.pendingCount).toBe(0);
    await clock.advance(5_000);
    await Bun.sleep(0);
    expect(live.delivered).toEqual([]);

    // Resuming the owning tab re-arms its persisted job and delivers strictly to it.
    const resumed = makeInstance({ sessionId: "closed-tab" });
    hub.register(resumed);
    await hub.refresh();
    expect(clock.pendingCount).toBe(1);
    await clock.advance(1_000);
    await Bun.sleep(0);
    expect(resumed.delivered).toEqual(["seeded"]);
    expect(live.delivered).toEqual([]);

    // Closing the owning tab clears its timer again so it never fires while absent.
    hub.unregister("closed-tab");
    expect(clock.pendingCount).toBe(0);
    await clock.advance(5_000);
    await Bun.sleep(0);
    expect(live.delivered).toEqual([]);
    expect(resumed.delivered).toEqual(["seeded"]);
  });

  test("a dead instance is dropped from the registry when delivery throws", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({ id: "job", schedule: { kind: "interval", intervalMs: 1_000, source: "1s" } });
    const hub = makeHub({ store, clock });
    const dead = makeInstance({
      sessionId: "dead",
      deliver: () => {
        throw new Error("stale context");
      },
    });
    const alive = makeInstance({ sessionId: "alive" });
    hub.register(dead);
    hub.register(alive);
    hub.register(alive);

    await hub.refresh();
    await clock.advance(1_000);
    await Bun.sleep(0);

    expect(alive.delivered).toEqual(["seeded"]);
    expect(hub.listInstances().map((instance) => instance.sessionId)).not.toContain("dead");
  });

  test("fireNow claims a disabled job's run instead of duplicating it", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    const job = store.seed({
      id: "manual",
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
    });
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    expect(await hub.fireNow(job.id)).toBe("done");
    expect(instance.delivered).toEqual(["seeded"]);
    expect((await store.get(job.id))?.runCount).toBe(1);
  });
});

describe("CronHub Smart Gate", () => {
  test("closed gate skips delivery, increments gateSkippedCount, and persists baseline hash", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "gated",
      prompt: "check commits",
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
      gate: { cmd: "git rev-parse HEAD", when: "changed" },
    });
    const observed: string[] = [];
    const seenHashes: Array<string | undefined> = [];
    let tick = 0;
    const hub = makeHub({
      store,
      clock,
      onRunFinished: (e) => observed.push(e.status),
      gateRunner: async (_gate, ctx) => {
        seenHashes.push(ctx.previousHash);
        tick += 1;
        if (tick === 1) {
          return {
            decision: "closed",
            exitCode: 0,
            output: "aaa",
            hash: "hash-a",
            reason: "gate baseline recorded",
          };
        }
        return {
          decision: "open",
          exitCode: 0,
          output: "bbb",
          hash: "hash-b",
          reason: "gate output changed",
        };
      },
    });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(60_000);
    await Bun.sleep(0);

    expect(instance.delivered).toEqual([]);
    let stored = await store.get("gated");
    expect(stored?.runCount).toBe(0);
    expect(stored?.gateSkippedCount).toBe(1);
    expect(stored?.lastStatus).toBe("skipped");
    expect(stored?.lastGateHash).toBe("hash-a");

    await clock.advance(60_000);
    await Bun.sleep(0);

    expect(seenHashes).toEqual([undefined, "hash-a"]);
    expect(instance.delivered).toHaveLength(1);
    expect(instance.delivered[0]).toContain("check commits");
    expect(instance.delivered[0]).toContain("bbb");
    stored = await store.get("gated");
    expect(stored?.runCount).toBe(1);
    expect(stored?.lastStatus).toBe("ok");
    expect(stored?.lastGateHash).toBe("hash-b");
    expect(observed).toEqual(["skipped", "ok"]);
  });

  test("gate error records error status without delivering prompt or mutating lastGateHash", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "timeout-job",
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
      gate: { cmd: "sleep 30", when: "changed", timeoutMs: 200 },
      lastGateHash: "prev-hash",
    });
    const hub = makeHub({
      store,
      clock,
      gateRunner: async () => ({
        decision: "error",
        exitCode: null,
        output: "",
        reason: "gate timed out after 200ms",
      }),
    });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(60_000);
    await Bun.sleep(0);

    expect(instance.delivered).toEqual([]);
    const stored = await store.get("timeout-job");
    expect(stored?.runCount).toBe(0);
    expect(stored?.lastStatus).toBe("error");
    expect(stored?.lastError).toBe("gate timed out after 200ms");
    expect(stored?.runHistory).toEqual([
      { at: expect.any(Number), status: "error", detail: "gate timed out after 200ms" },
    ]);
    expect(stored?.lastGateHash).toBe("prev-hash");
  });
});

describe("CronHub limits and run history", () => {
  test("maxRuns stops a repeating job after N deliveries while ignoring gated skips", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    let gateTick = 0;
    store.seed({
      id: "poll-build",
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
      maxRuns: 2,
      gate: { cmd: "check-build", when: "exit_zero" },
    });
    store.seed({
      id: "paused-keep",
      enabled: false,
      schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
    });
    const hub = makeHub({
      store,
      clock,
      gateRunner: async () => {
        gateTick += 1;
        // Tick 1 is gated/skipped; ticks 2 and 3 open and deliver.
        if (gateTick === 1) {
          return { decision: "closed", exitCode: 1, output: "", reason: "exit 1" };
        }
        return { decision: "open", exitCode: 0, output: `ok-${gateTick}`, reason: "exit 0" };
      },
    });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(60_000); // tick 1: skipped
    await clock.advance(60_000); // tick 2: delivery 1/2
    expect(instance.delivered).toHaveLength(1);
    expect((await store.get("poll-build"))?.runCount).toBe(1);

    await clock.advance(60_000); // tick 3: delivery 2/2 -> exhausts maxRuns
    expect(instance.delivered).toHaveLength(2);
    expect(await store.get("poll-build")).toBeUndefined();
    expect(await store.get("paused-keep")).toBeDefined();
    expect(clock.pendingCount).toBe(0);

    await clock.advance(180_000);
    expect(instance.delivered).toHaveLength(2);
  });

  test("expiresAt stops a repeating job once the next scheduled fire exceeds the deadline", async () => {
    const clock = new FakeClock();
    clock.nowMs = 1_000_000;
    const store = new FakeStore();
    const firstTick = Math.floor(clock.nowMs / 60_000) * 60_000 + 60_000; // 1_020_000
    const secondTick = firstTick + 60_000; // 1_080_000
    await store.add(
      {
        name: "windowed",
        prompt: "ping",
        schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
        expiresAt: secondTick + 10_000, // allows first and second, blocks third
      },
      firstTick,
    );
    const hub = makeHub({ store, clock });
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);

    await hub.refresh();
    await clock.advance(300_000);
    expect(instance.delivered).toEqual(["ping", "ping"]);
    expect(await store.list()).toEqual([]);
    expect(clock.pendingCount).toBe(0);
  });

  test("persists lastError on failure, clears it on recovery, and caps runHistory", async () => {
    const clock = new FakeClock();
    const store = new FakeStore();
    store.seed({
      id: "flaky",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    });
    const hub = makeHub({ store, clock });

    // Run 1 without any live instance -> records error and lastError.
    await hub.refresh();
    await clock.advance(1_000);
    let stored = await store.get("flaky");
    expect(stored?.lastStatus).toBe("error");
    expect(stored?.lastError).toBe("no active session to deliver the prompt to");
    expect(stored?.runHistory?.[0]).toMatchObject({
      status: "error",
      detail: "no active session to deliver the prompt to",
    });

    // Register live instance and run enough times to exceed MAX_RUN_HISTORY.
    const instance = makeInstance({ sessionId: "tab-a" });
    hub.register(instance);
    for (let i = 0; i < MAX_RUN_HISTORY + 2; i += 1) {
      await clock.advance(1_000);
    }
    stored = await store.get("flaky");
    expect(stored?.lastStatus).toBe("ok");
    expect(stored?.lastError).toBeUndefined();
    expect(stored?.runHistory).toHaveLength(MAX_RUN_HISTORY);
    expect(stored?.runHistory?.[0]?.status).toBe("ok");
  });
});

describe("CronHub singleton", () => {
  test("getCronHub isolates hubs by store file path and resetCronHubForTests clears them", async () => {
    const { getCronHub } = await import("./hub.js");
    resetCronHubForTests();
    const clock = new FakeClock();
    const storeA1 = Object.assign(new FakeStore(), { file: "/repo-a/.pi/cron/jobs.json" });
    const storeA2 = Object.assign(new FakeStore(), { file: "/repo-a/.pi/cron/jobs.json" });
    const storeB = Object.assign(new FakeStore(), { file: "/repo-b/.pi/cron/jobs.json" });

    const firstA = getCronHub({ store: storeA1 as never, clock, minDelayMs: 0 });
    const secondA = getCronHub({ store: storeA2 as never, clock, minDelayMs: 0 });
    const firstB = getCronHub({ store: storeB as never, clock, minDelayMs: 0 });
    expect(firstA).toBe(secondA);
    expect(firstB).not.toBe(firstA);

    resetCronHubForTests();
    const thirdA = getCronHub({ store: storeA1 as never, clock, minDelayMs: 0 });
    expect(thirdA).not.toBe(firstA);
    resetCronHubForTests();
  });
});
