import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import mpiCron from "./index.js";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Overlay = Component & { handleInput(key: string): void };

function setup(t: TestContext) {
  const cwd = join(tmpdir(), "mpi-cron-loop-" + crypto.randomUUID());
  const timers = new Map<number, { tick: () => void; ms: number }>();
  let id = 0;
  let now = 1_700_000_000_000;
  const realNow = Date.now;
  const realInterval = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  Date.now = () => now;
  globalThis.setInterval = ((tick: () => void, ms: number) => {
    timers.set(++id, { tick, ms });
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: number) => timers.delete(id)) as unknown as typeof clearInterval;
  const shutdowns: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      for (const shutdown of shutdowns) await shutdown();
    } finally {
      Date.now = realNow;
      globalThis.setInterval = realInterval;
      globalThis.clearInterval = realClear;
    }
    assert.equal(timers.size, 0);
    assert.equal(existsSync(join(cwd, ".pi", "cron", "jobs.json")), false);
  });

  async function tab(sessionId = "first") {
    const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => unknown>();
    const commands = new Map<string, Command>();
    const notices: Array<{ message: string; level: string }> = [];
    const history: unknown[] = [];
    const sent: string[] = [];
    const options: unknown[] = [];
    let idle = true;
    let stale = false;
    let mounts = 0;
    let renders = 0;
    let overlay: Overlay | undefined;
    let onOpen: (view: Overlay) => void;
    const opened = new Promise<Overlay>((resolve) => {
      onOpen = resolve;
    });
    let widget: Component | undefined;
    const tui = {
      terminal: { rows: 36 },
      requestRender() {
        renders++;
      },
    };
    const theme = {
      fg: (color: string, text: string) => (color === "warning" ? `\x1b[33m${text}\x1b[0m` : text),
      bg: (color: string, text: string) => (color === "selectedBg" ? `<selectedBg>${text}` : text),
      bold: (text: string) => text,
    };
    const ctx = {
      cwd,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionName: () => sessionId,
        getSessionFile: () => undefined,
        getHeader: () => undefined,
      },
      isIdle() {
        if (stale)
          throw new Error("This extension ctx is stale after session replacement or reload.");
        return idle;
      },
      ui: {
        notify(message: string, level: string) {
          notices.push({ message, level });
        },
        setWidget(_key: string, factory?: (...args: unknown[]) => Component) {
          if (factory) mounts++;
          widget = factory?.(tui, theme);
        },
        custom: async (factory: (...args: unknown[]) => Overlay) => {
          overlay = factory(tui, theme, {}, () => {
            overlay = undefined;
          });
          onOpen(overlay);
        },
      },
    } as unknown as ExtensionCommandContext;
    mpiCron({
      on(event: string, fn: (event: unknown, ctx: ExtensionCommandContext) => unknown) {
        handlers.set(event, fn);
      },
      registerCommand(name: string, command: Command) {
        commands.set(name, command);
      },
      registerTool() {},
      registerEntryRenderer() {},
      appendEntry() {},
      events: {
        emit(name: string, data: unknown) {
          if (name === "mpi:prompt-history:record") history.push(data);
        },
      },
      sendUserMessage(prompt: string, opts: unknown) {
        sent.push(prompt);
        options.push(opts);
      },
    } as unknown as ExtensionAPI);
    const loop = commands.get("loop");
    assert.ok(loop);
    async function emit(type: string, aborted = false) {
      await handlers.get(type)?.({ type, aborted }, ctx);
    }
    await emit("session_start");
    shutdowns.push(() => emit("session_shutdown"));
    const run = (args: string) => loop.handler(args, ctx);
    return {
      sent,
      options,
      notices,
      history,
      run,
      emit,
      setIdle(value: boolean) {
        idle = value;
      },
      setStale(value: boolean) {
        stale = value;
      },
      mounts: () => mounts,
      renders: () => renders,
      widget: () => {
        assert.ok(widget);
        return widget;
      },
      opened,
      currentView: () => overlay,
      async view(detail = false) {
        await run("");
        assert.ok(overlay);
        if (detail) overlay.handleInput("\r");
        return overlay;
      },
      async complete(prefix: string) {
        return (await loop.getArgumentCompletions?.(prefix))?.map((item) => item.value) ?? null;
      },
    };
  }
  return {
    tab,
    timers,
    advance(ms: number) {
      now += ms;
    },
    tick() {
      for (const timer of [...timers.values()]) timer.tick();
    },
  };
}

function screen(view: Component) {
  return view.render(100).join("\n");
}

test("failed initial delivery leaves no loop or prompt history", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  a.setStale(true);
  await a.run("10m failed");
  assert.equal(a.notices.at(-1)?.level, "warning");
  assert.deepEqual(a.history, []);
  assert.equal(h.timers.size, 0);
  assert.equal(await a.complete("stop "), null);
});

test("deferred delivery preserves the next loop tick and literal slash command", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("--max-runs 3 10s --");
  assert.deepEqual(a.sent, []);
  await a.run("--max-runs 3 10s -- /review");
  a.setIdle(false);
  h.advance(10_000);
  h.tick();
  h.advance(9_000);
  a.setIdle(true);
  await a.emit("agent_settled");
  assert.match(screen(await a.view(true)), /Next: in 1s/);
  h.advance(1_000);
  h.tick();
  assert.deepEqual(a.sent, ["/review", "/review", "/review"]);
  assert.equal(h.timers.size, 0);
});

test("loop counts immediate delivery and stops after the configured total", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("bounded prompt");
  assert.deepEqual(a.sent, ["bounded prompt"]);
  const timer = h.timers.get(1)!;
  assert.equal(timer.ms, 600_000);
  const view = await a.view(true);
  assert.match(screen(view), /Runs: 1\b/);
  view.handleInput("c");
  view.handleInput("2");
  view.handleInput("\r");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(screen(view), /Runs: 1\/2/);
  timer.tick();
  timer.tick();
  assert.deepEqual(a.sent, ["bounded prompt", "bounded prompt"]);
  assert.equal(h.timers.size, 0);
  assert.doesNotMatch(screen(await a.view()), /bounded prompt/);
});

test("loop preserves multiline and literal prompts, fractional intervals and history", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  const args = [
    "1.5m first line\nsecond line\nthird line",
    "30s -- --max-runs 3",
    "check deploy every 20m",
    "2s /review",
  ];
  for (const arg of args) await a.run(arg);
  assert.deepEqual(a.sent, [
    "first line\nsecond line\nthird line",
    "--max-runs 3",
    "check deploy",
    "/review",
  ]);
  assert.deepEqual(
    [...h.timers.values()].map((x) => x.ms),
    [90000, 30000, 1200000, 10000],
  );
  assert.ok(a.notices.some((n) => n.level === "warning" && n.message.includes("10s")));
  await a.run("interval 1 30s");
  await a.run("stop 2");
  await a.run("prompt 3 different");
  await a.run("max-runs 4 9");
  assert.deepEqual(
    a.history,
    args.map((arg) => ({ text: `/loop ${arg}` })),
  );
});

test("busy immediate and manual fires queue once; manual delivery does not count", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  a.setIdle(false);
  await a.run("10m --max-runs 2 busy prompt");
  const view = await a.view();
  view.handleInput("f");
  await Promise.resolve();
  assert.deepEqual(a.sent, ["busy prompt", "busy prompt"]);
  assert.deepEqual(
    a.options,
    Array.from({ length: 2 }, () => ({ deliverAs: "followUp", expandPromptTemplates: true })),
  );
  assert.match(screen(await a.view(true)), /Runs: 1\/2/);
});

test("defer coalesces busy ticks and ignores aborted settlements", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  a.setIdle(false);
  await a.run("defer prompt");
  h.tick();
  h.tick();
  a.setIdle(true);
  await a.emit("agent_settled", true);
  assert.deepEqual(a.sent, ["defer prompt"]);
  await a.emit("agent_settled");
  await a.emit("agent_settled");
  assert.deepEqual(a.sent, ["defer prompt", "defer prompt"]);
  assert.deepEqual(a.options[1], { expandPromptTemplates: true });
});

test("skip discards pending and future busy ticks", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("skip prompt");
  a.setIdle(false);
  h.tick();
  (await a.view(true)).handleInput("m");
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.tick();
  h.tick();
  a.setIdle(true);
  await a.emit("agent_settled");
  assert.deepEqual(a.sent, ["skip prompt"]);
});

test("interval completion leaves the interval free-form and rescheduling replaces only the timer", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("2h reschedule-me");
  assert.deepEqual(await a.complete("interval "), ["interval 1 "]);
  assert.equal(await a.complete("interval 1 2h"), null);
  assert.equal(h.timers.get(1)?.ms, 7200000);
  h.advance(60000);
  const details = screen(await a.view(true));
  assert.match(details, /Schedule: every 2h/);
  assert.match(details, /Next: in 1h59m/);
  await a.run("interval 1 30s");
  assert.deepEqual(a.sent, ["reschedule-me"]);
  assert.equal(h.timers.has(1), false);
  assert.equal(h.timers.get(2)?.ms, 30000);
  assert.match(a.notices.at(-1)!.message, /30s/);
  const list = screen(await a.view());
  assert.match(list, /30s/);
  assert.doesNotMatch(list, /\b2h\b/);
});

test("prompt changes preserve newlines without replacing timers or firing immediately", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("10m old prompt");
  await a.run("prompt 1 new prompt\nline two");
  assert.deepEqual(a.sent, ["old prompt"]);
  assert.match(a.notices.at(-1)!.message, /new prompt/);
  const list = screen(await a.view());
  assert.match(list, /new prompt/);
  assert.doesNotMatch(list, /old prompt/);
  assert.deepEqual([...h.timers.keys()], [1]);
  h.tick();
  assert.deepEqual(await a.complete("prompt "), ["prompt 1 "]);
  for (const arg of ["prompt 1", "prompt missing brand-new"]) {
    const count = a.notices.length;
    await a.run(arg);
    assert.equal(a.notices.length, count + 1);
    assert.equal(a.notices.at(-1)?.level, "warning");
  }
  assert.deepEqual(a.sent, ["old prompt", "new prompt\nline two"]);
});

test("numeric ids and completion targets are tab-local in a shared workspace", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  const b = await h.tab("second");
  await a.run("only-on-A");
  assert.deepEqual(b.sent, []);
  assert.doesNotMatch(screen(await b.view()), /only-on-A/);
  await b.run("stop 1");
  assert.equal(b.notices.at(-1)?.level, "warning");
  await b.run("only-on-B");
  assert.deepEqual(await b.complete("stop "), ["stop 1"]);
  await b.run("stop 1");
  h.tick();
  assert.deepEqual(a.sent, ["only-on-A", "only-on-A"]);
  assert.deepEqual(b.sent, ["only-on-B"]);
});

test("stale session contexts cancel timers without delivery or remount", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("stale-probe");
  assert.equal(a.mounts(), 1);
  a.setStale(true);
  h.tick();
  a.setStale(false);
  assert.deepEqual(a.sent, ["stale-probe"]);
  assert.equal(h.timers.size, 0);
  assert.doesNotMatch(screen(await a.view()), /stale-probe/);
  await a.emit("session_start");
  assert.equal(a.mounts(), 1);
});

test("help flags never schedule or fire", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  for (const flag of ["help", "--help", "-h"]) {
    await a.run(flag);
    assert.equal(a.notices.at(-1)?.level, "info");
    assert.match(a.notices.at(-1)!.message, /Usage: \/loop/);
  }
  assert.deepEqual(a.sent, []);
  assert.equal(h.timers.size, 0);
});

test("detail i and p edit the active timer and prompt", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("10m old prompt");
  const view = await a.view(true);
  for (const key of "i\x1545s\rp\x15updated via detail\r") {
    view.handleInput(key);
    if (key === "\r") await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(h.timers.get(2)?.ms, 45000);
  h.tick();
  assert.deepEqual(a.sent, ["old prompt", "updated via detail"]);
});

test("widget keeps one row per task and highlights waiting", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  const prompt = "check production deployment status and verify rollout health";
  await a.run(prompt);
  a.setIdle(false);
  h.tick();
  const widget = a.widget();
  const lines = widget.render(120);
  const wide = lines.join("\n");
  assert.ok(wide.includes(prompt));
  assert.match(wide, /\x1b\[33mwaiting\s*\x1b\[0m/);
  assert.match(wide, /defer/);
  for (const width of [50, 38, 28]) assert.equal(widget.render(width).length, lines.length);
});

test("widget reuses its mount, highlights on hover and opens the clicked loop", async (t) => {
  const h = setup(t);
  const a = await h.tab();
  await a.run("first loop prompt");
  await a.run("second loop prompt");
  assert.equal(a.mounts(), 1);
  assert.ok(a.renders() > 0);
  const widget = a.widget();
  const lines = widget.render(100);
  const y = lines.findIndex((line) => line.includes("second loop prompt"));
  assert.ok(y > 0);
  const mouse = (type: TuiMouseEvent["type"]): TuiMouseEvent => ({
    type,
    button: type === "move" ? "none" : "left",
    x: 5,
    y,
    screenX: 5,
    screenY: y,
    width: 100,
    height: lines.length,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.deepEqual(widget.handleMouse?.(mouse("move")), { handled: true, render: true });
  assert.match(widget.render(100)[y]!, /<selectedBg>/);
  assert.deepEqual(widget.handleMouse?.(mouse("press")), { handled: true, render: false });
  assert.deepEqual(widget.handleMouse?.(mouse("click")), { handled: true });
  const view = await a.opened;
  assert.match(screen(view), /second loop prompt/);
  assert.doesNotMatch(screen(view), /first loop prompt/);
  view.handleInput("\x1b");
  assert.ok(a.currentView());
  assert.match(screen(view), /first loop prompt/);
  view.handleInput("q");
  assert.equal(a.currentView(), undefined);
});
