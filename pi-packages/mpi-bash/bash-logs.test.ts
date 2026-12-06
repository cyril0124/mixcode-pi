import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { BashLogs } from "./bash-logs.js";
import type { DetachedStart } from "./exec.js";
import type { FinishedRun } from "./widget.js";

function mouse(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 2,
    y: 1,
    screenX: 2,
    screenY: 1,
    width: 80,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

const theme = { fg: (_color: string, value: string) => value };

function writeLog(name: string, text: string): string {
  const logPath = path.join(os.tmpdir(), name);
  fs.writeFileSync(logPath, text);
  return logPath;
}

function running(id: number, command: string, logPath: string): DetachedStart {
  return { id, command, startedAt: Date.now() - 5_000, logPath };
}

function finished(id: number, command: string, logPath: string): FinishedRun {
  const startedAt = Date.now() - 8_000;
  return {
    id,
    command,
    startedAt,
    logPath,
    exitCode: 1,
    timedOut: false,
    endedAt: startedAt + 3_000,
    logPending: false,
  };
}

function overlay(
  runs: Array<DetachedStart | FinishedRun>,
  options: {
    initialSelectedId?: number;
    initialText?: string;
    kill?: (run: DetachedStart | FinishedRun) => void;
    terminalRows?: number;
  } = {},
) {
  let closed = false;
  const view = new BashLogs({
    theme,
    list: () => runs,
    requestRender: () => {},
    done: () => {
      closed = true;
    },
    openExternal: () => {},
    kill: options.kill ?? (() => {}),
    initialSelectedId: options.initialSelectedId,
    initialText: options.initialText,
    followMs: 0,
    terminalRows: () => options.terminalRows ?? 40,
  });
  return {
    view,
    isClosed: () => closed,
    screen: () => view.render(80).join("\n"),
    lines: () => view.render(80),
  };
}

test("an exited job stays read-only while its log finishes streaming", async () => {
  const logPath = writeLog(`mpi-bash-overlay-${process.pid}-flush.log`, "first\n");
  const run = { ...finished(31, "flushing-job", logPath), logPending: true };
  let kills = 0;
  const view = new BashLogs({
    theme,
    list: () => [run],
    requestRender: () => {},
    done: () => {},
    openExternal: () => {},
    kill: () => {
      kills++;
    },
    initialText: "first\n",
    followMs: 20,
  });
  const screen = () => view.render(80).join("\n");
  try {
    view.handleInput("x");
    view.handleInput("y");
    assert.equal(kills, 0);
    assert.doesNotMatch(screen(), /x kill/);
    fs.appendFileSync(logPath, "still flushing\n");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.match(screen(), /still flushing/);
    fs.appendFileSync(logPath, "final output\n");
    run.logPending = false;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.match(screen(), /final output/);
    fs.appendFileSync(logPath, "after completion\n");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.doesNotMatch(screen(), /after completion/);
  } finally {
    view.close();
    fs.rmSync(logPath, { force: true });
  }
});

test("the overlay shows the job list and the selected log together", () => {
  const logPath = writeLog(`mpi-bash-overlay-${process.pid}-a.log`, "early\nlate\n");
  try {
    const { screen } = overlay([running(11, 'printf "early"', logPath)], {
      initialText: "early\nlate\n",
    });
    const text = screen();
    assert.match(text, /1\/1 running ── Bash logs/);
    assert.match(text, /> ● running/);
    assert.match(text, /printf "early"/);
    assert.match(text, /#11/);
    assert.match(text, /early/);
    assert.match(text, /late/);
    assert.match(text, /j\/k move/);
    assert.match(text, /J\/K scroll/);
    assert.match(text, /x kill/);
    // 40-row terminal → 0.6*40 - 6 chrome - 1 list = 17 preview + 7 chrome = 24.
    assert.equal(text.split("\n").length, 24);
  } finally {
    fs.rmSync(logPath, { force: true });
  }
});

test("preview height is 60% of the terminal minus chrome", () => {
  const logPath = writeLog(`mpi-bash-overlay-${process.pid}-ratio.log`, "line\n");
  try {
    const short = overlay([running(1, "cmd", logPath)], {
      initialText: "line\n",
      terminalRows: 24,
    }).lines().length;
    const tall = overlay([running(1, "cmd", logPath)], {
      initialText: "line\n",
      terminalRows: 48,
    }).lines().length;
    // 24*0.6 - 6 - 1 = 7 → floor 8 preview + 7 chrome = 15
    // 48*0.6 - 6 - 1 = 21 preview + 7 chrome = 28
    assert.equal(short, 15);
    assert.equal(tall, 28);
  } finally {
    fs.rmSync(logPath, { force: true });
  }
});

test("j and k change jobs; J and K scroll the log", async () => {
  const firstPath = writeLog(
    `mpi-bash-overlay-${process.pid}-j.log`,
    Array.from({ length: 40 }, (_, index) => `alpha ${index + 1}`).join("\n"),
  );
  const secondPath = writeLog(`mpi-bash-overlay-${process.pid}-k.log`, "beta only\n");
  try {
    const { view, screen } = overlay(
      [running(1, "alpha-job", firstPath), running(2, "beta-job", secondPath)],
      { initialText: fs.readFileSync(firstPath, "utf8") },
    );

    const before = screen();
    assert.match(before, /> ● running.*alpha-job/);
    assert.match(before, / {2}● running.*beta-job/);
    assert.match(before, /alpha 40/);

    view.handleInput("j");
    await view.pending();
    const second = screen();
    assert.match(second, / {2}● running.*alpha-job/);
    assert.match(second, /> ● running.*beta-job/);
    assert.match(second, /beta only/);
    assert.doesNotMatch(second, /alpha 40/);

    view.handleInput("k");
    await view.pending();
    assert.match(screen(), /> ● running.*alpha-job/);
    assert.match(screen(), /alpha 40/);

    view.handleInput("g");
    assert.match(screen(), /alpha 1\b/);
    view.handleInput("J");
    assert.match(screen(), /alpha 2\b/);
    view.handleInput("K");
    assert.match(screen(), /alpha 1\b/);
    assert.match(screen(), /> ● running.*alpha-job/, "J/K must not change the selected job");
  } finally {
    fs.rmSync(firstPath, { force: true });
    fs.rmSync(secondPath, { force: true });
  }
});

test("x kill confirmation swallows j instead of changing jobs", () => {
  const firstPath = writeLog(`mpi-bash-overlay-${process.pid}-x1.log`, "one\n");
  const secondPath = writeLog(`mpi-bash-overlay-${process.pid}-x2.log`, "two\n");
  const killed: number[] = [];
  try {
    const { view, screen } = overlay(
      [running(21, "one-job", firstPath), running(22, "two-job", secondPath)],
      {
        initialText: "one\n",
        kill: (run) => killed.push(run.id),
      },
    );
    view.handleInput("x");
    assert.match(screen(), /kill job #21/);
    view.handleInput("j");
    assert.deepEqual(killed, []);
    assert.match(screen(), /> ● running.*one-job/, "a cancelled x must not move the list");
    assert.doesNotMatch(screen(), /kill job/);
    view.handleInput("x");
    view.handleInput("y");
    assert.deepEqual(killed, [21]);
  } finally {
    fs.rmSync(firstPath, { force: true });
    fs.rmSync(secondPath, { force: true });
  }
});

test("q closes the overlay", () => {
  const logPath = writeLog(`mpi-bash-overlay-${process.pid}-q.log`, "bye\n");
  try {
    const { view, isClosed } = overlay([finished(9, "done-job", logPath)], {
      initialText: "bye\n",
    });
    assert.equal(isClosed(), false);
    view.handleInput("q");
    assert.equal(isClosed(), true);
  } finally {
    fs.rmSync(logPath, { force: true });
  }
});

test("initialSelectedId selects a deep job and mouse clicks switch jobs or scroll logs", async () => {
  const paths = Array.from({ length: 8 }, (_, index) =>
    writeLog(
      `mpi-bash-overlay-${process.pid}-sel-${index}.log`,
      Array.from({ length: 30 }, (_, line) => `job-${index + 1} line ${line + 1}`).join("\n"),
    ),
  );
  const runs = paths.map((logPath, index) => running(100 + index, `cmd-${index + 1}`, logPath));
  try {
    // 8th job is past LIST_MAX (6), so listOffset must scroll to reveal it.
    const { view, screen } = overlay(runs, {
      initialSelectedId: 107,
      initialText: fs.readFileSync(paths[7]!, "utf8"),
    });
    const initial = screen();
    assert.match(initial, /> ● running.*#107.*cmd-8/);
    assert.match(initial, /job-8 line 30/);

    // Row 1 holds job #102 because listOffset shifted by 2.
    assert.deepEqual(view.handleMouse(mouse({ type: "press", y: 1 })), {
      handled: true,
      render: false,
    });
    assert.deepEqual(view.handleMouse(mouse({ type: "click", y: 1 })), { handled: true });
    await view.pending();
    const afterClick = screen();
    assert.match(afterClick, /> ● running.*#102.*cmd-3/);
    assert.match(afterClick, /job-3 line 30/);

    // Wheel up over the preview area (row 1..6 list, row 7 divider, row 8+ preview).
    assert.deepEqual(
      view.handleMouse(mouse({ type: "wheel", button: "none", y: 10, wheelDelta: -5 })),
      { handled: true },
    );
    const afterWheel = screen();
    assert.doesNotMatch(afterWheel, /job-3 line 30/);
    assert.match(afterWheel, /job-3 line 25/);

    // While confirming kill, mouse clicks on list rows are ignored.
    view.handleInput("x");
    assert.equal(view.handleMouse(mouse({ type: "click", y: 2 })), undefined);
    assert.match(screen(), /> ● running.*#102.*cmd-3/);
  } finally {
    for (const logPath of paths) fs.rmSync(logPath, { force: true });
  }
});
