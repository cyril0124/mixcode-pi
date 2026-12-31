import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type Tone = "accent" | "muted" | "success" | "error";

interface Summary {
  completed: number;
  total: number;
  subject?: string;
}

function clean(value: unknown): string {
  return typeof value === "string"
    ? stripVTControlCharacters(value)
        .replace(/\p{Cc}+/gu, " ")
        .trim()
    : "";
}

function block(theme: Theme, id: string, title: string, tone: Tone, extra = "", lines?: string[]) {
  const spans = [{ t: title, s: tone }];
  if (extra) spans.push({ t: `  ${extra}`, s: "muted" });
  return {
    invalidate() {},
    render(width: number) {
      if (width < 1) return [];
      const label = spans.map(({ t, s }) => theme.fg(s, t)).join("");
      return [
        ...(lines ? wrapTextWithAnsi(label, width) : [truncateToWidth(label, width)]),
        ...(lines ?? []).flatMap((line) =>
          wrapTextWithAnsi(theme.fg(tone === "error" ? "error" : "toolOutput", line), width),
        ),
      ];
    },
    renderTsp() {
      return {
        id,
        k: "col",
        p: { gap: "xs" },
        c: [
          { id: `${id}.summary`, k: "text", p: { spans, wrap: "word" } },
          ...(lines ?? []).map((text, i) => ({
            id: `${id}.${i}`,
            k: "text",
            p: { text, wrap: "word", tone: tone === "error" ? "error" : "muted" },
          })),
        ],
      };
    },
  };
}

function count(n: number, noun: string) {
  return n + " " + noun + (n === 1 ? "" : "s");
}

function taskId(value: unknown): string {
  const id = clean(value);
  return /^\d+$/.test(id) ? "#" + id : "";
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function readSummary(raw: unknown): Summary | undefined {
  if (!isRecord(raw)) return;
  const { completed, total } = raw;
  if (
    typeof completed !== "number" ||
    typeof total !== "number" ||
    !Number.isSafeInteger(completed) ||
    !Number.isSafeInteger(total) ||
    completed < 0 ||
    completed > total
  )
    return;
  return { completed, total, subject: clean(raw.subject) };
}

function actionDetails(args: Record<string, unknown>, details?: Summary, failed = false): string {
  const id = taskId(args.id);
  const tasks = Array.isArray(args.tasks) ? args.tasks : [];
  switch (args.action) {
    case "list":
      return details ? count(details.total, "task") : "";
    case "init": {
      if (Array.isArray(args.phases) && args.phases.length) {
        let size = 0;
        for (const phase of args.phases) {
          if (!isRecord(phase) || !Array.isArray(phase.tasks)) return "";
          size += phase.tasks.length;
        }
        return [count(args.phases.length, "phase"), count(size, "task")].join(" · ");
      }
      return tasks.length ? count(tasks.length, "task") : "";
    }
    case "add":
      return clean(args.subject) || (tasks.length ? count(tasks.length, "task") : "");
    case "update": {
      if (failed || !id) return id;
      const status = clean(args.status);
      if (["completed", "in_progress", "pending", "abandoned"].includes(status)) {
        const change = id + " → " + status.replaceAll("_", " ");
        return [change, details?.subject].filter(Boolean).join(" · ");
      }
      if (Array.isArray(args.blockedBy)) {
        const blockers = args.blockedBy.map(taskId).filter(Boolean);
        if (blockers.length) return id + " · Depends on " + blockers.join(", ");
        if (!args.blockedBy.length) return id + " · Clear dependencies";
      }
      return [id, details?.subject || clean(args.subject)].filter(Boolean).join(" · ");
    }
    case "remove":
      return id;
    default:
      return "";
  }
}

export function renderTodoSummary(
  args: unknown,
  ctx: { details?: unknown; isError: boolean; isPartial: boolean },
): { target: string; meta?: readonly string[] } | undefined {
  if (!isRecord(args)) return;
  const details = ctx.isError || ctx.isPartial ? undefined : readSummary(ctx.details);
  const info = actionDetails(args, details, ctx.isError);
  let target: string;
  switch (args.action) {
    case "list":
      target = "List " + (info || "tasks");
      break;
    case "init":
      target = info ? "Initialize · " + info : "Initialize tasks";
      break;
    case "add":
      target = "Add " + (info || "tasks");
      break;
    case "update":
      target = !info || info === taskId(args.id) ? "Update " + (info || "task") : info;
      break;
    case "remove":
      target = "Remove " + (info || "task");
      break;
    default:
      return;
  }
  return details?.total
    ? { target, meta: [details.completed + "/" + details.total + " completed"] }
    : { target };
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.length ? value.map(formatValue).join(", ") : "[]";
  if (value && typeof value === "object") {
    return Object.entries(value)
      .map(([key, field]) => `${clean(key)}: ${formatValue(field)}`)
      .join(" · ");
  }
  return clean(String(value)) || '""';
}

export function renderTodoCall(
  args: Record<string, unknown>,
  theme: Theme,
  context?: { expanded: boolean; isError?: boolean },
) {
  const title = `Todo ${clean(args.action)}`.trim();
  const lines = context?.expanded
    ? Object.entries(args)
        .filter(([key, value]) => key !== "action" && value != null)
        .map(([key, value]) => `${clean(key)}: ${formatValue(value)}`)
    : undefined;
  return block(
    theme,
    "todo.call",
    title,
    "accent",
    context?.expanded ? "" : actionDetails(args, undefined, context?.isError),
    lines,
  );
}

export function renderTodoResult(
  result: { content: { type: string; text?: string }[]; details?: Summary },
  options: { expanded: boolean },
  theme: Theme,
  context?: { isError: boolean },
) {
  const details = readSummary(result.details);
  if (!context?.isError && !options.expanded && details) {
    const done = details.total > 0 && details.completed === details.total;
    const progress = details.total
      ? `${details.completed}/${details.total} completed`
      : "No tasks.";
    return block(
      theme,
      "todo.result",
      progress,
      done ? "success" : "muted",
      clean(details.subject),
    );
  }
  const output = result.content.flatMap((part) =>
    part.type === "text" ? (part.text ?? "").split("\n").map(clean) : [],
  );
  const tone = context?.isError ? "error" : "muted";
  const first = output.shift() || (context?.isError ? "Todo failed" : "Todo");
  return block(theme, "todo.result", first, tone, "", options.expanded ? output : undefined);
}
