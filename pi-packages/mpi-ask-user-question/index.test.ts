import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { QuestionnaireDialogComponent } from "./dialog.js";
import mpiAskUserQuestionExtension from "./index.js";
import { formatQuestionnaireToolResult, QuestionnaireStore } from "./state.js";
import { renderAskCall, renderAskResult } from "./transcript.js";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  type NormalizedQuestionnaire,
  normalizeAndValidateParams,
  type QuestionnaireResult,
  type TspNode,
  type TspRenderContext,
} from "./types.js";

const MOCK_THEME = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function createMockTspContext(): TspRenderContext {
  return {
    cols: 120,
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

const MULTI_QUESTION_DATA: NormalizedQuestionnaire = {
  questions: [
    {
      header: "Layout",
      question: "Which layout do you prefer?",
      multiSelect: false,
      options: [
        {
          label: "Split view (Recommended)",
          description: "Show options on the left and preview on the right.",
          preview: "```text\n[ Options ] | [ Preview ]\n```",
        },
        {
          label: "Stacked cards",
          description: "Single vertical column for narrow viewports.",
          preview: "```text\n[ Options ]\n[ Preview ]\n```",
        },
      ],
    },
    {
      header: "Features",
      question: "Which extras should we enable?",
      multiSelect: true,
      options: [
        { label: "Notes", description: "Allow per-question notes." },
        { label: "Temporary hide", description: "Minimize dialog to read chat." },
      ],
    },
  ],
};

describe("mpi-ask-user-question validation", () => {
  test("validates normal params and unwraps double-encoded JSON strings", () => {
    const doubleEncoded = {
      questions: JSON.stringify([
        {
          header: "Mode",
          question: "Pick mode\r\nnow",
          options: [
            { label: "Fast", description: "Quick mode" },
            { label: "Safe", description: "Thorough mode" },
          ],
        },
      ]),
    };
    const res = normalizeAndValidateParams(doubleEncoded);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.questions[0]?.question).toBe("Pick mode\nnow");
    }
  });

  test("rejects reserved custom option labels and preview on multiSelect", () => {
    const reserved = normalizeAndValidateParams({
      questions: [
        {
          header: "Bad",
          question: "Pick one",
          options: [
            { label: "A", description: "Option A" },
            { label: "Type something.", description: "Not allowed" },
          ],
        },
      ],
    });
    expect(reserved.ok).toBe(false);

    const previewMulti = normalizeAndValidateParams({
      questions: [
        {
          header: "Bad",
          question: "Pick many",
          multiSelect: true,
          options: [
            { label: "A", description: "Option A", preview: "```ts\nconst a = 1;\n```" },
            { label: "B", description: "Option B" },
          ],
        },
      ],
    });
    expect(previewMulti.ok).toBe(false);
  });
});

describe("QuestionnaireDialogComponent TSP & TUI dual skins", () => {
  test("renders native Tern TSP overlay, handles custom reply, temporary hide, multi-select, and submit", () => {
    let settled: QuestionnaireResult | undefined;
    let renders = 0;
    const dialog = new QuestionnaireDialogComponent({
      data: MULTI_QUESTION_DATA,
      theme: MOCK_THEME,
      requestRender: () => {
        renders++;
      },
      done: (res) => {
        settled = res;
      },
    });

    const context = createMockTspContext();
    const initialTree = dialog.renderTsp(context);
    expect(initialTree.k).toBe("overlay");
    expect(initialTree.p?.modal).toBe(true);
    expect(
      findNode(initialTree, (n) => n.k === "tabs" && n.p?.variant === "segmented"),
    ).toBeDefined();
    expect(findNode(initialTree, (n) => n.p?.role === "mpi.dlg.columns")).toBeDefined();
    expect(findNode(initialTree, (n) => n.p?.role === "mpi.dlg.option")).toBeDefined();
    expect(findNode(initialTree, (n) => n.k === "md")).toBeDefined();
    expect(findNode(initialTree, (n) => n.id === "mpi.ask.ov.hide")?.p?.text).toBe("Hide");

    // Pick custom reply on Q1 and type text.
    expect(
      dialog.handleTspEvent({
        ev: "action",
        id: "mpi.ask.ov.opt.0.custom",
        act: "ask-pick-custom",
      }),
    ).toBe(true);
    expect(dialog.getTspFocusId()).toBe("mpi.ask.ov.custom.0");
    expect(
      dialog.handleTspEvent({
        ev: "edit",
        id: "mpi.ask.ov.custom.0",
        from: 0,
        to: 0,
        text: "Use compact drawer",
        cursor: 18,
      }),
    ).toBe(true);

    // Temporarily hide dialog via header Hide button -> distinct non-modal bottom pill.
    expect(dialog.handleTspEvent({ ev: "action", id: "mpi.ask.ov.hide", act: "ask-hide" })).toBe(
      true,
    );
    expect(dialog.store.hidden).toBe(true);
    expect(dialog.getTspFocusId()).toBeNull();
    const hiddenTree = dialog.renderTsp(context);
    expect(hiddenTree.k).toBe("overlay");
    expect(hiddenTree.id).toBe("mpi.ask.ov.min");
    expect(hiddenTree.p?.modal).toBe(false);
    expect(hiddenTree.p?.anchor).toBe("bottom");
    expect(hiddenTree.p?.role).toBe("mpi.dlg.minimized");

    // Restore via Show button, then verify Kitty Shift+H and key-release guard.
    expect(dialog.handleTspEvent({ ev: "action", id: "mpi.ask.ov.show", act: "ask-show" })).toBe(
      true,
    );
    expect(dialog.store.hidden).toBe(false);
    dialog.store.inputFocus = "none";
    dialog.handleInput("\x1b[104;2u"); // Kitty Shift+H
    expect(dialog.store.hidden).toBe(true);
    dialog.handleInput("\x1b[104;2:3u"); // Kitty key release must not restore
    expect(dialog.store.hidden).toBe(true);
    dialog.handleInput("\x1b[104;2u"); // Kitty Shift+H restores
    expect(dialog.store.hidden).toBe(false);

    // Narrow / mobile viewport stacks preview vertically, wraps footer, and switches to full-width card.
    const narrowTree = new QuestionnaireDialogComponent({
      data: MULTI_QUESTION_DATA,
      theme: MOCK_THEME,
      requestRender: () => {},
      done: () => {},
    }).renderTsp({ ...context, cols: 48, rows: 36 });
    expect(narrowTree.p?.size).toBe("full");
    expect(narrowTree.p?.mark).toBe("narrow");
    expect(findNode(narrowTree, (n) => n.p?.role === "mpi.dlg.columns")).toBeUndefined();
    expect(findNode(narrowTree, (n) => n.k === "md")).toBeDefined();
    expect(findNode(narrowTree, (n) => n.id === "mpi.ask.ov.foot")?.p?.wrap).toBe(true);

    // Switch to Q2 via segmented tabs (custom editor collapsed by default), toggle switch, Review & Submit.
    expect(dialog.handleTspEvent({ ev: "select", id: "mpi.ask.ov.tabs", item: "tab-1" })).toBe(
      true,
    );
    const q2Tree = dialog.renderTsp(context);
    expect(findNode(q2Tree, (n) => n.id === "mpi.ask.ov.custom.1")).toBeUndefined();
    expect(dialog.handleTspEvent({ ev: "change", id: "mpi.ask.ov.sw.1.0", value: true })).toBe(
      true,
    );
    expect(dialog.handleTspEvent({ ev: "select", id: "mpi.ask.ov.tabs", item: "review" })).toBe(
      true,
    );

    const reviewTree = dialog.renderTsp(context);
    expect(findNode(reviewTree, (n) => n.p?.role === "mpi.dlg.review-list")).toBeDefined();

    expect(
      dialog.handleTspEvent({ ev: "action", id: "mpi.ask.ov.submit", act: "ask-submit" }),
    ).toBe(true);
    expect(settled?.cancelled).toBe(false);
    expect(settled?.answers[0]?.customText).toBe("Use compact drawer");
    expect(settled?.answers[1]?.selectedOptions).toEqual(["Notes"]);
    expect(renders).toBeGreaterThan(0);
  });

  test("keeps TUI rounded frame, wide two-column preview, narrow stack, text paste, and temporary hide aligned", () => {
    const dialog = new QuestionnaireDialogComponent({
      data: MULTI_QUESTION_DATA,
      theme: MOCK_THEME,
      requestRender: () => {},
      done: () => {},
    });

    for (const width of [104, 48]) {
      const lines = dialog.render(width);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      expect(lines[0]).toContain("╭─");
      expect(lines[lines.length - 1]).toContain("╰");
      expect(visibleWidth(lines[0]!)).toBe(width);
      expect(visibleWidth(lines[lines.length - 1]!)).toBe(width);
      expect(lines.some((line) => line.includes("```"))).toBe(false);
    }

    const wideLines = dialog.render(104);
    expect(
      wideLines.some(
        (line) => line.includes("Split view") && line.includes("Preview · Split view"),
      ),
    ).toBe(true);

    // Focus empty custom input via Vim j, j, Enter and verify placeholder + bracketed text paste.
    dialog.handleInput("j");
    dialog.handleInput("j");
    dialog.handleInput("\r");
    const customLines = dialog.render(72);
    expect(customLines.some((line) => line.includes("┌─ Custom reply"))).toBe(true);
    expect(customLines.some((line) => line.includes("▏Type your custom answer"))).toBe(true);

    dialog.handleInput("\x1b[200~keep-this\x1b[201~");
    expect(dialog.store.drafts[0]?.customText).toBe("keep-this");

    // Temporarily hide with Alt+H -> single-line peek bar -> restore with Enter preserving draft.
    dialog.handleInput("\x1bh");
    expect(dialog.store.hidden).toBe(true);
    const hiddenLines = dialog.render(96);
    expect(hiddenLines.length).toBe(1);
    expect(hiddenLines[0]).toContain("Ask hidden");
    expect(visibleWidth(hiddenLines[0]!)).toBeLessThanOrEqual(96);

    dialog.handleInput("\r");
    expect(dialog.store.hidden).toBe(false);
    expect(dialog.store.drafts[0]?.customText).toBe("keep-this");
  });

  test("supports remapped Ctrl+J newline, Ctrl+- undo, and multi-question tab hints", () => {
    const dialog = new QuestionnaireDialogComponent({
      data: MULTI_QUESTION_DATA,
      theme: MOCK_THEME,
      keybindings: {
        matches: (data, action) => {
          if (action === "tui.input.newLine") return data === "\n";
          if (action === "tui.editor.undo") return data === "\x1f";
          return false;
        },
      },
      requestRender: () => {},
      done: () => {},
    });

    expect(dialog.render(100).some((line) => line.includes("←/→/h/l tab"))).toBe(true);
    expect(dialog.render(48).some((line) => line.includes("h/l tab"))).toBe(true);

    dialog.handleInput("3");
    expect(dialog.store.inputFocus).toBe("custom");
    dialog.handleInput("a");
    dialog.handleInput("\n");
    dialog.handleInput("b");
    expect(dialog.store.drafts[0]?.customText).toBe("a\nb");
    dialog.handleInput("\x1f");
    expect(dialog.store.drafts[0]?.customText).toBe("a\n");
  });

  test("renders dual-skin transcript call and result components", () => {
    const callComp = renderAskCall(MULTI_QUESTION_DATA, MOCK_THEME);
    expect(callComp.render(60)[0]).toContain("Layout · Features");
    const context = createMockTspContext();
    const callTsp = callComp.renderTsp(context) as TspNode;
    expect(callTsp.k).toBe("row");

    const store = new QuestionnaireStore({ questions: [MULTI_QUESTION_DATA.questions[0]!] });
    store.chooseSingleOption(0, 0);
    const formatted = formatQuestionnaireToolResult(store.buildResult(false));

    const resComp = renderAskResult(formatted, MOCK_THEME, { expanded: false, isError: false });
    expect(resComp.render(80)[0]).toContain("Split view (Recommended)");
    const resTsp = resComp.renderTsp(context) as TspNode;
    expect(resTsp.k).toBe("col");
    expect(findNode(resTsp, (n) => n.k === "badge" && n.p?.text === "Layout")).toBeDefined();
  });
});

describe("extension registration and RPC fallback", () => {
  test("registers ask_user_question and falls back to select/input when custom returns undefined", async () => {
    const tools = new Map<string, ToolDefinition>();
    const fakePi = {
      registerTool(def: ToolDefinition) {
        tools.set(def.name, def);
      },
    } as unknown as ExtensionAPI;

    mpiAskUserQuestionExtension(fakePi);
    const tool = tools.get(ASK_USER_QUESTION_TOOL_NAME);
    expect(tool).toBeDefined();

    const result = await tool!.execute(
      "call-1",
      {
        questions: [
          {
            header: "Engine",
            question: "Pick engine",
            options: [
              { label: "Fast", description: "Speed" },
              { label: "Accurate", description: "Precision" },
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
          custom: async () => undefined,
          select: async () => "Fast — Speed",
          input: async () => undefined,
        },
      } as never,
    );

    expect(result.content[0]).toEqual({ type: "text", text: "Engine (Pick engine): Fast" });
  });
});
