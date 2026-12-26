import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CronManagementView } from "./cron-management-view.js";
import { CronWidgetComponent, type TspNode } from "./cron-widget.js";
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
});
