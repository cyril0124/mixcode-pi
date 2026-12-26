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
});
