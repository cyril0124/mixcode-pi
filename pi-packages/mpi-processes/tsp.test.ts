import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { EventBus, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { openOverview } from "./extensions/processes/commands/overview.js";
import { OverviewComponent } from "./extensions/processes/components/overview-component.js";
import { DEFAULT_CONFIG } from "./extensions/processes/config/defaults.js";
import {
  CHANNELS,
  type CommandClearPayload,
  type CommandKillPayload,
  type CommandPinPayload,
  type CommandWritePayload,
  type RequestCombinedOutputPayload,
  type RequestConfigPayload,
  type RequestListPayload,
} from "./extensions/shared/protocol/index.js";
import type { ProcessInfo } from "./src/types.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function processInfo(index: number): ProcessInfo {
  return {
    id: `proc_${index}`,
    name: index === 2 ? "queue-worker" : `task-${index}`,
    pid: 100 + index,
    command: `run task-${index}`,
    cwd: "/work",
    startTime: 1000 - index,
    endTime: index === 12 ? 2000 : null,
    status: index === 12 ? "exited" : "running",
    exitCode: index === 12 ? 1 : null,
    success: index === 12 ? false : null,
    stdoutFile: "",
    stderrFile: "",
    endReason: null,
    signal: null,
    errorMessage: null,
  };
}

type Node = ReturnType<OverviewComponent["renderTsp"]>;

function flatten(node: Node): Node[] {
  return [node, ...(node.c ?? []).flatMap(flatten)];
}

function overview(cols = 120, touch = false, config = DEFAULT_CONFIG) {
  const emitter = new EventEmitter();
  const events: EventBus = {
    emit: (channel, payload) => emitter.emit(channel, payload),
    on(channel, handler) {
      emitter.on(channel, handler);
      return () => emitter.off(channel, handler);
    },
  };
  const processes = Array.from({ length: 12 }, (_, i) => processInfo(i + 1));
  const calls: string[] = [];
  const ui = {
    renders: 0,
    help: undefined as Component | undefined,
    pinnedId: null as string | null,
  };
  const tui = {
    terminal: { rows: 36, columns: cols },
    requestRender() {
      ui.renders++;
    },
    showOverlay(component: Component) {
      ui.help = component;
      return {
        hide: () => {
          ui.help = undefined;
        },
      };
    },
  } as unknown as TUI;
  events.on(CHANNELS.REQUEST_CONFIG, (raw) => (raw as RequestConfigPayload).reply(config));
  events.on(CHANNELS.REQUEST_LIST, (raw) => (raw as RequestListPayload).reply(processes));
  events.on(CHANNELS.REQUEST_COMBINED_OUTPUT, (raw) => {
    const { id, tailLines, reply } = raw as RequestCombinedOutputPayload;
    const lines = Array.from({ length: 150 }, (_, i) => ({
      type: "stdout" as const,
      text: `\x1b[32m${id}:line-${i + 1}\x1b[0m`,
    }));
    reply(lines.slice(-(tailLines ?? lines.length)));
  });
  events.on(CHANNELS.COMMAND_PIN, (raw) => {
    const { id, reply } = raw as CommandPinPayload;
    calls.push(`pin:${id}`);
    ui.pinnedId = id;
    reply({ ok: true });
  });
  const offKill = events.on(CHANNELS.COMMAND_KILL, (raw) => {
    const { id, reply } = raw as CommandKillPayload;
    calls.push(`stop:${id}`);
    const info = processes.find((entry) => entry.id === id)!;
    info.status = "killed";
    events.emit(CHANNELS.CHANGED, { reason: "updated" });
    reply({ ok: true, info });
  });
  events.on(CHANNELS.COMMAND_CLEAR, (raw) => {
    calls.push("clear");
    const live = processes.filter((entry) => entry.status === "running");
    const count = processes.length - live.length;
    processes.splice(0, processes.length, ...live);
    events.emit(CHANNELS.CHANGED, { reason: "cleared" });
    (raw as CommandClearPayload).reply(count);
  });
  const view = new OverviewComponent({
    config,
    events,
    theme,
    tui,
    getPinnedId: () => ui.pinnedId,
    onClose: () => calls.push("close"),
  });
  const tree = () =>
    view.renderTsp({
      cols,
      rows: 36,
      capabilities: { features: new Set(touch ? ["touch"] : []) },
    });
  const nodes = () => flatten(tree());
  const node = (kind: string) => nodes().find((n) => n.k === kind)!;
  const button = (text: string) => nodes().find((n) => n.k === "button" && n.p?.text === text);
  function click(text: string) {
    const control = button(text);
    expect(control).toBeDefined();
    const { click: act } = control!.p?.actions as { click: string };
    expect(view.handleTspEvent({ ev: "action", id: control!.id, act })).toBe(true);
  }
  function select(item: string, ev = "select") {
    const table = node("table");
    if (table) expect(view.handleTspEvent({ ev, id: table.id, item })).toBe(true);
    else {
      const row = nodes().find((n) => n.id.endsWith(".pick." + item))!;
      expect(row.p?.actions).toEqual({ click: "pick" });
      expect(view.handleTspEvent({ ev: "action", id: row.id, act: "pick" })).toBe(true);
    }
  }
  return {
    view,
    tree,
    nodes,
    node,
    button,
    click,
    select,
    calls,
    processes,
    events,
    ui,
    tui,
    offKill,
  };
}

describe("/ps overview", () => {
  test("stdin targets the selected live process, never a later selection", () => {
    const { tree, view, events, calls, click, select } = overview();
    events.on("processes:command:write", (raw) => {
      const { id, input, reply } = raw as {
        id: string;
        input: string;
        reply(result: { ok: true }): void;
      };
      calls.push(id + ":" + input);
      reply({ ok: true });
    });
    tree();
    click("Stdin");
    const id = view.getTspFocusId()!;
    expect(view.handleTspEvent({ id, ev: "edit", from: 0, to: 0, text: "qx" })).toBe(true);
    select("proc_2");
    expect(view.handleTspEvent({ id, ev: "submit" })).toBe(false);
    click("Stdin");
    for (const c of "qxj") view.handleInput(c);
    click("Send");
    expect(calls).toEqual(["proc_2:qxj\n"]);
    view.render(110);
    for (const c of ["i", "q", "x", "\r"]) view.handleInput(c);
    expect(calls.at(-1)).toBe("proc_2:qx\n");
    view.dispose();
  });
  test("wide split keeps the selected process across refreshes and routes dock and stop actions", async () => {
    const { tree, nodes, node, view, events, processes, calls, click, button } = overview();
    expect(tree().k).toBe("overlay");
    expect(nodes().some((n) => n.k === "rows")).toBe(false);
    expect(nodes().find((n) => n.p?.role === "mpi.dlg.columns")?.c).toHaveLength(2);
    expect(JSON.stringify(tree())).not.toContain("\\u001b");
    view.handleInput("j");
    processes.unshift(processInfo(0));
    events.emit(CHANNELS.CHANGED, { reason: "updated" });
    expect(node("table").p?.selected).toBe("proc_2");
    expect(JSON.stringify(tree())).toContain("proc_2:line-150");
    expect(nodes().find((n) => n.id.endsWith(".output"))?.p?.role).toBe("mpi.dlg.console-body");
    expect(nodes().find((n) => n.id.endsWith(".identity"))?.p?.text).toBe("queue-worker");
    click("Pin");
    await Promise.resolve();
    click("Unpin");
    await Promise.resolve();
    click("Stop");
    expect(node("table").p?.selected).toBe("proc_2");
    expect(button("Stop")).toBeUndefined();
    expect(button("Pin")).toBeUndefined();
    click("Clear finished");
    expect(JSON.stringify(tree())).not.toContain("queue-worker");
    click("Close");
    expect(calls).toEqual(["pin:proc_2", "pin:null", "stop:proc_2", "clear", "close"]);
  });

  test("native edits and keyboard share focus, cursor, undo and filtering without firing commands", () => {
    const { node, view, calls, tree } = overview();
    const id = node("input").id;
    view.handleInput("/");
    expect(view.getTspFocusId()).toBe(id);
    view.handleInput("q");
    expect(view.handleTspEvent({ ev: "edit", id, from: 1, to: 1, text: "ueue", cursor: 3 })).toBe(
      true,
    );
    expect(node("input").p).toMatchObject({ text: "queue", cursor: 3 });
    expect(node("table").p?.rows).toHaveLength(1);
    view.handleInput("x");
    expect(node("input").p).toMatchObject({ text: "quexue", cursor: 4 });
    expect(node("empty")).toBeDefined();
    expect(view.handleTspEvent({ ev: "undo", id })).toBe(true);
    expect(node("input").p).toMatchObject({ text: "queue", cursor: 3 });
    expect(view.handleTspEvent({ ev: "submit", id })).toBe(true);
    expect(view.getTspFocusId()).toBeNull();
    expect(node("table").p?.selected).toBe("proc_2");
    expect(view.handleTspEvent({ ev: "action", id, act: "clear" })).toBe(true);
    expect(view.handleTspEvent({ ev: "select", id: node("tabs").id, item: "finished" })).toBe(true);
    expect(node("table").p?.selected).toBe("proc_12");
    expect(JSON.stringify(tree())).toContain("failed");
    expect(calls).toEqual([]);
    view.dispose();
  });

  for (const [cols, touch] of [
    [40, false],
    [120, true],
  ] as const) {
    test(`compact ${cols} columns: tap, read older logs, pause live output, resume and go back`, () => {
      const { view, events, calls, tree, click, select } = overview(cols, touch);
      const screen = () => JSON.stringify(tree());
      expect(screen()).not.toContain("line-150");
      click("Next");
      expect(screen()).toContain("run task-10");
      expect(
        view.handleTspEvent({ ev: "action", id: "mpi.processes.ov.pick.stale", act: "pick" }),
      ).toBe(false);
      select("proc_10");
      expect(screen()).not.toContain(".pick.proc_10");
      expect(screen()).toContain("proc_10:line-150");
      click("Logs");
      view.handleInput("g");
      expect(screen()).toContain("proc_10:line-1\\n");
      view.handleInput("\x06");
      expect(screen()).not.toContain("proc_10:line-1\\n");
      view.handleInput("\x02");
      expect(screen()).toContain("proc_10:line-1\\n");
      view.handleInput("G");
      click("Pause");
      events.emit(CHANNELS.OUTPUT_CHANGED, {
        id: "proc_10",
        appendedText: [{ type: "stderr", text: "new failure" }],
      });
      expect(screen()).not.toContain("new failure");
      click("Follow");
      expect(screen()).toContain("new failure");
      click("Back");
      expect(screen()).toContain("new failure");
      view.handleInput("q");
      const selected = () => flatten(tree()).find((n) => n.p?.mark === "selected")?.id;
      expect(selected()).toEndWith(".pick.proc_10");
      view.handleInput("l");
      expect(screen()).not.toContain(".pick.proc_10");
      view.handleInput("h");
      expect(selected()).toEndWith(".pick.proc_10");
      view.handleInput("q");
      expect(calls).toEqual(["close"]);
    });
  }

  test("classic narrow view blocks hidden commands and editing until resized, but can close", () => {
    const { view, events, calls } = overview();
    events.on(CHANNELS.COMMAND_WRITE, () => calls.push("write"));
    expect(view.render(35).join("\n")).toContain("Terminal too small");
    for (const key of ["x", "c", "\r", "i", "a", "\r"]) view.handleInput(key);
    expect(calls).toEqual([]);
    view.render(110);
    view.handleInput("i");
    view.handleInput("a");
    view.render(35);
    for (const key of ["b", "\r"]) view.handleInput(key);
    expect(calls).toEqual([]);
    expect(view.render(110).join("\n")).toContain("stdin > ");
    view.render(35);
    view.handleInput("q");
    expect(calls).toEqual(["close"]);
    const second = overview();
    second.view.render(35);
    second.view.handleInput("\x1b");
    expect(second.calls).toEqual(["close"]);
  });

  test("desktop stdin stays visible and focused through compact resize and native edit", () => {
    const { view, click, events, calls } = overview();
    events.on(CHANNELS.COMMAND_WRITE, (raw) => {
      const { id, input, reply } = raw as CommandWritePayload;
      calls.push(id + ":" + input);
      reply({ ok: true });
    });
    click("Stdin");
    const id = view.getTspFocusId()!;
    expect(view.handleTspEvent({ ev: "edit", id, text: "abc", from: 0, to: 0 })).toBe(true);
    const compact = () => flatten(view.renderTsp({ cols: 40, rows: 24 }));
    expect(compact().find((n) => n.id === id)?.p).toMatchObject({ text: "abc", cursor: 3 });
    expect(view.getTspFocusId()).toBe(id);
    view.handleInput("q");
    expect(compact().find((n) => n.id === id)?.p).toMatchObject({ text: "abcq", cursor: 4 });
    view.handleInput("\r");
    expect(view.getTspFocusId()).toBeNull();
    expect(compact().some((n) => n.id.endsWith(".back"))).toBe(true);
    expect(calls).toEqual(["proc_1:abcq\n"]);
    view.dispose();
  });

  test("reopening /ps reads live dock pins, including changes outside the overview", async () => {
    const { view, ui, events, tui, calls } = overview();
    view.render(110);
    view.handleInput("\r");
    view.handleInput("q");
    const ctx = {
      mode: "tui",
      ui: {
        custom(
          factory: (tui: TUI, theme: Theme, keys: unknown, done: () => void) => OverviewComponent,
        ) {
          const reopened = factory(tui, theme, {}, () => {});
          expect(reopened.render(110).join("\n")).toContain("unpin");
          const tree = () => flatten(reopened.renderTsp({ cols: 120, rows: 36 }));
          expect(tree().some((n) => n.p?.text === "Unpin")).toBe(true);
          ui.pinnedId = "proc_2";
          expect(tree().some((n) => n.p?.text === "Pin")).toBe(true);
          reopened.handleInput("j");
          reopened.handleInput("\r");
          reopened.handleInput("q");
          return "closed";
        },
      },
    } as unknown as ExtensionCommandContext;
    await openOverview("", ctx, { events, registerOverlay: () => () => {} }, () => ui.pinnedId);
    expect(calls).toEqual(["pin:proc_1", "close", "pin:null"]);
  });

  test("configured process and preview pages work in classic, desktop and touch layouts", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.processList = { maxVisibleProcesses: 2, maxPreviewLines: 3 };
    const { view, node, click, nodes } = overview(120, false, config);
    const classic = view.render(110).join("\n");
    expect(classic).toContain("queue-worker");
    expect(classic).not.toContain("task-3");
    expect(classic.match(/:line-/g)).toHaveLength(3);
    expect(node("table").p?.rows).toHaveLength(2);
    click("Next");
    expect(node("table").p?.selected).toBe("proc_3");
    expect(nodes().find((n) => n.id.endsWith(".output"))?.p?.text).toBe(
      "proc_3:line-148\nproc_3:line-149\nproc_3:line-150",
    );
    click("Previous");
    expect(node("table").p?.selected).toBe("proc_1");
    const compact = () => flatten(view.renderTsp({ cols: 40, rows: 30 }));
    expect(compact().filter((n) => n.p?.role === "mpi.dlg.option")).toHaveLength(2);
    view.handleInput("G");
    expect(compact().find((n) => n.p?.mark === "selected")?.id).toEndWith(".pick.proc_12");
    expect(view.render(110).join("\n")).toContain("task-12");
    view.dispose();
  });

  test("large display limits do not reserve thousands of blank rows for two processes", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.processList = { maxVisibleProcesses: 1200, maxPreviewLines: 1200 };
    const { view, processes, events, tui } = overview(120, false, config);
    processes.splice(2);
    events.emit(CHANNELS.CHANGED, { reason: "updated" });
    const rows = view.render(110);
    expect(rows.length).toBeLessThanOrEqual(tui.terminal.rows);
    expect(rows.join("\n")).toContain("proc_1:line-150");
    expect(rows.join("\n")).toContain("queue-worker");
    view.dispose();
  });

  test("opening a process or logs honors follow settings and evicts old output at the configured limit", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.processList.maxPreviewLines = 3;
    config.output.maxOutputLines = 6;
    config.follow.enabledByDefault = false;
    const { view, click, button, nodes, events } = overview(120, false, config);
    const output = () => nodes().find((n) => n.id.endsWith(".output"))?.p?.text;
    expect(button("Follow")).toBeDefined();
    view.handleInput("j");
    expect(button("Follow")).toBeDefined();
    click("Logs");
    expect(button("Follow")).toBeDefined();
    expect(output()).toBe("proc_2:line-148\nproc_2:line-149\nproc_2:line-150");
    events.emit(CHANNELS.OUTPUT_CHANGED, {
      id: "proc_2",
      appendedText: [
        { type: "stdout", text: "line-151" },
        { type: "stdout", text: "line-152" },
      ],
    });
    expect(output()).not.toContain("line-151");
    view.handleInput("g");
    expect(output()).toBe("proc_2:line-147\nproc_2:line-148\nproc_2:line-149");
    click("Follow");
    expect(output()).toBe("proc_2:line-150\nline-151\nline-152");
    view.dispose();
  });

  test("classic Ctrl+J/K moves the selection while the filter keeps text focus", () => {
    const { view, calls } = overview();
    const screen = () => view.render(110).join("\n");
    screen();
    view.handleInput("/");
    view.handleInput("\x1b[106;5u");
    expect(screen()).toContain("proc_2:line-150");
    view.handleInput("\x0b");
    expect(screen()).toContain("proc_1:line-150");
    view.handleInput("\n");
    expect(screen()).toContain("proc_2:line-150");
    for (const key of ["q", "u", "e", "\r"]) view.handleInput(key);
    expect(calls).toEqual([]);
    expect(screen()).not.toContain("task-1");
    view.dispose();
  });

  test("classic help reopens after dismissal and closes with its parent", () => {
    const { view, ui } = overview();
    view.render(110);
    view.handleInput("?");
    const first = ui.help!;
    expect(first.render(60).join("\n")).toContain("keybinds");
    first.handleInput?.("q");
    expect(ui.help).toBeUndefined();
    view.handleInput("?");
    expect(ui.help).toBeDefined();
    expect(ui.help).not.toBe(first);
    view.dispose();
    expect(ui.help).toBeUndefined();
  });

  test("classic stop failure is visible without obscuring the filter", async () => {
    const { view, events, processes, offKill } = overview();
    offKill();
    events.on(CHANNELS.COMMAND_KILL, (raw) => {
      (raw as CommandKillPayload).reply({ ok: false, info: processes[0]!, reason: "timeout" });
    });
    view.render(110);
    view.handleInput("x");
    await Promise.resolve();
    expect(view.render(110).join("\n")).toContain("Stop failed: timeout");
    view.handleInput("/");
    expect(view.render(110).join("\n")).toContain("enter apply");
    view.dispose();
  });

  test("late write errors rerender only the mounted target and never replace the filter", () => {
    const { view, events, ui } = overview();
    const pending: CommandWritePayload[] = [];
    events.on(CHANNELS.COMMAND_WRITE, (raw) => pending.push(raw as CommandWritePayload));
    const send = () => {
      for (const key of ["i", "a", "\r"]) view.handleInput(key);
      return pending.shift()!;
    };
    view.render(110);
    const failure = { ok: false, reason: "stdin_closed" } as const;
    const first = send();
    const beforeReply = ui.renders;
    first.reply(failure);
    expect(ui.renders).toBeGreaterThan(beforeReply);
    expect(view.render(110).join("\n")).toContain("Write failed: stdin_closed");
    view.handleInput("/");
    expect(view.render(110).join("\n")).toContain("enter apply");
    view.handleInput("\x1b");
    const stale = send();
    view.handleInput("j");
    const afterMove = ui.renders;
    stale.reply(failure);
    expect(ui.renders).toBe(afterMove);
    expect(view.render(110).join("\n")).not.toContain("Write failed");
    const closed = send();
    view.handleInput("q");
    const afterClose = ui.renders;
    closed.reply(failure);
    expect(ui.renders).toBe(afterClose);
  });

  test("classic terminal keeps the original preview, filter and Enter-to-pin behavior", () => {
    const { view, calls } = overview();
    expect(view.render(35).join("\n")).toContain("Terminal too small");
    view.render(110);
    for (const key of ["/", "q", "u", "e", "\r", "\r"]) view.handleInput(key);
    expect(view.render(110).join("\n")).toContain("proc_2:line-150");
    view.handleInput("q");
    expect(calls).toEqual(["pin:proc_2", "close"]);
  });
});
