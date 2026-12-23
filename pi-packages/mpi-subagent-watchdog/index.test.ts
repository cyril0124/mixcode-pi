import { afterEach, expect, jest, test } from "bun:test";
import {
  createEventBus,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import watchdog from "./index.js";

const minute = 60_000;
afterEach(() => {
  jest.useRealTimers();
});

function session(name = "main") {
  jest.useFakeTimers();
  const events = createEventBus();
  const hooks = new Map<string, (...args: unknown[]) => void>();
  const notices: string[] = [];
  const tools = new Map<string, ToolDefinition>();
  watchdog({
    events,
    on: (key: string, handler: (...args: unknown[]) => void) => hooks.set(key, handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    sendMessage(message: { content: string; display: boolean }, options: unknown) {
      expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
      expect(message.display).toBe(true);
      notices.push(message.content);
    },
  } as unknown as ExtensionAPI);
  const start = () =>
    hooks.get("session_start")?.({}, { sessionManager: { getSessionName: () => name } });
  start();
  function emit(event: string, id = "a", extra = {}) {
    events.emit(`subagents:${event}`, { id, type: "Explore", description: "scan", ...extra });
  }
  const create = (id = "a", status = "running") =>
    emit("created", id, { status, isBackground: true });
  return {
    emit,
    create,
    start,
    events,
    tools,
    notices,
    shutdown: () => hooks.get("session_shutdown")?.({}),
  };
}

test("immediate spawn and queued resume: idle at 5/15/35 min, independent reset, no wall limit", () => {
  const { emit, create, notices } = session();
  emit("started");
  create();
  create("b", "queued");
  for (const activity of ["usage", "compacted", "steered", "usage", "usage", "usage"]) {
    jest.advanceTimersByTime(4 * minute);
    emit(activity);
  }
  expect(notices).toEqual([]);
  emit("started", "b");
  emit("completed");
  for (const [index, delay] of [5, 10, 20].entries()) {
    jest.advanceTimersByTime(delay * minute - 1);
    expect(notices).toHaveLength(index);
    jest.advanceTimersByTime(1);
    expect(notices[index]).toContain(`agent b`);
    expect(notices[index]).toContain(`${index + 1}/3`);
  }
  jest.advanceTimersByTime(60 * minute);
  expect(notices).toHaveLength(3);
  emit("usage", "b");
  jest.advanceTimersByTime(5 * minute);
  expect(notices[3]).toContain("1/3");
  emit("failed", "b");
  emit("started", "b");
  create("b");
  jest.advanceTimersByTime(5 * minute);
  expect(notices).toHaveLength(5);
});

test("foreground, nested, workflow and ended sessions do not wake the parent", () => {
  const { emit, create, notices, start, shutdown } = session();
  emit("started", "foreground");
  emit("created", "nested", { isBackground: true, status: "running", parentAgentId: "a" });
  emit("created", "workflow", { isBackground: true, status: "running", workflowId: "wf" });
  jest.advanceTimersByTime(6 * minute);
  create();
  start();
  create("b");
  emit("disposed");
  start();
  create("c");
  shutdown();
  create("late");
  jest.advanceTimersByTime(60 * minute);
  expect(notices).toEqual([]);
});

test("child session never registers stop or sends reminders", () => {
  const { create, emit, tools, notices } = session("Explore#abcd1234");
  emit("ready");
  create();
  jest.advanceTimersByTime(6 * minute);
  expect(notices).toEqual([]);
  expect(tools.size).toBe(0);
});

test("stop distinguishes RPC failure, settling and confirmation; failure keeps reminders", async () => {
  const { events, emit, create, tools, notices } = session();
  expect(tools.size).toBe(0);
  emit("ready");
  expect(tools.size).toBe(1);
  create();
  const stop = () =>
    tools
      .get("stop_subagent")!
      .execute("call", { agent_id: "a" }, undefined, undefined, {} as never);
  let reply: unknown = { success: false, error: "Agent not found" };
  events.on("subagents:rpc:stop", (data) => {
    const { requestId, agentId } = data as Record<string, string>;
    expect(agentId).toBe("a");
    events.emit(`subagents:rpc:stop:reply:${requestId}`, reply);
  });
  await expect(stop()).rejects.toThrow("Agent not found");
  jest.advanceTimersByTime(5 * minute);
  expect(notices).toHaveLength(1);
  reply = { success: true, data: { settled: false } };
  expect((await stop()).content[0]).toMatchObject({
    text: expect.stringContaining("still settling"),
  });
  reply = { success: true, data: { settled: true } };
  expect((await stop()).content[0]).toMatchObject({ text: expect.stringContaining("Stopped") });
  jest.advanceTimersByTime(20 * minute);
  expect(notices).toHaveLength(1);
});

test("idle notice distinguishes parallel calls and survives an unavailable manager", () => {
  const key = Symbol.for("pi-subagents:manager");
  const globals = globalThis as typeof globalThis & { [key]?: unknown };
  const original = Object.getOwnPropertyDescriptor(globals, key);
  try {
    const { create, notices } = session();
    create();
    globals[key] = {
      getRecord: (id: string) => ({
        id,
        outputFile: "/tmp/agent.output",
        session: {
          messages: [
            {
              role: "assistant",
              content: [
                { type: "toolCall", id: "1", name: "read" },
                {
                  type: "toolCall",
                  id: "2",
                  name: "bash",
                  arguments: { command: "make TOKEN=private" },
                },
              ],
            },
            { role: "toolResult", toolCallId: "1", toolName: "read", content: "private" },
          ],
        },
      }),
    };
    jest.advanceTimersByTime(5 * minute);
    expect(notices[0]).toContain("Requested, no recorded result: bash / make");
    expect(notices[0]).toContain("Recent results (newest first): read");
    expect(notices[0]).toContain("/tmp/agent.output");
    expect(notices[0]).not.toContain("private");
    expect(notices[0]).not.toContain("no recorded result: read");
    delete globals[key];
    jest.advanceTimersByTime(10 * minute);
    expect(notices[1]).toContain("No live tool details");
  } finally {
    if (original) Object.defineProperty(globals, key, original);
    else delete globals[key];
  }
});
