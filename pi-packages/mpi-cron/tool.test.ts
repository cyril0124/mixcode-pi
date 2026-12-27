/**
 * Contract tests for the `cron` tool: argument validation, the recursive-add
 * guard, id/name resolution, and the error shape the model sees. The hub is a
 * recorded fake, so no timer or file is touched.
 */

import { describe, expect, test } from "bun:test";
import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { createCronTool, deriveJobName, findJob, isInsideScheduledRun } from "./tool.js";
import type { CronJob } from "./types.js";

function job(overrides: Omit<Partial<CronJob>, "id"> & { id: string }): CronJob {
  return {
    name: overrides.id,
    prompt: "check the deploy",
    schedule: { kind: "interval", intervalMs: 300_000, source: "5m" },
    enabled: true,
    runCount: 0,
    createdAt: 0,
    ...overrides,
  };
}

/** Recorded fake hub: every call is captured, nothing is scheduled. */
function makeHub(initial: CronJob[] = []) {
  const state = { jobs: [...initial] };
  const calls: string[] = [];
  let counter = initial.length;
  return {
    state,
    calls,
    hub: {
      refresh: async () => {
        calls.push("refresh");
        return [...state.jobs];
      },
      add: async (input: Record<string, unknown>) => {
        calls.push("add");
        const created = job({
          id: `new-${++counter}`,
          name: String(input.name),
          prompt: String(input.prompt),
          schedule: input.schedule as CronJob["schedule"],
          createdBy: input.createdBy as string | undefined,
          expiresAt: input.expiresAt as number | undefined,
          maxRuns: input.maxRuns as number | undefined,
          gate: input.gate as CronJob["gate"],
        });
        created.nextRun = Date.now() + 60_000;
        state.jobs.push(created);
        return created;
      },
      update: async (id: string, patch: Record<string, unknown>) => {
        calls.push(`update:${id}`);
        const index = state.jobs.findIndex((entry) => entry.id === id);
        const updated: CronJob = { ...state.jobs[index]!, ...(patch as Partial<CronJob>) };
        if (patch.expiresAt === null) delete updated.expiresAt;
        if (patch.maxRuns === null) delete updated.maxRuns;
        if (patch.gate === null) delete updated.gate;
        if (patch.lastGateHash === null) delete updated.lastGateHash;
        if (patch.lastError === null) delete updated.lastError;
        state.jobs[index] = updated;
        return updated;
      },
      remove: async (id: string) => {
        calls.push(`remove:${id}`);
        state.jobs = state.jobs.filter((entry) => entry.id !== id);
        return true;
      },
      fireNow: async (id: string) => {
        calls.push(`fire:${id}`);
        return "done" as const;
      },
    },
  };
}

type FakeHub = ReturnType<typeof makeHub>["hub"];

/** Session id the fake context reports; `add` records it as the job's creator. */
const TEST_SESSION = "session-under-test";

function context(entries: unknown[] = [], sessionId = TEST_SESSION): ExtensionToolContext {
  return {
    cwd: "/repo",
    sessionManager: { getEntries: () => entries, getSessionId: () => sessionId },
    tools: [],
    async executeTool() {
      throw new Error("Unexpected nested tool call");
    },
  } as unknown as ExtensionToolContext;
}

async function callTool(
  hub: FakeHub,
  params: Record<string, unknown>,
  entries: unknown[] = [],
  resolveCreatedBy?: (ctx: ExtensionContext) => string | undefined,
  sessionId = TEST_SESSION,
) {
  const tool = createCronTool(() => hub as never, resolveCreatedBy);
  const result = await tool.execute(
    "call-1",
    params as never,
    undefined,
    undefined,
    context(entries, sessionId),
  );
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  return {
    text,
    details: result.details,
    structuredContent: result.structuredContent,
    outputSchema: tool.outputSchema,
  };
}

describe("findJob", () => {
  test("resolves by exact id, then unique name, then unique id prefix", () => {
    const jobs = [job({ id: "abc123", name: "nightly" }), job({ id: "def456", name: "daily" })];
    expect(findJob(jobs, "abc123")?.id).toBe("abc123");
    expect(findJob(jobs, "NIGHTLY")?.id).toBe("abc123");
    expect(findJob(jobs, "def")?.id).toBe("def456");
    expect(findJob(jobs, "nope")).toBeUndefined();
  });

  test("returns undefined for an ambiguous prefix rather than guessing", () => {
    const jobs = [job({ id: "ab-1", name: "one" }), job({ id: "ab-2", name: "two" })];
    expect(findJob(jobs, "ab")).toBeUndefined();
  });
});

describe("deriveJobName", () => {
  test("builds a short slug from the prompt and avoids collisions", () => {
    expect(deriveJobName("Check the deploy status of prod", new Set())).toBe(
      "check-the-deploy-status",
    );
    expect(
      deriveJobName("Check the deploy status of prod", new Set(["check-the-deploy-status"])),
    ).toBe("check-the-deploy-status-2");
    expect(deriveJobName("!!!", new Set())).toBe("job");
  });
});

describe("isInsideScheduledRun", () => {
  test("is scoped to the current turn, not to a fixed entry window", () => {
    // An empty session is not a fired-prompt run.
    expect(isInsideScheduledRun(context([]))).toBe(false);
    // A marker that arrived after the last user message is the running prompt.
    expect(
      isInsideScheduledRun(
        context([
          { type: "message", message: { role: "user" } },
          { type: "message", message: { role: "assistant" } },
          { type: "custom", customType: "scheduled_prompt" },
        ]),
      ),
    ).toBe(true);
    // A marker from an earlier turn must not block a later add, however few
    // entries separate them.
    expect(
      isInsideScheduledRun(
        context([
          { type: "custom", customType: "scheduled_prompt" },
          { type: "message", message: { role: "user" } },
        ]),
      ),
    ).toBe(false);
    expect(
      isInsideScheduledRun(
        context([
          { type: "custom", customType: "scheduled_prompt" },
          ...Array.from({ length: 12 }, () => ({
            type: "message",
            message: { role: "assistant" },
          })),
          { type: "message", message: { role: "user" } },
        ]),
      ),
    ).toBe(false);
    // An unrelated custom entry is never a fired prompt.
    expect(isInsideScheduledRun(context([{ type: "custom", customType: "other" }]))).toBe(false);
  });
});

describe("cron tool discovery", () => {
  test("provides a prompt snippet for tool discovery", () => {
    const tool = createCronTool(() => makeHub().hub as never);

    expect(tool.promptSnippet).toBeTruthy();
  });
});

describe("cron tool", () => {
  test("add creates a job and reports its schedule and next run", async () => {
    const { hub, calls, state } = makeHub();
    const { text } = await callTool(hub, {
      action: "add",
      schedule: "every 5m",
      prompt: "check the deploy",
    });
    expect(calls).toContain("add");
    expect(text).toContain("Created cron job");
    expect(text).toContain("Next run:");
    expect(state.jobs.length).toBe(1);
    expect(state.jobs[0]?.createdBy).toBe(TEST_SESSION);
  });

  test("add leaves the job unowned when the creator session hosts no widget", async () => {
    const { hub, state } = makeHub();
    await callTool(
      hub,
      { action: "add", schedule: "every 5m", prompt: "check the deploy" },
      [],
      () => undefined,
    );
    expect(state.jobs[0]?.createdBy).toBeUndefined();
  });

  test("add rejects missing schedule or prompt with a readable error", async () => {
    const { hub } = makeHub();
    const missingPrompt = await callTool(hub, { action: "add", schedule: "5m" });
    expect(missingPrompt.text).toContain("`prompt` is required");
    const missingSchedule = await callTool(hub, { action: "add", prompt: "x" });
    expect(missingSchedule.text).toContain("`schedule` is required");
  });

  test("add refuses to schedule from inside a fired prompt", async () => {
    const { hub, calls } = makeHub();
    const { text } = await callTool(
      hub,
      { action: "add", schedule: "5m", prompt: "loop forever" },
      [{ type: "custom", customType: "scheduled_prompt" }],
    );
    expect(text).toContain("Refusing to schedule");
    expect(calls).not.toContain("add");
  });

  test("add rejects a duplicate job name", async () => {
    const { hub } = makeHub([job({ id: "a", name: "nightly" })]);
    const { text } = await callTool(hub, {
      action: "add",
      schedule: "5m",
      prompt: "x",
      name: "nightly",
    });
    expect(text).toContain('job named "nightly" already exists');
  });

  test("list summarises every job and returns the same structured data", async () => {
    const { hub } = makeHub([
      job({ id: "a", name: "nightly", nextRun: Date.now() + 60_000 }),
      job({
        id: "b",
        name: "paused-report",
        enabled: false,
        lastStatus: "error",
        schedule: { kind: "cron", expr: "0 9 * * *", source: "0 9 * * *" },
      }),
    ]);
    const { text, details, structuredContent, outputSchema } = await callTool(hub, {
      action: "list",
    });
    expect(text).toContain("Cron jobs (2)");
    expect(text).toContain("nightly");
    expect(details?.jobs.length).toBe(2);
    expect(outputSchema).toBeDefined();
    expect(structuredContent).toEqual(details);
    expect(Value.Check(outputSchema!, structuredContent)).toBe(true);
  });

  test("list on an empty store says so instead of failing", async () => {
    const { hub } = makeHub();
    const { text } = await callTool(hub, { action: "list" });
    expect(text).toBe("No cron jobs configured.");
  });

  test("update patches the schedule and re-plans", async () => {
    const { hub, calls } = makeHub([job({ id: "a", name: "nightly" })]);
    const { text } = await callTool(hub, {
      action: "update",
      jobId: "a",
      schedule: "0 9 * * *",
      prompt: "new prompt",
    });
    expect(calls).toContain("update:a");
    expect(text).toContain("Updated cron job");
  });

  test("remove and enable/disable address a job by name", async () => {
    const { hub, calls } = makeHub([job({ id: "a", name: "nightly" })]);
    await callTool(hub, { action: "disable", jobId: "nightly" });
    expect(calls).toContain("update:a");
    await callTool(hub, { action: "remove", jobId: "nightly" });
    expect(calls).toContain("remove:a");
  });

  test("fire reports a skipped run when the hub declines the claim", async () => {
    const { hub } = makeHub([job({ id: "a", name: "nightly" })]);
    (hub as { fireNow: (id: string) => Promise<"done" | "skipped"> }).fireNow = async () =>
      "skipped";
    const { text, details } = await callTool(hub, { action: "fire", jobId: "a" });
    expect(text).toContain("already running");
    expect(details?.skipped).toBe(true);
  });

  test("actions on an unknown job return an error mentioning the key", async () => {
    const { hub } = makeHub();
    const { text, details, structuredContent, outputSchema } = await callTool(hub, {
      action: "fire",
      jobId: "ghost",
    });
    expect(text).toContain('No cron job matching "ghost"');
    expect(details?.error).toContain("ghost");
    expect(structuredContent).toEqual(details);
    expect(Value.Check(outputSchema!, structuredContent)).toBe(true);
  });

  test("cleanup removes the paused jobs and reports the count", async () => {
    const { hub } = makeHub([
      job({ id: "a", name: "keep", createdBy: TEST_SESSION }),
      job({ id: "b", name: "drop", enabled: false, createdBy: TEST_SESSION }),
      job({ id: "c", name: "other-tab-paused", enabled: false, createdBy: "other-session" }),
    ]);
    const { text, details } = await callTool(hub, { action: "cleanup" });
    expect(text).toContain("Removed 1 paused job(s)");
    expect(text).toContain("drop");
    expect(details?.jobs.map((entry) => entry.id)).toEqual(["b"]);
  });

  test("isolates add, list, update, remove, and fire per tab session while exposing unowned jobs", async () => {
    const { hub, state } = makeHub([
      job({ id: "tab-a-job", name: "daily", createdBy: "tab-a" }),
      job({ id: "shared-job", name: "subagent-check" }),
    ]);

    // Tab B can create a job with the same name as Tab A without colliding.
    const addedB = await callTool(
      hub,
      { action: "add", schedule: "5m", prompt: "tab b prompt", name: "daily" },
      [],
      undefined,
      "tab-b",
    );
    expect(addedB.details?.error).toBeUndefined();
    expect(addedB.details?.jobName).toBe("daily");

    // Tab A sees only its own job + unowned jobs; Tab B sees only its own job + unowned jobs.
    const listA = await callTool(hub, { action: "list" }, [], undefined, "tab-a");
    expect(listA.details?.jobs.map((entry) => entry.id)).toEqual(["tab-a-job", "shared-job"]);
    const listB = await callTool(hub, { action: "list" }, [], undefined, "tab-b");
    expect(listB.details?.jobs.map((entry) => entry.createdBy)).toEqual([undefined, "tab-b"]);

    // Tab B cannot mutate or remove Tab A's job by id.
    const removeCrossTab = await callTool(
      hub,
      { action: "remove", jobId: "tab-a-job" },
      [],
      undefined,
      "tab-b",
    );
    expect(removeCrossTab.details?.error).toContain("tab-a-job");
    expect(state.jobs.some((entry) => entry.id === "tab-a-job")).toBe(true);
  });

  test("adds, updates, validates, and clears Smart Gate configuration", async () => {
    const { hub } = makeHub();
    const invalid = await callTool(hub, {
      action: "add",
      schedule: "2m",
      prompt: "check build",
      gateWhen: "changed",
    });
    expect(invalid.details?.error).toContain("gateCmd");

    const added = await callTool(hub, {
      action: "add",
      schedule: "2m",
      prompt: "check build",
      gateCmd: "git status -s",
      gateWhen: "changed",
      gateTimeoutMs: 5_000,
    });
    expect(added.details?.error).toBeUndefined();
    expect(added.text).toContain("Gate: [changed] git status -s");
    expect(Value.Check(added.outputSchema!, added.structuredContent)).toBe(true);
    const id = added.details!.jobId!;

    const cleared = await callTool(hub, {
      action: "update",
      jobId: id,
      gateCmd: "",
    });
    expect(cleared.details?.error).toBeUndefined();
    expect(cleared.details?.jobs[0]?.gate).toBeUndefined();
  });

  test("adds, updates, validates, and clears expiresAt and maxRuns, and surfaces lastError", async () => {
    const { hub, state } = makeHub();
    const badMax = await callTool(hub, {
      action: "add",
      schedule: "2m",
      prompt: "check build",
      maxRuns: 0,
    });
    expect(badMax.details?.error).toContain("maxRuns");

    const tooSoonExpiry = await callTool(hub, {
      action: "add",
      schedule: "every 2h",
      prompt: "check build",
      expiresAt: "+1s",
    });
    expect(tooSoonExpiry.details?.error).toContain("never fire before");

    const added = await callTool(hub, {
      action: "add",
      schedule: "2m",
      prompt: "check build",
      maxRuns: 10,
      expiresAt: "+2h",
    });
    expect(added.details?.error).toBeUndefined();
    expect(added.text).toContain("Max runs: 10");
    expect(added.text).toContain("Expires:");
    expect(Value.Check(added.outputSchema!, added.structuredContent)).toBe(true);
    const id = added.details!.jobId!;

    // Simulate 3 completed runs and an error on the stored job.
    state.jobs[0]!.runCount = 3;
    state.jobs[0]!.lastStatus = "error";
    state.jobs[0]!.lastError = "gate probe timed out";
    state.jobs[0]!.runHistory = [
      { at: Date.now() - 5_000, status: "error", detail: "gate probe timed out" },
    ];

    const listed = await callTool(hub, { action: "list" });
    expect(listed.text).toContain("runs=3/10");
    expect(listed.text).toContain("error: gate probe timed out");
    expect(Value.Check(listed.outputSchema!, listed.structuredContent)).toBe(true);

    const tooSmallMax = await callTool(hub, {
      action: "update",
      jobId: id,
      maxRuns: 3,
    });
    expect(tooSmallMax.details?.error).toContain("greater than current runCount");

    const cleared = await callTool(hub, {
      action: "update",
      jobId: id,
      maxRuns: 0,
      expiresAt: "",
    });
    expect(cleared.details?.error).toBeUndefined();
    expect(cleared.details?.jobs[0]?.maxRuns).toBeUndefined();
    expect(cleared.details?.jobs[0]?.expiresAt).toBeUndefined();
  });
});
