import { describe, expect, test } from "bun:test";
import {
  emptyPermissionConfig,
  type PermissionConfig,
  type PermissionLayer,
} from "./permission-core.js";
import { createPermissionOverlay, type TspNode } from "./permission-overlay.js";

const mockTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
};

function walk(node: TspNode, fn: (n: TspNode) => void): void {
  fn(node);
  for (const child of node.c ?? []) walk(child, fn);
}

describe("mpi-permission native TSP", () => {
  test("renders layered rule tabs + table, cycles actions, deletes, and creates rules via wizard", () => {
    const persisted: Record<PermissionLayer, PermissionConfig> = {
      global: {
        entries: [
          {
            tool: "bash",
            rules: [
              { pattern: "git status*", action: "allow" },
              { pattern: "git push*", action: "ask" },
              { pattern: "rm -rf *", action: "deny" },
            ],
          },
        ],
      },
      project: emptyPermissionConfig(),
      session: emptyPermissionConfig(),
    };
    let closed = false;

    const overlay = createPermissionOverlay({
      theme: mockTheme,
      requestRender: () => {},
      done: () => {
        closed = true;
      },
      trusted: true,
      paths: {
        global: "/home/u/.config/agent/mpi-permission.json",
        project: "/repo/.pi/mpi-permission.json",
      },
      initial: {
        global: persisted.global,
        project: persisted.project,
        session: persisted.session,
      },
      knownKeys: ["*", "bash", "edit", "write", "external_directory"],
      persist: (config, layer) => {
        persisted[layer] = config;
        return { ok: true };
      },
    });

    const tree = overlay.renderTsp({ cols: 120, rows: 36 });
    expect(tree.k).toBe("overlay");
    const kinds = new Set<string>();
    walk(tree, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("tabs")).toBe(true);
    expect(kinds.has("table")).toBe(true);

    // Inline row-cycle button changes allow -> ask
    expect(
      overlay.handleTspEvent({
        ev: "action",
        id: "mpi.perm.ov.table",
        act: "row-cycle",
        item: "bash\u00000",
      }),
    ).toBe(true);
    expect(persisted.global.entries[0]?.rules[0]?.action).toBe("ask");

    // Switch to session layer via segmented tab
    expect(
      overlay.handleTspEvent({ ev: "select", id: "mpi.perm.ov.layers", item: "session" }),
    ).toBe(true);
    const sessionTree = overlay.renderTsp({ cols: 120, rows: 36 });
    const sessionKinds = new Set<string>();
    walk(sessionTree, (n) => sessionKinds.add(n.k));
    expect(sessionKinds.has("empty")).toBe(true);

    // 3-step new rule wizard
    expect(
      overlay.handleTspEvent({ ev: "action", id: "mpi.perm.ov.head.new", act: "new-rule" }),
    ).toBe(true);
    expect(overlay.getTspFocusId()).toBe("mpi.perm.ov.wiz-input");
    expect(
      overlay.handleTspEvent({
        ev: "select",
        id: "mpi.perm.ov.wiz-keys",
        item: "mpi.perm.ov.wiz-key.2",
      }),
    ).toBe(true);
    expect(
      overlay.handleTspEvent({ ev: "action", id: "mpi.perm.ov.wiz.next", act: "wiz-next" }),
    ).toBe(true);
    expect(
      overlay.handleTspEvent({
        ev: "edit",
        id: "mpi.perm.ov.wiz-input",
        from: 0,
        to: 1,
        text: "src/*",
      }),
    ).toBe(true);
    expect(
      overlay.handleTspEvent({ ev: "action", id: "mpi.perm.ov.wiz.next", act: "wiz-next" }),
    ).toBe(true);
    expect(
      overlay.handleTspEvent({
        ev: "action",
        id: "mpi.perm.ov.wiz-act.deny",
        act: "wiz-action:deny",
      }),
    ).toBe(true);
    expect(
      overlay.handleTspEvent({ ev: "action", id: "mpi.perm.ov.wiz.next", act: "wiz-next" }),
    ).toBe(true);
    expect(persisted.session.entries[0]?.tool).toBe("edit");
    expect(persisted.session.entries[0]?.rules[0]).toEqual({ pattern: "src/*", action: "deny" });

    expect(overlay.handleTspEvent({ ev: "action", id: "mpi.perm.ov.done", act: "close" })).toBe(
      true,
    );
    expect(closed).toBe(true);
  });

  test("selects first rule immediately in TSP, switches layers with arrows/Tab, and edits at wizard cursor", () => {
    const persisted: Record<PermissionLayer, PermissionConfig> = {
      global: {
        entries: [
          {
            tool: "bash",
            rules: [
              { pattern: "git status*", action: "allow" },
              { pattern: "rm -rf *", action: "deny" },
            ],
          },
        ],
      },
      project: {
        entries: [{ tool: "edit", rules: [{ pattern: "src/*", action: "ask" }] }],
      },
      session: emptyPermissionConfig(),
    };

    const overlay = createPermissionOverlay({
      theme: mockTheme,
      requestRender: () => {},
      done: () => {},
      trusted: true,
      paths: { global: "/g/mpi-permission.json", project: "/p/mpi-permission.json" },
      initial: {
        global: persisted.global,
        project: persisted.project,
        session: persisted.session,
      },
      knownKeys: ["*", "bash", "edit"],
      persist: (config, layer) => {
        persisted[layer] = config;
        return { ok: true };
      },
    });

    const findNode = (root: TspNode, id: string): TspNode | undefined => {
      let hit: TspNode | undefined;
      walk(root, (n) => {
        if (n.id === id) hit = n;
      });
      return hit;
    };

    // Opens directly on first rule row (not ghost index 0)
    let tree = overlay.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.perm.ov.table")?.p?.selected).toBe("bash\u00000");

    // Up arrow stays clamped on first rule row
    overlay.handleInput("\x1b[A");
    tree = overlay.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.perm.ov.table")?.p?.selected).toBe("bash\u00000");

    // Enter immediately cycles rule 0 (allow -> ask) instead of switching tabs
    overlay.handleInput("\r");
    expect(persisted.global.entries[0]?.rules[0]?.action).toBe("ask");

    // Right arrow switches layer Global -> Project and highlights its first rule
    overlay.handleInput("\x1b[C");
    tree = overlay.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.perm.ov.layers")?.p?.active).toBe("project");
    expect(findNode(tree, "mpi.perm.ov.table")?.p?.selected).toBe("edit\u00000");

    // Wizard supports mid-string cursor movement and insertion
    overlay.handleInput("n");
    for (const ch of "ab") overlay.handleInput(ch);
    overlay.handleInput("\x1b[D"); // Left -> cursor 1
    overlay.handleInput("X");
    tree = overlay.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.perm.ov.wiz-input")?.p?.text).toBe("aXb");
    expect(findNode(tree, "mpi.perm.ov.wiz-input")?.p?.cursor).toBe(2);
  });
});
