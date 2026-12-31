import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type JsonObject,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSessionFromServices,
  createAgentSessionServices,
  type ExtensionAPI,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { registerReminders } from "./reminders.js";
import { registerTodoTool } from "./tool.js";
import type { Task, TaskInput } from "./types.js";

interface Node {
  k: string;
  p?: { spans?: { t: string; s?: string }[]; text?: string; tone?: string };
  c?: Node[];
}
interface View {
  render(width: number): string[];
  renderTsp(): Node;
}

function inspect(view: View) {
  const tree = view.renderTsp();
  const nodes: Node[] = [];
  function visit(node: Node) {
    nodes.push(node);
    for (const child of node.c ?? []) visit(child);
  }
  visit(tree);
  assert.ok(nodes.some((n) => n.k === "text"));
  assert.ok(!nodes.some((n) => n.k === "rows"));
  const tsp = nodes.map((n) => n.p?.text ?? n.p?.spans?.map((span) => span.t).join("")).join("\n");
  const tui = view.render(100).join("\n");
  for (const line of view.render(18)) assert.ok(visibleWidth(line) <= 18, line);
  for (const text of [tsp, tui]) assert.doesNotMatch(text, /null|\x1b|private archived result/);
  return [tui, tsp];
}

function todoDefinition() {
  let def!: {
    name: string;
    label: string;
    renderTspSummary: (
      args: unknown,
      ctx: { details?: unknown; isPartial: boolean; isError: boolean },
    ) => { target: string; meta?: readonly string[] } | undefined;
    renderCall: (...args: unknown[]) => View;
    renderResult: (...args: unknown[]) => View;
  };
  registerTodoTool(
    {
      registerTool(tool: typeof def) {
        def = tool;
      },
    } as unknown as ExtensionAPI,
    () => {
      throw new Error("rendering must not access the store");
    },
  );
  return def;
}

test("Todo exposes safe summaries to native and compact tool shells", () => {
  const { renderTspSummary: summary } = todoDefinition();
  const details = { completed: 3, total: 7, subject: "\x1b[36mPort the task store\x1b[0m" };
  const ctx = { isPartial: false, isError: false, details };
  const meta = ["3/7 completed"];
  const update = Object.freeze({
    action: "update",
    id: "3",
    status: "completed",
    description: "private",
    subject: null,
  });
  assert.deepEqual(summary(update, ctx), { target: "#3 → completed · Port the task store", meta });
  assert.deepEqual(summary({ action: "list", subject: "ignored" }, ctx), {
    target: "List 7 tasks",
    meta,
  });
  assert.deepEqual(
    summary(
      {
        action: "init",
        phases: [{ tasks: ["a", "b"] }, { tasks: ["c", "d"] }, { tasks: ["e", "f", "g"] }],
        tasks: ["duplicate"],
      },
      ctx,
    ),
    { target: "Initialize · 3 phases · 7 tasks", meta },
  );
  assert.deepEqual(summary({ action: "add", subject: "Check\nphone" }, ctx), {
    target: "Add Check phone",
    meta,
  });
  assert.deepEqual(summary({ action: "remove", id: "1" }, ctx), { target: "Remove #1", meta });
  assert.deepEqual(summary({ action: "update", id: "5", blockedBy: ["4"] }, ctx), {
    target: "#5 · Depends on #4",
    meta,
  });
  assert.deepEqual(summary(update, { ...ctx, isError: true }), { target: "Update #3" });
  assert.deepEqual(summary({ action: "list" }, { ...ctx, isPartial: true }), {
    target: "List tasks",
  });
  for (const args of [
    null,
    undefined,
    { action: "leaked" },
    { action: "init", phases: [null, {}] },
    { action: "update", id: null, status: "leaked" },
  ]) {
    const row = summary(args, { ...ctx, isPartial: true });
    assert.doesNotMatch(
      JSON.stringify(row ?? {}),
      /null|undefined|leaked|completed|Port the task store/,
    );
  }
});

test("Todo renders a compact action and progress on both surfaces, with details on expansion", () => {
  const def = todoDefinition();
  assert.equal(def.name, "todo");
  assert.equal(def.label, "Todo");
  const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value };
  const examples: [JsonObject, RegExp][] = [
    [{ action: "list", subject: "Ignored", tasks: ["Unused"] }, /list/i],
    [{ action: "init", phases: [{ name: "Test", tasks: ["QA", "Ship"] }] }, /2 tasks/i],
    [{ action: "add", subject: "Test desktop" }, /Test desktop/],
    [{ action: "update", id: "5", status: "completed" }, /#5.*completed/i],
    [{ action: "remove", id: "8" }, /#8/],
  ];
  for (const [args, expected] of examples) {
    for (const text of inspect(
      def.renderCall({ owner: null, ...args }, theme, { expanded: false }),
    )) {
      assert.match(text, /Todo/);
      assert.match(text, expected);
      assert.doesNotMatch(text, /Ignored|Unused|[{}]/);
    }
  }
  for (const text of inspect(
    def.renderCall(
      {
        action: "add",
        subject: "Ship",
        description: "Check mobile",
        blockedBy: ["1"],
        phase: null,
      },
      theme,
      { expanded: true },
    ),
  )) {
    assert.match(text, /Check mobile/);
    assert.match(text, /blockedBy/i);
  }
  inspect(def.renderCall({ action: "init", phases: [{}] }, theme, {}));
  const result = {
    content: [
      {
        type: "text",
        text: "1/2 completed\n#4 [completed] Test desktop\n#5 [in_progress] Check mobile",
      },
    ],
    details: { action: "update", completed: 1, total: 2, subject: "Test desktop" },
  };
  for (const text of inspect(def.renderResult(result, { expanded: false }, theme, {}))) {
    assert.match(text, /1\/2/);
    assert.match(text, /Test desktop/);
    assert.doesNotMatch(text, /Check mobile/);
  }
  for (const text of inspect(def.renderResult(result, { expanded: true }, theme, {})))
    assert.match(text, /Check mobile/);
  const error = {
    content: [{ type: "text", text: "\x1b[31mTask #5 is blocked by #4\x1b[0m\nNot saved" }],
  };
  for (const text of inspect(
    def.renderResult(error, { expanded: false }, theme, { isError: true }),
  ))
    assert.match(text, /blocked by #4/);
  for (const text of inspect(def.renderResult(error, { expanded: true }, theme, { isError: true })))
    assert.match(text, /Not saved/);
});

const current: Task = {
  id: "4",
  subject: "Check desktop",
  status: "in_progress",
  phase: "Test",
  description: "Check light and dark themes",
  owner: "reviewer",
  blocks: ["5"],
  blockedBy: [],
  metadata: { result: "private archived result" },
  createdAt: 1,
  updatedAt: 2,
};
const next: Task = {
  ...current,
  id: "5",
  subject: "Ship",
  status: "pending",
  blocks: [],
  blockedBy: ["4"],
};

test("todo validates actions, bounds progress nudges and only continues once after a write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mpi-todo-tool-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session: AgentSession | undefined;
  try {
    const writes: TaskInput[] = [];
    const progress: { display: boolean; content: unknown; after: number }[] = [];
    let open = [current, next];
    const services = await createAgentSessionServices({
      cwd: dir,
      agentDir: dir,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        extensionFactories: [
          (pi) => {
            registerTodoTool(pi, () => ({
              list: () => open,
              apply(input, expectedSubject) {
                if (
                  expectedSubject !== undefined &&
                  open.find((t) => t.id === input.id)?.subject !== expectedSubject
                )
                  throw new Error("Task title mismatch");
                if (input.id === "99") throw new Error("Unknown task #99");
                writes.push(input);
                return open;
              },
            }));
            registerReminders(pi, () => open);
            pi.on("context", ({ messages }) => {
              for (const m of messages) {
                if (m.role === "custom" && m.customType === "mpi-todo:progress") {
                  progress.push({
                    display: m.display,
                    content: m.content,
                    after: provider.state.callCount,
                  });
                }
              }
            });
            pi.registerTool({
              name: "process",
              label: "Process",
              description: "Start an offline probe.",
              parameters: Type.Object({ action: Type.String() }),
              async execute() {
                return { content: [{ type: "text", text: "Started" }], details: {} };
              },
            });
          },
        ],
      },
    });
    const provider = fauxProvider({ provider: "todo-offline", models: [{ id: "local" }] });
    services.modelRuntime.registerNativeProvider(provider.provider);
    const created = await createAgentSessionFromServices({
      services,
      model: provider.getModel(),
      sessionManager: SessionManager.inMemory(dir),
    });
    const active = created.session;
    session = active;
    await active.bindExtensions({ mode: "tui", uiContext: active.extensionRunner.getUIContext() });
    const reminders = () =>
      active.messages.filter((m) => m.role === "custom" && m.customType === "mpi-todo:reminder");
    let serial = 0;
    const tool = (name: string, input: JsonObject) =>
      fauxToolCall(name, input, { id: `t-${++serial}` });
    const call = (input: JsonObject, name = "todo") =>
      fauxAssistantMessage(tool(name, input), {
        stopReason: "toolUse",
      });
    const end = (text = "Updated the plan.") => fauxAssistantMessage(text);
    const init = { action: "init", phases: [{ name: "Test", tasks: ["Check desktop", "Ship"] }] };
    const update = { action: "update", id: "5", blockedBy: ["4"] };
    provider.setResponses([call(init), end(), call(update), end()]);
    await active.prompt("Track the release plan.");
    assert.deepEqual(writes, [init, update]);
    assert.equal(reminders().length, 1);
    const reminder = reminders()[0];
    assert.ok(reminder?.role === "custom" && !reminder.display);
    assert.match(String(reminder.content), /#4/);
    assert.doesNotMatch(String(reminder.content), /private archived result/);

    const phased = {
      action: "init",
      phases: [
        { name: "Test", tasks: ["Check desktop", "Check phone"] },
        { name: "Release", tasks: ["Ship"] },
      ],
    };
    const flat = ["Check desktop", "Check phone", "Ship"];
    const invalid: JsonObject[] = [
      { action: "execute" },
      { ...phased, tasks: ["Check phone", "Check desktop", "Ship"] },
      { ...phased, tasks: [...flat, "Ship"] },
      { ...phased, tasks: ["Check desktop", "Check tablet", "Ship"] },
      { action: "add", subject: "Ship", tasks: ["Publish"] },
      { action: "add", subject: "Ship", tasks: ["Ship", "Publish"] },
      { action: "remove", id: "4", subject: current.subject },
      { action: "init", tasks: ["a"], phases: init.phases },
      { action: "add", subject: " " },
      { action: "update", id: "5" },
      { action: "remove" },
      { action: "update", id: "4", status: "completed", phases: init.phases },
      { action: "update", id: "99", subject: "missing" },
    ];
    const padded = {
      id: "4",
      subject: current.subject,
      tasks: ["Unused"],
      phases: init.phases,
      description: "",
      phase: "",
      owner: "",
      blockedBy: [],
    };
    invalid.push({ ...padded, action: "update", status: "completed", subject: "Wrong task" });
    const start = active.messages.length;
    provider.setResponses([
      ...invalid.map((input) => call(input)),
      call({ action: "list", ...padded, status: "pending" }),
      call({ action: "list" }),
      end(),
    ]);
    await active.prompt("Inspect the list.");
    const results = active.messages.slice(start).filter((m) => m.role === "toolResult");
    assert.deepEqual(
      results.map((m) => m.isError),
      [...invalid.map(() => true), false, false],
    );
    assert.equal(writes.length, 2);
    assert.deepEqual(results.at(-2)?.content, results.at(-1)?.content);
    const list = JSON.stringify(results.at(-1)?.content);
    for (const term of ["Check desktop", "Ship", "Test", "#4", "#5", "reviewer", "light and dark"])
      assert.ok(list.includes(term), term);
    assert.doesNotMatch(list, /private archived result/);

    const complete = { action: "update", id: "4", status: "completed" };
    const clear = { action: "update", id: "5", blockedBy: [], owner: "" };
    provider.setResponses([call({ ...padded, ...complete }), call(clear), end()]);
    await active.prompt("Complete the task and clear the next assignment.", {
      source: "extension",
    });
    assert.deepEqual(writes.slice(2), [complete, clear]);

    const paddedInit = {
      ...padded,
      ...init,
      id: "1",
      subject: "Test",
      status: "in_progress",
      tasks: ["Check desktop", "Ship"],
    };
    const add = {
      action: "add",
      subject: "Publish",
      phase: "Release",
      description: "Upload build artifacts",
      owner: "ops",
      blockedBy: ["5"],
    };
    const beforeNormalize = active.messages.length;
    provider.setResponses([
      call(paddedInit),
      call({ ...phased, tasks: flat }),
      call({ ...add, tasks: [" Publish "] }),
      end(),
    ]);
    await active.prompt("Normalize duplicated task fields.", { source: "extension" });
    const normalized = active.messages
      .slice(beforeNormalize)
      .filter((m) => m.role === "toolResult");
    assert.deepEqual(
      normalized.map((m) => m.isError),
      [false, false, false],
    );
    assert.deepEqual(writes.slice(4), [init, phased, add]);

    const missing = {
      id: null,
      status: null,
      subject: null,
      owner: null,
      blockedBy: null,
      description: null,
      phase: null,
      phases: null,
      tasks: null,
    };
    const definition = active.getAllTools().find((t) => t.name === "todo");
    assert.ok(definition);
    assert.equal(
      active.getAllTools().some((t) => t.name === "task"),
      false,
    );
    assert.equal(Check(definition.parameters, { action: "list", ...missing }), true);
    assert.equal(Check(definition.parameters, { action: "list" }), true);
    assert.equal(Check(definition.parameters, { action: "add", tasks: [null] }), false);
    const changes = [
      { action: "init", tasks: ["Build", "Test"] },
      { action: "add", subject: "Publish", description: "Document release" },
      { action: "update", id: "4", status: "completed" },
      { action: "update", id: "5", owner: "", description: "", blockedBy: [] },
      { action: "remove", id: "5" },
    ];
    const offset = writes.length;
    provider.setResponses([
      call({ ...missing, action: "list" }),
      ...changes.map((c) => call({ ...missing, ...c })),
      end(),
    ]);
    const messageOffset = active.messages.length;
    await active.prompt("Check null and omission equivalence.", { source: "extension" });
    const nullResults = active.messages.slice(messageOffset).filter((m) => m.role === "toolResult");
    assert.deepEqual(
      nullResults.map((m) => m.isError),
      Array(6).fill(false),
    );
    assert.deepEqual(writes.slice(offset), changes);
    assert.deepEqual(nullResults[0]?.details, { action: "list", completed: 0, total: 2 });
    assert.deepEqual(nullResults[3]?.details, {
      action: "update",
      completed: 0,
      total: 2,
      subject: current.subject,
    });
    assert.deepEqual(nullResults[0]?.content, results.at(-1)?.content);
    provider.setResponses([call(update), end("是否继续发布？")]);
    await active.prompt("Ask me first.");
    provider.setResponses([call(update), call({ action: "start" }, "process"), end()]);
    await active.prompt("Run tests in the background.");
    provider.setResponses([call(update), end()]);
    await active.prompt("Programmatic notification.", { source: "extension" });
    assert.equal(reminders().length, 1);

    provider.setResponses([call({ action: "add", tasks: ["QA", "Publish"] }), end(), end()]);
    await active.prompt("Add a release checklist.");
    assert.equal(reminders().length, 2);
    const files = (count: number) =>
      Array.from({ length: count }, () =>
        tool("write", { path: `probe-${serial}.txt`, content: "probe" }),
      );
    const runBatches = async (batches: ReturnType<typeof files>[], expected: number[]) => {
      const firstRequest = provider.state.callCount;
      const firstMessage = active.messages.length;
      const received: (Message | undefined)[] = [];
      progress.length = 0;
      provider.setResponses([
        ...batches.map((batch) => (context: TranscriptContext) => {
          received.push(context.messages.at(-1));
          return fauxAssistantMessage(batch, { stopReason: "toolUse" });
        }),
        (context) => {
          received.push(context.messages.at(-1));
          return end();
        },
      ]);
      await active.prompt("Keep working through these files.");
      assert.equal(provider.state.callCount - firstRequest, batches.length + 1);
      const messages = active.messages.slice(firstMessage);
      assert.equal(
        messages.some((m) => m.role === "custom" && m.customType === "mpi-todo:progress"),
        false,
      );
      const results = messages.filter((m) => m.role === "toolResult");
      assert.deepEqual(
        results.map((r) => r.toolCallId),
        batches.flat().map((c) => c.id),
      );
      assert.deepEqual(
        results.filter((r) => r.isError).map((r) => r.toolCallId),
        batches
          .flat()
          .filter((c) => c.arguments.path === "missing.txt")
          .map((c) => c.id),
      );
      assert.deepEqual(
        progress.map((m) => m.after - firstRequest),
        expected,
      );
      for (const item of progress) {
        assert.equal(item.display, false);
        const content =
          typeof item.content === "string" ? [{ type: "text", text: item.content }] : item.content;
        assert.ok(Array.isArray(content) && content.length > 0);
        const delivered = received[item.after - firstRequest];
        assert.equal(delivered?.role, "user");
        assert.deepEqual(delivered.content, content);
      }
    };
    const replace = [{ oldText: "probe", newText: "checked" }];
    await runBatches(
      [
        [tool("write", { path: "fixture.txt", content: "probe" }), ...files(8)],
        [
          tool("read", { path: "fixture.txt" }),
          tool("edit", { path: "missing.txt", edits: replace }),
          tool("edit", { path: "fixture.txt", edits: replace }),
          tool("bash", { command: "printf done" }),
        ],
        [...files(1), tool("read", { path: "fixture.txt" })],
        files(7),
        [tool("todo", { action: "list" })],
        files(11),
        files(1),
        [tool("todo", { action: "list" })],
        files(12),
      ],
      [3, 7],
    );
    await runBatches([files(12)], [1]);
    await runBatches([[tool("process", { action: "start" })], files(12)], []);
    open = [];
    await runBatches([files(12)], []);
    provider.setResponses([call({ action: "remove", id: "5" }), end()]);
    await active.prompt("Clear the last task.");
    assert.equal(reminders().length, 2);
  } finally {
    session?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});
