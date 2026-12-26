import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { BashLogs } from "./bash-logs.js";
import type { DetachedStart } from "./exec.js";
import {
  type FinishedRun,
  renderCompletionMessageTsp,
  renderStallMessageTsp,
  type TspNode,
} from "./widget.js";

const mockTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;

function walk(node: TspNode, fn: (n: TspNode) => void): void {
  fn(node);
  for (const child of node.c ?? []) walk(child, fn);
}

describe("mpi-bash native TSP", () => {
  test("renders completion and stall messages as native cards with code blocks", () => {
    const exitCard = renderCompletionMessageTsp({
      id: 4242,
      runningPids: [4243],
      command: "npm run build && npm test",
      exitCode: 0,
      timedOut: false,
      tail: "Compiled 18 modules\nAll 42 tests passed\n",
      lineCount: 20,
      elapsedMs: 14_200,
      logPath: "/tmp/mpi-bash-4242.log",
    });

    expect(exitCard.k).toBe("card");
    expect(exitCard.p?.tone).toBe("success");
    expect(exitCard.p?.end).toBe("badge");
    const kinds = new Set<string>();
    walk(exitCard, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("code")).toBe(true);
    expect(kinds.has("badge")).toBe(true);

    const stallCard = renderStallMessageTsp(
      [
        {
          id: 4243,
          command: "cargo test --workspace",
          silenceMs: 65_000,
          elapsedMs: 180_000,
          tail: "running 12 tests\ntest server::connect ... ",
        },
      ],
      [4243],
    );
    expect(stallCard.k).toBe("card");
    expect(stallCard.p?.tone).toBe("warning");
    const stallKinds = new Set<string>();
    walk(stallCard, (n) => stallKinds.add(n.k));
    expect(stallKinds.has("rows")).toBe(false);
    expect(stallKinds.has("code")).toBe(true);
  });

  test("BashLogs overlay renders native table + ansi log and handles selection/kill/close", () => {
    const runningJob: DetachedStart = {
      id: 101,
      command: "bun test --watch",
      startedAt: Date.now() - 8000,
      logPath: "/tmp/nonexistent-101.log",
    };
    const finishedJob: FinishedRun = {
      id: 102,
      command: "echo done",
      startedAt: Date.now() - 20_000,
      endedAt: Date.now() - 18_000,
      logPath: "/tmp/nonexistent-102.log",
      exitCode: 0,
      timedOut: false,
      logPending: false,
    };
    let killedId: number | undefined;
    let closed = false;

    const view = new BashLogs({
      theme: mockTheme,
      list: () => [runningJob, finishedJob],
      requestRender: () => {},
      done: () => {
        closed = true;
      },
      openExternal: () => {},
      kill: (run) => {
        killedId = run.id;
      },
      initialSelectedId: 101,
      initialText: "\x1b[32mPASS\x1b[0m suite 1\nwatching...",
      followMs: 0,
    });

    const tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(tree.k).toBe("overlay");
    const kinds = new Set<string>();
    walk(tree, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("table")).toBe(true);
    expect(kinds.has("ansi")).toBe(true);

    // Arm kill -> confirm kill
    expect(view.handleTspEvent({ ev: "action", id: "mpi.bash.ov.kill", act: "kill-arm" })).toBe(
      true,
    );
    const confirmTree = view.renderTsp({ cols: 120, rows: 36 });
    let hasConfirmCard = false;
    walk(confirmTree, (n) => {
      if (n.id === "mpi.bash.ov.confirm") hasConfirmCard = true;
    });
    expect(hasConfirmCard).toBe(true);

    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.bash.ov.confirm.yes", act: "kill-confirm" }),
    ).toBe(true);
    expect(killedId).toBe(101);

    // Close
    expect(view.handleTspEvent({ ev: "action", id: "mpi.bash.ov.done", act: "close" })).toBe(true);
    expect(closed).toBe(true);
  });

  test("BashLogs keyboard scroll keys (K, g, G) drive the visible TSP log window", () => {
    const runningJob: DetachedStart = {
      id: 201,
      command: "seq 1 30",
      startedAt: Date.now() - 5000,
      logPath: "/tmp/nonexistent-201.log",
    };
    const thirtyLines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
    const view = new BashLogs({
      theme: mockTheme,
      list: () => [runningJob],
      requestRender: () => {},
      done: () => {},
      openExternal: () => {},
      kill: () => {},
      initialSelectedId: 201,
      initialText: thirtyLines,
      followMs: 0,
    });

    const findNode = (root: TspNode, id: string): TspNode | undefined => {
      let hit: TspNode | undefined;
      walk(root, (n) => {
        if (n.id === id) hit = n;
      });
      return hit;
    };

    // Initial state follows tail
    let tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.bash.ov.log")?.p?.follow).toBe(true);

    // Shift+K scrolls up 1 line from the bottom (lines 14..29 of 30)
    view.handleInput("K");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    const afterUp = findNode(tree, "mpi.bash.ov.log");
    expect(afterUp?.p?.follow).toBe(false);
    expect(String(afterUp?.p?.text).startsWith("line-14\n")).toBe(true);
    expect(String(afterUp?.p?.text).endsWith("line-29")).toBe(true);
    expect(findNode(tree, "mpi.bash.ov.log-lines")?.p?.text).toBe("14-29/30");

    // g jumps to top (lines 1..16)
    view.handleInput("g");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    const atTop = findNode(tree, "mpi.bash.ov.log");
    expect(String(atTop?.p?.text).startsWith("line-1\n")).toBe(true);
    expect(findNode(tree, "mpi.bash.ov.log-lines")?.p?.text).toBe("1-16/30");

    // G re-enables live follow
    view.handleInput("G");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.bash.ov.log")?.p?.follow).toBe(true);
  });
});
