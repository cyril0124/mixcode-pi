import type { Writable } from "node:stream";

import type { ProcessEndReason, ProcessInfo, ProcessSignalInfo, ProcessStatus } from "../types.js";

export interface ProcessLogPaths {
  stdoutFile: string;
  stderrFile: string;
  combinedFile: string;
}

interface ProcessPublicState {
  id: string;
  name: string;
  pid: number;
  command: string;
  cwd: string;
  startTime: number;
  endTime: number | null;
  status: ProcessStatus;
  exitCode: number | null;
  success: boolean | null;
  stdoutFile: string;
  stderrFile: string;
  endReason: ProcessEndReason | null;
  signal: ProcessSignalInfo | null;
  errorMessage: string | null;
}

interface ProcessRuntimeState {
  stdin: Writable | null;
  stdinClosed: boolean;
  descendantSignal: NodeJS.Signals | null;
  childClose: { code: number | null; signal: NodeJS.Signals | null } | null;
  groupGone: boolean;
  completionSequence: number | null;
}

// Only the per-stream paths belong in ProcessInfo.
interface ProcessLogState {
  combinedFile: string;
}

// A logical line can span multiple stream chunks.
interface ProcessLineBufferState {
  stdoutPendingLine: Buffer;
  stderrPendingLine: Buffer;
  /** The line head was emitted; discard the tail through the next newline. */
  stdoutLineOverflowed: boolean;
  /** The line head was emitted; discard the tail through the next newline. */
  stderrLineOverflowed: boolean;
}

// Lines awaiting the next process_output_changed event.
interface ProcessOutputEventBufferState {
  appendedLines: Array<{ type: "stdout" | "stderr"; text: string }>;
}

export interface ManagedProcessRecord
  extends ProcessPublicState,
    ProcessRuntimeState,
    ProcessLogState,
    ProcessLineBufferState,
    ProcessOutputEventBufferState {}

// Copy fields explicitly so new runtime handles never leak into public snapshots.
export function formatProcess(record: ManagedProcessRecord): ProcessInfo {
  return {
    id: record.id,
    name: record.name,
    pid: record.pid,
    command: record.command,
    cwd: record.cwd,
    startTime: record.startTime,
    endTime: record.endTime,
    status: record.status,
    exitCode: record.exitCode,
    success: record.success,
    stdoutFile: record.stdoutFile,
    stderrFile: record.stderrFile,
    endReason: record.endReason,
    signal: record.signal,
    errorMessage: record.errorMessage,
  };
}
