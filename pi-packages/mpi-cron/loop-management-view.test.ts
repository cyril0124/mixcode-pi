import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { CronManagementView } from "./cron-management-view.js";
import type { CronJob } from "./types.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
} as unknown as Theme;

function loop(id = "1", overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: `internal-${id}`,
    loopId: id,
    displayId: id,
    minIntervalMs: 10000,
    cleanupEligible: false,
    ephemeral: true,
    enabled: true,
    name: `review task ${id}`,
    prompt: `review task ${id}`,
    runCount: 3,
    createdAt: 0,
    schedule: { kind: "interval", intervalMs: 600000, source: "10m" },
    nextRun: Date.now() + Number(id) * 60000,
    whenBusy: "defer",
    ...overrides,
  };
}

function manager(entries: CronJob[], initialJobId?: string) {
  let height = 16;
  const calls: string[] = [];
  const jobs = [...entries];
  const view = new CronManagementView(
    theme,
    () => {},
    () => calls.push("close"),
    () => height,
    {
      getJobs: () => jobs,
      add: () => {
        throw Error("unexpected add");
      },
      setEnabled: () => {},
      update: (id, patch) => {
        const current = jobs.find((job) => job.id === id)!;
        if (patch.maxRuns === current.runCount) {
          jobs.splice(jobs.indexOf(current), 1);
          calls.push("remove:" + id);
          return current;
        }
        Object.assign(current, patch);
        if (patch.maxRuns === null) delete current.maxRuns;
        if (patch.whenBusy === "skip") current.pending = false;
        calls.push(`update:${id}`);
        return current;
      },
      fireNow: (id) => {
        calls.push(`fire:${id}`);
      },
      remove: (id) => {
        calls.push(`remove:${id}`);
        jobs.splice(
          jobs.findIndex((job) => job.id === id),
          1,
        );
      },
      cleanup: () => {
        calls.push("cleanup");
        return 0;
      },
    },
    initialJobId,
  );
  const keys = (...values: string[]) => {
    for (const value of values) view.handleInput(value);
  };
  return {
    view,
    keys,
    calls,
    jobs,
    screen: (width = 80) => view.render(width).join("\n"),
    resize: (rows: number) => {
      height = rows;
    },
  };
}

describe("Loop jobs in the shared manager", () => {
  test("retains both rows and the waiting countdown for long multilingual prompts", () => {
    const { view, resize } = manager([
      loop("1", {
        name: "部署检查：".repeat(30),
        prompt: "部署检查：".repeat(30),
        pending: true,
        maxRuns: 5,
      }),
      loop("2", { pending: true, maxRuns: 5 }),
    ]);
    for (const height of [9, 10, 16]) {
      resize(height);
      for (const width of [20, 40, 64, 100]) {
        const rows = view.render(width);
        expect(rows.length).toBeLessThanOrEqual(height);
        expect(rows.every((row) => visibleWidth(row) === width)).toBe(true);
        const first = rows.findIndex((row) => row.includes("#1"));
        const second = rows.findIndex((row) => row.includes("#2"));
        for (const i of [first, second]) {
          expect(rows[i]).toContain("waiting");
          expect(rows[i + 1]).toContain("3/5");
        }
        expect(second - first).toBe(height === 16 ? 3 : 2);
        if (width === 100)
          expect(visibleWidth(rows[first]!.split("waiting")[0]!.trim())).toBeGreaterThan(24);
      }
    }
  });

  test("selection keeps its summary and metadata when the list shrinks", () => {
    const { keys, resize, screen } = manager(
      Array.from({ length: 20 }, (_, i) => loop(String(i + 1), { maxRuns: i + 4 })),
    );
    keys("G");
    for (const h of [30, 12, 9]) {
      resize(h);
      expect(screen()).toMatch(/› .*#20 review task 20.*\n.*3\/23/);
    }
    keys("g");
    expect(screen()).toContain("› * #1 review task 1");
  });

  test("detail preserves multiline prompts, compact metadata and aligned box borders after resizing", () => {
    const { view, keys, resize } = manager([
      loop("1", {
        prompt:
          "short\nSecond line with 中文 and suffix\n" +
          Array.from({ length: 30 }, (_, i) => `ROW-${i + 1}`).join("\n"),
        pending: true,
        maxRuns: 5,
      }),
    ]);
    keys("\r");
    for (const width of [24, 40, 64, 100]) {
      keys("g");
      resize(16);
      const rows = view.render(width);
      const first = rows.findIndex((row) => row.includes("Prompt"));
      const last = rows.findIndex((row) => row.includes("└─"));
      if (width >= 40) {
        expect(rows[1]).toMatch(/Next: waiting.*Runs: 3\/5/);
        expect(rows[2]).toMatch(/Schedule: every 10m.*When busy: defer/);
        expect(rows[first + 1]).toContain("short");
        expect(rows[first + 2]).toContain("Second line with 中文");
      }
      expect(first).toBeGreaterThan(0);
      expect(last).toBeGreaterThan(first);
      expect(rows[first]).toMatch(/^│ ┌.*┐ │$/);
      expect(rows[last]).toMatch(/^│ └.*┘ │$/);
      for (const line of rows.slice(first + 1, last)) expect(line).toMatch(/^│ │ .* │ │$/);
      expect(rows.every((row) => visibleWidth(row) === width)).toBe(true);
      resize(12);
      view.render(width);
      keys("G");
      expect(view.render(width).length).toBeLessThanOrEqual(12);
      expect(view.render(width).join("\n")).toContain("ROW-30");
    }
  });

  test("arrow, vim, half-page and page scrolling all reach the complete prompt; q closes", () => {
    const { keys, screen, calls } = manager([
      loop("1", { prompt: Array.from({ length: 50 }, (_, i) => `item-${i + 1}`).join("\n") }),
    ]);
    keys("\r");
    const start = () => Number(screen().match(/Prompt (\d+)-/)?.[1]);
    expect(start()).toBe(1);
    for (const [down, up] of [
      ["j", "k"],
      ["\x1b[B", "\x1b[A"],
      ["\x04", "\x15"],
      ["\x06", "\x02"],
      ["\x1b[6~", "\x1b[5~"],
    ] as const) {
      keys(down);
      expect(start()).toBeGreaterThan(1);
      keys(up);
      expect(start()).toBe(1);
    }
    keys("\x1b[F");
    expect(screen()).toContain("item-50");
    keys("\x1b[H");
    expect(start()).toBe(1);
    keys("q");
    expect(calls).toEqual(["close"]);
  });

  test("focused search accepts hotkeys and restores filtered selection on Left and Escape", () => {
    const { keys, screen, calls } = manager([
      loop(),
      loop("2", { name: "beta review", prompt: "beta review" }),
    ]);
    keys("/", ..."jkgGfxcq");
    expect(screen()).toContain("Filter: jkgGfxcq");
    expect(screen()).toContain("No matching jobs");
    expect(calls).toEqual([]);
    keys("\x15", "\x1b", "v");
    expect(screen()).toContain("Filter: v");
    keys("\x15", "/", ..."bet", "\r");
    for (const back of ["\x1b[D", "\x1b"]) {
      expect(screen()).toContain("#2 beta review");
      keys(back);
      expect(screen()).toContain("Filter: bet");
      expect(screen()).toContain("› * #2 beta review");
      expect(screen()).not.toContain("review task 1");
      keys("\r");
    }
  });

  test("cleanup only targets eligible paused jobs after confirmation", async () => {
    const { keys, screen, calls } = manager([loop(), loop("2", { enabled: false })]);
    keys("c");
    expect(screen()).not.toContain("Remove all");
    expect(calls).toEqual([]);
    const mixed = manager([
      loop(),
      loop("3", { loopId: undefined, cleanupEligible: true, enabled: false, ephemeral: false }),
    ]);
    mixed.keys("c", "q");
    expect(mixed.calls).toEqual([]);
    mixed.keys("c", "y");
    await Bun.sleep(0);
    expect(mixed.calls).toEqual(["cleanup"]);
  });

  test("x cancels on non-y and removes the selected internal id only after confirmation", async () => {
    const { keys, screen, calls } = manager([loop(), loop("2"), loop("3")]);
    keys("x", "z", "x", "\x1b");
    expect(calls).toEqual([]);
    keys("j", "\r", "x");
    expect(screen()).toContain("Remove cron job");
    keys("y");
    await Bun.sleep(0);
    expect(calls).toEqual(["remove:internal-2"]);
    expect(screen()).toContain("› * #3 review task 3");
    expect(screen()).not.toContain("review task 2");
  });

  for (const detail of [false, true])
    test(`manual fire from ${detail ? "detail" : "list"} closes the manager`, async () => {
      const { keys, calls } = manager([loop()], detail ? "internal-1" : undefined);
      keys("f");
      await Bun.sleep(0);
      expect(calls).toEqual(["fire:internal-1", "close"]);
    });

  test("interval and prompt edit independently, rejecting invalid and empty values", async () => {
    const item = loop();
    const { keys, screen } = manager([item]);
    keys("\r", "i");
    for (const value of ["bad", "5s", "+30m", "* * * * *"]) {
      keys("\x15", value, "\r");
      expect(screen()).toMatch(/Invalid interval|at least 10s/);
      expect(item.schedule.source).toBe("10m");
    }
    keys("\x15", "0.5m", "\r");
    await Bun.sleep(0);
    expect(item.schedule).toMatchObject({ kind: "interval", intervalMs: 30000 });
    keys("p", "\x15", "\r");
    expect(screen()).toContain("Prompt cannot be empty");
    expect(item.prompt).toBe("review task 1");
    keys("recheck", "\r");
    await Bun.sleep(0);
    expect(item.prompt).toBe("recheck");
    expect(screen()).toContain("recheck");
  });

  test("m toggles defer and skip without leaving waiting state stale", async () => {
    const { keys, screen } = manager([loop("1", { pending: true })]);
    keys("\r");
    expect(screen()).toContain("Next: waiting");
    keys("m");
    await Bun.sleep(0);
    expect(screen()).toContain("When busy: skip");
    expect(screen()).not.toContain("waiting");
    keys("m");
    await Bun.sleep(0);
    expect(screen()).toContain("When busy: followUp");
    keys("m");
    await Bun.sleep(0);
    expect(screen()).toContain("When busy: defer");
  });

  test("c sets total runs, rejects invalid limits, removes the limit on blank and stops at count", async () => {
    const item = loop();
    const { keys, screen, calls } = manager([item]);
    keys("\r", "c", "5", "\r");
    await Bun.sleep(0);
    expect(item.maxRuns).toBe(5);
    expect(screen()).toContain("Runs: 3/5");
    keys("c");
    for (const value of ["0", "2", "1.5", "9007199254740992"]) {
      keys("\x15", value, "\r");
      expect(screen()).toContain("Error:");
      expect(item.maxRuns).toBe(5);
    }
    keys("\x15", "\r");
    await Bun.sleep(0);
    expect(item.maxRuns).toBeUndefined();
    keys("c", "3", "\r");
    await Bun.sleep(0);
    expect(calls.at(-1)).toBe("remove:internal-1");
  });

  test("direct detail, mouse wheel and row clicks use internal ids in the filtered list", () => {
    const { view, screen, keys } = manager(
      [loop(), loop("2", { prompt: Array.from({ length: 40 }, (_, i) => `row-${i}`).join("\n") })],
      "internal-2",
    );
    const mouse = (event: Partial<TuiMouseEvent>): TuiMouseEvent => ({
      type: "click",
      button: "left",
      x: 4,
      y: 3,
      screenX: 4,
      screenY: 3,
      width: 80,
      height: 16,
      shift: false,
      alt: false,
      ctrl: false,
      ...event,
    });
    expect(screen()).toContain("#2 review task 2");
    view.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 4 }));
    expect(screen()).toContain("Prompt 5-");
    keys("\x1b");
    const y = view.render(80).findIndex((row) => row.includes("review task 1"));
    for (let i = 0; i < 2; i++) {
      view.handleMouse(mouse({ type: "press", y }));
      view.handleMouse(mouse({ y }));
    }
    expect(screen()).toContain("#1 review task 1");
  });
});
