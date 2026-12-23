import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { finished } from "node:stream/promises";
import { type BashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";

/**
 * Command execution: the foreground window, the handover to the background,
 * the log file a detached command writes, and the notices both produce.
 */

const PROCESS_TREE_TERM_GRACE_MS = 3000;

/** Foreground blocking window before a command is handed to the background. */
const DEFAULT_FOREGROUND_SECONDS = 30;

/** Default silence limit in headless sessions when `timeout` is omitted. */
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 300;

/** Output kept in memory after detaching, to quote in the completion notice. */
const NOTICE_TAIL_BYTES = 2000;

/**
 * Output held in memory before detaching, replayed into the log at that point.
 * A command that floods stdout must not grow the host process without bound,
 * so past this the oldest bytes are dropped and the log records the gap.
 */
const REPLAY_BUFFER_BYTES = 4 * 1024 * 1024;

/** Written into the log in place of output dropped by the replay cap. */
const REPLAY_DROPPED_MARKER = "[mpi-bash] earlier output dropped\n";

/** Every detached log opens with the command it runs, then this separator. */
const LOG_HEADER_PREFIX = "# Command: ";
const LOG_HEADER_END = "\n# ---\n";

function formatLogHeader(command: string): string {
  return `${LOG_HEADER_PREFIX}${command}${LOG_HEADER_END}`;
}

/**
 * Inverse of the log header, for text read from a log's first bytes. Quoting
 * those bytes back to the model must not pass the header off as output the
 * command produced. Text that does not begin with a header is returned as is.
 */
export function stripLogHeader(text: string): string {
  if (!text.startsWith(LOG_HEADER_PREFIX)) return text;
  const end = text.indexOf(LOG_HEADER_END);
  return end === -1 ? text : text.slice(end + LOG_HEADER_END.length);
}

/**
 * A prelude is a marked block another extension writes ahead of the command to
 * prepare the shell, such as the PATH wrappers mpi-command-router installs. The
 * start line may name its writer after the marker; the end line is exact.
 */
const PRELUDE_START_LINE = /^# mpi-prelude-start(?: .*)?$/;
const PRELUDE_END_LINE = "# mpi-prelude-end";

/**
 * Command text to report for a call, without a leading prelude. Only the widget,
 * the notices, the job list, and the log header use it; the shell runs the full
 * command.
 *
 * `commandPrefix` is Pi's shell prefix, which Pi prepends ahead of everything else.
 */
export function stripCommandPrelude(command: string, commandPrefix?: string): string {
  const prefix = commandPrefix ? `${commandPrefix}\n` : undefined;
  const body = prefix && command.startsWith(prefix) ? command.slice(prefix.length) : command;
  const lines = body.split("\n");
  if (!PRELUDE_START_LINE.test(lines[0]!)) return command;
  const end = lines.indexOf(PRELUDE_END_LINE, 1);
  if (end === -1) return command;
  const rest = lines.slice(end + 1);
  // A prelude that would leave no command behind is reported as given.
  return rest.every((line) => line.trim() === "") ? command : rest.join("\n");
}

/** Idle window after `exit` before stdio is considered drained (pi's grace). */
const EXIT_STDIO_GRACE_MS = 100;

/** Policy when detaching is off (headless/subagent sessions or `MPI_BASH_FOREGROUND_SECONDS=0`). */
export const BASH_BLOCKING_EXECUTION_POLICY = `Bash execution policy: the bash tool applies no default timeout when the timeout argument is omitted. Commands run in the foreground until they finish or reach an explicit timeout; on Unix timeout starts termination with SIGTERM, followed by SIGKILL after up to ${PROCESS_TREE_TERM_GRACE_MS / 1000} seconds for cleanup.`;

export const BASH_EXECUTION_POLICY = `Bash execution policy: the bash tool applies no default timeout when the timeout argument is omitted. An explicit timeout covers foreground and background execution; on Unix it starts termination with SIGTERM, followed by SIGKILL after up to ${PROCESS_TREE_TERM_GRACE_MS / 1000} seconds for cleanup. A command still running after a shorter foreground window is moved to the background instead of being killed: the tool result then reports its pid and a log file. Follow it with \`tail\`, stop it with \`kill\`. Its exit code is delivered to you automatically as a message that starts a new turn, so never wait with \`sleep\`, a poll loop, or \`tail -f\`: keep working on anything that does not depend on it, and end the turn only when nothing else can proceed.`;

export function formatBashExecutionPolicy(detachEnabled: boolean, idleTimeoutSeconds = 0): string {
  if (detachEnabled) return BASH_EXECUTION_POLICY;
  if (idleTimeoutSeconds <= 0) return BASH_BLOCKING_EXECUTION_POLICY;
  return `${BASH_BLOCKING_EXECUTION_POLICY} When timeout is omitted, a command that produces no stdout/stderr output for ${idleTimeoutSeconds} seconds is terminated as stalled; emit periodic progress or pass an explicit timeout if long silence is expected.`;
}

/**
 * Foreground window in seconds. `0` disables detaching, which restores pi's
 * plain behavior: block until the command ends or its timeout kills it.
 *
 * Throws on a malformed value instead of silently using the default.
 */
export function resolveForegroundSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MPI_BASH_FOREGROUND_SECONDS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_FOREGROUND_SECONDS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `MPI_BASH_FOREGROUND_SECONDS must be a non-negative number of seconds, got: ${raw}`,
    );
  }
  return value;
}

function formatDetachNotice(options: {
  seconds: number;
  pid: number | undefined;
  logPath: string;
  runningPids?: readonly number[];
}): string {
  return (
    `\n[mpi-bash] Still running after ${options.seconds}s - detached to the background (pid ${options.pid ?? "unknown"}).\n` +
    `Its complete output, including everything shown above, is being written to ${options.logPath}.\n` +
    `Follow it with \`tail -n 50 ${options.logPath}\`, stop it with \`kill -- -${options.pid ?? ""}\` (the whole process group).\n` +
    `Its exit code is delivered to you automatically as a message that starts a new turn; never wait for it with \`sleep\`, a poll loop, or \`tail -f\`. Work on something that does not depend on it; end the turn only when nothing else can proceed.\n` +
    (options.runningPids ? `${formatRunningJobs(options.runningPids)}\n` : "")
  );
}

/** Shared notification footer; PIDs belong to this session at send time. */
export function formatRunningJobs(pids: readonly number[]): string {
  const count = pids.length;
  const jobs = count === 1 ? "1 job" : `${count} jobs`;
  const list = count > 0 ? ` · PIDs: ${pids.join(", ")}` : "";
  return `Still running: ${jobs}${list} · at notification time`;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  // Zero-pad seconds so 1m3s and 1m13s stay the same width.
  return minutes > 0 ? `${minutes}m${String(total % 60).padStart(2, "0")}s` : `${total}s`;
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function xmlElement(name: string, value: string, attrs = ""): string {
  return `  <${name}${attrs ? ` ${attrs}` : ""}>${escapeXmlText(value)}</${name}>`;
}

export function formatCompletionNotice(
  run: {
    id: number;
    command: string;
    exitCode: number | null;
    timedOut: boolean;
    logPath: string;
    logError?: string;
    tail: string;
    tailTruncated: boolean;
    elapsedMs: number;
  },
  runningPids?: readonly number[],
): string {
  const elapsed = formatElapsed(run.elapsedMs);
  const outcome = run.timedOut ? "timeout" : run.exitCode === 0 ? "success" : "failure";
  const summary =
    outcome === "timeout"
      ? `Background job #${run.id} timed out after ${elapsed}.`
      : outcome === "success"
        ? `Background job #${run.id} succeeded after ${elapsed}.`
        : run.exitCode === null
          ? `Background job #${run.id} failed with an unknown exit code after ${elapsed}.`
          : `Background job #${run.id} failed with exit code ${run.exitCode} after ${elapsed}.`;
  const lines = [
    `<bash_completion job_id="${run.id}" outcome="${outcome}">`,
    xmlElement("summary", summary),
    xmlElement("command", run.command),
  ];
  if (run.exitCode !== null) lines.push(xmlElement("exit_code", String(run.exitCode)));
  lines.push(xmlElement("log_path", run.logPath));
  if (run.logError) lines.push(xmlElement("log_error", run.logError));
  lines.push(xmlElement("output", run.tail.trim(), `truncated="${run.tailTruncated}"`));
  lines.push(
    xmlElement(
      "logs_hint",
      run.logError
        ? `The complete log is unavailable because writing ${run.logPath} failed.`
        : `Read ${run.logPath} for the complete output.`,
    ),
  );
  if (runningPids) lines.push(xmlElement("running_jobs", formatRunningJobs(runningPids)));
  lines.push("</bash_completion>");
  return lines.join("\n");
}

/** Node's timer ceiling; pi rejects longer timeouts rather than truncating them. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMER_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);

/**
 * Silence window in seconds before a headless command with no explicit `timeout`
 * is terminated. `0` disables idle termination.
 *
 * Throws on a malformed value instead of silently using the default.
 */
export function resolveIdleTimeoutSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MPI_BASH_IDLE_TIMEOUT_SECONDS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_TIMEOUT_SECONDS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_SECONDS) {
    throw new Error(
      `MPI_BASH_IDLE_TIMEOUT_SECONDS must be a non-negative number of seconds up to ${MAX_TIMER_SECONDS}, got: ${raw}`,
    );
  }
  return value;
}

/** Decode the rolling output tail without splitting a leading UTF-8 codepoint. */
function formatIdleTimeoutTail(tail: Buffer, truncated: boolean): string {
  let start = 0;
  if (truncated) {
    // Skip UTF-8 continuation bytes (10xxxxxx) left behind by the byte slice.
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
  }
  const text = tail.subarray(start).toString("utf8").trimEnd();
  if (!text) return "";
  return truncated
    ? `[mpi-bash] earlier output truncated; showing last ${NOTICE_TAIL_BYTES} bytes\n${text}`
    : text;
}

/** Timeout validation mirroring pi's bash tool, which this execution replaces. */
function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
  }
  return timeoutMs;
}

/**
 * SIGKILL the child's process group, falling back to the child alone.
 *
 * Safe to call on a pid that is already gone. ESRCH is expected there and
 * swallowed.
 */
export function killTree(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH on the group (already gone, or never a group leader): try the pid.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ESRCH: the process is already dead.
    }
  }
}

/** Live execution owners; manual stop must not signal an already-reused pid. */
const stopHandlers = new Map<number, () => void>();
const terminatingChildren = new Set<number>();

/**
 * Stop a live owned command using its existing termination deadline.
 * Unknown or finished pids are ignored; repeated requests do not resend TERM.
 */
export function stopBashJob(pid: number): void {
  stopHandlers.get(pid)?.();
}

interface ProcessTreeTermination {
  settled: Promise<void>;
  /** Shell exit alone is insufficient: only an empty group cancels escalation. */
  finishIfGone(): void;
}

function signalProcess(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    // ESRCH means the target exited between observation and signalling.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Send TERM once, retaining ownership until the group is gone or KILL is sent. */
function terminateProcessTree(pid: number): ProcessTreeTermination {
  if (process.platform === "win32") {
    // Windows has no POSIX process groups or catchable TERM; retain its stop path.
    killTree(pid);
    return { settled: Promise.resolve(), finishIfGone() {} };
  }

  const completion = Promise.withResolvers<void>();
  let target = -pid;
  if (!signalProcess(target, "SIGTERM")) {
    target = pid;
    if (!signalProcess(target, "SIGTERM")) {
      return { settled: Promise.resolve(), finishIfGone() {} };
    }
  }
  terminatingChildren.add(pid);
  let finished = false;
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    terminatingChildren.delete(pid);
    if (error) completion.reject(error);
    else completion.resolve();
  };
  // Keep this timer referenced: host idleness must not strand surviving children.
  const timer = setTimeout(() => {
    try {
      signalProcess(target, "SIGKILL");
      finish();
    } catch (error) {
      finish(error);
    }
  }, PROCESS_TREE_TERM_GRACE_MS);

  return {
    settled: completion.promise,
    finishIfGone() {
      if (finished) return;
      try {
        if (!signalProcess(target, 0)) finish();
      } catch (error) {
        finish(error);
      }
    },
  };
}

/**
 * Resolve when the child has exited and its stdio has fallen idle.
 *
 * A detached descendant can hold the pipes open past `exit`, so resolving on
 * `exit` alone truncates late output while waiting for `close` alone can hang.
 * The grace timer is re-armed by every chunk, mirroring pi's own bash wait.
 * During termination, keep pipes readable through process-group cleanup and
 * drain once more afterward before closing them or publishing completion.
 */
function waitForExit(
  child: ChildProcess,
  getTermination: () => ProcessTreeTermination | undefined,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exitCode: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waitingForTermination = false;
    let terminationSettled = false;

    const closeStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const finalize = (code: number | null) => {
      if (settled) return;
      const termination = getTermination();
      termination?.finishIfGone();
      if (termination && !terminationSettled) {
        if (waitingForTermination) return;
        waitingForTermination = true;
        if (timer) clearTimeout(timer);
        // A parent can exit before its children's traps. Keep their pipes open,
        // then allow one final idle drain after group termination settles.
        void termination.settled.then(
          () => {
            terminationSettled = true;
            arm();
          },
          (error: unknown) => {
            settled = true;
            closeStreams();
            reject(error);
          },
        );
        return;
      }
      settled = true;
      if (timer) clearTimeout(timer);
      closeStreams();
      resolve(code);
    };
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };

    child.stdout?.on("data", () => {
      if (!settled && exitCode !== null) arm();
    });
    child.stderr?.on("data", () => {
      if (!settled && exitCode !== null) arm();
    });
    child.once("exit", (code) => {
      exitCode = code;
      arm();
    });
    child.once("close", (code) => finalize(code));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    });
  });
}

/** Serial number for log file names, unique within this process. */
let logSequence = 0;
function nextLogSequence(): number {
  logSequence += 1;
  return logSequence;
}

/** Log files older than this are removed when a session starts. */
const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Delete background logs left by earlier runs. Detached logs are kept on
 * purpose, so nothing else ever removes them; without this they accumulate in
 * the temp directory for as long as the machine lives.
 *
 * Best effort: a log that cannot be read or removed is skipped.
 */
export async function pruneOldLogs(
  now = Date.now(),
  dir = os.tmpdir(),
  retentionMs = LOG_RETENTION_MS,
): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    // Unreadable temp directory: nothing to prune, and bash still works.
    return 0;
  }
  for (const entry of entries) {
    if (!/^mpi-bash-.*\.log$/.test(entry)) continue;
    const file = path.join(dir, entry);
    try {
      const stats = await fs.promises.stat(file);
      if (now - stats.mtimeMs < retentionMs) continue;
      await fs.promises.rm(file, { force: true });
      removed += 1;
    } catch {
      // Raced with another instance, or not ours to delete; leave it alone.
    }
  }
  return removed;
}

/** Foreground children, killed if the host exits while they are still running. */
const foregroundChildren = new Set<number>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const pid of new Set([...foregroundChildren, ...terminatingChildren])) killTree(pid);
  });
}

export interface DetachedRun {
  /** Matches the `id` reported by `onDetached`; the child pid. */
  id: number;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  logPath: string;
  /** Set when the background log could not be written; reported to the model. */
  logError?: string;
  tail: string;
  /** True when output exceeded the completion notice tail limit. */
  tailTruncated: boolean;
  /** Total output lines, including a last line that has no trailing newline. */
  lineCount: number;
  startedAt: number;
  elapsedMs: number;
}

export interface DetachedStart {
  id: number;
  command: string;
  startedAt: number;
  logPath: string;
}

/**
 * Bash execution that hands long commands to the background.
 *
 * Contract with pi's bash tool (`BashOperations`): stream output through
 * `onData`, throw `aborted` when the abort signal fires, throw `timeout:<secs>`
 * when the command is killed by its timeout, otherwise resolve with the exit
 * code. Detaching resolves with exit code 0 after appending a handle notice, so
 * the turn continues while the command keeps running. onDetachedProcessExit
 * runs after exit/stdio drain, before log flush; onDetachedExit runs only after
 * the log finishes or fails. elapsedMs excludes log flush time.
 */
export function createDetachingBashOperations(options: {
  shellPath: string | undefined;
  foregroundSeconds: number;
  /** Terminate blocking commands after this many silent seconds when `timeout` is omitted. `0` disables. */
  idleTimeoutSeconds?: number;
  /** Pi's shell command prefix; dropped together with a prelude it precedes. */
  commandPrefix?: string;
  onDetached?: (start: DetachedStart) => void;
  /** Called after onDetached, immediately before writing the detach notice. */
  getRunningPids?: () => readonly number[];
  onDetachedProcessExit?: (run: DetachedRun) => void;
  onDetachedExit: (run: DetachedRun) => void;
}): BashOperations {
  installExitHook();
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const timeoutMs = resolveTimeoutMs(timeout);
      if (signal?.aborted) throw new Error("aborted");
      try {
        await fs.promises.access(cwd, fs.constants.F_OK);
      } catch {
        // ENOENT/EACCES: pi reports the directory, not the raw spawn failure.
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }
      // Elapsed time is reported from here, not from the detach point, so the
      // widget shows the command's real age instead of hiding the foreground
      // window (60s by default).
      const startedAt = Date.now();
      // Reported text only: the shell still receives the prepared command.
      const displayCommand = stripCommandPrelude(command, options.commandPrefix);
      const shellConfig = getShellConfig(options.shellPath);
      const commandFromStdin = shellConfig.commandTransport === "stdin";
      const child = spawn(
        shellConfig.shell,
        commandFromStdin ? shellConfig.args : [...shellConfig.args, command],
        {
          cwd,
          detached: process.platform !== "win32",
          env,
          stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      if (commandFromStdin) {
        child.stdin?.on("error", () => {
          // EPIPE: the shell exited before consuming the command.
        });
        child.stdin?.end(command);
      }
      if (child.pid) foregroundChildren.add(child.pid);

      let detached = false;
      let timedOut = false;
      let idleTimedOut = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let logError: string | undefined;
      let tail = Buffer.alloc(0);
      let tailTruncated = false;
      let lineCount = 0;
      let danglingLine = false;
      // Held in memory until the command detaches, then flushed to the log so
      // the file is still the complete record. A command that finishes in the
      // foreground never touches the disk: its output is in the tool result.
      let buffered: Buffer[] | undefined = [];
      let bufferedBytes = 0;
      let bufferedDropped = false;
      let logStream: fs.WriteStream | undefined;

      const stopping = Promise.withResolvers<"stopping">();
      const stopFailure = Promise.withResolvers<never>();
      let termination: ProcessTreeTermination | undefined;
      const stop = () => {
        if (!child.pid || termination) return;
        // Signal failures belong to the tool result, never an uncaught timer or
        // AbortSignal callback. Observe escalation failures before shell exit.
        try {
          termination = terminateProcessTree(child.pid);
        } catch (error) {
          stopFailure.reject(error);
          return;
        }
        void termination.settled.catch(stopFailure.reject);
        stopping.resolve("stopping");
      };
      if (child.pid) stopHandlers.set(child.pid, stop);
      const onAbort = stop;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const idleTimeoutSeconds = options.idleTimeoutSeconds ?? 0;
      // Only guard commands with no explicit wall-clock `timeout` and no detach handover.
      const idleTimeoutMs =
        timeoutMs === undefined && options.foregroundSeconds <= 0 && idleTimeoutSeconds > 0
          ? idleTimeoutSeconds * 1000
          : undefined;
      const resetIdleTimer = () => {
        if (idleTimeoutMs === undefined || idleTimedOut || termination || detached) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          stop();
        }, idleTimeoutMs);
      };

      const handleChunk = (data: Buffer) => {
        if (buffered) {
          buffered.push(data);
          bufferedBytes += data.length;
          while (bufferedBytes > REPLAY_BUFFER_BYTES && buffered.length > 1) {
            bufferedBytes -= buffered.shift()?.length ?? 0;
            bufferedDropped = true;
          }
        }
        logStream?.write(data);
        const nextTail = Buffer.concat([tail, data]);
        tailTruncated ||= nextTail.length > NOTICE_TAIL_BYTES;
        tail = nextTail.subarray(-NOTICE_TAIL_BYTES);
        for (const byte of data) {
          if (byte === 0x0a) {
            lineCount++;
            danglingLine = false;
          } else {
            danglingLine = true;
          }
        }
        if (data.length > 0) resetIdleTimer();
        // Past detach the tool result is finalized, so it stops receiving output.
        if (!detached) onData(data);
      };
      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk);

      const timeoutTimer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              stop();
            }, timeoutMs);
      resetIdleTimer();

      const exited = Promise.race([
        waitForExit(child, () => termination),
        stopFailure.promise,
      ]).finally(() => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (child.pid) {
          foregroundChildren.delete(child.pid);
          stopHandlers.delete(child.pid);
        }
      });

      const exitedTagged = exited.then(() => "exited" as const);
      let detachTimer: ReturnType<typeof setTimeout> | undefined;
      let outcome: "exited" | "detach" | "stopping";
      try {
        outcome =
          options.foregroundSeconds > 0
            ? await Promise.race([
                exitedTagged,
                stopping.promise,
                new Promise<"detach">((resolve) => {
                  detachTimer = setTimeout(
                    () => resolve("detach"),
                    options.foregroundSeconds * 1000,
                  );
                }),
              ])
            : await exitedTagged;
      } finally {
        // A wait that rejects (stdio failure) must not strand the window timer.
        if (detachTimer) clearTimeout(detachTimer);
      }

      if (outcome !== "detach") {
        const exitCode = await exited;
        buffered = undefined;
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        if (idleTimedOut) {
          const outputTail = formatIdleTimeoutTail(tail, tailTruncated);
          const reason = `Command terminated after ${idleTimeoutSeconds}s with no stdout/stderr output (idle timeout). Pass an explicit timeout or emit periodic progress if long silence is expected.`;
          throw new Error(outputTail ? `${outputTail}\n\n${reason}` : reason);
        }
        return { exitCode };
      }
      detached = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }

      // The name carries a sequence number: pids are reused, and a new command
      // must never truncate a finished run's log that `/bash-jobs` still lists.
      const logPath = path.join(
        os.tmpdir(),
        `mpi-bash-${child.pid ?? "nopid"}-${nextLogSequence()}.log`,
      );
      try {
        // Written synchronously: the detach notice hands out this path, and a
        // reader opening it immediately must not race the stream's async open.
        const header = Buffer.from(formatLogHeader(displayCommand));
        const replay = Buffer.concat(buffered ?? []);
        const body = bufferedDropped
          ? Buffer.concat([Buffer.from(REPLAY_DROPPED_MARKER), replay])
          : replay;
        fs.writeFileSync(logPath, Buffer.concat([header, body]));
        logStream = fs.createWriteStream(logPath, { flags: "a" });
        // An unhandled stream error would take down the host process; an
        // unwritable tmpdir must only cost the log, and it is reported in the
        // completion notice rather than swallowed.
        logStream.on("error", (error) => {
          logError = error.message;
          logStream = undefined;
        });
      } catch (error) {
        // Unwritable temp directory: the command keeps running without a log.
        logError = (error as Error).message;
      }
      buffered = undefined;

      if (child.pid) foregroundChildren.delete(child.pid);
      // Aborting the turn must not kill a command that already left the foreground.
      if (signal) signal.removeEventListener("abort", onAbort);
      child.unref();
      const runId = child.pid ?? Date.now();
      // Register first so the snapshot includes the newly detached command.
      options.onDetached?.({ id: runId, command: displayCommand, startedAt, logPath });
      onData(
        Buffer.from(
          formatDetachNotice({
            seconds: options.foregroundSeconds,
            pid: child.pid,
            logPath,
            runningPids: options.getRunningPids?.(),
          }),
        ),
      );

      const reportExit = async (exitCode: number | null) => {
        const run: DetachedRun = {
          id: runId,
          command: displayCommand,
          exitCode,
          timedOut,
          logPath,
          logError,
          tail: tail.toString("utf8"),
          tailTruncated,
          lineCount: lineCount + (danglingLine ? 1 : 0),
          startedAt,
          elapsedMs: Date.now() - startedAt,
        };
        // The pid may be reused while log writes are still pending.
        options.onDetachedProcessExit?.(run);
        const stream = logStream;
        if (stream) {
          const flushed = finished(stream, { cleanup: true });
          stream.end();
          try {
            await flushed;
          } catch (error) {
            // Include stream errors in the completion notice.
            logError = (error as Error).message;
          }
        }
        options.onDetachedExit({ ...run, logError });
      };
      // Both settlements must report: a rejected wait (stdio failure after
      // detach) still ends the run, and dropping it would strand the status
      // entry and the notice.
      exited.then(reportExit, () => reportExit(null));

      return { exitCode: 0 };
    },
  };
}
