import { expect, test } from "bun:test";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import type { Task, TaskInput } from "./types.js";
import { createWidget, openTasks } from "./ui.js";

const theme = {
  fg: (_: string, text: string) => text,
  bold: (text: string) => text,
  strikethrough: (text: string) => text,
} as Theme;
const phone = { cols: 34, rows: 18, capabilities: { touch: true } };
const desktop = { cols: 105, rows: 40 };
interface View extends Component {
  renderTsp(ctx: typeof desktop): { k: string; p?: Record<string, unknown> };
  getTspFocusId(): string | null;
  handleTspEvent(event: Record<string, unknown>): boolean;
}
function fixture(): Task[] {
  return Array.from({ length: 18 }, (_, i) => ({
    id: String(i + 1),
    subject: `Item ${i + 1} 中文`,
    description: "",
    phase: i < 3 ? "Plan" : "Build",
    status: i < 3 ? "completed" : i === 12 ? "in_progress" : "pending",
    metadata: {},
    blocks: [],
    blockedBy: [],
    createdAt: i,
    updatedAt: i,
  }));
}

test("editing and deleting shared tasks shows plain text and preserves multiline notes", async () => {
  const task = {
    ...fixture()[0]!,
    id: "\x1b[32m1\x1b[0m",
    subject: "Review\nnotes",
    description: "First\x07\n\tSecond",
  };
  const choices = [{ action: "edit", task }, { action: "delete", task }, { action: "close" }];
  const dialogs: string[][] = [];
  const ctx = {
    ui: {
      custom: () => choices.shift(),
      editor: (...args: string[]) => {
        dialogs.push(args);
      },
      confirm: (...args: string[]) => {
        dialogs.push(args);
        return false;
      },
    },
  } as unknown as ExtensionCommandContext;
  await openTasks(ctx, { list: () => [task], apply: () => [] });
  expect(dialogs).toEqual([
    ["Edit task #1 · Title first, then description", "Review notes\nFirst\n\tSecond"],
    ["Delete task #1?", "Review notes"],
  ]);
});

test("the expanded native checklist retains the full plan, stable identities and a way back to the strip", () => {
  const tasks = fixture();
  tasks[1]!.status = "abandoned";
  tasks[4]!.blockedBy = ["1", "13"];
  tasks[4]!.description = "\x1b[31mCheck staging\x1b[0m";
  const ctx = { ...phone, capabilities: { kinds: new Set(["checklist", "scroll"]) } };
  let toggles = 0;
  const expanded = createWidget(tasks, theme, true, () => toggles++);
  const section = expanded.renderTsp(ctx);
  expect(section).toMatchObject({ k: "section", p: { head: "Todo", meta: "3/18" } });
  const scroll = section.c?.find((n) => n.k === "scroll");
  const checklist = scroll?.c?.[0];
  expect(checklist).toMatchObject({ id: "todo.checklist", k: "checklist", p: { mode: "full" } });
  const phases = checklist!.p.phases as {
    id: string;
    title: string;
    collapsed?: boolean;
    items: { id: string; status: string; note?: string }[];
  }[];
  expect(phases).toHaveLength(2);
  expect(phases[0]).toMatchObject({ title: "Plan", collapsed: true });
  expect(phases.flatMap((phase) => phase.items)).toHaveLength(tasks.length);
  expect(phases[0]!.items.map((item) => item.status)).toEqual(["done", "dropped", "done"]);
  const build = phases[1]!;
  expect(build.items[0]!.status).toBe("pending");
  expect(build.items[1]!.status).toBe("blocked");
  expect(build.items[1]!.note).toContain("Check staging");
  expect(build.items[1]!.note).toContain("waiting for #13");
  expect(build.items[1]!.note).not.toContain("#1,");
  expect(JSON.stringify(section)).not.toContain("\\u001b");
  expect(build.items[9]!.status).toBe("active");
  const back = section.c?.find((n) => n.id === "todo.toggle");
  expect(back?.p.actions).toEqual({ click: "toggle" });
  expect(expanded.handleTspEvent({ id: "todo.checklist", ev: "activate" })).toBe(false);
  expect(toggles).toBe(0);
  expect(expanded.handleTspEvent({ id: back?.id, ev: "action", act: "toggle" })).toBe(true);
  expect(toggles).toBe(1);
  const reduced = createWidget(tasks.slice(4), theme, true, () => {}).renderTsp({
    ...phone,
    capabilities: { kinds: new Set(["checklist"]) },
  });
  const next = (reduced.c?.find((n) => n.k === "checklist")?.p.phases as typeof phases)[0]!;
  expect(next.id).toBe(build.id);
  expect(next.items[0]!.id).toBe(build.items[1]!.id);
  const compact = createWidget(tasks, theme, false, () => {});
  expect(compact.renderTsp(ctx).k).toBe("status");
  expect(compact.renderTsp({ ...phone, capabilities: { kinds: new Set(["seg"]) } }).k).toBe(
    "status",
  );
});

test("short terminals suppress the tree without losing the expanded preference", () => {
  let height = 17;
  const widget = createWidget(
    fixture(),
    theme,
    true,
    () => {},
    () => height,
  );
  expect(widget.render(46)).toHaveLength(1);
  expect(widget.render(46)[0]).toContain("TODO 3/18");
  expect(widget.render(46)[0]).toContain("Item 13");
  height = 18;
  expect(widget.render(46).length).toBeGreaterThan(1);
  expect(widget.render(46).join("\n")).toContain("Build");
  height = 14;
  expect(widget.render(46)).toHaveLength(1);
});

test("compact progress expands on touch and keeps the active task visible in a bounded phase preview", () => {
  let taps = 0;
  const tasks = fixture();
  tasks[12]!.subject += " — check desktop and phone layouts";
  const compact = createWidget(tasks, theme, false, () => taps++) as View;
  expect(compact.render(50)).toHaveLength(1);
  expect(compact.render(50)[0]).toContain("Item 13");
  const mobile = JSON.stringify(compact.renderTsp(phone));
  expect(mobile).not.toContain("\\u001b");
  expect(compact.renderTsp(phone).k).toBe("status");
  expect(compact.handleTspEvent({ id: "todo.summary", ev: "action", act: "toggle" })).toBe(true);
  expect(taps).toBe(1);
  const expanded = createWidget(tasks, theme, true, () => {}) as View;
  const lines = expanded.render(32);
  expect(lines.every((line) => visibleWidth(line) <= 32)).toBe(true);
  expect(lines.filter((line) => line.includes("#"))).toHaveLength(5);
  for (const title of ["Plan", "Build", "Item 13"]) {
    expect(lines.join("\n")).toContain(title);
    expect(JSON.stringify(expanded.renderTsp(phone))).toContain(title);
  }
});

test("classic header click toggles once and a long plan keeps the current phase and outstanding blockers", () => {
  const tasks = fixture().map((task) => ({ ...task, phase: `Stage ${task.id}` }));
  tasks[12]!.blockedBy = ["1", "4"];
  let toggles = 0;
  const widget = createWidget(tasks, theme, true, () => toggles++);
  const lines = widget.render(80);
  const click = { type: "click", button: "left", x: 3, y: 0, width: 80 };
  expect(widget.handleMouse({ ...click, type: "press" })).toEqual({ handled: true, render: false });
  expect(toggles).toBe(0);
  expect(widget.handleMouse(click)).toEqual({ handled: true });
  expect(widget.handleMouse({ ...click, button: "right" })).toBeUndefined();
  expect(widget.handleMouse({ ...click, y: 1 })).toBeUndefined();
  expect(toggles).toBe(1);
  expect(lines.length).toBeLessThanOrEqual(9);
  for (const text of [lines.join("\n"), JSON.stringify(widget.renderTsp(phone))]) {
    expect(text).toContain("Stage 13");
    expect(text).toContain("…");
    expect(text).not.toContain("Stage 18");
    expect(text).toContain("waiting for #4");
    expect(text).not.toContain("waiting for #1");
  }
  expect(tasks[12]!.blockedBy).toEqual(["1", "4"]);
});

test("strip and expanded phase rows show one title, aligned counters, and a single collapse action", () => {
  const tasks = fixture().slice(0, 7);
  const phases = ["Discovery", "Discovery", "Build", "Build", "Build", "Verify", "Verify"];
  for (const [index, task] of tasks.entries()) task.phase = phases[index];
  tasks[3]!.status = "in_progress";
  tasks[4]!.blockedBy = ["4"];
  const compact = createWidget(tasks, theme, false, () => {});
  expect(compact.render(42)[0]).toContain("━");
  expect(compact.render(42)[0]).toEndWith("▴");
  expect(compact.renderStrip(42)).toEqual(["Todo  ·  3/7  ·  Item 4 中文"]);
  expect(visibleWidth(compact.renderStrip(16)[0]!)).toBeLessThanOrEqual(16);
  let clicks = 0;
  const expanded = createWidget(tasks, theme, true, () => clicks++);
  const lines = expanded.render(50);
  expect(lines.join("\n").match(/Item 4/g)).toHaveLength(1);
  expect(lines.filter((line) => /\d\/\d$/.test(line)).map(visibleWidth)).toEqual([50, 50, 50]);
  expect(lines.find((line) => line.includes("#5"))).toStartWith("    ○");
  const section = expanded.renderTsp(phone);
  expect(section.k).toBe("section");
  expect(section.p.meta).toBe("3/7");
  const body = JSON.stringify(section.c);
  expect(body.match(/Item 4/g)).toHaveLength(1);
  expect(body).not.toContain("TODO 3/7");
  expect(body).not.toContain('"s":"del"');
  expect(body).toContain('"s":"success"');
  expect(body).toContain('"s":"muted"');
  expect(body).toContain('"s":"accent"');
  const summary = section.c
    ?.flatMap((row) => row.c ?? [])
    .find((item) => item.id === "todo.summary");
  expect(summary?.p.actions).toEqual({ click: "toggle" });
  expect(expanded.handleTspEvent({ id: summary?.id, ev: "action", act: "toggle" })).toBe(true);
  expect(clicks).toBe(1);
});

test("panel groups phases, opens the active task and supports mouse, keyboard, touch and search across folds", async () => {
  const tasks = fixture()
    .slice(0, 7)
    .map((t, i) => ({
      ...t,
      phase: i < 2 ? "Plan" : i < 5 ? "Build" : "Verify",
      status: i === 3 ? ("in_progress" as const) : t.status,
    }));
  tasks[4]!.blockedBy = ["4"];
  const ctx = {
    ui: {
      custom: (factory: (tui: unknown, theme: Theme, keys: unknown, done: () => void) => View) =>
        new Promise<void>((resolve) => {
          const view = factory({ requestRender() {}, terminal: { rows: 24 } }, theme, {}, resolve);
          const draw = () => JSON.stringify(view.renderTsp({ ...phone, rows: 32 }));
          const first = draw();
          expect(first).toContain("TODO 3/7");
          expect(first).toContain("todo.complete.4");
          expect(first).toContain('"foot":"todo.foot"');
          const wide = JSON.stringify(view.renderTsp(desktop));
          expect(wide).not.toContain("todo.foot");
          expect(wide).toContain("todo.complete.4");
          expect(wide.indexOf("todo.complete.4")).toBeLessThan(wide.indexOf("todo.pick.5"));
          expect(first).toContain('"s":"success"');
          expect(first).not.toContain("[Build]");
          expect(first).not.toContain("mpi.dlg.option");
          expect(first).toContain("waiting for #4");
          expect(first).not.toContain("todo.pick.1");
          expect(first).not.toContain("todo.pick.7");
          expect(first.match(/"mark":"selected"/g)).toHaveLength(1);
          const lines = view.render(52);
          expect(lines.some((line) => line.includes("Build") && line.endsWith("1/3"))).toBe(true);
          const click = {
            type: "click",
            button: "left",
            x: 5,
            y: lines.findIndex((line) => line.includes("Plan")),
            width: 52,
          };
          const mouse = view as unknown as { handleMouse(event: typeof click): unknown };
          expect(mouse.handleMouse(click)).toEqual({ handled: true });
          expect(draw()).toContain("todo.pick.1");
          view.handleInput?.("g");
          view.handleInput?.("h");
          expect(draw()).not.toContain("todo.pick.1");
          view.handleInput?.("l");
          expect(draw()).toContain("todo.pick.1");
          expect(view.handleTspEvent({ ev: "action", act: "phase", id: "todo.phase.6" })).toBe(
            true,
          );
          expect(draw()).toContain("todo.pick.7");
          view.handleInput?.("G");
          view.handleInput?.("h");
          expect(draw()).not.toContain("todo.pick.7");
          view.handleInput?.("/");
          view.handleInput?.("7");
          expect(draw()).toContain("todo.pick.7");
          view.handleInput?.("\x1b");
          expect(draw()).not.toContain("todo.pick.7");
          view.handleInput?.("q");
        }),
    },
  } as unknown as ExtensionCommandContext;
  await openTasks(ctx, {
    list: () => tasks,
    apply: () => {
      throw new Error("Unexpected write");
    },
  });
});

test("panel preserves targeting across resize, filter undo, cancelled deletion and write failure", async () => {
  const writes: TaskInput[] = [];
  let confirmations = 0;
  const steps: ((view: View) => void)[] = [
    (view) => {
      const phonePanel = JSON.stringify(view.renderTsp(phone));
      expect(phonePanel).not.toContain('"s":"del"');
      expect(phonePanel).toContain("todo.complete.13");
      expect(view.renderTsp(phone).p?.size).toBe("full");
      view.handleInput?.("g");
      view.handleInput?.("l");
      for (const text of [view.render(80).join("\n"), JSON.stringify(view.renderTsp(desktop))]) {
        expect(text).toContain("Plan");
        expect(text).toContain("Build");
        expect(text).not.toContain("waiting for #1");
      }
      view.handleInput?.("G");
      expect(view.render(34).join("\n")).toContain("Item 18");
      view.handleInput?.("/");
      const id = view.getTspFocusId();
      expect(id).toBe("todo.search");
      expect(view.handleTspEvent({ id, ev: "edit", text: "Item 17", from: 0, to: 0, len: 0 })).toBe(
        true,
      );
      expect(JSON.stringify(view.renderTsp(desktop))).not.toContain("Item 18");
      view.handleTspEvent({ id, ev: "undo" });
      expect(JSON.stringify(view.renderTsp(desktop))).toContain("TODO 3/18");
      view.handleInput?.("q");
      expect(view.getTspFocusId()).toBe(id);
      view.handleInput?.("\x1b");
      view.handleInput?.("g");
      view.handleInput?.("j");
      view.handleInput?.("d");
    },
    (view) => {
      view.renderTsp(desktop);
      expect(view.handleTspEvent({ ev: "action", id: "todo.pick.4", act: "pick" })).toBe(true);
      view.renderTsp(phone);
      view.handleInput?.("x");
    },
    (view) => {
      expect(JSON.stringify(view.renderTsp(phone))).toContain("Write failed");
      view.handleInput?.("d");
    },
    (view) => view.handleInput?.("n"),
    (view) => view.handleInput?.("q"),
  ];
  const ctx = {
    ui: {
      custom: (
        factory: (tui: unknown, theme: Theme, keys: unknown, done: (res: unknown) => void) => View,
      ) =>
        new Promise((resolve) => {
          const view = factory({ requestRender() {}, terminal: { rows: 18 } }, theme, {}, resolve);
          steps.shift()!(view);
        }),
      confirm: () => ++confirmations === 2,
      editor: () => "New task\nNotes",
    },
  } as unknown as ExtensionCommandContext;
  await openTasks(ctx, {
    list: () => fixture().map((task) => (task.id === "4" ? { ...task, blockedBy: ["1"] } : task)),
    apply(input) {
      writes.push(input);
      if (input.action === "update") throw new Error("Write failed");
      return fixture();
    },
  });
  expect(writes).toEqual([
    { action: "update", id: "4", status: "completed" },
    { action: "remove", id: "4" },
    { action: "add", subject: "New task", description: "Notes" },
  ]);
  expect(steps).toHaveLength(0);
});
