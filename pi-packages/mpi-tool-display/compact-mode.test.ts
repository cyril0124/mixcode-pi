import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  createAgentSessionFromServices,
  createAgentSessionServices,
  getMarkdownTheme,
  initTheme,
  SessionManager,
  ToolExecutionComponent,
  type ExtensionAPI,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import {
  CompactToolGroupCoordinator,
  clearCompactTimers,
  formatCompactDuration,
  supportsPointerHoverLeave,
  wrapCompactToolRenderers,
} from "./compact-mode.js";
import { writeToolDisplayRuntimeConfig } from "./config.js";
import toolDisplayExtension from "./index.js";
import { stripAllEscapes } from "./render-utils.js";

afterEach(() => {
  clearCompactTimers();
});

function taggedTheme() {
  return {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bg: (color: string, text: string) => `[${color}:${text}]`,
    bold: (text: string) => text,
  };
}

async function createCompactSession(options?: { showRawToolArguments?: boolean }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-compact-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const written = writeToolDisplayRuntimeConfig(dir, {
    compactMode: true,
    compactBashCallRow: true,
    showRawToolArguments: options?.showRawToolArguments ?? false,
  });
  assert.equal(written.ok, true);

  const faux = createFauxCore({ models: [{ id: "compact-test" }] });
  const services = await createAgentSessionServices({
    cwd: dir,
    agentDir: dir,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      extensionFactories: [toolDisplayExtension],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    model: faux.getModel(),
    sessionManager: SessionManager.inMemory(dir),
  });
  await session.bindExtensions({ mode: "print" });

  const dispose = async () => {
    session.dispose();
    clearCompactTimers();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(dir, { recursive: true, force: true });
  };
  return { dir, session, dispose };
}

let nextTestToolCallId = 0;

function createRealToolComponent(
  session: Awaited<ReturnType<typeof createCompactSession>>["session"],
  cwd: string,
  toolName: string,
  args: Record<string, unknown>,
  base?: ToolRenderers,
  toolCallId = `${toolName}-call-${++nextTestToolCallId}`,
): ToolExecutionComponent {
  const definition = session.extensionRunner.resolveToolRenderers(
    toolName,
    () => base ?? session.getToolDefinition(toolName),
  );
  assert.equal(definition?.renderShell, "self");
  return new ToolExecutionComponent(
    toolName,
    toolCallId,
    args,
    { showImages: false, imageWidthCells: 20 },
    definition,
    { requestRender: () => undefined } as never,
    cwd,
  );
}

function createMouseEvent(
  type: "click" | "move",
  x: number,
  y: number,
  width: number,
  height: number,
) {
  return {
    type,
    button: type === "click" ? ("left" as const) : ("none" as const),
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

test("formatCompactDuration formats ms, seconds, minutes and hours", () => {
  assert.equal(formatCompactDuration(0), "0ms");
  assert.equal(formatCompactDuration(12), "12ms");
  assert.equal(formatCompactDuration(999), "999ms");
  assert.equal(formatCompactDuration(1250), "1.3s");
  assert.equal(formatCompactDuration(9940), "9.9s");
  assert.equal(formatCompactDuration(12_400), "12s");
  assert.equal(formatCompactDuration(65_000), "1m 5s");
  assert.equal(formatCompactDuration(3_720_000), "1h 2m");
});

test("compact rows use optional native summaries, preserve failures and fall back on malformed output", async () => {
  initTheme("dark");
  const { dir, session, dispose } = await createCompactSession();
  try {
    let fullCalls = 0;
    const native = {
      renderCall() {
        fullCalls++;
        return new Text("Expanded inventory", 0, 0);
      },
      renderTspSummary(
        args: unknown,
        context: { details?: unknown; isPartial: boolean; isError: boolean },
      ) {
        const { name } = args as { name: string };
        if (name === "broken") throw new Error("Bad formatting");
        if (name === "empty") return { target: "  \n " };
        if (name === "invalid") return { target: "Untrusted", meta: [null] };
        if (name === "invalid target") return { target: 42 };
        if (name === "skip") return undefined;
        if (context.isError) return { target: "Cannot sync", meta: ["Done"] };
        const count = (context.details as { count?: number })?.count;
        return {
          target: `\x1b[31m${context.isPartial ? "Syncing" : "Synced"}\x1b[0m\n${name}`,
          meta: [`${count} items`, "  Warehouse\nA  "],
        };
      },
    };
    const make = (name: string) => {
      const tool = createRealToolComponent(session, dir, "inventory", { name }, native);
      tool.markExecutionStarted();
      tool.setArgsComplete();
      return tool;
    };
    const first = make("west");
    first.updateResult({ content: [], details: { count: 3 }, isError: false }, true);
    assert.match(
      stripAllEscapes(first.render(100).join("\n")),
      /Syncing west\s+3 items · Warehouse A/,
    );
    first.updateResult({ content: [], details: { count: 12 }, isError: false }, false);
    for (const name of ["broken", "empty", "invalid", "invalid target", "skip", "east"]) {
      make(name).updateResult(
        {
          content: [{ type: "text", text: "Access denied\nMore info" }],
          details: {},
          isError: name === "east",
        },
        false,
      );
    }
    const rows = first
      .render(100)
      .map(stripAllEscapes)
      .filter((line) => line.trim());
    assert.equal(rows.length, 7);
    assert.match(rows[0]!, /Synced west\s+12 items · Warehouse A/);
    for (const [i, name] of ["broken", "empty", "invalid", "invalid target", "skip"].entries())
      assert.ok(rows[i + 1]!.includes(name));
    assert.match(rows[6]!, /fail\s+inventory\s+Cannot sync\s+Access denied/);
    assert.doesNotMatch(rows.join("\n"), /Untrusted|Done|More info/);
    assert.equal(fullCalls, 0);
    first.setExpanded(true);
    assert.match(first.render(100).join("\n"), /Expanded inventory/);
  } finally {
    await dispose();
  }
});

test("compact mode coalesces consecutive tools with zero blank lines between rows", async () => {
  initTheme("dark");
  const { dir, session, dispose } = await createCompactSession();
  try {
    // Leader starts in running state: 1 top gap row + 1 compact row with `run ` and `~ 0s`.
    const runningBash = createRealToolComponent(session, dir, "bash", {
      command: "bun test",
      description: "Run tests",
    });
    runningBash.markExecutionStarted();
    runningBash.setArgsComplete();
    const runningLines = runningBash.render(90).map(stripAllEscapes);
    assert.equal(runningLines.length, 2, "group leader paints 1 top gap + 1 row");
    assert.equal(runningLines[0], "");
    assert.match(runningLines[1]!, /^ run {3}bash {3}Run tests\s+bun test\s+~ 0s$/);

    // Settled success shows `ok  ` badge and right-aligned duration.
    runningBash.updateResult({
      content: [{ type: "text", text: "all 42 tests passed" }],
      isError: false,
      durationMs: 2400,
    });
    const okBashLines = runningBash.render(90).map(stripAllEscapes);
    assert.equal(okBashLines.length, 2);
    assert.match(okBashLines[1]!, /^ ok {4}bash {3}Run tests\s+bun test\s+2\.4s$/);

    // Consecutive calls coalesce into the leader with 0 blank lines between rows;
    // follower components render [] so ToolExecutionComponent skips their top gap.
    const failedBash = createRealToolComponent(session, dir, "bash", {
      command: "bun run build",
      description: "Build binary",
    });
    failedBash.markExecutionStarted();
    failedBash.setArgsComplete();
    failedBash.updateResult({
      content: [
        {
          type: "text",
          text: "src/index.ts:3: error TS2304\nCommand exited with code 2",
        },
      ],
      isError: true,
      durationMs: 1450,
    });
    assert.deepEqual(failedBash.render(100), []);

    const readComp = createRealToolComponent(session, dir, "read", {
      path: "src/config.ts",
      offset: 10,
      limit: 20,
    });
    readComp.updateResult({
      content: [{ type: "text", text: "line1\nline2\nline3" }],
      isError: false,
      durationMs: 12,
    });
    assert.deepEqual(readComp.render(100), []);

    const skillComp = createRealToolComponent(session, dir, "read", {
      path: "/tmp/skills/sample-skill/SKILL.md",
    });
    skillComp.updateResult({
      content: [{ type: "text", text: "# Sample Skill" }],
      isError: false,
      durationMs: 5,
    });
    assert.deepEqual(skillComp.render(100), []);

    const editComp = createRealToolComponent(session, dir, "edit", {
      path: "src/config.ts",
      oldText: "a",
      newText: "b\nc",
    });
    editComp.updateResult({
      content: [{ type: "text", text: "ok" }],
      details: { diff: "@@ -1 +1,2 @@\n-a\n+b\n+c", patch: "" },
      isError: false,
      durationMs: 48,
    });
    assert.deepEqual(editComp.render(100), []);

    const writeComp = createRealToolComponent(session, dir, "write", {
      path: "src/new.ts",
      content: "one\ntwo\nthree",
    });
    writeComp.updateResult({
      content: [{ type: "text", text: "wrote 13 bytes" }],
      isError: false,
      durationMs: 19,
    });
    assert.deepEqual(writeComp.render(100), []);

    const mcpComp = createRealToolComponent(
      session,
      dir,
      "mcp_search",
      { query: "renderShell", limit: 10 },
      {
        renderCall: () => new Text("custom call view", 0, 0),
        renderResult: () => new Text("custom result body\nsecond line", 0, 0),
      },
    );
    mcpComp.updateResult({
      content: [{ type: "text", text: "custom result body\nsecond line" }],
      isError: false,
    });
    assert.deepEqual(mcpComp.render(100), []);

    // All 7 tools appear consecutively on the leader: 1 top gap + 7 tool rows = 8 total lines.
    const grouped = runningBash.render(100).map(stripAllEscapes);
    assert.equal(grouped.length, 8, "1 group gap + 7 consecutive tools with 0 gaps between tools");
    assert.equal(grouped[0], "");
    assert.match(grouped[1]!, /^ ok {4}bash {3}Run tests\s+bun test\s+2\.4s$/);
    assert.match(
      grouped[2]!,
      /^ fail {2}bash {3}Build binary \(exit 2\) · src\/index\.ts:3: error TS2304\s+1\.5s$/,
    );
    assert.match(grouped[3]!, /^ ok {4}read {3}src\/config\.ts:10-29\s+12ms$/);
    assert.match(grouped[4]!, /^ ok {4}read {3}\[skill\] sample-skill\s+5ms$/);
    assert.match(grouped[5]!, /^ ok {4}edit {3}src\/config\.ts \(\+2 -1\)\s+48ms$/);
    assert.match(grouped[6]!, /^ ok {4}write {2}src\/new\.ts \(3 lines\)\s+19ms$/);
    assert.equal(grouped[7]!.trimEnd(), " ok    mcp_search  renderShell");
  } finally {
    await dispose();
  }
});

test("clicking a specific row in a compact group toggles only that tool, while Ctrl+O toggles all", async () => {
  initTheme("dark");
  const { dir, session, dispose } = await createCompactSession();
  try {
    const first = createRealToolComponent(session, dir, "bash", {
      command: "echo hello",
      description: "Print greeting",
    });
    first.markExecutionStarted();
    first.setArgsComplete();
    first.updateResult({
      content: [{ type: "text", text: "result-alpha\nresult-beta" }],
      isError: false,
      durationMs: 35,
    });

    const second = createRealToolComponent(
      session,
      dir,
      "bare_tool",
      { target: "alpha" },
      { renderCall: () => new Text("bare call", 0, 0) },
    );
    second.updateResult({
      content: [{ type: "text", text: "fallback-line-1\nfallback-line-2" }],
      isError: false,
      durationMs: 8,
    });

    const collapsed = first.render(90).map(stripAllEscapes);
    assert.equal(collapsed.length, 3, "1 gap + 2 consecutive tool rows");
    assert.deepEqual(second.render(90), []);
    assert.doesNotMatch(collapsed.join("\n"), /result-alpha|fallback-line-1/);

    // Left-click row y=2 (row index 1 inside the group) expands only the 2nd tool in place.
    const clickSecond = first.handleMouse(createMouseEvent("click", 4, 2, 90, collapsed.length));
    assert.equal(clickSecond?.handled, true);

    const secondExpanded = first.render(90).map(stripAllEscapes);
    assert.match(secondExpanded[1]!, /^ ok {4}bash {3}Print greeting/, "first row stays compact");
    assert.doesNotMatch(secondExpanded.join("\n"), /result-alpha/);
    assert.match(secondExpanded.join("\n"), /bare call/);
    assert.match(secondExpanded.join("\n"), /fallback-line-1/);
    assert.match(secondExpanded.join("\n"), /fallback-line-2/);

    // Clicking the expanded 2nd tool collapses it back to 1 row.
    const clickCollapseSecond = first.handleMouse(
      createMouseEvent("click", 4, 2, 90, secondExpanded.length),
    );
    assert.equal(clickCollapseSecond?.handled, true);
    assert.equal(first.render(90).length, 3);

    // Clicking row y=1 expands only the 1st tool to full command and output.
    const clickFirst = first.handleMouse(createMouseEvent("click", 4, 1, 90, 3));
    assert.equal(clickFirst?.handled, true);
    const firstExpanded = first.render(90).map(stripAllEscapes);
    assert.match(firstExpanded.join("\n"), /\$ echo hello/);
    assert.match(firstExpanded.join("\n"), /result-alpha/);
    assert.doesNotMatch(firstExpanded.join("\n"), /fallback-line-1/);

    // Global Ctrl+O expand toggles every tool in the group, then collapses every tool back.
    first.setExpanded(true);
    second.setExpanded(true);
    const allExpanded = first.render(90).map(stripAllEscapes).join("\n");
    assert.match(allExpanded, /\$ echo hello/);
    assert.match(allExpanded, /fallback-line-2/);

    first.setExpanded(false);
    second.setExpanded(false);
    const allCollapsed = first.render(90).map(stripAllEscapes);
    assert.equal(allCollapsed.length, 3);
    assert.match(allCollapsed[1]!, /^ ok {4}bash {3}Print greeting/);
    assert.match(allCollapsed[2]!, /^ ok {4}bare_tool {2}alpha/);
  } finally {
    await dispose();
  }
});

test("group boundaries split on assistant text, thinking, user messages, replay, and tab remount", async () => {
  initTheme("dark");
  const { dir, session, dispose } = await createCompactSession();
  try {
    // Group 1: assistant text followed by 2 consecutive tool calls.
    await session.extensionRunner.emit({
      type: "message_start",
      message: { role: "assistant", content: [] },
    } as never);
    await session.extensionRunner.emit({
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Checking files" },
          { type: "toolCall", id: "live-1", name: "read", arguments: { path: "a.ts" } },
          { type: "toolCall", id: "live-2", name: "read", arguments: { path: "b.ts" } },
        ],
      },
      assistantMessageEvent: {},
    } as never);

    const c1 = createRealToolComponent(session, dir, "read", { path: "a.ts" }, undefined, "live-1");
    c1.updateResult({ content: [{ type: "text", text: "a" }], isError: false, durationMs: 4 });
    const c2 = createRealToolComponent(session, dir, "read", { path: "b.ts" }, undefined, "live-2");
    c2.updateResult({ content: [{ type: "text", text: "b" }], isError: false, durationMs: 6 });

    // Next turn has assistant text, so live-3 must start group 2 below that text.
    await session.extensionRunner.emit({
      type: "message_start",
      message: { role: "assistant", content: [] },
    } as never);
    await session.extensionRunner.emit({
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Now editing" },
          { type: "toolCall", id: "live-3", name: "edit", arguments: { path: "a.ts" } },
        ],
      },
      assistantMessageEvent: {},
    } as never);

    const c3 = createRealToolComponent(session, dir, "edit", { path: "a.ts" }, undefined, "live-3");
    c3.updateResult({ content: [{ type: "text", text: "ok" }], isError: false, durationMs: 9 });

    assert.equal(c1.render(80).length, 3, "group 1 holds live-1 + live-2");
    assert.deepEqual(c2.render(80), []);
    assert.equal(c3.render(80).length, 2, "group 2 starts fresh below assistant text");

    // Coordinator branch replay groups tool-only turns together and splits across text/user turns.
    const coord = new CompactToolGroupCoordinator();
    coord.syncBranch([
      { type: "message", message: { role: "user", content: "hi" } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Step 1" },
            { type: "toolCall", id: "h-1" },
            { type: "toolCall", id: "h-2" },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "h-1" } },
      { type: "message", message: { role: "toolResult", toolCallId: "h-2" } },
      // Tool-only follow-up turn (no text, no thinking): coalesces with h-1/h-2.
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "h-3" }] },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "h-3" } },
      // Turn with thinking block: must break into a new group below the thinking row.
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "pondering" },
            { type: "toolCall", id: "h-4" },
          ],
        },
      },
    ]);
    assert.equal(coord.resolveGroup("h-1").id, coord.resolveGroup("h-2").id);
    assert.equal(coord.resolveGroup("h-1").id, coord.resolveGroup("h-3").id);
    assert.notEqual(coord.resolveGroup("h-1").id, coord.resolveGroup("h-4").id);

    // Remounting the same toolCallIds (e.g. tab switch) rebinds cleanly without duplicating rows.
    const c1Remount = createRealToolComponent(
      session,
      dir,
      "read",
      { path: "a.ts" },
      undefined,
      "live-1",
    );
    c1Remount.updateResult({
      content: [{ type: "text", text: "a" }],
      isError: false,
      durationMs: 4,
    });
    const c2Remount = createRealToolComponent(
      session,
      dir,
      "read",
      { path: "b.ts" },
      undefined,
      "live-2",
    );
    c2Remount.updateResult({
      content: [{ type: "text", text: "b" }],
      isError: false,
      durationMs: 6,
    });
    assert.equal(c1Remount.render(80).length, 3, "remount preserves exactly 2 rows, no duplicates");
    assert.deepEqual(c2Remount.render(80), []);
  } finally {
    await dispose();
  }
});

test("hovering a compact group highlights only the single row under the cursor on MixCode", async () => {
  initTheme("dark");
  const previousMixcode = process.env.MIXCODE;
  const previousMixcodePid = process.env.MIXCODE_PID;
  process.env.MIXCODE = "1";
  process.env.MIXCODE_PID = String(process.pid);
  const { dir, session, dispose } = await createCompactSession();
  try {
    const first = createRealToolComponent(session, dir, "read", { path: "a.ts" });
    first.updateResult({ content: [{ type: "text", text: "a" }], isError: false, durationMs: 4 });
    const second = createRealToolComponent(session, dir, "edit", {
      path: "b.ts",
      oldText: "x",
      newText: "y",
    });
    second.updateResult({ content: [{ type: "text", text: "ok" }], isError: false, durationMs: 8 });
    const third = createRealToolComponent(session, dir, "bash", {
      command: "echo hi",
      description: "Say hi",
    });
    third.updateResult({ content: [{ type: "text", text: "hi" }], isError: false, durationMs: 12 });

    const baseline = [...first.render(90)];
    assert.equal(baseline.length, 4, "1 gap + 3 consecutive rows");

    // Hover row y=2 (2nd tool): only row 2 gets painted with hover background; rows 1 and 3 stay identical.
    const hoverSecond = first.handleMouse(createMouseEvent("move", 6, 2, 90, baseline.length));
    assert.equal(hoverSecond?.handled, true);
    assert.equal(hoverSecond?.render, true);

    const afterHoverSecond = [...first.render(90)];
    assert.equal(afterHoverSecond[0], baseline[0], "gap row unchanged");
    assert.equal(afterHoverSecond[1], baseline[1], "first row not highlighted");
    assert.notEqual(afterHoverSecond[2], baseline[2], "second row highlighted");
    assert.equal(afterHoverSecond[3], baseline[3], "third row not highlighted");

    // Horizontal move on the same row does not trigger a redundant redraw.
    const sameRowMove = first.handleMouse(createMouseEvent("move", 20, 2, 90, baseline.length));
    assert.equal(sameRowMove?.handled, true);
    assert.equal(sameRowMove?.render, false);

    // Move to row y=3: highlight moves exclusively to row 3.
    const hoverThird = first.handleMouse(createMouseEvent("move", 6, 3, 90, baseline.length));
    assert.equal(hoverThird?.handled, true);
    assert.equal(hoverThird?.render, true);

    const afterHoverThird = [...first.render(90)];
    assert.equal(afterHoverThird[1], baseline[1]);
    assert.equal(afterHoverThird[2], baseline[2], "second row highlight cleared");
    assert.notEqual(afterHoverThird[3], baseline[3], "third row highlighted");

    // Host signals pointer leave with move(-1, -1) on the active hover target.
    assert.ok(hoverThird?.target?.component?.handleMouse);
    const leaveResult = hoverThird!.target!.component.handleMouse!(
      createMouseEvent("move", -1, -1, 90, 3),
    );
    assert.equal(leaveResult?.handled, true);
    assert.equal(leaveResult?.render, true);

    const afterLeave = [...first.render(90)];
    assert.deepEqual(afterLeave, baseline, "leaving restores unhovered lines");
  } finally {
    await dispose();
    if (previousMixcode === undefined) delete process.env.MIXCODE;
    else process.env.MIXCODE = previousMixcode;
    if (previousMixcodePid === undefined) delete process.env.MIXCODE_PID;
    else process.env.MIXCODE_PID = previousMixcodePid;
  }
});

test("pure Pi skips compact row hover so highlights never stick without leave events, while click still expands", () => {
  assert.equal(supportsPointerHoverLeave({}, 100), false);
  assert.equal(supportsPointerHoverLeave({ MIXCODE: "0" }, 100), false);
  assert.equal(supportsPointerHoverLeave({ MIXCODE: "false" }, 100), false);
  assert.equal(supportsPointerHoverLeave({ MIXCODE: "off" }, 100), false);
  assert.equal(supportsPointerHoverLeave({ MIXCODE: "1", MIXCODE_PID: "999" }, 100), false);
  assert.equal(supportsPointerHoverLeave({ MIXCODE: "1", MIXCODE_PID: "100" }, 100), true);
  assert.equal(supportsPointerHoverLeave({ MIXCODE: "1" }, 100), true);

  const previousMixcode = process.env.MIXCODE;
  const previousMixcodePid = process.env.MIXCODE_PID;
  delete process.env.MIXCODE;
  delete process.env.MIXCODE_PID;
  try {
    const theme = taggedTheme();
    const coordinator = new CompactToolGroupCoordinator();
    const wrapped = wrapCompactToolRenderers(
      "read",
      {
        renderCall: () => new Text("read full", 0, 0),
        renderResult: () => new Text("file body", 0, 0),
      },
      coordinator,
    );
    const ctx = {
      args: { path: "a.ts" },
      toolCallId: "pure-pi-1",
      invalidate: () => undefined,
      lastComponent: undefined,
      state: {},
      cwd: "/tmp",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      durationMs: 10,
      outputPad: 1,
    };
    const view = wrapped.renderCall!(ctx.args, theme as never, ctx as never);
    wrapped.renderResult!(
      { content: [{ type: "text", text: "file body" }], details: undefined },
      { expanded: false, isPartial: false },
      theme as never,
      ctx as never,
    );
    const baseline = [...view.render(80)];
    assert.equal(baseline.length, 1);

    // Passive move on upstream Pi is ignored: no selectedBg highlight is painted or stuck.
    const moveRes = (view as { handleMouse?: (ev: unknown) => unknown }).handleMouse?.(
      createMouseEvent("move", 4, 0, 80, 1),
    );
    assert.equal(moveRes, undefined);
    assert.deepEqual(view.render(80), baseline);

    // Left-clicking still toggles expansion cleanly.
    const clickRes = (
      view as { handleMouse?: (ev: unknown) => { handled?: boolean } | undefined }
    ).handleMouse?.(createMouseEvent("click", 4, 0, 80, 1));
    assert.equal(clickRes?.handled, true);
    assert.match(view.render(80).join("\n"), /file body/);
  } finally {
    if (previousMixcode === undefined) delete process.env.MIXCODE;
    else process.env.MIXCODE = previousMixcode;
    if (previousMixcodePid === undefined) delete process.env.MIXCODE_PID;
    else process.env.MIXCODE_PID = previousMixcodePid;
  }
});

test("compact row applies expected theme roles and stays within width across narrow and CJK inputs", () => {
  const theme = taggedTheme();
  const wrapped = wrapCompactToolRenderers("bash", {
    renderCall: () => new Text("full call", 0, 0),
    renderResult: () => new Text("full result", 0, 0),
  });

  const okState: Record<string, unknown> = {};
  const okContext = {
    args: { command: "echo hi", description: "运行中文测试任务并检查输出" },
    toolCallId: "t-ok",
    invalidate: () => undefined,
    lastComponent: undefined,
    state: okState,
    cwd: "/tmp",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: 42,
    outputPad: 1,
  };
  const okRow = wrapped.renderCall!(okContext.args, theme as never, okContext as never);
  wrapped.renderResult!(
    { content: [{ type: "text", text: "done" }], details: undefined },
    { expanded: false, isPartial: false },
    theme as never,
    okContext as never,
  );

  const styledLine = okRow.render(80);
  assert.equal(styledLine.length, 1);
  assert.match(styledLine[0]!, /<success>ok {2}<\/success>/);
  assert.match(styledLine[0]!, /<dim>42ms<\/dim>/);

  // Every width from very narrow to wide must keep exactly 1 line and never overflow.
  for (const width of [8, 12, 18, 24, 32, 48, 80, 120]) {
    const rendered = okRow.render(width);
    assert.equal(rendered.length, 1, `width ${width} must emit 1 line`);
    const plain = rendered[0]!.replace(/<\/?[a-zA-Z]+>/g, "");
    assert.ok(
      visibleWidth(plain) <= width,
      `width ${width} overflowed (${visibleWidth(plain)}): ${JSON.stringify(plain)}`,
    );
  }

  // Error state uses error theme color for the `fail` badge and keeps dim duration.
  const failState: Record<string, unknown> = {};
  const failContext = {
    ...okContext,
    toolCallId: "t-fail",
    state: failState,
    isError: true,
    durationMs: 1200,
  };
  const failRow = wrapped.renderCall!(failContext.args, theme as never, failContext as never);
  wrapped.renderResult!(
    { content: [{ type: "text", text: "boom\nCommand exited with code 1" }], details: undefined },
    { expanded: false, isPartial: false },
    theme as never,
    failContext as never,
  );
  const failStyled = failRow.render(80)[0]!;
  assert.match(failStyled, /<error>fail<\/error>/);
  assert.match(failStyled, /<error>\(exit 1\) · boom<\/error>/);
  assert.match(failStyled, /<dim>1\.2s<\/dim>/);

  // Edit diff counts color only +N/-M with diff theme roles; fallback/write counts and literal
  // bash excerpts matching (+N -M) remain dim.
  const editWrapped = wrapCompactToolRenderers("edit", {
    renderCall: () => new Text("edit call", 0, 0),
    renderResult: () => new Text("edit result", 0, 0),
  });
  const editDiffContext = {
    ...okContext,
    toolCallId: "t-edit-diff",
    state: {} as Record<string, unknown>,
    args: { path: "src/config.ts", oldText: "a", newText: "b\nc" },
    durationMs: 48,
  };
  const editDiffRow = editWrapped.renderCall!(
    editDiffContext.args,
    theme as never,
    editDiffContext as never,
  );
  editWrapped.renderResult!(
    {
      content: [{ type: "text", text: "ok" }],
      details: { diff: "@@ -1 +1,2 @@\n-a\n+b\n+c", patch: "" },
    },
    { expanded: false, isPartial: false },
    theme as never,
    editDiffContext as never,
  );
  const editDiffStyled = editDiffRow.render(80)[0]!;
  assert.ok(
    editDiffStyled.includes(
      "<dim>(</dim><toolDiffAdded>+2</toolDiffAdded><dim> </dim><toolDiffRemoved>-1</toolDiffRemoved><dim>)</dim>",
    ),
    `expected colored edit diff counts in ${editDiffStyled}`,
  );
  for (const width of [18, 24, 28, 32, 48, 80]) {
    const rendered = editDiffRow.render(width);
    assert.equal(rendered.length, 1);
    const plain = rendered[0]!.replace(/<\/?[a-zA-Z]+>/g, "");
    assert.ok(
      visibleWidth(plain) <= width,
      `edit width ${width} overflowed (${visibleWidth(plain)}): ${JSON.stringify(plain)}`,
    );
  }

  const editFallbackContext = {
    ...editDiffContext,
    toolCallId: "t-edit-fallback",
    state: {} as Record<string, unknown>,
  };
  const editFallbackRow = editWrapped.renderCall!(
    editFallbackContext.args,
    theme as never,
    editFallbackContext as never,
  );
  editWrapped.renderResult!(
    { content: [{ type: "text", text: "ok" }], details: undefined },
    { expanded: false, isPartial: false },
    theme as never,
    editFallbackContext as never,
  );
  assert.ok(editFallbackRow.render(80)[0]!.includes("<dim>(2 lines)</dim>"));

  const writeWrapped = wrapCompactToolRenderers("write", {
    renderCall: () => new Text("write call", 0, 0),
    renderResult: () => new Text("write result", 0, 0),
  });
  const writeContext = {
    ...okContext,
    toolCallId: "t-write",
    state: {} as Record<string, unknown>,
    args: { path: "src/new.ts", content: "one\ntwo\nthree" },
    durationMs: 19,
  };
  const writeRow = writeWrapped.renderCall!(
    writeContext.args,
    theme as never,
    writeContext as never,
  );
  writeWrapped.renderResult!(
    { content: [{ type: "text", text: "wrote 13 bytes" }], details: undefined },
    { expanded: false, isPartial: false },
    theme as never,
    writeContext as never,
  );
  assert.ok(writeRow.render(80)[0]!.includes("<dim>(3 lines)</dim>"));

  const literalBashContext = {
    ...okContext,
    toolCallId: "t-bash-literal",
    state: {} as Record<string, unknown>,
    args: { command: "(+1 -2)", description: "Check label" },
  };
  const literalBashRow = wrapped.renderCall!(
    literalBashContext.args,
    theme as never,
    literalBashContext as never,
  );
  wrapped.renderResult!(
    { content: [{ type: "text", text: "ok" }], details: undefined },
    { expanded: false, isPartial: false },
    theme as never,
    literalBashContext as never,
  );
  assert.ok(literalBashRow.render(80)[0]!.includes("<dim>(+1 -2)</dim>"));
});

test("compact mode sets hidden thinking label to Thinking..., leaves non-compact sessions untouched, and expands on click", async () => {
  initTheme("dark");
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-thinking-label-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    registerCommand: () => undefined,
    registerToolRenderer: () => undefined,
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
  } as unknown as ExtensionAPI;

  const emit = (event: string, payload: unknown, ctx: unknown) => {
    for (const handler of handlers.get(event) ?? []) {
      void handler(payload, ctx);
    }
  };

  try {
    toolDisplayExtension(pi);
    const labelCalls: Array<string | undefined> = [];
    const uiCtx = {
      ui: {
        notify: () => undefined,
        setHiddenThinkingLabel: (label?: string) => {
          labelCalls.push(label);
        },
      },
      sessionManager: { getBranch: () => [] },
    };

    // Default config (compactMode: true) immediately sets the hidden thinking label to "Thinking...".
    emit("session_start", {}, uiCtx);
    assert.deepEqual(labelCalls, ["Thinking..."]);

    // Verify with the real AssistantMessageComponent: even with boxedHiddenThinking enabled,
    // label "Thinking..." collapses a multi-line thinking block to 1 row and expands on click.
    const assistantMsg = {
      role: "assistant" as const,
      content: [
        {
          type: "thinking" as const,
          thinking: "First reasoning line\nSecond reasoning line\nThird reasoning line",
        },
      ],
      api: "anthropic-messages" as const,
      provider: "anthropic" as const,
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    };
    const msgComp = new AssistantMessageComponent(
      assistantMsg,
      true,
      getMarkdownTheme(),
      labelCalls[labelCalls.length - 1],
      1,
      [],
      undefined,
      undefined,
      true,
    );
    const collapsed = msgComp.render(80).map(stripAllEscapes);
    assert.equal(collapsed.length, 2, "1 spacer row + 1 compact Thinking... row");
    assert.equal(collapsed[1]!.trim(), "Thinking...");

    const clickExpand = msgComp.handleMouse({
      type: "click",
      button: "left",
      x: 2,
      y: 1,
      screenX: 2,
      screenY: 1,
      width: 80,
      height: collapsed.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(clickExpand?.handled, true);
    const expanded = msgComp.render(80).map(stripAllEscapes).join("\n");
    assert.match(expanded, /First reasoning line/);
    assert.match(expanded, /Third reasoning line/);

    // Turning compactMode back off restores the default hidden thinking presentation.
    const disabled = writeToolDisplayRuntimeConfig(agentDir, {
      compactMode: false,
      showRawToolArguments: false,
      compactBashCallRow: true,
    });
    assert.equal(disabled.ok, true);
    emit("before_agent_start", {}, uiCtx);
    assert.deepEqual(labelCalls, ["Thinking...", undefined]);

    // A fresh session started with compactMode: false leaves another extension's label untouched.
    const nonCompactHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    toolDisplayExtension({
      registerCommand: () => undefined,
      registerToolRenderer: () => undefined,
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        const current = nonCompactHandlers.get(event) ?? [];
        current.push(handler);
        nonCompactHandlers.set(event, current);
      },
    } as unknown as ExtensionAPI);
    const untouchedCalls: Array<string | undefined> = [];
    for (const handler of nonCompactHandlers.get("session_start") ?? []) {
      void handler(
        {},
        {
          ui: {
            notify: () => undefined,
            setHiddenThinkingLabel: (label?: string) => untouchedCalls.push(label),
          },
          sessionManager: { getBranch: () => [] },
        },
      );
    }
    assert.deepEqual(untouchedCalls, []);

    // Turning compactMode on again and shutting down clears the label on reload.
    writeToolDisplayRuntimeConfig(agentDir, {
      compactMode: true,
      showRawToolArguments: false,
      compactBashCallRow: true,
    });
    emit("before_agent_start", {}, uiCtx);
    emit("session_shutdown", { reason: "reload" }, uiCtx);
    assert.deepEqual(labelCalls, ["Thinking...", undefined, "Thinking...", undefined]);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(agentDir, { recursive: true, force: true });
  }
});

test("toggling /mpi-tool-display config repaints existing tool rows live without /reload", async () => {
  initTheme("dark");
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-live-toggle-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  let configCommand: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  let rendererResolver:
    | ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined)
    | undefined;
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    registerCommand: (_name: string, definition: typeof configCommand) => {
      configCommand = definition;
    },
    registerToolRenderer: (resolver: NonNullable<typeof rendererResolver>) => {
      rendererResolver = resolver;
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
  } as unknown as ExtensionAPI;

  try {
    toolDisplayExtension(pi);
    assert.ok(configCommand);
    assert.ok(rendererResolver);

    let renderRequests = 0;
    const makeRow = (toolName: string, id: string, args: Record<string, unknown>) => {
      const def = rendererResolver!(toolName, () => undefined);
      const comp = new ToolExecutionComponent(
        toolName,
        id,
        args,
        { showImages: false, imageWidthCells: 20 },
        def,
        {
          requestRender: () => {
            renderRequests += 1;
          },
        } as never,
        agentDir,
      );
      comp.markExecutionStarted();
      comp.setArgsComplete();
      return comp;
    };

    const labelCalls: Array<string | undefined> = [];
    for (const handler of handlers.get("session_start") ?? []) {
      void handler(
        {},
        {
          ui: {
            notify: () => undefined,
            setHiddenThinkingLabel: (label?: string) => labelCalls.push(label),
          },
          sessionManager: { getBranch: () => [] },
        },
      );
    }
    assert.deepEqual(labelCalls, ["Thinking..."] as Array<string | undefined>);

    // Start with default config (compactMode: true): consecutive rows coalesce immediately.
    const readRow = makeRow("read", "live-read", { path: "src/app.ts" });
    readRow.updateResult({
      content: [{ type: "text", text: "line-1\nline-2" }],
      isError: false,
      durationMs: 14,
    });
    const bashRow = makeRow("bash", "live-bash", {
      command: "echo hi",
      description: "Say hi",
    });
    bashRow.updateResult({
      content: [{ type: "text", text: "hi" }],
      isError: false,
      durationMs: 22,
    });

    const initialCompactLeader = readRow.render(90).map(stripAllEscapes);
    assert.equal(initialCompactLeader.length, 3, "1 top gap + 2 consecutive compact rows");
    assert.match(initialCompactLeader[1]!, /^ ok {4}read {3}src\/app\.ts\s+14ms$/);
    assert.match(initialCompactLeader[2]!, /^ ok {4}bash {3}Say hi\s+echo hi\s+22ms$/);
    assert.deepEqual(bashRow.render(90), []);

    const runOverlay = async (keys: string[]) => {
      await configCommand!.handler("config", {
        hasUI: true,
        ui: {
          notify: () => undefined,
          setHiddenThinkingLabel: (label?: string) => labelCalls.push(label),
          custom: async (factory: (...a: unknown[]) => { handleInput(d: string): void }) => {
            const view = factory(
              { requestRender: () => undefined },
              { fg: (_c: string, t: string) => t, bold: (t: string) => t },
              {},
              () => undefined,
            );
            for (const key of keys) view.handleInput(key);
          },
        },
      });
    };

    // Toggle Compact mode OFF: existing rows immediately return to separate full cards.
    renderRequests = 0;
    await runOverlay(["\r", "\x1b"]);
    assert.ok(renderRequests >= 2, "toggling config invalidates every mounted row");
    assert.deepEqual(labelCalls, ["Thinking...", undefined]);
    assert.match(stripAllEscapes(readRow.render(90).join("\n")), /↳ loaded 2 lines/);
    assert.match(stripAllEscapes(bashRow.render(90).join("\n")), /bash Say hi/);

    // Toggle Compact mode ON: existing rows immediately coalesce again without /reload.
    await runOverlay(["\r", "\x1b"]);
    assert.deepEqual(labelCalls, ["Thinking...", undefined, "Thinking..."]);
    const compactLeader = readRow.render(90).map(stripAllEscapes);
    assert.equal(compactLeader.length, 3, "1 top gap + 2 consecutive compact rows");
    assert.match(compactLeader[1]!, /^ ok {4}read {3}src\/app\.ts\s+14ms$/);
    assert.match(compactLeader[2]!, /^ ok {4}bash {3}Say hi\s+echo hi\s+22ms$/);
    assert.deepEqual(bashRow.render(90), []);

    // Toggle Compact mode OFF and Raw tool arguments ON: existing rows show JSON live.
    await runOverlay(["\r", "j", "j", "\r", "\x1b"]);
    assert.match(stripAllEscapes(readRow.render(90).join("\n")), /"path": "src\/app\.ts"/);
    assert.match(stripAllEscapes(bashRow.render(90).join("\n")), /"command": "echo hi"/);
  } finally {
    for (const handler of handlers.get("session_shutdown") ?? []) {
      void handler({ reason: "reload" }, {});
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(agentDir, { recursive: true, force: true });
  }
});

test("resuming a closed session that replays before session_start repaints all tool groups without /reload", async () => {
  initTheme("dark");
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-resume-before-bind-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  let rendererResolver:
    | ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined)
    | undefined;
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    registerCommand: () => undefined,
    registerToolRenderer: (resolver: NonNullable<typeof rendererResolver>) => {
      rendererResolver = resolver;
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
  } as unknown as ExtensionAPI;

  try {
    toolDisplayExtension(pi);
    assert.ok(rendererResolver);

    let renderRequests = 0;
    const mountHistoricalTool = (
      toolName: string,
      id: string,
      args: Record<string, unknown>,
      result: { text: string; details?: unknown; durationMs: number },
    ) => {
      const def = rendererResolver!(toolName, () => undefined);
      const comp = new ToolExecutionComponent(
        toolName,
        id,
        args,
        { showImages: false, imageWidthCells: 20 },
        def,
        {
          requestRender: () => {
            renderRequests += 1;
          },
        } as never,
        agentDir,
      );
      comp.setExpanded(false);
      comp.updateResult(
        {
          content: [{ type: "text", text: result.text }],
          details: result.details,
          isError: false,
          durationMs: result.durationMs,
        },
        false,
      );
      return comp;
    };

    // Simulate MixCode tab resume: transcript.rebuild() mounts and renders all historical tools
    // across multiple turns BEFORE bindExtensions fires session_start.
    const t1Read = mountHistoricalTool(
      "read",
      "turn1-read",
      { path: "src/a.ts" },
      { text: "a", durationMs: 10 },
    );
    const t1Edit = mountHistoricalTool(
      "edit",
      "turn1-edit",
      { path: "src/a.ts", oldText: "a", newText: "b" },
      { text: "ok", details: { diff: "@@ -1 +1 @@\n-a\n+b" }, durationMs: 20 },
    );
    const t2Search = mountHistoricalTool(
      "web_search",
      "turn2-search",
      { queries: ["compact mode resume"] },
      { text: "found", details: { queryCount: 1, totalResults: 5 }, durationMs: 400 },
    );
    const t2Bash = mountHistoricalTool(
      "bash",
      "turn2-bash",
      { command: "bun test", description: "Run tests" },
      { text: "pass", durationMs: 800 },
    );
    const t3Edit = mountHistoricalTool(
      "edit",
      "turn3-edit",
      { path: "src/b.ts", oldText: "x", newText: "y" },
      { text: "ok", details: { diff: "@@ -1 +1 @@\n-x\n+y" }, durationMs: 15 },
    );

    // Pre-session_start render: without branch boundaries yet, later turns' leaders were empty.
    assert.deepEqual(t2Search.render(100), []);
    assert.deepEqual(t3Edit.render(100), []);

    // Now bindExtensions fires session_start with the real multi-turn branch.
    const branch = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "turn1-read" },
            { type: "toolCall", id: "turn1-edit" },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "turn1-read" } },
      { type: "message", message: { role: "toolResult", toolCallId: "turn1-edit" } },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "next" }] } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "turn2-search" },
            { type: "toolCall", id: "turn2-bash" },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "turn2-search" } },
      { type: "message", message: { role: "toolResult", toolCallId: "turn2-bash" } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Applying final edit" },
            { type: "toolCall", id: "turn3-edit" },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "turn3-edit" } },
    ];

    renderRequests = 0;
    for (const handler of handlers.get("session_start") ?? []) {
      void handler(
        { reason: "resume" },
        {
          ui: { notify: () => undefined, setHiddenThinkingLabel: () => undefined },
          sessionManager: { getBranch: () => branch },
        },
      );
    }
    assert.ok(renderRequests >= 5, "session_start must invalidate every pre-mounted tool row");

    // Rendering Turn 2's leader alone (simulating a windowed viewport near the bottom) immediately
    // paints BOTH Turn 2 tools without needing its follower to render first or /reload.
    const turn2Lines = t2Search.render(100).map(stripAllEscapes);
    assert.equal(turn2Lines.length, 3, "1 top gap + 2 Turn 2 rows");
    assert.match(turn2Lines[1]!, /^ ok {4}web_search {2}"compact mode resume" {2}5 sources\s+400ms$/);
    assert.match(turn2Lines[2]!, /^ ok {4}bash {3}Run tests {2}bun test\s+800ms$/);
    assert.deepEqual(t2Bash.render(100), []);

    // Turn 3's leader renders its own group cleanly.
    const turn3Lines = t3Edit.render(100).map(stripAllEscapes);
    assert.equal(turn3Lines.length, 2, "1 top gap + 1 Turn 3 row");
    assert.match(turn3Lines[1]!, /^ ok {4}edit {3}src\/b\.ts \(\+1 -1\)\s+15ms$/);

    // Turn 1's leader drops Turn 2/3 rows and renders only Turn 1's two tools.
    const turn1Lines = t1Read.render(100).map(stripAllEscapes);
    assert.equal(turn1Lines.length, 3, "1 top gap + 2 Turn 1 rows");
    assert.match(turn1Lines[1]!, /^ ok {4}read {3}src\/a\.ts\s+10ms$/);
    assert.match(turn1Lines[2]!, /^ ok {4}edit {3}src\/a\.ts \(\+1 -1\)\s+20ms$/);
    assert.deepEqual(t1Edit.render(100), []);
  } finally {
    for (const handler of handlers.get("session_shutdown") ?? []) {
      void handler({ reason: "reload" }, {});
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(agentDir, { recursive: true, force: true });
  }
});
