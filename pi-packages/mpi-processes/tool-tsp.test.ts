import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerProcessMessageRenderers } from "./extensions/processes/message-renderer.js";
import { registerProcessTool } from "./extensions/processes/tools/index.js";

interface Node {
  id: string;
  k: string;
  p?: { text?: string; actions?: { click?: string }; spans?: { t: string; s?: string }[] };
  c?: Node[];
}
interface View {
  render(width: number): string[];
  renderTsp(context: { cols: number; rows: number }): Node;
  handleTspEvent(event: { id: string; ev: string; act?: string }): boolean;
  getTspFocusId(): string;
}
type Renderer = (...args: unknown[]) => View;
const messages = new Map<string, Renderer>();
let tool: { renderCall: Renderer; renderResult: Renderer };
const pi = {
  registerTool(definition: typeof tool) {
    tool = definition;
  },
  registerMessageRenderer(type: string, renderer: Renderer) {
    messages.set(type, renderer);
  },
} as unknown as ExtensionAPI;
registerProcessTool(pi, {} as never, {} as never, "direct");
registerProcessMessageRenderers(pi);

const theme = {
  fg: (_color: string, text: string) => `\x1b[31m${text}\x1b[0m`,
  bold: (text: string) => text,
};
const unsafe = "\x1b]0;hidden\x07\x1b[32mworker\x1b[0m\x1b[2J";
const process = {
  id: "p1",
  name: unsafe,
  command: "run tests",
  pid: 43,
  status: "running",
  cwd: "/tmp",
  startTime: 1000,
  watches: [],
};

function inspect(view: View) {
  const tree = view.renderTsp({ cols: 32, rows: 20 });
  const nodes: Node[] = [];
  function visit(node: Node) {
    nodes.push(node);
    for (const child of node.c ?? []) visit(child);
  }
  visit(tree);
  expect(new Set(nodes.map((n) => n.id)).size).toBe(nodes.length);
  expect(nodes.some((n) => n.k === "rows")).toBe(false);
  expect(JSON.stringify(tree)).not.toMatch(/hidden|\\u001b/);
  return {
    nodes,
    text: nodes.map((n) => n.p?.text ?? n.p?.spans?.map((span) => span.t).join("")).join("\n"),
  };
}

function result(details: unknown, expanded = false, text = "") {
  return inspect(
    tool.renderResult({ details, content: [{ type: "text", text }] }, { expanded }, theme),
  );
}

test("registered process calls and results use semantic nodes across all actions", () => {
  for (const action of ["start", "list", "stop", "output", "write", "update", "clear"]) {
    const call = tool.renderCall({ action, name: unsafe, id: "p1" }, theme, {});
    expect(inspect(call).text).toContain(action);
    expect(call.render(80).join(" ")).toContain(action);
  }
  expect(
    result({ action: "start", process, notify: { logMatches: [{ pattern: "ready" }] } }, true).text,
  ).toContain("ready");
  expect(
    result({ action: "stop", result: { info: process, ok: false, reason: "finished" } }).text,
  ).toContain("finished");
  expect(
    result({ action: "write", ok: true, bytes: 7, end: true, processName: unsafe }).text,
  ).toContain("stdin closed");
  expect(result({ action: "update", ok: false, error: "invalid watch" }).text).toContain(
    "invalid watch",
  );
  const cleared = tool.renderResult(
    { content: [], details: { action: "clear", cleared: 3 } },
    {},
    theme,
  );
  const receipt = Bun.stripANSI(cleared.render(80).join("")).trim();
  expect(receipt).toMatch(/^3 .* cleared$/);
  expect(inspect(cleared).text).toContain(receipt);
  expect(result(undefined).text).toContain("completed");
  expect(inspect(tool.renderResult({}, { isPartial: true }, theme)).text).toContain("running");
  expect(inspect(tool.renderResult({}, {}, theme, { isError: true })).text).toContain("failed");
});

test("list expands beyond two processes without clipping commands on narrow screens", () => {
  const command = "npm test --long-running --suite integration";
  const details = {
    action: "list",
    processes: [process, process, { ...process, name: "third", command }],
    filters: { statuses: ["running"] },
    counts: { running: 3 },
  };
  expect(result(details).text).not.toContain("third");
  expect(result(details, true).text).toContain(command);
});

test("output keeps a two-line preview and expands to sanitized logs without tool guidance", () => {
  const details = {
    action: "output",
    id: "p1",
    processName: "test",
    processStatus: "running",
    stream: "both",
    stdoutFile: "/tmp/out",
    stderrFile: "/tmp/err",
  };
  const log = `"test" (p1) [running]\nfirst\n${unsafe}\nlast\nProcess is still running. Use watches instead of polling.\n[Complete currently-retained logs:\nfooter]`;
  const preview = result(details, false, log);
  expect(preview.nodes.find((n) => n.k === "code")?.p?.text).toBe("worker\nlast");
  const full = result(details, true, log);
  expect(full.nodes.find((n) => n.k === "code")?.p?.text).toBe("first\nworker\nlast");
  expect(full.text).toContain("/tmp/err");
  expect(full.text).not.toContain("polling");
});

test("Tern keeps the outcome color separate from wake-up attention and shows the exit code", () => {
  const render = messages.get("pi-processes:notification")!;
  for (const [kind, tone] of [
    ["success", "success"],
    ["failure", "error"],
    ["crash", "error"],
    ["killed", "warning"],
    ["log_match", "accent"],
  ]) {
    const details = {
      kind,
      processId: "proc_build",
      processName: unsafe,
      attention: "turn",
      status: "exited",
      exitCode: kind === "success" ? 0 : 1,
      ...(kind === "log_match"
        ? { logMatch: { line: unsafe, stream: "stdout", pattern: "ready", mode: "literal" } }
        : {}),
    };
    const view = render({ details }, { expanded: false }, theme);
    const summary = inspect(view).nodes.find((n) => n.id === "summary")?.p?.spans;
    expect(summary).toContainEqual({ t: "worker", s: "strong" });
    expect(summary?.at(-1)?.s).toBe(tone);
    expect(view.handleTspEvent({ id: "toggle", ev: "action", act: "toggle" })).toBe(true);
    const expanded = inspect(view);
    expect(expanded.text).toContain("proc_build");
    if (kind === "success") expect(expanded.text).toContain("exit: 0");
    expect(view.handleTspEvent({ id: "toggle", ev: "action", act: "toggle" })).toBe(true);
    expect(inspect(view).text).not.toContain("proc_build");
  }
});

test("current, legacy and stopped messages share expansion with the TUI", () => {
  for (const type of [
    "pi-processes:notification",
    "ad-process:notification",
    "pi-processes:stopped",
  ]) {
    const stopped = type.endsWith("stopped");
    const details = stopped
      ? { processes: [process] }
      : {
          processId: "p1",
          processName: unsafe,
          kind: "log_match",
          attention: "turn",
          logMatch: { line: unsafe, pattern: "ready", mode: "literal", stream: "stdout" },
        };
    const view = messages.get(type)!({ details }, { expanded: false }, theme);
    const detail = stopped ? "run tests" : "ready";
    expect(inspect(view).text).not.toContain(detail);
    const id = view.getTspFocusId();
    const button = inspect(view).nodes.find((n) => n.id === id && n.k === "button");
    expect(button?.p?.text).toBe("Expand");
    const act = button?.p?.actions?.click;
    expect(act).toBe("toggle");
    expect(view.handleTspEvent({ id, ev: "action", act: "unknown" })).toBe(false);
    expect(view.handleTspEvent({ id: "summary", ev: "action", act })).toBe(false);
    expect(view.handleTspEvent({ id, ev: "action", act })).toBe(true);
    expect(inspect(view).text).toContain(detail);
    expect(view.render(100).join(" ")).toContain(detail);
    expect(inspect(view).text).toContain("Collapse");
    expect(view.handleTspEvent({ id, ev: "action", act })).toBe(true);
    expect(inspect(view).text).not.toContain(detail);
  }
});
