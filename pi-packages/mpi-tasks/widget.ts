import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Task } from "./types.js";

export interface Node {
  id: string;
  k: string;
  p: Record<string, unknown>;
  c?: Node[];
}

export function node(id: string, k: string, p: Node["p"], c?: Node[]): Node {
  return { id: `tasks.${id}`, k, p, c };
}

export function plain(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\p{Cc}+/gu, " ")
    .trim();
}

const icons = { pending: "○", in_progress: "◉", completed: "✓", abandoned: "–" };
const tones = {
  pending: "muted",
  in_progress: "accent",
  completed: "success",
  abandoned: "muted",
} as const;

export function displayTasks(tasks: Task[]): Task[] {
  const completed = new Set(
    tasks.filter((task) => task.status === "completed").map((task) => task.id),
  );
  return tasks.map((task) =>
    task.blockedBy.length
      ? { ...task, blockedBy: task.blockedBy.filter((id) => !completed.has(id)) }
      : task,
  );
}

function closed(task: Task): boolean {
  return task.status === "completed" || task.status === "abandoned";
}

interface Span {
  t: string;
  s?: "accent" | "muted" | "success";
}

function taskSpans(task: Task): Span[] {
  const spans: Span[] = [
    { t: icons[task.status] + " ", s: tones[task.status] },
    { t: "#" + plain(task.id) + " ", s: "muted" },
    {
      t: plain(task.subject),
      s: closed(task) ? "muted" : task.status === "in_progress" ? "accent" : undefined,
    },
  ];
  return spans;
}

function waiting(task: Task) {
  return task.blockedBy.length ? "› waiting for #" + task.blockedBy.map(plain).join(", #") : "";
}

export function taskLabel(task: Task): string {
  return taskText(task)
    .spans.map((span) => span.t)
    .join("");
}

export function taskText(task: Task) {
  const spans = taskSpans(task);
  if (task.blockedBy.length) spans.push({ t: "  " + waiting(task), s: "muted" });
  return { spans };
}

function styled(theme: Theme, spans: Span[]): string {
  return spans.map(({ t, s }) => (s ? theme.fg(s, t) : t)).join("");
}

export function styledTask(theme: Theme, task: Task): string {
  return styled(theme, taskText(task).spans);
}

interface Line {
  spans: Span[];
  indent?: boolean;
  right?: string;
  toggle?: boolean;
}

function preview(tasks: Task[], current: Task | undefined) {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const name = task.phase || "";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)?.push(task);
  }
  const grouped = groups.size > 1 || !groups.has("");
  const rows: Line[] = [];
  const phases = [...groups];
  const activePhase = current ? current.phase || "" : phases.at(-1)?.[0];
  const index = phases.findIndex(([name]) => name === activePhase);
  const first = Math.max(0, index - 2);
  const end = Math.min(phases.length, index + 3);
  if (first > 0) rows.push({ spans: [{ t: "… " + first + " earlier", s: "muted" }] });
  for (const [name, items] of phases.slice(first, end)) {
    const active = name === activePhase && !!current;
    if (grouped) {
      const done = items.filter(closed).length;
      const complete = done === items.length;
      const tone = active ? "accent" : "muted";
      rows.push({
        spans: [
          { t: complete ? "✓ " : active ? "▾ " : "▸ ", s: complete ? "success" : tone },
          { t: plain(name) || "Other", s: tone },
        ],
        right: done + "/" + items.length,
        toggle: name === activePhase,
      });
      if (!active) continue;
    }
    const start = Math.max(
      0,
      Math.min(items.length - 5, current ? items.indexOf(current) - 1 : items.length - 5),
    );
    for (const task of items.slice(start, start + 5)) {
      rows.push({
        spans: taskSpans(task),
        right: waiting(task),
        indent: grouped,
        toggle: !grouped && task === (current ?? items[start]),
      });
    }
    if (items.length > 5)
      rows.push({
        spans: [{ t: "+" + (items.length - 5) + " more", s: "muted" }],
        indent: grouped,
      });
  }
  if (end < phases.length)
    rows.push({ spans: [{ t: "… " + (phases.length - end) + " later", s: "muted" }] });
  return rows;
}

function renderLine(theme: Theme, row: Line, width: number) {
  const label = (row.indent ? "    " : "") + styled(theme, row.spans);
  if (!row.right) return truncateToWidth(label, width);
  const right = truncateToWidth(row.right, Math.max(0, width - 12));
  const room = width - visibleWidth(right);
  const left = truncateToWidth(label, Math.max(0, room - 1));
  return left + " ".repeat(Math.max(0, room - visibleWidth(left))) + theme.fg("muted", right);
}

function tspLine(row: Line, index: number) {
  const key = "line." + index;
  const cells = [
    node(key + ".label", "text", {
      spans: row.spans,
      grow: 1,
      min: { w: "0ch" },
      wrap: "none",
      truncate: "end",
    }),
  ];
  if (row.indent) cells.unshift(node(key + ".indent", "spacer", { min: { w: "2ch" } }));
  if (row.right)
    cells.push(
      node(key + ".right", "text", {
        spans: [{ t: row.right, s: "muted" }],
        wrap: "none",
        truncate: "end",
      }),
    );
  const line = node(
    row.toggle ? "summary" : key,
    "row",
    {
      align: "center",
      gap: "sm",
      grow: 1,
      min: { w: "0ch" },
      ...(row.toggle
        ? { actions: { click: "toggle" }, aria: "Collapse tasks", title: "Collapse tasks" }
        : {}),
    },
    cells,
  );
  return row.toggle ? node(key + ".container", "row", { gap: "none" }, [line]) : line;
}

export function createWidget(
  snapshot: Task[],
  theme: Theme,
  expanded: boolean,
  toggle: () => void,
) {
  const tasks = displayTasks(snapshot);
  const done = tasks.filter(closed).length;
  const current =
    tasks.find((task) => task.status === "in_progress") ?? tasks.find((task) => !closed(task));
  const summary = current
    ? plain(icons[current.status] + " " + (current.activeForm || current.subject))
    : "All closed";
  const count = done + "/" + tasks.length;
  const title = "Tasks " + count;
  const filled = Math.round((7 * done) / Math.max(1, tasks.length));
  const progress = "━".repeat(filled);
  const remaining = "━".repeat(7 - filled);
  const arrow = expanded ? "▾" : "▴";
  const rows = expanded ? preview(tasks, current) : [];
  function header(width: number) {
    const bar = width >= 32 ? "  " + theme.fg("accent", progress) + theme.fg("dim", remaining) : "";
    const head = theme.bold(title) + bar;
    const room = width - visibleWidth(head) - 5;
    const detail =
      !expanded && room > 0
        ? theme.fg("dim", " │ ") + theme.fg("accent", truncateToWidth(summary, room, "…"))
        : "";
    return truncateToWidth(head + detail + " " + arrow, width);
  }
  return {
    invalidate() {},
    handleMouse(event: { type: string; button: string; x: number; y: number; width: number }) {
      if (event.button !== "left" || event.y !== 0 || event.x < 0 || event.x >= event.width)
        return undefined;
      if (event.type === "press") return { handled: true, render: false };
      if (event.type !== "click") return undefined;
      toggle();
      return { handled: true };
    },
    renderStrip(width: number) {
      return [header(width)];
    },
    render(width: number) {
      return [header(width), ...rows.map((row) => renderLine(theme, row, Math.min(88, width)))];
    },
    renderTsp({ cols }: { cols: number }) {
      if (expanded)
        return node(
          "widget",
          "section",
          { head: "Tasks", meta: count, mark: current ? "live" : "success" },
          rows.map(tspLine),
        );
      const segment = (id: string, text: string, priority: number, tone: string) =>
        node(id, "seg", { text, priority, tone, actions: { click: "toggle" } });
      return node("status", "status", { transparent: true, aria: "Expand tasks" }, [
        segment("summary", title, 5, "accent"),
        ...(cols >= 32
          ? [
              node("progress", "seg", {
                spans: [
                  { t: progress, s: "accent" },
                  { t: remaining, s: "muted" },
                ],
                priority: 1,
                actions: { click: "toggle" },
              }),
            ]
          : []),
        segment(
          "current",
          plain(truncateToWidth(summary, Math.max(8, cols - (cols < 32 ? 15 : 24)), "…")),
          3,
          "accent",
        ),
        segment("toggle", arrow, 5, "muted"),
      ]);
    },
    getTspFocusId() {
      return null;
    },
    handleTspEvent({ ev, id, act }: { ev: string; id?: string; act?: string }) {
      if (
        ev !== "action" ||
        act !== "toggle" ||
        !id ||
        !["tasks.summary", "tasks.progress", "tasks.current", "tasks.toggle"].includes(id)
      )
        return false;
      toggle();
      return true;
    },
  };
}
