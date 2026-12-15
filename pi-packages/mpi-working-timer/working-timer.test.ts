import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  AssistantMessageComponent,
  initTheme,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import workingTimer, { formatClockTime, formatElapsed, WORKING_TIMER_STATUS_KEY } from "./index.js";

const DONE_TEXT = /^✔ done .+ at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

interface StatusWrite {
  key: string;
  text: string | undefined;
}

interface SessionHarness {
  session: SessionManager;
  writes: StatusWrite[];
  latest(): string | undefined;
  fire(event: string, payload?: unknown): void;
  emitIfHandled(event: string): void;
  invalidate(): void;
}

interface Harness extends SessionHarness {
  /** Bind another session to the same extension instance. */
  openSession(): SessionHarness;
  hasHandler(event: string): boolean;
  tick(): void;
  liveTickerCount(): number;
  advance(ms: number): void;
  dispose(): void;
}

/**
 * Registers the extension against a fake host: a controllable clock, an interval
 * registry, and a recording `setStatus`.
 */
function createHarness(startMs = 1_000_000, host: "mixcode" | "pi" = "mixcode"): Harness {
  const originalMixCode = process.env.MIXCODE;
  if (host === "mixcode") process.env.MIXCODE = "1";
  else delete process.env.MIXCODE;
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const tickers = new Map<number, () => void>();
  let nextTickerId = 1;
  let now = startMs;

  const realDateNow = Date.now;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;

  Date.now = () => now;
  globalThis.setInterval = ((fn: () => void) => {
    const id = nextTickerId++;
    tickers.set(id, fn);
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => {
    tickers.delete(id as number);
  }) as typeof clearInterval;

  const pi = {
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  workingTimer(pi);

  const openSession = (): SessionHarness => {
    const session = SessionManager.inMemory();
    const writes: StatusWrite[] = [];
    let stale = false;
    const assertActive = (): void => {
      if (stale) throw new Error("Extension runner is stale");
    };
    const ctx = {
      get sessionManager() {
        assertActive();
        return session;
      },
      get ui() {
        assertActive();
        return {
          setStatus: (key: string, text: string | undefined) => {
            writes.push({ key, text });
          },
        };
      },
    } as unknown as ExtensionContext;
    return {
      session,
      writes,
      latest: () => writes.at(-1)?.text,
      fire: (event, payload) => {
        const handler = handlers.get(event);
        assert.ok(handler, `no handler registered for ${event}`);
        handler(payload ?? {}, ctx);
      },
      emitIfHandled: (event) => {
        handlers.get(event)?.({}, ctx);
      },
      invalidate: () => {
        stale = true;
      },
    };
  };

  return {
    // Primary session keeps the single-session harness API used by most tests.
    ...openSession(),
    openSession,
    hasHandler: (event) => handlers.has(event),
    tick: () => {
      for (const fn of [...tickers.values()]) fn();
    },
    liveTickerCount: () => tickers.size,
    advance: (ms) => {
      now += ms;
    },
    dispose: () => {
      if (originalMixCode === undefined) delete process.env.MIXCODE;
      else process.env.MIXCODE = originalMixCode;
      Date.now = realDateNow;
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

test("restores the last visible message timestamp on the active branch despite a hidden tail", () => {
  const harness = createHarness(new Date(2026, 9, 9, 12).getTime());
  try {
    for (let index = 0; index < 32; index++) {
      harness.session.appendMessage({
        role: "user",
        content: `Question ${index}`,
        timestamp: new Date(2026, 9, 3, 15, 0, index).getTime(),
      });
      harness.session.appendMessage({
        ...fauxAssistantMessage(`Answer ${index}`),
        timestamp: new Date(2026, 9, 3, 15, 1, index).getTime(),
      });
    }
    const visibleId = harness.session.appendMessage({
      ...fauxAssistantMessage("Visible completed answer"),
      timestamp: new Date(2026, 9, 3, 15, 39).getTime(),
    });
    harness.session.appendMessage({
      ...fauxAssistantMessage("Abandoned branch answer"),
      timestamp: new Date(2026, 9, 8, 20).getTime(),
    });
    harness.session.branch(visibleId);
    harness.session.appendMessage({
      role: "custom",
      customType: "background-status",
      content: "Hidden later message",
      display: false,
      timestamp: new Date(2026, 9, 8, 21).getTime(),
    });
    harness.session.appendCustomMessageEntry("background-context", "Hidden entry", false);
    harness.session.appendMessage({
      role: "system",
      content: "Internal prompt update",
      timestamp: new Date(2026, 9, 8, 22).getTime(),
    });
    harness.session.appendMessage({
      ...fauxAssistantMessage("  "),
      timestamp: new Date(2026, 9, 8, 23).getTime(),
    });
    harness.session.appendMessage({ role: "user", content: "", timestamp: Date.now() });
    harness.session.appendCustomEntry("extension-state", { background: true });
    harness.session.appendSessionInfo("Restored conversation");
    harness.session.appendModelChange("faux", "faux");
    harness.session.appendUsage("cache_warm", "faux", "faux", fauxAssistantMessage("").usage);
    // Context edits change model input; the original answer remains visible in history.
    harness.session.appendContextEdit(visibleId, null);

    harness.fire("session_start");
    assert.equal(harness.latest(), "✔ done at 2026-10-03 15:39:00");
    assert.equal(harness.liveTickerCount(), 0);
    const restoredWrites = harness.writes.length;
    harness.advance(60_000);
    harness.tick();
    assert.equal(harness.writes.length, restoredWrites);
  } finally {
    harness.dispose();
  }
});

test("restores a tool result's timestamp only when its call is visible on the active branch", () => {
  const harness = createHarness();
  try {
    harness.session.appendMessage({
      ...fauxAssistantMessage([
        { type: "toolCall", id: "visible-call", name: "read", arguments: { path: "example.txt" } },
      ]),
      timestamp: new Date(2026, 9, 3, 15, 38).getTime(),
    });
    harness.session.appendMessage({
      role: "toolResult",
      toolCallId: "visible-call",
      toolName: "read",
      content: [{ type: "text", text: "Visible file content" }],
      isError: false,
      timestamp: new Date(2026, 9, 3, 15, 39).getTime(),
    });
    harness.session.appendMessage({
      role: "toolResult",
      toolCallId: "missing-call",
      toolName: "read",
      content: [{ type: "text", text: "Orphan result is not rendered" }],
      isError: false,
      timestamp: new Date(2026, 9, 3, 15, 40).getTime(),
    });
    harness.fire("session_start");
    assert.equal(harness.latest(), "✔ done at 2026-10-03 15:39:00");
  } finally {
    harness.dispose();
  }
});

test("MixCode restore ignores results whose tool call was compacted out of the displayed history", () => {
  const harness = createHarness(new Date(2026, 0, 3, 11).getTime(), "mixcode");
  try {
    harness.session.appendMessage({
      ...fauxAssistantMessage([
        {
          type: "toolCall",
          id: "compacted-call",
          name: "read",
          arguments: { path: "example.txt" },
        },
      ]),
      timestamp: new Date(2026, 0, 1, 12).getTime(),
    });
    const keptId = harness.session.appendMessage({
      role: "user",
      content: "Retained question",
      timestamp: new Date(2026, 0, 2, 12).getTime(),
    });
    const summaryId = harness.session.appendCompaction("Visible summary", keptId, 42_000);
    const summary = harness.session.getEntry(summaryId);
    assert.ok(summary);
    harness.session.appendMessage({
      role: "toolResult",
      toolCallId: "compacted-call",
      toolName: "read",
      content: [{ type: "text", text: "Result after compaction" }],
      isError: false,
      timestamp: new Date(2026, 0, 3, 12).getTime(),
    });
    harness.fire("session_start");
    assert.equal(
      harness.latest(),
      `✔ done at ${new Date(summary.timestamp).toLocaleString("sv-SE", { hour12: false })}`,
    );
  } finally {
    harness.dispose();
  }
});

for (const host of ["mixcode", "pi"] as const) {
  test(`${host} restoration matches the visibility of empty redacted thinking`, () => {
    const harness = createHarness(undefined, host);
    try {
      harness.session.appendMessage({
        role: "user",
        content: "Visible question",
        timestamp: new Date(2026, 0, 1, 12).getTime(),
      });
      const message = {
        ...fauxAssistantMessage([{ type: "thinking", thinking: "", redacted: true }]),
        timestamp: new Date(2026, 0, 2, 12).getTime(),
      };
      harness.session.appendMessage(message);
      if (host === "pi") {
        initTheme("dark");
        assert.deepEqual(new AssistantMessageComponent(message).render(80), []);
      }
      harness.fire("session_start");
      assert.equal(
        harness.latest(),
        host === "mixcode" ? "✔ done at 2026-01-02 12:00:00" : "✔ done at 2026-01-01 12:00:00",
      );
    } finally {
      harness.dispose();
    }
  });

  test(`${host} restoration matches repeated tool result visibility`, () => {
    const harness = createHarness(undefined, host);
    try {
      harness.session.appendMessage({
        ...fauxAssistantMessage([
          {
            type: "toolCall",
            id: "repeated-call",
            name: "read",
            arguments: { path: "example.txt" },
          },
        ]),
        timestamp: new Date(2026, 0, 1, 12).getTime(),
      });
      for (const day of [2, 3]) {
        harness.session.appendMessage({
          role: "toolResult",
          toolCallId: "repeated-call",
          toolName: "read",
          content: [{ type: "text", text: `Result ${day}` }],
          isError: false,
          timestamp: new Date(2026, 0, day, 12).getTime(),
        });
      }
      harness.fire("session_start");
      assert.equal(
        harness.latest(),
        host === "mixcode" ? "✔ done at 2026-01-03 12:00:00" : "✔ done at 2026-01-02 12:00:00",
      );
    } finally {
      harness.dispose();
    }
  });

  test(`${host} restoration matches tool result visibility across compaction`, () => {
    const harness = createHarness(undefined, host);
    try {
      harness.session.appendMessage({
        ...fauxAssistantMessage([
          {
            type: "toolCall",
            id: "compacted-call",
            name: "read",
            arguments: { path: "example.txt" },
          },
        ]),
        timestamp: new Date(2026, 0, 1, 12).getTime(),
      });
      const keptId = harness.session.appendMessage({
        role: "user",
        content: "Retained question",
        timestamp: new Date(2026, 0, 2, 12).getTime(),
      });
      const summaryId = harness.session.appendCompaction(
        "Compacted earlier tool call",
        keptId,
        42_000,
      );
      const summary = harness.session.getEntry(summaryId);
      assert.ok(summary);
      harness.session.appendMessage({
        role: "toolResult",
        toolCallId: "compacted-call",
        toolName: "read",
        content: [{ type: "text", text: "Result after compaction" }],
        isError: false,
        timestamp: new Date(2026, 0, 3, 12).getTime(),
      });
      harness.fire("session_start");
      assert.equal(
        harness.latest(),
        host === "mixcode"
          ? `✔ done at ${new Date(summary.timestamp).toLocaleString("sv-SE", { hour12: false })}`
          : "✔ done at 2026-01-02 12:00:00",
      );
    } finally {
      harness.dispose();
    }
  });

  for (const stopReason of ["aborted", "error"] as const) {
    test(`${host} restoration matches tool results after an ${stopReason} assistant`, () => {
      const harness = createHarness(undefined, host);
      try {
        harness.session.appendMessage({
          ...fauxAssistantMessage(
            [
              {
                type: "toolCall",
                id: "failed-call",
                name: "read",
                arguments: { path: "example.txt" },
              },
            ],
            { stopReason, errorMessage: "Interrupted tool call" },
          ),
          timestamp: new Date(2026, 0, 1, 12).getTime(),
        });
        harness.session.appendMessage({
          role: "toolResult",
          toolCallId: "failed-call",
          toolName: "read",
          content: [{ type: "text", text: "Unmatched result in Pi" }],
          isError: false,
          timestamp: new Date(2026, 0, 2, 12).getTime(),
        });
        harness.fire("session_start");
        assert.equal(
          harness.latest(),
          host === "mixcode" ? "✔ done at 2026-01-02 12:00:00" : "✔ done at 2026-01-01 12:00:00",
        );
      } finally {
        harness.dispose();
      }
    });
  }

  test(`${host} restoration matches user images without text`, () => {
    const harness = createHarness(undefined, host);
    try {
      harness.session.appendMessage({
        ...fauxAssistantMessage("Visible answer"),
        timestamp: new Date(2026, 0, 1, 12).getTime(),
      });
      harness.session.appendMessage({
        role: "user",
        content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
        timestamp: new Date(2026, 0, 2, 12).getTime(),
      });
      harness.fire("session_start");
      assert.equal(
        harness.latest(),
        host === "mixcode" ? "✔ done at 2026-01-02 12:00:00" : "✔ done at 2026-01-01 12:00:00",
      );
    } finally {
      harness.dispose();
    }
  });

  test(`${host} restoration matches an assistant error without content`, () => {
    const harness = createHarness(undefined, host);
    try {
      harness.session.appendMessage({
        role: "user",
        content: "Visible question",
        timestamp: new Date(2026, 0, 1, 12).getTime(),
      });
      const message = {
        ...fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider failed" }),
        timestamp: new Date(2026, 0, 2, 12).getTime(),
      };
      harness.session.appendMessage(message);
      if (host === "pi") {
        initTheme("dark");
        assert.match(
          new AssistantMessageComponent(message).render(80).join("\n"),
          /Provider failed/,
        );
      }
      harness.fire("session_start");
      assert.equal(
        harness.latest(),
        host === "mixcode" ? "✔ done at 2026-01-01 12:00:00" : "✔ done at 2026-01-02 12:00:00",
      );
    } finally {
      harness.dispose();
    }
  });
}

test("restores a visible custom message's own timestamp", () => {
  const harness = createHarness();
  try {
    harness.session.appendMessage({
      role: "custom",
      customType: "visible-status",
      content: "Shown completion notice",
      display: true,
      timestamp: new Date(2026, 0, 9, 4, 5, 6).getTime(),
    });
    harness.session.appendCustomMessageEntry("background-context", "Hidden context", false);
    harness.fire("session_start");
    assert.equal(harness.latest(), "✔ done at 2026-01-09 04:05:06");
  } finally {
    harness.dispose();
  }
});

for (const kind of ["custom_message", "compaction", "branch_summary"] as const) {
  test(`restores the message timestamp from a visible ${kind} entry`, () => {
    const harness = createHarness();
    try {
      const userId = harness.session.appendMessage({
        role: "user",
        content: "Earlier question",
        timestamp: 1,
      });
      let entryId: string;
      if (kind === "custom_message") {
        entryId = harness.session.appendCustomMessageEntry("visible-note", "Shown notice", true);
      } else if (kind === "compaction") {
        entryId = harness.session.appendCompaction("Visible summary", userId, 42_000);
      } else {
        entryId = harness.session.branchWithSummary(userId, "Visible branch summary");
      }
      const entry = harness.session.getEntry(entryId);
      assert.ok(entry);
      const expectedClock = new Date(entry.timestamp).toLocaleString("sv-SE", { hour12: false });
      harness.session.appendSessionInfo("Newer metadata");
      harness.fire("session_start");
      assert.equal(harness.latest(), `✔ done at ${expectedClock}`);
    } finally {
      harness.dispose();
    }
  });
}

test("tree navigation restores the selected branch and a subsequent run keeps its timing", () => {
  const harness = createHarness(new Date(2026, 9, 9, 12).getTime());
  try {
    const firstId = harness.session.appendMessage({
      ...fauxAssistantMessage("First answer"),
      timestamp: new Date(2026, 9, 3, 15, 39).getTime(),
    });
    harness.session.appendMessage({
      ...fauxAssistantMessage("Second answer"),
      timestamp: new Date(2026, 9, 4, 16, 40).getTime(),
    });
    harness.fire("session_start");
    assert.equal(harness.latest(), "✔ done at 2026-10-04 16:40:00");
    harness.session.branch(firstId);
    harness.fire("session_tree");
    assert.equal(harness.latest(), "✔ done at 2026-10-03 15:39:00");
    assert.equal(harness.liveTickerCount(), 0);

    harness.fire("agent_start");
    harness.advance(3_000);
    harness.tick();
    assert.equal(harness.latest(), "⏱ 3s · 3s idle");
    harness.fire("message_update");
    assert.equal(harness.latest(), "⏱ 3s · 0s idle");
    harness.advance(2_000);
    harness.fire("agent_settled");
    assert.equal(harness.latest(), "✔ done 5s at 2026-10-09 12:00:05");
    assert.equal(harness.liveTickerCount(), 0);
    harness.fire("session_shutdown");
    assert.equal(harness.latest(), undefined);
  } finally {
    harness.dispose();
  }
});

test("a history containing only hidden messages and state has no restored done time", () => {
  const harness = createHarness();
  try {
    harness.session.appendMessage({ role: "system", content: "Prompt", timestamp: 1 });
    harness.session.appendCustomMessageEntry("hidden-note", "Internal context", false);
    harness.session.appendCustomEntry("state", { ready: true });
    harness.session.appendMessage({ ...fauxAssistantMessage(""), timestamp: 2 });
    harness.fire("session_start");
    assert.equal(harness.latest(), undefined);
    assert.equal(harness.liveTickerCount(), 0);
  } finally {
    harness.dispose();
  }
});

test("holds the running clock across agent loops and settles it once agent_settled arrives", () => {
  const harness = createHarness();
  try {
    harness.fire("session_start");
    assert.equal(harness.latest(), undefined);

    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 0s · 0s idle");

    harness.advance(3_000);
    harness.fire("tool_execution_start");
    assert.equal(harness.latest(), "⏱ 3s · 0s idle");

    // An auto-retry / compaction / continuation run ends one agent loop without
    // ending the run: the clock keeps counting into the next loop.
    harness.emitIfHandled("agent_end");
    assert.equal(harness.latest(), "⏱ 3s · 0s idle");

    harness.advance(2_000);
    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 5s · 0s idle");

    harness.fire("agent_settled");
    assert.match(harness.latest() ?? "", DONE_TEXT);
    assert.ok(harness.latest()?.startsWith("✔ done 5s at "), harness.latest());
    assert.equal(harness.liveTickerCount(), 0);

    // The next run starts a fresh clock.
    harness.advance(1_000);
    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 0s · 0s idle");
  } finally {
    harness.dispose();
  }
});

test("aborted settlement shows the cancellation and stops the ticker", () => {
  const harness = createHarness();
  try {
    harness.fire("session_start");
    harness.fire("agent_start");
    harness.advance(4_000);
    harness.fire("agent_settled", { aborted: true });

    assert.equal(harness.latest(), `✋ aborted 4s at ${formatClockTime(1_004_000)}`);
    assert.equal(harness.liveTickerCount(), 0);

    harness.advance(1_000);
    harness.fire("agent_start");
    harness.advance(2_000);
    harness.fire("agent_settled", { aborted: false });
    assert.equal(harness.latest(), `✔ done 2s at ${formatClockTime(1_007_000)}`);
  } finally {
    harness.dispose();
  }
});

test("averages completed assistant messages within one run without counting other events", () => {
  const harness = createHarness();
  try {
    const assistant = fauxAssistantMessage("Answer");
    const user: AgentMessage = { role: "user", content: "Question", timestamp: 1 };
    const toolResult: AgentMessage = {
      role: "toolResult",
      toolCallId: "example-call",
      toolName: "read",
      content: [],
      isError: false,
      timestamp: 2,
    };

    harness.fire("session_start");
    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 0s · 0s idle");

    harness.fire("message_start", { message: user });
    harness.advance(2_000);
    harness.fire("message_end", { message: user });
    harness.fire("message_start", { message: assistant });
    harness.advance(2_000);
    harness.fire("message_update");
    harness.advance(1_000);
    harness.fire("message_end", { message: assistant });
    assert.equal(harness.latest(), "⏱ 5s · avg 3s/msg · 1s idle");

    harness.fire("tool_execution_start");
    harness.fire("message_start", { message: toolResult });
    harness.advance(8_000);
    harness.fire("message_end", { message: toolResult });
    harness.fire("tool_execution_end");
    assert.equal(harness.latest(), "⏱ 13s · avg 3s/msg · 0s idle");

    harness.fire("message_start", { message: assistant });
    harness.advance(5_000);
    harness.fire("message_end", { message: assistant });
    harness.fire("agent_settled");
    assert.equal(harness.latest(), `✔ done 18s · avg 4s/msg at ${formatClockTime(1_018_000)}`);
    assert.equal(harness.liveTickerCount(), 0);

    harness.advance(1_000);
    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 0s · 0s idle");
    harness.fire("message_start", { message: assistant });
    harness.advance(7_000);
    harness.fire("message_end", { message: assistant });
    harness.fire("agent_settled");
    assert.equal(harness.latest(), `✔ done 7s · avg 7s/msg at ${formatClockTime(1_026_000)}`);
  } finally {
    harness.dispose();
  }
});

for (const host of ["mixcode", "pi"] as const) {
  test(`${host} times model requests before and during streaming`, () => {
    const harness = createHarness(undefined, host);
    try {
      const assistant = fauxAssistantMessage("Streaming reply");
      assert.equal(harness.hasHandler("context"), false);
      harness.fire("session_start");
      harness.fire("agent_start");
      assert.equal(harness.latest(), "⏱ 0s · 0s idle");
      harness.fire("turn_start");

      harness.advance(2_500);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 2s · avg 2s/msg · 2s idle");
      harness.fire("message_start", { message: assistant });
      assert.equal(harness.latest(), "⏱ 2s · avg 2s/msg · 2s idle");
      harness.advance(1_500);
      harness.fire("message_update");
      assert.equal(harness.latest(), "⏱ 4s · avg 4s/msg · 0s idle");
      harness.fire("message_end", { message: assistant });
      harness.fire("tool_execution_start");
      harness.advance(6_000);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 10s · avg 4s/msg · 6s idle");
      harness.fire("tool_execution_end");

      harness.emitIfHandled("agent_end");
      harness.fire("agent_start");
      assert.equal(harness.latest(), "⏱ 10s · avg 4s/msg · 0s idle");
      assert.equal(harness.liveTickerCount(), 1);
      harness.fire("turn_start");
      assert.equal(harness.latest(), "⏱ 10s · avg 2s/msg · 0s idle");
      harness.advance(6_000);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 16s · avg 5s/msg · 6s idle");
      harness.fire("message_start", { message: assistant });
      harness.advance(2_000);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 18s · avg 6s/msg · 8s idle");
      harness.fire("message_end", { message: assistant });
      harness.fire("message_end", { message: assistant });
      harness.fire("agent_settled");
      assert.equal(harness.latest(), `✔ done 18s · avg 6s/msg at ${formatClockTime(1_018_000)}`);

      harness.advance(1_000);
      harness.fire("agent_start");
      assert.equal(harness.latest(), "⏱ 0s · 0s idle");
      harness.fire("message_start", { message: assistant });
      harness.advance(10_000);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 10s · avg 10s/msg · 10s idle");
      harness.advance(2_000);
      harness.fire("message_update");
      assert.equal(harness.latest(), "⏱ 12s · avg 12s/msg · 0s idle");
      harness.fire("message_end", { message: assistant });
      harness.fire("agent_settled");
      assert.equal(harness.latest(), `✔ done 12s · avg 12s/msg at ${formatClockTime(1_031_000)}`);

      harness.fire("agent_start");
      harness.fire("turn_start");
      harness.advance(9_000);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 9s · avg 9s/msg · 9s idle");
      harness.fire("agent_settled");
      assert.equal(harness.latest(), `✔ done 9s at ${formatClockTime(1_040_000)}`);
      assert.equal(harness.liveTickerCount(), 0);
      assert.deepEqual(harness.session.getBranch(), []);
      const writesAfterSettlement = harness.writes.length;
      harness.advance(5_000);
      harness.tick();
      assert.equal(harness.writes.length, writesAfterSettlement);
    } finally {
      harness.dispose();
    }
  });
}

test("ignores incomplete messages and resets only the navigated session's average", () => {
  const harness = createHarness();
  try {
    const first = harness.openSession();
    const second = harness.openSession();
    const assistant = fauxAssistantMessage("Answer");
    const firstAnswerId = first.session.appendMessage({ ...assistant, timestamp: 1_000_000 });
    first.session.appendMessage({ ...assistant, timestamp: 1_000_001 });
    first.fire("session_start");
    second.fire("session_start");
    first.fire("agent_start");
    second.fire("agent_start");

    first.fire("message_end", { message: assistant });
    first.fire("message_start", { message: assistant });
    harness.advance(2_000);
    second.fire("message_start", { message: assistant });
    harness.advance(3_000);
    first.fire("message_end", { message: assistant });
    assert.equal(first.latest(), "⏱ 5s · avg 5s/msg · 5s idle");

    harness.advance(1_000);
    second.fire("message_end", { message: assistant });
    second.fire("agent_settled");
    assert.equal(second.latest(), `✔ done 6s · avg 4s/msg at ${formatClockTime(1_006_000)}`);

    first.fire("message_start", { message: assistant });
    first.session.branch(firstAnswerId);
    first.fire("session_tree");
    assert.equal(first.latest(), `✔ done at ${formatClockTime(1_000_000)}`);
    assert.equal(second.latest(), `✔ done 6s · avg 4s/msg at ${formatClockTime(1_006_000)}`);
    assert.equal(harness.liveTickerCount(), 0);

    first.fire("agent_start");
    assert.equal(first.latest(), "⏱ 0s · 0s idle");
    first.fire("agent_settled");
    first.fire("session_start");
    assert.equal(first.latest(), `✔ done at ${formatClockTime(1_000_000)}`);
  } finally {
    harness.dispose();
  }
});

test("keeps exactly one ticker per run and stops it on agent_settled", () => {
  const harness = createHarness();
  try {
    harness.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 1);

    harness.advance(1_000);
    harness.tick();
    assert.equal(harness.latest(), "⏱ 1s · 1s idle");

    // A second agent_start in the same run replaces the ticker instead of stacking.
    harness.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 1);

    harness.advance(4_000);
    harness.fire("agent_settled");
    assert.equal(harness.liveTickerCount(), 0);
    assert.ok(harness.latest()?.startsWith("✔ done 5s at "), harness.latest());

    // An idle session schedules no further renders.
    const writesAfterEnd = harness.writes.length;
    harness.advance(10_000);
    harness.tick();
    assert.equal(harness.writes.length, writesAfterEnd);
  } finally {
    harness.dispose();
  }
});

test("keeps one instance's concurrent sessions on separate clocks and tickers", () => {
  const harness = createHarness();
  try {
    const first = harness.openSession();
    const second = harness.openSession();
    first.fire("session_start");
    second.fire("session_start");

    harness.advance(2_000);
    first.fire("agent_start");
    harness.advance(5_000);
    harness.tick();
    assert.equal(first.latest(), "⏱ 5s · 5s idle");

    second.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 2);
    assert.equal(second.latest(), "⏱ 0s · 0s idle");

    harness.advance(3_000);
    harness.tick();
    assert.equal(first.latest(), "⏱ 8s · 8s idle");
    assert.equal(second.latest(), "⏱ 3s · 3s idle");

    first.fire("agent_settled");
    assert.equal(harness.liveTickerCount(), 1);
    assert.match(first.latest() ?? "", /^✔ done 8s at /);
    harness.advance(1_000);
    harness.tick();
    assert.equal(second.latest(), "⏱ 4s · 4s idle");
  } finally {
    harness.dispose();
  }
});

test("session_shutdown clears only its own footer entry and ticker", () => {
  const harness = createHarness();
  try {
    const first = harness.openSession();
    const second = harness.openSession();
    first.fire("agent_start");
    second.fire("agent_start");
    harness.advance(2_000);
    second.fire("agent_settled");

    first.fire("session_shutdown");
    assert.equal(first.latest(), undefined);
    assert.ok(second.latest()?.startsWith("✔ done 2s at "), second.latest());
    assert.equal(harness.liveTickerCount(), 0);
  } finally {
    harness.dispose();
  }
});

test("clears the footer entry and the ticker on session boundaries", () => {
  const harness = createHarness();
  try {
    harness.fire("agent_start");
    harness.advance(2_000);
    harness.fire("agent_settled");
    assert.ok(harness.latest()?.startsWith("✔ done 2s at "), harness.latest());

    harness.fire("session_start");
    assert.equal(harness.latest(), undefined);

    harness.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 1);
    harness.fire("session_shutdown");
    assert.equal(harness.latest(), undefined);
    assert.equal(harness.liveTickerCount(), 0);
  } finally {
    harness.dispose();
  }
});

test("writes every status under the documented key", () => {
  const harness = createHarness();
  try {
    harness.fire("agent_start");
    harness.advance(61_000);
    harness.fire("tool_execution_end");
    harness.fire("agent_settled");
    assert.deepEqual(
      harness.writes.map((write) => write.key),
      [WORKING_TIMER_STATUS_KEY, WORKING_TIMER_STATUS_KEY, WORKING_TIMER_STATUS_KEY],
    );
    assert.ok(harness.latest()?.startsWith("✔ done 1m 01s at "), harness.latest());
  } finally {
    harness.dispose();
  }
});

test("skips redundant setStatus writes when rendered text is unchanged", () => {
  const harness = createHarness();
  try {
    harness.fire("agent_start");
    harness.fire("turn_start");
    const writesAfterTurnStart = harness.writes.length;

    for (let i = 0; i < 20; i++) {
      harness.advance(20);
      harness.fire("message_update");
    }
    assert.equal(harness.writes.length, writesAfterTurnStart);

    harness.advance(600);
    harness.fire("message_update");
    assert.equal(harness.writes.length, writesAfterTurnStart + 1);
    assert.equal(harness.latest(), "⏱ 1s · avg 1s/msg · 0s idle");
  } finally {
    harness.dispose();
  }
});

test("excludes error/aborted assistant messages and resets dangling turn timing", () => {
  const harness = createHarness();
  try {
    const errorMsg = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429" });
    const abortedMsg = fauxAssistantMessage("", { stopReason: "aborted" });
    const okMsg = fauxAssistantMessage("Done");

    harness.fire("agent_start");
    harness.fire("turn_start");
    harness.advance(2_000);
    harness.fire("message_end", { message: errorMsg });
    assert.equal(harness.latest(), "⏱ 2s · 2s idle");

    // Dangling turn without message_end must not bleed into the next turn's sample.
    harness.fire("turn_start");
    harness.advance(4_000);
    harness.fire("turn_start");
    harness.advance(3_000);
    harness.fire("message_end", { message: okMsg });
    assert.equal(harness.latest(), "⏱ 9s · avg 3s/msg · 3s idle");

    harness.fire("turn_start");
    harness.advance(5_000);
    harness.fire("message_end", { message: abortedMsg });
    harness.fire("agent_settled", { aborted: true });
    assert.equal(harness.latest(), `✋ aborted 14s · avg 3s/msg at ${formatClockTime(1_014_000)}`);
  } finally {
    harness.dispose();
  }
});

test("stops ticking cleanly when the captured context becomes stale", () => {
  const harness = createHarness();
  try {
    harness.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 1);

    harness.invalidate();
    harness.advance(1_000);
    assert.doesNotThrow(() => harness.tick());
    assert.equal(harness.liveTickerCount(), 0);
  } finally {
    harness.dispose();
  }
});

test("formats the finish stamp as a local YYYY-MM-DD HH:MM:SS clock", () => {
  // Both the construction and the formatting use local time, so this holds in any TZ.
  assert.equal(formatClockTime(new Date(2026, 9, 3, 15, 39, 0).getTime()), "2026-10-03 15:39:00");
  assert.equal(formatClockTime(new Date(2026, 0, 9, 4, 5, 6).getTime()), "2026-01-09 04:05:06");
});

test("formats durations with mixed units", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(999), "0s");
  assert.equal(formatElapsed(59_999), "59s");
  assert.equal(formatElapsed(60_000), "1m 00s");
  assert.equal(formatElapsed(7_200_000), "2h 00m 00s");
});
