import { randomUUID } from "node:crypto";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const IDLE_MS = 5 * 60_000;
const MAX_WARNINGS = 3;
const SUBAGENT_SESSION = /^[^#\s]+#[0-9A-Za-z]{8}$/;

const managerKey = Symbol.for("pi-subagents:manager");

type Manager = {
  getRecord(id: string): { id: string; session?: AgentSession; outputFile?: string } | undefined;
};

function diagnostics(id: string): string {
  const fallback = "No live tool details. Check the output file from the original Agent result.";
  try {
    const manager = (globalThis as typeof globalThis & { [managerKey]?: Manager })[managerKey];
    const record = manager?.getRecord(id);
    if (record?.id !== id) return fallback;
    const lines: string[] = [];
    const returned = new Set<string>();
    const recent: string[] = [];
    let sawAssistant = false;
    const messages = record.session?.messages ?? [];
    for (const message of messages.slice(-32).reverse()) {
      if (message.role === "toolResult") {
        returned.add(message.toolCallId);
        if (recent.length < 3) {
          recent.push(message.toolName + (message.isError ? " (error)" : ""));
        }
      }
      if (message.role !== "assistant" || sawAssistant) continue;
      sawAssistant = true;
      for (const block of message.content) {
        if (block.type !== "toolCall" || returned.has(block.id)) continue;
        const command = block.arguments?.command;
        const executable =
          block.name === "bash" && typeof command === "string"
            ? /^\s*(make|ninja|cargo|bun|npm|pytest|git|rg|sleep|tail|python3?)\b(?=\s|$)/.exec(
                command,
              )?.[1]
            : undefined;
        lines.push(
          "Requested, no recorded result: " + block.name + (executable ? " / " + executable : ""),
        );
        if (lines.length === 3) break;
      }
      if (recent.length === 3) break;
    }
    if (recent.length) lines.push("Recent results (newest first): " + recent.join(", "));
    if (record.outputFile)
      lines.push("Transcript (not live stdout): " + JSON.stringify(record.outputFile));
    return lines.join("\n") || fallback;
  } catch {
    return fallback;
  }
}

interface AgentInfo {
  id: string;
  type?: string;
  description?: string;
  status?: string;
  isBackground?: boolean;
  parentAgentId?: string;
  workflowId?: string;
}

interface Watch {
  agent: AgentInfo;
  startedAt: number;
  lastActivity: number;
  warnings: number;
  timer?: ReturnType<typeof setTimeout>;
}

function requestStop(pi: ExtensionAPI, agentId: string, signal?: AbortSignal) {
  return new Promise<boolean>((resolve, reject) => {
    const requestId = randomUUID();
    const unsubscribe = pi.events.on(`subagents:rpc:stop:reply:${requestId}`, (data) => {
      cleanup();
      const reply = data as { success?: boolean; error?: string; data?: { settled?: boolean } };
      if (!reply?.success) reject(new Error(reply?.error ?? "Stop request failed"));
      else resolve(reply.data?.settled === true);
    });
    function cleanup() {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", abort);
    }
    function abort() {
      cleanup();
      reject(new Error("Stop request cancelled"));
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Stop request timed out; termination is unconfirmed"));
    }, 10_000);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    pi.events.emit("subagents:rpc:stop", { requestId, agentId });
  });
}

export default function subagentWatchdog(pi: ExtensionAPI) {
  const queued = new Map<string, AgentInfo>();
  const running = new Map<string, Watch>();
  let enabled = false;
  let ready = false;
  let registered = false;

  function forget(id: string) {
    queued.delete(id);
    clearTimeout(running.get(id)?.timer);
    running.delete(id);
  }

  function reset() {
    enabled = false;
    queued.clear();
    for (const id of running.keys()) forget(id);
  }

  function arm(watch: Watch) {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(
      () => {
        const { id, type, description } = watch.agent;
        if (running.get(id) !== watch) return;
        const now = Date.now();
        const idle = Math.floor((now - watch.lastActivity) / 60_000);
        const total = Math.floor((now - watch.startedAt) / 60_000);
        watch.warnings++;
        if (watch.warnings < MAX_WARNINGS) arm(watch);
        pi.sendMessage(
          {
            customType: "subagent-watchdog",
            display: true,
            content:
              `Background agent ${id} (${type ?? "agent"}: ${description ?? ""}) has had no activity events for ${idle}m (running ${total}m, alert ${watch.warnings}/${MAX_WARNINGS}).\n` +
              diagnostics(id) +
              "\n" +
              `Silence alone does not prove a stall. Check progress before steering or stopping.`,
          },
          { deliverAs: "steer", triggerTurn: true },
        );
      },
      IDLE_MS * 2 ** watch.warnings,
    );
    watch.timer.unref();
  }

  function start(agent: AgentInfo) {
    if (running.has(agent.id)) return;
    queued.delete(agent.id);
    const now = Date.now();
    const watch = { agent, startedAt: now, lastActivity: now, warnings: 0 };
    running.set(agent.id, watch);
    arm(watch);
  }

  function registerStop() {
    if (!enabled || !ready || registered) return;
    registered = true;
    pi.registerTool({
      name: "stop_subagent",
      label: "Stop Subagent",
      description:
        "Request cancellation of a background subagent by ID. Inspect progress first; an idle alert alone does not prove a stall.",
      parameters: Type.Object({ agent_id: Type.String({ minLength: 1 }) }),
      async execute(_callId, { agent_id: id }, signal) {
        if (!enabled) throw new Error("Subagent stop is unavailable in this session");
        const watch = running.get(id);
        const settled = await requestStop(pi, id, signal);
        if (settled && watch && running.get(id) === watch) forget(id);
        const text = settled
          ? `Stopped subagent ${id}.`
          : `Stop requested for ${id}; still settling. Confirm termination before replacing its work.`;
        return { content: [{ type: "text", text }], details: { settled } };
      },
    });
  }

  pi.on("session_start", (_event, ctx) => {
    reset();
    enabled = !SUBAGENT_SESSION.test(ctx.sessionManager.getSessionName() ?? "");
    registerStop();
  });
  pi.events.on("subagents:ready", () => {
    ready = true;
    registerStop();
  });
  pi.events.on("subagents:created", (data) => {
    const agent = data as AgentInfo;
    if (
      !enabled ||
      !agent?.id ||
      agent.isBackground !== true ||
      agent.parentAgentId ||
      agent.workflowId
    )
      return;
    if (agent.status === "running") start(agent);
    else if (agent.status === "queued") queued.set(agent.id, agent);
  });
  pi.events.on("subagents:started", (data) => {
    const agent = queued.get((data as AgentInfo)?.id);
    if (agent) start(agent);
  });
  for (const event of ["usage", "compacted", "steered"]) {
    pi.events.on(`subagents:${event}`, (data) => {
      const watch = running.get((data as AgentInfo)?.id);
      if (!watch) return;
      watch.lastActivity = Date.now();
      watch.warnings = 0;
      arm(watch);
    });
  }
  for (const event of ["completed", "failed"]) {
    pi.events.on(`subagents:${event}`, (data) => forget((data as AgentInfo)?.id));
  }
  function shutdown() {
    ready = false;
    reset();
  }
  pi.events.on("subagents:disposed", shutdown);
  pi.on("session_shutdown", shutdown);
}
