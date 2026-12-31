import { expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { showDetails } from "./details.js";

interface Node {
  id: string;
  k: string;
  p: Record<string, unknown>;
  c?: Node[];
}

function nodes(tree: Node): Node[] {
  return [tree, ...(tree.c ?? []).flatMap(nodes)];
}

function details(tree: Node) {
  return nodes(tree)
    .filter((node) => /^mpi\.bg-compact\.line\.\d+$/.test(node.id))
    .map((node) =>
      node.c
        ? node.c
            .filter((child) => child.k !== "spacer")
            .map(
              (child) =>
                child.p.text ?? (child.p.spans as { t: string }[]).map((s) => s.t).join(""),
            )
            .join(": ")
        : node.p.text,
    );
}

interface View {
  render(width: number): string[];
  handleInput(data: string): void;
  renderTsp(context: { cols: number; rows: number; capabilities?: { touch: boolean } }): Node;
  getTspFocusId(): string | null;
  handleTspEvent(event: Record<string, unknown>): boolean;
}

const lines = [
  "State: Preparing · 12s",
  "Context: 168,000 / 200,000 tokens",
  "Prepare at: 163,616 tokens",
  "Compact above: 183,616 tokens",
  "Remaining: 15,616 tokens to compact",
  "Summary model: provider/quick-model",
  "Fallback: Native compaction",
  "Thinking: high",
  "This session",
  "Preparation triggers: 8",
  "Auto-compaction triggers: 5",
  "Cache hits: 4/5 · 80%",
];

function open(rows = 24, content = lines) {
  let view!: View;
  let closed = false;
  const ctx = {
    ui: {
      custom(factory: (...args: unknown[]) => View, options: { overlay: boolean }) {
        expect(options.overlay).toBe(true);
        return new Promise<void>((resolve) => {
          view = factory(
            { terminal: { rows }, requestRender() {} },
            { fg: (_color: string, text: string) => text, bold: (text: string) => text },
            {},
            () => {
              closed = true;
              resolve();
            },
          );
        });
      },
    },
  } as unknown as ExtensionContext;
  const finished = showDetails(ctx, content, {
    used: 168000,
    window: 200000,
    prepare: 163616,
    threshold: 183616,
    enabled: true,
  });
  return { view, finished, closed: () => closed };
}

test("classic wraps narrow lines, scrolls, and treats vim keys as text while filtering", async () => {
  const { view, closed, finished } = open(9);
  const render = () => view.render(28);
  expect(render().length).toBeLessThanOrEqual(9);
  expect(render().every((line) => visibleWidth(line) <= 28)).toBe(true);
  expect(render().join("\n")).toContain("Preparing");
  for (const [down, up] of [
    ["j", "k"],
    ["\x04", "\x15"],
    ["\x06", "\x02"],
    ["G", "g"],
  ] as const) {
    view.handleInput(down);
    expect(render().join("\n")).not.toContain("Preparing");
    view.handleInput(up);
    expect(render().join("\n")).toContain("Preparing");
  }
  for (const key of "/quick") view.handleInput(key);
  expect(closed()).toBe(false);
  expect(render().join("\n")).toContain("quick-model");
  view.handleInput("\r");
  expect(view.getTspFocusId()).toBeNull();
  view.handleInput("\x1b");
  expect(render().join("\n")).toContain("Preparing");
  view.handleInput("q");
  await finished;
});

test("native overlay preserves cursor, undo, and filter state across layouts", async () => {
  const { view, finished } = open();
  const render = () => view.renderTsp({ cols: 110, rows: 32 });
  const tree = render();
  expect(tree.k).toBe("overlay");
  expect(tree.p.head).toBe("Background compaction");
  expect(nodes(tree).some((node) => node.k === "rows")).toBe(false);
  expect(details(tree)).toEqual(lines);
  expect(nodes(tree).find((n) => n.k === "meter")?.p).toMatchObject({
    value: 0.84,
    total: "84%",
    marks: [{ at: 0.81808 }, { at: 0.91808 }],
  });
  expect(nodes(tree).find((n) => n.k === "badge")?.p.text).toBe("Preparing · 12s");
  expect(details(tree)).toContain("Remaining: 15,616 tokens to compact");
  expect(tree.c?.some((child) => child.k === "meter")).toBe(false);
  const id = "mpi.bg-compact.filter";
  expect(view.getTspFocusId()).toBeNull();
  expect(view.handleTspEvent({ ev: "focus", id })).toBe(true);
  expect(view.getTspFocusId()).toBe(id);
  expect(view.handleTspEvent({ ev: "edit", id, from: 0, to: 0, text: "QUICK", cursor: 2 })).toBe(
    true,
  );
  expect(render().c?.find((node) => node.id === id)?.p.cursor).toBe(2);
  expect(details(render())).not.toContain(lines[0]!);
  expect(nodes(render()).some((n) => n.k === "meter")).toBe(false);
  expect(view.handleTspEvent({ ev: "edit", id, from: 2, to: 2, text: "x" })).toBe(true);
  expect(details(render())).toContain("No matches");
  expect(view.handleTspEvent({ ev: "undo", id })).toBe(true);
  expect(view.handleTspEvent({ ev: "submit", id })).toBe(true);
  expect(view.getTspFocusId()).toBeNull();
  const phone = view.renderTsp({ cols: 40, rows: 20, capabilities: { touch: true } });
  expect(phone.p.size).toBe("full");
  expect(details(phone)).toContain(lines[5]!);
  expect(view.handleTspEvent({ ev: "action", id, act: "clear" })).toBe(true);
  expect(details(render())).toContain(lines[0]!);
  expect(view.handleTspEvent({ ev: "action", id, act: "close" })).toBe(false);
  expect(view.handleTspEvent({ ev: "action", id: tree.p.end, act: "close" })).toBe(true);
  await finished;
});

test("distinguishes failed requests, cancellation and recovery on phone and desktop", async () => {
  for (const [state, tone] of [
    ["Compact failed", "error"],
    ["Summary failed", "error"],
    ["Timed out", "error"],
    ["Cancelled", "warning"],
    ["Ready", "success"],
  ]) {
    const { view, finished } = open(32, [
      `State: ${state}`,
      "Over threshold: 1,000 tokens",
      "Next: Check the Pi error and retry /compact",
    ]);
    for (const cols of [36, 120]) {
      const tree = view.renderTsp({ cols, rows: 32 });
      expect(nodes(tree).find((n) => n.k === "badge")?.p).toMatchObject({ text: state, tone });
      expect(details(tree)).toContain("Over threshold: 1,000 tokens");
      expect(details(tree)).toContain("Next: Check the Pi error and retry /compact");
    }
    view.handleInput("q");
    await finished;
  }
});

test("touch paging and keyboard share position; outside click dismisses", async () => {
  const { view, finished } = open();
  const render = () => view.renderTsp({ cols: 36, rows: 14 });
  const tree = render();
  expect(nodes(tree).map((node) => node.id)).toContain("mpi.bg-compact.next");
  expect(view.handleTspEvent({ ev: "action", id: "mpi.bg-compact.next", act: "next" })).toBe(true);
  expect(details(render())).not.toContain(lines[0]!);
  view.handleInput("G");
  expect(details(render())).toContain("Cache hits: 4/5 · 80%");
  expect(details(render())).toContain("Auto-compaction triggers: 5");
  view.handleInput("g");
  expect(details(render())).toContain(lines[0]!);
  expect(view.handleTspEvent({ ev: "action", id: tree.id, act: "close" })).toBe(true);
  await finished;
});
