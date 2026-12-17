import type { ExtensionAPI, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { CycleDetection } from "./cycle-detection.js";
import {
  DEFAULT_STUCK_GUARD_CONFIG,
  type DoomLoopConfig,
  type StuckGuardConfigLoad,
} from "./config.js";

const REPEAT_THRESHOLD = 3;
const STOP_AFTER_BLOCKS = 3;

/** Canonicalize JSON object keys recursively, preserving array order and literal strings. */
function canonicalizeArgs(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalizeArgs).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalizeArgs(record[key])}`);
  return `{${entries.join(",")}}`;
}

/**
 * Protect tool calls across user turns within a session. Cyclic calls only warn;
 * 3 consecutive identical-call vetoes request batch termination.
 * Session changes and action changes reset all counters.
 * Invalid configuration blocks calls until the next successful reload.
 */
export function wireDoomLoop(pi: ExtensionAPI): (loaded: StuckGuardConfigLoad) => void {
  let config: DoomLoopConfig = DEFAULT_STUCK_GUARD_CONFIG.doomLoop;
  let configError: string | undefined;
  let lastTool: string | undefined;
  let lastInput: string | undefined;
  let identicalCount = 0;
  let blockedCount = 0;
  const cycles = new CycleDetection();

  function reset(): void {
    lastTool = undefined;
    lastInput = undefined;
    identicalCount = 0;
    blockedCount = 0;
    cycles.reset();
  }

  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("input", (event) => {
    if (event.source !== "extension") cycles.reset();
  });

  pi.on("tool_call", async (event, ctx) => {
    if (configError !== undefined) {
      return {
        block: true,
        reason: `stuck-guard: config invalid, tool calls blocked: ${configError}`,
      };
    }
    const effect = config;
    if (effect.action === "allow") return undefined;

    const input = canonicalizeArgs(event.input);
    if (event.toolName !== lastTool) {
      lastInput = undefined;
    }
    identicalCount = input === lastInput ? identicalCount + 1 : 1;
    lastTool = event.toolName;
    lastInput = input;

    const cycle = cycles.record(event.toolName, input);
    if (cycle) {
      pi.sendMessage(
        {
          customType: "stuck-guard-cycle-loop",
          content:
            `stuck-guard: repeating tool-call cycle (${cycle.count} repetitions, period ${cycle.period}): ` +
            `${cycle.tools.join(" -> ")}. Reuse existing evidence or change strategy if this sequence is not making progress. ` +
            "This is an advisory reminder; calls remain allowed.",
          display: true,
        },
        { triggerTurn: false, deliverAs: "steer" },
      );
    }

    if (identicalCount < REPEAT_THRESHOLD) {
      blockedCount = 0;
      return undefined;
    }
    const reason = `stuck-guard: doom_loop - ${event.toolName} repeated with identical input (${identicalCount} consecutive calls)`;

    // Allow-once does not erase repetition history; only actual vetoes advance the stop counter.
    let denial: string | undefined;
    if (effect.action === "deny") {
      denial = `${reason}${effect.message === undefined ? "" : `\n${effect.message}`}`;
    } else if (!ctx.hasUI) {
      denial = `${reason}; approval required but no interactive UI is available`;
    } else {
      ctx.ui.setWorkingMessage("waiting for doom-loop approval");
      let choice: string | undefined;
      try {
        choice = await ctx.ui.select(reason, ["Allow once", "Reject"], { signal: ctx.signal });
      } catch (error) {
        denial = `${reason}; approval dialog failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        ctx.ui.setWorkingMessage();
      }
      if (choice !== "Allow once") denial ??= `${reason}; rejected by user`;
    }

    if (denial === undefined) {
      blockedCount = 0;
      return undefined;
    }

    blockedCount++;
    const terminate = blockedCount >= STOP_AFTER_BLOCKS;
    const blockReason = terminate
      ? `${denial}\nstuck-guard: run stopped after ${blockedCount} consecutive blocked calls; change strategy before retrying.`
      : denial;
    const result: ToolCallEventResult = {
      block: true,
      reason: blockReason,
      ...(terminate ? { terminate: true } : {}),
    };
    if (terminate && ctx.hasUI) ctx.ui.notify(blockReason, "warning");
    return result;
  });

  return (loaded) => {
    if (!loaded.ok) {
      configError = loaded.error;
      reset();
      return;
    }
    configError = undefined;
    const next = loaded.config.doomLoop;
    if (config.action !== next.action) reset();
    config = next;
  };
}
