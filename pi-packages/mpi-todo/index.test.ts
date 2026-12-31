import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import install from "./index.js";

function host(dir: string) {
  const tools: ToolDefinition[] = [];
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const listeners = new Map<string, ((event: object, ctx: ExtensionCommandContext) => unknown)[]>();
  const notices: string[] = [];
  const widgets = new Set<string>();
  let widget:
    | {
        render(width: number): string[];
        renderTsp?: unknown;
        handleMouse?: (event: object) => unknown;
      }
    | undefined;
  let session = "first";
  const ctx = {
    cwd: dir,
    hasUI: true,
    mode: "tui",
    sessionManager: {
      getSessionId: () => session,
      getSessionFile: () => join(dir, session + ".jsonl"),
    },
    ui: {
      setWidget(name: string, factory?: (tui: object, theme: object) => typeof widget) {
        widget = factory?.(
          { terminal: { rows: 28 } },
          { bold: (s: string) => s, fg: (_: string, s: string) => s },
        );
        if (widget) widgets.add(name);
        else widgets.delete(name);
      },
      notify: (text: string) => notices.push(text),
    },
  } as unknown as ExtensionCommandContext;
  const pi = {
    events: createEventBus(),
    on(name: string, fn: (event: object, ctx: ExtensionCommandContext) => unknown) {
      listeners.set(name, [...(listeners.get(name) ?? []), fn]);
      return () => {};
    },
    registerTool: (tool: ToolDefinition) => tools.push(tool),
    registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) =>
      commands.set(name, command),
  } as unknown as ExtensionAPI;
  async function fire(type: string) {
    for (const fn of listeners.get(type) ?? []) await fn({ type }, ctx);
  }
  return {
    pi,
    tools,
    commands,
    ctx,
    widgets,
    get widget() {
      return widget;
    },
    notices,
    fire,
    async start(id: string) {
      session = id;
      await fire("session_start");
    },
    run: (args: Record<string, unknown>) =>
      tools[0]!.execute("test", args, undefined, undefined, ctx as unknown as ExtensionToolContext),
  };
}

test("padded tool calls preserve a shared plan, including edits made by another session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-todo-shared-"));
  const file = join(dir, "shared.json");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousTasks = process.env.PI_TASKS;
  const first = host(dir);
  const second = host(dir);
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_TASKS = file;
    for (const app of [first, second]) {
      await install(app.pi);
      await app.start("shared");
    }
    const tasks = ["Build", "Verify"];
    const padded = {
      blockedBy: [],
      description: "",
      id: "1",
      owner: "",
      phase: "",
      phases: [{ name: "Release", tasks }],
      status: "in_progress",
      subject: "Release",
      tasks,
    };
    const snapshot = () => readFileSync(file, "utf8");
    await first.run({ ...padded, action: "init" });
    expect(JSON.parse(snapshot()).tasks).toMatchObject([
      { subject: "Build", phase: "Release", status: "in_progress" },
      { subject: "Verify", phase: "Release", status: "pending" },
    ]);
    await second.run({
      action: "update",
      id: "2",
      owner: "reviewer",
      description: "Check logs",
      blockedBy: ["1"],
    });
    const complete = {
      ...padded,
      action: "update",
      id: "2",
      subject: "Verify",
      status: "completed",
    };
    const verbose = {
      ...complete,
      description: "Reported progress",
      phase: "Release",
      owner: "someone else",
      tasks: ["Other"],
      phases: [{ name: "Other", tasks: ["Other"] }],
    };
    const before = snapshot();
    await expect(
      first.run({ action: "update", id: "2", status: "completed", blockedBy: [] }),
    ).rejects.toThrow(/separate/i);
    await expect(
      first.run({
        action: "update",
        id: "2",
        status: "completed",
        subject: "Verify",
        blockedBy: [],
        owner: "",
      }),
    ).rejects.toThrow(/blocked by #1/);
    await expect(first.run(verbose)).rejects.toThrow(/blocked by #1/);
    await expect(first.run(complete)).rejects.toThrow(/blocked by #1/);
    await expect(first.run({ ...padded, action: "init" })).rejects.toThrow(/unfinished tasks/);
    await expect(first.run({ ...padded, action: "remove" })).rejects.toThrow();
    expect(snapshot()).toBe(before);
    await second.run({ action: "update", id: "1", status: "completed" });
    await second.run({ action: "update", id: "2", subject: "Review" });
    const renamed = snapshot();
    await expect(first.run(complete)).rejects.toThrow(/title mismatch/);
    expect(snapshot()).toBe(renamed);
    await first.run({
      action: "update",
      id: "2",
      status: "pending",
      subject: "Review",
      description: "Unrelated",
      owner: "",
      blockedBy: [],
    });
    expect(JSON.parse(snapshot()).tasks[1]).toMatchObject({
      status: "pending",
      description: "Check logs",
      owner: "reviewer",
      blockedBy: ["1"],
    });
    await first.run({ ...verbose, subject: "Review" });
    expect(JSON.parse(snapshot()).tasks[1]).toMatchObject({
      subject: "Review",
      status: "completed",
      owner: "reviewer",
      phase: "Release",
      description: "Check logs",
      blockedBy: ["1"],
    });
  } finally {
    await first.fire("session_shutdown");
    await second.fire("session_shutdown");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousTasks === undefined) delete process.env.PI_TASKS;
    else process.env.PI_TASKS = previousTasks;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one task tool and one command: old package, resume, phase transition, hidden and empty lists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-todo-session-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousTasks = process.env.PI_TASKS;
  const app = host(dir);
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.PI_TASKS;
    const settings = join(dir, "settings.json");
    writeFileSync(settings, JSON.stringify({ packages: ["npm:@tintinweb/pi-tasks@0.9.1"] }));
    await install(app.pi);
    expect(app.tools).toHaveLength(0);
    writeFileSync(
      settings,
      JSON.stringify({ packages: [{ source: "npm:@tintinweb/pi-tasks", extensions: [] }] }),
    );
    await install(app.pi);
    expect(app.tools.map((t) => t.name)).toEqual(["todo"]);
    expect([...app.commands.keys()]).toEqual(["todo"]);
    const command = app.commands.get("todo")!;
    expect((await command.getArgumentCompletions!("con"))?.[0]?.value.trim()).toBe("config");
    expect(await command.getArgumentCompletions!("config")).toBeNull();
    const flags = await command.getArgumentCompletions!("-");
    expect(flags?.map((item) => item.value)).toEqual(["-h", "--help"]);
    expect((await command.getArgumentCompletions!("--h"))?.[0]?.value).toBe("--help");
    for (const flag of ["help", "--help", "-h"]) {
      await command.handler(flag, app.ctx);
      expect(app.notices.at(-1)).toContain("/todo");
    }
    mkdirSync(join(dir, ".pi"));
    writeFileSync(join(dir, ".pi/tasks-config.json"), JSON.stringify({ hideAfterSeconds: 0 }));
    await app.start("first");
    expect(app.widgets.size).toBe(0);
    await app.run({
      action: "init",
      phases: [
        { name: "Build", tasks: ["Code"] },
        { name: "Check", tasks: ["Test", "Review"] },
      ],
    });
    expect(app.widgets.size).toBe(1);
    Object.assign(app.ctx.ui, { isTsp: true });
    await command.handler("collapse", app.ctx);
    const strip = app.widget!;
    expect(strip.renderTsp).toBeUndefined();
    expect(strip.render(50)).toEqual(["Todo  ·  0/3  ·  Code"]);
    const click = { type: "click", button: "left", x: 3, y: 0, width: 50 };
    expect(strip.handleMouse?.(click)).toMatchObject({ handled: true });
    expect(app.widget?.renderTsp).toBeFunction();
    await command.handler("collapse", app.ctx);
    expect(app.widget?.renderTsp).toBeUndefined();
    const panel = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<{ action: "close" }>();
    Object.assign(app.ctx.ui, {
      custom() {
        panel.resolve();
        return exit.promise;
      },
    });
    const opened = command.handler("", app.ctx);
    await panel.promise;
    expect(app.widgets.size).toBe(0);
    await app.run({ action: "update", id: "1", status: "completed" });
    expect(app.widgets.size).toBe(0);
    exit.resolve({ action: "close" });
    await opened;
    expect(app.widgets.size).toBe(1);
    const path = join(dir, ".pi/tasks/tasks-first.json");
    const statuses = () =>
      JSON.parse(readFileSync(path, "utf8")).tasks.map((task: { status: string }) => task.status);
    expect(statuses()).toEqual(["completed", "in_progress", "pending"]);
    expect(app.widget?.render(50)).toEqual(["Todo  ·  1/3  ·  Test"]);
    await app.fire("session_shutdown");
    await app.start("other");
    expect(app.widgets.size).toBe(0);
    await app.start("first");
    expect(app.widgets.size).toBe(1);
    await app.run({ action: "update", id: "2", status: "abandoned" });
    await app.run({ action: "update", id: "3", status: "completed" });
    expect(app.widgets.size).toBe(0);
    expect(statuses()).toEqual(["completed", "abandoned", "completed"]);
    await app.run({ action: "init", tasks: ["Next"] });
    expect(app.widgets.size).toBe(1);
    await app.run({ action: "remove", id: "4" });
    expect(app.widgets.size).toBe(0);
  } finally {
    await app.fire("session_shutdown");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousTasks === undefined) delete process.env.PI_TASKS;
    else process.env.PI_TASKS = previousTasks;
    rmSync(dir, { recursive: true, force: true });
  }
});
