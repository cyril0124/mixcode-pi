import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  initTheme,
  SessionManager,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { clearCompactTimers } from "./compact-mode.js";
import {
  buildCompactSummaryParts,
  extractPresetResultSummary,
  summarizeGenericArgs,
} from "./compact-presets.js";
import toolDisplayExtension from "./index.js";
import { stripAllEscapes } from "./render-utils.js";

afterEach(() => {
  clearCompactTimers();
});

async function createDefaultCompactSession() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-presets-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;

  const faux = createFauxCore({ models: [{ id: "preset-test" }] });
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
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(dir, { recursive: true, force: true });
  };

  return { dir, session, dispose };
}

function makeToolComponent(
  session: Awaited<ReturnType<typeof createDefaultCompactSession>>["session"],
  cwd: string,
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
  base?: ToolRenderers,
): ToolExecutionComponent {
  const resolved = session.extensionRunner.resolveToolRenderers(
    toolName,
    () => base ?? session.getToolDefinition(toolName),
  );
  const comp = new ToolExecutionComponent(
    toolName,
    toolCallId,
    args,
    { showImages: false, imageWidthCells: 20 },
    resolved,
    { requestRender: () => undefined } as never,
    cwd,
  );
  comp.markExecutionStarted();
  comp.setArgsComplete();
  return comp;
}

test("web presets format queries, URLs, search content, and structured result details", () => {
  const wsRunning = buildCompactSummaryParts(
    "web_search",
    {
      queries: ["pi-tui renderShell", "ansi width", "box layout"],
      provider: "exa",
      recencyFilter: "week",
    },
    false,
    undefined,
  );
  assert.equal(wsRunning.primary, '"pi-tui renderShell" (+2)');
  assert.equal(wsRunning.secondaryDim, "exa · week");

  const wsDoneSummary = extractPresetResultSummary(
    "web_search",
    { queryCount: 3, successfulQueries: 3, totalResults: 12 },
    "ok",
    false,
  );
  assert.equal(wsDoneSummary.isError, false);
  assert.equal(wsDoneSummary.presetMeta, "12 sources");
  assert.equal(
    buildCompactSummaryParts("web_search", { query: "single query" }, false, wsDoneSummary).primary,
    '"single query"',
  );

  const wsPartialSummary = extractPresetResultSummary(
    "web_search",
    { queryCount: 3, successfulQueries: 2, totalResults: 8 },
    "ok",
    false,
  );
  assert.equal(wsPartialSummary.presetMeta, "2/3 queries · 8 sources");

  const wsErrSummary = extractPresetResultSummary(
    "web_search",
    { error: "Rate limit exceeded" },
    "fallback error",
    false,
  );
  assert.equal(wsErrSummary.isError, true);
  assert.equal(wsErrSummary.errorSnippet, "Rate limit exceeded");

  const fetchSingleMeta = extractPresetResultSummary(
    "fetch_content",
    { urlCount: 1, title: "README", totalChars: 18_240 },
    "body",
    false,
  );
  const fetchSingle = buildCompactSummaryParts(
    "fetch_content",
    { url: "https://github.com/org/repo/" },
    false,
    fetchSingleMeta,
  );
  assert.equal(fetchSingle.primary, "github.com/org/repo");
  assert.equal(fetchSingle.secondaryDim, "README · 18.2k chars");

  const fetchMultiMeta = extractPresetResultSummary(
    "fetch_content",
    { urlCount: 3, successful: 2, totalChars: 5400 },
    "body",
    false,
  );
  const fetchMulti = buildCompactSummaryParts(
    "fetch_content",
    { urls: ["https://a.example.com/doc", "https://b.example.com", "https://c.example.com"] },
    false,
    fetchMultiMeta,
  );
  assert.equal(fetchMulti.primary, "a.example.com/doc (+2)");
  assert.equal(fetchMulti.secondaryDim, "2/3 URLs · 5.4k chars");

  const fetchRaw = buildCompactSummaryParts(
    "fetch_content",
    { url: "https://example.com/data.json", mode: "raw" },
    false,
    undefined,
  );
  assert.equal(fetchRaw.secondaryDim, "raw");

  const getFindMeta = extractPresetResultSummary(
    "get_search_content",
    { matchCount: 4, returnedMatches: 4 },
    "matches",
    false,
  );
  const getFind = buildCompactSummaryParts(
    "get_search_content",
    { responseId: "resp_1234567890", findText: ["renderShell", "width"] },
    false,
    getFindMeta,
  );
  assert.equal(getFind.primary, 'find "renderShell" (+1)');
  assert.equal(getFind.secondaryDim, "4 matches");

  const getPage = buildCompactSummaryParts(
    "get_search_content",
    { responseId: "resp_abcdef12", url: "https://docs.example.com/guide", offset: 4000 },
    false,
    extractPresetResultSummary("get_search_content", { contentLength: 12_500 }, "page", false),
  );
  assert.equal(getPage.primary, "docs.example.com/guide @ 4000");
  assert.equal(getPage.secondaryDim, "12.5k chars");
});

test("ask_user_question preset mirrors native headers, answers, cancellation, errors, and expands to native view", async () => {
  initTheme("dark");
  const { dir, session, dispose } = await createDefaultCompactSession();
  try {
    const multiArgs = {
      questions: [
        { header: "输出格式", question: "选择输出格式？", options: [] },
        { header: "目标范围", question: "选择生效范围？", options: [] },
        { header: "附加选项", question: "启用哪些附加项？", options: [] },
      ],
    };
    const nativeExpandedRenderer: ToolRenderers = {
      renderCall: () => new Text("Ask 输出格式 · 目标范围 · 附加选项", 0, 0),
      renderResult: () => new Text("  输出格式  JSON\n  目标范围  全部模块", 0, 0),
    };

    const answeredComp = makeToolComponent(
      session,
      dir,
      "ask_user_question",
      "ask-1",
      multiArgs,
      nativeExpandedRenderer,
    );
    answeredComp.updateResult(
      {
        content: [{ type: "text", text: "User has answered your questions." }],
        details: {
          cancelled: false,
          answers: [
            {
              questionIndex: 2,
              kind: "multi",
              selected: ["A (Recommended)", "B"],
              answer: "自定义",
            },
            { questionIndex: 0, kind: "option", answer: "JSON (Recommended)" },
            { questionIndex: 1, kind: "custom", answer: "全部模块" },
          ],
        },
        isError: false,
        durationMs: 12_000,
      },
      false,
    );

    const cancelledComp = makeToolComponent(session, dir, "ask_user_question", "ask-2", {
      // Replayed transcripts may store questions as a JSON-encoded string.
      questions: JSON.stringify([{ header: "删除确认", question: "确定删除？", options: [] }]),
    });
    cancelledComp.updateResult(
      {
        content: [{ type: "text", text: "User declined to answer." }],
        details: { cancelled: true, answers: [] },
        isError: false,
        durationMs: 3200,
      },
      false,
    );

    const erroredComp = makeToolComponent(session, dir, "ask_user_question", "ask-3", {
      questions: [{ header: "", question: "没有 header 时回退到问题文本", options: [] }],
    });
    erroredComp.updateResult(
      {
        content: [{ type: "text", text: "No interactive UI available" }],
        details: { cancelled: true, answers: [], error: "no_ui" },
        isError: false,
        durationMs: 15,
      },
      false,
    );

    const lines = answeredComp.render(140).map(stripAllEscapes);
    assert.equal(lines.length, 4, "1 top gap + 3 coalesced ask_user_question rows");
    assert.match(
      lines[1]!,
      /^ ok {4}ask_user_question {2}输出格式 · 目标范围 · 附加选项 {2}✓ JSON · "全部模块" · A, B, "自定义"\s+12s$/,
    );
    assert.match(lines[2]!, /^ ok {4}ask_user_question {2}删除确认 {2}✗ no answer\s+3\.2s$/);
    assert.match(
      lines[3]!,
      /^ fail {2}ask_user_question {2}没有 header 时回退到问题文本 No interactive UI available\s+15ms$/,
    );

    // Clicking the first row expands it in place via its native multi-line renderer.
    const click = answeredComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 4,
      y: 1,
      screenX: 4,
      screenY: 1,
      width: 140,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(click?.handled, true);
    const expanded = answeredComp.render(140).map(stripAllEscapes).join("\n");
    assert.match(expanded, /Ask 输出格式 · 目标范围 · 附加选项/);
    assert.match(expanded, /输出格式 {2}JSON/);
  } finally {
    await dispose();
  }
});

test("Agent, process, TaskUpdate, cron, and codemode presets capture structured fields and details", () => {
  const agentBg = buildCompactSummaryParts(
    "Agent",
    { subagent_type: "Explore", description: "Inspect auth callers" },
    false,
    extractPresetResultSummary(
      "Agent",
      { status: "background", agentId: "explore-2" },
      "ok",
      false,
    ),
  );
  assert.equal(agentBg.primary, "Explore · Inspect auth callers");
  assert.equal(agentBg.secondaryDim, "bg explore-2");

  const agentDone = buildCompactSummaryParts(
    "Agent",
    { subagent_type: "Plan", description: "Design cache" },
    false,
    extractPresetResultSummary(
      "Agent",
      { status: "completed", toolUses: 4, tokens: "12.4k tokens" },
      "ok",
      false,
    ),
  );
  assert.equal(agentDone.secondaryDim, "4 tools · 12.4k tokens");

  const procStart = buildCompactSummaryParts(
    "process",
    { action: "start", name: "dev-server", command: "npm run dev" },
    false,
    undefined,
  );
  assert.equal(procStart.primary, "start dev-server");
  assert.equal(procStart.secondaryDim, "npm run dev");

  const procOutput = buildCompactSummaryParts(
    "process",
    { action: "output", id: "proc_1", pattern: "listening" },
    false,
    undefined,
  );
  assert.equal(procOutput.primary, "output proc_1");
  assert.equal(procOutput.secondaryDim, '"listening"');

  const taskUp = buildCompactSummaryParts(
    "TaskUpdate",
    { taskId: "5", status: "in_progress", owner: "worker-1" },
    false,
    undefined,
  );
  assert.equal(taskUp.primary, "#5 → in_progress");
  assert.equal(taskUp.secondaryDim, "@worker-1");

  const cronAdd = buildCompactSummaryParts(
    "cron",
    { action: "add", name: "daily-check", schedule: "0 9 * * *", prompt: "Check build" },
    false,
    undefined,
  );
  assert.equal(cronAdd.primary, "add daily-check");
  assert.equal(cronAdd.secondaryDim, "0 9 * * *");

  const cmSettled = buildCompactSummaryParts(
    "codemode",
    {
      code: "await Promise.all([tools.read({ path: 'a.ts' }), tools.grep({ pattern: 'foo' }), tools.read({ path: 'b.ts' })]);",
    },
    false,
    extractPresetResultSummary(
      "codemode",
      {
        calls: [
          { id: "1", name: "read", status: "ok" },
          { id: "2", name: "grep", status: "ok" },
          { id: "3", name: "read", status: "ok" },
        ],
      },
      "ok",
      false,
    ),
  );
  assert.equal(cmSettled.primary, "3 calls");
  assert.equal(cmSettled.secondaryDim, "read ×2, grep");

  const cmPartialError = buildCompactSummaryParts(
    "codemode",
    { code: "await tools.bash({ command: 'false' });" },
    true,
    extractPresetResultSummary(
      "codemode",
      { calls: [{ id: "1", name: "bash", status: "error" }] },
      "Script failed\nWall time 0.12 seconds\nOutput:\nReferenceError: boom is not defined\n",
      true,
    ),
  );
  assert.equal(cmPartialError.primary, "1 call (1 failed)");
  assert.equal(cmPartialError.errorDetail, "ReferenceError: boom is not defined");

  const cmNoCalls = buildCompactSummaryParts(
    "codemode",
    { code: "// pure js\nconst total = 1 + 2;\nreturn total;" },
    false,
    extractPresetResultSummary("codemode", { calls: [] }, "3", false),
  );
  assert.equal(cmNoCalls.primary, "const total = 1 + 2;");
  assert.equal(cmNoCalls.secondaryDim, "(3 lines)");
});

test("enhanced generic fallback covers simple tools, string arrays, and URL shortening without presets", () => {
  assert.equal(
    summarizeGenericArgs({ claim: "SQLite WAL supports concurrent reads", queries: ["q1", "q2"] }),
    "SQLite WAL supports concurrent reads",
  );
  assert.equal(
    summarizeGenericArgs({
      subject: "Add compact presets",
      description: "Long multi-line spec...",
    }),
    "Add compact presets",
  );
  assert.equal(summarizeGenericArgs({ taskId: "42" }), "42");
  assert.equal(summarizeGenericArgs({ agent_id: "explore-1" }), "explore-1");
  assert.equal(
    summarizeGenericArgs({ agent_id: "explore-1", message: "Focus on src/auth" }),
    "Focus on src/auth",
  );
  assert.equal(
    summarizeGenericArgs({ urls: ["https://docs.example.com/a/", "https://docs.example.com/b"] }),
    "docs.example.com/a (+1)",
  );
  assert.equal(summarizeGenericArgs({ tags: ["alpha", "beta", "gamma"] }), "tags=alpha (+2)");
});

test("real ToolExecutionComponent preserves verbatim tool names, coalesces presets, and bounds width", async () => {
  initTheme("dark");
  const { dir, session, dispose } = await createDefaultCompactSession();
  try {
    const ws = makeToolComponent(session, dir, "web_search", "c-1", {
      queries: ["中文搜索关键词", "second query"],
    });
    ws.updateResult(
      {
        content: [{ type: "text", text: "results" }],
        details: { queryCount: 2, successfulQueries: 2, totalResults: 6 },
        isError: false,
        durationMs: 920,
      },
      false,
    );

    const sc = makeToolComponent(session, dir, "source_check", "c-2", {
      claim: "SQLite WAL 模式支持并发读取",
    });
    sc.updateResult(
      {
        content: [{ type: "text", text: "checked" }],
        details: {},
        isError: false,
        durationMs: 1400,
      },
      false,
    );

    const cm = makeToolComponent(session, dir, "codemode", "c-3", {
      code: `await tools.read({ path: 'src/index.ts' }); await tools.grep({ pattern: '${"a".repeat(160)}' }); await tools.edit({ path: 'src/index.ts', oldText: 'old', newText: 'new' });`,
    });
    cm.updateResult(
      {
        content: [],
        details: { calls: [{ id: "1", name: "read", status: "running" }] },
        isError: false,
      },
      true,
    );
    const partialRows = ws.render(80).map(stripAllEscapes);
    assert.equal(partialRows.length, 4, "1 top gap + 3 consecutive rows");
    assert.match(partialRows[3]!, /^ run {3}codemode {2}1 call {2}read\s+~ 0s$/);

    cm.updateResult(
      {
        content: [{ type: "text", text: "Script completed\nWall time 0.12 seconds\nOutput:\nok" }],
        details: {
          calls: [
            { id: "1", name: "read", status: "ok" },
            { id: "2", name: "grep", status: "ok" },
            { id: "3", name: "edit", status: "ok" },
          ],
        },
        isError: false,
        durationMs: 120,
      },
      false,
    );

    const rows = ws.render(80).map(stripAllEscapes);
    assert.equal(rows.length, 4, "1 top gap + 3 consecutive rows");
    assert.match(rows[1]!, /^ ok {4}web_search {2}"中文搜索关键词" \(\+1\) {2}6 sources\s+920ms$/);
    assert.match(rows[2]!, /^ ok {4}source_check {2}SQLite WAL 模式支持并发读取\s+1\.4s$/);
    assert.match(rows[3]!, /^ ok {4}codemode {2}3 calls {2}read, grep, edit\s+120ms$/);
    assert.deepEqual(sc.render(80), []);
    assert.deepEqual(cm.render(80), []);

    for (const width of [28, 45, 80]) {
      for (const line of ws.render(width)) {
        assert.ok(visibleWidth(line) <= width, `width ${width} exceeded: ${stripAllEscapes(line)}`);
      }
    }
  } finally {
    await dispose();
  }
});

test("preset and generic extractors stay O(1) fast and bounded on 100 KB code and 5000-item arrays", () => {
  const hugeCode = `// header\nconst target = 1;\n${"x".repeat(100_000)}`;
  const hugeQueries = Array.from({ length: 5_000 }, (_, i) => `query-${i}-${"a".repeat(200)}`);
  const hugeUrls = Array.from(
    { length: 5_000 },
    (_, i) => `https://example.com/item/${i}/${"b".repeat(200)}`,
  );

  const start = performance.now();
  for (let i = 0; i < 100; i += 1) {
    const cm = buildCompactSummaryParts("codemode", { code: hugeCode }, false, undefined);
    assert.equal(cm.primary, "const target = 1;");
    assert.equal(cm.secondaryDim, "(98 KB)");

    const ws = buildCompactSummaryParts("web_search", { queries: hugeQueries }, false, undefined);
    assert.match(ws.primary, /^"query-0-a+" \(\+4999\)$/);
    assert.ok(ws.primary.length <= 530);

    const gen = summarizeGenericArgs({ urls: hugeUrls });
    assert.match(gen, /^example\.com\/item\/0\/b+ \(\+4999\)$/);
    assert.ok(gen.length <= 530);
  }
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 250, `100 iterations on huge payloads took ${elapsedMs.toFixed(1)}ms`);
});
