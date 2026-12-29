/**
 * UI contract tests for the widget rows and the management view: correct summary
 * of job state, no width overflow with CJK names, and the documented key
 * bindings. Rendering runs for real; the theme is a pass-through stub, so the
 * assertions read plain text.
 */

import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { CronManagementView } from "./cron-management-view.js";
import { CronWidgetComponent, renderCronWidgetRows, sortJobs } from "./cron-widget.js";
import type { CronJob } from "./types.js";

/** Pass-through theme: every styling call returns its input unchanged. */
const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function job(overrides: Partial<CronJob> & { id: string }): CronJob {
  return {
    name: overrides.id,
    prompt: "check the deploy",
    schedule: { kind: "interval", intervalMs: 300_000, source: "5m" },
    enabled: true,
    runCount: 0,
    createdAt: 0,
    ...overrides,
  };
}

describe("renderCronWidgetRows", () => {
  const now = 1_700_000_000_000;

  test("hides itself when there are no jobs", () => {
    expect(renderCronWidgetRows([], 80, plainTheme, now)).toEqual([]);
  });

  test("shows status, schedule, next run, and run count for each job", () => {
    const rows = renderCronWidgetRows(
      [
        job({ id: "a", name: "daily", nextRun: now + 3_600_000, runCount: 41 }),
        job({
          id: "b",
          name: "hourly",
          enabled: false,
          runCount: 2,
          schedule: { kind: "cron", expr: "0 * * * *", source: "0 * * * *" },
        }),
      ],
      80,
      plainTheme,
      now,
    );
    const text = rows.join("\n");
    expect(text).toContain("Cron (2)");
    expect(text).toContain("daily");
    expect(text).toContain("in 1h00m");
    expect(text).toContain("41 runs");
    expect(text).toContain("hourly");
    expect(text).toContain("paused");
  });

  test("marks a running job and a failed last run", () => {
    const rows = renderCronWidgetRows(
      [
        job({ id: "run", name: "running-job", claim: "token" }),
        job({ id: "bad", name: "failing-job", lastStatus: "error", nextRun: now + 1_000 }),
      ],
      80,
      plainTheme,
      now,
    );
    const text = rows.join("\n");
    expect(text).toContain("running");
    expect(text).toContain("failing-job");
  });

  test("caps the visible rows and reports the hidden count", () => {
    const jobs = Array.from({ length: 9 }, (_, index) =>
      job({ id: `j${index}`, name: `job-${index}`, nextRun: now + 1_000 * (index + 1) }),
    );
    const rows = renderCronWidgetRows(jobs, 80, plainTheme, now);
    expect(rows.join("\n")).toContain("3 more");
  });

  test("never exceeds the requested width, including with CJK names", () => {
    for (const width of [90, 60, 40, 24]) {
      const rows = renderCronWidgetRows(
        [
          job({
            id: "cjk",
            name: "每日构建检查与部署状态汇总",
            nextRun: now + 90_000,
            schedule: { kind: "cron", expr: "*/15 * * * *", source: "*/15 * * * *" },
          }),
        ],
        width,
        plainTheme,
        now,
      );
      for (const line of rows) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  test("sorts enabled jobs first, then by next run", () => {
    const late = job({ id: "late", nextRun: now + 9_000 });
    const soon = job({ id: "soon", nextRun: now + 1_000 });
    const paused = job({ id: "paused", enabled: false, nextRun: now + 500 });
    expect(sortJobs([late, paused, soon]).map((entry) => entry.id)).toEqual([
      "soon",
      "late",
      "paused",
    ]);
  });
});

/** Harness for the management view: a mutable job list plus recorded actions. */
function makeView(initial: CronJob[], maxHeight = 24, initialJobId?: string) {
  const state = { jobs: initial };
  const calls: string[] = [];
  const view = new CronManagementView(
    plainTheme,
    () => {},
    () => calls.push("done"),
    () => maxHeight,
    {
      getJobs: () => state.jobs,
      add: async (input) => {
        calls.push("add");
        const created = job({
          id: `new-${state.jobs.length + 1}`,
          ...input,
          schedule: input.schedule ??
            state.jobs[0]?.schedule ?? { kind: "interval", intervalMs: 300_000, source: "5m" },
        });
        state.jobs.push(created);
        return created;
      },
      update: async (id, patch) => {
        calls.push(`update:${id}`);
        const idx = state.jobs.findIndex((entry) => entry.id === id);
        const current = state.jobs[idx]!;
        const updated: CronJob = { ...current, ...patch } as CronJob;
        if (patch.maxRuns === null) delete updated.maxRuns;
        if (patch.expiresAt === null) delete updated.expiresAt;
        state.jobs[idx] = updated;
        return updated;
      },
      setEnabled: (id, enabled) => {
        calls.push(`setEnabled:${id}:${enabled}`);
      },
      fireNow: (id) => {
        calls.push(`fire:${id}`);
      },
      remove: (id) => {
        calls.push(`remove:${id}`);
      },
      cleanup: () => {
        calls.push("cleanup");
        return 0;
      },
    },
    initialJobId,
  );
  return { view, calls, state };
}

describe("CronManagementView", () => {
  test("filters by state across lifetimes and uses the same five-step editor", () => {
    const { view } = makeView([
      job({ id: "uuid", displayId: "2", name: "daily", lastStatus: "error" }),
      job({ id: "disabled", displayId: "3", name: "weekly", enabled: false }),
      job({
        id: "internal",
        displayId: "1",
        loopId: "1",
        ephemeral: true,
        whenBusy: "defer",
        pending: true,
        name: "watch build",
        prompt: "watch build",
      }),
    ]);
    const screen = () => view.render(100).join("\n");
    expect(screen()).toContain("[All 3]  Active 2  Paused 1  Failed 1");
    expect(screen()).toContain("#1 watch build");
    expect(screen()).toContain("#2 daily");
    expect(screen()).not.toContain("internal");
    view.handleInput("l");
    expect(screen()).toContain("waiting");
    expect(screen()).toContain("daily");
    expect(screen()).not.toContain("weekly");
    view.handleInput("\x1b[C");
    expect(screen()).toContain("weekly");
    expect(screen()).not.toContain("daily");
    view.handleInput("l");
    expect(screen()).toContain("daily");
    expect(screen()).not.toContain("watch build");
    view.handleInput("l");
    view.handleInput("/");
    view.handleInput("watch");
    view.handleInput("\r");
    view.handleInput("e");
    expect(screen()).toContain("(1/5)");
    view.dispose();
  });

  test("temporary Cron jobs keep Cron editing and cleanup semantics", async () => {
    const { view, calls } = makeView([
      job({ id: "temporary", ephemeral: true, enabled: false, name: "release check" }),
    ]);
    view.handleInput("l");
    expect(view.render(80).join("\n")).toContain("No active jobs");
    view.handleInput("l");
    view.handleInput("e");
    expect(view.render(80).join("\n")).toContain("(1/5)");
    view.handleInput("\x1b");
    view.handleInput("c");
    view.handleInput("y");
    await Bun.sleep(0);
    expect(calls).toEqual(["cleanup"]);
  });

  test("renders a bordered panel listing the jobs", () => {
    const { view } = makeView([job({ id: "a", name: "daily", nextRun: Date.now() + 60_000 })]);
    const rows = view.render(60);
    expect(rows[0]).toContain("┌");
    expect(rows[0]).toContain("Cron Jobs (1)");
    expect(rows.join("\n")).toContain("daily");
    expect(rows[rows.length - 1]).toContain("┘");
  });

  test("deleting asks for confirmation and only y acts", () => {
    const { view, calls } = makeView([job({ id: "a", name: "daily" })]);
    view.handleInput("d");
    expect(view.render(60).join("\n")).toContain("Remove cron job");
    // Any other key cancels; "d" must not delete a second time without a "y".
    view.handleInput("d");
    expect(calls.filter((call) => call.startsWith("remove:"))).toEqual([]);
    view.handleInput("d");
    view.handleInput("y");
    expect(calls).toContain("remove:a");
  });

  test("space toggles the selected job, f fires it, and q closes", async () => {
    const { view, calls } = makeView([job({ id: "a", name: "daily", enabled: true })]);
    view.handleInput(" ");
    // Actions are serialized: a second key is ignored until the first store call
    // settles, which is what keeps two fast keypresses from double-firing.
    await Bun.sleep(0);
    view.handleInput("f");
    await Bun.sleep(0);
    expect(calls).toContain("setEnabled:a:false");
    expect(calls).toContain("fire:a");
    view.handleInput("q");
    expect(calls).toContain("done");
  });

  test("shows how long ago each job last ran, and flags a failed last run", () => {
    const { view } = makeView([
      job({ id: "a", name: "recent", lastRun: Date.now() - 120_000, lastStatus: "ok" }),
      job({ id: "b", name: "broken", lastRun: Date.now() - 120_000, lastStatus: "error" }),
      job({ id: "c", name: "fresh" }),
    ]);
    const text = view.render(80).join("\n");
    expect(text).toContain("last 2m00s ago");
    expect(text).toContain("never run");
    expect(text).toContain("! broken");
  });

  test("filters with typed text and clears with ctrl+u", () => {
    const { view } = makeView([
      job({ id: "a", name: "alpha", nextRun: Date.now() + 1_000 }),
      job({ id: "b", name: "beta", nextRun: Date.now() + 2_000 }),
    ]);
    view.handleInput("b");
    let text = view.render(60).join("\n");
    expect(text).toContain("beta");
    expect(text).not.toContain("alpha");
    view.handleInput("\u0015");
    text = view.render(60).join("\n");
    expect(text).toContain("alpha");
  });

  test("cleanup is offered only while a paused job exists, and needs confirmation", () => {
    const enabledOnly = makeView([job({ id: "a", name: "daily", enabled: true })]);
    enabledOnly.view.handleInput("c");
    expect(enabledOnly.calls).not.toContain("cleanup");

    const withPaused = makeView([job({ id: "a", name: "daily", enabled: false })]);
    withPaused.view.handleInput("c");
    expect(withPaused.view.render(60).join("\n")).toContain("paused jobs");
    expect(withPaused.calls).not.toContain("cleanup");
    withPaused.view.handleInput("n");
    expect(withPaused.calls).not.toContain("cleanup");
    withPaused.view.handleInput("c");
    withPaused.view.handleInput("y");
    expect(withPaused.calls).toContain("cleanup");
  });

  test("renders within the requested width for narrow terminals", () => {
    const { view } = makeView([job({ id: "a", name: "每日部署检查报告" })]);
    for (const width of [60, 40, 20]) {
      for (const line of view.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  test("fills every surface to the panel width without truncating content", () => {
    const entry = job({
      id: "a",
      name: "deploy check",
      runCount: 3,
      nextRun: Date.now() + 1_800_000,
      lastRun: Date.now() - 7_205_000,
      lastStatus: "ok",
    });
    for (const width of [60, 100]) {
      const { view } = makeView([entry], 30);
      const surfaces: Array<[string, string[]]> = [["list", view.render(width)]];
      view.handleInput("\r");
      surfaces.push(["detail", view.render(width)]);
      view.handleInput("\u001b");
      view.handleInput("d");
      surfaces.push(["confirm", view.render(width)]);
      view.handleInput("\u001b");
      view.handleInput("n");
      surfaces.push(["add", view.render(width)]);
      const labeled: Array<[string, string]> = surfaces.flatMap(([label, lines]) =>
        lines.map((line) => [label, line] as [string, string]),
      );
      expect(labeled.filter(([, line]) => line.includes("…"))).toEqual([]);
      expect(labeled.filter(([, line]) => visibleWidth(line) !== width)).toEqual([]);
    }
  });

  test("opens directly in detail mode for initialJobId and supports mouse click and wheel", () => {
    const mouse = (overrides: Partial<TuiMouseEvent>): TuiMouseEvent => ({
      type: "click",
      button: "left",
      x: 4,
      y: 3,
      screenX: 4,
      screenY: 3,
      width: 80,
      height: 20,
      shift: false,
      alt: false,
      ctrl: false,
      ...overrides,
    });
    const longPrompt = Array.from({ length: 20 }, (_, i) => `prompt line ${i + 1}`).join("\n");
    const { view } = makeView(
      [
        job({ id: "first", name: "alpha-job", prompt: "alpha prompt", nextRun: Date.now() + 1000 }),
        job({ id: "second", name: "beta-job", prompt: longPrompt, nextRun: Date.now() + 2000 }),
      ],
      16,
      "second",
    );

    const detail = view.render(80).join("\n");
    expect(detail).toContain("beta-job");
    expect(detail).toContain("prompt line 1");

    // Wheel scrolls prompt in detail mode.
    expect(view.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 5 }))).toEqual({
      handled: true,
    });
    expect(view.render(80).join("\n")).toContain("prompt line 6");

    // Escape returns to list with beta-job still selected; clicking alpha-job selects it,
    // and clicking it again opens its detail.
    view.handleInput("\u001b");
    const listLines = view.render(80);
    const alphaRow = listLines.findIndex((line) => line.includes("alpha-job"));
    expect(alphaRow).toBeGreaterThan(0);

    expect(view.handleMouse(mouse({ type: "press", y: alphaRow }))).toEqual({
      handled: true,
      render: false,
    });
    expect(view.handleMouse(mouse({ type: "click", y: alphaRow }))).toEqual({ handled: true });
    expect(view.render(80)[alphaRow]).toContain("›");

    expect(view.handleMouse(mouse({ type: "press", y: alphaRow }))).toEqual({
      handled: true,
      render: false,
    });
    expect(view.handleMouse(mouse({ type: "click", y: alphaRow }))).toEqual({ handled: true });
    expect(view.render(80).join("\n")).toContain("alpha prompt");
  });
});

describe("CronWidgetComponent", () => {
  test("highlights hovered rows and reports clicked job or overflow row", () => {
    const hoverTheme = {
      fg: (_color: string, text: string) => text,
      bg: (color: string, text: string) => `<${color}>${text}</${color}>`,
      bold: (text: string) => text,
    } as unknown as Theme;
    const now = Date.now();
    const jobs = Array.from({ length: 8 }, (_, index) =>
      job({ id: `j${index}`, name: `job-${index}`, nextRun: now + 1_000 * (index + 1) }),
    );
    const selected: Array<string | undefined> = [];
    const widget = new CronWidgetComponent(
      () => jobs,
      hoverTheme,
      (jobId) => selected.push(jobId),
    );
    const mouse = (overrides: Partial<TuiMouseEvent>): TuiMouseEvent => ({
      type: "click",
      button: "left",
      x: 5,
      y: 3,
      screenX: 5,
      screenY: 3,
      width: 80,
      height: 12,
      shift: false,
      alt: false,
      ctrl: false,
      ...overrides,
    });

    const lines = widget.render(80);
    const row2 = lines.findIndex((line) => line.includes("job-1"));
    const moreRow = lines.findIndex((line) => line.includes("2 more"));
    expect(row2).toBeGreaterThan(0);
    expect(moreRow).toBeGreaterThan(row2);

    // Hover highlights job-1 and leaving clears it.
    expect(widget.handleMouse(mouse({ type: "move", button: "none", y: row2 }))).toEqual({
      handled: true,
      render: true,
    });
    expect(widget.render(80)[row2]).toContain("<selectedBg>");
    expect(widget.handleMouse(mouse({ type: "move", button: "none", y: 1 }))).toEqual({
      handled: true,
      render: true,
    });
    expect(widget.render(80)[row2]).not.toContain("<selectedBg>");

    // Clicking header does nothing.
    expect(widget.handleMouse(mouse({ type: "press", y: 1 }))).toBeUndefined();
    expect(widget.handleMouse(mouse({ type: "click", y: 1 }))).toBeUndefined();

    // Clicking job-1 selects "j1"; clicking "… 2 more" opens list (undefined).
    expect(widget.handleMouse(mouse({ type: "press", y: row2 }))).toEqual({
      handled: true,
      render: false,
    });
    expect(widget.handleMouse(mouse({ type: "click", y: row2 }))).toEqual({ handled: true });
    expect(widget.handleMouse(mouse({ type: "press", y: moreRow }))).toEqual({
      handled: true,
      render: false,
    });
    expect(widget.handleMouse(mouse({ type: "click", y: moreRow }))).toEqual({ handled: true });

    expect(selected).toEqual(["j1", undefined]);
  });

  test("wizard keeps a temporary job's last scheduled tick before expiry", async () => {
    const now = Date.now();
    const { view, calls } = makeView([
      job({
        id: "last",
        ephemeral: true,
        intervalAnchor: "relative",
        schedule: { kind: "interval", intervalMs: 600_000, source: "10m" },
        nextRun: now + 120_000,
        expiresAt: now + 240_000,
      }),
    ]);
    for (const key of "e\r\r\r\r\r") view.handleInput(key);
    await Bun.sleep(0);
    expect(calls).toContain("update:last");
  });

  test("wizard previews next 3 trigger times, captures maxRuns/expiresAt, and e edits a job in place", async () => {
    const now = Date.now();
    const { view, calls, state } = makeView(
      [
        job({
          id: "a",
          name: "check-ci",
          prompt: "old prompt",
          schedule: { kind: "interval", intervalMs: 120_000, source: "2m" },
          runCount: 2,
          maxRuns: 10,
          expiresAt: now + 3_600_000,
          lastRun: now - 30_000,
          lastStatus: "error",
          lastError: "probe exited 124 (timeout)",
          runHistory: [
            { at: now - 30_000, status: "error", detail: "probe exited 124 (timeout)" },
            { at: now - 150_000, status: "ok" },
          ],
        }),
      ],
      30,
    );

    // Detail view shows Error, Recent runs, Expires, and run cap 2/10.
    view.handleInput("\r");
    const detailText = view.render(80).join("\n");
    expect(detailText).toContain("2/10");
    expect(detailText).toContain("Expires:");
    expect(detailText).toContain("Error: probe exited 124 (timeout)");
    expect(detailText).toContain("Recent runs (2):");

    // Press e in detail view -> opens edit wizard prefilled with schedule + live 3-run preview.
    view.handleInput("e");
    const editStep1 = view.render(80).join("\n");
    expect(editStep1).toContain('Edit "check-ci" (1/5)');
    expect(editStep1).toContain("Next 3 runs:");
    expect(editStep1).toContain("1. ");
    expect(editStep1).toContain("2. ");
    expect(editStep1).toContain("3. ");

    // Step through: keep schedule -> update prompt -> keep name -> update maxRuns to 15 -> keep expiresAt.
    view.handleInput("\r"); // schedule -> prompt
    view.handleInput("\u0015"); // clear prompt (ctrl+u)
    for (const ch of "new prompt") view.handleInput(ch);
    view.handleInput("\r"); // prompt -> name
    view.handleInput("\r"); // name -> maxRuns
    view.handleInput("\u0015"); // clear maxRuns
    for (const ch of "15") view.handleInput(ch);
    view.handleInput("\r"); // maxRuns -> expiresAt
    view.handleInput("\r"); // submit
    await Bun.sleep(0);

    expect(calls).toContain("update:a");
    expect(state.jobs[0]?.prompt).toBe("new prompt");
    expect(state.jobs[0]?.maxRuns).toBe(15);

    // Narrow width safety during add wizard with live preview.
    view.handleInput("\u001b"); // back to list
    view.handleInput("n");
    for (const ch of "every 5m") view.handleInput(ch);
    for (const width of [60, 40, 20]) {
      for (const line of view.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
