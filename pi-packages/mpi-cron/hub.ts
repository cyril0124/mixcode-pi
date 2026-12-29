import { randomUUID } from "node:crypto";
import { nextRun } from "./cron-engine.js";
import { evaluateGate, formatGatedPrompt, type GateRunner } from "./gate.js";
import { isStaleCtxError, MAX_AGE_MS, MIN_INTERVAL_MS, validateRunLimit } from "./loop-helpers.js";
import { CronStorageError, type CronStore } from "./storage.js";
import {
  type CronInstance,
  type CronJob,
  type CronJobInput,
  type CronJobPatch,
  type CronRunRecord,
  MAX_ERROR_LENGTH,
  MAX_RUN_HISTORY,
} from "./types.js";

/** Minimal clock/timer seam so tests can drive firing without real timers. */
export interface HubClock {
  now(): number;
  setTimeout(fn: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: HubClock = {
  now: () => Date.now(),
  setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface CronHubOptions {
  store: CronStore;
  clock?: HubClock;
  /** Called after any state change so each instance can re-render its widget. */
  onChange?: (event: { kind: "jobs" | "instances"; sessionId?: string }) => void;
  /** Called after each run finishes; used to write transcript markers. */
  onRunFinished?: (event: {
    job: CronJob;
    status: "ok" | "error" | "skipped";
    detail: string;
    delivered: boolean;
    /** Session the run was delivered to, when one was found. */
    sessionId?: string;
  }) => void;
  /** Minimum delay before a re-planned timer; guards against tight loops. */
  minDelayMs?: number;
  /** Override pre-flight gate runner; used by tests for deterministic gating. */
  gateRunner?: GateRunner;
}

interface ScheduledJob {
  handle: unknown;
  /** Epoch ms the pending timer was planned for; protects against intra-process races. */
  plannedFor: number;
}

const DEFAULT_MIN_DELAY_MS = 250;
/** Node/Bun clamp setTimeout delays above 2^31 - 1 ms (~24.85 days) to 1 ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Whether `job` belongs to `sessionId`, or is unowned (legacy jobs stored before
 * `createdBy` existed, or jobs created by a subagent session that hosts no
 * widget). Session-owned jobs stay isolated to their creating tab.
 */
export function isJobVisibleToSession(job: CronJob, sessionId: string | undefined): boolean {
  if (job.createdBy === undefined) return true;
  if (sessionId === undefined) return false;
  return job.createdBy === sessionId;
}

/**
 * Process-wide hub registry keyed by canonical store file path. A Symbol key on
 * globalThis keeps one hub per working directory even if the loader re-evaluates
 * this module (extension cache cleared by `/reload`), while isolating tabs in
 * different working directories.
 */
const HUB_KEY = Symbol.for("mpi-cron.hubs");

export class CronHub {
  private readonly store: CronStore;
  private readonly clock: HubClock;
  private readonly onChange?: CronHubOptions["onChange"];
  private readonly onRunFinished?: CronHubOptions["onRunFinished"];
  private readonly minDelayMs: number;
  private readonly gateRunner: GateRunner;

  /** Live instances keyed by session id: delivery targets and widget owners. */
  private readonly instances = new Map<string, CronInstance>();
  /** One pending timer per enabled job, keyed by job id. */
  private readonly timers = new Map<string, ScheduledJob>();
  /** Jobs currently being fired, so a tick cannot double-fire within a process. */
  private readonly running = new Set<string>();
  private readonly temporary = new Map<string, CronJob>();
  private readonly loopLists = new Map<string, CronJob[]>();
  private readonly loopCounters = new Map<string, number>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly loopTimers = new Map<string, ReturnType<typeof setInterval>>();
  private pristine = true;
  /** Last list returned by doRefresh; used for synchronous reads such as tab-completion. */
  private lastKnownJobs: CronJob[] = [];
  /** Tail of the read queue; keeps concurrent refreshes from interleaving. */
  private inFlight: Promise<CronJob[]> | undefined;

  constructor(options: CronHubOptions) {
    this.store = options.store;
    this.clock = options.clock ?? realClock;
    this.onChange = options.onChange;
    this.onRunFinished = options.onRunFinished;
    this.minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    this.gateRunner = options.gateRunner ?? evaluateGate;
  }

  // ── instances ────────────────────────────────────────────────────────────

  /** Register an instance. Non-subagent instances also plan timers for their jobs. */
  register(instance: CronInstance): void {
    const first = !this.instances.has(instance.sessionId);
    this.instances.set(instance.sessionId, instance);
    if (first) {
      // Load persisted jobs and plan timers for this session (plus unowned jobs).
      // The store claim ensures a job fired by another process is not fired twice.
      void this.refresh();
    }
    this.emit({ kind: "instances", sessionId: instance.sessionId });
  }

  unregister(sessionId: string): void {
    this.instances.delete(sessionId);
    this.loopCounters.delete(sessionId);
    this.loopLists.delete(sessionId);
    for (const job of this.temporary.values())
      if (job.createdBy === sessionId) this.dropTemporary(job.id);
    // Stop pending timers owned exclusively by the departed session so a closed
    // or deleted tab's jobs stay inert until that session returns.
    for (const job of this.lastKnownJobs) {
      if (job.createdBy !== sessionId) continue;
      const scheduled = this.timers.get(job.id);
      if (scheduled) this.clearTimer(job.id, scheduled);
    }
    this.emit({ kind: "instances", sessionId });
  }

  listInstances(): CronInstance[] {
    return Array.from(this.instances.values());
  }

  /**
   * Delivery target for a fired job. Prefers an interactive tab over a subagent
   * session; falls back to any registered instance if no interactive one exists.
   * `preferSessionId` picks a specific session when provided.
   */
  pickInstance(preferSessionId?: string): CronInstance | undefined {
    const all = this.listInstances();
    if (all.length === 0) return undefined;
    if (preferSessionId) {
      const exact = all.find((i) => i.sessionId === preferSessionId);
      if (exact) return exact;
    }
    return all.find((i) => !i.isSubagent) ?? all[0];
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  /**
   * Read the store and align the timers.
   *
   * Callers must not share an in-flight read: a repaint triggered right after a
   * run needs the state that run wrote, and joining a read started before the
   * write would show the stale snapshot. Reads are therefore queued, never
   * coalesced, and every caller resolves on a read that began after its call.
   */
  async refresh(): Promise<CronJob[]> {
    const previous = this.inFlight ?? Promise.resolve();
    const run = previous.then(() => this.doRefresh());
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = undefined;
    }
  }

  /** Return the last refreshed job list without reading the store. */
  cachedJobs(): CronJob[] {
    return this.temporary.size
      ? this.lastKnownJobs.concat([...this.temporary.values()])
      : this.lastKnownJobs;
  }

  private async doRefresh(): Promise<CronJob[]> {
    const jobs = await this.store.list();
    const live = new Set(jobs.map((job) => job.id));
    for (const [jobId, scheduled] of this.timers) {
      if (live.has(jobId) || this.temporary.has(jobId)) continue;
      this.clearTimer(jobId, scheduled);
    }

    const now = this.clock.now();
    for (const job of jobs) {
      const due = this.dueAt(job, now);
      if (due === undefined) {
        const existing = this.timers.get(job.id);
        if (existing) this.clearTimer(job.id, existing);
        continue;
      }
      const existing = this.timers.get(job.id);
      if (existing && existing.plannedFor === due) continue;
      if (existing) this.clearTimer(job.id, existing);
      this.plan(job.id, due);
    }
    this.pristine = false;
    this.lastKnownJobs = jobs;
    return this.cachedJobs();
  }

  /** Planned fire time for a job, or undefined when it must not be scheduled. */
  private dueAt(job: CronJob, now: number): number | undefined {
    if (!job.enabled) return undefined;
    if (job.claim !== undefined) return undefined; // a run is in flight
    if (job.maxRuns !== undefined && job.runCount >= job.maxRuns) return undefined;
    // Session-owned jobs only schedule while their owning tab is live in this
    // process; unowned jobs (legacy or subagent-created) keep scheduling.
    if (job.createdBy !== undefined && !this.instances.has(job.createdBy)) return undefined;
    if (job.pending && job.nextRun === undefined) return undefined;
    const planned = job.nextRun ?? this.computeNext(job, now);
    if (planned === undefined) return undefined;
    if (job.expiresAt !== undefined && planned > job.expiresAt) return undefined;
    return planned;
  }

  /** Next fire time for a job, or undefined when the schedule is exhausted. */
  private computeNext(job: CronJob, from: number): number | undefined {
    if (job.maxRuns !== undefined && job.runCount >= job.maxRuns) return undefined;
    try {
      const candidate = nextRun(job.schedule, from, job.intervalAnchor);
      if (job.expiresAt !== undefined && candidate > job.expiresAt) return undefined;
      return candidate;
    } catch {
      // Exhausted or invalid schedule: the job stays visible but stops firing.
      return undefined;
    }
  }

  private plan(jobId: string, atMs: number): void {
    const remaining = atMs - this.clock.now();
    if (remaining > MAX_TIMEOUT_MS) {
      const handle = this.clock.setTimeout(() => {
        this.timers.delete(jobId);
        if (this.clock.now() >= atMs) void this.fire(jobId, atMs);
        else this.plan(jobId, atMs);
      }, MAX_TIMEOUT_MS);
      this.timers.set(jobId, { handle, plannedFor: atMs });
      return;
    }
    const delay = Math.max(this.minDelayMs, remaining);
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(jobId);
      void this.fire(jobId, atMs);
    }, delay);
    this.timers.set(jobId, { handle, plannedFor: atMs });
  }

  private replaceTimer(id: string, at?: number) {
    const old = this.timers.get(id);
    if (old) this.clearTimer(id, old);
    if (at !== undefined) this.plan(id, at);
  }

  private clearTimer(jobId: string, scheduled: ScheduledJob): void {
    this.clock.clearTimeout(scheduled.handle);
    this.timers.delete(jobId);
  }

  /** Stop every timer without touching the store (shutdown/reload). */
  stopAll(): void {
    for (const [jobId, scheduled] of this.timers) this.clearTimer(jobId, scheduled);
    for (const id of this.temporary.keys()) this.dropTemporary(id);
  }

  async fire(
    jobId: string,
    planToken?: number,
    source: "timer" | "manual" | "initial" | "pending" = "timer",
  ): Promise<"done" | "skipped" | "gated" | "error"> {
    if (this.running.has(jobId)) return "skipped";
    const local = this.temporary.get(jobId);
    const job = local ?? (await this.store.get(jobId));
    if (!job) return "skipped";
    if (!job.enabled) return "skipped";
    // Never claim or run a session-owned job when its owning tab is not live in
    // this process; another process may own it, or the tab may have been closed.
    if (job.createdBy !== undefined && !this.instances.has(job.createdBy)) return "skipped";

    const token = planToken === undefined ? randomUUID() : String(planToken);
    if (local && planToken !== undefined && local.nextRun !== planToken) return "skipped";
    const claimed =
      local ?? (await this.store.claim(jobId, token, planToken, source === "pending"));
    if (!claimed) return "skipped";
    const manualLoop = source === "manual" && claimed.loopId !== undefined;
    const now = this.clock.now();
    const target = claimed.createdBy ? this.instances.get(claimed.createdBy) : this.pickInstance();
    const expired =
      (claimed.expiresAt !== undefined && now > claimed.expiresAt) ||
      (claimed.maxRuns !== undefined && claimed.runCount >= claimed.maxRuns);
    let busy = false;
    try {
      busy =
        !expired &&
        (source === "timer" || source === "pending") &&
        (claimed.whenBusy === "skip" || claimed.whenBusy === "defer") &&
        !!target &&
        !target.isIdle();
    } catch (error) {
      if (local && isStaleCtxError(error)) {
        this.removeTemporary(jobId);
        return "skipped";
      }
      if (!local)
        await this.store.release(jobId, token, {
          status: "error",
          runCount: claimed.runCount,
          lastRun: now,
          lastError: String(error),
        });
      throw error;
    }
    if (expired || busy) {
      const pending = busy && claimed.whenBusy === "defer";
      const nextAt =
        expired || claimed.schedule.kind === "once" || claimed.schedule.kind === "relative"
          ? undefined
          : this.computeNext(claimed, now);
      if (local) {
        if (expired || (!pending && !nextAt && !local.loopId)) this.removeTemporary(jobId);
        else {
          local.pending = pending;
          local.nextRun = nextAt;
          if (nextAt && !local.loopId) this.replaceTimer(jobId, nextAt);
          this.notifyTemporary(local);
        }
      } else {
        await this.store.release(jobId, token, {
          status: "skipped",
          runCount: claimed.runCount,
          lastRun: now,
          pending,
          nextRun: nextAt ?? null,
          remove: !nextAt && !pending,
        });
        await this.refresh();
        this.emit({ kind: "jobs" });
      }
      return "skipped";
    }

    this.running.add(jobId);
    const startedAt = this.clock.now();
    let runCount = claimed.runCount;
    let status: "ok" | "error" | "skipped" = "ok";
    let detail = "";
    let delivered = false;
    let deliveredTo: string | undefined;
    let lastGateHash = claimed.lastGateHash;
    let gateSkippedCount = claimed.gateSkippedCount;
    let fireResult: "done" | "skipped" | "gated" | "error" = "done";

    try {
      let promptToDeliver = claimed.prompt;
      let shouldDeliver = true;

      if (claimed.gate) {
        const gateOutcome = await this.gateRunner(claimed.gate, {
          cwd: this.store.cwd ?? process.cwd(),
          previousHash: claimed.lastGateHash,
        });
        if (local && this.temporary.get(jobId) !== local) return "skipped";
        if (gateOutcome.hash !== undefined) lastGateHash = gateOutcome.hash;
        if (gateOutcome.decision === "closed") {
          shouldDeliver = false;
          status = "skipped";
          detail = gateOutcome.reason;
          gateSkippedCount = (claimed.gateSkippedCount ?? 0) + 1;
          fireResult = "gated";
        } else if (gateOutcome.decision === "error") {
          shouldDeliver = false;
          status = "error";
          detail = gateOutcome.reason;
          fireResult = "error";
        } else {
          promptToDeliver = formatGatedPrompt(claimed.prompt, claimed.gate, gateOutcome);
        }
      }

      if (shouldDeliver) {
        if (claimed.expiresAt !== undefined && this.clock.now() > claimed.expiresAt) {
          status = "skipped";
          fireResult = "skipped";
        } else {
          if (!manualLoop) runCount++;
          const outcome = this.deliverPrompt(claimed, promptToDeliver);
          delivered = outcome.delivered;
          deliveredTo = outcome.sessionId;
          if (!delivered) {
            status = "error";
            detail = "no active session to deliver the prompt to";
            fireResult = "error";
            if (local && claimed.loopId) {
              this.removeTemporary(jobId);
              return "error";
            }
          }
        }
      }
    } catch (error) {
      status = "error";
      detail = error instanceof Error ? error.message : String(error);
      fireResult = "error";
    } finally {
      this.running.delete(jobId);
    }

    const finishedAt = this.clock.now();
    const normalizedDetail = detail.trim().slice(0, MAX_ERROR_LENGTH) || undefined;
    const lastError =
      status === "error" ? (normalizedDetail ?? "run failed") : status === "ok" ? null : undefined;
    // Silent gate skips are tracked by `gateSkippedCount` so frequent polling
    // ticks do not evict real deliveries or failures from `runHistory`.
    const runHistory: CronRunRecord[] | undefined =
      status === "skipped"
        ? claimed.runHistory
        : [
            {
              at: finishedAt,
              status,
              ...(normalizedDetail ? { detail: normalizedDetail } : {}),
            },
            ...(claimed.runHistory ?? []),
          ].slice(0, MAX_RUN_HISTORY);

    const repeating = claimed.schedule.kind === "interval" || claimed.schedule.kind === "cron";
    const nextAt = repeating
      ? this.computeNext({ ...claimed, runCount }, Math.max(finishedAt, startedAt))
      : undefined;

    const finishedJob: CronJob = {
      ...claimed,
      runCount,
      lastRun: finishedAt,
      lastStatus: status,
      runHistory,
      lastGateHash,
      gateSkippedCount,
      nextRun: nextAt,
      pending: manualLoop && claimed.pending,
    };
    delete finishedJob.claim;
    if (lastError === null) delete finishedJob.lastError;
    else if (lastError !== undefined) finishedJob.lastError = lastError;
    if (local) {
      if (manualLoop || (local.loopId && source === "pending")) {
        finishedJob.nextRun = claimed.nextRun;
      }
      Object.assign(local, finishedJob);
      if (lastError === null) delete local.lastError;
      if (
        nextAt === undefined &&
        (!local.loopId || (local.maxRuns !== undefined && runCount >= local.maxRuns))
      )
        this.dropTemporary(jobId);
      else if (nextAt !== undefined && !local.loopId) this.replaceTimer(jobId, nextAt);
      this.notifyTemporary(local);
      return fireResult;
    }
    await this.store.release(jobId, token, {
      status,
      runCount,
      lastRun: finishedAt,
      nextRun: nextAt ?? null,
      lastError,
      runHistory,
      lastGateHash,
      gateSkippedCount,
      remove: nextAt === undefined,
    });

    this.onRunFinished?.({
      job: finishedJob,
      status,
      detail,
      delivered,
      sessionId: deliveredTo ?? claimed.createdBy,
    });

    await this.refresh();
    this.emit({ kind: "jobs" });
    return fireResult;
  }

  /**
   * Deliver a prompt to a live session. Session-owned jobs deliver strictly to
   * their creating session and never spill into another tab; unowned jobs pick
   * an interactive tab and fall back on a stale context.
   */
  private deliverPrompt(
    job: CronJob,
    prompt = job.prompt,
  ): { delivered: boolean; sessionId?: string } {
    if (job.createdBy !== undefined) {
      const owner = this.instances.get(job.createdBy);
      if (!owner) return { delivered: false };
      try {
        return { delivered: owner.deliver(prompt), sessionId: owner.sessionId };
      } catch {
        this.instances.delete(owner.sessionId);
        return { delivered: false };
      }
    }
    const instance = this.pickInstance();
    if (!instance) return { delivered: false };
    try {
      return { delivered: instance.deliver(prompt), sessionId: instance.sessionId };
    } catch {
      // The tab's context is stale: drop it and try the next interactive one
      // rather than losing the run.
      this.instances.delete(instance.sessionId);
      const fallback = this.pickInstance();
      if (!fallback) return { delivered: false };
      try {
        return { delivered: fallback.deliver(prompt), sessionId: fallback.sessionId };
      } catch {
        this.instances.delete(fallback.sessionId);
        return { delivered: false };
      }
    }
  }

  // ── mutations ────────────────────────────────────────────────────────────

  loopsFor(sessionId: string) {
    let jobs = this.loopLists.get(sessionId);
    if (!jobs) {
      jobs = Array.from(this.temporary.values()).filter(
        (job) => job.createdBy === sessionId && job.loopId,
      );
      this.loopLists.set(sessionId, jobs);
    }
    return jobs;
  }

  private notifyTemporary(job: CronJob, inPlace = false) {
    if (job.createdBy) this.instances.get(job.createdBy)?.refresh(inPlace);
  }

  private dropTemporary(id: string) {
    this.replaceTimer(id);
    clearTimeout(this.expiryTimers.get(id));
    this.expiryTimers.delete(id);
    clearInterval(this.loopTimers.get(id));
    this.loopTimers.delete(id);
    const owner = this.temporary.get(id)?.createdBy;
    this.temporary.delete(id);
    if (owner) this.loopLists.delete(owner);
  }

  removeTemporary(id: string): boolean {
    const job = this.temporary.get(id);
    if (!job) return false;
    this.dropTemporary(id);
    this.notifyTemporary(job);
    return true;
  }

  private armTemporary(job: CronJob) {
    if (job.loopId && job.schedule.kind === "interval") {
      const existing = this.loopTimers.get(job.id);
      if (existing !== undefined) clearInterval(existing);
      const ms = job.schedule.intervalMs;
      if (job.enabled && ms <= MAX_TIMEOUT_MS) {
        this.loopTimers.set(
          job.id,
          setInterval(() => {
            if (this.temporary.has(job.id)) void this.fire(job.id);
          }, ms),
        );
      } else this.loopTimers.delete(job.id);
    } else this.replaceTimer(job.id, job.nextRun);
  }

  private createTemporary(input: CronJobInput, loopId?: string) {
    const owner = input.createdBy;
    if (!owner || !this.instances.has(owner))
      throw new CronStorageError("Temporary jobs require an active interactive session.");
    const now = this.clock.now();
    const { runImmediately, ...fields } = input;
    const job: CronJob = {
      ...fields,
      id: randomUUID(),
      loopId,
      ephemeral: true,
      createdAt: now,
      name: input.name || input.prompt.slice(0, 60),
      enabled: true,
      runCount: 0,
    };
    job.nextRun = this.computeNext(job, now);
    if (!job.nextRun && !runImmediately)
      throw new CronStorageError("No scheduled run before expiration.");
    this.temporary.set(job.id, job);
    this.loopLists.delete(owner);
    this.armTemporary(job);
    this.armExpiry(job);
    return job;
  }

  private armExpiry(job: CronJob) {
    clearTimeout(this.expiryTimers.get(job.id));
    this.expiryTimers.delete(job.id);
    if (job.expiresAt === undefined) return;
    const delay = job.expiresAt - this.clock.now();
    this.expiryTimers.set(
      job.id,
      setTimeout(
        () => {
          if (delay > MAX_TIMEOUT_MS) {
            this.armExpiry(job);
            return;
          }
          if (this.removeTemporary(job.id) && job.loopId && job.createdBy)
            this.instances
              .get(job.createdBy)
              ?.notify?.('Loop "' + job.name + '" (ID: ' + job.loopId + ") auto-expired.");
        },
        Math.min(MAX_TIMEOUT_MS, Math.max(0, delay)),
      ),
    );
  }

  async addLoop(input: CronJobInput & { createdBy: string }): Promise<CronJob> {
    const n = (this.loopCounters.get(input.createdBy) ?? 0) + 1;
    const job = this.createTemporary(
      {
        ...input,
        intervalAnchor: "relative",
        runImmediately: true,
        whenBusy: input.whenBusy ?? "defer",
        expiresAt: this.clock.now() + MAX_AGE_MS,
      },
      String(n),
    );
    this.loopCounters.set(input.createdBy, n);
    const result = await this.fire(job.id, undefined, "initial");
    if (result !== "done") {
      this.removeTemporary(job.id);
      throw new CronStorageError("Error: Failed to deliver the initial loop prompt.");
    }
    return job;
  }

  updateTemporary(id: string, patch: CronJobPatch): CronJob {
    const job = this.temporary.get(id);
    if (!job) throw new CronStorageError("No temporary job " + id);
    if (this.running.has(id)) throw new CronStorageError("Job is running.");
    if (
      job.loopId &&
      patch.schedule &&
      (patch.schedule.kind !== "interval" || patch.schedule.intervalMs < MIN_INTERVAL_MS)
    )
      throw new CronStorageError("Loop interval must be at least 10s.");
    if (job.loopId && patch.intervalAnchor === "aligned")
      throw new CronStorageError("Loop intervals are relative.");
    if (patch.maxRuns != null) {
      validateRunLimit(patch.maxRuns, job.runCount);
      if (patch.maxRuns === job.runCount) {
        this.removeTemporary(id);
        return job;
      }
    }
    const replan =
      patch.schedule !== undefined ||
      patch.enabled !== undefined ||
      patch.intervalAnchor !== undefined;
    Object.assign(job, patch);
    if (patch.maxRuns === null) delete job.maxRuns;
    if (patch.expiresAt === null) delete job.expiresAt;
    if (patch.gate === null) delete job.gate;
    if (patch.lastGateHash === null) delete job.lastGateHash;
    if (patch.lastError === null) delete job.lastError;
    if (job.whenBusy !== "defer" || !job.enabled) delete job.pending;
    if (replan) {
      job.nextRun = job.enabled ? this.computeNext(job, this.clock.now()) : undefined;
      this.armTemporary(job);
    }
    if (patch.expiresAt !== undefined) this.armExpiry(job);
    this.notifyTemporary(job, true);
    return job;
  }

  async settled(sessionId: string) {
    const instance = this.instances.get(sessionId);
    if (!instance) return;
    for (const job of this.cachedJobs()) {
      if (
        !job.pending ||
        !job.enabled ||
        (job.createdBy ? job.createdBy !== sessionId : this.pickInstance() !== instance)
      )
        continue;
      await this.fire(job.id, job.nextRun, "pending");
    }
  }

  async add(input: CronJobInput): Promise<CronJob> {
    let job: CronJob;
    if (input.ephemeral) job = this.createTemporary(input);
    else {
      const now = this.clock.now();
      const nextAt = nextRun(input.schedule, now, input.intervalAnchor);
      if (input.expiresAt !== undefined && nextAt > input.expiresAt && !input.runImmediately)
        throw new CronStorageError("No scheduled run before expiration.");
      job = await this.store.add(input, nextAt);
    }
    if (input.runImmediately) {
      await this.fire(job.id, undefined, "initial");
      return (
        this.cachedJobs().find((j) => j.id === job.id) ?? {
          ...job,
          enabled: false,
          nextRun: undefined,
        }
      );
    }
    if (input.ephemeral) this.notifyTemporary(job);
    else {
      await this.refresh();
      this.emit({ kind: "jobs" });
    }
    return job;
  }

  async update(id: string, patch: CronJobPatch): Promise<CronJob> {
    if (this.temporary.has(id)) return this.updateTemporary(id, patch);
    const current = await this.store.get(id);
    if (!current) throw new CronStorageError("No cron job with id " + id);
    const merged = { ...current, ...patch } as CronJob;
    if (patch.expiresAt === null) delete merged.expiresAt;
    if (patch.maxRuns === null) delete merged.maxRuns;
    if (!merged.enabled || merged.whenBusy !== "defer") patch.pending = false;
    if (
      patch.schedule ||
      patch.enabled !== undefined ||
      patch.intervalAnchor ||
      patch.expiresAt !== undefined ||
      patch.maxRuns !== undefined
    ) {
      const next = merged.enabled ? this.computeNext(merged, this.clock.now()) : undefined;
      if (merged.enabled && next === undefined)
        throw new CronStorageError("No remaining scheduled run.");
      patch.nextRun = next ?? null;
    }
    const updated = await this.store.update(id, patch);
    await this.refresh();
    this.emit({ kind: "jobs" });
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    if (this.temporary.has(id)) return this.removeTemporary(id);
    const scheduled = this.timers.get(id);
    if (scheduled) this.clearTimer(id, scheduled);
    const removed = await this.store.remove(id);
    await this.refresh();
    this.emit({ kind: "jobs" });
    return removed;
  }

  /** Fire a job immediately, bypassing its schedule but not its claim. */
  async fireNow(id: string): Promise<"done" | "skipped" | "gated" | "error"> {
    return this.fire(id, undefined, "manual");
  }

  private emit(event: { kind: "jobs" | "instances"; sessionId?: string }): void {
    this.onChange?.(event);
    for (const instance of this.instances.values()) {
      if (event.sessionId !== undefined && event.sessionId === instance.sessionId) continue;
      try {
        instance.refresh();
      } catch {
        // A dead tab's refresh throws on its stale context; drop it so the hub
        // stops trying to deliver into it.
        this.instances.delete(instance.sessionId);
      }
    }
  }

  /** True while the hub has never loaded the store (first-navigation lazy start). */
  get isPristine(): boolean {
    return this.pristine;
  }
}

/**
 * One hub per canonical store path in this process, created on first use. Keyed
 * on globalThis so a module re-evaluation cannot duplicate timers while tabs in
 * different working directories stay isolated.
 */
export function getCronHub(options: CronHubOptions): CronHub {
  const registry = globalThis as unknown as Record<symbol, unknown>;
  let hubs = registry[HUB_KEY];
  if (!(hubs instanceof Map)) {
    hubs = new Map<string, CronHub>();
    registry[HUB_KEY] = hubs;
  }
  const map = hubs as Map<string, CronHub>;
  const key = options.store.file ?? "default";
  const existing = map.get(key);
  if (existing instanceof CronHub) return existing;
  const hub = new CronHub(options);
  map.set(key, hub);
  return hub;
}

/** Test-only escape hatch: drop every process-wide hub so a test can build a fresh one. */
export function resetCronHubForTests(): void {
  const registry = globalThis as unknown as Record<symbol, unknown>;
  const existing = registry[HUB_KEY];
  if (existing instanceof Map) {
    for (const hub of existing.values()) {
      if (hub instanceof CronHub) hub.stopAll();
    }
  }
  delete registry[HUB_KEY];
}
