import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { withLoopSession, type LoopProbeCall } from "../../test/helpers/stuck-loop-session.js";

const config = { streamWatchdogEnabled: false, doomLoop: { action: "deny" } };

function notices(session: AgentSession, kind: "similar" | "cycle"): AgentSession["messages"] {
  return session.messages.filter(
    (message) => message.role === "custom" && message.customType === `stuck-guard-${kind}-loop`,
  );
}

function cycleCalls(period: number, repetitions: number): LoopProbeCall[] {
  return Array.from({ length: period * repetitions }, (_, index) => ({
    toolName: index % period === 0 ? "loop_probe" : "other_probe",
    input: { operation: index % period, query: "inspect the same unchanged operation" },
  }));
}

function similarCalls(count: number): LoopProbeCall[] {
  return Array.from({ length: count }, (_, index) => ({
    input: {
      taskId: "1",
      status: "in_progress",
      activeForm: `Inspecting the same unchanged task, pass ${index}`,
    },
  }));
}

test("mixed-file scans and overlapping pages return new evidence without reminders", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    const scans = [
      { path: "module-tests.lua", offsets: [1, 1100, 2100] },
      { path: "module-guide.mdx", offsets: [1, 900] },
      { path: "CHANGELOG.md", offsets: [1] },
    ];
    await Promise.all(
      scans.map((scan) =>
        fs.writeFile(
          path.join(directory, scan.path),
          Array.from({ length: 2377 }, (_, index) => `Source line ${index + 1}`).join("\n"),
        ),
      ),
    );
    const calls: LoopProbeCall[] = [];
    for (const scan of scans) {
      for (const offset of scan.offsets) {
        calls.push({ toolName: "read", input: { path: scan.path, offset, limit: 1100 } });
      }
    }
    await prompt(calls);
    assert.equal(notices(session, "similar").length, 0);
    assert.equal(notices(session, "cycle").length, 0);
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 6);
    assert.ok(results.every((result) => !result.isError));
    assert.match(JSON.stringify(results[2]), /Source line 2377/);
  });
});

test("byte-truncated reads use returned coverage, not the requested limit", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    await fs.writeFile(
      path.join(directory, "large.txt"),
      Array.from(
        { length: 300 },
        (_, index) => `${String(index + 1).padStart(3, "0")} ${"x".repeat(1020)}`,
      ).join("\n"),
    );
    await prompt(
      Array.from({ length: 6 }, (_, index) => ({
        toolName: "read",
        input: { path: "large.txt", offset: 1 + index * 49, limit: 2000 },
      })),
    );
    assert.equal(notices(session, "similar").length, 0);
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 6);
    assert.ok(results.every((result) => !result.isError));
    assert.match(JSON.stringify(results[0]), /Use offset=50/);
    assert.match(JSON.stringify(results[5]), /294 /);
  });
});

test("revisiting covered ranges still warns despite slightly changed limits", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    await fs.writeFile(
      path.join(directory, "source.txt"),
      Array.from({ length: 300 }, (_, index) => `Source line ${index + 1}`).join("\n"),
    );
    await prompt([
      { toolName: "read", input: { path: "source.txt", offset: 1, limit: 300 } },
      ...Array.from({ length: 10 }, (_, index) => ({
        toolName: "read",
        input: { path: index % 2 ? "./source.txt" : "source.txt", offset: 1, limit: 100 + index },
      })),
    ]);
    assert.equal(notices(session, "similar").length, 2);
    assert.ok(
      session.messages
        .filter((message) => message.role === "toolResult")
        .every((result) => !result.isError),
    );
  });
});

test("single blank-line pages count as returned rows", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    await fs.writeFile(path.join(directory, "blank-lines.txt"), "\n".repeat(20));
    await prompt(
      Array.from({ length: 10 }, (_, index) => ({
        toolName: "read",
        input: { path: "blank-lines.txt", offset: index + 1, limit: 1 },
      })),
    );
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 10);
    assert.ok(results.every((result) => !result.isError));
    assert.match(JSON.stringify(results[9]), /Use offset=11/);
    assert.equal(notices(session, "similar").length, 0);
  });
});

test("distinct path spellings do not exempt repeated coverage", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    await fs.writeFile(
      path.join(directory, "source.txt"),
      Array.from({ length: 300 }, (_, index) => `Source line ${index + 1}`).join("\n"),
    );
    await prompt([
      { toolName: "read", input: { path: "source.txt", offset: 1, limit: 300 } },
      ...Array.from({ length: 10 }, (_, index) => ({
        toolName: "read",
        input: { path: `${"./".repeat(index + 1)}source.txt`, offset: 1, limit: 101 + index },
      })),
    ]);
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 11);
    assert.ok(results.every((result) => !result.isError));
    assert.equal(notices(session, "similar").length, 2);
  });
});

test("failed reads do not count as pagination progress", async () => {
  await withLoopSession(config, async ({ session, prompt }) => {
    await prompt(
      Array.from({ length: 10 }, (_, index) => ({
        toolName: "read",
        input: { path: "missing-source-module.txt", offset: 1 + index * 100, limit: 100 },
      })),
    );
    assert.equal(notices(session, "similar").length, 2);
    assert.ok(
      session.messages
        .filter((message) => message.role === "toolResult")
        .every((result) => result.isError),
    );
  });
});

for (const period of [2, 3, 4, 5, 6]) {
  test(`period-${period} cycles warn at three repetitions without blocking`, async () => {
    await withLoopSession(config, async ({ session, executed, prompt }) => {
      await prompt(cycleCalls(period, 3));
      assert.equal(executed.length, period * 3);
      const warnings = notices(session, "cycle");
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
    const warnings = notices(session, "cycle");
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
    assert.equal(notices(session, "cycle").length, 5);
    await prompt(cycleCalls(2, 3), "extension");
    assert.equal(notices(session, "cycle").length, 6);
  });
});

test("real user input resets advisory history; extension input preserves it", async () => {
  for (const source of ["interactive", "rpc", "extension"] as const) {
    await withLoopSession(config, async ({ session, prompt }) => {
      await prompt(similarCalls(4));
      await prompt(similarCalls(1), source);
      assert.equal(notices(session, "similar").length, source === "extension" ? 1 : 0);
    });
    await withLoopSession(config, async ({ session, prompt }) => {
      await prompt(cycleCalls(2, 2));
      await prompt(cycleCalls(2, 1), source);
      assert.equal(notices(session, "cycle").length, source === "extension" ? 1 : 0);
    });
  }
});

test("codemode sequential and parallel reads stay silent while nested cycles warn", async () => {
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
    assert.equal(notices(session, "similar").length, 0);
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
    assert.equal(notices(session, "cycle").length, 1);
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
        assert.equal(notices(session, "cycle").length, action === "allow" ? 0 : 2);
      },
    );
  }
});

test("batch and sequential edits across distinct files and hunks stay silent while failed edit retries warn", async () => {
  await withLoopSession(config, async ({ directory, session, prompt, promptBatch }) => {
    const files = [
      "src/modules/alpha/config.ts",
      "src/modules/beta/config.ts",
      "cases/alpha/001_encode.ts",
      "cases/alpha/002_decode.ts",
      "cases/alpha/003_boundary.ts",
      "cases/alpha/004_fuzz.ts",
      "cases/beta/001_lookup.ts",
      "cases/beta/002_insert.ts",
      "cases/beta/003_evict.ts",
    ];
    for (const rel of files) {
      const full = path.join(directory, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, "export const mode = 'default_mode';\n");
    }

    // Sequential edits across 9 files followed by a bash check.
    const sequentialEdits: LoopProbeCall[] = files.map((rel) => ({
      toolName: "edit",
      input: {
        path: rel,
        edits: [
          {
            oldText: "export const mode = 'default_mode';",
            newText: "export const mode = 'fast';",
          },
        ],
      },
    }));
    await prompt([...sequentialEdits, { toolName: "bash", input: { command: "echo smoke-ok" } }]);
    assert.equal(notices(session, "similar").length, 0);
    assert.ok(
      session.messages
        .filter((message) => message.role === "toolResult")
        .every((result) => !result.isError),
    );

    // Parallel batch of edits followed by a bash check in one assistant turn.
    const batchEdits: LoopProbeCall[] = files.map((rel) => ({
      toolName: "edit",
      input: {
        path: rel,
        edits: [
          { oldText: "export const mode = 'fast';", newText: "export const mode = 'strict';" },
        ],
      },
    }));
    await promptBatch([...batchEdits, { toolName: "bash", input: { command: "echo batch-ok" } }]);
    assert.equal(notices(session, "similar").length, 0);

    // 6 distinct successful edits on the same file.
    const multiHunkFile = path.join(directory, "multi-hunk.ts");
    await fs.writeFile(
      multiHunkFile,
      Array.from(
        { length: 6 },
        (_, index) => `export const item_${index} = "before_${index}";`,
      ).join("\n"),
    );
    await prompt(
      Array.from({ length: 6 }, (_, index) => ({
        toolName: "edit",
        input: {
          path: "multi-hunk.ts",
          edits: [
            {
              oldText: `export const item_${index} = "before_${index}";`,
              newText: `export const item_${index} = "after_${index}";`,
            },
          ],
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 0);

    // 5 consecutive failed edits with slightly varied missing oldText.
    await prompt(
      Array.from({ length: 5 }, (_, index) => ({
        toolName: "edit",
        input: {
          path: "multi-hunk.ts",
          edits: [
            {
              oldText: `export const missing_anchor = "candidate_${index}";`,
              newText: `export const missing_anchor = "replacement_${index}";`,
            },
          ],
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 1);
  });
});

test("successful writes across distinct files stay silent", async () => {
  await withLoopSession(config, async ({ session, prompt }) => {
    await prompt(
      Array.from({ length: 6 }, (_, index) => ({
        toolName: "write",
        input: {
          path: `generated/module_case_00${index}.ts`,
          content: `export function run(): number {\n  return ${index};\n}\n`,
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 0);
  });
});

test("grep progress distinguishes new targets from repeated no-match retries and oscillation", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    const dirs = ["mod_a", "mod_b", "mod_c", "mod_d", "mod_e", "mod_f"];
    for (const dir of dirs) {
      await fs.mkdir(path.join(directory, dir), { recursive: true });
      await fs.writeFile(path.join(directory, dir, "code.txt"), `content for ${dir}\n`);
    }

    // Distinct directories (including repeated first target) stay silent even with no matches.
    await prompt(
      ["mod_a", "mod_a", "mod_b", "mod_c", "mod_d", "mod_e", "mod_f"].map((dir) => ({
        toolName: "grep",
        input: { pattern: "nonexistent_symbol_token", path: dir },
      })),
    );
    assert.equal(notices(session, "similar").length, 0);

    // 5 repeated no-match searches on the same directory (including ./ alias).
    await prompt(
      Array.from({ length: 5 }, (_, index) => ({
        toolName: "grep",
        input: {
          pattern: `nonexistent_symbol_token_${index}`,
          path: index % 2 === 0 ? "mod_a" : "./mod_a",
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 1);

    // Oscillating between 2 already-seen directories with no matches.
    await prompt(
      Array.from({ length: 7 }, (_, index) => ({
        toolName: "grep",
        input: {
          pattern: `still_missing_symbol_${index}`,
          path: index % 2 === 0 ? "mod_a" : "mod_b",
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 2);
  });
});

test("bash output novelty suppresses varied runs while catching repeated failures and oscillating outputs", async () => {
  await withLoopSession(config, async ({ directory, session, prompt }) => {
    // Near-identical commands returning distinct outputs count as progress.
    const reports = [
      "suite-alpha: verified parser token stream across nested expressions",
      "suite-beta: confirmed retry backoff honors Retry-After header values",
      "suite-gamma: checked incremental cache invalidation on schema migration",
      "suite-delta: validated streaming frame decoder under partial chunks",
      "suite-epsilon: audited role policy precedence for inherited workspace rules",
      "suite-zeta: measured batch compaction memory ceiling on large snapshots",
    ];
    await prompt(
      reports.map((report, index) => ({
        toolName: "bash",
        input: { command: `printf '%s\\n' '${report}' # testcase_00${index}` },
      })),
    );
    assert.equal(notices(session, "similar").length, 0);

    // 5 consecutive failing commands with near-identical arguments.
    await prompt(
      Array.from({ length: 5 }, (_, index) => ({
        toolName: "bash",
        input: {
          command: `echo 'failing testcase ${index} details differ completely' >&2; exit 1`,
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 1);

    // Oscillating between 2 already-seen outputs on near-identical commands.
    await fs.writeFile(
      path.join(directory, "poll-0.txt"),
      "status=pending worker_alpha waiting for upstream lock release\n",
    );
    await fs.writeFile(
      path.join(directory, "poll-1.txt"),
      "status=queued worker_beta retrying connection to build cache\n",
    );
    await prompt(
      Array.from({ length: 6 }, (_, index) => ({
        toolName: "bash",
        input: {
          command: `cat "${path.join(directory, `poll-${index % 2}.txt`)}" # poll_attempt_${index}`,
        },
      })),
    );
    assert.equal(notices(session, "similar").length, 2);
  });
});

test("stale failed calls in a mixed parallel batch do not emit delayed warnings after switching tools", async () => {
  await withLoopSession(config, async ({ directory, session, promptBatch }) => {
    await fs.writeFile(path.join(directory, "target.ts"), "export const x = 1;\n");
    await promptBatch([
      ...Array.from({ length: 5 }, (_, index) => ({
        toolName: "edit",
        input: {
          path: "target.ts",
          edits: [
            {
              oldText: `export const missing_line_value = ${index};`,
              newText: `export const updated_line_value = ${index};`,
            },
          ],
        },
      })),
      { toolName: "bash", input: { command: "echo moved-on" } },
    ]);
    assert.equal(notices(session, "similar").length, 0);
  });
});
