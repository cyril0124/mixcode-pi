import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import mpiCtlExtension from "./index.js";
import {
  collectCurrentSessionInfo,
  createTabCompletionWrapper,
  extractAtMentionPrefix,
  formatSessionInfo,
  instanceSnapshotPath,
  mentionedTabTitles,
  readCurrentInstanceTabs,
  resolveTabReferences,
  TAB_REFERENCES_CUSTOM_TYPE,
} from "./tab-refs-core.js";

function createFakeExtensionHarness() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<
    string,
    { description?: string; handler: (args: string, ctx: any) => Promise<void> | void }
  >();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(
      name: string,
      definition: {
        description?: string;
        handler: (args: string, ctx: any) => Promise<void> | void;
      },
    ) {
      commands.set(name, definition);
    },
  };
  mpiCtlExtension(pi as any);

  return {
    commands,
    async emit(event: string, payload: unknown, ctx?: unknown) {
      const list = handlers.get(event) ?? [];
      let lastResult: unknown;
      for (const handler of list) {
        lastResult = await handler(payload, ctx);
      }
      return lastResult;
    },
    async runCommand(name: string, args: string, ctx: unknown) {
      const command = commands.get(name);
      if (!command) throw new Error(`Command not registered: ${name}`);
      await command.handler(args, ctx);
    },
  };
}

describe("mpi-ctl skill and @tab references", () => {
  let tmpDir: string;
  let agentDir: string;
  let workdir: string;
  const savedEnv = new Map<string, string | undefined>();
  const trackedEnvKeys = [
    "MIXCODE",
    "PI_CODING_AGENT_DIR",
    "PATH",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "SSH_CONNECTION",
    "SSH_CLIENT",
    "MOSH_CONNECTION",
    "PI_CLIPBOARD_OSC52",
    "TERMUX_VERSION",
  ] as const;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-pkg-test-"));
    agentDir = path.join(tmpDir, "agent");
    workdir = path.join(tmpDir, "work");
    await fs.mkdir(workdir, { recursive: true });
    savedEnv.clear();
    for (const key of trackedEnvKeys) {
      savedEnv.set(key, process.env[key]);
    }
  });

  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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
    expect(content).toContain("create-tab");
    expect(content).toContain("close-tab");
    expect(content).toContain("clone-tab");
    expect(content).toContain("--after-session");
    expect(content).toMatch(/^compact .*--continue <prompt>/m);
    expect(content).toMatch(/^set-color <color\|clear>$/m);
    expect(content).toMatch(/^rename-tab <title> \| --title <title>$/m);
    expect(content).toMatch(/^abort-tab$/m);
    expect(content).toMatch(/set-color.*rename-tab.*abort-tab.*ignore `--focus`/);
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

    // Non-tab @ tokens (emails, fenced code, unknown handles) short-circuit cleanly
    const nonTabMessages = [
      {
        role: "user",
        content: "email user@example.com or `@Reviewer` or @unknown-pkg",
        timestamp: 1001,
      },
    ];
    expect(await harness.emit("context", { messages: nonTabMessages }, ctx)).toBeUndefined();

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

  it("collects and formats session info for MixCode, missing snapshot fallback, ephemeral session, and pure Pi", async () => {
    const sessionFile = path.join(agentDir, "sessions", "self.jsonl");
    await writeSnapshot(
      [
        { sessionId: "s-live", title: "Live Tab", status: "idle" },
        { sessionId: "s-peer", title: "Peer Tab", status: "running" },
      ],
      4242,
    );

    const mixcodeInfo = await collectCurrentSessionInfo({
      sessionId: "s-live",
      sessionFile,
      sessionName: "Stale Name",
      cwd: workdir,
      env: { MIXCODE: "1" },
      agentDir,
      pid: 4242,
    });
    expect(formatSessionInfo(mixcodeInfo)).toBe(
      [
        "tabTitle: Live Tab",
        "sessionId: s-live",
        `sessionFile: ${sessionFile}`,
        `cwd: ${workdir}`,
        "pid: 4242",
        "ctl: mpi ctl --pid 4242 --session s-live",
      ].join("\n"),
    );

    // Falls back to sessionName when the snapshot is missing and omits absent sessionFile
    const fallbackInfo = await collectCurrentSessionInfo({
      sessionId: "s-ephemeral",
      sessionName: "Draft Tab",
      cwd: workdir,
      env: { MIXCODE: "1" },
      agentDir,
      pid: 999999,
    });
    expect(formatSessionInfo(fallbackInfo)).toBe(
      [
        "tabTitle: Draft Tab",
        "sessionId: s-ephemeral",
        `cwd: ${workdir}`,
        "pid: 999999",
        "ctl: mpi ctl --pid 999999 --session s-ephemeral",
      ].join("\n"),
    );

    // Pure Pi omits MixCode-only fields (tabTitle, pid, ctl)
    const purePiInfo = await collectCurrentSessionInfo({
      sessionId: "s-pure",
      sessionFile,
      sessionName: "Named Session",
      cwd: workdir,
      env: {},
      agentDir,
      pid: 4242,
    });
    expect(formatSessionInfo(purePiInfo)).toBe(
      ["sessionId: s-pure", `sessionFile: ${sessionFile}`, `cwd: ${workdir}`].join("\n"),
    );
  });

  it("registers /copy-session-info, rejects extra args, copies formatted info, and reports clipboard errors", async () => {
    process.env.MIXCODE = "1";
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.WAYLAND_DISPLAY;
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_CLIENT;
    delete process.env.MOSH_CONNECTION;
    delete process.env.PI_CLIPBOARD_OSC52;
    delete process.env.TERMUX_VERSION;
    process.env.DISPLAY = ":99";

    const sessionFile = path.join(agentDir, "sessions", "self.jsonl");
    await writeSnapshot([{ sessionId: "self", title: "Agent-01", status: "idle" }]);

    const notifications: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd: workdir,
      sessionManager: {
        getSessionId: () => "self",
        getSessionFile: () => sessionFile,
        getSessionName: () => "Fallback",
      },
      ui: {
        notify(msg: string, level: string) {
          notifications.push({ msg, level });
        },
      },
    };

    const harness = createFakeExtensionHarness();
    expect(harness.commands.has("copy-session-info")).toBe(true);

    // Any non-empty argument is rejected without touching the clipboard
    await harness.runCommand("copy-session-info", "--help", ctx);
    await harness.runCommand("copy-session-info", "extra", ctx);
    expect(notifications).toEqual([
      { msg: "Usage: /copy-session-info", level: "error" },
      { msg: "Usage: /copy-session-info", level: "error" },
    ]);

    // The xclip PATH shim only intercepts Linux X11 clipboard writes; non-Linux uses native clipboard APIs.
    if (process.platform !== "linux") return;

    const binDir = path.join(tmpDir, "bin");
    const captureFile = path.join(tmpDir, "clipboard.txt");
    await fs.mkdir(binDir, { recursive: true });
    const xclipPath = path.join(binDir, "xclip");
    await fs.writeFile(xclipPath, `#!/bin/sh\ncat > ${JSON.stringify(captureFile)}\n`, "utf-8");
    await fs.chmod(xclipPath, 0o755);
    process.env.PATH = `${binDir}:${savedEnv.get("PATH") ?? ""}`;

    await harness.runCommand("copy-session-info", "extra", ctx);
    await expect(fs.stat(captureFile)).rejects.toThrow();

    // No-argument MixCode invocation copies full session info
    notifications.length = 0;
    await harness.runCommand("copy-session-info", "   ", ctx);
    expect(notifications).toEqual([{ msg: "Session info copied to clipboard", level: "info" }]);
    const copiedMixcode = await fs.readFile(captureFile, "utf-8");
    expect(copiedMixcode).toBe(
      [
        "tabTitle: Agent-01",
        "sessionId: self",
        `sessionFile: ${sessionFile}`,
        `cwd: ${workdir}`,
        `pid: ${process.pid}`,
        `ctl: mpi ctl --pid ${process.pid} --session self`,
      ].join("\n"),
    );

    // Pure Pi invocation omits MixCode-only fields
    delete process.env.MIXCODE;
    notifications.length = 0;
    await harness.runCommand("copy-session-info", "", ctx);
    expect(notifications).toEqual([{ msg: "Session info copied to clipboard", level: "info" }]);
    const copiedPurePi = await fs.readFile(captureFile, "utf-8");
    expect(copiedPurePi).toBe(
      ["sessionId: self", `sessionFile: ${sessionFile}`, `cwd: ${workdir}`].join("\n"),
    );

    // Missing clipboard tooling surfaces an explicit error
    const emptyBinDir = path.join(tmpDir, "empty-bin");
    await fs.mkdir(emptyBinDir, { recursive: true });
    process.env.PATH = emptyBinDir;
    notifications.length = 0;
    await harness.runCommand("copy-session-info", "", ctx);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.level).toBe("error");
    expect(notifications[0]?.msg).toContain("Failed to copy session info:");
    expect(notifications[0]?.msg).toContain("Clipboard unavailable");
  });
});
