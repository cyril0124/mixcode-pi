import { describe, expect, test } from "bun:test";
import { createEventBus, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "./extensions/processes/config/defaults.js";
import { setupDockWidgets } from "./extensions/processes-dock/widget/setup.js";
import { LogOverlayComponent } from "./extensions/processes-logs/components/log-overlay-component.js";
import type { ProcessLogLine } from "./extensions/processes-logs/logs-client.js";
import {
  CHANNELS,
  type LogsSubscribePayload,
  type LogsUnsubscribePayload,
  type RequestCombinedOutputPayload,
  type RequestConfigPayload,
  type RequestGetPayload,
  type RequestListPayload,
} from "./extensions/shared/protocol/index.js";
import type { ProcessInfo } from "./src/types.js";

const desktop = { cols: 132, rows: 40 };
const phone = { cols: 42, rows: 24, capabilities: { viewportPx: { w: 390, h: 728 }, touch: true } };
const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: String,
  inverse: String,
  underline: String,
} as unknown as Theme;
const tui = { terminal: { rows: 44, columns: 140 }, requestRender() {} } as TUI;

interface Node {
  id: string;
  k: string;
  p?: Record<string, unknown>;
  c?: readonly Node[];
}

interface Widget {
  renderTsp(ctx: typeof desktop): Node;
  getTspFocusId(): string | null;
  handleTspEvent(event: {
    ev: string;
    id: string;
    act?: string;
    item?: string;
    value?: unknown;
  }): boolean;
  render(width: number): string[];
}

function nodes(node: Node): Node[] {
  return [node, ...(node.c ?? []).flatMap(nodes)];
}

function find(node: Node, kind: string): Node {
  const match = nodes(node).find((child) => child.k === kind);
  if (!match) throw new Error(`Missing ${kind} in ${node.id}`);
  return match;
}

function click(view: Widget, act: string, ctx = desktop) {
  const button = nodes(view.renderTsp(ctx)).find(
    (node) => (node.p?.actions as { click?: string })?.click === act,
  );
  if (!button) throw new Error(`Missing action ${act}`);
  expect(view.handleTspEvent({ ev: "action", id: button.id, act })).toBe(true);
}

function logSpans(tree: Node) {
  return find(find(tree, "scroll"), "text").p?.spans as { t: string; s: string }[];
}

function fixture() {
  const events = createEventBus();
  const processes = ["api", "worker", "build"].map(
    (id, i): ProcessInfo => ({
      id,
      name: `${id}-service`,
      pid: 123 + i,
      command: `run ${id}`,
      cwd: "/tmp",
      startTime: 300 - i,
      endTime: null,
      status: i === 2 ? "exited" : "running",
      exitCode: i === 2 ? 0 : null,
      success: i === 2 ? true : null,
      stdoutFile: "",
      stderrFile: "",
      endReason: null,
      signal: null,
      errorMessage: null,
    }),
  );
  const logs = new Map<string, ProcessLogLine[]>();
  for (const { id } of processes) {
    logs.set(
      id,
      Array.from({ length: 80 }, (_, i) => ({
        type: i % 2 ? "stdout" : "stderr",
        text: `${id}:${i} ${i === 9 || i === 40 ? "query" : ""}\x1b[32mready\x1b[0m`,
      })),
    );
  }
  const config = structuredClone(DEFAULT_CONFIG);
  const subscriptions = new Map<string, string>();
  events.on(CHANNELS.REQUEST_CONFIG, (raw) => (raw as RequestConfigPayload).reply(config));
  events.on(CHANNELS.REQUEST_LIST, (raw) => (raw as RequestListPayload).reply(processes));
  events.on(CHANNELS.REQUEST_GET, (raw) => {
    const { id, reply } = raw as RequestGetPayload;
    reply(processes.find((p) => p.id === id) ?? null);
  });
  events.on(CHANNELS.REQUEST_COMBINED_OUTPUT, (raw) => {
    const { id, tailLines, reply } = raw as RequestCombinedOutputPayload;
    reply(logs.get(id)?.slice(-(tailLines ?? 80)) ?? []);
  });
  events.on(CHANNELS.LOGS_SUBSCRIBE, (raw) => {
    const { processId, subscriberId, tailLines, reply } = raw as LogsSubscribePayload;
    subscriptions.set(subscriberId, processId);
    reply({ ok: true, initialLines: logs.get(processId)?.slice(-(tailLines ?? 80)) ?? [] });
  });
  events.on(CHANNELS.LOGS_UNSUBSCRIBE, (raw) => {
    subscriptions.delete((raw as LogsUnsubscribePayload).subscriberId);
  });
  function append(text: string | string[], id = "api") {
    const values = Array.isArray(text) ? text : [text];
    const lines = values.map((value) => ({ type: "stdout" as const, text: value }));
    logs.get(id)?.push(...lines);
    events.emit(CHANNELS.OUTPUT_CHANGED, { id, appendedText: lines });
    for (const [subscriberId, processId] of subscriptions) {
      if (processId === id) events.emit(CHANNELS.LOGS_CHUNK, { subscriberId, processId, lines });
    }
  }
  let closed = 0;
  const overlay = (host = tui) =>
    new LogOverlayComponent({ events, theme, tui: host, config, onClose: () => closed++ });
  return { events, processes, logs, config, subscriptions, append, overlay, closed: () => closed };
}

function mountDock(events: ReturnType<typeof createEventBus>) {
  const widgets = new Map<string, Widget>();
  const ctx = {
    hasUI: true,
    ui: {
      setWidget(key: string, factory?: (tui: TUI, theme: Theme) => Widget) {
        if (factory) widgets.set(key, factory(tui, theme));
        else widgets.delete(key);
      },
    },
  } as unknown as ExtensionContext;
  const dock = setupDockWidgets(ctx, events)!;
  return { dock, widgets, panel: () => widgets.get("processes-dock")! };
}

describe("process log surfaces", () => {
  test("touch scroll pauses streamed output, resumes at bottom and shares the Vim viewport", () => {
    const f = fixture();
    const view = f.overlay();
    const tree = view.renderTsp(phone);
    expect(tree.k).toBe("overlay");
    expect(tree.p?.size).toBe("full");
    expect(nodes(tree).some((n) => n.k === "rows")).toBe(false);
    expect(JSON.stringify(tree)).not.toContain("\\u001b");
    const scroll = () => find(view.renderTsp(phone), "scroll");
    expect(scroll().p).toMatchObject({ report: true, stick: "end", pinned: true });
    expect(scroll().p?.role).toBe("mpi.dlg.console-body");
    const move = (top: number, height: number) =>
      view.handleTspEvent({
        ev: "scroll",
        id: scroll().id,
        value: { top, view: { h: 200 }, content: { h: height } },
      });
    expect(move(400, 1600)).toBe(true);
    view.handleInput("l");
    expect(JSON.stringify(scroll())).toContain("worker:79");
    view.handleInput("h");
    expect(JSON.stringify(scroll())).not.toContain("api:0 ");
    f.append("waiting");
    expect(scroll().p?.pinned).toBe(false);
    expect(view.render(120).join("\n")).not.toContain("waiting");
    expect(move(1420, 1620)).toBe(true);
    f.append("now visible");
    expect(scroll().p?.pinned).toBe(true);
    expect(view.render(120).join("\n")).toContain("now visible");
    view.handleInput("k");
    expect(scroll().p?.pinned).toBe(false);
    view.handleInput("j");
    expect(scroll().p?.pinned).toBe(true);
    const pinnedId = scroll().id;
    view.handleInput("g");
    expect(scroll().id).not.toBe(pinnedId);
    expect(view.render(120).join("\n")).toContain("api:0 ");
    view.handleInput("\x06");
    expect(view.render(120).join("\n")).not.toContain("api:0 ");
    view.handleInput("\x02");
    expect(view.render(120).join("\n")).toContain("api:0 ");
    view.handleInput("G");
    expect(scroll().p?.pinned).toBe(true);
    click(view, "follow", phone);
    f.append("paused");
    expect(scroll().p?.pinned).toBe(false);
    click(view, "follow", phone);
    expect(scroll().p?.pinned).toBe(true);
    view.dispose();
  });

  test("search input owns typing, range edits, undo and focus; tab changes keep per-process state", () => {
    const f = fixture();
    const view = f.overlay();
    const tree = () => view.renderTsp(desktop);
    const tabs = find(tree(), "tabs");
    expect(tabs.p?.active).toBe("api");
    click(view, "search");
    const input = () => find(tree(), "input");
    const id = input().id;
    expect(view.getTspFocusId()).toBe(id);
    view.handleInput("q");
    expect(view.handleTspEvent({ ev: "edit", id, from: 1, to: 1, text: "uery", cursor: 2 })).toBe(
      true,
    );
    expect(input().p).toMatchObject({ text: "query", cursor: 2 });
    view.handleTspEvent({ ev: "edit", id, from: 2, to: 4, text: "bad" });
    view.handleTspEvent({ ev: "undo", id });
    expect(input().p).toMatchObject({ text: "query", cursor: 2 });
    click(view, "apply");
    expect(view.getTspFocusId()).not.toBe(id);
    expect(JSON.stringify(tree())).toContain("2/2");
    click(view, "next");
    expect(JSON.stringify(tree())).toContain("1/2");
    expect(view.handleTspEvent({ ev: "select", id: tabs.id, item: "worker" })).toBe(true);
    expect([...f.subscriptions.values()]).toEqual(["worker"]);
    expect(JSON.stringify(tree())).not.toContain("1/2");
    view.handleInput("h");
    expect(JSON.stringify(tree())).toContain("1/2");
    view.handleInput("N");
    expect(JSON.stringify(tree())).toContain("2/2");
    view.handleInput("\x1b");
    click(view, "stream");
    expect(JSON.stringify(tree())).not.toContain("api:40 ");
    click(view, "wrap");
    expect(view.render(120).join("\n")).toContain("wrap");
    const picker = find(view.renderTsp(phone), "select");
    expect(view.handleTspEvent({ ev: "change", id: picker.id, value: "worker" })).toBe(true);
    f.processes[0]!.startTime = 1;
    f.events.emit(CHANNELS.CHANGED, { reason: "updated" });
    expect(find(tree(), "tabs").p?.active).toBe("worker");
    view.handleInput("q");
    expect(f.closed()).toBe(1);
    expect(f.subscriptions.size).toBe(0);
    expect(view.handleTspEvent({ ev: "select", id: tabs.id, item: "api" })).toBe(false);
    expect(f.subscriptions.size).toBe(0);
  });

  test("a paused tab keeps its search and receives repeated output through exit exactly once", () => {
    const f = fixture();
    const view = f.overlay();
    try {
      for (const key of "/query\r") view.handleInput(key);
      const apiRows = () => view.render(120).flatMap((line) => line.match(/api:\d+/g) ?? []);
      const before = apiRows();
      expect(before).toContain("api:40");
      f.append("query repeat");
      view.handleInput("l");
      expect([...f.subscriptions.values()]).toEqual(["worker"]);
      f.append("worker only", "worker");
      f.events.emit(CHANNELS.OUTPUT_CHANGED, { id: "api", droppedLines: 7 });
      f.append(["query repeat", "api final line"]);
      const api = f.processes[0]!;
      api.status = "exited";
      f.events.emit(CHANNELS.ENDED, api);
      f.events.emit(CHANNELS.CHANGED, { reason: "ended" });
      expect(view.render(120).join("\n")).toContain("worker only");
      f.config.output.defaultTailLines = 2;
      view.handleInput("l");
      expect([...f.subscriptions.values()]).toEqual(["api"]);
      expect(apiRows()).toEqual(before);
      expect(view.render(120).join("\n")).toContain("2/4");
      view.handleInput("G");
      const lines = logSpans(view.renderTsp(desktop)).map((span) => span.t.trim());
      expect(lines.slice(-5)).toEqual([
        "api:79 ready",
        "query repeat",
        "… 7 lines dropped (output too fast)",
        "query repeat",
        "api final line",
      ]);
      expect(lines).toHaveLength(84);
    } finally {
      view.dispose();
    }
  });

  test("trimming a full buffer preserves the paused touch and keyboard viewport", () => {
    const f = fixture();
    f.config.processList.maxPreviewLines = 8;
    f.config.output.defaultTailLines = 200;
    f.logs.set(
      "api",
      Array.from({ length: 200 }, (_, i) => ({ type: "stdout", text: `row-${i}` })),
    );
    const view = f.overlay();
    try {
      const scroll = find(view.renderTsp(phone), "scroll");
      const move = {
        ev: "scroll",
        id: scroll.id,
        value: { top: 1520, view: { h: 80 }, content: { h: 2000 } },
      };
      expect(view.handleTspEvent(move)).toBe(true);
      const rows = () => view.render(120).flatMap((line) => line.match(/row-\d+/g) ?? []);
      const expected = Array.from({ length: 8 }, (_, i) => `row-${152 + i}`);
      expect(rows()).toEqual(expected);
      f.append(Array.from({ length: 25 }, (_, i) => `row-${200 + i}`));
      expect(rows()).toEqual(expected);
      const tree = view.renderTsp(phone);
      expect(find(tree, "scroll").p?.pinned).toBe(false);
      expect(
        logSpans(tree)
          .slice(0, 8)
          .map((span) => span.t.trim()),
      ).toEqual(expected);
      expect(view.handleTspEvent(move)).toBe(false);
      view.handleInput("G");
      expect(rows().at(-1)).toBe("row-224");
    } finally {
      view.dispose();
    }
  });

  for (const pending of [false, true]) {
    test(`byte trim counts only wrapped stdout rows and preserves the search hit (pending=${pending})`, () => {
      const f = fixture();
      const lines = Array.from(
        { length: 20 },
        (_, i): ProcessLogLine => ({
          type: i % 2 ? "stdout" : "stderr",
          text: `row-${i} ${[1, 3, 11, 17].includes(i) ? "hit" : "ok"}${i === 1 ? "x".repeat(70) : ""}`,
        }),
      );
      const bytes = (count: number) =>
        lines.slice(0, count).reduce((sum, line) => sum + line.text.length, 0);
      f.config.output.maxOutputBytes = bytes(20);
      f.config.processList.maxPreviewLines = 5;
      f.logs.set("api", lines);
      const view = f.overlay();
      try {
        view.renderTsp(phone);
        for (const key of "sw/hit\rN") view.handleInput(key);
        if (!pending) expect(logSpans(view.renderTsp(phone))[2]?.t.trim()).toBe("row-11 hit");
        f.append("z".repeat(bytes(5)));
        const tree = view.renderTsp(phone);
        const spans = logSpans(tree);
        expect(spans[2]).toMatchObject({ t: "\nrow-11 hit", s: "accent" });
        expect(JSON.stringify(tree)).toContain("1/2");
        view.handleInput("n");
        expect(
          logSpans(view.renderTsp(phone))
            .find((span) => span.s === "accent")
            ?.t.trim(),
        ).toBe("row-17 hit");
      } finally {
        view.dispose();
      }
    });
  }

  test("an empty log panel cannot capture q in a hidden search field", () => {
    const f = fixture();
    const view = f.overlay();
    try {
      f.processes.length = 0;
      f.events.emit(CHANNELS.CHANGED, { reason: "cleared" });
      view.handleInput("/");
      expect(find(view.renderTsp(phone), "empty")).toBeDefined();
      const focus = view.getTspFocusId();
      view.handleInput("q");
      expect(f.closed()).toBe(1);
      expect(focus).toBeNull();
    } finally {
      view.dispose();
    }
  });

  test("narrow logs never route q to a hidden search input", () => {
    for (const editing of [false, true]) {
      const f = fixture();
      const terminal = { columns: 120, rows: 30 };
      const view = f.overlay({ ...tui, terminal } as unknown as TUI);
      try {
        view.render(108);
        if (editing) view.handleInput("/");
        terminal.columns = 64;
        expect(view.render(57).join("\n")).toContain("Terminal size too small");
        if (!editing) view.handleInput("/");
        expect(view.getTspFocusId()).toBeNull();
        view.handleInput("q");
        expect(f.closed()).toBe(1);
        expect(f.subscriptions.size).toBe(0);
      } finally {
        view.dispose();
      }
    }
  });

  test("native log help closes without dismissing the parent", () => {
    const f = fixture();
    const stack: Widget[] = [];
    const view = f.overlay({
      ...tui,
      showOverlay(component: Widget) {
        stack.push(component);
        return { hide: () => stack.pop() };
      },
    } as unknown as TUI);
    try {
      view.renderTsp(phone);
      view.handleInput("?");
      const help = stack[0]!;
      expect(help.getTspFocusId()).toBeNull();
      expect(help.renderTsp(desktop).p?.size).toBe("lg");
      const sheet = help.renderTsp(phone);
      expect(sheet.p?.size).toBe("full");
      expect(find(sheet, "kv").p?.items).toContainEqual({ k: "j / k", v: "line down / up" });
      expect(help.handleTspEvent({ ev: "action", id: "mpi.ps.logs.close", act: "close" })).toBe(
        false,
      );
      click(help, "close", phone);
      expect(stack).toHaveLength(0);
      expect(f.closed()).toBe(0);
      view.handleInput("?");
      const reopened = stack[0]!;
      const id = reopened.renderTsp(desktop).id;
      expect(reopened.handleTspEvent({ ev: "action", id, act: "close" })).toBe(true);
      expect(stack).toHaveLength(0);
      expect(f.closed()).toBe(0);
    } finally {
      view.dispose();
    }
  });

  test("classic shortcuts reopen after q and close with the parent", () => {
    const f = fixture();
    const stack: Component[] = [];
    const view = f.overlay({
      ...tui,
      showOverlay(component: Component) {
        stack.push(component);
        return { hide: () => stack.pop() };
      },
    } as unknown as TUI);
    try {
      view.handleInput("?");
      const help = stack.at(-1)?.render(72).join("\n");
      expect(help).toContain("keybinds");
      expect(help).toContain("line down / up");
      stack.at(-1)?.handleInput?.("q");
      expect(stack).toHaveLength(0);
      expect(f.closed()).toBe(0);
      view.handleInput("?");
      expect(stack).toHaveLength(1);
    } finally {
      view.dispose();
    }
    expect(stack).toHaveLength(0);
  });

  test("clear shows empty state; finishing the last live process closes and unsubscribes once", () => {
    const f = fixture();
    const view = f.overlay();
    const api = f.processes[0]!;
    f.processes.length = 0;
    f.events.emit(CHANNELS.CHANGED, { reason: "cleared" });
    expect(find(view.renderTsp(phone), "empty")).toBeDefined();
    expect(f.subscriptions.size).toBe(0);
    f.processes.push({ ...api, status: "exited", success: true });
    f.events.emit(CHANNELS.CHANGED, { reason: "updated" });
    view.dispose();
    expect(f.closed()).toBe(1);
    expect(f.subscriptions.size).toBe(0);
  });

  for (const isTsp of [false, true]) {
    test(`dock hides when empty and returns on the next start (TSP=${isTsp})`, () => {
      const f = fixture();
      const saved = f.processes.splice(0);
      const widgets = new Map<string, Widget & { handleMouse(event: { type: string }): unknown }>();
      const ctx = {
        hasUI: true,
        ui: {
          isTsp,
          setWidget(
            key: string,
            factory?: (
              tui: TUI,
              theme: Theme,
            ) => Widget & { handleMouse(event: { type: string }): unknown },
          ) {
            if (factory) widgets.set(key, factory(tui, theme));
            else widgets.delete(key);
          },
        },
      } as unknown as ExtensionContext;
      const dock = setupDockWidgets(ctx, f.events)!;
      const line = () => {
        expect([...widgets.keys()]).toEqual(["processes-status"]);
        const parts = widgets.get("processes-status")!.render(90);
        expect(parts).toHaveLength(1);
        return parts[0];
      };
      expect(widgets.size).toBe(0);
      dock.actions.expand();
      expect(widgets.size).toBe(0);
      f.processes.push(saved[0]!);
      f.events.emit(CHANNELS.STARTED, saved[0]);
      dock.refresh();
      expect(line()).toContain("api-service");
      widgets.get("processes-status")!.handleMouse({ type: "click" });
      expect([...widgets.keys()]).toEqual(["processes-dock"]);
      f.processes.push(saved[1]!);
      f.events.emit(CHANNELS.STARTED, saved[1]);
      dock.refresh();
      expect([...widgets.keys()]).toEqual(["processes-dock"]);
      dock.actions.collapse();
      expect(line()).toContain("worker-service");
      dock.actions.expand();
      for (const proc of f.processes) {
        proc.status = "exited";
        proc.success = true;
        proc.exitCode = 0;
      }
      dock.refresh();
      expect(line()).toContain("2 done");
      dock.actions.expand();
      f.processes.splice(0);
      dock.refresh();
      expect(widgets.size).toBe(0);
      f.config.widget.dockDefaultState = "expanded";
      f.events.emit(CHANNELS.CONFIG_CHANGED, {});
      expect(widgets.size).toBe(0);
      const next = {
        ...saved[0]!,
        id: "restarted",
        status: "running" as const,
        success: null,
        exitCode: null,
      };
      f.processes.push(next);
      f.events.emit(CHANNELS.STARTED, next);
      dock.refresh();
      expect([...widgets.keys()]).toEqual(["processes-dock"]);
      dock.dispose();
      expect(widgets.size).toBe(0);
    });
  }

  test("Tern projects one clickable status strip and restores it when the dock closes", () => {
    const f = fixture();
    type Strip = {
      render(width: number): readonly string[];
      handleMouse(event: { type: string }): unknown;
    };
    const widgets = new Map<string, Strip>();
    const ctx = {
      hasUI: true,
      ui: {
        isTsp: true,
        setWidget(key: string, factory?: (tui: TUI, theme: Theme) => Strip) {
          if (factory) widgets.set(key, factory(tui, theme));
          else widgets.delete(key);
        },
      },
    } as unknown as ExtensionContext;
    const dock = setupDockWidgets(ctx, f.events)!;
    dock.actions.close();
    f.config.widget.showStatusWidget = false;
    f.events.emit(CHANNELS.CONFIG_CHANGED, {});
    expect(widgets.has("processes-status")).toBe(false);
    f.config.widget.showStatusWidget = true;
    f.events.emit(CHANNELS.CONFIG_CHANGED, {});
    const strip = widgets.get("processes-status")!;
    expect(strip.render(92)).toHaveLength(1);
    expect(strip.render(92)[0]).toContain("worker-service");
    expect(strip.render(92)[0]).toContain("1 done");
    expect(strip.handleMouse({ type: "click" })).toMatchObject({ handled: true });
    expect(widgets.has("processes-dock")).toBe(true);
    expect(widgets.has("processes-status")).toBe(false);
    dock.actions.close();
    expect(widgets.get("processes-status")?.render(38)).toHaveLength(1);
    dock.dispose();
    expect(widgets.size).toBe(0);
    expect(strip.handleMouse({ type: "click" })).toBeUndefined();
  });

  test("dock expands on the first start before the throttled refresh", () => {
    const f = fixture();
    const [api] = f.processes.splice(0);
    const { dock, panel, widgets } = mountDock(f.events);
    try {
      f.processes.push(api!);
      f.events.emit(CHANNELS.STARTED, api);
      f.events.emit(CHANNELS.CHANGED, { reason: "started" });
      dock.actions.expand();
      expect([...widgets.keys()]).toEqual(["processes-dock"]);
      expect(find(panel().renderTsp(desktop), "tabs").p?.active).toBe("all-running");
      expect(panel().render(120).join("\n")).toContain("api:79");
    } finally {
      dock.dispose();
    }
  });

  test("a collapsed pinned dock follows only its process without a live subscription", () => {
    const f = fixture();
    f.config.widget.showStatusWidget = false;
    const { dock, panel } = mountDock(f.events);
    try {
      dock.actions.expand();
      dock.actions.setFocus("api");
      click(panel(), "collapse");
      expect(f.subscriptions.size).toBe(0);
      f.append(["first update", "latest update"]);
      f.append("worker only", "worker");
      expect(panel().render(120).join("\n")).toContain("latest update");
      const tree = JSON.stringify(panel().renderTsp(phone));
      expect(tree).toContain("first update");
      expect(tree).not.toContain("worker only");
      click(panel(), "expand");
      f.append("live update");
      expect(panel().render(120).join("\n")).toContain("live update");
      expect([...f.subscriptions.values()]).toEqual(["api"]);
    } finally {
      dock.dispose();
    }
  });

  test("status opens dock; pin changes stream ownership, collapse and disposal detach widgets", () => {
    const f = fixture();
    const { dock, widgets, panel } = mountDock(f.events);
    const status = widgets.get("processes-status")!;
    expect(status.getTspFocusId()).toBeNull();
    const bar = status.renderTsp(desktop);
    expect(bar.k).toBe("status");
    expect(bar.c?.every((child) => child.k === "seg")).toBe(true);
    expect(JSON.stringify(bar)).toContain("1 done");
    expect(widgets.has("processes-dock")).toBe(false);
    f.config.widget.showStatusWidget = false;
    f.events.emit(CHANNELS.CONFIG_CHANGED, {});
    expect(JSON.stringify(panel().renderTsp(phone))).toContain("worker:79");
    expect(nodes(panel().renderTsp(phone)).some((n) => n.p?.role === "mpi.dlg.console-body")).toBe(
      true,
    );
    click(panel(), "expand", phone);
    const tabs = find(panel().renderTsp(desktop), "tabs");
    expect(panel().handleTspEvent({ ev: "select", id: tabs.id, item: "build" })).toBe(false);
    expect(panel().handleTspEvent({ ev: "select", id: tabs.id, item: "api" })).toBe(true);
    expect(dock.actions.getFocusedProcessId()).toBe("api");
    expect([...f.subscriptions.values()]).toEqual(["api"]);
    f.append("live packet");
    expect(JSON.stringify(panel().renderTsp(desktop))).toContain("live packet");
    expect(panel().render(120).join("\n")).toContain("live packet");
    click(panel(), "collapse");
    expect(f.subscriptions.size).toBe(0);
    click(panel(), "expand");
    const picker = find(panel().renderTsp(phone), "select");
    expect(panel().handleTspEvent({ ev: "change", id: picker.id, value: "worker" })).toBe(true);
    expect([...f.subscriptions.values()]).toEqual(["worker"]);
    click(panel(), "unpin", phone);
    expect(dock.actions.getFocusedProcessId()).toBeNull();
    click(panel(), "close");
    expect(widgets.has("processes-dock")).toBe(false);
    f.config.widget.showStatusWidget = true;
    f.events.emit(CHANNELS.CONFIG_CHANGED, {});
    click(widgets.get("processes-status")!, "expand", phone);
    expect(panel().getTspFocusId()).toBeNull();
    const lastPanel = panel();
    dock.dispose();
    f.events.emit(CHANNELS.CHANGED, { reason: "updated" });
    expect(lastPanel.handleTspEvent({ ev: "select", id: tabs.id, item: "api" })).toBe(false);
    expect(widgets.size).toBe(0);
    expect(f.subscriptions.size).toBe(0);
  });
});
