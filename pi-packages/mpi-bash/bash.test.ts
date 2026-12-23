import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { type Component, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import bashExtension from "./index.js";
import {
  BASH_BLOCKING_EXECUTION_POLICY,
  BASH_EXECUTION_POLICY,
  createDetachingBashOperations,
  DEFAULT_IDLE_TIMEOUT_SECONDS,
  type DetachedRun,
  type DetachedStart,
  formatBashExecutionPolicy,
  formatCompletionNotice,
  pruneOldLogs,
  resolveForegroundSeconds,
  resolveIdleTimeoutSeconds,
  stripCommandPrelude,
} from "./exec.js";
import { readLogForView, renderBackgroundWidget, renderCompletionMessage } from "./widget.js";

/** The shape of pi's bash tool that these tests drive. */
type BashTool = {
  name: string;
  execute: (
    id: string,
    args: { command: string; timeout?: number },
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }> }>;
};

function collector() {
  const chunks: Buffer[] = [];
  return {
    onData: (data: Buffer) => {
      chunks.push(data);
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function operations(
  foregroundSeconds: number,
  onDetachedExit: (run: DetachedRun) => void = () => {},
) {
  return createDetachingBashOperations({
    shellPath: undefined,
    foregroundSeconds,
    onDetachedExit,
  });
}

function detachNotice(text: string): string {
  return text.slice(text.indexOf("[mpi-bash]"));
}

test("/bash-jobs lists this session's runs and opens the selected log", async () => {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const commands: Record<string, (args: string, ctx: unknown) => Promise<void>> = {};
  const notices: string[] = [];
  /** Completion notices the extension appends when a background run ends. */
  const exits: string[] = [];
  const opened: Array<{ overlay: boolean; lines: string[] }> = [];
  const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  let bash: BashTool | undefined;

  type Overlay = { render(width: number): string[]; handleInput?(data: string): void };
  const ui = {
    setWidget: () => {},
    notify: (message: string) => notices.push(message),
    // Mirrors pi's ExtensionUIContext.custom: build the component, render it,
    // then let it close itself the way a user would.
    custom: async (
      factory: (
        tui: unknown,
        theme: unknown,
        keybindings: unknown,
        done: (value: unknown) => void,
      ) => Overlay,
      options?: { overlay?: boolean },
    ) => {
      const tui = { requestRender: () => {}, terminal: { rows: 30, columns: 100 } };
      let closed = false;
      const component = factory(tui, plainTheme, {}, () => {
        closed = true;
      });
      opened.push({ overlay: options?.overlay === true, lines: component.render(80) });
      component.handleInput?.("q");
      assert.equal(closed, true, "the log overlay must close on q");
      return undefined;
    },
  };

  const previousWindow = process.env.MPI_BASH_FOREGROUND_SECONDS;
  process.env.MPI_BASH_FOREGROUND_SECONDS = "0.3";
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: (
        name: string,
        options: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) => {
        commands[name] = options.handler;
      },
      registerTool: (tool: BashTool) => {
        bash = tool;
      },
      registerMessageRenderer: () => {},
      sendMessage: (message: { content: string }) => exits.push(message.content),
    } as never);

    const bashLogs = commands["bash-jobs"];
    assert.ok(bashLogs, "the extension must register /bash-jobs");

    // Nothing has run yet: the command must say so instead of opening an overlay.
    await bashLogs("", { ui });
    assert.equal(opened.length, 0, "an empty history must not open the overlay");
    assert.match(notices[0] ?? "", /No command has been sent to the background/);

    await handlers.session_start?.[0]?.({}, { cwd: process.cwd(), ui });
    const started = await bash?.execute("call-1", {
      command: 'printf "early\\n"; sleep 1; printf "late\\n"',
      timeout: 30,
    });
    // The detach notice is the only place with the absolute path: the pager
    // header shows the file name alone.
    const logPath = /(\/\S*mpi-bash-[\w-]+\.log)/.exec(started?.content[0]?.text ?? "")?.[1];
    assert.ok(logPath, `the detach notice must name the log: ${started?.content[0]?.text}`);

    // While it runs, the overlay lists it and shows a log preview.
    await bashLogs("", { ui });
    assert.equal(opened[0]?.overlay, true);
    const running = (opened[0]?.lines ?? []).join("\n");
    assert.match(running, /> ● running.+printf "early/);
    assert.match(running, /early/);
    assert.match(running, /j\/k move/);
    assert.match(running, /q close/);

    await waitFor(() => exits[0]);

    // A finished run stays reachable, labelled with its exit code.
    await bashLogs("", { ui });
    const finished = (opened[1]?.lines ?? []).join("\n");
    assert.match(finished, /> ✓ exit 0.+printf "early/);
    // The log carries both halves; the transcript stopped at the detach point.
    assert.match(finished, /early/);
    assert.match(finished, /late/);
    assert.equal(
      fs.readFileSync(logPath, "utf8"),
      '# Command: printf "early\\n"; sleep 1; printf "late\\n"\n# ---\nearly\nlate\n',
    );
    fs.rmSync(logPath, { force: true });
  } finally {
    await handlers.session_shutdown?.[0]?.({}, {});
    if (previousWindow === undefined) delete process.env.MPI_BASH_FOREGROUND_SECONDS;
    else process.env.MPI_BASH_FOREGROUND_SECONDS = previousWindow;
  }
});

test("the log viewer caps what it reads and says how much it skipped", async () => {
  const logPath = path.join(os.tmpdir(), `mpi-bash-view-${process.pid}.log`);
  fs.writeFileSync(logPath, `${"a".repeat(500)}TAIL`);
  try {
    assert.equal(await readLogForView(logPath), `${"a".repeat(500)}TAIL`);

    const capped = await readLogForView(logPath, 100);
    assert.match(capped, /^\[mpi-bash\] Showing the last 100 of 504 bytes\./);
    assert.ok(capped.endsWith("TAIL"), "the cap must keep the end of the log, not the start");

    await assert.rejects(readLogForView(`${logPath}.missing`), /ENOENT/);
  } finally {
    fs.rmSync(logPath, { force: true });
  }
});

test("the pager follows a live log and leaves a finished one alone", async () => {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const commands: Record<string, (args: string, ctx: unknown) => Promise<void>> = {};
  const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const tui = { requestRender: () => {}, terminal: { rows: 30, columns: 100 } };
  let bash: BashTool | undefined;
  /** The pager currently on screen; the fake overlay keeps it open. */
  let pager: { render(width: number): string[] } | undefined;

  const exits: string[] = [];
  const ui = {
    setWidget: () => {},
    notify: () => {},
    select: async (_title: string, options: string[]) => options[0],
    custom: async (
      factory: (
        tui: unknown,
        theme: unknown,
        keybindings: unknown,
        done: (value: unknown) => void,
      ) => { render(width: number): string[] },
    ) => {
      // Stays open, as it does for a reader watching a command run.
      pager = factory(tui, plainTheme, {}, () => {});
      return new Promise<void>(() => {});
    },
  };
  const screen = () => (pager?.render(80) ?? []).join("\n");

  const previousWindow = process.env.MPI_BASH_FOREGROUND_SECONDS;
  process.env.MPI_BASH_FOREGROUND_SECONDS = "0.3";
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: (
        name: string,
        options: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) => {
        commands[name] = options.handler;
      },
      registerTool: (tool: BashTool) => {
        bash = tool;
      },
      registerMessageRenderer: () => {},
      sendMessage: (message: { content: string }) => exits.push(message.content),
    } as never);
    await handlers.session_start?.[0]?.({}, { cwd: process.cwd(), ui });

    const started = await bash?.execute("call-1", {
      command: 'printf "alpha\\n"; sleep 2; printf "beta\\n"',
      timeout: 30,
    });
    const logPath = /(\/\S*mpi-bash-[\w-]+\.log)/.exec(started?.content[0]?.text ?? "")?.[1];
    assert.ok(logPath, `the detach notice must name the log: ${started?.content[0]?.text}`);

    void commands["bash-jobs"]?.("", { ui });
    await waitFor(() =>
      screen().includes("alpha\n") || screen().includes("3  alpha") ? true : undefined,
    );
    assert.doesNotMatch(screen(), /\b[34] {2}beta/, "the command has not printed it yet");

    // The command keeps writing; the pager must pick it up on its own.
    await waitFor(() => (screen().includes("beta") ? true : undefined));

    // Wait until the command finishes and reports exit before opening the finished log.
    pager = undefined;
    await waitFor(() => (exits.length > 0 ? true : undefined));
    void commands["bash-jobs"]?.("", { ui });
    await waitFor(() => (screen().includes("beta") ? true : undefined));
    fs.appendFileSync(logPath, "appended after the run ended\n");
    // Twice the pager's one-second refresh: long enough for a re-read to land.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.doesNotMatch(screen(), /appended after the run ended/);

    fs.rmSync(logPath, { force: true });
  } finally {
    await handlers.session_shutdown?.[0]?.({}, {});
    if (previousWindow === undefined) delete process.env.MPI_BASH_FOREGROUND_SECONDS;
    else process.env.MPI_BASH_FOREGROUND_SECONDS = previousWindow;
  }
});

function backgroundLogsForPid(pid: string): string[] {
  const prefix = `mpi-bash-${pid}-`;
  return fs
    .readdirSync(os.tmpdir())
    .filter((file) => file.startsWith(prefix) && file.endsWith(".log"));
}

/** Poll until `read` returns a value, or fail after 5s. */
async function waitFor<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for the detached completion notice");
}

test("bash policy states the timeout and detach contract", () => {
  assert.match(BASH_EXECUTION_POLICY, /no default timeout/);
  assert.match(
    BASH_EXECUTION_POLICY,
    /explicit timeout covers foreground and background execution/,
  );
  assert.match(BASH_EXECUTION_POLICY, /moved to the background instead of being killed/);
  assert.match(BASH_EXECUTION_POLICY, /exit code is delivered to you automatically/);
  assert.match(BASH_BLOCKING_EXECUTION_POLICY, /no default timeout/);
  assert.match(BASH_BLOCKING_EXECUTION_POLICY, /explicit timeout/);
});

test("bash extension does not inject a default timeout on tool calls", async () => {
  type BashToolCall = {
    type: "tool_call";
    toolName: "bash";
    toolCallId: string;
    input: { command: string; timeout?: number };
  };
  const handlers: Record<string, Array<(event: BashToolCall) => void>> = {};
  bashExtension({
    on: (event: string, handler: (event: BashToolCall) => void) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
    },
    registerCommand: () => {},
    registerMessageRenderer: () => {},
  } as never);

  const event: BashToolCall = {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "1",
    input: { command: "pwd" },
  };
  for (const handler of handlers.tool_call ?? []) await handler(event);
  assert.equal(event.input.timeout, undefined);

  const explicit: BashToolCall = {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "2",
    input: { command: "pwd", timeout: 12 },
  };
  for (const handler of handlers.tool_call ?? []) await handler(explicit);
  assert.equal(explicit.input.timeout, 12);
});

test("foreground window rejects a malformed value instead of defaulting", () => {
  assert.equal(resolveForegroundSeconds({}), 30);
  assert.equal(resolveForegroundSeconds({ MPI_BASH_FOREGROUND_SECONDS: "0" }), 0);
  assert.throws(
    () => resolveForegroundSeconds({ MPI_BASH_FOREGROUND_SECONDS: "soon" }),
    /MPI_BASH_FOREGROUND_SECONDS/,
  );
});

test("idle timeout rejects malformed, negative, or out-of-range values", () => {
  assert.equal(resolveIdleTimeoutSeconds({}), DEFAULT_IDLE_TIMEOUT_SECONDS);
  assert.equal(resolveIdleTimeoutSeconds({ MPI_BASH_IDLE_TIMEOUT_SECONDS: "0" }), 0);
  assert.equal(resolveIdleTimeoutSeconds({ MPI_BASH_IDLE_TIMEOUT_SECONDS: "600" }), 600);
  for (const invalid of ["-1", "never", "3000000"]) {
    assert.throws(
      () => resolveIdleTimeoutSeconds({ MPI_BASH_IDLE_TIMEOUT_SECONDS: invalid }),
      /MPI_BASH_IDLE_TIMEOUT_SECONDS/,
    );
  }
});

test("the widget spends one line per run at any width", () => {
  const now = 100_000;
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Parameters<typeof renderBackgroundWidget>[1];
  const runs = [
    {
      id: 1,
      command: `printf "${"x".repeat(200)}"`,
      startedAt: now - 5_000,
      logPath: "/tmp/a.log",
    },
    { id: 2, command: "bun run check", startedAt: now - 72_000, logPath: "/tmp/b.log" },
  ];

  assert.deepEqual(renderBackgroundWidget([], theme, 60, now), []);

  // The widget sits above the editor, where a wrapped row would silently double
  // its height and push the transcript up.
  for (const width of [30, 40, 80, 200]) {
    const lines = renderBackgroundWidget(runs, theme, width, now);
    assert.equal(lines.length, runs.length + 1, `width ${width} wrapped: ${JSON.stringify(lines)}`);
    assert.ok(
      lines.every((line) => visibleWidth(line) <= width),
      `width ${width} overflowed: ${JSON.stringify(lines)}`,
    );
  }

  const [header] = renderBackgroundWidget(runs, theme, 80, now);
  const [, first, second] = renderBackgroundWidget(runs, theme, 40, now);
  assert.match(header ?? "", /○ Jobs · 2 running · click or \/bash-jobs to inspect/);
  assert.match(first ?? "", /├ ⠋ 1m12s bun run check/);
  assert.match(first ?? "", /#2/);
  assert.match(second ?? "", /└ ⠹ 5s printf "x+/);
  assert.match(second ?? "", /#1/);
});

test("the chat line is a status row plus a short tail", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Parameters<typeof renderCompletionMessage>[1];

  const ok = renderCompletionMessage(
    {
      command: 'sleep 1; printf "late\\n"',
      exitCode: 0,
      timedOut: false,
      tail: "late\n",
      lineCount: 1,
      elapsedMs: 12_000,
      logPath: "/tmp/x.log",
    },
    theme,
    80,
  );
  assert.match(ok.join("\n"), /Background job finished/);
  assert.match(ok.join("\n"), /✓/);
  assert.match(ok.join("\n"), /12s/);
  assert.match(ok.join("\n"), /printf[\s\S]*─[\s\S]*1 │ late/);
  assert.doesNotMatch(ok.join("\n"), /…/);
  assert.doesNotMatch(ok.join("\n"), /extension bash-detached-exit|Complete output|\[mpi-bash\]/);

  const fail = renderCompletionMessage(
    {
      command: "make -j8",
      exitCode: 2,
      timedOut: false,
      tail: "*** [main] Error 1\n",
      lineCount: 1,
      elapsedMs: 3_000,
      logPath: "/tmp/x.log",
    },
    theme,
    80,
  );
  assert.match(fail.join("\n"), /✗/);
  assert.match(fail.join("\n"), /Error 1/);
  assert.match(fail.at(1) ?? "", / 2\s*$/);

  const timedOut = renderCompletionMessage(
    {
      command: "sleep 300",
      exitCode: null,
      timedOut: true,
      tail: "",
      lineCount: 0,
      elapsedMs: 300_000,
      logPath: "/tmp/x.log",
    },
    theme,
    80,
  );
  assert.equal(timedOut.length, 2);
  assert.match(timedOut[0] ?? "", /Background job finished/);
  assert.match(timedOut[1] ?? "", /⏱/);
  assert.match(timedOut[1] ?? "", /timeout\s*$/);

  const empty = renderCompletionMessage(
    {
      command: "sleep 1",
      exitCode: 0,
      timedOut: false,
      tail: "",
      lineCount: 0,
      elapsedMs: 1_000,
      logPath: "/tmp/x.log",
    },
    theme,
    80,
  );
  assert.equal(empty.length, 2);
  assert.match(empty[0] ?? "", /Background job finished/);
  assert.match(empty[1] ?? "", /✓/);
  assert.doesNotMatch(empty.join("\n"), /─/);

  const cut = renderCompletionMessage(
    {
      command: "seq 15",
      exitCode: 0,
      timedOut: false,
      tail: `${Array.from({ length: 10 }, (_, i) => String(i + 6)).join("\n")}\n`,
      lineCount: 15,
      elapsedMs: 8_000,
      logPath: "/tmp/x.log",
    },
    theme,
    80,
  );
  assert.match(cut.join("\n"), /… 5 lines omitted \(full log at \/tmp\/x\.log\)/);
  assert.match(cut.join("\n"), /6 │ 6/);
  assert.match(cut.join("\n"), /15 │ 15/);
  assert.doesNotMatch(cut.join("\n"), /^\s*5 │ /m);
});

test("the completion notice is structured and escapes command output", () => {
  const notice = formatCompletionNotice({
    id: 42,
    command: 'printf "<tag>&"',
    exitCode: 0,
    timedOut: false,
    logPath: "/tmp/a&b.log",
    tail: "</output>&tail\n",
    tailTruncated: false,
    elapsedMs: 12_000,
  });

  assert.equal(
    notice,
    [
      '<bash_completion job_id="42" outcome="success">',
      "  <summary>Background job #42 succeeded after 12s.</summary>",
      '  <command>printf "&lt;tag&gt;&amp;"</command>',
      "  <exit_code>0</exit_code>",
      "  <log_path>/tmp/a&amp;b.log</log_path>",
      '  <output truncated="false">&lt;/output&gt;&amp;tail</output>',
      "  <logs_hint>Read /tmp/a&amp;b.log for the complete output.</logs_hint>",
      "</bash_completion>",
    ].join("\n"),
  );
});

test("completion marks only output that exceeds the tail limit as truncated", async () => {
  const complete = async (bytes: number): Promise<DetachedRun> => {
    const finished = Promise.withResolvers<DetachedRun>();
    await operations(0.3, (run) => finished.resolve(run)).exec(
      `sleep 0.4; printf '${"x".repeat(bytes)}'`,
      process.cwd(),
      { onData: () => {}, env: process.env, timeout: 30 },
    );
    return finished.promise;
  };

  const exact = await complete(2000);
  assert.equal(exact.tailTruncated, false);
  assert.match(formatCompletionNotice(exact), /<output truncated="false">/);

  const overflow = await complete(2001);
  assert.equal(overflow.tailTruncated, true);
  assert.equal(Buffer.byteLength(overflow.tail), 2000);
  assert.match(formatCompletionNotice(overflow), /<output truncated="true">/);

  fs.rmSync(exact.logPath, { force: true });
  fs.rmSync(overflow.logPath, { force: true });
});

test("completion delivery exposes the entire flushed background log", async () => {
  const bytes = 32 * 1024 * 1024;
  const command = `sleep 0.4; node -e 'process.stdout.write(Buffer.alloc(${bytes}, 120)); process.stdout.write("\\nLOG-END\\n")'`;
  const completed = Promise.withResolvers<{ run: DetachedRun; snapshot: Buffer }>();
  await operations(0.1, (run) => {
    // Snapshot at onDetachedExit, after the log stream has flushed.
    completed.resolve({ run, snapshot: fs.readFileSync(run.logPath) });
  }).exec(command, process.cwd(), { onData: () => {}, env: process.env, timeout: 30 });
  const { run, snapshot } = await completed.promise;
  try {
    const header = `# Command: ${command}\n# ---\n`;
    assert.equal(run.exitCode, 0);
    assert.equal(snapshot.length, Buffer.byteLength(header) + bytes + 9);
    assert.equal(snapshot.subarray(-9).toString("utf8"), "\nLOG-END\n");
  } finally {
    fs.rmSync(run.logPath, { force: true });
  }
});

test("an asynchronous log open failure is reported with the command result", async () => {
  const completed = Promise.withResolvers<DetachedRun>();
  let logPath = "";
  await createDetachingBashOperations({
    shellPath: undefined,
    foregroundSeconds: 0.05,
    onDetached: (run) => {
      logPath = run.logPath;
      // Replace the path before the stream's asynchronous open to trigger EISDIR.
      fs.rmSync(logPath);
      fs.mkdirSync(logPath);
    },
    onDetachedExit: (run) => completed.resolve(run),
  }).exec("sleep 0.3; printf 'payload\\n'", process.cwd(), {
    onData: () => {},
    env: process.env,
    timeout: 10,
  });
  try {
    const run = await completed.promise;
    assert.equal(run.exitCode, 0);
    assert.match(run.logError ?? "", /EISDIR/);
    assert.match(formatCompletionNotice(run), /<log_error>/);
    assert.match(run.tail, /payload/);
  } finally {
    fs.rmSync(logPath, { recursive: true, force: true });
  }
});

test("a command finishing inside the window streams output and reports its exit code", async () => {
  const output = collector();
  const result = await operations(30).exec('printf "hi\\n"; exit 3', process.cwd(), {
    onData: output.onData,
    env: process.env,
  });
  assert.equal(result.exitCode, 3);
  assert.equal(output.text(), "hi\n");
});

test("a command outliving the window detaches, then reports its exit code out of band", async () => {
  const output = collector();
  const finished = Promise.withResolvers<DetachedRun>();
  const started = Date.now();
  const result = await operations(0.3, (run) => finished.resolve(run)).exec(
    'printf "before\\n"; sleep 1; printf "after\\n"',
    process.cwd(),
    { onData: output.onData, env: process.env, timeout: 30 },
  );

  assert.equal(result.exitCode, 0);
  assert.ok(
    Date.now() - started < 900,
    "the tool call must return at the window, not at command end",
  );
  assert.match(output.text(), /^before\n/);
  assert.match(output.text(), /detached to the background \(pid \d+\)/);
  // The command's shell is a process-group leader, so the advertised stop
  // command must target the group or the inner command survives.
  assert.match(detachNotice(output.text()), /stop it with `kill -- -\d+`/);

  const run = await finished.promise;
  assert.equal(run.exitCode, 0);
  assert.equal(run.timedOut, false);
  // Output produced after detaching is kept for the notice and on disk.
  assert.match(run.tail, /^after$/m);
  assert.doesNotMatch(output.text(), /^after$/m);
  // The log is the one place the whole command can be read: the tool result
  // stops at detach, so the log must also carry what was already streamed.
  assert.equal(
    fs.readFileSync(run.logPath, "utf8"),
    '# Command: printf "before\\n"; sleep 1; printf "after\\n"\n# ---\nbefore\nafter\n',
  );
  fs.rmSync(run.logPath, { force: true });
});

test("a marked prelude stays out of every reported command", async () => {
  const prelude =
    "# mpi-prelude-start mpi-command-router\n" +
    'export MPI_COMMAND_ROUTER_BASE_PATH="$PATH"\n' +
    "export PATH='/wrappers':\"$PATH\"\n" +
    "# mpi-prelude-end\n";
  const output = collector();
  const finished = Promise.withResolvers<DetachedRun>();
  const detached = Promise.withResolvers<DetachedStart>();
  const ops = createDetachingBashOperations({
    shellPath: undefined,
    foregroundSeconds: 0.3,
    onDetached: (start) => detached.resolve(start),
    onDetachedExit: (run) => finished.resolve(run),
  });
  await ops.exec(`${prelude}printf "x\\n"; sleep 1`, process.cwd(), {
    onData: output.onData,
    env: process.env,
  });

  const start = await detached.promise;
  const run = await finished.promise;
  // The widget, the job list, and every notice read these, and the log header
  // is what a reader of the file sees.
  assert.equal(start.command, 'printf "x\\n"; sleep 1');
  assert.equal(run.command, start.command);
  assert.equal(
    fs.readFileSync(run.logPath, "utf8"),
    '# Command: printf "x\\n"; sleep 1\n# ---\nx\n',
  );
  assert.match(formatCompletionNotice(run), /<command>printf "x\\n"; sleep 1<\/command>/);
  fs.rmSync(run.logPath, { force: true });
});

test("only a terminated leading prelude is dropped from the reported command", () => {
  const prelude = "# mpi-prelude-start mpi-command-router\nexport PATH=x\n# mpi-prelude-end\n";
  assert.equal(stripCommandPrelude(`${prelude}sleep 1`), "sleep 1");
  // Pi prepends its shell prefix ahead of the prelude.
  assert.equal(
    stripCommandPrelude(`source ~/.profile\n${prelude}sleep 1`, "source ~/.profile"),
    "sleep 1",
  );
  // Unterminated, prelude-only, and marker-free text is reported as given.
  const unterminated = "# mpi-prelude-start mpi-command-router\nexport PATH=x\nsleep 1";
  assert.equal(stripCommandPrelude(unterminated), unterminated);
  assert.equal(stripCommandPrelude(prelude), prelude);
  const body = "echo done\n# mpi-prelude-start mpi-command-router\n# mpi-prelude-end";
  assert.equal(stripCommandPrelude(body), body);
  assert.equal(stripCommandPrelude("sleep 1"), "sleep 1");
});

test("a run's clock starts at the command, not at the detach point", async () => {
  const started = Promise.withResolvers<DetachedStart>();
  const finished = Promise.withResolvers<DetachedRun>();
  const operations = createDetachingBashOperations({
    shellPath: undefined,
    foregroundSeconds: 0.5,
    onDetached: (start) => started.resolve(start),
    onDetachedExit: (run) => finished.resolve(run),
  });
  await operations.exec("sleep 1", process.cwd(), { onData: () => {}, env: process.env });

  const start = await started.promise;
  // The foreground window must already be part of the reported age, or every
  // elapsed time in the UI is short by the whole window.
  assert.ok(
    Date.now() - start.startedAt >= 500,
    `elapsed must include the foreground window, got ${Date.now() - start.startedAt}ms`,
  );
  fs.rmSync((await finished.promise).logPath, { force: true });
});

test("two detached runs never share a log file", async () => {
  const runs: DetachedRun[] = [];
  const ops = () =>
    createDetachingBashOperations({
      shellPath: undefined,
      foregroundSeconds: 0.3,
      onDetachedExit: (run) => runs.push(run),
    });
  await ops().exec('sleep 0.6; printf "first\\n"', process.cwd(), {
    onData: () => {},
    env: process.env,
  });
  await ops().exec('sleep 0.6; printf "second\\n"', process.cwd(), {
    onData: () => {},
    env: process.env,
  });
  await waitFor(() => (runs.length === 2 ? runs : undefined));

  // Pids are reused, so the pid alone would let a new command truncate a
  // finished run's log while `/bash-jobs` still points at it.
  assert.notEqual(runs[0]?.logPath, runs[1]?.logPath);
  assert.match(runs[0]?.tail ?? "", /first/);
  assert.match(runs[1]?.tail ?? "", /second/);
  for (const run of runs) fs.rmSync(run.logPath, { force: true });
});

test("pruning removes logs past their retention and keeps the rest", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-bash-prune-"));
  const write = (name: string, ageMs: number) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "x");
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
    return file;
  };
  const retention = 60_000;
  const stale = write("mpi-bash-1-1.log", retention * 2);
  const fresh = write("mpi-bash-2-1.log", 0);
  const foreign = write("some-other-tool.log", retention * 2);

  try {
    assert.equal(await pruneOldLogs(Date.now(), dir, retention), 1);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true, "a live command's log must survive");
    assert.equal(fs.existsSync(foreign), true, "only this package's logs are pruned");

    // A missing directory is not an error: bash must keep working regardless.
    assert.equal(await pruneOldLogs(Date.now(), path.join(dir, "gone"), retention), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that never detaches leaves no log behind", async () => {
  const output = collector();
  const result = await operations(30).exec('printf "%s\\n" "$$"', process.cwd(), {
    onData: output.onData,
    env: process.env,
  });
  assert.equal(result.exitCode, 0);
  const pid = output.text().trim();
  assert.match(pid, /^\d+$/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(
    backgroundLogsForPid(pid),
    [],
    "a foreground command's output is already in the tool result",
  );
});

test("a zero foreground window disables detaching", async () => {
  let detached = false;
  const output = collector();
  const result = await operations(0, () => {
    detached = true;
  }).exec('sleep 0.3; printf "late\\n"', process.cwd(), {
    onData: output.onData,
    env: process.env,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(detached, false);
  // Output stops flowing at detach, so a run that detached would lose this.
  assert.equal(output.text(), "late\n");
});

test("a detached command killed by its timeout says so in its notice", async () => {
  const finished = Promise.withResolvers<DetachedRun>();
  const result = await operations(0.3, (run) => finished.resolve(run)).exec(
    "sleep 5",
    process.cwd(),
    { onData: () => {}, env: process.env, timeout: 0.8 },
  );
  // The timeout outlives the window, so the tool call succeeds and the kill is
  // reported out of band instead of as pi's foreground timeout error.
  assert.equal(result.exitCode, 0);

  const run = await finished.promise;
  assert.equal(run.timedOut, true);
  const notice = formatCompletionNotice(run);
  assert.match(notice, /<bash_completion job_id="\d+" outcome="timeout">/);
  assert.match(notice, /<summary>Background job #\d+ timed out after /);
  assert.doesNotMatch(notice, /type=|kind=|status=|end_reason/);
  fs.rmSync(run.logPath, { force: true });
});

test("a detached command survives an abort of its turn and still reports", async () => {
  const controller = new AbortController();
  const finished = Promise.withResolvers<DetachedRun>();
  const result = await operations(0.3, (run) => finished.resolve(run)).exec(
    'sleep 1; printf "survived\\n"',
    process.cwd(),
    { onData: () => {}, env: process.env, signal: controller.signal, timeout: 30 },
  );
  assert.equal(result.exitCode, 0);

  controller.abort();
  const run = await finished.promise;
  assert.equal(run.exitCode, 0, "abort after detach must not kill the background command");
  assert.match(run.tail, /^survived$/m);
  fs.rmSync(run.logPath, { force: true });
});

test("aborting a foreground command surfaces pi's abort contract", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(
    operations(30).exec("sleep 5", process.cwd(), {
      onData: () => {},
      env: process.env,
      signal: controller.signal,
    }),
    /^Error: aborted$/,
  );
});

test("a command killed by its timeout surfaces pi's timeout contract", async () => {
  await assert.rejects(
    operations(30).exec("sleep 5", process.cwd(), {
      onData: () => {},
      env: process.env,
      timeout: 0.3,
    }),
    /^Error: timeout:0.3$/,
  );
});

test("pi's timeout and cwd validation still rejects before spawning", async () => {
  await assert.rejects(
    operations(30).exec("true", process.cwd(), { onData: () => {}, env: process.env, timeout: 0 }),
    /Invalid timeout/,
  );
  await assert.rejects(
    operations(30).exec("true", "/definitely/not/a/directory", {
      onData: () => {},
      env: process.env,
    }),
    /Working directory does not exist/,
  );
});

test("the registered bash tool detaches, shows the widget, and reports by starting a turn", async () => {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const messages: Array<{
    customType: string;
    content: string;
    triggerTurn: unknown;
    details?: unknown;
  }> = [];
  type WidgetFactory = (tui: unknown, theme: unknown) => { render(width: number): string[] };
  type MessageRenderer = (
    message: { details?: unknown },
    options: unknown,
    theme: unknown,
  ) => { render(width: number): string[] } | undefined;
  const widgets: Array<WidgetFactory | undefined> = [];
  const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const renderers = new Map<string, MessageRenderer>();
  let bash: BashTool | undefined;

  const previousWindow = process.env.MPI_BASH_FOREGROUND_SECONDS;
  process.env.MPI_BASH_FOREGROUND_SECONDS = "0.3";
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: () => {},
      registerTool: (tool: BashTool) => {
        bash = tool;
      },
      registerMessageRenderer: (type: string, registered: MessageRenderer) => {
        renderers.set(type, registered);
      },
      sendMessage: (
        message: { customType: string; content: string; details?: unknown },
        options?: { triggerTurn?: boolean },
      ) => {
        messages.push({ ...message, triggerTurn: options?.triggerTurn });
      },
    } as never);

    await handlers.session_start?.[0]?.(
      {},
      {
        cwd: process.cwd(),
        ui: {
          setWidget: (_key: string, content: WidgetFactory | undefined) => widgets.push(content),
        },
      },
    );
    assert.equal(bash?.name, "bash");

    const result = await bash?.execute("call-1", {
      command: 'sleep 1; printf "late\\n"',
      timeout: 30,
    });
    assert.match(result?.content[0]?.text ?? "", /detached to the background/);
    const rendered = widgets
      .filter((factory): factory is WidgetFactory => factory !== undefined)
      .flatMap((factory) => factory(undefined, plainTheme).render(80));
    assert.ok(
      rendered.some((line) => line.includes("sleep 1; printf")),
      `the running command must be visible in the widget: ${JSON.stringify(rendered)}`,
    );

    const notice = await waitFor(() => messages[0]);
    assert.equal(notice.customType, "bash-detached-exit");
    assert.equal(notice.triggerTurn, true);
    assert.match(notice.content, /^<bash_completion job_id="\d+" outcome="success">/);
    assert.match(notice.content, /<exit_code>0<\/exit_code>/);
    const shown =
      renderers.get(notice.customType)?.(notice, {}, plainTheme)?.render(80).join("\n") ?? "";
    assert.match(shown, /Background job finished/);
    assert.match(shown, /✓/);
    assert.match(shown, /late/);
    assert.doesNotMatch(shown, /extension bash-detached-exit|Complete output/);
    assert.equal(widgets.at(-1), undefined, "the widget must clear with the last run");

    const logPath = (notice.details as { logPath?: string } | undefined)?.logPath;
    assert.ok(logPath, `the notice must name the complete log: ${notice.content}`);
    assert.equal(
      fs.readFileSync(logPath, "utf8"),
      '# Command: sleep 1; printf "late\\n"\n# ---\nlate\n',
    );
    fs.rmSync(logPath, { force: true });
  } finally {
    await handlers.session_shutdown?.[0]?.({}, {});
    if (previousWindow === undefined) delete process.env.MPI_BASH_FOREGROUND_SECONDS;
    else process.env.MPI_BASH_FOREGROUND_SECONDS = previousWindow;
  }
});

type RegisteredBash = BashTool & { description?: string; parameters?: unknown };

/** Registers bash through the extension with the display config the caller wrote. */
async function registerBash(displayConfig: string | undefined): Promise<RegisteredBash> {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  let bash: RegisteredBash | undefined;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-bash-register-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

  bashExtension({
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
    },
    registerCommand: () => {},
    registerTool: (tool: RegisteredBash) => {
      bash = tool;
    },
    registerMessageRenderer: () => {},
    sendMessage: () => {},
  } as never);

  try {
    if (displayConfig !== undefined) {
      fs.writeFileSync(path.join(agentDir, "mpi-tool-display.json"), displayConfig);
    }
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await handlers.session_start?.[0]?.({}, { cwd: process.cwd(), ui: { setWidget: () => {} } });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
  assert.ok(bash, "session_start must register the bash tool");
  return bash;
}

type ParameterSchema = {
  properties: Record<string, { type?: string; description?: string }>;
  required?: string[];
};

test("session_start registers bash with a required description while the compact row is on", async () => {
  const bash = await registerBash(undefined);

  const reference = createBashToolDefinition(process.cwd(), {});
  assert.equal(
    bash.description,
    reference.description,
    "the tool description stays Pi's own; the label comes from an argument",
  );

  const parameters = bash.parameters as ParameterSchema;
  const referenceParameters = reference.parameters as ParameterSchema;
  assert.deepEqual(Object.keys(parameters.properties).sort(), [
    "command",
    "description",
    "timeout",
  ]);
  assert.deepEqual(
    parameters.required,
    ["command", "description"],
    "description is required, so every call carries a label",
  );
  assert.equal(parameters.properties.description?.type, "string");
  assert.ok(
    (parameters.properties.description?.description ?? "").length > 0,
    "the argument documents what the label is for",
  );
  // Pi's own property definitions are copied, not redefined.
  assert.deepEqual(parameters.properties.command, referenceParameters.properties.command);
  assert.deepEqual(parameters.properties.timeout, referenceParameters.properties.timeout);
});

test("turning the compact row off leaves Pi's own schema alone", async () => {
  const bash = await registerBash('{"compactMode": false, "compactBashCallRow": false}\n');
  const reference = createBashToolDefinition(process.cwd(), {});
  const parameters = bash.parameters as ParameterSchema;

  assert.deepEqual(
    parameters.properties,
    (reference.parameters as ParameterSchema).properties,
    "no label is rendered, so no description is demanded",
  );
  assert.deepEqual(parameters.required, ["command"]);
});

test("session_start replaces any prior stall timer so the old ctx is no longer polled", async () => {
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

  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => void>> = {};
  let firstPolls = 0;
  let secondPolls = 0;
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: () => {},
      registerMessageRenderer: () => {},
      registerTool: () => {},
      sendMessage: () => {},
    } as never);

    const makeCtx = (onPoll: () => void) => ({
      cwd: process.cwd(),
      isIdle: () => {
        onPoll();
        return true;
      },
      ui: {
        setWidget: () => {},
        notify: () => {},
      },
    });

    handlers.session_start?.[0]?.({}, makeCtx(() => firstPolls++));
    assert.equal(timers.size, 1);

    // A second session_start without a prior shutdown must replace the timer and drop the old ctx.
    handlers.session_start?.[0]?.({}, makeCtx(() => secondPolls++));
    assert.equal(timers.size, 1);

    for (const fn of [...timers.values()]) fn();
    await Promise.resolve();
    assert.equal(firstPolls, 0);
    assert.ok(secondPolls > 0);
  } finally {
    handlers.session_shutdown?.[0]?.({}, {});
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test("clicking a background widget row opens BashLogs on that job and preserves hover across ticks", async () => {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const exits: Array<{ logPath?: string }> = [];
  type WidgetComponent = Component & { dispose?(): void };
  type WidgetFactory = (tui: unknown, theme: unknown) => WidgetComponent;

  const hoverTheme = {
    fg: (_color: string, text: string) => text,
    bg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => text,
  };
  let renderRequests = 0;
  const fakeTui = {
    requestRender: () => {
      renderRequests++;
    },
    terminal: { rows: 36, columns: 100 },
  };
  let mounted: WidgetComponent | undefined;
  let mountCount = 0;
  let activeOverlay: { view: Component; close: () => void; screen: string } | undefined;
  let overlayOpens = 0;
  let bash: BashTool | undefined;

  const makeMouse = (overrides: Partial<TuiMouseEvent>): TuiMouseEvent => ({
    type: "click",
    button: "left",
    x: 4,
    y: 1,
    screenX: 4,
    screenY: 1,
    width: 80,
    height: 3,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  });

  const previousWindow = process.env.MPI_BASH_FOREGROUND_SECONDS;
  process.env.MPI_BASH_FOREGROUND_SECONDS = "0.2";
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: () => {},
      registerTool: (tool: BashTool) => {
        bash = tool;
      },
      registerMessageRenderer: () => {},
      sendMessage: (message: { customType: string; details?: { logPath?: string } }) => {
        if (message.customType === "bash-detached-exit") exits.push(message.details ?? {});
      },
    } as never);

    await handlers.session_start?.[0]?.(
      {},
      {
        cwd: process.cwd(),
        hasUI: true,
        ui: {
          notify: () => {},
          setWidget: (_key: string, factory: WidgetFactory | undefined) => {
            mounted?.dispose?.();
            if (!factory) {
              mounted = undefined;
              return;
            }
            mountCount++;
            mounted = factory(fakeTui, hoverTheme);
          },
          custom: (
            factory: (
              tui: unknown,
              theme: unknown,
              keybindings: unknown,
              done: (value: unknown) => void,
            ) => Component,
          ) =>
            new Promise<void>((resolve) => {
              overlayOpens++;
              const view = factory(fakeTui, hoverTheme, {}, () => {
                activeOverlay = undefined;
                resolve();
              });
              activeOverlay = {
                view,
                close: () => view.handleInput?.("q"),
                screen: view.render(80).join("\n"),
              };
            }),
        },
      },
    );

    const first = await bash?.execute("call-1", {
      command: 'printf "FIRST-LOG\\n"; sleep 1.5',
      timeout: 30,
    });
    assert.match(first?.content[0]?.text ?? "", /detached to the background/);

    const second = await bash?.execute("call-2", {
      command: 'printf "SECOND-LOG\\n"; sleep 1.5',
      timeout: 30,
    });
    assert.match(second?.content[0]?.text ?? "", /detached to the background/);

    assert.ok(mounted, "widget must be mounted while jobs run");
    assert.equal(mountCount, 1, "adding a second run must reuse the mounted widget component");

    const lines = mounted.render(80);
    assert.equal(lines.length, 3);
    assert.match(lines[1] ?? "", /FIRST-LOG/);
    assert.match(lines[2] ?? "", /SECOND-LOG/);

    // Hover highlights row 2 and survives spinner ticks.
    assert.deepEqual(mounted.handleMouse?.(makeMouse({ type: "move", button: "none", y: 2 })), {
      handled: true,
      render: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(mountCount, 1, "spinner ticks must repaint without replacing the widget");
    assert.ok(renderRequests > 0, "spinner ticks must request a TUI render");

    const hoveredLines = mounted.render(80);
    assert.doesNotMatch(hoveredLines[1] ?? "", /<selectedBg>/);
    assert.match(hoveredLines[2] ?? "", /<selectedBg>/);

    // Moving onto the header (row 0) drops hover; clicking row 0 does not open details.
    assert.deepEqual(mounted.handleMouse?.(makeMouse({ type: "move", button: "none", y: 0 })), {
      handled: true,
      render: true,
    });
    assert.equal(mounted.handleMouse?.(makeMouse({ type: "press", y: 0 })), undefined);
    assert.equal(mounted.handleMouse?.(makeMouse({ type: "click", y: 0 })), undefined);
    assert.equal(overlayOpens, 0);

    // Press, release, and click on row 2 open BashLogs directly on job 2.
    assert.deepEqual(mounted.handleMouse?.(makeMouse({ type: "press", y: 2 })), {
      handled: true,
      render: false,
    });
    assert.equal(mounted.handleMouse?.(makeMouse({ type: "release", y: 2 })), undefined);
    assert.deepEqual(mounted.handleMouse?.(makeMouse({ type: "click", y: 2 })), {
      handled: true,
    });

    const openedSecond = await waitFor(() => activeOverlay);
    assert.equal(overlayOpens, 1);
    assert.match(openedSecond.screen, /> ● running.*SECOND-LOG/);
    assert.match(openedSecond.screen, /SECOND-LOG/);
    assert.doesNotMatch(openedSecond.screen, /1 │ FIRST-LOG/);

    // Clicking while the overlay is already open does not stack another overlay.
    mounted.handleMouse?.(makeMouse({ type: "press", y: 1 }));
    mounted.handleMouse?.(makeMouse({ type: "click", y: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(overlayOpens, 1);

    // Closing the overlay re-enables widget clicks immediately.
    openedSecond.close();
    assert.equal(activeOverlay, undefined);
    mounted.handleMouse?.(makeMouse({ type: "press", y: 1 }));
    mounted.handleMouse?.(makeMouse({ type: "click", y: 1 }));
    const openedFirst = await waitFor(() => activeOverlay);
    assert.equal(overlayOpens, 2);
    assert.match(openedFirst.screen, /> ● running.*FIRST-LOG/);
    openedFirst.close();

    await waitFor(() => (exits.length >= 2 ? exits : undefined));
    assert.equal(mounted, undefined, "widget must unmount when the last run finishes");
    for (const exit of exits) {
      if (exit.logPath) fs.rmSync(exit.logPath, { force: true });
    }
  } finally {
    await handlers.session_shutdown?.[0]?.({}, {});
    if (previousWindow === undefined) delete process.env.MPI_BASH_FOREGROUND_SECONDS;
    else process.env.MPI_BASH_FOREGROUND_SECONDS = previousWindow;
  }
});

test("headless sessions (hasUI === false) keep bash blocking and inject the blocking policy", async () => {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const sent: unknown[] = [];
  let bash: BashTool | undefined;

  const previousWindow = process.env.MPI_BASH_FOREGROUND_SECONDS;
  process.env.MPI_BASH_FOREGROUND_SECONDS = "0.1";
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: () => {},
      registerTool: (tool: BashTool) => {
        bash = tool;
      },
      registerMessageRenderer: () => {},
      sendMessage: (message: unknown) => sent.push(message),
    } as never);

    const headlessCtx = {
      cwd: process.cwd(),
      hasUI: false,
      ui: { setWidget: () => {}, notify: () => {} },
      isIdle: () => true,
    };
    await handlers.session_start?.[0]?.({}, headlessCtx);
    assert.ok(bash, "session_start must register the bash tool");

    const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    await handlers.before_agent_start?.[0]?.(promptEvent, headlessCtx);
    assert.equal(
      promptEvent.systemPromptOptions.sections["mpi-bash-policy"],
      formatBashExecutionPolicy(false, DEFAULT_IDLE_TIMEOUT_SECONDS),
    );

    // Outlives the 0.1s foreground window, yet completes synchronously without detaching.
    const result = await bash.execute("headless-blocking", {
      command: "sleep 0.25; printf 'DONE\\n'",
      timeout: 5,
    });
    const text = result.content.map((block) => block.text).join("\n");
    assert.match(text, /DONE/);
    assert.doesNotMatch(text, /\[mpi-bash\]/);
    assert.equal(sent.length, 0, "headless blocking runs must not emit detached exit messages");

    process.env.MPI_BASH_FOREGROUND_SECONDS = "0";
    const uiCtx = {
      cwd: process.cwd(),
      hasUI: true,
      ui: { setWidget: () => {}, notify: () => {} },
      isIdle: () => true,
    };
    await handlers.session_start?.[0]?.({}, uiCtx);
    const uiPromptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    await handlers.before_agent_start?.[0]?.(uiPromptEvent, uiCtx);
    assert.equal(
      uiPromptEvent.systemPromptOptions.sections["mpi-bash-policy"],
      BASH_BLOCKING_EXECUTION_POLICY,
    );
  } finally {
    await handlers.session_shutdown?.[0]?.({}, {});
    if (previousWindow === undefined) delete process.env.MPI_BASH_FOREGROUND_SECONDS;
    else process.env.MPI_BASH_FOREGROUND_SECONDS = previousWindow;
  }
});

test("idle timeout kills silent blocking commands, resets on output, and yields to explicit timeout", async () => {
  const idleOps = createDetachingBashOperations({
    shellPath: undefined,
    foregroundSeconds: 0,
    idleTimeoutSeconds: 0.3,
    onDetachedExit: () => {},
  });

  // Silent hang after partial output is terminated and preserves the output tail.
  await assert.rejects(
    idleOps.exec('printf "BEFORE_STALL\n"; sleep 5', process.cwd(), {
      onData: () => {},
      env: process.env,
    }),
    /BEFORE_STALL[\s\S]*no stdout\/stderr output \(idle timeout\)/,
  );

  // Ongoing output keeps resetting the idle timer past the 0.3s window.
  const active = collector();
  const activeResult = await idleOps.exec(
    'for i in 1 2 3 4; do printf "tick %s\n" "$i"; sleep 0.15; done',
    process.cwd(),
    { onData: active.onData, env: process.env },
  );
  assert.equal(activeResult.exitCode, 0);
  assert.match(active.text(), /tick 4/);

  // An explicit timeout governs instead of the idle watchdog.
  const explicitResult = await idleOps.exec("sleep 0.5; printf 'OK\n'", process.cwd(), {
    onData: () => {},
    env: process.env,
    timeout: 5,
  });
  assert.equal(explicitResult.exitCode, 0);

  // SIGTERM cleanup output is captured in the tail and never cancels idleTimedOut.
  if (process.platform !== "win32") {
    await assert.rejects(
      idleOps.exec(
        'trap \'printf "CLEANUP_DONE\\n"; exit 0\' TERM; printf "WAITING\\n"; sleep 5 & wait $!',
        process.cwd(),
        { onData: () => {}, env: process.env },
      ),
      /WAITING[\s\S]*CLEANUP_DONE[\s\S]*no stdout\/stderr output \(idle timeout\)/,
    );
  }

  // Output exceeding NOTICE_TAIL_BYTES marks truncation without splitting a leading UTF-8 char.
  await assert.rejects(
    idleOps.exec(
      `"${process.execPath}" -e "process.stdout.write('中'.repeat(1000) + '\\n')" && sleep 5`,
      process.cwd(),
      { onData: () => {}, env: process.env },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /\[mpi-bash\] earlier output truncated; showing last 2000 bytes/);
      assert.doesNotMatch(error.message, /\uFFFD/);
      assert.match(error.message, /no stdout\/stderr output \(idle timeout\)/);
      return true;
    },
  );
});

test("headless session enforces MPI_BASH_IDLE_TIMEOUT_SECONDS and honors 0 to disable", async () => {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  let bash: BashTool | undefined;
  const previousIdle = process.env.MPI_BASH_IDLE_TIMEOUT_SECONDS;
  process.env.MPI_BASH_IDLE_TIMEOUT_SECONDS = "0.3";
  try {
    bashExtension({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
      registerCommand: () => {},
      registerTool: (tool: BashTool) => {
        bash = tool;
      },
      registerMessageRenderer: () => {},
      sendMessage: () => {},
    } as never);

    const headlessCtx = {
      cwd: process.cwd(),
      hasUI: false,
      ui: { setWidget: () => {}, notify: () => {} },
    };
    await handlers.session_start?.[0]?.({}, headlessCtx);
    assert.ok(bash, "session_start must register the bash tool");

    await assert.rejects(
      bash.execute("headless-idle", { command: 'printf "STARTED\n"; sleep 5' }),
      /STARTED[\s\S]*no stdout\/stderr output \(idle timeout\)/,
    );

    // 0 disables idle termination and restores the plain blocking policy.
    process.env.MPI_BASH_IDLE_TIMEOUT_SECONDS = "0";
    await handlers.session_start?.[0]?.({}, headlessCtx);
    const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    await handlers.before_agent_start?.[0]?.(promptEvent, headlessCtx);
    assert.equal(
      promptEvent.systemPromptOptions.sections["mpi-bash-policy"],
      BASH_BLOCKING_EXECUTION_POLICY,
    );
    const result = await bash.execute("headless-idle-disabled", {
      command: 'sleep 0.45; printf "SURVIVED\n"',
    });
    assert.match(result.content.map((block) => block.text).join("\n"), /SURVIVED/);
  } finally {
    await handlers.session_shutdown?.[0]?.({}, {});
    if (previousIdle === undefined) delete process.env.MPI_BASH_IDLE_TIMEOUT_SECONDS;
    else process.env.MPI_BASH_IDLE_TIMEOUT_SECONDS = previousIdle;
  }
});
