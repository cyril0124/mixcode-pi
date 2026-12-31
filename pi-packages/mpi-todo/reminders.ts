import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import type { Task } from "./types.js";

const progressInterval = 12;
const maxProgressReminders = 2;
const workTools = new Set(["bash", "edit", "write", "eval", "ast_edit"]);

function expectsFollowUp(event: ToolResultEvent): boolean {
  switch (event.toolName) {
    case "ask_user_question":
    case "SubagentWorkflow":
    case "swarm_post":
      return true;
    case "Agent":
      return event.input.run_in_background !== false;
    case "swarm":
      return event.input.action === "add";
    case "process":
      return event.input.action === "start";
    case "bash":
      return event.content.some(
        (part) =>
          part.type === "text" && /(?:running in|detached to) (?:the )?background/i.test(part.text),
      );
    default:
      return false;
  }
}

export function registerReminders(
  pi: ExtensionAPI,
  openTasks: (ctx: ExtensionContext) => Task[],
): void {
  let interactive = false;
  let changed = false;
  let workSinceTask = 0;
  let progressReminders = 0;
  pi.on("input", (event, ctx) => {
    interactive = event.source === "interactive" && ctx.mode === "tui" && ctx.hasUI;
    changed = false;
    workSinceTask = 0;
    progressReminders = 0;
  });
  pi.on("tool_result", (event) => {
    if (!interactive || event.isError) return;
    if (expectsFollowUp(event)) {
      interactive = false;
    } else if (event.toolName === "todo") {
      workSinceTask = 0;
      if (event.input.action !== "list") changed = true;
    } else if (workTools.has(event.toolName)) {
      workSinceTask++;
    }
  });

  // Use the next model request rather than steering in the middle of a tool batch.
  pi.on("context", (event, ctx) => {
    if (
      !interactive ||
      workSinceTask < progressInterval ||
      progressReminders >= maxProgressReminders
    )
      return;
    workSinceTask = 0;
    if (ctx.signal?.aborted || ctx.hasPendingMessages() || !pi.getActiveTools().includes("todo"))
      return;
    const count = openTasks(ctx).length;
    if (!count) return;
    progressReminders++;
    return {
      messages: [
        ...event.messages,
        {
          role: "custom",
          customType: "mpi-todo:progress",
          display: false,
          timestamp: Date.now(),
          content: `Open tasks: ${count}. Use todo to check the plan against your progress. Update only stale statuses, then continue the requested work.`,
        },
      ],
    };
  });
  pi.on("agent_end", (event, ctx) => {
    const eligible = interactive && changed;
    interactive = false;
    if (!eligible || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
    const last = event.messages.at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "stop") return;
    const text = last.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join(" ")
      .trim();
    if (
      !text ||
      /[?？]|\b(?:waiting for|awaiting|please confirm|let me know)\b|等待|等你|请确认|请提供|需要你/i.test(
        text,
      )
    )
      return;
    const open = openTasks(ctx);
    if (!open.length) return;
    const ids = open
      .slice(0, 5)
      .map((task) => `#${task.id}`)
      .join(", ");
    pi.sendMessage(
      {
        customType: "mpi-todo:reminder",
        display: false,
        content: `Open tasks (${open.length}): ${ids}. Use todo to check the plan before finishing. Continue only the requested work or update stale statuses. If blocked, waiting or stopped, leave the tasks open.`,
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  });
}
