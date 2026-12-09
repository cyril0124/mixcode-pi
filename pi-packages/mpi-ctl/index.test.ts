import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import mpiCtlExtension from "./index.js";
import {
  createTabCompletionWrapper,
  extractAtMentionPrefix,
  instanceSnapshotPath,
  mentionedTabTitles,
  readCurrentInstanceTabs,
  resolveTabReferences,
  TAB_REFERENCES_CUSTOM_TYPE,
} from "./tab-refs-core.js";

function createFakeExtensionHarness() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
  mpiCtlExtension(pi as any);

  return {
    async emit(event: string, payload: unknown, ctx?: unknown) {
      const list = handlers.get(event) ?? [];
      let lastResult: unknown;
      for (const handler of list) {
        lastResult = await handler(payload, ctx);
      }
      return lastResult;
    },
  };
}

describe("mpi-ctl skill and @tab references", () => {
  let tmpDir: string;
  let agentDir: string;
  let workdir: string;
  let prevMixcode: string | undefined;
  let prevAgentDir: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-pkg-test-"));
    agentDir = path.join(tmpDir, "agent");
    workdir = path.join(tmpDir, "work");
    await fs.mkdir(workdir, { recursive: true });
    prevMixcode = process.env.MIXCODE;
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  });

  afterEach(async () => {
    if (prevMixcode === undefined) delete process.env.MIXCODE;
    else process.env.MIXCODE = prevMixcode;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeSnapshot(
    tabs: Array<{ sessionId: string; title: string; status?: string }>,
    pid = process.pid,
  ) {
    const filePath = instanceSnapshotPath({ agentDir, pid });
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        pid,
        workdir,
        activeTabId: tabs[0]?.sessionId ?? "home",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        tabs: tabs.map((tab, index) => ({
          index,
          sessionId: tab.sessionId,
          title: tab.title,
          workdir,
          status: tab.status ?? "idle",
          unreadDone: false,
          waitingForInputCount: 0,
        })),
      }),
      "utf-8",
    );
  }

  it("discovers skills/mpi-ctl/SKILL.md aligned with the fork ctl CLI surface", async () => {
    const harness = createFakeExtensionHarness();
    const discovered = (await harness.emit("resources_discover", {})) as {
      skillPaths?: string[];
    };
    expect(discovered.skillPaths).toHaveLength(1);
    const skillFile = path.join(discovered.skillPaths![0]!, "mpi-ctl", "SKILL.md");
    const content = await fs.readFile(skillFile, "utf-8");

    expect(content).toContain("name: mpi-ctl");
    expect(content).toContain("--focus");
    expect(content).toContain("last-message --role");
    expect(content).toContain("--json");
    expect(content).not.toContain("last-assistant-message");
    expect(content).not.toContain("last-user-message");
    expect(content).not.toContain("--focus-tab");
    expect(content).not.toContain("--focus-session");
    expect(content).not.toContain("mpi commands");
  });

  it("reads peer tabs from the current instance snapshot and degrades cleanly when missing", async () => {
    expect(await readCurrentInstanceTabs({ agentDir, excludeSessionId: "s1" })).toEqual([]);

    await writeSnapshot([
      { sessionId: "s1", title: "Me", status: "idle" },
      { sessionId: "s2", title: "Worker-01", status: "running" },
      { sessionId: "s3", title: "Fix Bug", status: "done" },
    ]);

    const peers = await readCurrentInstanceTabs({ agentDir, excludeSessionId: "s1" });
    expect(peers).toEqual([
      { sessionId: "s2", title: "Worker-01", status: "running" },
      { sessionId: "s3", title: "Fix Bug", status: "done" },
    ]);
  });

  it("merges @tab suggestions ahead of file completions, quotes spaces, and strips trailing slash on apply", async () => {
    expect(extractAtMentionPrefix("ask @Ag")).toBe("@Ag");
    expect(extractAtMentionPrefix('ask @"Fix B')).toBe('@"Fix B');
    expect(extractAtMentionPrefix("no mention")).toBeNull();

    let appliedLabel: string | undefined;
    const base: AutocompleteProvider = {
      async getSuggestions() {
        return {
          items: [{ value: "@README.md", label: "README.md", description: "file" }],
          prefix: "@",
        };
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        appliedLabel = item.label;
        const line = lines[cursorLine] ?? "";
        const start = cursorCol - prefix.length;
        const updated = `${line.slice(0, start)}${item.value} ${line.slice(cursorCol)}`;
        return {
          lines: lines.map((l, idx) => (idx === cursorLine ? updated : l)),
          cursorLine,
          cursorCol: start + item.value.length + 1,
        };
      },
    };

    const wrapper = createTabCompletionWrapper(base, () => [
      { sessionId: "s2", title: "Agent-02", status: "idle" },
      { sessionId: "s3", title: "Fix Bug", status: "working" },
      { sessionId: "s4", title: "dir/", status: "idle" },
    ]);

    // Merges tabs before files
    const all = await wrapper.getSuggestions(["check @"], 0, 7, {
      signal: new AbortController().signal,
    });
    expect(all?.items.map((item) => item.value)).toEqual([
      "@Agent-02",
      '@"Fix Bug"',
      "@dir/",
      "@README.md",
    ]);
    expect(all?.items[0]?.description).toBe("[tab] idle");

    // Quoted query matches titles with spaces
    const quoted = await wrapper.getSuggestions(['ask @"Fix'], 0, 9, {
      signal: new AbortController().signal,
    });
    expect(quoted?.items[0]?.value).toBe('@"Fix Bug"');

    // Shell mode `!` bypasses tab completion
    const shell = await wrapper.getSuggestions(["!echo @Ag"], 0, 9, {
      signal: new AbortController().signal,
    });
    expect(shell?.items.map((item) => item.value)).toEqual(["@README.md"]);

    // Slash-ending tab title strips trailing `/` on delegate label so Pi does not treat it as a directory
    const slashItem = all!.items.find((item) => item.value === "@dir/") as AutocompleteItem;
    const applied = wrapper.applyCompletion(["check @dir"], 0, 10, slashItem, "@dir");
    expect(appliedLabel).toBe("dir");
    expect(applied.lines[0]).toBe("check @dir/ ");
  });

  it("parses @mentions while skipping code blocks, backticks, and commands, and detects conflicts", async () => {
    const text = [
      'Ask @Agent-02 and @"Fix Bug" to check `@Ignored`.',
      "```ts",
      "// @CodeBlockTab",
      "```",
    ].join("\n");
    expect([...mentionedTabTitles(text)]).toEqual(["Agent-02", "Fix Bug"]);
    expect([...mentionedTabTitles("/compact @Agent-02")]).toEqual([]);
    expect([...mentionedTabTitles("!echo @Agent-02")]).toEqual([]);

    const skillPath = path.join(tmpDir, "SKILL.md");
    const peers = [
      { sessionId: "s2", title: "Agent-02", status: "idle" },
      { sessionId: "s3", title: "Tag<X>", status: "idle" },
    ];
    const ok = await resolveTabReferences("ping @Agent-02 and @Tag<X>", peers, {
      cwd: workdir,
      skillPath,
      pid: 4242,
    });
    expect(ok.kind).toBe("ok");
    if (ok.kind === "ok") {
      expect(ok.targets).toHaveLength(2);
      expect(ok.content).toStartWith("<mpi-tab-references>\n");
      expect(ok.content).toEndWith("\n</mpi-tab-references>");
      expect(ok.content).toContain('"mention": "@Agent-02"');
      expect(ok.content).toContain("\\u003cX\\u003e");
      expect(ok.content).toContain('"pid": 4242');
      expect(ok.content).toContain('"sessionId": "s2"');
      expect(ok.content).toContain("never --tab");
      expect(ok.content).not.toContain('"title":');
    }

    // Duplicate tab titles fail explicitly
    const dup = await resolveTabReferences(
      "ping @Dup",
      [
        { sessionId: "a", title: "Dup" },
        { sessionId: "b", title: "Dup" },
      ],
      { cwd: workdir, skillPath },
    );
    expect(dup.kind).toBe("error");
    if (dup.kind === "error") expect(dup.message).toContain("Ambiguous tab reference");

    // Workspace file conflict fails explicitly
    await fs.writeFile(path.join(workdir, "README.md"), "# hi\n", "utf-8");
    const conflict = await resolveTabReferences(
      "check @README.md",
      [{ sessionId: "r1", title: "README.md" }],
      { cwd: workdir, skillPath },
    );
    expect(conflict.kind).toBe("error");
    if (conflict.kind === "error") {
      expect(conflict.message).toContain("File or directory conflicts with tab reference");
    }
  });

  it("wires input conflict guard, before_agent_start, context queued delivery, and pure-Pi no-op", async () => {
    process.env.MIXCODE = "1";
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await writeSnapshot([
      { sessionId: "self", title: "Main", status: "idle" },
      { sessionId: "peer-1", title: "Reviewer", status: "idle" },
      { sessionId: "dup-1", title: "Same", status: "idle" },
      { sessionId: "dup-2", title: "Same", status: "idle" },
    ]);

    const notifications: Array<{ msg: string; level: string }> = [];
    let restoredDraft: string | undefined;
    let wrappedProviders = 0;
    const ctx = {
      cwd: workdir,
      sessionManager: { getSessionId: () => "self" },
      ui: {
        addAutocompleteProvider() {
          wrappedProviders += 1;
        },
        notify(msg: string, level: string) {
          notifications.push({ msg, level });
        },
        setEditorText(text: string) {
          restoredDraft = text;
        },
      },
    };

    const harness = createFakeExtensionHarness();
    await harness.emit("session_start", {}, ctx);
    await harness.emit("session_start", {}, ctx);
    expect(wrappedProviders).toBe(1);

    // Interactive conflict blocks send and restores draft
    const blocked = await harness.emit(
      "input",
      { source: "interactive", text: "ask @Same to check" },
      ctx,
    );
    expect(blocked).toEqual({ action: "handled" });
    expect(restoredDraft).toBe("ask @Same to check");
    expect(notifications[0]?.level).toBe("error");
    expect(notifications[0]?.msg).toContain("Ambiguous tab reference");

    // Idle submit injects hidden custom message via before_agent_start
    const started = (await harness.emit(
      "before_agent_start",
      { prompt: "ask @Reviewer to review", messageType: "user" },
      ctx,
    )) as { message?: { customType: string; content: string; display: boolean } };
    expect(started?.message?.customType).toBe(TAB_REFERENCES_CUSTOM_TYPE);
    expect(started?.message?.display).toBe(false);
    expect(started?.message?.content).toContain('"sessionId": "peer-1"');

    // Queued submit without existing block receives block in context event, without duplicating on replay
    const queuedMessages = [{ role: "user", content: "ask @Reviewer to review", timestamp: 1000 }];
    const injected = (await harness.emit("context", { messages: queuedMessages }, ctx)) as {
      messages?: Array<{ role: string; customType?: string; content: unknown }>;
    };
    expect(injected?.messages).toHaveLength(2);
    expect(injected?.messages?.[1]?.customType).toBe(TAB_REFERENCES_CUSTOM_TYPE);

    const replay = await harness.emit("context", { messages: injected!.messages }, ctx);
    expect(replay).toBeUndefined();

    // Pure Pi (MIXCODE unset) cleanly no-ops
    delete process.env.MIXCODE;
    const pureHarness = createFakeExtensionHarness();
    let pureWrapped = 0;
    const pureCtx = {
      ...ctx,
      ui: {
        ...ctx.ui,
        addAutocompleteProvider() {
          pureWrapped += 1;
        },
      },
    };
    await pureHarness.emit("session_start", {}, pureCtx);
    expect(pureWrapped).toBe(0);
    expect(
      await pureHarness.emit(
        "before_agent_start",
        { prompt: "ask @Reviewer", messageType: "user" },
        pureCtx,
      ),
    ).toBeUndefined();
  });
});
