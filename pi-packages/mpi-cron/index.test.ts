/**
 * Multi-tab extension tests for `mpiCron`: each tab gets its own extension
 * factory instance, owns only its own jobs in `cron` tool calls, `/cron stop`,
 * and its `belowEditor` widget, and tabs in different working directories use
 * separate hubs and stores.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { CRON_WIDGET_ID } from "./cron-widget.js";
import { resetCronHubForTests } from "./hub.js";
import mpiCron from "./index.js";

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

type WidgetFactory = (
  _tui: unknown,
  theme: Theme,
) => { render(width: number): string[]; invalidate(): void };

interface FakeTabHarness {
  readonly sessionId: string;
  readonly cwd: string;
  readonly notices: Array<{ message: string; type?: string }>;
  widgetLines(): string[] | undefined;
  start(): Promise<void>;
  shutdown(): Promise<void>;
  callCron(params: Record<string, unknown>): Promise<{ text: string; details: unknown }>;
  runCronCommand(args: string): Promise<void>;
  completions(prefix: string): Array<{ label: string; value: string }> | null;
}

function createFakeTab(cwd: string, sessionId: string): FakeTabHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  let cronTool: ToolDefinition | undefined;
  let cronCommand:
    | {
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
        getArgumentCompletions?: (prefix: string) => Array<{ label: string; value: string }> | null;
      }
    | undefined;

  let currentWidget: string[] | undefined;
  const notices: Array<{ message: string; type?: string }> = [];

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool: ToolDefinition) {
      if (tool.name === "cron") cronTool = tool;
    },
    registerCommand(name: string, def: typeof cronCommand) {
      if (name === "cron") cronCommand = def;
    },
    registerEntryRenderer() {},
    sendUserMessage() {},
    appendEntry() {},
  } as unknown as ExtensionAPI;

  mpiCron(pi);

  const ctx = {
    cwd,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
      getHeader: () => undefined,
      getSessionName: () => sessionId,
      getEntries: () => [],
    },
    ui: {
      setWidget(key: string, content: string[] | WidgetFactory | undefined) {
        if (key !== CRON_WIDGET_ID) return;
        if (content === undefined) {
          currentWidget = undefined;
          return;
        }
        if (Array.isArray(content)) {
          currentWidget = content;
          return;
        }
        currentWidget = content({}, plainTheme).render(100);
      },
      notify(message: string, type?: string) {
        notices.push({ message, type });
      },
    },
    tools: [],
    async executeTool() {
      throw new Error("Unexpected nested tool call");
    },
  } as unknown as ExtensionContext & ExtensionToolContext & ExtensionCommandContext;

  return {
    sessionId,
    cwd,
    notices,
    widgetLines: () => currentWidget,
    async start() {
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ type: "session_start", reason: "startup" }, ctx);
      }
    },
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) {
        await handler({ type: "session_shutdown" }, ctx);
      }
    },
    async callCron(params) {
      if (!cronTool) throw new Error("cron tool not registered");
      const result = await cronTool.execute("call-1", params as never, undefined, undefined, ctx);
      const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      return { text, details: result.details };
    },
    async runCronCommand(args) {
      if (!cronCommand) throw new Error("/cron command not registered");
      await cronCommand.handler(args, ctx);
    },
    completions(prefix) {
      return cronCommand?.getArgumentCompletions?.(prefix) ?? null;
    },
  };
}

let dirA: string;
let dirB: string;

beforeEach(async () => {
  resetCronHubForTests();
  dirA = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-cron-tab-a-"));
  dirB = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-cron-tab-b-"));
});

afterEach(async () => {
  resetCronHubForTests();
  await fs.rm(dirA, { recursive: true, force: true });
  await fs.rm(dirB, { recursive: true, force: true });
});

describe("mpiCron multi-tab isolation", () => {
  test("each tab renders only its own widget, scopes cron list and /cron stop, and allows duplicate names across tabs", async () => {
    const tab1 = createFakeTab(dirA, "session-tab-1");
    const tab2 = createFakeTab(dirA, "session-tab-2");
    await tab1.start();
    await tab2.start();

    expect(tab1.widgetLines()).toBeUndefined();
    expect(tab2.widgetLines()).toBeUndefined();

    // Both tabs create a job with the exact same name in the same cwd.
    const add1 = await tab1.callCron({
      action: "add",
      name: "weekly-check",
      schedule: "0 9 * * MON",
      prompt: "check tab 1",
    });
    expect(add1.text).toContain("Created cron job");

    const add2 = await tab2.callCron({
      action: "add",
      name: "weekly-check",
      schedule: "0 17 * * WED",
      prompt: "check tab 2",
    });
    expect(add2.text).toContain("Created cron job");

    // Each tab's widget shows only its own job (1 job each, with its own schedule).
    const widget1 = tab1.widgetLines()?.join("\n") ?? "";
    const widget2 = tab2.widgetLines()?.join("\n") ?? "";
    expect(widget1).toContain("Cron (1)");
    expect(widget1).toContain("Mon 09:00");
    expect(widget1).not.toContain("Wed 17:00");

    expect(widget2).toContain("Cron (1)");
    expect(widget2).toContain("Wed 17:00");
    expect(widget2).not.toContain("Mon 09:00");

    // Each tab's `cron list` and `/cron stop` completion see only its own job.
    const list1 = await tab1.callCron({ action: "list" });
    const list2 = await tab2.callCron({ action: "list" });
    expect(list1.text).toContain("Cron jobs (1)");
    expect(list1.text).toContain("check tab 1");
    expect(list1.text).not.toContain("check tab 2");
    expect(list2.text).toContain("Cron jobs (1)");
    expect(list2.text).toContain("check tab 2");
    expect(list2.text).not.toContain("check tab 1");

    expect(tab1.completions("stop ")).toHaveLength(1);
    expect(tab2.completions("stop ")).toHaveLength(1);

    // `/cron stop weekly-check` in tab 1 removes only tab 1's job and hides only tab 1's widget.
    await tab1.runCronCommand("stop weekly-check");
    expect(tab1.widgetLines()).toBeUndefined();
    expect(tab2.widgetLines()?.join("\n") ?? "").toContain("Cron (1)");

    await tab1.shutdown();
    await tab2.shutdown();
  });

  test("tabs in different working directories use separate hubs and separate stores", async () => {
    const tabA = createFakeTab(dirA, "session-dir-a");
    const tabB = createFakeTab(dirB, "session-dir-b");
    await tabA.start();
    await tabB.start();

    await tabA.callCron({ action: "add", name: "job-a", schedule: "5m", prompt: "prompt a" });
    await tabB.callCron({ action: "add", name: "job-b", schedule: "10m", prompt: "prompt b" });

    const rawA = JSON.parse(await fs.readFile(path.join(dirA, ".pi", "cron", "jobs.json"), "utf8"));
    const rawB = JSON.parse(await fs.readFile(path.join(dirB, ".pi", "cron", "jobs.json"), "utf8"));
    expect(rawA).toHaveLength(1);
    expect(rawA[0].name).toBe("job-a");
    expect(rawB).toHaveLength(1);
    expect(rawB[0].name).toBe("job-b");

    await tabA.shutdown();
    await tabB.shutdown();
  });

  test("clicking a cron widget row opens CronManagementView directly on that job", async () => {
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    let cronTool: ToolDefinition | undefined;
    let mountedWidget: (Component & { dispose?(): void }) | undefined;
    let mountCount = 0;
    let openedOverlay: { screen: string; close: () => void } | undefined;

    const pi = {
      on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerTool(tool: ToolDefinition) {
        if (tool.name === "cron") cronTool = tool;
      },
      registerCommand() {},
      registerEntryRenderer() {},
      sendUserMessage() {},
      appendEntry() {},
    } as unknown as ExtensionAPI;

    mpiCron(pi);

    const fakeTui = { requestRender: () => {}, terminal: { rows: 30, columns: 100 } };
    const ctx = {
      cwd: dirA,
      hasUI: true,
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => "session-click",
        getSessionFile: () => undefined,
        getHeader: () => undefined,
        getSessionName: () => "session-click",
        getEntries: () => [],
      },
      ui: {
        setWidget(
          key: string,
          content: ((tui: unknown, theme: Theme) => Component & { dispose?(): void }) | undefined,
        ) {
          if (key !== CRON_WIDGET_ID) return;
          mountedWidget?.dispose?.();
          if (!content) {
            mountedWidget = undefined;
            return;
          }
          mountCount++;
          mountedWidget = content(fakeTui, plainTheme);
        },
        custom(
          factory: (
            tui: unknown,
            theme: Theme,
            kb: unknown,
            done: (value: undefined) => void,
          ) => Component,
        ) {
          return new Promise<void>((resolve) => {
            const view = factory(fakeTui, plainTheme, {}, () => {
              openedOverlay = undefined;
              resolve();
            });
            openedOverlay = {
              screen: view.render(80).join("\n"),
              close: () => view.handleInput?.("q"),
            };
          });
        },
        notify() {},
      },
      tools: [],
      async executeTool() {
        throw new Error("Unexpected nested tool call");
      },
    } as unknown as ExtensionContext & ExtensionToolContext & ExtensionCommandContext;

    for (const handler of handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }

    await cronTool?.execute(
      "c1",
      { action: "add", name: "first-cron", schedule: "5m", prompt: "FIRST CRON PROMPT" } as never,
      undefined,
      undefined,
      ctx,
    );
    await cronTool?.execute(
      "c2",
      {
        action: "add",
        name: "second-cron",
        schedule: "10m",
        prompt: "SECOND CRON PROMPT",
      } as never,
      undefined,
      undefined,
      ctx,
    );

    expect(mountedWidget).toBeDefined();
    expect(mountCount).toBe(1);

    const lines = mountedWidget!.render(80);
    const secondRow = lines.findIndex((line) => line.includes("second-cron"));
    expect(secondRow).toBeGreaterThan(0);

    const mouse = (type: TuiMouseEvent["type"]): TuiMouseEvent => ({
      type,
      button: "left",
      x: 6,
      y: secondRow,
      screenX: 6,
      screenY: secondRow,
      width: 80,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    expect(mountedWidget!.handleMouse?.(mouse("press"))).toEqual({ handled: true, render: false });
    expect(mountedWidget!.handleMouse?.(mouse("click"))).toEqual({ handled: true });

    for (let i = 0; i < 40 && !openedOverlay; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(openedOverlay).toBeDefined();
    expect(openedOverlay!.screen).toContain("second-cron");
    expect(openedOverlay!.screen).toContain("SECOND CRON PROMPT");
    openedOverlay!.close();

    for (const handler of handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, ctx);
    }
  });
});
