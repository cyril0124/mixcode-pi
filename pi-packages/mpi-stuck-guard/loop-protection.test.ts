import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { withLoopSession, type LoopProbeCall } from "../../test/helpers/stuck-loop-session.js";

const config = { streamWatchdogEnabled: false, doomLoop: { action: "deny" } };

function cycleNotices(session: AgentSession): AgentSession["messages"] {
  return session.messages.filter(
    (message) => message.role === "custom" && message.customType === "stuck-guard-cycle-loop",
  );
}

function cycleCalls(period: number, repetitions: number): LoopProbeCall[] {
  return Array.from({ length: period * repetitions }, (_, index) => ({
    toolName: index % period === 0 ? "loop_probe" : "other_probe",
    input: { operation: index % period, query: "inspect the same unchanged operation" },
  }));
}

/** Vary content and key order while repeatedly reporting the same operation. */
function progressCalls(count: number): LoopProbeCall[] {
  return Array.from({ length: count }, (_, index) => {
    const activeForm = `Inspecting the same operation for repeated progress updates, pass ${index}`;
    if (index % 2 === 0) {
      return { input: { taskId: "1", status: "in_progress", activeForm } };
    }
    return { input: { activeForm, status: "in_progress", taskId: "1" } };
  });
}

test("canonical arguments catch nested key permutations without changing arrays or string values", async () => {
  await withLoopSession(config, async ({ session, executed, prompt }) => {
    const first = { nested: { a: 1, b: [1, 2] }, text: "first value" };
    const reordered = { text: "first value", nested: { b: [1, 2], a: 1 } };
    await prompt([
      { input: first },
      { input: reordered },
      { input: first },
      { input: reordered },
      { input: first },
    ]);
    assert.deepEqual(executed, [first, reordered]);
    const failure = session.messages.find(
      (message) => message.role === "toolResult" && message.isError,
    );
    assert.ok(failure && failure.role === "toolResult");
    assert.match(JSON.stringify(failure.content), /identical input/);
    assert.equal(
      session.messages.filter((message) => message.role === "toolResult" && message.isError).length,
      3,
    );
    assert.equal(
      session.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) => block.type === "text" && block.text === "Probe sequence finished.",
          ),
      ),
      false,
    );
    await prompt([
      { input: { ...first, nested: { a: 1, b: [2, 1] } } },
      { input: { ...first, text: "second value" } },
    ]);
    assert.equal(executed.length, 4);
  });
});

test("distinct arguments after isolated identical-call blocks remain allowed without advisories", async () => {
  await withLoopSession(config, async ({ session, executed, prompt }) => {
    const variants = progressCalls(4);
    const sequence = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3];
    await prompt(sequence.map((index) => variants[index]!));
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 10);
    assert.equal(executed.length, 7);
    for (const index of [2, 5, 8]) {
      assert.equal(results[index]!.isError, true);
      assert.match(JSON.stringify(results[index]!.content), /stuck-guard: doom_loop/);
    }
    assert.equal(results[9]!.isError, false);
    assert.equal(
      session.messages.some((message) => message.role === "custom"),
      false,
    );
  });
});

test("repeated near-identical reads and varied work stay silent", async () => {
  await withLoopSession(config, async ({ directory, session, executed, prompt }) => {
    const contents = Array.from({ length: 100 }, (_, index) => `Source line ${index + 1}`).join(
      "\n",
    );
    const file = path.join(directory, "source-module.txt");
    await fs.writeFile(file, contents);
    await prompt([
      ...Array.from({ length: 10 }, (_, index) => ({
        toolName: "read",
        input: { path: file, offset: 1, limit: 20 + index },
      })),
      ...progressCalls(10),
    ]);
    assert.equal(executed.length, 10);
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 20);
    assert.ok(results.every((result) => !result.isError));
    assert.equal(
      session.messages.some((message) => message.role === "custom"),
      false,
    );
  });
});

for (const period of [2, 3, 4, 5, 6]) {
  test(`period-${period} cycles warn at three repetitions without blocking`, async () => {
    await withLoopSession(config, async ({ session, executed, prompt }) => {
      await prompt(cycleCalls(period, 3));
      assert.equal(executed.length, period * 3);
      const warnings = cycleNotices(session);
      assert.equal(warnings.length, 1);
      assert.match(JSON.stringify(warnings[0]), /3 repetitions/);
      assert.match(JSON.stringify(warnings[0]), new RegExp(`period ${period}`));
    });
  });
}

test("cycle reminders double and saturate without rotation spam; changed work breaks the cycle", async () => {
  await withLoopSession(config, async ({ session, executed, prompt }) => {
    await prompt(cycleCalls(2, 45));
    assert.equal(executed.length, 90);
    const warnings = cycleNotices(session);
    assert.equal(warnings.length, 5);
    for (const [index, count] of [3, 6, 12, 24, 32].entries()) {
      assert.match(JSON.stringify(warnings[index]), new RegExp(`${count} repetitions`));
    }
    await prompt(
      cycleCalls(2, 5).map((call, index) => ({
        ...call,
        input: { ...call.input, revision: index },
      })),
      "extension",
    );
    assert.equal(cycleNotices(session).length, 5);
    await prompt(cycleCalls(2, 3), "extension");
    assert.equal(cycleNotices(session).length, 6);
  });
});

test("real user input resets cycle history; extension input preserves it", async () => {
  for (const source of ["interactive", "rpc", "extension"] as const) {
    await withLoopSession(config, async ({ session, prompt }) => {
      await prompt(cycleCalls(2, 2));
      await prompt(cycleCalls(2, 1), source);
      assert.equal(cycleNotices(session).length, source === "extension" ? 1 : 0);
    });
  }
});

test("codemode nested cycles warn while paginated reads stay silent", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    await fs.writeFile(
      path.join(directory, "source.txt"),
      Array.from({ length: 5000 }, (_, index) => `Source line ${index + 1}`).join("\n"),
    );
    await prompt([
      {
        toolName: "codemode",
        input: {
          code: `
      for (let offset = 1; offset <= 2500; offset += 500) {
        text(await tools.read({ path: "source.txt", offset, limit: 500 }));
      }
      const results = await Promise.all([2501, 3001, 3501, 4001, 4501].map(offset =>
        tools.read({ path: "source.txt", offset, limit: 500 })));
      for (const result of results) text(result);
    `,
        },
      },
    ]);
    assert.equal(cycleNotices(session).length, 0);
    const result = session.messages.find(
      (message) => message.role === "toolResult" && message.toolName === "codemode",
    );
    assert.ok(result && result.role === "toolResult" && !result.isError);
    assert.match(JSON.stringify(result), /Source line 5000/);
    await prompt([
      {
        toolName: "codemode",
        input: {
          code: `
      for (let i = 0; i < 3; i++) {
        await tools.loop_probe({ payload: { operation: "read" } });
        await tools.other_probe({ payload: { operation: "check" } });
      }
      text("Cycle completed.");
    `,
        },
      },
    ]);
    assert.equal(cycleNotices(session).length, 1);
  });
});

test("cycle detection obeys allow and never opens ask dialogs", async () => {
  for (const action of ["allow", "ask"] as const) {
    await withLoopSession(
      { ...config, doomLoop: { action } },
      async ({ session, executed, prompt }) => {
        const dialogs: string[] = [];
        session.extensionRunner.setUIContext(
          {
            ...session.extensionRunner.getUIContext(),
            select: async (title) => {
              dialogs.push(title);
              return "Reject";
            },
          },
          "tui",
        );
        await prompt(cycleCalls(3, 8));
        assert.equal(executed.length, 24);
        assert.deepEqual(dialogs, []);
        assert.equal(cycleNotices(session).length, action === "allow" ? 0 : 2);
      },
    );
  }
});
