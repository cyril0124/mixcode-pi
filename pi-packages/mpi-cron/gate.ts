/**
 * mpi-cron: Smart Gate pre-flight shell probe.
 *
 * Runs a lightweight shell command at fire time using Node built-ins only so
 * pure Pi and MixCode behave identically. Polling jobs skip waking the LLM
 * (zero tokens, zero chat noise) until the probe condition is met.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { GateWhen, JobGate } from "./types.js";

export const DEFAULT_GATE_TIMEOUT_MS = 10_000;
export const MIN_GATE_TIMEOUT_MS = 100;
export const MAX_GATE_TIMEOUT_MS = 60_000;
/** Cap in-memory capture per stream so a noisy command cannot OOM the host. */
export const MAX_GATE_CAPTURE_BYTES = 64 * 1024;
/** Cap probe output appended to a delivered prompt so context stays bounded. */
export const MAX_GATE_INJECT_CHARS = 4_000;

export const GATE_WHEN_VALUES: readonly GateWhen[] = ["exit_zero", "exit_nonzero", "changed"];

export interface GateProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

export interface GateOutcome {
  decision: "open" | "closed" | "error";
  exitCode: number | null;
  output: string;
  hash?: string;
  reason: string;
}

export interface GateContext {
  cwd: string;
  previousHash?: string;
}

export type GateRunner = (gate: JobGate, context: GateContext) => Promise<GateOutcome>;

export function resolveGateWhen(gate: JobGate): GateWhen {
  return gate.when ?? "exit_zero";
}

export function resolveGateTimeoutMs(gate: JobGate): number {
  const raw = gate.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  return Math.min(MAX_GATE_TIMEOUT_MS, Math.max(MIN_GATE_TIMEOUT_MS, Math.trunc(raw)));
}

export function hashGateProbe(exitCode: number | null, stdout: string, stderr: string): string {
  return createHash("sha256")
    .update(`${exitCode ?? "null"}\0${stdout.trim()}\0${stderr.trim()}`)
    .digest("hex");
}

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.trim();
  const err = stderr.trim();
  if (out && err) return `${out}\n${err}`;
  return out || err;
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

/** Execute one shell probe in `cwd` with bounded output capture and hard timeout. */
export function runShellProbe(
  cmd: string,
  cwd: string,
  timeoutMs: number,
): Promise<GateProbeResult> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? "cmd.exe" : "/bin/sh";
    const args = isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd];

    const child = spawn(shell, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (result: GateProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(softTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve(result);
    };

    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const softTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, "SIGTERM");
      hardTimer = setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL");
      }, 1_000);
      hardTimer.unref?.();
    }, timeoutMs);
    softTimer.unref?.();

    const collect = (target: Buffer[], chunk: Buffer, current: number): number => {
      if (current >= MAX_GATE_CAPTURE_BYTES) return current;
      const room = MAX_GATE_CAPTURE_BYTES - current;
      target.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      return current + Math.min(chunk.length, room);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = collect(stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = collect(stderrChunks, chunk, stderrBytes);
    });

    child.on("error", (error) => {
      finish({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        spawnError: error.message,
      });
    });

    child.on("close", (code) => {
      finish({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

/** Decide whether a probe opens the gate, skips silently, or reports a gate error. */
export function decideGate(
  gate: JobGate,
  probe: GateProbeResult,
  previousHash?: string,
): GateOutcome {
  const when = resolveGateWhen(gate);
  const output = combineOutput(probe.stdout, probe.stderr);

  if (probe.spawnError) {
    return {
      decision: "error",
      exitCode: probe.exitCode,
      output,
      reason: `gate spawn failed: ${probe.spawnError}`,
    };
  }
  if (probe.timedOut) {
    return {
      decision: "error",
      exitCode: probe.exitCode,
      output,
      reason: `gate timed out after ${resolveGateTimeoutMs(gate)}ms`,
    };
  }

  switch (when) {
    case "exit_zero":
      return probe.exitCode === 0
        ? { decision: "open", exitCode: probe.exitCode, output, reason: "gate exited 0" }
        : {
            decision: "closed",
            exitCode: probe.exitCode,
            output,
            reason: `gate exited ${probe.exitCode ?? "signal"} (expected 0)`,
          };

    case "exit_nonzero":
      return probe.exitCode !== 0
        ? {
            decision: "open",
            exitCode: probe.exitCode,
            output,
            reason: `gate exited ${probe.exitCode ?? "signal"}`,
          }
        : {
            decision: "closed",
            exitCode: probe.exitCode,
            output,
            reason: "gate exited 0 (expected non-zero)",
          };

    case "changed": {
      const hash = hashGateProbe(probe.exitCode, probe.stdout, probe.stderr);
      if (previousHash === undefined) {
        return {
          decision: "closed",
          exitCode: probe.exitCode,
          output,
          hash,
          reason: "gate baseline recorded",
        };
      }
      if (hash === previousHash) {
        return {
          decision: "closed",
          exitCode: probe.exitCode,
          output,
          hash,
          reason: "gate output unchanged",
        };
      }
      return {
        decision: "open",
        exitCode: probe.exitCode,
        output,
        hash,
        reason: "gate output changed",
      };
    }
  }
}

/** Default production GateRunner: runs the shell probe and evaluates the condition. */
export async function evaluateGate(gate: JobGate, context: GateContext): Promise<GateOutcome> {
  const probe = await runShellProbe(gate.cmd, context.cwd, resolveGateTimeoutMs(gate));
  return decideGate(gate, probe, context.previousHash);
}

/**
 * Append bounded probe output after the job prompt so leading `/command` or
 * `$skill` template triggers keep expanding normally.
 */
export function formatGatedPrompt(prompt: string, gate: JobGate, outcome: GateOutcome): string {
  if (gate.injectOutput === false) return prompt;
  const trimmed = outcome.output.trim();
  if (!trimmed) return prompt;
  const clipped =
    trimmed.length > MAX_GATE_INJECT_CHARS
      ? `${trimmed.slice(0, MAX_GATE_INJECT_CHARS)}\n… (truncated)`
      : trimmed;
  const exitLabel = outcome.exitCode === null ? "signal" : String(outcome.exitCode);
  return `${prompt}\n\n[cron gate output | cmd: ${gate.cmd} | exit: ${exitLabel}]\n${clipped}`;
}
