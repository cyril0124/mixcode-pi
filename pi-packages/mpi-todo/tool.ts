import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { renderTodoCall, renderTodoResult, renderTodoSummary } from "./tool-render.js";
import type { Task, TaskActions, TaskInput } from "./types.js";

const nonBlank = Type.String({ pattern: "\\S" });
const subjects = Type.Array(nonBlank, { minItems: 1 });

function optional<T extends TSchema>(schema: T) {
  // Pi’s strict schema converter rejects arrays nested in anyOf.
  if ("type" in schema && schema.type === "array") {
    return Type.Optional(Type.Unsafe<Static<T> | null>({ ...schema, type: ["array", "null"] }));
  }
  return Type.Optional(Type.Union([schema, Type.Null()]));
}

const parameters = Type.Object(
  {
    action: Type.Enum(["init", "add", "update", "list", "remove"], {
      type: "string",
      description:
        "Omit unused fields or pass null. init: phases OR tasks. add: subject OR tasks. list: action only. remove: action and id only. update: id and status OR id and changed fields. Edit details separately; empty strings and [] clear values.",
    }),
    phases: optional(
      Type.Array(
        Type.Object({ name: nonBlank, tasks: subjects }, { additionalProperties: false }),
        { minItems: 1 },
      ),
    ),
    tasks: optional(subjects),
    id: optional(nonBlank),
    subject: optional(nonBlank),
    description: optional(Type.String()),
    phase: optional(Type.String()),
    owner: optional(Type.String({ description: "Clear with an empty string before reassigning." })),
    blockedBy: optional(
      Type.Array(nonBlank, {
        description:
          "Replace prerequisites with these task IDs. Only completed tasks unblock dependents.",
      }),
    ),
    status: optional(
      Type.Enum(["pending", "in_progress", "completed", "abandoned"], { type: "string" }),
    ),
  },
  { additionalProperties: false },
);

function sameTitles(left: string[], right: string[]) {
  return (
    left.length === right.length && left.every((title, i) => title.trim() === right[i]?.trim())
  );
}

function normalizeTaskInput(args: Static<typeof parameters>): {
  input: TaskInput;
  expectedSubject?: string;
} {
  const raw: TaskInput = {
    action: args.action,
    ...Object.fromEntries(Object.entries(args).filter(([, value]) => value != null)),
  };
  const { action, tasks, phases, subject, id, status } = raw;
  switch (action) {
    case "list":
      return { input: { action } };
    case "init": {
      if (phases && tasks) {
        const titles = phases.flatMap((phase) => phase.tasks);
        if (!sameTitles(titles, tasks))
          throw new Error(
            "Conflicting task lists. Send only phases or tasks, in the intended order.",
          );
      }
      if (phases) return { input: { action, phases } };
      if (tasks) return { input: { action, tasks } };
      throw new Error("init needs phases or tasks");
    }
    case "add": {
      if (subject !== undefined && tasks && !sameTitles([subject], tasks))
        throw new Error("Conflicting task titles. Send only subject or tasks.");
      if (!subject?.trim() && !tasks) throw new Error("add needs a subject or tasks");
      const input: TaskInput = subject !== undefined ? { action, subject } : { action, tasks };
      for (const key of ["phase", "description", "owner"] as const) {
        if (raw[key] !== undefined) input[key] = raw[key];
      }
      if (raw.blockedBy !== undefined) input.blockedBy = raw.blockedBy;
      return { input };
    }
    case "update": {
      if (!id) throw new Error("update needs id");
      if (status !== undefined) {
        if (Object.keys(raw).length === 3) return { input: { action, id, status } };
        if (!subject)
          throw new Error(
            "Separate status changes from field edits. Send only action, id and status.",
          );
        return { input: { action, id, status }, expectedSubject: subject };
      }
      if (tasks || phases) throw new Error("An edit cannot include creation arrays.");
      if (Object.keys(raw).length === 2) throw new Error("update needs at least one change");
      return { input: raw };
    }
    case "remove":
      if (!id || Object.keys(raw).length !== 2) throw new Error("remove needs only action and id");
      return { input: { action, id } };
    default:
      throw new Error(`Unknown task action: ${action}`);
  }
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

export function registerTodoTool(
  pi: ExtensionAPI,
  getActions: (ctx: ExtensionContext) => TaskActions,
): void {
  pi.registerTool({
    name: "todo",
    label: "Todo",
    description:
      "Track plans, never execute work. init with tasks or phases (requires no open tasks); add a subject or tasks; update by id; list; remove by id. The first ready item starts automatically when none is active. Use in_progress explicitly for parallel work.",
    promptSnippet: "Track multi-step work, phases and dependencies without dispatching agents.",
    promptGuidelines: [
      "For multi-step work, use todo to record the plan and update it as work proceeds. List existing tasks before resuming. Mark only finished work completed.",
    ],
    parameters,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "sequential",
    ...{ renderTspSummary: renderTodoSummary },
    renderCall: renderTodoCall,
    renderResult: renderTodoResult,
    async execute(_id, raw, _signal, _onUpdate, ctx) {
      const { input, expectedSubject } = normalizeTaskInput(raw);
      const actions = getActions(ctx);
      const tasks =
        input.action === "list" ? actions.list() : actions.apply(input, expectedSubject);
      const notice = expectedSubject === undefined ? "" : "Only status was updated.\n";
      const subject =
        input.action === "update" ? tasks.find((task) => task.id === input.id)?.subject : undefined;
      return {
        content: [{ type: "text", text: notice + summarize(tasks, input) }],
        details: {
          action: input.action,
          completed: tasks.filter((task) => task.status === "completed").length,
          total: tasks.length,
          ...(subject && { subject }),
        },
      };
    },
  });
}
