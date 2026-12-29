import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { KillResult, ProcessInfo } from "../../src/types.js";
import {
  CHANNELS,
  type CommandClearPayload,
  type CommandKillPayload,
  type CommandPinPayload,
  type CommandPinResult,
  type CommandStartPayload,
  type CommandStartResult,
  type ProcessProtocolConfig,
  type RequestCombinedOutputPayload,
  type RequestConfigPayload,
  type RequestGetPayload,
  type RequestListPayload,
} from "../shared/protocol/index.js";

export type ProcessLogLine = { type: "stdout" | "stderr"; text: string };

/** Processes started through this channel also appear in the `process` tool. */
export function requestStart(
  events: EventBus,
  options: { name: string; command: string; cwd?: string },
): Promise<CommandStartResult> {
  return new Promise((resolve) => {
    const payload: CommandStartPayload = {
      name: options.name,
      command: options.command,
      cwd: options.cwd,
      reply: (result) => resolve(result),
    };
    events.emit(CHANNELS.COMMAND_START, payload);
  });
}

export function requestProcessList(events: EventBus): ProcessInfo[] {
  let processes: ProcessInfo[] = [];
  const payload: RequestListPayload = {
    reply: (result) => {
      processes = result;
    },
  };
  events.emit(CHANNELS.REQUEST_LIST, payload);
  return processes;
}

export function requestProcess(events: EventBus, id: string): ProcessInfo | null {
  let process: ProcessInfo | null = null;
  const payload: RequestGetPayload = {
    id,
    reply: (result) => {
      process = result;
    },
  };
  events.emit(CHANNELS.REQUEST_GET, payload);
  return process;
}

export function requestConfig(events: EventBus): ProcessProtocolConfig {
  let config: ProcessProtocolConfig | null = null;
  const payload: RequestConfigPayload = {
    reply: (result) => {
      config = result;
    },
  };
  events.emit(CHANNELS.REQUEST_CONFIG, payload);
  if (!config) {
    throw new Error("processes core extension did not reply to config request");
  }
  return config;
}

export function requestCombinedOutput(
  events: EventBus,
  id: string,
  tailLines?: number,
): ProcessLogLine[] {
  let lines: ProcessLogLine[] | null = null;
  const payload: RequestCombinedOutputPayload = {
    id,
    tailLines,
    reply: (result) => {
      lines = result;
    },
  };
  events.emit(CHANNELS.REQUEST_COMBINED_OUTPUT, payload);
  return lines ?? [];
}

// The kill handler replies asynchronously. Allow time for log finalization after the signal timeout.
export function requestKill(
  events: EventBus,
  id: string,
  options?: { signal?: NodeJS.Signals; timeoutMs?: number },
): Promise<KillResult> {
  return new Promise((resolve) => {
    let settled = false;
    const killTimeoutMs = options?.timeoutMs ?? 3000;
    const payload: CommandKillPayload = {
      id,
      signal: options?.signal,
      timeoutMs: killTimeoutMs,
      reply: (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(killTimeoutResult(id));
    }, killTimeoutMs + 2000);
    timer.unref?.();
    events.emit(CHANNELS.COMMAND_KILL, payload);
  });
}

function killTimeoutResult(id: string): KillResult {
  return {
    ok: false,
    reason: "error",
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
      errorMessage: "No kill handler replied",
    },
  };
}

export function requestClear(events: EventBus): number {
  let cleared = 0;
  const payload: CommandClearPayload = {
    reply: (value) => {
      cleared = value;
    },
  };
  events.emit(CHANNELS.COMMAND_CLEAR, payload);
  return cleared;
}

/** A missing dock resolves to an error result after `timeoutMs`. */
export function requestPin(
  events: EventBus,
  id: string | null,
  timeoutMs = 200,
): Promise<CommandPinResult> {
  return new Promise((resolve) => {
    let settled = false;
    const payload: CommandPinPayload = {
      id,
      reply: (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: "Dock extension is not available" });
    }, timeoutMs);
    timer.unref?.();
    events.emit(CHANNELS.COMMAND_PIN, payload);
  });
}
