import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Task, TaskActions, TaskInput } from "./types.js";

const nonBlank = Type.String({ pattern: "\\S" });
const subjects = Type.Array(nonBlank, { minItems: 1 });
const parameters = Type.Object(
  {
    action: Type.Enum(["init", "add", "update", "list", "remove"], {
      type: "string",
      description:
        "Omit unrelated fields. list needs only action. To complete a task, send only action, id and status. Never fill optional fields with placeholders.",
    }),
    phases: Type.Optional(
      Type.Array(
        Type.Object({ name: nonBlank, tasks: subjects }, { additionalProperties: false }),
        { minItems: 1 },
      ),
    ),
    tasks: Type.Optional(subjects),
    id: Type.Optional(nonBlank),
    subject: Type.Optional(nonBlank),
    description: Type.Optional(Type.String()),
    phase: Type.Optional(Type.String()),
    owner: Type.Optional(
      Type.String({ description: "Clear with an empty string before reassigning." }),
    ),
    blockedBy: Type.Optional(
      Type.Array(nonBlank, {
        description:
          "Replace prerequisites with these task IDs. Only completed tasks unblock dependents.",
      }),
    ),
    status: Type.Optional(
      Type.Enum(["pending", "in_progress", "completed", "abandoned"], { type: "string" }),
    ),
  },
  { additionalProperties: false },
);

const editable = ["subject", "description", "phase", "owner", "blockedBy"];
const fields: Record<TaskInput["action"], string[]> = {
  init: ["tasks", "phases"],
  add: ["tasks", ...editable],
  update: ["id", "status", ...editable],
  list: [],
  remove: ["id"],
};

function checkAction(input: TaskInput) {
  const { action } = input;
  if (!Object.hasOwn(fields, action)) throw new Error(`Unknown task action: ${action}`);
  const keys = Object.keys(input).filter((key) => key !== "action");
  const extra = keys.find((key) => !fields[action].includes(key));
  if (extra) throw new Error(`${action} does not accept ${extra}`);
  if (action === "init" && !!input.tasks === !!input.phases)
    throw new Error("init needs either tasks or phases");
  if (action === "add" && !!input.tasks === !!input.subject?.trim())
    throw new Error("add needs either subject or tasks");
  if ((action === "update" || action === "remove") && !input.id)
    throw new Error(`${action} needs id`);
  if (action === "update" && keys.length === 1) throw new Error("update needs at least one change");
}

function summarize(tasks: Task[], input: TaskInput): string {
  if (!tasks.length) return "No tasks.";
  const completed = new Set(tasks.filter((t) => t.status === "completed").map((t) => t.id));
  const lines = [`${completed.size}/${tasks.length} completed`];
  for (const task of tasks) {
    if (
      (input.action === "update" || input.action === "remove") &&
      task.id !== input.id &&
      task.status !== "in_progress"
    )
      continue;
    const blocked = task.blockedBy.filter((id) => !completed.has(id));
    const parts = [`#${task.id}`, `[${task.status}]`];
    if (task.phase) parts.push(`${task.phase}:`);
    parts.push(task.subject);
    if (task.owner) parts.push(`(${task.owner})`);
    if (blocked.length) parts.push(`blocked by ${blocked.map((id) => `#${id}`).join(", ")}`);
    if (input.action === "list" && task.description) parts.push(`— ${task.description}`);
    lines.push(parts.join(" ").replace(/\p{Cc}+/gu, " "));
  }
  return lines.join("\n");
}

export function registerTaskTool(
  pi: ExtensionAPI,
  getActions: (ctx: ExtensionContext) => TaskActions,
): void {
  pi.registerTool({
    name: "task",
    label: "Tasks",
    description:
      "Track plans, never execute work. init with tasks or phases (requires no open tasks); add a subject or tasks; update by id; list; remove by id. The first ready item starts automatically when none is active. Use in_progress explicitly for parallel work.",
    promptSnippet: "Track multi-step work, phases and dependencies without dispatching agents.",
    promptGuidelines: [
      "For multi-step work, use task to record the plan and update it as work proceeds. List existing tasks before resuming. Mark only finished work completed.",
    ],
    parameters,
    executionMode: "sequential",
    async execute(_id, raw, _signal, _onUpdate, ctx) {
      let input: TaskInput = raw;
      if (raw.action === "list") input = { action: "list" };

      // A fully padded completion must not clear metadata or satisfy its own blockers.
      const paddedCompletion =
        raw.action === "update" &&
        raw.status === "completed" &&
        raw.tasks !== undefined &&
        raw.phases !== undefined &&
        raw.subject !== undefined &&
        raw.description === "" &&
        raw.phase === "" &&
        raw.owner === "" &&
        raw.blockedBy?.length === 0;
      if (paddedCompletion) input = { action: "update", id: raw.id, status: "completed" };

      checkAction(input);
      const actions = getActions(ctx);
      if (paddedCompletion && !actions.list().some((t) => t.id === raw.id && t.subject === raw.subject))
        throw new Error("Task title mismatch. Check the id with list, then send only action, id and status.");
      const tasks = input.action === "list" ? actions.list() : actions.apply(input);
      const notice = paddedCompletion ? "Only status was updated.\n" : "";
      return {
        content: [{ type: "text", text: notice + summarize(tasks, input) }],
        details: { action: input.action },
      };
    },
  });
}
