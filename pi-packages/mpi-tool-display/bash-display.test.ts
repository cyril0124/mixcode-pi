// Contract tests for the collapsed bash call row: its label, status meta, and width behavior.
import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderBashCall, stopBashSpinner } from "./bash-display.js";
import { DEFAULT_TOOL_DISPLAY_RUNTIME_CONFIG } from "./config.js";
import { createToolDisplayRenderers } from "./index.js";
import { disposeAll, resetDisposed } from "./disposable.js";
import { BASH_CALL_OUTCOME_STATE_KEY, type BashCallOutcome } from "./types.js";

/** SGR codes for the theme colors these tests check, so a span can be located in the row. */
const SGR_CODES: Record<string, number> = {
  toolTitle: 1,
  dim: 2,
  accent: 3,
  muted: 8,
  warning: 5,
};

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as never;

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function renderLines(component: unknown, width: number): string[] {
  return (component as { render(width: number): string[] }).render(width).map(stripAnsi);
}

function renderCallRow(
  args: Record<string, unknown>,
  options: {
    width?: number;
    state?: Record<string, unknown>;
    expanded?: boolean;
  } = {},
): string[] {
  const { bash } = createToolDisplayRenderers(new Map(), () => ({
    ...DEFAULT_TOOL_DISPLAY_RUNTIME_CONFIG,
  }));
  return renderLines(
    bash.renderCall(args as never, theme, {
      state: options.state ?? {},
      expanded: options.expanded ?? false,
      executionStarted: true,
      isPartial: false,
    } as never),
    options.width ?? 200,
  );
}

function outcome(overrides: Partial<BashCallOutcome> = {}): BashCallOutcome {
  return { lineCount: 32, failed: false, timedOut: false, aborted: false, ...overrides };
}

test("the label is the description argument", () => {
  // The excerpt always follows the label, so the label ends where its two-space gap starts.
  const row = renderCallRow({
    description: "Find callers of the parser",
    command: '# Find callers of the parser\nrg -n "parser" src | head -30 && echo done',
  })[0]!;
  assert.match(row, /^bash Find callers of the parser {2}/);

  // The label is the description as written, whatever the command happens to contain.
  const commented = renderCallRow({
    description: "Count rows in the fixture",
    command: "# Count rows in the fixture\ncd /tmp && seq 1 40 | wc -l",
  })[0]!;
  assert.match(commented, /^bash Count rows in the fixture {2}/);

  // A description is whitespace-collapsed and loses escape sequences.
  const messy = renderCallRow({
    description: "  Build   the suite\u001b[31m  ",
    command: "bun run check",
  })[0]!;
  assert.match(messy, /^bash Build the suite {2}/);
});

test("the collapsed row shows a dim one-line excerpt of the command", () => {
  // A marker theme records which color each part asked for.
  const markerTheme = {
    fg: (color: string, text: string) => `${color}|${text}|`,
    bold: (text: string) => text,
  } as never;
  const { bash: hinted } = createToolDisplayRenderers();
  const rowFor = (
    renderer: typeof hinted,
    args: Record<string, unknown>,
    width: number,
    withOutcome = true,
  ): string =>
    renderLines(
      renderer.renderCall(args as never, markerTheme, {
        state: withOutcome ? { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() } : {},
        expanded: false,
        executionStarted: true,
        isPartial: false,
      } as never),
      width,
    ).join("\n");

  const row = rowFor(hinted, { description: "Build the suite", command: "bun run check" }, 120);
  assert.match(row, /accent\|Build the suite\| {2}dim\|bun run check\|/);
  assert.match(row, /muted\|ok · 32 lines · ctrl\+o\|/, "the status meta stays muted");

  // A multi-line command reaches the row as one line.
  const multiline = rowFor(
    hinted,
    { description: "List the rows", command: "seq 1 40\n\t| wc -l" },
    200,
  );
  assert.match(multiline, /dim\|seq 1 40 \| wc -l\|/);

  // Meta parts give up their columns before the label loses one.
  const narrow = rowFor(hinted, { description: "Build the suite", command: "bun run check" }, 40);
  assert.ok(!narrow.includes("dim|"), `the excerpt drops first: ${narrow}`);
  assert.match(narrow, /accent\|Build the suite\|/);
  assert.match(narrow, /muted\|ok · 32 lines\|/, `the meta sheds ctrl+o next: ${narrow}`);

  // A long command never squeezes the label below the width the label asks for.
  const longCommand = rowFor(
    hinted,
    {
      description: "Remove the worktree and verify the final state",
      command: `cd /repo && echo "=== worktree ===" && (cd .worktrees/${"x".repeat(80)} && git status)`,
    },
    170,
  );
  assert.match(
    longCommand,
    /accent\|Remove the worktree and verify the final state\| {2}dim\|cd \/repo/,
    `the label keeps its width beside a long command: ${longCommand}`,
  );

  // The label is never elided while a meta part still fits beside it, and the excerpt takes only
  // the columns the label and that meta leave over.
  const labelWidth = (row: string): number => row.match(/accent\|([^|]*)\|/)?.[1]?.length ?? 0;
  const shared = rowFor(hinted, { description: "Summarize rows", command: "seq 1 12" }, 60);
  assert.equal(labelWidth(shared), "Summarize rows".length, `the label keeps its width: ${shared}`);
  assert.ok(shared.includes("dim|seq 1 12|"), `a short excerpt is not elided: ${shared}`);

  // An elided part keeps the color of the part it belongs to, so the ellipsis stays inside the
  // color span instead of tearing it open.
  const sgrTheme = {
    fg: (color: string, text: string) => `\u001b[${SGR_CODES[color] ?? 0}m${text}\u001b[0m`,
    bold: (text: string) => text,
  } as never;
  const sgrRowFor = (args: Record<string, unknown>, width: number): string =>
    (
      hinted.renderCall(args as never, sgrTheme, {
        state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() },
        expanded: false,
        executionStarted: true,
        isPartial: false,
      } as never)
    ).render(width)[0]!;
  const elidedRow = sgrRowFor(
    { description: "Read the gate results", command: "tail -8 /tmp/logs/one.log two" },
    64,
  );
  const dimStart = elidedRow.indexOf(`\u001b[${SGR_CODES.dim}m`);
  const dimEnd = elidedRow.indexOf("\u001b[0m", dimStart);
  assert.ok(dimStart >= 0, `the excerpt is dim: ${JSON.stringify(elidedRow)}`);
  assert.ok(
    elidedRow.slice(dimStart, dimEnd).includes("…"),
    `the ellipsis stays inside the dim span: ${JSON.stringify(elidedRow)}`,
  );

  // The label elides only when no meta part can share the row with it.
  const elidedLabel = sgrRowFor(
    { description: "Read the complete gate results now", command: "tail -8 /tmp/logs/one.log two" },
    30,
  );
  const accentStart = elidedLabel.indexOf(`\u001b[${SGR_CODES.accent}m`);
  const accentEnd = elidedLabel.indexOf("\u001b[0m", accentStart);
  assert.ok(
    elidedLabel.slice(accentStart, accentEnd).includes("…"),
    `the ellipsis stays inside the label span: ${JSON.stringify(elidedLabel)}`,
  );
  assert.ok(
    !elidedLabel.includes(`\u001b[${SGR_CODES.muted}m`),
    `an elided label drops the meta: ${JSON.stringify(elidedLabel)}`,
  );

  // A description that repeats the command leaves no second copy on the row.
  const repeated = rowFor(hinted, { description: "bun run check", command: "bun run check" }, 120);
  assert.ok(!repeated.includes("dim|"), `the label already carries the command: ${repeated}`);

  // With every meta part dropped the row still fits the width it was given. The width check needs
  // the plain theme, because the marker theme's own markers would count as columns.
  const plainRowFor = (args: Record<string, unknown>, width: number): string =>
    renderLines(
      hinted.renderCall(args as never, theme, {
        state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() },
        expanded: false,
        executionStarted: true,
        isPartial: false,
      } as never),
      width,
    )[0]!;
  const failedRowFor = (args: Record<string, unknown>, width: number): string =>
    renderLines(
      hinted.renderCall(args as never, theme, {
        state: {
          [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ failed: true, exitCode: 2, lineCount: 3 }),
        },
        expanded: false,
        executionStarted: true,
        isPartial: false,
      } as never),
      width,
    )[0]!;
  for (const width of [20, 24, 27, 30, 34]) {
    const line = plainRowFor({ description: "Run the tests", command: "cargo test --all" }, width);
    assert.ok(
      visibleWidth(line) <= width,
      `width ${width} must hold the row, got ${visibleWidth(line)}: ${line}`,
    );
    // A failure carries the longest meta, so this is where the last meta tier drops out.
    const failedLine = failedRowFor({ description: "Run the tests", command: "cargo test" }, width);
    assert.ok(
      visibleWidth(failedLine) <= width,
      `width ${width} must hold the failed row, got ${visibleWidth(failedLine)}: ${failedLine}`,
    );
  }

  // A row whose label already falls back to the command text shows the command once.
  const bare = rowFor(hinted, { command: "bun run check" }, 120, false);
  assert.match(bare, /accent\|bun run check\|/);
  assert.ok(!bare.includes("dim|"), `the label carries the command: ${bare}`);
});

test("a call without a description falls back to its command text", () => {
  const row = renderCallRow({
    command: "# Find callers of the parser\nrg -n parser src | head -30",
  })[0]!;
  assert.match(row, /^bash # Find callers of the parser rg -n parser src \| head -30/);
});

test("a missing label renders as a placeholder instead of an empty row", () => {
  const lines = renderCallRow({});
  assert.equal(lines.length, 1);
  assert.match(lines[0]!.trim(), /^bash \.\.\.\s+ctrl\+o$/);
});

test("collapsed call row is exactly one line at every width", () => {
  const args = {
    description: "Count every row in the fixture files and print a summary",
    command:
      'cd /home/user/project && rg -n "parser" src pi-packages | head -30 ; echo "---" ; ls node_modules | wc -l',
  };
  for (const width of [200, 80, 40, 12, 7, 6, 5, 3, 1]) {
    const lines = renderCallRow(args, { width });
    assert.equal(lines.length, 1, `width ${width} must stay one row`);
    assert.ok(
      visibleWidth(lines[0]!) <= width,
      `width ${width} must hold the row, got ${visibleWidth(lines[0]!)}`,
    );
  }
  const narrow = renderCallRow(args, { width: 40 })[0]!;
  assert.ok(narrow.includes("bash"), "the tool word survives elision");
  assert.ok(!narrow.includes("head -30"), "narrow rows elide the label");
});

test("collapsed call row right-aligns status meta and reports outcomes", () => {
  const row = renderCallRow(
    { description: "Build the suite", command: "bun run check" },
    { width: 80, state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() } },
  )[0]!;
  assert.match(row, /^bash Build the suite {2}bun run check +ok · 32 lines · ctrl\+o$/);
  assert.equal(row.length, 80);
  assert.ok(row.endsWith("ctrl+o"), "meta is right-aligned to the row width");

  const failed = renderCallRow(
    { description: "Run the tests", command: "cargo test" },
    {
      width: 80,
      state: {
        [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ failed: true, exitCode: 2, lineCount: 3 }),
      },
    },
  )[0]!;
  assert.match(failed, /^bash Run the tests {2}cargo test\s+!! exit 2 · 3 lines · ctrl\+o$/);

  const timedOut = renderCallRow(
    { description: "Run the slow tests", command: "pytest -k slow" },
    {
      width: 80,
      state: {
        [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ failed: true, timedOut: true, lineCount: 0 }),
      },
    },
  )[0]!;
  assert.match(timedOut, /!! timed out · 0 lines · ctrl\+o$/);

  const silent = renderCallRow(
    { description: "Make the build directory", command: "mkdir -p /tmp/x" },
    { width: 80, state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ lineCount: 1 }) } },
  )[0]!;
  assert.match(
    silent,
    /^bash Make the build directory {2}mkdir -p \/tmp\/x\s+ok · 1 line · ctrl\+o$/,
  );
});

test("remaining status variants and the shell meta render on the row", () => {
  const failed = renderCallRow(
    { description: "Run the tests", command: "cargo test" },
    { width: 90, state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ failed: true }) } },
  )[0]!;
  assert.match(failed, /!! failed · 32 lines · ctrl\+o$/);

  const single = renderCallRow(
    { description: "Check the option", command: "ls", timeout: 0 },
    {
      width: 90,
      state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ failed: true, lineCount: 1 }) },
    },
  )[0]!;
  assert.match(single, /!! failed · 1 line · ctrl\+o$/, "a single line is not pluralized");

  const aborted = renderCallRow(
    { description: "Stream ticks", command: "sleep 30" },
    {
      width: 90,
      state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome({ failed: true, aborted: true }) },
    },
  )[0]!;
  assert.match(aborted, /!! aborted · 32 lines · ctrl\+o$/);

  const nonDefaultShell = renderCallRow(
    { description: "List files", command: "ls", shellPath: "/opt/zsh/bin/zsh" },
    { width: 90, state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() } },
  )[0]!;
  assert.match(nonDefaultShell, /ok · 32 lines · shell \/opt\/zsh\/bin\/zsh · ctrl\+o$/);

  const defaultShell = renderCallRow(
    { description: "List files", command: "ls", shellPath: "/bin/bash" },
    { width: 90, state: { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() } },
  )[0]!;
  assert.ok(!defaultShell.includes("shell"), "the default shell is not part of the row");
});

test("expanded call row keeps the full command instead of the label", () => {
  const command = "# Build the suite\nbun run check --all";
  const lines = renderCallRow({ description: "Build the suite", command }, { expanded: true });
  assert.ok(lines.length > 1);
  const joined = lines.join("\n");
  assert.ok(joined.includes("bun run check --all"));
  assert.ok(!joined.includes("ctrl+o"));
});

test("a reused call row follows streaming args, status and expansion", () => {
  const { bash } = createToolDisplayRenderers();
  const state: Record<string, unknown> = {};
  const context = (overrides: Record<string, unknown>) =>
    ({ state, executionStarted: true, isPartial: true, ...overrides }) as never;

  // First paint: args still streaming, so the label is a placeholder.
  let component = bash.renderCall({} as never, theme, context({}));
  assert.match(renderLines(component, 120)[0]!.trim(), /^⠋ bash \.\.\./);

  // The same component instance is reused once Pi has the args.
  const args = {
    description: "Find callers of the parser",
    command: "rg -n parser src | head -40",
  };
  component = bash.renderCall(
    args as never,
    theme,
    context({ lastComponent: component, isPartial: false }),
  );
  const finished = renderLines(component, 120)[0]!.trim();
  assert.match(finished, /^bash Find callers of the parser {2}.+ctrl\+o$/);

  // ctrl+o arrives on a later render of the same instance.
  component = bash.renderCall(
    args as never,
    theme,
    context({ lastComponent: component, isPartial: false, expanded: true }),
  );
  assert.ok(renderLines(component, 120).join("\n").includes("rg -n parser src"));
  disposeAll();
});

test("a finished row reports the duration the run measured", () => {
  const { bash } = createToolDisplayRenderers();
  const args = { description: "Build the suite", command: "bun run check" };
  const state: Record<string, unknown> = { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() };
  const context = (overrides: Record<string, unknown>) =>
    ({ state, executionStarted: true, isPartial: true, ...overrides }) as never;

  const running = bash.renderCall(args as never, theme, context({}));
  assert.match(renderLines(running, 120)[0]!.trim(), /~ 0s · ctrl\+o$/);

  const finished = bash.renderCall(
    args as never,
    theme,
    context({ lastComponent: running, isPartial: false }),
  );
  assert.match(renderLines(finished, 120)[0]!.trim(), /ok · 0s · 32 lines · ctrl\+o$/);
  disposeAll();
});

test("compactBashCallRow off restores the full command and the returned-lines row", () => {
  const { bash } = createToolDisplayRenderers(new Map(), () => ({
    ...DEFAULT_TOOL_DISPLAY_RUNTIME_CONFIG,
    compactBashCallRow: false,
  }));
  const args = { description: "Build the suite", command: "# run the checks\nbun run check" };
  const state: Record<string, unknown> = {};

  const callRow = renderLines(
    bash.renderCall(args as never, theme, {
      state,
      executionStarted: true,
      isPartial: false,
    } as never),
    120,
  );
  assert.equal(callRow.length, 2, "the full command wraps instead of collapsing to a label");
  assert.ok(callRow.join("\n").includes("# run the checks"));
  assert.ok(!callRow.join("\n").includes("ctrl+o"));

  const result = renderLines(
    bash.renderResult(
      {
        content: [
          { type: "text", text: Array.from({ length: 30 }, (_v, i) => `line-${i + 1}`).join("\n") },
        ],
      } as never,
      { expanded: false, isPartial: false } as never,
      theme,
      { state, args, isError: false } as never,
    ),
    200,
  );
  assert.equal(result.length, 1);
  assert.match(result[0]!.trim(), /^↳ 30 lines returned • Ctrl\+O to expand$/);

  const failed = renderLines(
    bash.renderResult(
      {
        content: [{ type: "text", text: "e1\ne2\ne3\ne4\ne5\n\ne6\n\nCommand exited with code 2" }],
      } as never,
      { expanded: false, isPartial: false } as never,
      theme,
      { state, args, isError: true } as never,
    ),
    200,
  );
  const failedText = failed.map((line) => line.trim()).join("\n");
  assert.match(failedText, /^↳ command failed$/m);
  assert.match(failedText, /e1/, "the non-compact failure keeps a head preview");
  assert.match(failedText, /Ctrl\+O to expand/);
});

test("compactBashCallRow toggles on later renders of the same row", () => {
  let compact = true;
  const { bash } = createToolDisplayRenderers(new Map(), () => ({
    ...DEFAULT_TOOL_DISPLAY_RUNTIME_CONFIG,
    compactBashCallRow: compact,
  }));
  const args = { description: "Build the suite", command: "bun run check" };
  const state: Record<string, unknown> = { [BASH_CALL_OUTCOME_STATE_KEY]: outcome() };
  const context = (overrides: Record<string, unknown>) =>
    ({ state, executionStarted: true, isPartial: false, ...overrides }) as never;

  const first = bash.renderCall(args as never, theme, context({}));
  assert.match(renderLines(first, 100)[0]!.trim(), /ok · 32 lines · ctrl\+o$/);

  compact = false;
  const toggled = bash.renderCall(args as never, theme, context({ lastComponent: first }));
  assert.equal(renderLines(toggled, 100)[0]!.trim(), "$ bun run check");
});

test("the collapsed command stops at the inspection limit even inside an escape sequence", () => {
  const command = `${"echo".padEnd(511)}\u001b[31moutside`;
  const row = renderCallRow({ command })[0]!;
  assert.match(row, /^bash echo {2}/);
  assert.doesNotMatch(row, /\u001b|outside/);
});

test("row rendering cost does not grow with the command length", () => {
  const { bash } = createToolDisplayRenderers();
  const render = (command: string): number => {
    const component = bash.renderCall({ command } as never, theme, {
      state: {},
      executionStarted: true,
      isPartial: false,
    } as never);
    const started = performance.now();
    for (let index = 0; index < 500; index++) {
      component.render(120);
    }
    return performance.now() - started;
  };
  const small = render("ls -la");
  const huge = render(`ls -la\n${"x".repeat(2_000_000)}`);
  assert.ok(huge < Math.max(small * 4 + 50, 250), `huge ${huge}ms vs small ${small}ms`);
});

test("stopBashSpinner clears an active spinner timer even without a final non-partial render", () => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers = new Map<number, () => void>();
  let nextId = 1;
  globalThis.setInterval = ((fn: () => void) => {
    const id = nextId++;
    timers.set(id, fn);
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => {
    timers.delete(id as number);
  }) as typeof clearInterval;

  try {
    resetDisposed();
    renderBashCall(
      { description: "Wait", command: "sleep 10" },
      theme,
      {
        toolCallId: "bash-spinner-stop",
        executionStarted: true,
        isPartial: true,
        invalidate: () => {},
      },
      true,
    );
    assert.equal(timers.size, 1);

    stopBashSpinner("bash-spinner-stop");
    assert.equal(timers.size, 0);
  } finally {
    stopBashSpinner("bash-spinner-stop");
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});
