import type { ChildProcess } from "node:child_process";

import type { AdoptProcessOptions, KillResult, ManagerEvent, WriteResult } from "../types.js";
import { LIVE_STATUSES } from "../types.js";
import { clampToTail } from "../utils/buffer.js";
import { spawnCommand } from "../utils/command-executor.js";
import {
  isProcessGroupAlive,
  isProcessGroupPresent,
  killProcessGroup,
} from "../utils/process-group.js";
import { listProcesses, type ProcessRow } from "../utils/process-table.js";
import { formatSignalInfo } from "../utils/signals.js";
import type { ManagedProcessRecord } from "./internal-types.js";
import { formatProcess } from "./internal-types.js";
import { FINISHED_RECORD_GRACE_MS, MAX_FINISHED_RECORDS, MAX_TAIL_READ_BYTES } from "./limits.js";
import type { ProcessLogStore } from "./process-log-store.js";
import type { ProcessOutput } from "./process-output.js";
import type { ProcessRegistry } from "./process-registry.js";

interface ProcessRuntimeControllerDeps {
  registry: ProcessRegistry;
  logs: ProcessLogStore;
  output: ProcessOutput;
  emit: (event: ManagerEvent) => void;
  getConfiguredShellPath: () => string | undefined;
}

export class ProcessRuntimeController {
  private registry: ProcessRegistry;
  private logs: ProcessLogStore;
  private output: ProcessOutput;
  private emit: (event: ManagerEvent) => void;
  private getConfiguredShellPath: () => string | undefined;

  private watcher: ReturnType<typeof setInterval> | null = null;
  private finishedReapTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly terminationWaiters = new WeakMap<ManagedProcessRecord, Set<() => void>>();
  private readonly logFinalizations = new WeakMap<ManagedProcessRecord, Promise<void>>();
  private completionSequence = 0;
  private shuttingDown = false;

  constructor(deps: ProcessRuntimeControllerDeps) {
    this.registry = deps.registry;
    this.logs = deps.logs;
    this.output = deps.output;
    this.emit = deps.emit;
    this.getConfiguredShellPath = deps.getConfiguredShellPath;
  }

  start(name: string, command: string, cwd: string, env?: NodeJS.ProcessEnv): ManagedProcessRecord {
    return this.register(name, command, cwd, () =>
      spawnCommand(command, cwd, this.getConfiguredShellPath(), env),
    );
  }

  /**
   * Adopt an externally spawned child process into the manager.
   *
   * The child must have been spawned like `spawnCommand` spawns: in a
   * detached process group (`detached: true`) with piped stdio, so group
   * kill and liveness polling behave identically to started processes.
   *
   * `initialStdout` / `initialStderr` are pre-handover output, each
   * prepended to the matching log and clamped to MAX_TAIL_READ_BYTES.
   * `startTime` backdates the record to when the command actually began.
   */
  adopt(
    name: string,
    command: string,
    cwd: string,
    child: ChildProcess,
    opts?: AdoptProcessOptions,
  ): ManagedProcessRecord {
    return this.register(name, command, cwd, () => child, opts);
  }

  private register(
    name: string,
    command: string,
    cwd: string,
    getChild: () => ChildProcess,
    opts: AdoptProcessOptions = {},
  ): ManagedProcessRecord {
    const id = this.registry.nextId();
    const logPaths = this.logs.createLogs(id);
    let child: ChildProcess;
    try {
      child = getChild();
    } catch (error) {
      this.logs.removeLogs(logPaths);
      throw error;
    }

    // Spawned commands run in detached process groups so TERM/KILL can target
    // the whole tree. `unref()` keeps the manager's Node process from staying
    // alive only because a managed child still exists; extension shutdown and
    // explicit cleanup remain responsible for killing live process groups.
    child.unref();

    const managed: ManagedProcessRecord = {
      id,
      name,
      pid: child.pid ?? -1,
      command,
      cwd,
      startTime: opts.startTime ?? Date.now(),
      endTime: null,
      status: "running",
      exitCode: null,
      success: null,
      stdoutFile: logPaths.stdoutFile,
      stderrFile: logPaths.stderrFile,
      endReason: null,
      signal: null,
      errorMessage: null,
      combinedFile: logPaths.combinedFile,
      stdin: child.stdin,
      stdinClosed: false,
      descendantSignal: null,
      childClose: null,
      groupGone: !child.pid,
      completionSequence: null,
      stdoutPendingLine: Buffer.alloc(0),
      stderrPendingLine: Buffer.alloc(0),
      stdoutLineOverflowed: false,
      stderrLineOverflowed: false,
      appendedLines: [],
    };

    this.registry.add(managed);

    if (!child.pid) {
      // Node can report the specific spawn error on a later turn, after returning no PID.
      this.logs.appendErrorLine(managed.stderrFile, "Spawn error: missing pid");
      managed.exitCode = -1;
      managed.success = false;
      managed.endReason = "missing_pid";
      managed.errorMessage = "Spawn error: missing pid";
      managed.endTime = Date.now();
      this.releaseRuntimeHandles(managed);
      child.on("error", (err) => {
        this.logs.appendErrorLine(managed.stderrFile, `Process error: ${err.message}`);
        managed.endReason = "spawn_error";
        managed.errorMessage = err.message;
      });
      setImmediate(() => {
        void this.finishLogs(managed).then(() => {
          this.transition(managed, "exited");
        });
      });
      return managed;
    }

    if (opts.initialStdout && opts.initialStdout.length > 0) {
      const clamped = clampToTail(opts.initialStdout, MAX_TAIL_READ_BYTES);
      this.logs.appendStdout(managed.stdoutFile, clamped);
      this.output.onStdoutChunk(managed, clamped);
    }
    if (opts.initialStderr && opts.initialStderr.length > 0) {
      const clamped = clampToTail(opts.initialStderr, MAX_TAIL_READ_BYTES);
      this.logs.appendStderr(managed.stderrFile, clamped);
      this.output.onStderrChunk(managed, clamped);
    }

    this.wireStdioHandlers(managed, child);

    this.emit({ type: "process_started", info: formatProcess(managed) });
    this.finalizeIfAlreadyClosed(managed, child);
    this.ensureWatcherRunning();

    return managed;
  }

  // An adopted child may have already emitted close. Wait for any open streams to drain.
  private finalizeIfAlreadyClosed(managed: ManagedProcessRecord, child: ChildProcess): void {
    const exited = child.exitCode !== null || child.signalCode !== null;
    if (!exited) return;

    const streamsDone = (child.stdout?.destroyed ?? true) && (child.stderr?.destroyed ?? true);
    if (!streamsDone) return;

    this.recordClose(managed, child.exitCode, child.signalCode);
  }

  private recordClose(
    managed: ManagedProcessRecord,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (managed.childClose) return;
    this.releaseRuntimeHandles(managed);
    managed.childClose = { code, signal };
    this.finalizeIfReady(managed);
  }

  private finalizeIfReady(managed: ManagedProcessRecord, snapshot?: () => ProcessRow[]): void {
    // Descendants can keep the group alive without inheriting the leader's pipes.
    // Conversely, a dead group's buffered output can still be waiting for drain.
    if (!managed.childClose || managed.endTime !== null) return;
    if (!managed.groupGone && isProcessGroupAlive(managed.pid, snapshot)) return;
    managed.groupGone = true;

    const signal = managed.childClose.signal ?? managed.descendantSignal;
    managed.exitCode = signal ? null : managed.childClose.code;
    managed.endTime = Date.now();
    managed.success = managed.exitCode === 0;
    managed.endReason = signal ? "signal" : "exit";
    managed.signal = signal ? formatSignalInfo(signal) : null;
    void this.finishLogs(managed).then(() =>
      this.transition(managed, signal ? "killed" : "exited"),
    );
  }

  transition(managed: ManagedProcessRecord, next: typeof managed.status): void {
    if (managed.status === next) return;
    managed.status = next;

    if (next === "terminating" || next === "terminate_timeout") {
      this.emit({ type: "processes_changed", reason: "updated" });
    }

    if (next === "exited" || next === "killed") {
      managed.completionSequence ??= ++this.completionSequence;
      this.emit({ type: "process_ended", info: formatProcess(managed) });

      const waiters = this.terminationWaiters.get(managed);
      if (waiters) {
        for (const finish of waiters) finish();
      }

      this.reapOldestFinished();
      this.scheduleFinishedReap();
    }

    this.ensureWatcherRunning();
    this.stopWatcherIfIdle();
  }

  private waitForTermination(managed: ManagedProcessRecord, graceMs: number): Promise<void> {
    const waiters = this.terminationWaiters.get(managed) ?? new Set<() => void>();
    this.terminationWaiters.set(managed, waiters);
    return new Promise((resolve) => {
      const timer = setTimeout(finish, graceMs);
      waiters.add(finish);

      function finish(): void {
        clearTimeout(timer);
        waiters.delete(finish);
        resolve();
      }
    });
  }

  async kill(
    id: string,
    opts?: { signal?: NodeJS.Signals; timeoutMs?: number },
  ): Promise<KillResult> {
    const managed = this.registry.getRecord(id);
    if (!managed) {
      return {
        ok: false,
        info: {
          id,
          name: "(unknown)",
          pid: -1,
          command: "",
          cwd: "",
          startTime: 0,
          endTime: null,
          status: "exited",
          exitCode: null,
          success: false,
          stdoutFile: "",
          stderrFile: "",
          endReason: null,
          signal: null,
          errorMessage: null,
        },
        reason: "not_found",
      };
    }

    const signal = opts?.signal ?? "SIGTERM";
    const timeoutMs = opts?.timeoutMs ?? 3000;

    if (!LIVE_STATUSES.has(managed.status)) {
      return { ok: true, info: formatProcess(managed) };
    }

    if (!managed.groupGone) {
      try {
        killProcessGroup(managed.pid, signal);
        // A leader that already closed cannot report the signal sent to its descendants.
        if (managed.childClose) managed.descendantSignal = signal;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          return { ok: false, info: formatProcess(managed), reason: "error" };
        }
        // The group can disappear before its pending close event is delivered.
      }
      this.transition(managed, "terminating");
      this.finalizeIfReady(managed);
    }

    if (managed.endTime === null) {
      const graceMs = signal === "SIGKILL" ? 200 : timeoutMs;
      await this.waitForTermination(managed, graceMs);
      this.finalizeIfReady(managed);
    }
    if (managed.endTime !== null) {
      await this.logFinalizations.get(managed);
      return { ok: true, info: formatProcess(managed) };
    }

    managed.descendantSignal = null;
    managed.endReason = "kill_timeout";
    managed.signal = formatSignalInfo(signal);
    managed.success = false;
    this.transition(managed, "terminate_timeout");
    return { ok: false, info: formatProcess(managed), reason: "timeout" };
  }

  async writeToStdin(id: string, data: string, opts?: { end?: boolean }): Promise<WriteResult> {
    const managed = this.registry.getRecord(id);
    if (!managed) return { ok: false, reason: "not_found" };
    if (!LIVE_STATUSES.has(managed.status)) return { ok: false, reason: "process_exited" };

    const stdin = managed.stdin;
    if (managed.stdinClosed || !stdin || !stdin.writable) {
      return { ok: false, reason: "stdin_closed" };
    }

    return new Promise((resolve) => {
      const fail = () => {
        managed.stdinClosed = true;
        resolve({ ok: false, reason: "write_error" });
      };
      const complete = (error?: Error | null) => {
        if (error) fail();
        else resolve({ ok: true });
      };
      try {
        if (opts?.end) {
          managed.stdinClosed = true;
          stdin.end(data, complete);
        } else {
          stdin.write(data, complete);
        }
      } catch {
        fail();
      }
    });
  }

  clearFinished(): number {
    let cleared = 0;
    for (const managed of this.registry.values()) {
      if (LIVE_STATUSES.has(managed.status)) {
        continue;
      }

      this.removeFinishedRecord(managed);
      cleared++;
    }

    if (cleared > 0) {
      this.emit({ type: "processes_changed", reason: "cleared" });
    }

    this.scheduleFinishedReap();
    this.stopWatcherIfIdle();
    return cleared;
  }

  stopWatcher(): void {
    if (this.watcher) {
      clearInterval(this.watcher);
      this.watcher = null;
    }
  }

  stopFinishedReaper(): void {
    if (!this.finishedReapTimer) return;
    clearTimeout(this.finishedReapTimer);
    this.finishedReapTimer = null;
  }

  beginShutdown(): void {
    this.shuttingDown = true;
    this.stopFinishedReaper();
  }

  killAllLive(): void {
    for (const p of this.registry.values()) {
      if (!LIVE_STATUSES.has(p.status) || p.groupGone) continue;
      try {
        killProcessGroup(p.pid, "SIGKILL");
      } catch (_error) {
        void _error; // Intentionally ignored - process may already be dead
      }
    }
  }

  [Symbol.dispose](): void {
    this.stopWatcher();
    this.beginShutdown();
    this.killAllLive();
  }

  private wireStdioHandlers(managed: ManagedProcessRecord, child: ChildProcess): void {
    // Writable emits error even when it already reported EPIPE to the write callback.
    child.stdin?.on("error", () => {
      this.releaseRuntimeHandles(managed);
    });

    child.stdout?.on("data", (data: Buffer) => {
      this.logs.appendStdout(managed.stdoutFile, data);
      this.output.onStdoutChunk(managed, data);
      this.pauseOnBackpressure(managed, child, "stdout");
    });

    child.stderr?.on("data", (data: Buffer) => {
      this.logs.appendStderr(managed.stderrFile, data);
      this.output.onStderrChunk(managed, data);
      this.pauseOnBackpressure(managed, child, "stderr");
    });

    child.on("exit", () => {
      // Latch disappearance before drain so a reused group ID cannot be signalled later.
      if (!isProcessGroupPresent(managed.pid)) managed.groupGone = true;
    });
    child.on("close", (code, signal) => this.recordClose(managed, code, signal));
    child.on("error", (error) => {
      this.logs.appendErrorLine(managed.stderrFile, `Process error: ${error.message}`);
      managed.errorMessage = error.message;
    });
  }

  private ensureWatcherRunning(): void {
    if (this.shuttingDown || this.watcher) return;
    if (!this.registry.hasAliveishProcesses()) return;

    this.watcher = setInterval(() => {
      this.livenessTick();
    }, 5000);
  }

  private stopWatcherIfIdle(): void {
    if (!this.watcher) return;
    if (this.registry.hasAliveishProcesses()) return;

    this.stopWatcher();
  }

  private livenessTick(): void {
    let rows: ProcessRow[] | undefined;
    const snapshot = () => (rows ??= listProcesses());
    for (const managed of this.registry.values()) {
      this.finalizeIfReady(managed, snapshot);
    }
  }

  private pauseOnBackpressure(
    managed: ManagedProcessRecord,
    child: ChildProcess,
    source: "stdout" | "stderr",
  ): void {
    const paths = this.logPaths(managed);
    if (!this.logs.shouldPause(paths, source)) return;

    const stream = source === "stdout" ? child.stdout : child.stderr;
    stream?.pause();
    void this.logs.waitForDrain(paths, source).then(() => stream?.resume());
  }

  private finishLogs(managed: ManagedProcessRecord): Promise<void> {
    const existing = this.logFinalizations.get(managed);
    if (existing) return existing;

    // Publish the promise first: flushing can synchronously trigger another stop request.
    const finalization = Promise.resolve().then(() => {
      this.output.flush(managed);
      return this.logs.finish(this.logPaths(managed));
    });
    this.logFinalizations.set(managed, finalization);
    return finalization;
  }

  private logPaths(managed: ManagedProcessRecord) {
    return {
      stdoutFile: managed.stdoutFile,
      stderrFile: managed.stderrFile,
      combinedFile: managed.combinedFile,
    };
  }

  private releaseRuntimeHandles(managed: ManagedProcessRecord): void {
    managed.stdin = null;
    managed.stdinClosed = true;
  }

  private reapOldestFinished(): void {
    const finished = this.finishedRecordsByAge();
    if (finished.length <= MAX_FINISHED_RECORDS) return;

    const cutoff = Date.now() - FINISHED_RECORD_GRACE_MS;
    let remaining = finished.length;
    let reaped = 0;
    for (const record of finished) {
      if (remaining <= MAX_FINISHED_RECORDS) break;
      if ((record.endTime ?? Number.POSITIVE_INFINITY) > cutoff) break;
      this.removeFinishedRecord(record);
      remaining--;
      reaped++;
    }

    if (reaped > 0) {
      this.emit({ type: "processes_changed", reason: "cleared" });
    }
  }

  private scheduleFinishedReap(): void {
    this.stopFinishedReaper();
    if (this.shuttingDown) return;
    const finished = this.finishedRecordsByAge();
    if (finished.length <= MAX_FINISHED_RECORDS) return;

    const oldest = finished[0]!;
    const delay = Math.max(
      0,
      (oldest.endTime ?? Date.now()) + FINISHED_RECORD_GRACE_MS - Date.now(),
    );
    this.finishedReapTimer = setTimeout(() => {
      this.finishedReapTimer = null;
      this.reapOldestFinished();
      this.scheduleFinishedReap();
    }, delay);
    this.finishedReapTimer.unref?.();
  }

  private finishedRecordsByAge(): ManagedProcessRecord[] {
    return [...this.registry.values()]
      .filter((record) => !LIVE_STATUSES.has(record.status) && record.endTime !== null)
      .sort(
        (a, b) =>
          (a.endTime ?? 0) - (b.endTime ?? 0) ||
          (a.completionSequence ?? 0) - (b.completionSequence ?? 0),
      );
  }

  private removeFinishedRecord(record: ManagedProcessRecord): void {
    this.logs.removeLogs({
      stdoutFile: record.stdoutFile,
      stderrFile: record.stderrFile,
      combinedFile: record.combinedFile,
    });
    this.output.clear(record.id);
    this.registry.delete(record.id);
  }
}
