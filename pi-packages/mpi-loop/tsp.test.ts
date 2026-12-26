import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { LoopManagementView, type LoopViewEntry, type TspNode } from "./loop-management-view.js";

const mockTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
} as unknown as Theme;

function walk(node: TspNode, fn: (n: TspNode) => void): void {
  fn(node);
  for (const child of node.c ?? []) walk(child, fn);
}

describe("mpi-loop native TSP", () => {
  test("renders native list, detail, inline edit, and mode toggle without rows fallback", () => {
    const loops: LoopViewEntry[] = [
      {
        id: "1",
        name: "check-ci",
        prompt: "Check CI workflow status and report failing jobs",
        intervalLabel: "5m",
        fireCount: 2,
        maxFireCount: 10,
        nextRunAt: Date.now() + 240_000,
        mode: "defer",
        pending: false,
      },
      {
        id: "2",
        name: "tail-metrics",
        prompt: "Inspect p99 latency spikes in staging",
        intervalLabel: "15m",
        fireCount: 1,
        maxFireCount: null,
        nextRunAt: Date.now() + 600_000,
        mode: "skip",
        pending: true,
      },
    ];
    let closed = false;

    const view = new LoopManagementView(
      mockTheme,
      () => {},
      () => {
        closed = true;
      },
      () => 30,
      {
        getLoops: () => loops,
        fire: () => {},
        setMode: (id, mode) => {
          const item = loops.find((l) => l.id === id);
          if (item) item.mode = mode;
        },
        setMaxFireCount: (id, max) => {
          const item = loops.find((l) => l.id === id);
          if (item) item.maxFireCount = max;
        },
        setInterval: (id, ms) => {
          const item = loops.find((l) => l.id === id);
          if (item) item.intervalLabel = `${Math.round(ms / 60_000)}m`;
        },
        setPrompt: (id, prompt) => {
          const item = loops.find((l) => l.id === id);
          if (item) item.prompt = prompt;
        },
        remove: (id) => {
          const idx = loops.findIndex((l) => l.id === id);
          if (idx >= 0) loops.splice(idx, 1);
        },
        clear: () => {
          loops.length = 0;
        },
      },
    );

    const listTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(listTree.k).toBe("overlay");
    const kinds = new Set<string>();
    walk(listTree, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("table")).toBe(true);

    // Activate opens detail
    expect(view.handleTspEvent({ ev: "activate", id: "mpi.loop.ov.table", item: "1" })).toBe(true);
    const detailTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(detailTree.p?.head).toBe("Loop #1");

    // Toggle busy mode
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.loop.ov.btn.mode", act: "toggle-mode" }),
    ).toBe(true);
    expect(loops[0]?.mode).toBe("skip");

    // Inline interval editor focuses input and saves
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.loop.ov.btn.interval", act: "edit-interval" }),
    ).toBe(true);
    expect(view.getTspFocusId()).toBe("mpi.loop.ov.edit-input");
    expect(
      view.handleTspEvent({
        ev: "edit",
        id: "mpi.loop.ov.edit-input",
        from: 0,
        to: 2,
        text: "10m",
      }),
    ).toBe(true);
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.loop.ov.edit.save", act: "edit-save" }),
    ).toBe(true);
    expect(loops[0]?.intervalLabel).toBe("10m");

    expect(view.handleTspEvent({ ev: "action", id: "mpi.loop.ov.close", act: "close" })).toBe(true);
    expect(closed).toBe(true);
  });

  test("focused search avoids hotkey hijacking, inline editor syncs cursor, and detail scrolls", () => {
    const longPrompt = Array.from({ length: 24 }, (_, i) => `loop-line-${i + 1}`).join("\n");
    const loops: LoopViewEntry[] = [
      {
        id: "1",
        name: "fix-ci",
        prompt: longPrompt,
        intervalLabel: "5m",
        fireCount: 1,
        maxFireCount: 5,
        nextRunAt: Date.now() + 60_000,
        mode: "defer",
        pending: false,
      },
    ];
    let fired = 0;
    let closed = false;
    const view = new LoopManagementView(
      mockTheme,
      () => {},
      () => {
        closed = true;
      },
      () => 30,
      {
        getLoops: () => loops,
        fire: () => {
          fired++;
        },
        setMode: () => {},
        setMaxFireCount: () => {},
        setInterval: () => {},
        setPrompt: () => {},
        remove: () => {},
        clear: () => {},
      },
    );

    const findNode = (root: TspNode, id: string): TspNode | undefined => {
      let hit: TspNode | undefined;
      walk(root, (n) => {
        if (n.id === id) hit = n;
      });
      return hit;
    };

    // Focused search accepts f, x, c, q without triggering actions
    expect(view.handleTspEvent({ ev: "focus", id: "mpi.loop.ov.search" })).toBe(true);
    for (const ch of "fix") view.handleInput(ch);
    expect(fired).toBe(0);
    expect(closed).toBe(false);
    let tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.loop.ov.search")?.p?.text).toBe("fix");
    expect(findNode(tree, "mpi.loop.ov.search")?.p?.cursor).toBe(3);

    // Esc blurs search without closing
    view.handleInput("\x1b");
    expect(closed).toBe(false);
    expect(view.getTspFocusId()).toBeNull();

    // Open detail, verify prompt scrolling, then inline interval editor cursor sync
    view.handleInput("\r");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.loop.ov.detail.prompt.head")?.p?.text).toBe(
      "Prompt · Lines 1-12/24",
    );
    view.handleInput("G");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.loop.ov.detail.prompt.head")?.p?.text).toBe(
      "Prompt · Lines 13-24/24",
    );
    expect(String(findNode(tree, "mpi.loop.ov.detail.prompt.text")?.p?.text)).toContain(
      "loop-line-24",
    );

    view.handleInput("i");
    view.handleInput("\x7f");
    view.handleInput("s");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.loop.ov.edit-input")?.p?.text).toBe("5s");
    expect(findNode(tree, "mpi.loop.ov.edit-input")?.p?.cursor).toBe(2);
  });
});
