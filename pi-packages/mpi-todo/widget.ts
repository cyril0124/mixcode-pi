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
  return { id: `todo.${id}`, k, p, c };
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

function groupTasks(tasks: Task[]) {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const name = task.phase || "";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)?.push(task);
  }
  return [...groups];
}

type Phases = ReturnType<typeof groupTasks>;

function checklistStatus(task: Task) {
  if (task.status === "completed") return "done";
  if (task.status === "abandoned") return "dropped";
  if (task.blockedBy.length) return "blocked";
  return task.status === "in_progress" ? "active" : "pending";
}

function checklistPhases(phases: Phases) {
  return phases.map(([name, tasks]) => ({
    id: `phase:${name}`,
    title: plain(name) || (phases.length > 1 ? "Other" : ""),
    collapsed: tasks.every(closed),
    items: tasks.map((task) => ({
      id: task.id,
      text: plain(task.subject),
      status: checklistStatus(task),
      note: [waiting(task), plain(task.description)].filter(Boolean).join(" · ") || undefined,
    })),
  }));
}

function preview(phases: Phases, current: Task | undefined) {
  const grouped = phases.length > 1 || !!phases[0]?.[0];
  const rows: Line[] = [];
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
        ? { actions: { click: "toggle" }, aria: "Collapse TODO", title: "Collapse TODO" }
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
  getRows: () => number = () => Infinity,
) {
  const tasks = displayTasks(snapshot);
  const phases = groupTasks(tasks);
  const done = tasks.filter(closed).length;
  const current =
    tasks.find((task) => task.status === "in_progress") ?? tasks.find((task) => !closed(task));
  const subject = current ? plain(current.activeForm || current.subject) : "All closed";
  const summary = current ? icons[current.status] + " " + subject : subject;
  const count = done + "/" + tasks.length;
  const title = "TODO " + count;
  const filled = Math.round((7 * done) / Math.max(1, tasks.length));
  const progress = "━".repeat(filled);
  const remaining = "━".repeat(7 - filled);
  const rows = expanded ? preview(phases, current) : [];
  function header(width: number, showTree: boolean) {
    const bar = width >= 32 ? "  " + theme.fg("accent", progress) + theme.fg("dim", remaining) : "";
    const head = theme.bold(title) + bar;
    const room = width - visibleWidth(head) - 5;
    const detail =
      !showTree && room > 0
        ? theme.fg("dim", " │ ") + theme.fg("accent", truncateToWidth(summary, room, "…"))
        : "";
    return truncateToWidth(head + detail + " " + (showTree ? "▾" : "▴"), width);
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
      const line = [
        theme.bold("Todo"),
        theme.fg(current ? "accent" : "success", count),
        theme.fg("muted", subject),
      ];
      return [truncateToWidth(line.join(theme.fg("dim", "  ·  ")), Math.min(width, 60), "…")];
    },
    render(width: number) {
      if (!expanded || getRows() < 18) return [header(width, false)];
      return [
        header(width, true),
        ...rows.map((row) => renderLine(theme, row, Math.min(88, width))),
      ];
    },
    renderTsp({
      cols,
      capabilities,
    }: {
      cols: number;
      capabilities?: { kinds?: ReadonlySet<string>; touch?: boolean };
    }) {
      if (expanded) {
        const head = { head: "Todo", meta: count, mark: current ? "live" : "success" };
        if (!capabilities?.kinds?.has("checklist"))
          return node("widget", "section", head, rows.map(tspLine));
        const checklist = node("checklist", "checklist", {
          mode: "full",
          phases: checklistPhases(phases),
        });
        const body = capabilities.kinds.has("scroll")
          ? node("viewport", "scroll", { max: { h: "9lines" }, gap: "none" }, [checklist])
          : checklist;
        return node("widget", "section", head, [
          body,
          node("toggle", "button", {
            text: "Collapse",
            variant: "quiet",
            size: "sm",
            actions: { click: "toggle" },
          }),
        ]);
      }
      const segment = (id: string, text: string, priority: number, tone: string) =>
        node(id, "seg", { text, priority, tone, actions: { click: "toggle" } });
      return node("status", "status", { transparent: true, aria: "Expand TODO" }, [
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
        segment("toggle", "▴", 5, "muted"),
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
        !["todo.summary", "todo.progress", "todo.current", "todo.toggle"].includes(id)
      )
        return false;
      toggle();
      return true;
    },
  };
}
