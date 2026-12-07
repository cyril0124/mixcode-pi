import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_TPS_METRICS,
  loadTpsConfig,
  parseMetricsArgument,
  parseTpsConfig,
  tpsConfigPath,
  writeTpsConfig,
} from "./config.js";
import { createTpsConfigOverlay } from "./config-overlay.js";
import tpsExtension, {
  formatDuration,
  formatTokenCount,
  formatTpsStatus,
  TPS_STATUS_KEY,
} from "./index.js";

interface StatusWrite {
  key: string;
  text: string | undefined;
}

interface Notification {
  message: string;
  type: "info" | "warning" | "error";
}

interface CommandDef {
  description: string;
  getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

interface SessionHarness {
  session: SessionManager;
  writes: StatusWrite[];
  notifications: Notification[];
  latestStatus(): string | undefined;
  fire(event: string, payload?: unknown): void;
  runCommand(args: string): Promise<void>;
}

interface Harness {
  agentDir: string;
  command: CommandDef;
  openSession(options?: { hasUI?: boolean; overlayInputs?: string[] }): SessionHarness;
  advance(ms: number): void;
  dispose(): void;
}

function makeAssistantMessage(options?: {
  provider?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  costTotal?: number;
}): AssistantMessage {
  const input = options?.input ?? 500;
  const output = options?.output ?? 200;
  const cacheRead = options?.cacheRead ?? 0;
  const cacheWrite = options?.cacheWrite ?? 0;
  const totalTokens = options?.totalTokens ?? input + output + cacheRead + cacheWrite;
  const costTotal = options?.costTotal ?? 0;
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "anthropic-messages",
    provider: options?.provider ?? "anthropic",
    model: options?.model ?? "claude-sonnet",
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost: {
        input: 0,
        output: costTotal,
        cacheRead: 0,
        cacheWrite: 0,
        total: costTotal,
      },
    },
    stopReason: "stop",
    timestamp: 1_700_000_000_000,
  };
}

function createHarness(startMs = 10_000): Harness {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-tps-test-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  let now = startMs;
  const realPerfNow = performance.now.bind(performance);
  performance.now = () => now;

  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  let commandDef: CommandDef | undefined;

  const pi = {
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
      handlers.set(event, handler);
    },
    registerCommand: (name: string, def: CommandDef) => {
      if (name === "tps") commandDef = def;
    },
  } as unknown as ExtensionAPI;

  tpsExtension(pi);
  assert.ok(commandDef, "tps command must be registered");

  const openSession = (options?: { hasUI?: boolean; overlayInputs?: string[] }): SessionHarness => {
    const session = SessionManager.inMemory();
    const writes: StatusWrite[] = [];
    const notifications: Notification[] = [];
    const overlayInputs = [...(options?.overlayInputs ?? [])];
    const hasUI = options?.hasUI ?? true;

    const ctx = {
      hasUI,
      sessionManager: session,
      ui: {
        setStatus: (key: string, text: string | undefined) => {
          writes.push({ key, text });
        },
        notify: (message: string, type: "info" | "warning" | "error" = "info") => {
          notifications.push({ message, type });
        },
        custom: async (
          factory: (
            tui: { requestRender: () => void },
            theme: { fg: (_color: string, text: string) => string },
            kb: unknown,
            done: (value: unknown) => void,
          ) => { handleInput(data: string): void; render(width: number): string[] },
        ) => {
          let closed = false;
          const component = factory(
            { requestRender: () => {} },
            { fg: (_color, text) => text },
            {},
            () => {
              closed = true;
            },
          );
          while (!closed && overlayInputs.length > 0) {
            const key = overlayInputs.shift()!;
            component.handleInput(key);
          }
          return undefined;
        },
      },
    } as unknown as ExtensionCommandContext;

    return {
      session,
      writes,
      notifications,
      latestStatus: () => writes.at(-1)?.text,
      fire: (event: string, payload: unknown = {}) => {
        const handler = handlers.get(event);
        assert.ok(handler, `expected handler for ${event}`);
        handler(payload, ctx);
      },
      runCommand: async (args: string) => {
        await commandDef!.handler(args, ctx);
      },
    };
  };

  return {
    agentDir,
    command: commandDef,
    openSession,
    advance: (ms: number) => {
      now += ms;
    },
    dispose: () => {
      performance.now = realPerfNow;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      fs.rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

function runStreamingTurn(
  h: Harness,
  s: SessionHarness,
  options: {
    ttftMs: number;
    updates: number;
    gapMs: number;
    stallAtUpdate?: { index: number; gapMs: number };
    toolCall?: boolean;
    message?: AssistantMessage;
  },
): void {
  const msg = options.message ?? makeAssistantMessage();
  s.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
  s.fire("message_start", { type: "message_start", message: msg });
  h.advance(options.ttftMs);
  // First message_update captures TTFT.
  s.fire("message_update", { type: "message_update", message: msg });
  for (let i = 0; i < options.updates; i++) {
    const gap =
      options.stallAtUpdate && options.stallAtUpdate.index === i
        ? options.stallAtUpdate.gapMs
        : options.gapMs;
    h.advance(gap);
    s.fire("message_update", { type: "message_update", message: msg });
  }
  if (options.toolCall) {
    s.fire("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: {},
    });
  }
  s.fire("message_end", { type: "message_end", message: msg });
  s.fire("turn_end", { type: "turn_end", turnIndex: 0, message: msg, toolResults: [] });
}

test("config parser defaults to tps+ttft and strictly rejects invalid inputs", () => {
  assert.deepEqual(DEFAULT_TPS_METRICS, ["tps", "ttft"]);

  const omitted = parseTpsConfig({});
  assert.equal(omitted.ok, true);
  if (omitted.ok) assert.deepEqual(omitted.config.metrics, ["tps", "ttft"]);

  const hidden = parseTpsConfig({ metrics: [] });
  assert.equal(hidden.ok, true);
  if (hidden.ok) assert.deepEqual(hidden.config.metrics, []);

  assert.equal(parseTpsConfig([]).ok, false);
  assert.equal(parseTpsConfig({ unknownKey: true }).ok, false);
  assert.equal(parseTpsConfig({ $schema: "" }).ok, false);
  assert.equal(parseTpsConfig({ metrics: "tps" }).ok, false);
  assert.equal(parseTpsConfig({ metrics: ["tps", "bogus"] }).ok, false);
  assert.equal(parseTpsConfig({ metrics: ["tps", "tps"] }).ok, false);

  const argOk = parseMetricsArgument("tokens, tps ttft");
  assert.equal(argOk.ok, true);
  if (argOk.ok) assert.deepEqual(argOk.metrics, ["tokens", "tps", "ttft"]);

  const argNone = parseMetricsArgument("none");
  assert.equal(argNone.ok, true);
  if (argNone.ok) assert.deepEqual(argNone.metrics, []);

  assert.equal(parseMetricsArgument("").ok, false);
  assert.equal(parseMetricsArgument("none,tps").ok, false);
  assert.equal(parseMetricsArgument("tps,tps").ok, false);
  assert.equal(parseMetricsArgument("tps,nope").ok, false);
});

test("writeTpsConfig preserves $schema and removes file when reset to default without $schema", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-tps-cfg-"));
  try {
    const first = writeTpsConfig(dir, {
      schemaRef: "./mpi-tps.schema.json",
      metrics: ["tps", "tokens"],
    });
    assert.equal(first.ok, true);
    const loaded = loadTpsConfig(dir);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.equal(loaded.missing, false);
      assert.equal(loaded.config.schemaRef, "./mpi-tps.schema.json");
      assert.deepEqual(loaded.config.metrics, ["tps", "tokens"]);
    }

    // Resetting without $schema removes the file to leave agentDir clean.
    const removed = writeTpsConfig(dir, { metrics: ["tps", "ttft"] });
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(tpsConfigPath(dir)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("default statusline renders only tok/s and TTFT and subtracts stalls accurately", () => {
  const h = createHarness();
  try {
    const s = h.openSession();
    s.fire("session_start");
    assert.equal(s.latestStatus(), undefined);

    // 10 post-TTFT updates: 8x100ms active gaps plus 1x600ms stall -> 80 tokens / 0.8s = 100.0 tok/s.
    runStreamingTurn(h, s, {
      ttftMs: 1200,
      updates: 10,
      gapMs: 100,
      stallAtUpdate: { index: 5, gapMs: 600 },
      message: makeAssistantMessage({ input: 567, output: 80, costTotal: 0.002 }),
    });

    // Default metrics omit stall even when stallCount > 0.
    assert.equal(s.latestStatus(), "100.0 tok/s · TTFT 1.2s");
    assert.equal(s.writes.at(-1)?.key, TPS_STATUS_KEY);
    assert.equal(s.notifications.length, 0);

    // Enabling all metrics re-renders immediately from cached telemetry.
    return s.runCommand("set tps,ttft,stall,duration,tokens,cost").then(() => {
      assert.equal(
        s.latestStatus(),
        "100.0 tok/s · TTFT 1.2s · stall 0.6s×1 · 2.7s · in 567 · out 80 · $3.09/M",
      );
    });
  } finally {
    h.dispose();
  }
});

test("tool-execution gap between assistant messages in one turn is not counted as an inference stall", () => {
  const h = createHarness();
  try {
    writeTpsConfig(h.agentDir, { metrics: ["tps", "ttft", "stall"] });
    const s = h.openSession();
    s.fire("session_start");

    const msg1 = makeAssistantMessage({ output: 50 });
    const msg2 = makeAssistantMessage({ output: 50 });

    s.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
    s.fire("message_start", { type: "message_start", message: msg1 });
    h.advance(300);
    s.fire("message_update", { type: "message_update", message: msg1 });
    for (let i = 0; i < 4; i++) {
      h.advance(100);
      s.fire("message_update", { type: "message_update", message: msg1 });
    }
    s.fire("message_end", { type: "message_end", message: msg1 });

    // Simulate a 3-second local tool execution between assistant messages.
    h.advance(3000);
    s.fire("message_start", { type: "message_start", message: msg2 });
    for (let i = 0; i < 4; i++) {
      h.advance(100);
      s.fire("message_update", { type: "message_update", message: msg2 });
    }
    s.fire("message_end", { type: "message_end", message: msg2 });
    s.fire("turn_end", { type: "turn_end", turnIndex: 0, message: msg2, toolResults: [] });

    const rendered = s.latestStatus();
    assert.ok(rendered, "status must be rendered");
    assert.equal(rendered.includes("stall"), false);
  } finally {
    h.dispose();
  }
});

test("burst, implausible TPS, and tool-call capping behave safely", () => {
  const h = createHarness();
  try {
    const s = h.openSession();
    s.fire("session_start");

    // Burst with 1 post-TTFT update is structurally unmeasurable.
    runStreamingTurn(h, s, {
      ttftMs: 800,
      updates: 1,
      gapMs: 5,
      message: makeAssistantMessage({ output: 40 }),
    });
    assert.equal(s.latestStatus(), "— tok/s · TTFT 0.8s");

    // Rate above MAX_PLAUSIBLE_TPS (10,000 tok/s) degrades to unmeasurable.
    runStreamingTurn(h, s, {
      ttftMs: 500,
      updates: 6,
      gapMs: 50,
      message: makeAssistantMessage({ output: 50_000 }),
    });
    assert.equal(s.latestStatus(), "— tok/s · TTFT 0.5s");

    // Fallback-branch tool-call turn (<5 updates) with no model baseline degrades to unmeasurable.
    runStreamingTurn(h, s, {
      ttftMs: 400,
      updates: 3,
      gapMs: 100,
      toolCall: true,
      message: makeAssistantMessage({ model: "m1", output: 100 }),
    });
    assert.equal(s.latestStatus(), "— tok/s · TTFT 0.4s");

    // Primary-branch turn establishes a 100.0 tok/s ceiling for model "m1" (50 tokens / 0.5s).
    runStreamingTurn(h, s, {
      ttftMs: 400,
      updates: 6,
      gapMs: 100,
      message: makeAssistantMessage({ model: "m1", output: 50 }),
    });
    assert.equal(s.latestStatus(), "100.0 tok/s · TTFT 0.4s");

    // Fallback-branch tool-call turn (<5 updates) clamps to the model's 100.0 tok/s ceiling.
    runStreamingTurn(h, s, {
      ttftMs: 400,
      updates: 3,
      gapMs: 100,
      toolCall: true,
      message: makeAssistantMessage({ model: "m1", output: 300 }),
    });
    assert.equal(s.latestStatus(), "100.0 tok/s · TTFT 0.4s");

    // Primary-branch streaming tool-call turn raises the ceiling and reports 400.0 tok/s.
    runStreamingTurn(h, s, {
      ttftMs: 400,
      updates: 6,
      gapMs: 100,
      toolCall: true,
      message: makeAssistantMessage({ model: "m1", output: 200 }),
    });
    assert.equal(s.latestStatus(), "400.0 tok/s · TTFT 0.4s");
  } finally {
    h.dispose();
  }
});

test("hot path writes zero statuses during 1000 message_update events and writes once on turn_end", () => {
  const h = createHarness();
  try {
    const s = h.openSession();
    s.fire("session_start");
    const baselineWrites = s.writes.length;

    const msg = makeAssistantMessage({ output: 1000 });
    s.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
    s.fire("message_start", { type: "message_start", message: msg });
    h.advance(200);
    s.fire("message_update", { type: "message_update", message: msg });
    for (let i = 0; i < 1000; i++) {
      h.advance(5);
      s.fire("message_update", { type: "message_update", message: msg });
    }
    s.fire("message_end", { type: "message_end", message: msg });

    // Strictly zero status writes during streaming.
    assert.equal(s.writes.length - baselineWrites, 0);

    s.fire("turn_end", { type: "turn_end", turnIndex: 0, message: msg, toolResults: [] });
    assert.equal(s.writes.length - baselineWrites, 1);
    assert.equal(s.latestStatus(), "200.2 tok/s · TTFT 0.2s");
    assert.equal(s.notifications.length, 0);
  } finally {
    h.dispose();
  }
});

test("multi-session state is isolated by sessionId and cleared on tree/shutdown", () => {
  const h = createHarness();
  try {
    const a = h.openSession();
    const b = h.openSession();
    a.fire("session_start");
    b.fire("session_start");

    const msgA = makeAssistantMessage({ model: "m-shared", output: 100 });
    const msgB = makeAssistantMessage({ model: "m-shared", output: 250 });

    // Interleave turns across session A and session B.
    a.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
    b.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
    a.fire("message_start", { type: "message_start", message: msgA });
    b.fire("message_start", { type: "message_start", message: msgB });
    h.advance(500);
    a.fire("message_update", { type: "message_update", message: msgA });
    b.fire("message_update", { type: "message_update", message: msgB });
    for (let i = 0; i < 6; i++) {
      h.advance(100);
      a.fire("message_update", { type: "message_update", message: msgA });
      b.fire("message_update", { type: "message_update", message: msgB });
    }
    a.fire("message_end", { type: "message_end", message: msgA });
    b.fire("message_end", { type: "message_end", message: msgB });
    a.fire("turn_end", { type: "turn_end", turnIndex: 0, message: msgA, toolResults: [] });
    b.fire("turn_end", { type: "turn_end", turnIndex: 0, message: msgB, toolResults: [] });

    assert.equal(a.latestStatus(), "200.0 tok/s · TTFT 0.5s");
    assert.equal(b.latestStatus(), "500.0 tok/s · TTFT 0.5s");

    // Shutting down session A must not clear session B.
    a.fire("session_shutdown");
    assert.equal(a.latestStatus(), undefined);
    assert.equal(b.latestStatus(), "500.0 tok/s · TTFT 0.5s");

    // Tree navigation clears session B's stale statusline.
    b.fire("session_tree");
    assert.equal(b.latestStatus(), undefined);
  } finally {
    h.dispose();
  }
});

test("/tps command handles help, set, reset, interactive config, and explicit validation errors", async () => {
  const h = createHarness();
  try {
    const s = h.openSession({
      // Move to tokens (row 4: 4x j), toggle on (Space), move up to ttft (3x k), toggle off (Enter), close (q).
      overlayInputs: ["j", "j", "j", "j", " ", "k", "k", "k", "\r", "q"],
    });
    s.fire("session_start");
    runStreamingTurn(h, s, {
      ttftMs: 1000,
      updates: 6,
      gapMs: 100,
      message: makeAssistantMessage({ input: 1200, output: 100 }),
    });
    assert.equal(s.latestStatus(), "200.0 tok/s · TTFT 1.0s");

    for (const flag of ["help", "--help", "-h"]) {
      await s.runCommand(flag);
      assert.equal(s.notifications.at(-1)?.type, "info");
      assert.match(s.notifications.at(-1)?.message ?? "", /Usage: \/tps/);
    }

    // Interactive /tps config toggles tokens on and ttft off, re-rendering live.
    await s.runCommand("config");
    assert.equal(s.latestStatus(), "200.0 tok/s · in 1.2K · out 100");

    // /tps set none hides statusline.
    await s.runCommand("set none");
    assert.equal(s.latestStatus(), undefined);

    // /tps reset restores default tps + ttft and cleans up config file.
    await s.runCommand("reset");
    assert.equal(s.latestStatus(), "200.0 tok/s · TTFT 1.0s");
    assert.equal(fs.existsSync(tpsConfigPath(h.agentDir)), false);

    // Validation errors fail explicitly without mutating statusline.
    await s.runCommand("set invalid_metric");
    assert.equal(s.notifications.at(-1)?.type, "error");
    assert.equal(s.latestStatus(), "200.0 tok/s · TTFT 1.0s");

    await s.runCommand("unknown-sub");
    assert.equal(s.notifications.at(-1)?.type, "error");

    // Broken JSON config fails loudly on session_start and blocks /tps config from overwriting it.
    fs.writeFileSync(tpsConfigPath(h.agentDir), "{ bad json", "utf8");
    const brokenSession = h.openSession();
    brokenSession.fire("session_start");
    assert.equal(brokenSession.notifications.at(-1)?.type, "error");
    await brokenSession.runCommand("config");
    assert.equal(brokenSession.notifications.at(-1)?.type, "error");
    assert.equal(fs.readFileSync(tpsConfigPath(h.agentDir), "utf8"), "{ bad json");

    // Non-interactive /tps config fails explicitly.
    fs.rmSync(tpsConfigPath(h.agentDir), { force: true });
    const headless = h.openSession({ hasUI: false });
    await headless.runCommand("config");
    assert.equal(headless.notifications.at(-1)?.type, "error");
  } finally {
    h.dispose();
  }
});

test("argument completions and formatting helpers work", () => {
  assert.equal(formatTokenCount(567), "567");
  assert.equal(formatTokenCount(1234), "1.2K");
  assert.equal(formatTokenCount(2000), "2K");
  assert.equal(formatTokenCount(1_500_000), "1.5M");
  assert.equal(formatDuration(1.24), "1.2s");
  assert.equal(formatDuration(65), "1m 5s");
  assert.equal(formatDuration(3665), "1h 1m");

  // Cost omitted cleanly when unavailable.
  const withoutCost = formatTpsStatus(
    {
      model: { provider: "p", modelId: "m" },
      tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 },
      timing: {
        ttftMs: 500,
        totalMs: 1000,
        generationMs: 500,
        streamMs: 500,
        stallMs: 0,
        stallCount: 0,
        messageCount: 1,
      },
      tps: 40,
      isPrimaryBranch: true,
      rateUsdPerMTokens: null,
    },
    ["tps", "cost"],
  );
  assert.equal(withoutCost, "40.0 tok/s");

  const h = createHarness();
  try {
    const topCompletions = h.command.getArgumentCompletions?.("se") ?? [];
    assert.deepEqual(
      topCompletions.map((item) => item.value),
      ["set "],
    );

    const metricCompletions = h.command.getArgumentCompletions?.("set tps,t") ?? [];
    assert.deepEqual(
      metricCompletions.map((item) => item.value),
      ["set tps,ttft", "set tps,tokens"],
    );
  } finally {
    h.dispose();
  }
});

test("config overlay keeps cursor position on in-place toggles and supports reset", () => {
  let savedMetrics: string[] = ["tps", "ttft"];
  let closed = false;
  let renders = 0;

  const overlay = createTpsConfigOverlay({
    theme: { fg: (_color, text) => text },
    requestRender: () => {
      renders++;
    },
    done: () => {
      closed = true;
    },
    initial: { metrics: ["tps", "ttft"] },
    persist: (next) => {
      savedMetrics = [...next.metrics];
      return { ok: true, config: next };
    },
  });

  // Move to `stall` (index 2) and toggle on; selection stays on `stall`.
  overlay.handleInput("j");
  overlay.handleInput("j");
  overlay.handleInput(" ");
  assert.deepEqual(savedMetrics, ["tps", "ttft", "stall"]);

  const linesAfterOn = overlay.render(72);
  assert.ok(linesAfterOn.some((line) => line.includes("› [x] stall")));

  // Pressing Space again toggles `stall` back off on the same row.
  overlay.handleInput(" ");
  assert.deepEqual(savedMetrics, ["tps", "ttft"]);
  const linesAfterOff = overlay.render(72);
  assert.ok(linesAfterOff.some((line) => line.includes("› [ ] stall")));

  // Reset restores defaults without moving the selection.
  overlay.handleInput(" ");
  overlay.handleInput("r");
  assert.deepEqual(savedMetrics, ["tps", "ttft"]);
  const linesAfterReset = overlay.render(72);
  assert.ok(linesAfterReset.some((line) => line.includes("› [ ] stall")));
  assert.ok(renders > 0);

  overlay.handleInput("q");
  assert.equal(closed, true);
});
