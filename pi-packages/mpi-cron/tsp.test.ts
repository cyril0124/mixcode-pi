import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CronManagementView } from "./cron-management-view.js";
import {
  CronWidgetComponent,
  LIVE_REFRESH_MS,
  nextCronRefreshMs,
  nextWidgetRefreshMs,
  type TspNode,
  WIDGET_REFRESH_MS,
} from "./cron-widget.js";
import type { CronJob } from "./types.js";

const mockTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;

function walk(node: TspNode, fn: (n: TspNode) => void): void {
  fn(node);
  for (const child of node.c ?? []) walk(child, fn);
}

const sampleJobs: CronJob[] = [
  {
    id: "job-1",
    name: "deploy-health",
    prompt: "Check production error rate and alert if > 1%",
    schedule: { kind: "interval", intervalMs: 300_000, source: "every 5m" },
    enabled: true,
    runCount: 4,
    nextRun: Date.now() + 180_000,
    lastRun: Date.now() - 120_000,
    lastStatus: "ok",
    createdAt: Date.now() - 3_600_000,
  },
  {
    id: "job-2",
    name: "nightly-audit",
    prompt: "Run security audit and summarize open CVEs",
    schedule: { kind: "cron", expr: "0 2 * * *", source: "0 2 * * *" },
    enabled: false,
    runCount: 1,
    createdAt: Date.now() - 86_400_000,
  },
];

describe("shared Loop and Cron native TSP", () => {
  for (const cols of [40, 120])
    test(`manages temporary jobs at ${cols} columns without rows fallback`, async () => {
      const item: CronJob = {
        ...sampleJobs[0]!,
        id: "internal",
        name: "fix-ci",
        loopId: "1",
        displayId: "1",
        minIntervalMs: 10000,
        ephemeral: true,
        whenBusy: "defer",
        pending: true,
        schedule: { kind: "interval", intervalMs: 300000, source: "5m" },
        prompt: Array.from({ length: 24 }, (_, i) => `loop-line-${i + 1}`).join("\n"),
      };
      const calls: string[] = [];
      const view = new CronManagementView(
        mockTheme,
        () => {},
        () => calls.push("close"),
        () => 30,
        {
          getJobs: () => [item, ...sampleJobs],
          add: () => item,
          update: (id, patch) => {
            expect(id).toBe(item.id);
            Object.assign(item, patch);
            return item;
          },
          setEnabled: () => {},
          fireNow: () => {
            calls.push("fire");
          },
          remove: () => {},
          cleanup: () => {
            calls.push("clear");
            return 1;
          },
        },
      );
      const tree = () => view.renderTsp({ cols, rows: 36 });
      function node(id: string) {
        let found: TspNode | undefined;
        walk(tree(), (n) => {
          expect(n.k).not.toBe("rows");
          if (n.id === `mpi.cron.ov.${id}`) found = n;
        });
        expect(found).toBeDefined();
        return found!;
      }
      function click(id: string) {
        const button = node(id);
        const act = (button.p?.actions as { click: string }).click;
        expect(view.handleTspEvent({ ev: "action", id: button.id, act })).toBe(true);
      }
      expect(tree().k).toBe("overlay");
      click("filter.paused");
      expect(node("table").p?.rows).toHaveLength(1);
      click("filter.active");
      expect(node("table").p?.rows).toHaveLength(2);
      expect(JSON.stringify(node("table"))).toContain("waiting");
      view.handleTspEvent({ ev: "focus", id: "mpi.cron.ov.search" });
      for (const ch of "fix") view.handleInput(ch);
      expect(node("search").p).toMatchObject({ text: "fix", cursor: 3 });
      expect(calls).toEqual([]);
      view.handleInput("\x1b");
      expect(view.getTspFocusId()).toBeNull();
      expect(view.handleTspEvent({ ev: "activate", id: "mpi.cron.ov.table", item: item.id })).toBe(
        true,
      );
      expect(tree().p?.head).toBe("fix-ci");
      expect(tree().p?.meta).toBe("#1");
      expect(JSON.stringify(node("detail.kv"))).toContain("Temporary");
      click("detail.edit");
      expect(tree().p?.meta).toBe("Step 1 of 5");
      click("add.back");
      expect(node("detail.prompt.head").p?.text).toBe(`Prompt · Lines 1-${cols < 84 ? 10 : 12}/24`);
      view.handleInput("G");
      expect(node("detail.prompt.text").p?.text).toContain("loop-line-24");
      click("detail.mode");
      await Bun.sleep(0);
      expect(item.whenBusy).toBe("skip");
      click("detail.interval");
      const id = "mpi.cron.ov.add-input";
      expect(view.getTspFocusId()).toBe(id);
      view.handleInput("\x7f");
      view.handleInput("s");
      expect(node("add-input").p).toMatchObject({ text: "5s", cursor: 2 });
      view.handleTspEvent({ ev: "edit", id, from: 0, to: 2, text: "10m", cursor: 3 });
      click("add.next");
      await Bun.sleep(0);
      expect(item.schedule.source).toBe("10m");
      click("detail.prompt-edit");
      click("add.back");
      click("detail.limit");
      view.handleInput("6");
      click("add.next");
      await Bun.sleep(0);
      expect(item.maxRuns).toBe(6);
      click("back");
      click("filter.paused");
      click("cleanup");
      click("confirm.no");
      expect(calls).toEqual([]);
      click("cleanup");
      click("confirm.yes");
      await Bun.sleep(0);
      click("close");
      expect(calls).toEqual(["clear", "close"]);
    });
});

describe("mpi-cron native TSP", () => {
  test("CronWidgetComponent renders section envelope with native table and dispatches clicks", () => {
    let selectedJobId: string | undefined = "unset";
    const widget = new CronWidgetComponent(
      () => sampleJobs,
      mockTheme,
      (id) => {
        selectedJobId = id;
      },
    );

    const node = widget.renderTsp();
    expect(node).not.toBeNull();
    expect(node!.k).toBe("section");
    expect(node!.p?.head).toBe("Cron");
    expect(node!.p?.mark).toBe("live");
    const kinds = new Set<string>();
    walk(node!, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("table")).toBe(true);

    expect(widget.handleTspEvent({ ev: "select", id: "jobs", item: "job-1" })).toBe(true);
    expect(selectedJobId).toBe("job-1");
  });

  test("CronManagementView supports list, detail, pause/resume, and create wizard via TSP events", async () => {
    const jobs = sampleJobs.map((j) => ({ ...j }));
    let closed = false;
    const view = new CronManagementView(
      mockTheme,
      () => {},
      () => {
        closed = true;
      },
      () => 30,
      {
        getJobs: () => jobs,
        add: (input) => {
          const created: CronJob = {
            id: "job-3",
            name: input.name ?? "new-job",
            prompt: input.prompt,
            schedule: input.schedule,
            enabled: true,
            runCount: 0,
            createdAt: Date.now(),
          };
          jobs.push(created);
          return created;
        },
        setEnabled: (id, enabled) => {
          const target = jobs.find((j) => j.id === id);
          if (target) target.enabled = enabled;
        },
        fireNow: () => {},
        remove: () => {},
        cleanup: () => 0,
      },
    );

    const listTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(listTree.k).toBe("overlay");
    const kinds = new Set<string>();
    walk(listTree, (n) => kinds.add(n.k));
    expect(kinds.has("rows")).toBe(false);
    expect(kinds.has("table")).toBe(true);

    // Double-click opens detail view
    expect(view.handleTspEvent({ ev: "activate", id: "mpi.cron.ov.table", item: "job-1" })).toBe(
      true,
    );
    const detailTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(detailTree.p?.head).toBe("deploy-health");
    const detailKinds = new Set<string>();
    walk(detailTree, (n) => detailKinds.add(n.k));
    expect(detailKinds.has("kv")).toBe(true);

    // Back -> Add wizard focuses input
    expect(view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.back", act: "back" })).toBe(true);
    expect(view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.head.add", act: "add" })).toBe(
      true,
    );
    expect(view.getTspFocusId()).toBe("mpi.cron.ov.add-input");

    expect(
      view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.add.back", act: "add-cancel" }),
    ).toBe(true);
    expect(view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.done", act: "close" })).toBe(true);
    expect(closed).toBe(true);
  });

  test("focused search input accepts hotkey letters without hijacking, wizard syncs cursor, and detail scrolls", () => {
    const longPrompt = Array.from({ length: 24 }, (_, i) => `cron-line-${i + 1}`).join("\n");
    const jobs: CronJob[] = [{ ...sampleJobs[0]!, prompt: longPrompt }, { ...sampleJobs[1]! }];
    let fired = 0;
    let removed = 0;
    let closed = false;
    const view = new CronManagementView(
      mockTheme,
      () => {},
      () => {
        closed = true;
      },
      () => 30,
      {
        getJobs: () => jobs,
        add: () => jobs[0]!,
        setEnabled: () => {},
        fireNow: () => {
          fired++;
        },
        remove: () => {
          removed++;
        },
        cleanup: () => 0,
      },
    );

    const findNode = (root: TspNode, id: string): TspNode | undefined => {
      let hit: TspNode | undefined;
      walk(root, (n) => {
        if (n.id === id) hit = n;
      });
      return hit;
    };

    // Focus search box and type letters that are list hotkeys (d, f, q, n, c)
    expect(view.handleTspEvent({ ev: "focus", id: "mpi.cron.ov.search" })).toBe(true);
    for (const ch of "deploy") view.handleInput(ch);
    expect(fired).toBe(0);
    expect(removed).toBe(0);
    expect(closed).toBe(false);
    let tree = view.renderTsp({ cols: 120, rows: 36 });
    const search = findNode(tree, "mpi.cron.ov.search");
    expect(search?.p?.text).toBe("deploy");
    expect(search?.p?.cursor).toBe(6);

    // Esc exits search focus without closing overlay
    view.handleInput("\x1b");
    expect(closed).toBe(false);
    expect(view.getTspFocusId()).toBeNull();

    // Wizard cursor stays in sync with PTY typing
    view.handleInput("n");
    for (const ch of "every 5m") view.handleInput(ch);
    tree = view.renderTsp({ cols: 120, rows: 36 });
    const addInput = findNode(tree, "mpi.cron.ov.add-input");
    expect(addInput?.p?.text).toBe("every 5m");
    expect(addInput?.p?.cursor).toBe(8);
    view.handleInput("\x03"); // Ctrl+C cancels wizard
    expect(view.getTspFocusId()).toBeNull();

    // Detail prompt keyboard scrolling drives TSP prompt text window
    view.handleInput("\r");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.cron.ov.detail.prompt.head")?.p?.text).toBe(
      "Prompt · Lines 1-12/24",
    );
    view.handleInput("G");
    tree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(tree, "mpi.cron.ov.detail.prompt.head")?.p?.text).toBe(
      "Prompt · Lines 13-24/24",
    );
    expect(String(findNode(tree, "mpi.cron.ov.detail.prompt.text")?.p?.text)).toContain(
      "cron-line-24",
    );
    view.dispose();
  });

  test("nextCronRefreshMs ticks every second under 1h, backs off above 1h, and stops when idle", () => {
    const now = 1_700_000_000_000;
    const base: CronJob = {
      id: "j1",
      name: "job",
      prompt: "ping",
      schedule: { kind: "interval", intervalMs: 300_000, source: "every 5m" },
      enabled: true,
      runCount: 0,
      createdAt: now - 60_000,
    };

    // Sub-hour nextRun displays seconds -> 1s tick
    expect(nextCronRefreshMs([{ ...base, nextRun: now + 90_000 }], now)).toBe(LIVE_REFRESH_MS);
    // Just above 1h (1h00m05s) -> waits 5s until crossing the minute/hour boundary
    expect(nextCronRefreshMs([{ ...base, nextRun: now + 3_605_000 }], now)).toBe(5_000);
    // Well above 1h -> caps at WIDGET_REFRESH_MS
    expect(nextCronRefreshMs([{ ...base, nextRun: now + 3_645_000 }], now)).toBe(WIDGET_REFRESH_MS);
    // Paused or already due with no lastRun included -> no timer needed
    expect(nextCronRefreshMs([{ ...base, enabled: false, nextRun: now + 30_000 }], now)).toBeNull();
    expect(nextCronRefreshMs([{ ...base, nextRun: now - 5_000 }], now)).toBeNull();
    // Management view includes lastRun age -> 1s tick when lastRun < 1h even if paused
    expect(
      nextCronRefreshMs([{ ...base, enabled: false, lastRun: now - 15_000 }], now, {
        includeLastRun: true,
      }),
    ).toBe(LIVE_REFRESH_MS);
    // Widget only inspects visible jobs (top 6)
    expect(nextWidgetRefreshMs([{ ...base, nextRun: now + 45_000 }], now)).toBe(LIVE_REFRESH_MS);
  });

  test("CronManagementView requests live TSP repaints, syncs external updates, and stops on dispose", async () => {
    const now = Date.now();
    const jobs: CronJob[] = [
      {
        id: "live-1",
        name: "live-check",
        prompt: "check status",
        schedule: { kind: "interval", intervalMs: 300_000, source: "every 5m" },
        enabled: true,
        runCount: 1,
        nextRun: now + 65_000,
        lastRun: now - 10_000,
        lastStatus: "ok",
        createdAt: now - 60_000,
      },
    ];
    let renders = 0;
    const view = new CronManagementView(
      mockTheme,
      () => {
        renders++;
      },
      () => {},
      () => 30,
      {
        getJobs: () => jobs,
        add: () => jobs[0]!,
        setEnabled: () => {},
        fireNow: () => {},
        remove: () => {},
        cleanup: () => 0,
      },
    );

    const readNextCell = () => {
      const tree = view.renderTsp({ cols: 120, rows: 36 });
      let nextText: unknown;
      walk(tree, (n) => {
        if (n.id === "mpi.cron.ov.table") {
          const rows = n.p?.rows as
            | Array<{ id: string; cells: Record<string, unknown> }>
            | undefined;
          nextText = rows?.[0]?.cells.next;
        }
      });
      return String(nextText ?? "");
    };

    const before = readNextCell();
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    expect(renders).toBeGreaterThanOrEqual(1);
    const after = readNextCell();
    expect(after).not.toBe(before);

    // External update (e.g. job fired in background) syncs immediately
    jobs[0] = { ...jobs[0]!, claim: "run-token", runCount: 2 };
    view.refreshExternal();
    expect(readNextCell()).toBe("running");

    // Dispose stops further timer repaints
    view.dispose();
    const countAfterDispose = renders;
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    expect(renders).toBe(countAfterDispose);
  });

  test("CronManagementView renders Smart Gate metadata in detail TSP view", () => {
    const now = Date.now();
    const gatedJob: CronJob = {
      id: "gated-1",
      name: "watch-ci",
      prompt: "inspect CI failure",
      schedule: { kind: "interval", intervalMs: 120_000, source: "2m" },
      enabled: true,
      runCount: 1,
      gateSkippedCount: 4,
      lastRun: now - 30_000,
      lastStatus: "skipped",
      nextRun: now + 90_000,
      createdAt: now - 600_000,
      gate: { cmd: "gh run list -L 1", when: "changed" },
    };
    const view = new CronManagementView(
      mockTheme,
      () => {},
      () => {},
      () => 30,
      {
        getJobs: () => [gatedJob],
        add: () => gatedJob,
        setEnabled: () => {},
        fireNow: () => {},
        remove: () => {},
        cleanup: () => 0,
      },
      "gated-1",
    );

    const tree = view.renderTsp({ cols: 120, rows: 36 });
    let items: Array<{ k: string; v: unknown }> | undefined;
    walk(tree, (n) => {
      if (n.id === "mpi.cron.ov.detail.kv") {
        items = n.p?.items as Array<{ k: string; v: unknown }> | undefined;
      }
    });
    expect(items?.some((item) => item.k === "Gate")).toBe(true);
    expect(String(items?.find((item) => item.k === "Runs")?.v ?? "")).toContain("4 gated");
    view.dispose();
  });

  test("CronManagementView renders lastError card, runHistory table, live schedule preview, and in-place edit in TSP", async () => {
    const now = Date.now();
    const jobs: CronJob[] = [
      {
        id: "watch-1",
        name: "watch-build",
        prompt: "inspect failed CI build",
        schedule: { kind: "interval", intervalMs: 120_000, source: "2m" },
        enabled: true,
        runCount: 2,
        maxRuns: 10,
        expiresAt: now + 3_600_000,
        lastRun: now - 20_000,
        lastStatus: "error",
        lastError: "gate timed out after 5000ms",
        runHistory: [
          { at: now - 20_000, status: "error", detail: "gate timed out after 5000ms" },
          { at: now - 140_000, status: "ok" },
        ],
        nextRun: now + 100_000,
        createdAt: now - 600_000,
      },
    ];
    let updatedPatch: Record<string, unknown> | undefined;
    const view = new CronManagementView(
      mockTheme,
      () => {},
      () => {},
      () => 30,
      {
        getJobs: () => jobs,
        add: () => jobs[0]!,
        update: (id, patch) => {
          updatedPatch = { id, ...patch };
          const target = jobs.find((entry) => entry.id === id)!;
          Object.assign(target, patch);
          if (patch.maxRuns === null) delete target.maxRuns;
          if (patch.expiresAt === null) delete target.expiresAt;
          return target;
        },
        setEnabled: () => {},
        fireNow: () => {},
        remove: () => {},
        cleanup: () => 0,
      },
      "watch-1",
    );

    const findNode = (root: TspNode, id: string): TspNode | undefined => {
      let found: TspNode | undefined;
      walk(root, (n) => {
        if (n.id === id) found = n;
      });
      return found;
    };

    // Detail view exposes Expires, 2/10 runs, error card, runHistory table, and Edit button.
    const detailTree = view.renderTsp({ cols: 120, rows: 36 });
    const kv = findNode(detailTree, "mpi.cron.ov.detail.kv");
    const kvItems = (kv?.p?.items ?? []) as Array<{ k: string; v: unknown }>;
    expect(kvItems.some((item) => item.k === "Expires")).toBe(true);
    expect(String(kvItems.find((item) => item.k === "Runs")?.v ?? "")).toContain("2/10");
    expect(findNode(detailTree, "mpi.cron.ov.detail.error.text")?.p?.text).toBe(
      "gate timed out after 5000ms",
    );
    const historyTable = findNode(detailTree, "mpi.cron.ov.detail.history.table");
    expect(historyTable?.k).toBe("table");
    expect((historyTable?.p?.rows as unknown[])?.length).toBe(2);
    expect(findNode(detailTree, "mpi.cron.ov.detail.edit")?.k).toBe("button");

    // Click Edit -> opens edit wizard with live next-3-runs preview.
    expect(view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.detail.edit", act: "edit" })).toBe(
      true,
    );
    expect(view.getTspFocusId()).toBe("mpi.cron.ov.add-input");
    let wizardTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(wizardTree.p?.head).toBe('Edit "watch-build"');
    expect(findNode(wizardTree, "mpi.cron.ov.add.preview.head")?.p?.text).toBe("Next 3 runs");
    expect(findNode(wizardTree, "mpi.cron.ov.add.preview.r2")).toBeDefined();

    // Update schedule via TSP edit -> submit through prompt, name, maxRuns, expiresAt.
    expect(
      view.handleTspEvent({
        ev: "edit",
        id: "mpi.cron.ov.add-input",
        from: 0,
        to: 2,
        text: "every 5m",
        cursor: 8,
      }),
    ).toBe(true);
    expect(view.handleTspEvent({ ev: "submit", id: "mpi.cron.ov.add-input" })).toBe(true); // schedule
    expect(view.handleTspEvent({ ev: "submit", id: "mpi.cron.ov.add-input" })).toBe(true); // prompt
    expect(view.handleTspEvent({ ev: "submit", id: "mpi.cron.ov.add-input" })).toBe(true); // name
    // Clear maxRuns and submit.
    expect(view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.add-input", act: "clear" })).toBe(
      true,
    );
    expect(view.handleTspEvent({ ev: "submit", id: "mpi.cron.ov.add-input" })).toBe(true); // maxRuns
    // Set new relative expiresAt -> verify live preview renders before submit.
    expect(view.handleTspEvent({ ev: "action", id: "mpi.cron.ov.add-input", act: "clear" })).toBe(
      true,
    );
    expect(
      view.handleTspEvent({
        ev: "edit",
        id: "mpi.cron.ov.add-input",
        from: 0,
        to: 0,
        text: "+2h",
        cursor: 3,
      }),
    ).toBe(true);
    wizardTree = view.renderTsp({ cols: 120, rows: 36 });
    expect(findNode(wizardTree, "mpi.cron.ov.add.preview")).toBeDefined();
    expect(view.handleTspEvent({ ev: "submit", id: "mpi.cron.ov.add-input" })).toBe(true); // expiresAt
    await Bun.sleep(0);

    expect(updatedPatch?.id).toBe("watch-1");
    expect((updatedPatch?.schedule as CronJob["schedule"])?.source).toBe("every 5m");
    expect(updatedPatch?.maxRuns).toBeNull();
    expect(typeof updatedPatch?.expiresAt).toBe("number");
    view.dispose();
  });
});
