import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  type ExtensionUIContext,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAuxModelRegistry } from "../../test/helpers/aux-model-registry.js";
import backgroundCompact from "./index.js";

for (const scenario of [
  "config",
  "ready",
  "failed",
  "pending",
  "off",
  "edited",
  "manual",
  "manual-failure",
  "cancelled",
  "auto-failure",
] as const) {
  test(`background summary at a real Pi compaction boundary: ${scenario}`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mpi-bg-compact-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = cwd;
    const choices: (string | undefined | (() => Promise<string>))[] = [];
    const status: (string | undefined)[] = [];
    const notices: string[] = [];
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const requests: string[] = [];
    let reasoning: string | undefined;
    const { runtime, registry } = await createAuxModelRegistry({
      models: [
        { provider: "local", id: "main" },
        { provider: "local", id: "summary" },
      ],
      complete: async (model, context, options) => {
        reasoning = options?.reasoning;
        requests.push(model.id);
        assert.match(JSON.stringify(context.messages), /early decision/);
        started.resolve();
        await release.promise;
        if (scenario === "failed" || scenario === "auto-failure")
          throw new Error("provider unavailable");
        return fauxAssistantMessage("Cached checkpoint");
      },
    });
    const model = registry.find("local", "main");
    assert.ok(model);
    const manager = SessionManager.inMemory(cwd);
    const services = await createAgentSessionServices({
      cwd,
      agentDir: cwd,
      modelRuntime: runtime,
      skipModelRuntimeRefresh: true,
      settingsManager: SettingsManager.inMemory({
        compaction: {
          keepRecentTokens: 2000,
          modelOverrides: { "local/main": { reserveTokens: 30000 } },
        },
      }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [backgroundCompact],
      },
    });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      model,
    });
    try {
      await session.bindExtensions({});
      const ui = {
        theme: { fg: (_color: string, text: string) => text },
        setStatus: (_key: string, value?: string) => {
          status.push(value);
          if (/ready|failed/i.test(value ?? "")) finished.resolve();
        },
        select: async (_title: string, options: string[]) => {
          const next = choices.shift();
          const choice = typeof next === "function" ? await next() : next;
          if (!choice) return;
          const selected = options.find((option) => option.startsWith(choice));
          assert.ok(selected, JSON.stringify(options));
          return selected;
        },
        input: async () => "SUMM",
        confirm: async () => true,
        notify: (s: string) => notices.push(s),
      } as unknown as ExtensionUIContext;
      session.extensionRunner.setUIContext(ui, "tui");
      const details = async () => {
        session.extensionRunner.setUIContext(ui, "print");
        try {
          await session.prompt("/bg-compact");
          return notices.at(-1) ?? "";
        } finally {
          session.extensionRunner.setUIContext(ui, "tui");
        }
      };
      session.setActiveToolsByName([]);
      const counts = [32_000, 61_000, 65_000, 71_000];
      let native = 0;
      session.agent.streamFunction = (_model, context) => {
        const summary = JSON.stringify(context.messages).includes("<conversation>");
        if (summary) {
          native++;
          if (native === 1 && scenario === "cancelled") session.abortCompaction();
          if (native === 1 && (scenario === "manual-failure" || scenario === "auto-failure")) {
            throw new Error("provider diagnostic must not appear in the footer");
          }
        }
        const message = fauxAssistantMessage(summary ? "Native checkpoint" : "Reviewed");
        const total = summary ? 500 : counts.shift()!;
        const response = {
          ...message,
          provider: model.provider,
          model: model.id,
          api: model.api,
          usage: { ...message.usage, input: total, totalTokens: total },
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: response });
        stream.push({ type: "done", reason: "stop", message: response });
        stream.end(response);
        return stream;
      };
      await session.prompt("early decision: preserve the schema. " + "archive ".repeat(3000));
      assert.deepEqual(requests, []);
      if (scenario === "config") {
        const path = join(cwd, "mpi-bg-compact.json");
        const reload = async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
          await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
        };
        await session.prompt("/bg-compact config");
        await assert.rejects(readFile(path), { code: "ENOENT" });
        choices.push("Enabled by default", "On", undefined);
        await session.prompt("/bg-compact config");
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { enabled: true });
        assert.equal(status.at(-1), "Compact · Prep in 28K");
        await session.prompt("/bg-compact off");
        assert.equal(status.at(-1), undefined);
        choices.push("Summary model", "Search", "local/summary", "Thinking: off", "low", undefined);
        await session.prompt("/bg-compact config");
        assert.equal(status.at(-1), undefined);
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
          enabled: true,
          model: "local/summary",
          thinking: "low",
        });
        await reload();
        assert.equal(status.at(-1), "Compact · Prep in 28K");
        choices.push(
          "Thinking: low",
          "off",
          "Summary model",
          "Follow session",
          "Enabled by default",
          "Off",
          undefined,
        );
        await session.prompt("/bg-compact config");
        assert.equal(status.at(-1), undefined);
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { enabled: false });
        const concurrent = { enabled: false, model: "external/remote" };
        choices.push("Enabled by default", async () => {
          await writeFile(path, JSON.stringify(concurrent));
          return "On";
        });
        await session.prompt("/bg-compact config");
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), concurrent);
        assert.match(notices.at(-1) ?? "", /summary model changed/i);
        assert.equal(status.at(-1), undefined);
        await writeFile(path, '{"enabled":true,"thinking":"unknown"}');
        await reload();
        assert.match(notices.at(-1) ?? "", /thinking/);
        await writeFile(path, '{"enabled":"false"}');
        await reload();
        assert.match(notices.at(-1) ?? "", /enabled.*boolean/);
        await session.prompt("/bg-compact config");
        assert.equal(await readFile(path, "utf8"), '{"enabled":"false"}');
        assert.deepEqual(requests, []);
        return;
      }
      choices.push("Summary model", "local/summary");
      if (scenario === "ready") choices.push("Thinking", "high");
      choices.push(undefined);
      await session.prompt("/bg-compact config");
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
      await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
      await session.prompt("/bg-compact on");
      assert.match(notices.at(-1) ?? "", /local\/summary/, notices.join("; "));
      assert.equal(status.at(-1), "Compact · Prep in 28K");
      await session.prompt("recent input: " + "retain ".repeat(1600));
      assert.match(status.at(-1) ?? "", /^Compact · Preparing \d+s · 9K left$/);
      await started.promise;
      assert.equal(reasoning, scenario === "ready" ? "high" : undefined);
      await session.prompt("new input while preparing");
      assert.match(status.at(-1) ?? "", /^Compact · Preparing \d+s · 5K left$/);
      if (scenario === "off") await session.prompt("/bg-compact off");
      if (scenario !== "pending") release.resolve();
      if (scenario !== "pending" && scenario !== "off") await finished.promise;
      if (scenario === "ready") assert.equal(status.at(-1), "Compact · Ready · 5K left");
      if (scenario === "edited") {
        const first = manager
          .getBranch()
          .find((e) => e.type === "message" && e.message.role === "user");
        assert.ok(first);
        manager.appendContextEdit(first.id, { content: "Revised decision" });
      }
      if (
        scenario === "manual-failure" ||
        scenario === "cancelled" ||
        scenario === "auto-failure"
      ) {
        if (scenario === "auto-failure") {
          assert.match(status.at(-1) ?? "", /Summary failed.*5K/);
          await session.prompt("last input: " + "new data ".repeat(4000));
          assert.match(status.at(-1) ?? "", /Compact failed.*1K over/);
        } else {
          await assert.rejects(session.compact("Focus on next steps"));
          assert.match(
            status.at(-1) ?? "",
            scenario === "cancelled" ? /Cancelled.*5K/ : /Compact failed.*5K/,
          );
        }
        assert.ok(status.some((s) => s?.includes("Compacting")));
        assert.ok(status.every((s) => !s?.includes("provider diagnostic")));
        assert.equal(
          manager.getBranch().some((e) => e.type === "compaction"),
          false,
        );
        assert.deepEqual(requests, ["summary"]);
        await session.compact();
        assert.equal(native, 2);
        assert.ok(
          (await details()).includes(
            `Auto-compaction triggers: ${scenario === "auto-failure" ? 1 : 0}`,
          ),
        );
        assert.match(status.at(-1) ?? "", /^Compact · Freed ~[\d.]+[KM]?$/);
        assert.equal(manager.getBranch().filter((e) => e.type === "compaction").length, 1);
        return;
      }
      if (scenario === "manual") await session.compact("Focus on next steps");
      else await session.prompt("last input: " + "new data ".repeat(4000));
      release.resolve();
      await setImmediate();
      const entry = manager.getBranch().find((e) => e.type === "compaction");
      assert.ok(entry, notices.join("; "));
      assert.deepEqual(requests, ["summary"]);
      assert.equal(native, scenario === "ready" ? 0 : 1);
      assert.equal(Boolean(entry.fromHook), scenario === "ready");
      if (scenario === "edited") {
        assert.equal(
          entry.summary,
          "Native checkpoint\n\n---\n\n**Turn Context (split turn):**\n\nReviewed",
        );
      } else {
        assert.equal(
          entry.summary,
          scenario === "ready" ? "Cached checkpoint" : "Native checkpoint",
        );
      }
      if (scenario === "ready") {
        assert.equal(entry.tokensBefore, 71000);
        const transcript = JSON.stringify(manager.buildSessionProjection().messages);
        assert.match(transcript, /new input while preparing/);
        assert.match(transcript, /last input/);
        assert.doesNotMatch(transcript, /early decision/);
      }
      const report = await details();
      assert.match(report, /Preparation triggers: 1/);
      const automatic = scenario !== "manual" && scenario !== "off";
      assert.ok(report.includes(`Auto-compaction triggers: ${automatic ? 1 : 0}`), report);
      assert.ok(report.includes(`Native fallbacks: ${automatic && scenario !== "ready" ? 1 : 0}`));
      if (scenario === "ready") {
        assert.match(report, /Cache hits: 1\/1 · 100%/);
        assert.match(report, /Context freed: ~[1-9]/);
        assert.match(report, /Token usage: [1-9],[0-9]{3} in · 5 out/);
        assert.match(report, /Estimated cost: —/);
        assert.match(report, /Avg. wait: [0-9.]+s cached/);
        await session.prompt("/bg-compact off");
        await session.prompt("/bg-compact on");
        assert.match(await details(), /Cache hits: 1\/1/);
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
        await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
        assert.match(await details(), /Preparation triggers: 0/);
      }
      if (scenario === "off" || scenario === "pending")
        assert.match(report, /Failed \/ Cancelled: 0 \/ 1/);
      if (scenario === "failed") assert.match(report, /Failed \/ Cancelled: 1 \/ 0/);
      if (scenario === "off") assert.equal(status.at(-1), undefined);
      if (scenario === "failed") assert.ok(status.some((s) => s?.includes("Summary failed")));
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      release.resolve();
      await session.dispose();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
