import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { BlockedCloseView } from "./blocked-close-view.js";
import { SwarmBoardView } from "./board-view.js";
import type { SwarmBoardMessage, SwarmState, TspNode } from "./types.js";
import { SwarmWidgetComponent } from "./widget.js";

const mockTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;

function walk(node: TspNode, fn: (n: TspNode) => void): void {
  fn(node);
  for (const child of node.c ?? []) walk(child, fn);
}

function findNode(root: TspNode, id: string): TspNode | undefined {
  let hit: TspNode | undefined;
  walk(root, (n) => {
    if (n.id === id) hit = n;
  });
  return hit;
}

function makeSampleState(): { swarm: SwarmState; messages: SwarmBoardMessage[] } {
  const now = Date.now();
  const swarm: SwarmState = {
    version: 1,
    id: "sw-abc123",
    title: "Auth Fix",
    rootCwd: "/repo",
    coordinatorSessionId: "sess-coord",
    coordinatorTabTitle: "main",
    createdAt: now,
    updatedAt: now,
    nextMessageId: 3,
    members: [
      {
        name: "auth",
        role: "worker",
        workspace: "share",
        workdir: "/repo/.mpi-swarm-workspaces/sw-abc123/auth",
        branch: "swarm/sw-abc123/auth",
        model: "anthropic/claude-sonnet-4",
        tabTitle: "S:auth",
        sessionId: "sess-auth",
        runtimeKind: "multi-tab",
        status: "working",
        createdAt: now,
        updatedAt: now,
      },
      {
        name: "tester",
        role: "worker",
        workspace: "inherit",
        workdir: "/repo",
        model: "anthropic/claude-haiku-4",
        tabTitle: "S:tester",
        sessionId: "sess-tester",
        runtimeKind: "multi-tab",
        status: "waiting",
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
  const messages: SwarmBoardMessage[] = [
    {
      id: 1,
      ts: now - 5_000,
      from: "coordinator",
      mentions: ["auth"],
      text: "@auth update JWT expiration check",
      kind: "brief",
    },
    {
      id: 2,
      ts: now - 1_000,
      from: "auth",
      mentions: ["tester"],
      text: "Updated auth.ts, @tester please run suite",
      kind: "post",
    },
  ];
  return { swarm, messages };
}

describe("mpi-swarm native TSP (widget + overlay)", () => {
  test("blocked close supports filtering, narrow details, scrolling, cancellation and explicit confirmation", () => {
    const desktop = { cols: 120, rows: 30 };
    const phone = { cols: 40, rows: 22 };
    const outcomes: boolean[] = [];
    const review = {
      swarmId: "sw-test",
      target: "all",
      targets: Array.from({ length: 15 }, (_, i) => ({
        name: "dev-" + i,
        workdir: "/repo/worker-" + i,
        workspace: "share" as const,
        check: {
          safe: false,
          dirtyFiles: 20,
          unmergedCommits: 0,
          reasons: [],
          changes: Array.from({ length: 20 }, (_, j) => "?? file-" + j + ".ts"),
        },
      })),
    };
    const make = () =>
      new BlockedCloseView(
        mockTheme,
        review,
        () => 20,
        () => {},
        (result) => outcomes.push(result),
      );
    const view = make();
    expect(view.render(108).join("\n")).toContain("300");
    view.handleInput("G");
    expect(view.render(108).join("\n")).toContain("worker-14");
    view.handleInput("l");
    view.handleInput("G");
    expect(view.render(42).join("\n")).toContain("file-19.ts");
    view.handleInput("h");
    view.handleInput("/");
    view.handleInput("F");
    expect(view.getTspFocusId()).toBe("mpi.swarm.blocked.filter");
    view.handleInput("\x1b");
    view.handleInput("q");
    expect(outcomes).toEqual([false]);
    const touch = make();
    expect(findNode(touch.renderTsp(desktop), "mpi.swarm.blocked.files")).toBeDefined();
    expect(findNode(touch.renderTsp(desktop), "mpi.swarm.blocked.list")?.k).toBe("col");
    expect(findNode(touch.renderTsp(desktop), "mpi.swarm.blocked.details")?.k).toBe("col");
    const roster = touch.renderTsp(phone);
    expect(roster.p).toMatchObject({ anchor: "bottom", size: "md", modal: true });
    expect(findNode(roster, "mpi.swarm.blocked.body")?.k).toBe("col");
    expect(findNode(roster, "mpi.swarm.blocked.foot")?.k).toBe("col");
    expect(findNode(roster, "mpi.swarm.blocked.cancel")?.p?.size).toBe("lg");
    expect(findNode(roster, "mpi.swarm.blocked.workers")?.k).toBe("col");
    expect(findNode(roster, "mpi.swarm.blocked.workers")?.c).toHaveLength(15);
    touch.handleTspEvent({
      ev: "action",
      act: "open-worker",
      id: "mpi.swarm.blocked.worker.dev-2",
    });
    const files = touch.renderTsp(phone);
    expect(JSON.stringify(files)).toContain("worker-2");
    expect(JSON.stringify(files)).toContain("Untracked");
    expect(JSON.stringify(files)).toContain("file-19.ts");
    touch.handleTspEvent({ ev: "action", act: "back" });
    expect(findNode(touch.renderTsp(phone), "mpi.swarm.blocked.workers")).toBeDefined();
    touch.handleTspEvent({ ev: "action", act: "discard" });
    expect(outcomes).toHaveLength(1);
    touch.handleTspEvent({ ev: "action", act: "force" });
    const confirm = touch.renderTsp(phone);
    expect(JSON.stringify(confirm)).toContain("15 workers");
    expect(JSON.stringify(confirm)).toContain("300 untracked files");
    expect(findNode(confirm, "mpi.swarm.blocked.discard")?.p).toMatchObject({
      variant: "danger",
      size: "lg",
    });
    expect(touch.renderTsp(desktop).p?.anchor).toBe("center");
    touch.handleInput("y");
    expect(outcomes).toHaveLength(1);
    touch.handleInput("Y");
    expect(outcomes).toEqual([false, true]);
    const cancel = make();
    cancel.handleInput("F");
    cancel.handleInput("\r");
    expect(outcomes).toEqual([false, true, false]);
  });
  test("widget renders native TSP section + table without rows fallback and routes select/activate", () => {
    const sample = makeSampleState();
    const opened: Array<string | undefined> = [];
    const focused: string[] = [];

    const widget = new SwarmWidgetComponent(
      () => ({ swarm: sample.swarm, messages: sample.messages, selfName: "coordinator" }),
      mockTheme,
      (name) => opened.push(name),
      (name) => focused.push(name),
    );

    const tree = widget.renderTsp();
    expect(tree).not.toBeNull();
    expect(tree!.k).toBe("section");
    const kinds = new Set<string>();
    walk(tree!, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("table")).toBe(true);

    expect(widget.handleTspEvent({ ev: "select", id: "members", item: "auth" })).toBe(true);
    expect(opened).toEqual(["auth"]);
    expect(widget.handleTspEvent({ ev: "activate", id: "members", item: "tester" })).toBe(true);
    expect(focused).toEqual(["tester"]);
    expect(widget.handleTspEvent({ ev: "action", id: "open-board", act: "open-board" })).toBe(true);
    expect(opened).toEqual(["auth", undefined]);
  });

  test("overlay renders native desktop & phone TSP, switches panes, posts, switches model, and kills worker", async () => {
    const sample = makeSampleState();
    const posted: string[] = [];
    const modelChanges: Array<{ member: string; model: string }> = [];
    const killed: string[] = [];
    const focused: string[] = [];
    let closed = false;

    const view = new SwarmBoardView(
      mockTheme,
      () => {},
      () => {
        closed = true;
      },
      () => 30,
      {
        getData: () => ({
          swarm: sample.swarm,
          messages: sample.messages,
          selfName: "coordinator",
          hasMultiTab: true,
          models: [],
        }),
        postMessage: async (text) => {
          posted.push(text);
          sample.messages.push({
            id: sample.messages.length + 1,
            ts: Date.now(),
            from: "coordinator",
            mentions: ["tester"],
            text,
            kind: "post",
          });
        },
        focusTab: async (name) => {
          focused.push(name);
          return true;
        },
        switchModel: async (member, model) => {
          modelChanges.push({ member, model });
        },
        killWorker: async (member) => {
          killed.push(member);
        },
        refresh: () => {},
      },
    );

    // Desktop board tree: native overlay + scroll, no rows fallback
    const desktopBoard = view.renderTsp({
      cols: 120,
      rows: 36,
      capabilities: { viewportPx: { w: 1000, h: 640 } },
    });
    expect(desktopBoard.k).toBe("overlay");
    expect(desktopBoard.p?.size).toBe("lg");
    const kinds = new Set<string>();
    walk(desktopBoard, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("scroll")).toBe(true);

    // Phone viewport adapts to full sheet with Done close button
    const phoneBoard = view.renderTsp({
      cols: 48,
      rows: 32,
      capabilities: { viewportPx: { w: 390, h: 728 }, touch: true },
    });
    expect(phoneBoard.p?.size).toBe("full");
    expect(findNode(phoneBoard, "mpi.swarm.ov.close")?.p?.text).toBe("Done");

    // Open post editor via TSP action -> focuses post input -> edit & submit
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.foot.post", act: "open-post" }),
    ).toBe(true);
    expect(view.getTspFocusId()).toBe("mpi.swarm.ov.post-input");
    expect(
      view.handleTspEvent({
        ev: "edit",
        id: "mpi.swarm.ov.post-input",
        from: 0,
        to: 0,
        text: "@tester check edge cases",
      }),
    ).toBe(true);
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.editor.save", act: "editor-submit" }),
    ).toBe(true);
    await Promise.resolve();
    expect(posted).toEqual(["@tester check edge cases"]);

    // Switch to Roster pane -> select tester -> switch model -> kill confirmation
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.tab.roster", act: "pane-roster" }),
    ).toBe(true);
    const rosterTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(rosterTree, "mpi.swarm.ov.roster")?.k).toBe("table");

    expect(view.handleTspEvent({ ev: "select", id: "mpi.swarm.ov.roster", item: "tester" })).toBe(
      true,
    );
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.btn.model", act: "edit-model" }),
    ).toBe(true);
    expect(view.getTspFocusId()).toBe("mpi.swarm.ov.model-input");
    expect(
      view.handleTspEvent({
        ev: "edit",
        id: "mpi.swarm.ov.model-input",
        from: 0,
        to: 24,
        text: "anthropic/claude-sonnet-4",
      }),
    ).toBe(true);
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.editor.save", act: "editor-submit" }),
    ).toBe(true);
    await Promise.resolve();
    expect(modelChanges).toEqual([{ member: "tester", model: "anthropic/claude-sonnet-4" }]);

    // Kill requires confirmation
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.btn.kill", act: "ask-kill" }),
    ).toBe(true);
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.confirm.yes", act: "confirm-kill" }),
    ).toBe(true);
    await Promise.resolve();
    expect(killed).toEqual(["tester"]);

    // Activate member focuses native tab and closes overlay
    expect(view.handleTspEvent({ ev: "activate", id: "mpi.swarm.ov.roster", item: "auth" })).toBe(
      true,
    );
    await Promise.resolve();
    expect(focused).toEqual(["auth"]);
    expect(closed).toBe(true);
  });

  test("widget and roster highlight needs-input/stalled health and dispatch TSP interrupt action", async () => {
    const sample = makeSampleState();
    sample.swarm.members[0] = {
      ...sample.swarm.members[0]!,
      health: "stalled",
      healthReason: "working 6m without progress",
    };
    sample.swarm.members[1] = {
      ...sample.swarm.members[1]!,
      health: "needs-input",
      healthReason: "waiting for interactive confirmation",
    };

    const widget = new SwarmWidgetComponent(
      () => ({ swarm: sample.swarm, messages: sample.messages, selfName: "coordinator" }),
      mockTheme,
      () => {},
    );
    const widgetTree = widget.renderTsp()!;
    expect(widgetTree.p?.mark).toBe("error");
    expect(String(widgetTree.p?.meta)).toContain("1 stalled");
    const table = findNode(widgetTree, "members");
    const rows = table?.p?.rows as Array<{ id: string; cells: Record<string, unknown> }>;
    expect(rows.find((r) => r.id === "auth")?.cells.status).toBe("stalled");
    expect(rows.find((r) => r.id === "tester")?.cells.status).toBe("needs-input");

    const interrupted: string[] = [];
    const view = new SwarmBoardView(
      mockTheme,
      () => {},
      () => {},
      () => 30,
      {
        getData: () => ({
          swarm: sample.swarm,
          messages: sample.messages,
          selfName: "coordinator",
          hasMultiTab: true,
          models: [],
        }),
        postMessage: async () => {},
        focusTab: async () => true,
        switchModel: async () => {},
        interruptWorker: async (member) => {
          interrupted.push(member);
        },
        killWorker: async () => {},
        refresh: () => {},
      },
      "auth",
    );

    const rosterTree = view.renderTsp({ cols: 120, rows: 36 });
    const rosterTable = findNode(rosterTree, "mpi.swarm.ov.roster");
    const rosterRows = rosterTable?.p?.rows as Array<{
      id: string;
      cells: Record<string, unknown>;
    }>;
    expect(rosterRows.find((r) => r.id === "auth")?.cells.status).toBe(
      "stalled · working 6m without progress",
    );
    expect(findNode(rosterTree, "mpi.swarm.ov.btn.interrupt")?.p?.text).toBe("Interrupt");

    expect(
      view.handleTspEvent({
        ev: "action",
        id: "mpi.swarm.ov.btn.interrupt",
        act: "interrupt-member",
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(interrupted).toEqual(["auth"]);
  });

  test("worker tab widget and overlay show swarm badge, ownership meta, and jump-to-coordinator action", async () => {
    const sample = makeSampleState();
    const swarmWithBadge: SwarmState = {
      ...sample.swarm,
      badge: 2,
      color: "magenta",
      coordinatorTabTitle: "Agent-02",
    };

    const focusedFromWidget: string[] = [];
    const widget = new SwarmWidgetComponent(
      () => ({ swarm: swarmWithBadge, messages: sample.messages, selfName: "auth" }),
      mockTheme,
      () => {},
      (name) => focusedFromWidget.push(name),
    );
    const wTree = widget.renderTsp()!;
    expect(wTree.p?.head).toBe("Swarm #2 · Auth Fix");
    expect(String(wTree.p?.meta)).toContain("you: @auth · coord: Agent-02");
    expect(findNode(wTree, "focus-coord")?.p?.text).toBe("Coord (Agent-02)");
    expect(
      widget.handleTspEvent({ ev: "action", id: "focus-coord", act: "focus-coordinator" }),
    ).toBe(true);
    expect(focusedFromWidget).toEqual(["coordinator"]);

    const focusedFromOverlay: string[] = [];
    const view = new SwarmBoardView(
      mockTheme,
      () => {},
      () => {},
      () => 30,
      {
        getData: () => ({
          swarm: swarmWithBadge,
          messages: sample.messages,
          selfName: "auth",
          hasMultiTab: true,
          models: [],
        }),
        postMessage: async () => {},
        focusTab: async (member) => {
          focusedFromOverlay.push(member);
          return true;
        },
        switchModel: async () => {},
        killWorker: async () => {},
        refresh: () => {},
      },
    );
    const ovTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(ovTree.p?.head).toBe("Swarm #2 · Auth Fix");
    expect(String(ovTree.p?.meta)).toContain("you: @auth · coord: Agent-02");
    expect(findNode(ovTree, "mpi.swarm.ov.foot.coord")?.p?.text).toBe("Coord (Agent-02)");
    expect(
      view.handleTspEvent({
        ev: "action",
        id: "mpi.swarm.ov.foot.coord",
        act: "focus-coordinator",
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(focusedFromOverlay).toEqual(["coordinator"]);
  });

  test("model picker selects from data.models, dirty kill offers force-kill recovery, and TUI roster scrolls + board starts at latest", async () => {
    const sample = makeSampleState();
    const manyMembers = Array.from({ length: 8 }, (_, idx) => ({
      ...sample.swarm.members[0]!,
      name: `worker-${idx + 1}`,
      tabTitle: `S:worker-${idx + 1}`,
      workspace: "share" as const,
      status: "waiting" as const,
      health: idx === 0 ? ("error" as const) : ("ok" as const),
      healthReason: idx === 0 ? "tab reported an error" : undefined,
    }));
    const manyMessages = Array.from({ length: 12 }, (_, idx) => ({
      id: idx + 1,
      ts: 1_700_000_000_000 + idx * 1000,
      from: "coordinator",
      mentions: [],
      text: `Board entry number ${idx + 1}`,
      kind: "post" as const,
    }));
    const swarm: SwarmState = { ...sample.swarm, members: manyMembers };
    const modelSwitches: Array<{ member: string; model: string }> = [];
    const killCalls: Array<{ member: string; force?: boolean }> = [];

    const view = new SwarmBoardView(
      mockTheme,
      () => {},
      () => {},
      () => 14,
      {
        getData: () => ({
          swarm,
          messages: manyMessages,
          selfName: "coordinator",
          hasMultiTab: true,
          models: [
            {
              ref: "anthropic/claude-sonnet-4",
              provider: "anthropic",
              id: "claude-sonnet-4",
              name: "Claude Sonnet 4",
            },
            {
              ref: "openai/gpt-4.1",
              provider: "openai",
              id: "gpt-4.1",
              name: "GPT-4.1",
            },
          ],
        }),
        postMessage: async () => {},
        focusTab: async () => true,
        switchModel: async (member, model) => {
          modelSwitches.push({ member, model });
        },
        killWorker: async (member, opts) => {
          killCalls.push({ member, force: opts?.force });
          if (!opts?.force) {
            throw new Error("Refusing to kill with unlanded git changes: 1 unmerged commit(s)");
          }
        },
        refresh: () => {},
      },
    );

    // Board opens scrolled to the latest message (#12) rather than #1
    const boardLines = view.render(90).join("\n");
    expect(boardLines).toContain("Board entry number 12");
    expect(boardLines).not.toContain("Board entry number 1\n");

    // Switch to Roster and move to bottom worker (G): viewport scrolls so worker-8 is visible
    view.handleInput("l");
    view.handleInput("G");
    const rosterLines = view.render(90).join("\n");
    expect(rosterLines).toContain("worker-8");

    // Open TSP model picker -> renders selectable model table -> activate openai/gpt-4.1
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.btn.model", act: "edit-model" }),
    ).toBe(true);
    // Clear prefilled model text so both models show in picker table
    const curVal =
      (findNode(view.renderTsp({ cols: 120, rows: 36 }), "mpi.swarm.ov.model-input")?.p
        ?.text as string) ?? "";
    expect(
      view.handleTspEvent({
        ev: "edit",
        id: "mpi.swarm.ov.model-input",
        from: 0,
        to: curVal.length,
        text: "",
      }),
    ).toBe(true);
    const pickerTree = view.renderTsp({ cols: 120, rows: 36 });
    const modelTable = findNode(pickerTree, "mpi.swarm.ov.model-list");
    expect(modelTable?.k).toBe("table");
    expect(
      view.handleTspEvent({
        ev: "activate",
        id: "mpi.swarm.ov.model-list",
        item: "openai/gpt-4.1",
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(modelSwitches).toEqual([{ member: "worker-8", model: "openai/gpt-4.1" }]);

    // Kill refused due to unlanded git changes -> overlay transitions to Force Kill recovery
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.btn.kill", act: "ask-kill" }),
    ).toBe(true);
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.confirm.yes", act: "confirm-kill" }),
    ).toBe(true);
    await Promise.resolve();
    const forceTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(forceTree, "mpi.swarm.ov.confirm.yes")?.p?.text).toBe("Force kill @worker-8");
    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.swarm.ov.confirm.yes", act: "confirm-kill" }),
    ).toBe(true);
    view.handleInput("\r");
    view.handleInput("y");
    expect(killCalls).toHaveLength(1);
    expect(
      view.handleTspEvent({
        ev: "action",
        id: "mpi.swarm.ov.confirm.yes",
        act: "confirm-force-kill",
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(killCalls).toEqual([
      { member: "worker-8", force: undefined },
      { member: "worker-8", force: true },
    ]);
  });
});
