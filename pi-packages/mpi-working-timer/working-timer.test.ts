import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import workingTimer, { formatClockTime, formatElapsed, WORKING_TIMER_STATUS_KEY } from "./index.js";

const DONE_TEXT = /^✓ .+ · \d{2}:\d{2}$/;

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
    assert.equal(harness.latest(), "10-03 15:39");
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
    assert.equal(harness.latest(), "10-03 15:39");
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
      new Date(summary.timestamp).toLocaleString("sv-SE", { hour12: false }).slice(5, 16),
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
      assert.equal(harness.latest(), host === "mixcode" ? "01-02 12:00" : "01-01 12:00");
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
      assert.equal(harness.latest(), host === "mixcode" ? "01-03 12:00" : "01-02 12:00");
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
          ? new Date(summary.timestamp).toLocaleString("sv-SE", { hour12: false }).slice(5, 16)
          : "01-02 12:00",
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
        assert.equal(harness.latest(), host === "mixcode" ? "01-02 12:00" : "01-01 12:00");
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
      assert.equal(harness.latest(), host === "mixcode" ? "01-02 12:00" : "01-01 12:00");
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
      assert.equal(harness.latest(), host === "mixcode" ? "01-01 12:00" : "01-02 12:00");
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
    assert.equal(harness.latest(), "01-09 04:05");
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
      assert.equal(harness.latest(), expectedClock.slice(5, 16));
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
    assert.equal(harness.latest(), "10-04 16:40");
    harness.session.branch(firstId);
    harness.fire("session_tree");
    assert.equal(harness.latest(), "10-03 15:39");
    assert.equal(harness.liveTickerCount(), 0);

    harness.fire("agent_start");
    harness.advance(3_000);
    harness.tick();
    assert.equal(harness.latest(), "⏱ 3s");
    harness.fire("message_update");
    assert.equal(harness.latest(), "⏱ 3s");
    harness.advance(2_000);
    harness.fire("agent_settled");
    assert.equal(harness.latest(), "✓ 5s · 12:00");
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
    assert.equal(harness.latest(), "⏱ 0s");

    harness.advance(3_000);
    harness.fire("tool_execution_start");
    assert.equal(harness.latest(), "⏱ 3s");

    // An auto-retry / compaction / continuation run ends one agent loop without
    // ending the run: the clock keeps counting into the next loop.
    harness.emitIfHandled("agent_end");
    assert.equal(harness.latest(), "⏱ 3s");

    harness.advance(2_000);
    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 5s");

    harness.fire("agent_settled");
    assert.match(harness.latest() ?? "", DONE_TEXT);
    assert.ok(harness.latest()?.startsWith("✓ 5s · "), harness.latest());
    assert.equal(harness.liveTickerCount(), 0);

    // The next run starts a fresh clock.
    harness.advance(1_000);
    harness.fire("agent_start");
    assert.equal(harness.latest(), "⏱ 0s");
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

    assert.equal(harness.latest(), "× aborted 4s");
    assert.equal(harness.liveTickerCount(), 0);

    harness.advance(1_000);
    harness.fire("agent_start");
    harness.advance(2_000);
    harness.fire("agent_settled", { aborted: false });
    assert.equal(harness.latest(), `✓ 2s · ${formatClockTime(1_007_000)}`);
  } finally {
    harness.dispose();
  }
});

for (const host of ["mixcode", "pi"] as const) {
  test(`${host} shows idle after 30 seconds and clears it on activity`, () => {
    const harness = createHarness(undefined, host);
    try {
      assert.equal(harness.hasHandler("context"), false);
      harness.fire("agent_start");
      for (const event of [
        "turn_start",
        "message_update",
        "tool_execution_start",
        "tool_execution_end",
      ]) {
        harness.advance(29_999);
        harness.tick();
        assert.doesNotMatch(harness.latest() ?? "", /idle/);
        harness.advance(1);
        harness.tick();
        assert.match(harness.latest() ?? "", / · 30s idle$/);
        harness.fire(event);
        assert.doesNotMatch(harness.latest() ?? "", /idle/);
      }
      harness.advance(35_000);
      harness.tick();
      assert.equal(harness.latest(), "⏱ 2m 35s · 35s idle");
      harness.fire("agent_settled");
      assert.equal(harness.latest(), `✓ 2m 35s · ${formatClockTime(1_155_000)}`);
      assert.equal(harness.liveTickerCount(), 0);
      assert.deepEqual(harness.session.getBranch(), []);
    } finally {
      harness.dispose();
    }
  });
}

test("restoring one session leaves the other session's finished time intact", () => {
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

    harness.advance(2_000);
    harness.advance(3_000);
    harness.tick();
    assert.equal(first.latest(), "⏱ 5s");

    harness.advance(1_000);
    second.fire("agent_settled");
    assert.equal(second.latest(), `✓ 6s · ${formatClockTime(1_006_000)}`);

    first.session.branch(firstAnswerId);
    first.fire("session_tree");
    assert.equal(
      first.latest(),
      new Date(1_000_000).toLocaleString("sv-SE", { hour12: false }).slice(5, 16),
    );
    assert.equal(second.latest(), `✓ 6s · ${formatClockTime(1_006_000)}`);
    assert.equal(harness.liveTickerCount(), 0);

    first.fire("agent_start");
    assert.equal(first.latest(), "⏱ 0s");
    first.fire("agent_settled");
    first.fire("session_start");
    assert.equal(
      first.latest(),
      new Date(1_000_000).toLocaleString("sv-SE", { hour12: false }).slice(5, 16),
    );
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
    assert.equal(harness.latest(), "⏱ 1s");

    // A second agent_start in the same run replaces the ticker instead of stacking.
    harness.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 1);

    harness.advance(4_000);
    harness.fire("agent_settled");
    assert.equal(harness.liveTickerCount(), 0);
    assert.ok(harness.latest()?.startsWith("✓ 5s · "), harness.latest());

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
    assert.equal(first.latest(), "⏱ 5s");

    second.fire("agent_start");
    assert.equal(harness.liveTickerCount(), 2);
    assert.equal(second.latest(), "⏱ 0s");

    harness.advance(3_000);
    harness.tick();
    assert.equal(first.latest(), "⏱ 8s");
    assert.equal(second.latest(), "⏱ 3s");

    first.fire("agent_settled");
    assert.equal(harness.liveTickerCount(), 1);
    assert.match(first.latest() ?? "", /^✓ 8s · /);
    harness.advance(1_000);
    harness.tick();
    assert.equal(second.latest(), "⏱ 4s");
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
    assert.ok(second.latest()?.startsWith("✓ 2s · "), second.latest());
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
    assert.ok(harness.latest()?.startsWith("✓ 2s · "), harness.latest());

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
    assert.ok(harness.latest()?.startsWith("✓ 1m 01s · "), harness.latest());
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
    assert.equal(harness.latest(), "⏱ 1s");
  } finally {
    harness.dispose();
  }
});

test("cancelling a silent run clears the idle suffix", () => {
  const harness = createHarness();
  try {
    harness.fire("agent_start");
    harness.advance(65_000);
    harness.tick();
    assert.equal(harness.latest(), "⏱ 1m 05s · 1m 05s idle");
    harness.fire("agent_settled", { aborted: true });
    assert.equal(harness.latest(), "× aborted 1m 05s");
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

test("formats the finish stamp as a local HH:MM clock", () => {
  // Both the construction and the formatting use local time, so this holds in any TZ.
  assert.equal(formatClockTime(new Date(2026, 9, 3, 15, 39, 0).getTime()), "15:39");
  assert.equal(formatClockTime(new Date(2026, 0, 9, 4, 5, 6).getTime()), "04:05");
});

test("formats durations with mixed units", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(999), "0s");
  assert.equal(formatElapsed(59_999), "59s");
  assert.equal(formatElapsed(60_000), "1m 00s");
  assert.equal(formatElapsed(7_200_000), "2h 00m 00s");
});
