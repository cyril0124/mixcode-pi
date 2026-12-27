import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  type AskUserQuestionConfig,
  askUserQuestionConfigPath,
  loadAskUserQuestionConfig,
  parseAskUserQuestionConfig,
  writeAskUserQuestionConfig,
} from "./config.js";
import { AskUserQuestionConfigOverlay } from "./config-overlay.js";
import { QuestionnaireDialogComponent } from "./dialog.js";
import mpiAskUserQuestionExtension from "./index.js";
import { formatQuestionnaireToolResult, QuestionnaireStore } from "./state.js";
import { renderAskResult } from "./transcript.js";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  type NormalizedQuestionnaire,
  type QuestionnaireResult,
  type TspNode,
  type TspRenderContext,
} from "./types.js";

const MOCK_THEME = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function createMockTspContext(cols = 120): TspRenderContext {
  return {
    cols,
    rows: 36,
    dark: true,
    reduceMotion: false,
    hour12: false,
    capabilities: {
      kinds: new Set([
        "overlay",
        "tabs",
        "split",
        "list",
        "switch",
        "editor",
        "input",
        "md",
        "card",
        "button",
        "badge",
        "kbd",
      ]),
      features: new Set(["styles", "adopt"]),
    },
  };
}

function findNode(root: TspNode, predicate: (node: TspNode) => boolean): TspNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.c ?? []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return undefined;
}

const RECOMMENDED_DATA: NormalizedQuestionnaire = {
  questions: [
    {
      header: "Strategy",
      question: "Pick a rollout strategy",
      multiSelect: false,
      options: [
        { label: "Direct", description: "Deploy to 100% immediately." },
        { label: "Canary (Recommended)", description: "Roll out gradually." },
      ],
    },
    {
      header: "Checks",
      question: "Which checks should run?",
      multiSelect: true,
      options: [
        { label: "Lint (Recommended)", description: "Run linter." },
        { label: "E2E (Recommended)", description: "Run end-to-end suite." },
        { label: "Bench", description: "Run benchmarks." },
      ],
    },
  ],
};

const NO_RECOMMENDED_DATA: NormalizedQuestionnaire = {
  questions: [
    {
      header: "Target",
      question: "Which environment?",
      multiSelect: false,
      options: [
        { label: "Staging", description: "Pre-production." },
        { label: "Production", description: "Live cluster." },
      ],
    },
  ],
};

const tempDirs: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function makeTempAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-ask-timeout-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("mpi-ask-user-question config parsing & persistence", () => {
  test("returns defaults when missing and rejects unknown keys or invalid values", () => {
    const dir = makeTempAgentDir();
    const loaded = loadAskUserQuestionConfig(dir);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.config).toEqual({ timeoutSeconds: 0, fallback: "cancel" });
    }

    expect(parseAskUserQuestionConfig({ timeoutSeconds: -1 }).ok).toBe(false);
    expect(parseAskUserQuestionConfig({ timeoutSeconds: 1.5 }).ok).toBe(false);
    expect(parseAskUserQuestionConfig({ fallback: "auto" }).ok).toBe(false);
    expect(parseAskUserQuestionConfig({ extra: true }).ok).toBe(false);

    const written = writeAskUserQuestionConfig(dir, { timeoutSeconds: 90, fallback: "first" });
    expect(written.ok).toBe(true);
    const reloaded = loadAskUserQuestionConfig(dir);
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      expect(reloaded.config).toEqual({ timeoutSeconds: 90, fallback: "first" });
    }

    fs.writeFileSync(askUserQuestionConfigPath(dir), "{ bad json", "utf8");
    const broken = loadAskUserQuestionConfig(dir);
    expect(broken.ok).toBe(false);
  });
});

describe("QuestionnaireStore timeout resolution & formatting", () => {
  test("auto-selects recommended options and preserves already-answered questions", () => {
    const store = new QuestionnaireStore(RECOMMENDED_DATA);
    store.chooseSingleOption(0, 0); // user chose "Direct" for Q1

    const res = store.buildTimeoutResult("cancel", 60);
    expect(res.cancelled).toBe(false);
    expect(res.autoSubmitted).toBe(true);
    expect(res.timedOut).toBe(true);
    expect(res.timeoutSeconds).toBe(60);
    expect(res.answers[0]?.selectedOptions).toEqual(["Direct"]);
    expect(res.answers[1]?.selectedOptions).toEqual(["Lint (Recommended)", "E2E (Recommended)"]);

    const formatted = formatQuestionnaireToolResult(res);
    expect(formatted.content[0]?.text).toContain("Auto-selected on timeout after 60s");
    expect(formatted.details.autoSubmitted).toBe(true);
    expect(formatted.details.timedOut).toBe(true);

    const comp = renderAskResult(formatted, MOCK_THEME, { expanded: false, isError: false });
    expect(comp.render(100)[0]).toContain("Auto-selected on timeout after 60s");
    const tsp = comp.renderTsp(createMockTspContext()) as TspNode;
    expect(findNode(tsp, (n) => n.id === "auto-timeout.b" && n.k === "badge")).toBeDefined();
  });

  test("honors fallback=cancel vs fallback=first when no (Recommended) tag exists", () => {
    const store = new QuestionnaireStore(NO_RECOMMENDED_DATA);

    const cancelled = store.buildTimeoutResult("cancel", 30);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.timedOut).toBe(true);
    const formattedCancel = formatQuestionnaireToolResult(cancelled);
    expect(formattedCancel.content[0]?.text).toContain("timed out after 30s");
    const cancelComp = renderAskResult(formattedCancel, MOCK_THEME, {
      expanded: false,
      isError: false,
    });
    expect(cancelComp.render(90)[0]).toContain("Timed out (30s)");
    const cancelTsp = cancelComp.renderTsp(createMockTspContext()) as TspNode;
    expect(findNode(cancelTsp, (n) => n.id === "timeout-cancel.b")).toBeDefined();

    const firstPicked = store.buildTimeoutResult("first", 30);
    expect(firstPicked.cancelled).toBe(false);
    expect(firstPicked.autoSubmitted).toBe(true);
    expect(firstPicked.answers[0]?.selectedOptions).toEqual(["Staging"]);
  });
});

describe("QuestionnaireDialogComponent countdown & pause", () => {
  test("auto-submits recommended answers when countdown reaches 0", async () => {
    let settled: QuestionnaireResult | undefined;
    const dialog = new QuestionnaireDialogComponent({
      data: RECOMMENDED_DATA,
      theme: MOCK_THEME,
      requestRender: () => {},
      done: (res) => {
        settled = res;
      },
      timeoutSeconds: 2,
      timeoutFallback: "cancel",
      tickIntervalMs: 15,
    });

    // Countdown appears in both TUI header and TSP header button.
    expect(dialog.render(96)[0]).toContain("auto 2s");
    const tsp = dialog.renderTsp(createMockTspContext());
    expect(findNode(tsp, (n) => n.id === "mpi.ask.ov.pause-timeout")).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 90));
    dialog.dispose();

    expect(settled).toBeDefined();
    expect(settled?.cancelled).toBe(false);
    expect(settled?.autoSubmitted).toBe(true);
    expect(settled?.answers[0]?.selectedOptions).toEqual(["Canary (Recommended)"]);
    expect(settled?.answers[1]?.selectedOptions).toEqual([
      "Lint (Recommended)",
      "E2E (Recommended)",
    ]);
  });

  test("stops countdown immediately on TUI keypress or TSP interaction/pause", async () => {
    let settledTui: QuestionnaireResult | undefined;
    const tuiDialog = new QuestionnaireDialogComponent({
      data: RECOMMENDED_DATA,
      theme: MOCK_THEME,
      requestRender: () => {},
      done: (res) => {
        settledTui = res;
      },
      timeoutSeconds: 2,
      timeoutFallback: "cancel",
      tickIntervalMs: 15,
    });

    tuiDialog.handleInput("j");
    expect(tuiDialog.render(96)[0]).not.toContain("auto ");

    let settledTsp: QuestionnaireResult | undefined;
    const tspDialog = new QuestionnaireDialogComponent({
      data: RECOMMENDED_DATA,
      theme: MOCK_THEME,
      requestRender: () => {},
      done: (res) => {
        settledTsp = res;
      },
      timeoutSeconds: 2,
      timeoutFallback: "cancel",
      tickIntervalMs: 15,
    });

    expect(
      tspDialog.handleTspEvent({
        ev: "action",
        id: "mpi.ask.ov.pause-timeout",
        act: "ask-pause-timeout",
      }),
    ).toBe(true);
    const tspAfterPause = tspDialog.renderTsp(createMockTspContext());
    expect(findNode(tspAfterPause, (n) => n.id === "mpi.ask.ov.pause-timeout")).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 80));
    tuiDialog.dispose();
    tspDialog.dispose();

    expect(settledTui).toBeUndefined();
    expect(settledTsp).toBeUndefined();
  });
});

describe("AskUserQuestionConfigOverlay & /ask-user-question command", () => {
  test("config overlay edits timeout and fallback across TUI and TSP", () => {
    const dir = makeTempAgentDir();
    let current: AskUserQuestionConfig = { timeoutSeconds: 0, fallback: "cancel" };
    let closed = false;
    const overlay = new AskUserQuestionConfigOverlay({
      theme: MOCK_THEME,
      requestRender: () => {},
      done: () => {
        closed = true;
      },
      configPath: askUserQuestionConfigPath(dir),
      initial: current,
      persist: (next) => {
        const res = writeAskUserQuestionConfig(dir, next);
        if (!res.ok) return { ok: false, error: res.error };
        current = next;
        return { ok: true, config: next };
      },
      onError: () => {},
    });

    const tsp = overlay.renderTsp(createMockTspContext());
    expect(tsp.k).toBe("overlay");
    expect(overlay.getTspFocusId()).toBeNull();

    expect(
      overlay.handleTspEvent({ ev: "action", id: "mpi.ask.cfg.preset.120", act: "cfg-preset" }),
    ).toBe(true);
    expect(current.timeoutSeconds).toBe(120);

    expect(overlay.handleTspEvent({ ev: "change", id: "mpi.ask.cfg.fallback", value: true })).toBe(
      true,
    );
    expect(current.fallback).toBe("first");

    const lines = overlay.render(80);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
    expect(lines.some((line) => line.includes("120s (2m)"))).toBe(true);

    overlay.handleInput("q");
    expect(closed).toBe(true);
  });

  test("command updates config and execute() reads it", async () => {
    const dir = makeTempAgentDir();
    process.env.PI_CODING_AGENT_DIR = dir;

    const tools = new Map<string, ToolDefinition>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const fakePi = {
      on() {},
      registerTool(def: ToolDefinition) {
        tools.set(def.name, def);
      },
      registerCommand(
        name: string,
        def: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) {
        commands.set(name, def);
      },
    } as unknown as ExtensionAPI;

    mpiAskUserQuestionExtension(fakePi);
    const cmd = commands.get("ask-user-question");
    expect(cmd).toBeDefined();

    const notes: Array<{ msg: string; level?: string }> = [];
    const cmdCtx = {
      hasUI: true,
      ui: {
        notify(msg: string, level?: string) {
          notes.push({ msg, level });
        },
      },
    };

    await cmd!.handler("timeout 1", cmdCtx);
    await cmd!.handler("fallback first", cmdCtx);
    await cmd!.handler("status", cmdCtx);
    expect(notes.at(-1)?.msg).toContain("timeout=1s, fallback=first");

    await cmd!.handler("timeout bad", cmdCtx);
    expect(notes.at(-1)?.level).toBe("error");

    // Verify execute() loads the persisted config and auto-submits when no user input arrives.
    const tool = tools.get(ASK_USER_QUESTION_TOOL_NAME)!;
    const toolResult = await tool.execute(
      "call-timeout-e2e",
      {
        questions: [
          {
            header: "Target",
            question: "Pick deployment target",
            options: [
              { label: "Staging", description: "Pre-production." },
              { label: "Production", description: "Live cluster." },
            ],
          },
        ],
      },
      undefined as never,
      undefined,
      {
        hasUI: true,
        cwd: process.cwd(),
        ui: {
          notify() {},
          custom: (factory: unknown) =>
            new Promise<QuestionnaireResult>((resolve) => {
              const build = factory as (
                tui: { requestRender: () => void },
                theme: typeof MOCK_THEME,
                keybindings: undefined,
                done: (res: QuestionnaireResult) => void,
              ) => QuestionnaireDialogComponent;
              build({ requestRender: () => {} }, MOCK_THEME, undefined, resolve);
            }),
        },
      } as never,
    );

    expect(toolResult.details).toMatchObject({
      cancelled: false,
      autoSubmitted: true,
      timedOut: true,
      timeoutSeconds: 1,
    });
    expect(toolResult.content[0]).toEqual({
      type: "text",
      text: "[Auto-selected on timeout after 1s — not confirmed by the user; treat as policy default]\nTarget (Pick deployment target): Staging",
    });
  });
});
