import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { createPromptHistoryBrowserComponent } from "./prompt-history-browser.js";

const mockTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
  getBgAnsi: () => "",
} as unknown as Theme;

interface AnyNode {
  id: string;
  k: string;
  p?: Record<string, unknown>;
  c?: AnyNode[];
}

function walk(node: AnyNode, fn: (n: AnyNode) => void): void {
  fn(node);
  for (const child of node.c ?? []) walk(child, fn);
}

describe("mpi-prompt-history native TSP", () => {
  test("renders overlay with scope tabs, search input, list, and full preview without rows fallback", () => {
    let inserted: string | null | undefined;
    let copied: string | undefined;
    const comp = createPromptHistoryBrowserComponent({
      tui: { terminal: { columns: 120, rows: 36 }, requestRender: () => {} },
      theme: mockTheme,
      items: [
        { text: "Fix build failure in packages/tui", timestamp: new Date().toISOString() },
        {
          text: "Line 1 of multiline prompt\nLine 2 with details\nLine 3",
          timestamp: new Date().toISOString(),
        },
      ],
      done: (result) => {
        inserted = result;
      },
      copy: (text) => {
        copied = text;
      },
      workdir: "/tmp/demo-repo",
      loadWorkdirItems: async () => [{ text: "Workdir prompt entry" }],
      loadGlobalItems: async () => [{ text: "Global prompt entry" }],
    });

    const tree = comp.renderTsp({ cols: 120, rows: 36 }) as unknown as AnyNode;
    expect(tree.k).toBe("overlay");
    expect(tree.p?.size).toBe("lg");

    const kinds = new Set<string>();
    walk(tree, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("tabs")).toBe(true);
    expect(kinds.has("input")).toBe(true);
    expect(kinds.has("list")).toBe(true);

    // Search edit filters list and focuses input
    expect(comp.getTspFocusId()).toBeNull();
    expect(comp.handleTspEvent({ ev: "focus", id: "mpi.ph.ov.search" })).toBe(true);
    expect(comp.getTspFocusId()).toBe("mpi.ph.ov.search");
    expect(
      comp.handleTspEvent({ ev: "edit", id: "mpi.ph.ov.search", from: 0, to: 0, text: "build" }),
    ).toBe(true);

    const filteredTree = comp.renderTsp({ cols: 120, rows: 36 }) as unknown as AnyNode;
    const items: AnyNode[] = [];
    walk(filteredTree, (n) => {
      if (n.k === "item") items.push(n);
    });
    expect(items.length).toBe(1);
    expect(String(items[0]?.p?.label)).toContain("Fix build failure");

    // Copy action invokes copy callback and closes
    expect(comp.handleTspEvent({ ev: "action", id: "mpi.ph.ov.copy", act: "copy" })).toBe(true);
    expect(copied).toBe("Fix build failure in packages/tui");
    expect(inserted).toBeNull();
  });

  test("activates prompt on double-click and adapts to narrow layout", () => {
    let inserted: string | null | undefined;
    const comp = createPromptHistoryBrowserComponent({
      tui: { terminal: { columns: 70, rows: 30 }, requestRender: () => {} },
      theme: mockTheme,
      items: [{ text: "First prompt" }, { text: "Second prompt" }],
      done: (result) => {
        inserted = result;
      },
    });

    const narrow = comp.renderTsp({ cols: 64, rows: 24 }) as unknown as AnyNode;
    expect(narrow.p?.size).toBe("full");
    expect(narrow.p?.mark).toBe("narrow");

    expect(
      comp.handleTspEvent({ ev: "activate", id: "mpi.ph.ov.list", item: "mpi.ph.ov.item.1" }),
    ).toBe(true);
    expect(inserted).toBe("First prompt");
  });

  test("preserves selection on caret-only edit and guards backspace at cursor 0", () => {
    const comp = createPromptHistoryBrowserComponent({
      tui: { terminal: { columns: 120, rows: 36 }, requestRender: () => {} },
      theme: mockTheme,
      items: [{ text: "alpha one" }, { text: "alpha two" }, { text: "alpha three" }],
      done: () => {},
    });

    comp.renderTsp({ cols: 120, rows: 36 });
    comp.handleInput("/");
    comp.handleInput("a");
    comp.handleInput("l");
    // Move selection to index 1
    comp.handleInput("\x1b[B");
    let tree = comp.renderTsp({ cols: 120, rows: 36 }) as unknown as AnyNode;
    let listNode: AnyNode | undefined;
    walk(tree, (n) => {
      if (n.id === "mpi.ph.ov.list") listNode = n;
    });
    expect(listNode?.p?.selected).toBe("mpi.ph.ov.item.1");

    // Caret-only edit (click / Home) moves cursor to 0 without resetting selectedIndex
    expect(
      comp.handleTspEvent({
        ev: "edit",
        id: "mpi.ph.ov.search",
        from: 0,
        to: 0,
        text: "",
        cursor: 0,
      }),
    ).toBe(true);
    // Backspace at cursor 0 must not delete the trailing character
    comp.handleInput("\x7f");
    tree = comp.renderTsp({ cols: 120, rows: 36 }) as unknown as AnyNode;
    let searchNode: AnyNode | undefined;
    walk(tree, (n) => {
      if (n.id === "mpi.ph.ov.list") listNode = n;
      if (n.id === "mpi.ph.ov.search") searchNode = n;
    });
    expect(searchNode?.p?.text).toBe("al");
    expect(listNode?.p?.selected).toBe("mpi.ph.ov.item.1");
  });
});
