import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getSwarmHub } from "./hub.js";
import mpiSwarmExtension from "./index.js";

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-swarm-ext-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("mpi-swarm progressive tool loading (cache-friendly additive)", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = initTempGitRepo();
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  test("registers swarm tools with defaultActive: false, activates on /swarm, and keeps active after /swarm close", async () => {
    const tools = new Map<string, ToolDefinition<any, any>>();
    const commands = new Map<
      string,
      {
        argumentHint?: string;
        getArgumentCompletions?: (
          prefix: string,
        ) => Array<{ value: string; label: string; description?: string }> | null;
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      }
    >();
    const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => any>>();
    let activeTools = ["read", "bash", "edit", "write"];
    let setActiveCalls = 0;
    const sentUserMessages: string[] = [];

    const fakePi = {
      registerTool(def: ToolDefinition<any, any>) {
        tools.set(def.name, def);
      },
      registerCommand(name: string, cmd: any) {
        commands.set(name, cmd);
      },
      on(event: string, fn: any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      getActiveTools: () => [...activeTools],
      setActiveTools(next: string[]) {
        setActiveCalls++;
        activeTools = [...next];
      },
      sendUserMessage(text: string) {
        sentUserMessages.push(text);
      },
      setModel: async () => true,
    } as unknown as ExtensionAPI;

    mpiSwarmExtension(fakePi);

    // Tools start inactive (`defaultActive: false`) so ordinary sessions pay 0 schema tokens
    expect(tools.get("swarm")?.defaultActive).toBe(false);
    expect(tools.get("swarm_post")?.defaultActive).toBe(false);
    expect(activeTools).not.toContain("swarm");
    expect(activeTools).not.toContain("swarm_post");

    // Command exposes argumentHint and dynamic argument completions
    const swarmCmd = commands.get("swarm")!;
    expect(swarmCmd.argumentHint).toContain("interrupt");
    expect(swarmCmd.argumentHint).toContain("close");
    const topCompletions = swarmCmd.getArgumentCompletions?.("") ?? [];
    expect(topCompletions.map((c) => c.value.trim())).toEqual([
      "board",
      "status",
      "peek",
      "diff",
      "merge",
      "post",
      "interrupt",
      "kill",
      "close",
      "title",
      "help",
    ]);
    expect(swarmCmd.getArgumentCompletions?.("pe")?.map((c) => c.value)).toEqual(["peek "]);
    expect(swarmCmd.getArgumentCompletions?.("peek c")?.map((c) => c.value)).toEqual([
      "peek coordinator",
    ]);
    expect(swarmCmd.getArgumentCompletions?.("in")?.map((c) => c.value)).toEqual(["interrupt "]);
    expect(swarmCmd.getArgumentCompletions?.("refactor auth")).toBeNull();
    expect(swarmCmd.getArgumentCompletions?.("close ")?.map((c) => c.value)).toEqual([
      "close --force",
    ]);
    expect(swarmCmd.getArgumentCompletions?.("kill all ")?.map((c) => c.value)).toEqual([
      "kill all --force",
    ]);
    expect(swarmCmd.getArgumentCompletions?.("post @a")?.map((c) => c.value)).toEqual([
      "post @all ",
    ]);

    const notifications: Array<{ msg: string; tone: string }> = [];
    const ctx = {
      cwd: repoDir,
      hasUI: false,
      model: undefined,
      modelRegistry: { getAvailable: () => [] },
      sessionManager: {
        getSessionId: () => "sess-plain",
        getSessionFile: () => "/tmp/sessions/coord.jsonl",
      },
      ui: {
        notify: (msg: string, tone: string) => notifications.push({ msg, tone }),
        setWidget: () => {},
      },
    } as unknown as ExtensionContext;
    const toolCtx = ctx as unknown as ExtensionToolContext;

    // Plain session_start keeps swarm tools inactive
    for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
    expect(setActiveCalls).toBe(0);
    expect(activeTools).not.toContain("swarm");

    // Bare /swarm and /swarm board stay read-only when no swarm exists (do not create empty swarm or activate tools)
    await commands.get("swarm")!.handler("", ctx);
    await commands.get("swarm")!.handler("board", ctx);
    expect(setActiveCalls).toBe(0);
    expect(activeTools).not.toContain("swarm");
    expect(notifications.some((n) => n.msg.includes("No active swarm"))).toBe(true);

    // Direct tool call before /swarm is rejected by execution gate
    const gatedRes = await tools
      .get("swarm")!
      .execute("tc-1", { action: "status" }, undefined, undefined, toolCtx);
    expect(gatedRes.isError).toBe(true);
    expect((gatedRes.content[0] as { text: string }).text).toContain("No active swarm");

    // Invoking /swarm <goal> activates tools additively once and sends a single untruncated user prompt
    const longGoal =
      "做一个类似马里奥赛车世界的游戏，3D 的，单 html 文件，画面精美，手机电脑都要能玩，注意性能";
    await commands.get("swarm")!.handler(longGoal, ctx);
    expect(setActiveCalls).toBe(1);
    expect(activeTools).toContain("swarm");
    expect(activeTools).toContain("swarm_post");
    expect(activeTools).toEqual(["read", "bash", "edit", "write", "swarm", "swarm_post"]);
    expect(sentUserMessages).toEqual([`[Swarm #1] ${longGoal}`]);

    // First before_agent_start delivers hidden coordinator instructions once
    expect(tools.get("swarm")?.description).not.toContain("ONLY call when");
    expect(tools.get("swarm")?.description).toContain("proactively delegate");
    const swarmTool = tools.get("swarm")!;
    expect(swarmTool.parameters.properties).not.toHaveProperty("n");
    expect(swarmTool.parameters.properties).not.toHaveProperty("tasks");
    for (const batch of [{ n: 3 }, { tasks: ["API", "UI"] }]) {
      const result = await swarmTool.execute(
        "batch",
        { action: "add", name: "dev", brief: "Build", ...batch },
        undefined,
        undefined,
        toolCtx,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("one worker") });
    }
    expect(tools.get("swarm")?.description).not.toContain("clean up with");
    expect(tools.get("swarm")?.description).toContain("do NOT auto-`kill`");
    expect(tools.get("swarm_post")?.description).not.toContain("ONLY call when");
    expect(tools.get("swarm_post")?.description).toContain("reusing waiting workers");

    let launchInjection: { customType?: string; content?: string; display?: boolean } | undefined;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = fn({}, ctx);
      if (ret?.message) launchInjection = ret.message;
    }
    expect(launchInjection?.customType).toBe("mpi-swarm-launch");
    expect(launchInjection?.display).toBe(false);
    expect(launchInjection?.content).toContain("Delegate proactively");
    expect(launchInjection?.content).toContain("reuse waiting workers");
    expect(launchInjection?.content).toContain("never auto-`kill`");
    expect(launchInjection?.content).toContain('action="title"');

    // Follow-up human turns receive a hidden 1-line coordinator nudge; internal board/watchdog wakes do not
    let emptySwarmNudge: { customType?: string; content?: string; display?: boolean } | undefined;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = fn({ prompt: "继续完善一下性能测试" }, ctx);
      if (ret?.message) emptySwarmNudge = ret.message;
    }
    expect(emptySwarmNudge?.customType).toBe("mpi-swarm-coordinator-nudge");
    expect(emptySwarmNudge?.display).toBe(false);
    expect(emptySwarmNudge?.content).toContain("<mpi-swarm-coordinator>");
    expect(emptySwarmNudge?.content).toContain("no workers yet");

    const activeHub = getSwarmHub(repoDir);
    const activeSwarm = activeHub.resolveActor("sess-plain")!.swarm;
    const now = Date.now();
    activeHub.store.upsertMember(activeSwarm.id, {
      name: "researcher",
      role: "worker",
      brief: "Inspect performance bottlenecks",
      workspace: "inherit",
      workdir: repoDir,
      status: "waiting",
      runtimeKind: "multi-tab",
      createdAt: now,
      updatedAt: now,
    });

    let waitingWorkerNudge:
      | { customType?: string; content?: string; display?: boolean }
      | undefined;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = fn({ prompt: "顺便帮我检查一下渲染帧率" }, ctx);
      if (ret?.message) waitingWorkerNudge = ret.message;
    }
    expect(waitingWorkerNudge?.customType).toBe("mpi-swarm-coordinator-nudge");
    expect(waitingWorkerNudge?.display).toBe(false);
    expect(waitingWorkerNudge?.content).toContain("waiting: @researcher");
    expect(waitingWorkerNudge?.content).toContain("swarm_post");

    for (const internalPrompt of [
      'This prompt came from another MixCode tab (S:researcher) via `mpi ctl`, not from the human user.\n\n[Swarm "Swarm #1" · Board Message #1]\nFrom: @researcher\n\n@coordinator Done.',
      '[Swarm "Swarm #1" · watchdog alert]\nWatchdog: @researcher finished without posting.',
    ]) {
      let suppressed: unknown;
      for (const fn of handlers.get("before_agent_start") ?? []) {
        const ret = fn({ prompt: internalPrompt }, ctx);
        if (ret?.message) suppressed = ret.message;
      }
      expect(suppressed).toBeUndefined();
    }

    // Status stays lean (no raw sessionFile spam) while peek surfaces sessionFile on demand
    const okRes = await tools
      .get("swarm")!
      .execute("tc-2", { action: "status" }, undefined, undefined, toolCtx);
    expect(okRes.isError).toBeUndefined();
    expect((okRes.content[0] as { text: string }).text).toContain("Swarm #1");
    expect((okRes.content[0] as { text: string }).text).not.toContain("sessionFile=");

    const peekRes = await tools
      .get("swarm")!
      .execute("tc-2b", { action: "peek", name: "coordinator" }, undefined, undefined, toolCtx);
    expect(peekRes.isError).toBeUndefined();
    expect((peekRes.content[0] as { text: string }).text).toContain(
      "Session file: /tmp/sessions/coord.jsonl",
    );

    // Expanding a tool result renders the full peek report instead of only the one-line summary
    const fakeTheme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    const collapsed = tools
      .get("swarm")!
      .renderResult?.(peekRes as any, { expanded: false, isPartial: false }, fakeTheme, {} as any);
    const expanded = tools
      .get("swarm")!
      .renderResult?.(peekRes as any, { expanded: true, isPartial: false }, fakeTheme, {} as any);
    expect(collapsed?.render(100).join("\n")).not.toContain("Session file:");
    expect(expanded?.render(100).join("\n")).toContain("Session file: /tmp/sessions/coord.jsonl");

    // Context compaction arms a one-shot hidden identity anchor on the next turn
    for (const fn of handlers.get("session_compact") ?? []) fn({}, ctx);
    let injectedAnchor: string | undefined;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = fn({}, ctx);
      if (ret?.message?.content) injectedAnchor = ret.message.content;
    }
    expect(injectedAnchor).toContain("<mpi-swarm-identity>");
    expect(injectedAnchor).toContain("Swarm #1");
    expect(injectedAnchor).toContain("swarm_post");

    // Subsequent before_agent_start does not re-inject the anchor (preserves prompt cache)
    let secondAnchor: string | undefined;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = fn({}, ctx);
      if (ret?.message?.content) secondAnchor = ret.message.content;
    }
    expect(secondAnchor).toBeUndefined();

    // Closing the swarm preserves active tools (prompt cache) while keeping status gated
    // A multi-word goal starting with "close" must NOT hijack and kill the active swarm
    await commands.get("swarm")!.handler("close all open security issues", ctx);
    const stillActive = await tools
      .get("swarm")!
      .execute("tc-2c", { action: "status" }, undefined, undefined, toolCtx);
    expect(stillActive.isError).toBeUndefined();

    // The `swarm` tool blocks model-initiated `kill all` so closing the whole swarm stays user-controlled,
    // while still allowing targeted removal of a single obsolete/broken worker without closing the swarm.
    for (const blockedTarget of ["all", "ALL", "*"]) {
      const blockedKill = await tools
        .get("swarm")!
        .execute("tc-2d", { action: "kill", name: blockedTarget }, undefined, undefined, toolCtx);
      expect(blockedKill.isError).toBe(true);
      const message = (blockedKill.content[0] as { text: string }).text;
      expect(message).toContain("/swarm close");
      expect(message).not.toContain("Swarm Board");
    }
    const singleKill = await tools
      .get("swarm")!
      .execute("tc-2e", { action: "kill", name: "researcher" }, undefined, undefined, toolCtx);
    expect(singleKill.isError).toBeUndefined();
    expect((singleKill.content[0] as { text: string }).text).toContain(
      "Killed worker(s): researcher",
    );
    expect((singleKill.content[0] as { text: string }).text).not.toContain("Swarm closed");

    const afterSingleKill = await tools
      .get("swarm")!
      .execute("tc-2f", { action: "status" }, undefined, undefined, toolCtx);
    expect(afterSingleKill.isError).toBeUndefined();
    expect((afterSingleKill.content[0] as { text: string }).text).toContain("Swarm #1");

    await commands.get("swarm")!.handler("close", ctx);
    expect(setActiveCalls).toBe(1);
    expect(activeTools).toContain("swarm");
    const afterClose = await tools
      .get("swarm")!
      .execute("tc-3", { action: "status" }, undefined, undefined, toolCtx);
    expect(afterClose.isError).toBe(true);
    expect((afterClose.content[0] as { text: string }).text).toContain("No active swarm");
    expect((afterClose.content[0] as { text: string }).text).toContain('action="add"');

    // Replaying a [Swarm #1] launch prompt re-initializes the swarm in before_agent_start
    let replayInjection: { customType?: string; display?: boolean } | undefined;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const ret = fn({ messageType: "user", prompt: "[Swarm #1] replayed research" }, ctx);
      if (ret?.message) replayInjection = ret.message;
    }
    expect(replayInjection?.customType).toBe("mpi-swarm-launch");
    expect(replayInjection?.display).toBe(false);
    const afterReplay = await tools
      .get("swarm")!
      .execute("tc-4", { action: "status" }, undefined, undefined, toolCtx);
    expect(afterReplay.isError).toBeUndefined();
    expect((afterReplay.content[0] as { text: string }).text).toContain("Swarm #1");

    // In an already-activated session, title/add auto-starts a fresh swarm after close
    await commands.get("swarm")!.handler("close", ctx);
    const autoStarted = await tools
      .get("swarm")!
      .execute("tc-5", { action: "title", title: "Fresh Swarm" }, undefined, undefined, toolCtx);
    expect(autoStarted.isError).toBeUndefined();
    expect((autoStarted.content[0] as { text: string }).text).toContain("Fresh Swarm");
    const afterAutoStart = await tools
      .get("swarm")!
      .execute("tc-6", { action: "status" }, undefined, undefined, toolCtx);
    expect(afterAutoStart.isError).toBeUndefined();
    expect((afterAutoStart.content[0] as { text: string }).text).toContain("Fresh Swarm");

    for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
  });
});
