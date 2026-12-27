import { afterEach, beforeEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CronStorageError,
  CronStore,
  LOCK_STALE_MS,
  STORE_DIR_NAME,
  storePathFor,
} from "./storage.js";
import type { CronJob } from "./types.js";

let cwd: string;
let file: string;

beforeEach(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-cron-store-"));
  file = storePathFor(cwd);
});

afterEach(async () => {
  await fs.rm(cwd, { recursive: true, force: true });
});

function newStore(): CronStore {
  return new CronStore({ cwd });
}

async function writeRaw(contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents, "utf8");
}

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "j",
    name: "job",
    prompt: "do the thing",
    schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
    enabled: true,
    runCount: 0,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function writeJobs(jobs: CronJob[]): Promise<void> {
  await writeRaw(`${JSON.stringify(jobs, null, 2)}\n`);
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Awaits a rejection and returns the thrown error for message assertions. */
async function caughtError(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to reject");
}

test("add then list round-trips a job and fills defaults", async () => {
  const store = newStore();
  const before = Date.now();
  const added = await store.add({
    name: "nightly check",
    prompt: "review the failing tests",
    schedule: { kind: "cron", expr: "0 3 * * *", source: "0 3 * * *" },
    createdBy: "session-1",
  });

  expect(added.id).toBeString();
  expect(added.id.length).toBeGreaterThan(0);
  expect(added.name).toBe("nightly check");
  expect(added.enabled).toBe(true);
  expect(added.runCount).toBe(0);
  expect(added.createdAt).toBeGreaterThanOrEqual(before);
  expect(added.createdAt).toBeLessThanOrEqual(Date.now());

  const jobs = await store.list();
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.id).toBe(added.id);
  expect(jobs[0]?.createdBy).toBe("session-1");

  assert.equal(file, path.join(cwd, ".pi", STORE_DIR_NAME, "jobs.json"));
  expect(await exists(file)).toBe(true);
});

test("add derives a name from the prompt's first line when absent", async () => {
  const store = newStore();
  const added = await store.add({
    prompt: "check the deploy\nand report",
    schedule: { kind: "interval", intervalMs: 3_600_000, source: "1h" },
  });

  expect(added.name).toBe("check the deploy");
});

test("list treats missing and zero-byte files as empty, and rejects malformed JSON", async () => {
  const store = newStore();
  expect(await store.list()).toEqual([]);

  await writeRaw("");
  expect(await store.list()).toEqual([]);

  await writeRaw("{");
  await expect(store.list()).rejects.toThrow(CronStorageError);
});

test("schema violations are rejected with the file name in the message", async () => {
  const store = newStore();

  await writeRaw('[{"id":1}]');
  const badId = await caughtError(store.list());
  expect(badId).toBeInstanceOf(CronStorageError);
  expect(badId.message).toContain(file);
  expect(badId.message).toContain("jobs[0]");

  await writeJobs([job({ schedule: { kind: "weekly" } as never })]);
  const badKind = await caughtError(store.list());
  expect(badKind).toBeInstanceOf(CronStorageError);
  expect(badKind.message).toContain(file);
  expect(badKind.message).toContain("schedule.kind");

  await writeJobs([job({ runCount: -1 })]);
  await expect(store.list()).rejects.toThrow(/runCount/);
});

test("update patches fields, clears nextRun with null, and rejects unknown ids", async () => {
  const store = newStore();
  const added = await store.add(
    { prompt: "ping", schedule: { kind: "interval", intervalMs: 1_000, source: "1s" } },
    5_000,
  );
  expect(added.nextRun).toBe(5_000);

  const patched = await store.update(added.id, { name: "renamed", nextRun: null });
  expect(patched.name).toBe("renamed");
  expect(patched.nextRun).toBeUndefined();

  const stored = await store.get(added.id);
  expect(stored?.name).toBe("renamed");
  expect(stored?.nextRun).toBeUndefined();
  expect(stored?.prompt).toBe("ping");

  await expect(store.update("missing", { name: "x" })).rejects.toThrow(CronStorageError);
});

test("claim is exclusive across concurrent stores", async () => {
  const first = newStore();
  const second = newStore();
  const added = await first.add({
    prompt: "fire once",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });

  const results = await Promise.all([first.claim(added.id, "t1"), second.claim(added.id, "t1")]);
  const winners = results.filter((result) => result !== undefined);
  expect(winners).toHaveLength(1);
  expect(winners[0]?.id).toBe(added.id);

  const laterClaim = await second.claim(added.id, "t2");
  expect(laterClaim).toBeUndefined();

  const seenByOther = await second.get(added.id);
  expect(seenByOther?.claim).toBe("t1");
});

test("claim returns undefined for disabled, unknown, and already-claimed jobs", async () => {
  const store = newStore();
  await writeJobs([
    job({ id: "off", enabled: false }),
    job({ id: "busy", claim: "other", lastRun: Date.now() }),
  ]);

  expect(await store.claim("off", "t1")).toBeUndefined();
  expect(await store.claim("absent", "t1")).toBeUndefined();
  expect(await store.claim("busy", "t1")).toBeUndefined();
});

test("claim refuses a tick the stored plan has moved past", async () => {
  const store = newStore();
  const added = await store.add({
    prompt: "tick check",
    schedule: { kind: "interval", intervalMs: 20_000, source: "20s" },
  });
  await store.update(added.id, { nextRun: 1_000_000 });

  expect(await store.claim(added.id, "tick", 1_000_000)).toBeDefined();
  await store.release(added.id, "tick", {
    status: "ok",
    runCount: 1,
    lastRun: 1_000_000,
    nextRun: 1_020_000,
  });

  expect(await store.claim(added.id, "tick", 1_000_000)).toBeUndefined();
  expect(await store.claim(added.id, "next", 1_020_000)).toBeDefined();
});

test("release clears the claim, records the outcome, and frees the job", async () => {
  const store = newStore();
  const added = await store.add({
    prompt: "run it",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });

  expect(await store.claim(added.id, "t1")).toBeDefined();
  await store.release(added.id, "t1", {
    status: "ok",
    runCount: 1,
    lastRun: 1_700_000_500_000,
    nextRun: 1_700_000_600_000,
  });

  const released = await store.get(added.id);
  expect(released?.claim).toBeUndefined();
  expect(released?.runCount).toBe(1);
  expect(released?.lastStatus).toBe("ok");
  expect(released?.lastRun).toBe(1_700_000_500_000);
  expect(released?.nextRun).toBe(1_700_000_600_000);

  expect(await store.claim(added.id, "t2")).toBeDefined();
});

test("a claim in flight blocks other tokens, and a superseded release is ignored", async () => {
  const store = newStore();
  const now = Date.now();

  // Fresh claim: a second token must lose while the run is in flight.
  await writeJobs([job({ id: "busy", claim: "t1", lastRun: now })]);
  expect(await store.claim("busy", "t2")).toBeUndefined();

  // Reclaimed after the window: the original token finishing late must not
  // overwrite the newer claim or its counters.
  await writeJobs([job({ id: "slow", claim: "old", lastRun: now - 31 * 60 * 1000 })]);
  const reclaimed = await store.claim("slow", "t2");
  expect(reclaimed?.claim).toBe("t2");

  await store.release("slow", "old", { status: "error", runCount: 9, lastRun: 1 });

  const stored = await store.get("slow");
  expect(stored?.claim).toBe("t2");
  expect(stored?.runCount).toBe(0);
  expect(stored?.lastStatus).toBe("running");
});

test("a stale claim is recoverable after the staleness window", async () => {
  const store = newStore();
  const now = Date.now();
  await writeJobs([job({ id: "stale", claim: "dead", lastRun: now - 31 * 60 * 1000 })]);

  const reclaimed = await store.claim("stale", "t2");
  expect(reclaimed?.claim).toBe("t2");
  expect(reclaimed?.lastRun).toBeGreaterThanOrEqual(now);

  await writeJobs([job({ id: "fresh", claim: "alive", lastRun: Date.now() - 60 * 1000 })]);
  expect(await store.claim("fresh", "t2")).toBeUndefined();
});

test("a held lock fails the mutation and leaves no lock or tmp file behind", async () => {
  const store = newStore();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.lock`, "held", "utf8");

  const error = await caughtError(
    store.add({
      prompt: "blocked",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    }),
  );
  expect(error).toBeInstanceOf(CronStorageError);
  expect(error.message).toContain(file);
  expect(error.message.toLowerCase()).toContain("busy");

  await fs.unlink(`${file}.lock`);
  await store.add({
    prompt: "now fine",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });
  expect(await exists(`${file}.lock`)).toBe(false);
  expect(await exists(`${file}.tmp`)).toBe(false);
  expect(await store.list()).toHaveLength(1);
});

test("pruneFinished drops spent once-jobs and disabled jobs only", async () => {
  const store = newStore();
  const now = Date.now();
  await store.add({
    prompt: "disabled",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });
  const disabled = (await store.list())[0] as CronJob;
  await store.update(disabled.id, { enabled: false });

  await store.add({
    prompt: "spent",
    schedule: { kind: "once", atMs: now - 60_000, source: "+1m" },
  });
  await store.add({
    prompt: "future",
    schedule: { kind: "once", atMs: now + 60_000, source: "+1m" },
  });
  await store.add({
    prompt: "ticker",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });

  const removed = await store.pruneFinished(now);
  expect(removed).toHaveLength(2);

  const remaining = await store.list();
  expect(remaining.map((entry) => entry.prompt).sort()).toEqual(["future", "ticker"]);
});

test("release with remove deletes only the claimed job and ignores stale tokens", async () => {
  const store = newStore();
  const once = await store.add({
    prompt: "one shot",
    schedule: { kind: "relative", delayMs: 1_000, source: "+1s" },
  });
  const paused = await store.add({
    prompt: "paused job",
    schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
  });
  await store.update(paused.id, { enabled: false });

  expect(await store.claim(once.id, "t1")).toBeDefined();
  // Stale token must not remove the job.
  await store.release(once.id, "wrong-token", {
    status: "ok",
    runCount: 1,
    lastRun: Date.now(),
    remove: true,
  });
  expect(await store.get(once.id)).toBeDefined();

  // Matching token removes only the claimed job, leaving paused jobs intact.
  await store.release(once.id, "t1", {
    status: "ok",
    runCount: 1,
    lastRun: Date.now(),
    remove: true,
  });
  expect(await store.get(once.id)).toBeUndefined();
  expect(await store.get(paused.id)).toBeDefined();
});

test("reclaims an abandoned lock past LOCK_STALE_MS or owned by a dead same-host PID", async () => {
  const store = newStore();
  await fs.mkdir(path.dirname(file), { recursive: true });

  // 1. Stale by mtime (arbitrary non-JSON content left behind past LOCK_STALE_MS).
  await fs.writeFile(`${file}.lock`, "abandoned", "utf8");
  const past = new Date(Date.now() - LOCK_STALE_MS - 5_000);
  await fs.utimes(`${file}.lock`, past, past);

  await store.add({
    prompt: "recovered by age",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });
  expect(await exists(`${file}.lock`)).toBe(false);

  // 2. Fresh mtime, but owned by a dead PID on the same host.
  await fs.writeFile(
    `${file}.lock`,
    JSON.stringify({ pid: 999_999_999, host: os.hostname(), token: "dead-owner" }),
    "utf8",
  );
  await store.add({
    prompt: "recovered by dead pid",
    schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
  });
  expect(await exists(`${file}.lock`)).toBe(false);

  // 3. Fresh lock owned by a live PID on this host still blocks.
  await fs.writeFile(
    `${file}.lock`,
    JSON.stringify({ pid: process.pid, host: os.hostname(), token: "live-owner" }),
    "utf8",
  );
  const error = await caughtError(
    store.add({
      prompt: "still blocked",
      schedule: { kind: "interval", intervalMs: 1_000, source: "1s" },
    }),
  );
  expect(error).toBeInstanceOf(CronStorageError);
  expect(error.message.toLowerCase()).toContain("busy");
  await fs.unlink(`${file}.lock`);

  const jobs = await store.list();
  expect(jobs.map((entry) => entry.prompt)).toEqual(["recovered by age", "recovered by dead pid"]);
});

test("persists and validates Smart Gate config, hash, skipped count, and clearing", async () => {
  const store = newStore();
  const created = await store.add({
    prompt: "inspect CI",
    schedule: { kind: "interval", intervalMs: 60_000, source: "1m" },
    gate: { cmd: "gh run list -L 1", when: "changed", timeoutMs: 5_000, injectOutput: true },
  });
  expect(created.gate).toEqual({
    cmd: "gh run list -L 1",
    when: "changed",
    timeoutMs: 5_000,
    injectOutput: true,
  });

  expect(await store.claim(created.id, "tok-1")).toBeDefined();
  await store.release(created.id, "tok-1", {
    status: "skipped",
    runCount: 0,
    lastRun: Date.now(),
    lastGateHash: "abc123",
    gateSkippedCount: 1,
  });
  const afterSkip = await store.get(created.id);
  expect(afterSkip?.lastStatus).toBe("skipped");
  expect(afterSkip?.lastGateHash).toBe("abc123");
  expect(afterSkip?.gateSkippedCount).toBe(1);

  const cleared = await store.update(created.id, { gate: null, lastGateHash: null });
  expect(cleared.gate).toBeUndefined();
  expect(cleared.lastGateHash).toBeUndefined();
});

test("persists, clears, and validates maxRuns, expiresAt, lastError, and runHistory", async () => {
  const store = newStore();
  const expiresAt = Date.now() + 3_600_000;
  const created = await store.add({
    prompt: "poll build",
    schedule: { kind: "interval", intervalMs: 120_000, source: "2m" },
    maxRuns: 10,
    expiresAt,
  });
  expect(created.maxRuns).toBe(10);
  expect(created.expiresAt).toBe(expiresAt);

  expect(await store.claim(created.id, "tok-err")).toBeDefined();
  await store.release(created.id, "tok-err", {
    status: "error",
    runCount: 1,
    lastRun: 1_700_000_001_000,
    lastError: "gate timed out after 5000ms",
    runHistory: [{ at: 1_700_000_001_000, status: "error", detail: "gate timed out after 5000ms" }],
  });
  const afterError = await store.get(created.id);
  expect(afterError?.lastError).toBe("gate timed out after 5000ms");
  expect(afterError?.runHistory).toEqual([
    { at: 1_700_000_001_000, status: "error", detail: "gate timed out after 5000ms" },
  ]);

  expect(await store.claim(created.id, "tok-ok")).toBeDefined();
  await store.release(created.id, "tok-ok", {
    status: "ok",
    runCount: 2,
    lastRun: 1_700_000_002_000,
    lastError: null,
    runHistory: [
      { at: 1_700_000_002_000, status: "ok" },
      { at: 1_700_000_001_000, status: "error", detail: "gate timed out after 5000ms" },
    ],
  });
  const afterOk = await store.get(created.id);
  expect(afterOk?.lastError).toBeUndefined();
  expect(afterOk?.runHistory).toHaveLength(2);

  const cleared = await store.update(created.id, { maxRuns: null, expiresAt: null });
  expect(cleared.maxRuns).toBeUndefined();
  expect(cleared.expiresAt).toBeUndefined();

  await writeJobs([job({ maxRuns: 0 })]);
  await expect(store.list()).rejects.toThrow(/maxRuns/);

  await writeJobs([job({ runHistory: [{ at: 1, status: "running" as never }] })]);
  await expect(store.list()).rejects.toThrow(/runHistory/);
});
