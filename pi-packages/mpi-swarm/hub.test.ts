import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { InstanceSnapshot, MultiTabTransport } from "./ctl-bridge.js";
import { CloseBlockedError, formatBoardWakePrompt, SwarmHub } from "./hub.js";
import { parseBoardMentions, resolveSwarmRootCwd, validateWorkerName } from "./store.js";
import type { SwarmModelChoice } from "./types.js";

function configureTestGitIdentity(dir: string): void {
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-swarm-test-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  configureTestGitIdentity(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf-8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

class FakeMultiTabTransport implements MultiTabTransport {
  readonly tabs: Array<{
    sessionId: string;
    title: string;
    workdir: string;
    status: string;
    waitingForInputCount?: number;
    lastTool?: string;
    tokensTotal?: number;
    cost?: number;
    contextPercent?: number;
  }> = [{ sessionId: "sess-coord", title: "main", workdir: "/repo", status: "idle" }];
  activeTabId = "sess-coord";
  pid = process.pid;
  createdAt?: string;
  readonly prompts: Array<{ sessionId: string; prompt: string; fromTabTitle?: string }> = [];
  readonly focused: string[] = [];
  readonly interrupted: string[] = [];
  readonly colors = new Map<string, string>();
  readonly renames: Array<{ sessionId: string; title: string }> = [];
  readonly peekCalls: Array<{ sessionId: string; includeScreen?: boolean }> = [];
  private seq = 1;

  isAvailable = () => true;

  readSnapshot(): InstanceSnapshot {
    return {
      pid: this.pid,
      createdAt: this.createdAt,
      workdir: "/repo",
      activeTabId: this.activeTabId,
      tabs: this.tabs.map((t) => ({ ...t })),
    };
  }

  async createTab(options: {
    title: string;
    workdir: string;
    afterSessionId?: string;
    focus?: boolean;
  }) {
    const session = `sess-w-${this.seq++}`;
    this.tabs.push({
      sessionId: session,
      title: options.title,
      workdir: options.workdir,
      status: "idle",
    });
    return { tab: options.title, session, workdir: options.workdir };
  }

  async cloneTab(options: {
    sourceSessionId: string;
    title: string;
    workdir: string;
    afterSessionId?: string;
    focus?: boolean;
  }) {
    const session = `sess-fork-${this.seq++}`;
    this.tabs.push({
      sessionId: session,
      title: options.title,
      workdir: options.workdir,
      status: "idle",
    });
    return { tab: options.title, session, workdir: options.workdir };
  }

  async closeTab(sessionId: string) {
    const idx = this.tabs.findIndex((t) => t.sessionId === sessionId);
    if (idx >= 0) this.tabs.splice(idx, 1);
  }

  async sendPrompt(options: {
    sessionId: string;
    prompt: string;
    fromTabTitle?: string;
    focus?: boolean;
  }) {
    this.prompts.push({
      sessionId: options.sessionId,
      prompt: options.prompt,
      fromTabTitle: options.fromTabTitle,
    });
  }

  async interruptTab(sessionId: string) {
    this.interrupted.push(sessionId);
    const tab = this.tabs.find((t) => t.sessionId === sessionId);
    if (tab) {
      tab.status = "idle";
      tab.waitingForInputCount = 0;
    }
  }

  async setTabColor(sessionId: string, color: string) {
    if (color === "clear") {
      this.colors.delete(sessionId);
    } else {
      this.colors.set(sessionId, color);
    }
  }

  async renameTab(sessionId: string, title: string) {
    this.renames.push({ sessionId, title });
    const tab = this.tabs.find((t) => t.sessionId === sessionId);
    if (tab) tab.title = title;
  }

  async peekTab(sessionId: string, options?: { includeScreen?: boolean }) {
    this.peekCalls.push({ sessionId, includeScreen: options?.includeScreen });
    return {
      lastTool: "bash [running] · bun test",
      lastMessage: "Running regression suite now.",
      ...(options?.includeScreen ? { screenTail: "Confirm: approve migration? [y/n]" } : {}),
    };
  }

  async focusTab(sessionId: string) {
    this.focused.push(sessionId);
  }
}

const sampleModels: SwarmModelChoice[] = [
  {
    ref: "anthropic/claude-sonnet-4",
    provider: "anthropic",
    id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
  },
  {
    ref: "anthropic/claude-haiku-4",
    provider: "anthropic",
    id: "claude-haiku-4",
    name: "Claude Haiku 4",
  },
];

describe("mpi-swarm store & hub", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = initTempGitRepo();
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  test("validates worker names and parses @mentions while ignoring code blocks", () => {
    expect(validateWorkerName("Worker_1")).toBe("worker_1");
    expect(() => validateWorkerName("coordinator")).toThrow(/Reserved/);
    expect(() => validateWorkerName("all")).toThrow(/Reserved/);
    expect(() => validateWorkerName("coordinator-1")).toThrow(/Reserved/);
    expect(() => validateWorkerName("-bad")).toThrow(/Invalid/);

    expect(parseBoardMentions("@all- check", new Set(["all-"]))).toEqual(["all-"]);
    const valid = new Set(["coordinator", "auth", "tester"]);
    const mentions = parseBoardMentions(
      "Hey @auth please check `@tester` and ```\n@coordinator\n``` then notify @tester.",
      valid,
    );
    expect(mentions).toEqual(["auth", "tester"]);
  });

  test("full multi-tab lifecycle: add share worktree, parallel assignments, fork, post @mention, switch model, kill & cleanup", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      currentModelRef: "anthropic/claude-sonnet-4",
      availableModels: sampleModels,
    };

    const renamed = hub.setTitle(coordActor, "Auth Refactor");
    expect(renamed.title).toBe("Auth Refactor");

    // Shared-worktree worker pinned to Haiku
    const addedOne = await hub.addWorker(coordActor, {
      name: "auth",
      brief: "Update token verification in auth.ts",
      workspace: "share",
      model: "claude-haiku-4",
    });
    const authWorker = addedOne.worker;
    expect(authWorker.tabTitle).toBe("S:auth");
    expect(authWorker.workspace).toBe("share");
    expect(fs.existsSync(authWorker.workdir)).toBe(true);
    expect(resolveSwarmRootCwd(authWorker.workdir)).toBe(repoDir);
    // Model switch prompt + brief wake prompt sent to the worker tab
    expect(
      transport.prompts.some(
        (p) =>
          p.sessionId === authWorker.sessionId && p.prompt === "/model anthropic/claude-haiku-4",
      ),
    ).toBe(true);
    expect(
      transport.prompts.some(
        (p) =>
          p.sessionId === authWorker.sessionId && p.prompt.includes("Update token verification"),
      ),
    ).toBe(true);

    const reviews = await Promise.all(
      ["parser", "router"].map((module, i) =>
        hub.addWorker(coordActor, {
          name: "review-" + (i + 1),
          brief: "Audit " + module,
          workspace: "inherit",
          fork: "coordinator",
        }),
      ),
    );
    expect(reviews.map((r) => r.worker.name)).toEqual(["review-1", "review-2"]);
    expect(reviews[0]?.worker.sessionId).toMatch(/^sess-fork-/);

    // Worker posts to board mentioning @coordinator and @review-1
    const promptCountBefore = transport.prompts.length;
    const workerActor = {
      sessionId: authWorker.sessionId!,
      cwd: authWorker.workdir,
      availableModels: sampleModels,
    };
    const posted = await hub.postToBoard(
      workerActor,
      "Done fixing auth. @review-1 please review, @coordinator FYI.",
    );
    expect(posted.woken).toEqual(["review-1", "coordinator"]);
    expect(transport.prompts.length).toBe(promptCountBefore + 2);

    // Switch model on waiting group `review`
    const switched = await hub.switchModel(coordActor, {
      name: "review",
      model: "Claude Haiku 4",
      reason: "faster audit",
    });
    expect(switched.updated).toEqual(["review-1", "review-2"]);
    expect(switched.modelRef).toBe("anthropic/claude-haiku-4");

    // Focus tab delegates to transport
    expect(await hub.focusMemberTab(renamed.id, "auth")).toBe(true);
    expect(transport.focused).toEqual([authWorker.sessionId!]);

    // Killing auth closes its tab and removes its git worktree
    const killed = await hub.killWorker(coordActor, "auth");
    expect(killed.killed).toEqual(["auth"]);
    expect(killed.closed).toBe(false);
    expect(fs.existsSync(authWorker.workdir)).toBe(false);
    expect(transport.tabs.some((t) => t.sessionId === authWorker.sessionId)).toBe(false);
  });

  test("revived workers inherit the requested model but not the old session's membership", async () => {
    const transport = new FakeMultiTabTransport();
    let clock = 100_000;
    const hub = new SwarmHub(repoDir, { transport, now: () => clock });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { state, worker } = await hub.addWorker(actor, { name: "all-", brief: "Review" });
    const oldId = worker.sessionId!;
    await transport.closeTab(oldId);
    const before = transport.prompts.length;
    await expect(
      hub.switchModel(actor, { name: "all-", model: "Claude Haiku 4" }),
    ).rejects.toThrow(/temporarily unavailable/);
    expect(hub.store.loadState(state.id)?.members[0]?.model).toBe(worker.model);
    clock += 15_000;
    hub.runWatchdogCheck(state.id);
    await hub.switchModel(actor, { name: "all-", model: "Claude Haiku 4" });
    expect(transport.prompts).toHaveLength(before);
    await hub.postToBoard(actor, "@all- resume");
    const newId = transport.tabs[1]!.sessionId;
    expect(transport.prompts[before]).toMatchObject({
      sessionId: newId,
      prompt: "/model anthropic/claude-haiku-4",
    });
    expect(hub.resolveActor(oldId)).toBeUndefined();
    expect(hub.resolveActor(newId)?.memberName).toBe("all-");
  });

  test("watchdog ignores intentional tab removal during kill all and recovers after a failed close", async () => {
    const transport = new FakeMultiTabTransport();
    let clock = 100_000;
    const hub = new SwarmHub(repoDir, { transport, now: () => clock });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { state } = await hub.addWorker(actor, {
      name: "dev-1",
      brief: "Review changes",
      workspace: "share",
    });
    const { worker } = await hub.addWorker(actor, {
      name: "dev-2",
      brief: "Review changes",
      workspace: "share",
    });
    const closeTab = transport.closeTab.bind(transport);
    const second = worker.sessionId!;
    const alerts: string[] = [];
    transport.closeTab = async (sessionId) => {
      if (sessionId === second) throw new Error("Tab busy");
      await closeTab(sessionId);
      alerts.push(...hub.runWatchdogCheck(state.id).map((alert) => alert.kind));
    };
    await expect(hub.killWorker(actor, "all")).rejects.toThrow(/Tab busy/);
    expect(alerts).toEqual([]);
    await closeTab(second);
    expect(hub.runWatchdogCheck(state.id)).toEqual([]);
    clock += 15_000;
    expect(hub.runWatchdogCheck(state.id).map((alert) => alert.kind)).toEqual(["stopped"]);
    expect(hub.runWatchdogCheck(state.id)).toEqual([]);
  });

  test("parallel adds preserve each assignment and reject a duplicate before opening its tab", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const results = await Promise.allSettled(
      ["frontend", "backend", "tester", "BACKEND"].map((name) =>
        hub.addWorker(actor, { name, brief: `Review ${name}` }),
      ),
    );
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
    const { swarm } = hub.resolveActor(actor.sessionId)!;
    expect(transport.tabs).toHaveLength(4);
    expect(swarm.members.map((m) => m.name).sort()).toEqual(["backend", "frontend", "tester"]);
    const messages = hub.store.readMessages(swarm.id);
    expect(messages).toHaveLength(3);
    for (const member of swarm.members) {
      expect(member.tabTitle).toBe("S:" + member.name);
      expect(member.brief).toBe("Review " + member.name);
      expect(messages.filter((msg) => msg.mentions.includes(member.name))).toHaveLength(1);
      expect(
        transport.prompts.filter(
          (p) => p.sessionId === member.sessionId && p.prompt.includes(member.brief!),
        ),
      ).toHaveLength(1);
    }
  });

  test("worker close and failed tab shutdown preserve live membership and workspace", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { worker } = await hub.addWorker(actor, {
      name: "dev",
      brief: "Edit",
      workspace: "share",
    });
    const child = { ...actor, sessionId: worker.sessionId!, cwd: worker.workdir };
    await expect(hub.killWorker(child, "all", { closeSwarm: true })).rejects.toThrow(/coordinator/);
    transport.closeTab = async () => {
      throw new Error("Tab busy");
    };
    await expect(hub.killWorker(actor, "all")).rejects.toThrow(/Tab busy/);
    expect(hub.resolveActor(child.sessionId)?.memberName).toBe("dev");
    expect(fs.existsSync(worker.workdir)).toBe(true);
  });

  test("kill all lists up to three blocking changes without closing the worker", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { worker } = await hub.addWorker(actor, {
      name: "coder",
      brief: "Review the code",
      workspace: "share",
    });
    const dir = path.join(worker.workdir, ".drafts");
    fs.mkdirSync(dir, { recursive: true });
    const files = ["a.txt", "b.txt", "c.txt", "d.txt"].map((name) => path.join(dir, name));
    for (const file of files) fs.writeFileSync(file, "unfinished work");
    execFileSync("git", ["add", files[0]!], { cwd: worker.workdir });
    await expect(hub.killWorker(actor, "all")).rejects.toThrow(
      "4 uncommitted change(s): A  .drafts/a.txt, ?? .drafts/b.txt, ?? .drafts/c.txt (+1 more)",
    );
    expect(transport.tabs.some((tab) => tab.sessionId === worker.sessionId)).toBe(true);
    execFileSync("git", ["restore", "--staged", files[0]!], { cwd: worker.workdir });
    for (const file of files) fs.unlinkSync(file);
    expect((await hub.killWorker(actor, "all")).closed).toBe(true);
    expect(transport.tabs.map((tab) => tab.sessionId)).toEqual(["sess-coord"]);
  });

  test("close review covers every target and cannot authorize a new file or worker", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { worker } = await hub.addWorker(actor, {
      name: "art",
      brief: "Draw",
      workspace: "share",
    });
    await hub.addWorker(actor, { name: "writer", brief: "Write" });
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(worker.workdir, i + ".txt"), "draft");
    const review = async () => {
      const error = await hub.killWorker(actor, "all").catch((e: unknown) => e);
      if (!(error instanceof CloseBlockedError)) throw new Error("Expected a blocked close");
      return error.review;
    };
    const first = await review();
    expect(first.targets).toHaveLength(2);
    expect(first.targets[0]?.check.changes).toContain("?? 9.txt");
    fs.writeFileSync(path.join(worker.workdir, "later.txt"), "draft");
    await expect(hub.killWorker(actor, "all", { confirmed: first })).rejects.toThrow(/changed/i);
    const cwd = worker.workdir;
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["commit", "-qm", "draft"], { cwd });
    const beforeAmend = await review();
    fs.writeFileSync(path.join(cwd, "extra.txt"), "new work");
    execFileSync("git", ["add", "extra.txt"], { cwd });
    execFileSync("git", ["commit", "--amend", "-q", "--no-edit"], { cwd });
    await expect(hub.killWorker(actor, "all", { confirmed: beforeAmend })).rejects.toThrow(
      /changed/i,
    );
    expect(fs.readFileSync(path.join(cwd, "extra.txt"), "utf8")).toBe("new work");
    const second = await review();
    await hub.addWorker(actor, { name: "editor", brief: "Review" });
    await expect(hub.killWorker(actor, "all", { confirmed: second })).rejects.toThrow(/changed/i);
    expect(transport.tabs).toHaveLength(4);
    expect(fs.existsSync(worker.workdir)).toBe(true);
    const result = await hub.killWorker(actor, "all", { confirmed: await review() });
    expect(result.closed).toBe(true);
    expect(transport.tabs).toHaveLength(1);
    expect(fs.existsSync(worker.workdir)).toBe(false);
  });

  test("kill refuses uncommitted/unmerged changes unless force=true, and kill all closes the swarm", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      currentModelRef: "anthropic/claude-sonnet-4",
      availableModels: sampleModels,
    };

    const { worker } = await hub.addWorker(coordActor, {
      name: "coder",
      brief: "Implement feature",
      workspace: "share",
    });
    const coder = worker;
    await hub.addWorker(coordActor, {
      name: "checker",
      brief: "Read-only check",
      workspace: "inherit",
    });

    // Uncommitted change blocks kill without force
    fs.writeFileSync(path.join(coder.workdir, "wip.ts"), "export const x = 1;\n", "utf-8");
    execFileSync("git", ["config", "status.showUntrackedFiles", "invalid"], { cwd: repoDir });
    await expect(hub.killWorker(coordActor, "coder")).rejects.toThrow(/verify working tree/i);
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: repoDir });
    await expect(hub.killWorker(coordActor, "coder")).rejects.toThrow(/uncommitted change/);
    expect(fs.existsSync(coder.workdir)).toBe(true);

    // Committed but unmerged commit also blocks kill all without force
    execFileSync("git", ["add", "wip.ts"], { cwd: coder.workdir });
    execFileSync("git", ["commit", "-q", "-m", "wip feature"], { cwd: coder.workdir });
    await expect(hub.killWorker(coordActor, "all")).rejects.toThrow(/unmerged commit/);
    expect(hub.resolveActor("sess-coord")).toBeDefined();

    // Force kill all cleans all workers, removes worktree, and closes the swarm
    const closedRes = await hub.killWorker(coordActor, "all", { force: true });
    expect(closedRes.killed.sort()).toEqual(["checker", "coder"]);
    expect(closedRes.closed).toBe(true);
    expect(fs.existsSync(coder.workdir)).toBe(false);
    expect(hub.resolveActor("sess-coord")).toBeUndefined();
    expect(transport.tabs.map((t) => t.sessionId)).toEqual(["sess-coord"]);
  });

  test("watchdog detects needs-input and stalled workers, interrupt recovers them, and force-kill interrupts stuck running tab", async () => {
    const transport = new FakeMultiTabTransport();
    let clock = 1_000_000;
    const hub = new SwarmHub(repoDir, {
      transport,
      needsInputAlertMs: 15_000,
      stalledAlertMs: 60_000,
      now: () => clock,
    });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      currentModelRef: "anthropic/claude-sonnet-4",
      availableModels: sampleModels,
    };

    const added = await hub.addWorker(coordActor, {
      name: "builder",
      brief: "Build project",
      workspace: "inherit",
    });
    const builder = added.worker;
    const tab = transport.tabs.find((t) => t.sessionId === builder.sessionId)!;

    // Worker hits permission dialog: after 15s watchdog emits one-shot needs-input alert
    tab.status = "running";
    tab.waitingForInputCount = 1;
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);
    clock += 16_000;
    const inputAlerts = hub.runWatchdogCheck(added.state.id);
    expect(inputAlerts).toHaveLength(1);
    expect(inputAlerts[0]!.kind).toBe("needs-input");
    // Latched: second tick does not emit a duplicate alert
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);

    // Dialog answered, worker stays running past stalled threshold: stalled alert fires
    tab.waitingForInputCount = 0;
    clock += 5_000;
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);
    clock += 65_000;
    const stallAlerts = hub.runWatchdogCheck(added.state.id);
    expect(stallAlerts).toHaveLength(1);
    expect(stallAlerts[0]!.kind).toBe("stalled");
    expect(hub.resolveActor("sess-coord")?.swarm.members[0]?.health).toBe("stalled");

    // Soft interrupt recovers the worker without removing it
    const intRes = await hub.interruptWorker(coordActor, "builder");
    expect(intRes.interrupted).toEqual(["builder"]);
    expect(transport.interrupted).toEqual([builder.sessionId!]);
    expect(hub.resolveActor("sess-coord")?.swarm.members[0]?.status).toBe("waiting");
    expect(hub.resolveActor("sess-coord")?.swarm.members[0]?.health).toBe("ok");

    // Force kill interrupts a stuck running tab before closing it
    tab.status = "running";
    hub.runWatchdogCheck(added.state.id);
    const killRes = await hub.killWorker(coordActor, "builder", { force: true });
    expect(killRes.killed).toEqual(["builder"]);
    expect(transport.interrupted).toEqual([builder.sessionId!, builder.sessionId!]);
    expect(transport.tabs.some((t) => t.sessionId === builder.sessionId)).toBe(false);
  });

  test("multiple concurrent swarms assign distinct colors, upgrade S: to S1:/S2:, and clear color on close", async () => {
    const transport = new FakeMultiTabTransport();
    transport.tabs.push({
      sessionId: "sess-coord-2",
      title: "Agent-02",
      workdir: repoDir,
      status: "idle",
    });
    const hub = new SwarmHub(repoDir, { transport });
    const actor1 = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };
    const actor2 = {
      sessionId: "sess-coord-2",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    // Swarm #1 starts solo: badge=1, color=cyan, worker titled S:auth
    const s1 = hub.ensureSwarm(actor1, "Auth Refactor");
    expect(s1.swarm.badge).toBe(1);
    expect(s1.swarm.color).toBe("cyan");
    const added1 = await hub.addWorker(actor1, {
      name: "auth",
      brief: "Refactor auth",
      workspace: "inherit",
    });
    const w1 = added1.worker;
    expect(w1.tabTitle).toBe("S:auth");
    expect(transport.colors.get("sess-coord")).toBe("cyan");
    expect(transport.colors.get(w1.sessionId!)).toBe("cyan");

    // Swarm #2 starts concurrently: badge=2, color=magenta, upgrades Swarm #1 S:auth -> S1:auth, names own worker S2:auth
    const s2 = hub.ensureSwarm(actor2, "API Cleanup");
    expect(s2.swarm.badge).toBe(2);
    expect(s2.swarm.color).toBe("magenta");
    const added2 = await hub.addWorker(actor2, {
      name: "auth",
      brief: "Clean API auth middleware",
      workspace: "inherit",
    });
    const w2 = added2.worker;
    expect(w2.tabTitle).toBe("S2:auth");
    expect(transport.colors.get("sess-coord-2")).toBe("magenta");
    expect(transport.colors.get(w2.sessionId!)).toBe("magenta");

    // Swarm #1's existing worker tab was upgraded from S:auth to S1:auth
    expect(transport.tabs.find((t) => t.sessionId === w1.sessionId)?.title).toBe("S1:auth");
    expect(hub.resolveActor("sess-coord")?.swarm.members[0]?.tabTitle).toBe("S1:auth");

    // Closing Swarm #1 clears Tab 1 coordinator color while leaving Swarm #2 untouched
    const close1 = await hub.killWorker(actor1, "all", { closeSwarm: true });
    expect(close1.closed).toBe(true);
    expect(transport.colors.has("sess-coord")).toBe(false);
    expect(transport.colors.get("sess-coord-2")).toBe("magenta");
    expect(transport.colors.get(w2.sessionId!)).toBe("magenta");
  });

  test("spawning without explicit model syncs inherited coordinator or fork-source model to worker tab", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-haiku-4",
    };

    // Spawn without explicit model inherits coordinator currentModelRef and sends /model before brief
    const added = await hub.addWorker(coordActor, {
      name: "worker-a",
      brief: "Audit module A",
      workspace: "inherit",
    });
    const wA = added.worker;
    expect(wA.model).toBe("anthropic/claude-haiku-4");
    const promptsA = transport.prompts.filter((p) => p.sessionId === wA.sessionId);
    expect(promptsA.length).toBeGreaterThanOrEqual(2);
    expect(promptsA[0]!.prompt).toBe("/model anthropic/claude-haiku-4");
    expect(promptsA[1]!.prompt).toContain("Audit module A");

    // Forking without explicit model inherits the fork-source worker's model
    const explicit = await hub.addWorker(coordActor, {
      name: "worker-b",
      brief: "Audit module B",
      workspace: "inherit",
      model: "anthropic/claude-sonnet-4",
    });
    expect(explicit.worker.model).toBe("anthropic/claude-sonnet-4");

    const forked = await hub.addWorker(coordActor, {
      name: "worker-b-fork",
      brief: "Continue B",
      workspace: "inherit",
      fork: "worker-b",
    });
    const wFork = forked.worker;
    expect(wFork.model).toBe("anthropic/claude-sonnet-4");
    const promptsFork = transport.prompts.filter((p) => p.sessionId === wFork.sessionId);
    expect(promptsFork[0]!.prompt).toBe("/model anthropic/claude-sonnet-4");
  });

  test("peekWorker returns bounded live tool/reply, includes screenTail only when blocked/stalled, and surfaces sessionFile", async () => {
    const transport = new FakeMultiTabTransport();
    let clock = 1_700_000_000_000;
    const hub = new SwarmHub(repoDir, {
      transport,
      needsInputAlertMs: 15_000,
      stalledAlertMs: 60_000,
      now: () => clock,
    });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    const added = await hub.addWorker(coordActor, {
      name: "auditor",
      brief: "Audit auth paths",
      workspace: "inherit",
    });
    const auditor = added.worker;
    hub.recordSessionFile(auditor.sessionId!, "/tmp/sessions/auditor.jsonl");
    hub.recordSessionFile("sess-coord", "/tmp/sessions/coord.jsonl");

    // Healthy worker peek: includes lastTool, lastMessage, sessionFile, omits screenTail
    const healthyPeek = await hub.peekWorker(coordActor, "auditor");
    expect(healthyPeek.lastTool).toContain("bun test");
    expect(healthyPeek.lastMessage).toContain("Running regression suite");
    expect(healthyPeek.sessionFile).toBe("/tmp/sessions/auditor.jsonl");
    expect(healthyPeek.screenTail).toBeUndefined();
    expect(transport.peekCalls[0]).toEqual({
      sessionId: auditor.sessionId!,
      includeScreen: false,
    });

    // Blocked worker (needs-input > 15s) peek: automatically requests screenTail to show pending dialog
    const tab = transport.tabs.find((t) => t.sessionId === auditor.sessionId)!;
    tab.status = "running";
    tab.waitingForInputCount = 1;
    hub.runWatchdogCheck(added.state.id);
    clock += 16_000;
    const blockedPeek = await hub.peekWorker(coordActor, "auditor");
    expect(blockedPeek.health).toBe("needs-input");
    expect(blockedPeek.screenTail).toContain("approve migration");
    expect(transport.peekCalls[1]).toEqual({
      sessionId: auditor.sessionId!,
      includeScreen: true,
    });
  });

  test("progress heartbeat prevents false stall alerts, detects tab errors/silent finish, and wakes coordinator", async () => {
    const transport = new FakeMultiTabTransport();
    let clock = 1_700_000_000_000;
    const hub = new SwarmHub(repoDir, {
      transport,
      needsInputAlertMs: 15_000,
      stalledAlertMs: 60_000,
      now: () => clock,
    });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    const added = await hub.addWorker(coordActor, {
      name: "runner",
      brief: "Run long integration suite",
      workspace: "inherit",
    });
    const runner = added.worker;
    const tab = transport.tabs.find((t) => t.sessionId === runner.sessionId)!;

    // Active tool progress keeps resetting the stall clock past the 60s threshold
    tab.status = "running";
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);
    clock += 40_000;
    hub.recordProgress(runner.sessionId!);
    clock += 40_000;
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);

    // Tab reporting error fires a one-shot error alert and wakes coordinator with peek summary
    tab.status = "error";
    const errAlerts = hub.runWatchdogCheck(added.state.id);
    expect(errAlerts).toHaveLength(1);
    expect(errAlerts[0]!.kind).toBe("error");
    expect(hub.resolveActor("sess-coord")?.swarm.members[0]?.health).toBe("error");

    const beforeWake = transport.prompts.length;
    const woken = await hub.notifyCoordinatorOfWatchdogAlerts(
      added.state.id,
      errAlerts,
      coordActor,
    );
    expect(woken).toBe(true);
    expect(transport.prompts.length).toBe(beforeWake + 1);
    const wakePrompt = transport.prompts[transport.prompts.length - 1]!;
    expect(wakePrompt.sessionId).toBe("sess-coord");
    expect(wakePrompt.prompt).toContain("[error]");
    expect(wakePrompt.prompt).toContain("bun test");

    // Worker finishes turn (running -> idle) without calling swarm_post -> fires silent-finish once
    tab.status = "running";
    hub.runWatchdogCheck(added.state.id);
    clock += 10_000;
    tab.status = "idle";
    expect(hub.runWatchdogCheck(added.state.id)).toEqual([]);
    clock += 10_000;
    const silentAlerts = hub.runWatchdogCheck(added.state.id);
    expect(silentAlerts).toHaveLength(1);
    expect(silentAlerts[0]!.kind).toBe("silent-finish");
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);

    // Closing the worker tab unexpectedly fires a one-shot stopped alert
    const tabIdx = transport.tabs.findIndex((t) => t.sessionId === runner.sessionId);
    transport.tabs.splice(tabIdx, 1);
    expect(hub.runWatchdogCheck(added.state.id)).toEqual([]);
    clock += 15_000;
    const stopAlerts = hub.runWatchdogCheck(added.state.id);
    expect(stopAlerts).toHaveLength(1);
    expect(stopAlerts[0]!.kind).toBe("stopped");
    expect(hub.runWatchdogCheck(added.state.id)).toHaveLength(0);
  });

  test("branch kill safety still blocks unmerged commits after root HEAD advances, and share checks actual worktree HEAD", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    const branchAdded = await hub.addWorker(coordActor, {
      name: "cloner",
      brief: "Work in isolated clone",
      workspace: "branch",
    });
    const cloner = branchAdded.worker;
    configureTestGitIdentity(cloner.workdir);

    // Worker commits inside its isolated clone
    fs.writeFileSync(path.join(cloner.workdir, "clone-feature.ts"), "export const c = 1;\n");
    execFileSync("git", ["add", "clone-feature.ts"], { cwd: cloner.workdir });
    execFileSync("git", ["commit", "-q", "-m", "clone feature"], { cwd: cloner.workdir });

    // Root HEAD advances independently (e.g. another worker landed) so rootHead is unknown to clone
    fs.writeFileSync(path.join(repoDir, "root-advance.ts"), "export const r = 2;\n");
    execFileSync("git", ["add", "root-advance.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "root advance"], { cwd: repoDir });

    // Kill without --force MUST still refuse instead of swallowing rev-list failure
    await expect(hub.killWorker(coordActor, "cloner")).rejects.toThrow(/unmerged commit/);
    expect(fs.existsSync(cloner.workdir)).toBe(true);

    // Share mode: worker switches to another branch inside worktree and commits there
    const shareAdded = await hub.addWorker(coordActor, {
      name: "switcher",
      brief: "Work in worktree on custom branch",
      workspace: "share",
    });
    const switcher = shareAdded.worker;
    execFileSync("git", ["checkout", "-q", "-b", "custom-worker-branch"], {
      cwd: switcher.workdir,
    });
    fs.writeFileSync(path.join(switcher.workdir, "custom.ts"), "export const s = 3;\n");
    execFileSync("git", ["add", "custom.ts"], { cwd: switcher.workdir });
    execFileSync("git", ["commit", "-q", "-m", "custom branch work"], { cwd: switcher.workdir });
    await expect(hub.killWorker(coordActor, "switcher")).rejects.toThrow(/unmerged commit/);

    await hub.killWorker(coordActor, "all", { force: true });
  });

  test("formatBoardWakePrompt excludes triggering message from recent context and truncates long prior messages", () => {
    const longPrior = "A".repeat(450);
    const triggerBody = "UNIQUE_TRIGGER_BODY_XYZ";
    const swarm = {
      version: 1 as const,
      id: "sw-dedupe",
      title: "Dedupe",
      rootCwd: repoDir,
      coordinatorSessionId: "sess-coord",
      createdAt: 1,
      updatedAt: 1,
      members: [],
      nextMessageId: 3,
    };
    const priorMsg = {
      id: 1,
      ts: 1,
      from: "alice",
      mentions: ["bob"],
      text: longPrior,
      kind: "post" as const,
    };
    const triggerMsg = {
      id: 2,
      ts: 2,
      from: "bob",
      mentions: ["coordinator"],
      text: triggerBody,
      kind: "post" as const,
    };

    const prompt = formatBoardWakePrompt(swarm, "coordinator", triggerMsg, [priorMsg, triggerMsg]);
    // Triggering message appears once in body, not duplicated in recent context
    expect(prompt.split(triggerBody).length - 1).toBe(1);
    expect(prompt).not.toContain("#2 [bob]:");
    // Prior message is present but truncated with ellipsis
    expect(prompt).toContain("#1 [alice]:");
    expect(prompt).not.toContain(longPrior);
    expect(prompt).toContain("…");
  });

  test("mirrored tabs cannot overwrite the owner's live state or issue duplicate alerts", async () => {
    const transport = new FakeMultiTabTransport();
    const mirror = new FakeMultiTabTransport();
    mirror.pid = process.pid + 1;
    let clock = 1_700_000_000_000;
    const owner = new SwarmHub(repoDir, { transport, now: () => clock });
    const peer = new SwarmHub(repoDir, { transport: mirror, now: () => clock });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { state, worker } = await owner.addWorker(actor, {
      name: "qa-1",
      brief: "Inspect the first worktree",
      workspace: "share",
    });
    const other = await owner.addWorker(actor, {
      name: "qa-2",
      brief: "Inspect the second worktree",
      workspace: "share",
    });
    const first = worker.sessionId!;
    const second = other.worker.sessionId!;
    mirror.tabs.push({ ...transport.tabs[1]!, status: "idle", tokensTotal: 2512 });
    Object.assign(transport.tabs[1]!, { status: "running", tokensTotal: 82896, lastTool: "read" });
    Object.assign(transport.tabs[2]!, { status: "thinking", tokensTotal: 85408 });
    const original = owner.store.loadState(state.id);
    expect(owner.resolveActor(first)?.swarm.members[0]?.tokensTotal).toBe(82896);
    expect(owner.store.loadState(state.id)).toEqual(original);

    expect(owner.runWatchdogCheck(state.id)).toEqual([]);
    const published = owner.store.loadState(state.id)!;
    expect(published.members.map((m) => m.tokensTotal)).toEqual([82896, 85408]);
    const statePath = owner.store.statePath(state.id);
    const inode = fs.statSync(statePath).ino;
    for (let i = 0; i < 10; i++) {
      clock += 2000;
      expect(peer.resolveActor(second)?.swarm.members[0]?.tokensTotal).toBe(82896);
      expect(peer.runWatchdogCheck(state.id)).toEqual([]);
      expect(owner.resolveActor(first)?.swarm.members[1]?.status).toBe("working");
      expect(owner.runWatchdogCheck(state.id)).toEqual([]);
      expect(fs.statSync(statePath).ino).toBe(inode);
    }
    expect(owner.store.readMessages(state.id)).toHaveLength(2);
    await peer.postToBoard(actor, "Recorded a note, no wakeup");
    expect(owner.store.readMessages(state.id)).toHaveLength(3);
    transport.tabs[1]!.status = "idle";
    expect(owner.runWatchdogCheck(state.id)).toEqual([]);
    clock += 10_000;
    expect(owner.runWatchdogCheck(state.id).map((a) => a.kind)).toEqual(["silent-finish"]);
    expect(peer.runWatchdogCheck(state.id)).toEqual([]);
    expect(owner.runWatchdogCheck(state.id)).toEqual([]);
  });

  test("mentions wake without demanding a report, and a missed report survives Hub reload only once", async () => {
    let clock = 100_000;
    const transport = new FakeMultiTabTransport();
    const open = () => new SwarmHub(repoDir, { transport, now: () => clock });
    let hub = open();
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { state, worker } = await hub.addWorker(actor, { name: "host", brief: "Review" });
    const host = { ...actor, sessionId: worker.sessionId! };
    const check = () => hub.runWatchdogCheck(state.id).map((a) => a.kind);
    const finish = () => {
      transport.tabs[1]!.status = "running";
      check();
      clock += 1000;
      transport.tabs[1]!.status = "idle";
      expect(check()).toEqual([]);
    };
    await hub.postToBoard(host, "Review complete");
    expect((await hub.postToBoard(actor, "@host Tests passed")).woken).toEqual(["host"]);
    finish();
    clock += 60_000;
    expect(check()).toEqual([]);
    await hub.postToBoard(actor, "@host Verify", { expectReply: true });
    finish();
    clock += 9_999;
    expect(check()).toEqual([]);
    hub = open();
    clock++;
    expect(check()).toEqual(["silent-finish"]);
    hub = open();
    expect(check()).toEqual([]);
    await hub.postToBoard(actor, "@host Check again", { expectReply: true });
    finish();
    clock += 5000;
    await hub.postToBoard(host, "Done");
    clock += 10_000;
    expect(check()).toEqual([]);
  });

  test("same-PID restore and transient tab gaps do not produce stopped alerts", async () => {
    let clock = 100_000;
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport, now: () => clock });
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const { state } = await hub.addWorker(actor, { name: "qa", brief: "Test" });
    const check = () => hub.runWatchdogCheck(state.id).map((a) => a.kind);
    expect(check()).toEqual([]);
    const tab = transport.tabs.pop()!;
    transport.createdAt = new Date(clock).toISOString();
    expect(check()).toEqual([]);
    clock += 23_000;
    expect(check()).toEqual([]);
    expect(hub.store.loadState(state.id)?.members[0]?.status).toBe("waiting");
    tab.status = "Not Ready";
    transport.tabs.push(tab);
    expect(check()).toEqual([]);
    clock += 8_000;
    tab.status = "idle";
    expect(check()).toEqual([]);
    clock += 10_000;
    expect(check()).toEqual([]);
    transport.tabs.pop();
    expect(check()).toEqual([]);
    clock += 14_999;
    expect(check()).toEqual([]);
    clock++;
    expect(check()).toEqual(["stopped"]);
    expect(check()).toEqual([]);
  });

  test("the restored coordinator takes over publication only after the old host exits", async () => {
    const transport = new FakeMultiTabTransport();
    const previousPid = Number(
      execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }),
    );
    transport.pid = previousPid;
    const actor = { sessionId: "sess-coord", cwd: repoDir, availableModels: sampleModels };
    const original = new SwarmHub(repoDir, { transport });
    const { state } = await original.addWorker(actor, { name: "qa", brief: "Review" });
    transport.pid = process.pid;
    const restored = new SwarmHub(repoDir, { transport });
    transport.tabs[1]!.status = "running";
    restored.resolveActor(actor.sessionId);
    expect(restored.store.loadState(state.id)?.hostPid).toBe(previousPid);
    expect(restored.runWatchdogCheck(state.id)).toEqual([]);
    expect(restored.store.loadState(state.id)?.hostPid).toBe(process.pid);
    transport.tabs[1]!.status = "error";
    expect(restored.runWatchdogCheck(state.id).map((a) => a.kind)).toEqual(["error"]);
    expect(restored.runWatchdogCheck(state.id)).toEqual([]);
  });

  test("syncLiveStatuses ingests per-tab telemetry and async switchModel preserves concurrent sessionFile writes", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    const added = await hub.addWorker(coordActor, {
      name: "analyst",
      brief: "Analyze traces",
      workspace: "inherit",
    });
    const analyst = added.worker;
    const tab = transport.tabs.find((t) => t.sessionId === analyst.sessionId)!;
    tab.status = "running";
    tab.lastTool = "bash: bun test";
    tab.tokensTotal = 18_420;
    tab.cost = 0.052;
    tab.contextPercent = 24.5;

    const synced = hub.resolveActor("sess-coord")?.swarm.members[0];
    expect(synced?.lastTool).toBe("bash: bun test");
    expect(synced?.tokensTotal).toBe(18_420);
    expect(synced?.cost).toBe(0.052);
    expect(synced?.contextPercent).toBe(24.5);

    // Simulate concurrent sessionFile write arriving while switchModel awaits sendPrompt RPC
    tab.status = "idle";
    hub.resolveActor("sess-coord");
    const origSendPrompt = transport.sendPrompt.bind(transport);
    transport.sendPrompt = async (opts) => {
      hub.recordSessionFile(analyst.sessionId!, "/tmp/sessions/analyst-concurrent.jsonl");
      await origSendPrompt(opts);
    };
    await hub.switchModel(coordActor, { name: "analyst", model: "anthropic/claude-haiku-4" });
    const afterSwitch = hub.resolveActor("sess-coord")?.swarm.members[0];
    expect(afterSwitch?.model).toBe("anthropic/claude-haiku-4");
    expect(afterSwitch?.sessionFile).toBe("/tmp/sessions/analyst-concurrent.jsonl");
  });

  test("addWorker closes orphan tab if explicit /model command fails after createTab", async () => {
    const transport = new FakeMultiTabTransport();
    const origSendPrompt = transport.sendPrompt.bind(transport);
    transport.sendPrompt = async (opts) => {
      if (opts.prompt.startsWith("/model ")) {
        throw new Error("model switch failed");
      }
      await origSendPrompt(opts);
    };
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    await expect(
      hub.addWorker(coordActor, {
        name: "badmodel",
        brief: "Should clean up tab",
        workspace: "inherit",
        model: "anthropic/claude-haiku-4",
      }),
    ).rejects.toThrow("model switch failed");
    // Only the coordinator tab remains; the half-initialized worker tab was closed
    expect(transport.tabs.map((t) => t.sessionId)).toEqual(["sess-coord"]);
    transport.sendPrompt = origSendPrompt;
    const retry = await hub.addWorker(coordActor, { name: "badmodel", brief: "Retry" });
    expect(retry.worker.tabTitle).toBe("S:badmodel");
  });

  test("diffWorker & mergeWorker land share worktree cleanly, abort conflicts safely, and kill deletes merged branch", async () => {
    const transport = new FakeMultiTabTransport();
    const hub = new SwarmHub(repoDir, { transport });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    const added = await hub.addWorker(coordActor, {
      name: "merger",
      brief: "Implement feature in worktree",
      workspace: "share",
    });
    const merger = added.worker;
    const tab = transport.tabs.find((t) => t.sessionId === merger.sessionId)!;
    tab.status = "idle";

    fs.writeFileSync(path.join(merger.workdir, "feat.ts"), "export const feat = 42;\n");
    execFileSync("git", ["add", "feat.ts"], { cwd: merger.workdir });
    execFileSync("git", ["commit", "-q", "-m", "add feat"], { cwd: merger.workdir });

    const diff = await hub.diffWorker(coordActor, "merger");
    expect(diff.report.commits).toHaveLength(1);
    expect(diff.report.stat).toContain("feat.ts");

    const merged = await hub.mergeWorker(coordActor, "merger");
    expect(merged.result.merged).toBe(true);
    expect(merged.result.commits).toBe(1);
    expect(fs.existsSync(path.join(repoDir, "feat.ts"))).toBe(true);

    // After clean merge, non-force kill succeeds and deletes temporary swarm/* branch
    const killed = await hub.killWorker(coordActor, "merger");
    expect(killed.killed).toEqual(["merger"]);
    const branches = execFileSync("git", ["branch", "--list", "swarm/*"], {
      cwd: repoDir,
      encoding: "utf-8",
    }).trim();
    expect(branches).toBe("");

    // Conflict safety: conflicting worker branch aborts cleanly leaving root repo clean
    const conflictAdded = await hub.addWorker(coordActor, {
      name: "conflicter",
      brief: "Edit README",
      workspace: "share",
    });
    const conflicter = conflictAdded.worker;
    const cTab = transport.tabs.find((t) => t.sessionId === conflicter.sessionId)!;
    cTab.status = "idle";
    fs.writeFileSync(path.join(conflicter.workdir, "README.md"), "# worker change\n");
    execFileSync("git", ["add", "README.md"], { cwd: conflicter.workdir });
    execFileSync("git", ["commit", "-q", "-m", "worker readme"], { cwd: conflicter.workdir });

    fs.writeFileSync(path.join(repoDir, "README.md"), "# root change\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "root readme"], { cwd: repoDir });

    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
    git("switch", "-qc", "pending");
    git("commit", "-qm", "pending", "--allow-empty");
    git("switch", "-q", "main");
    git("merge", "--no-ff", "--no-commit", "pending");
    const pending = git("rev-parse", "MERGE_HEAD");
    await expect(hub.mergeWorker(coordActor, "conflicter")).rejects.toThrow(/merge is in progress/);
    expect(git("rev-parse", "MERGE_HEAD")).toBe(pending);
    git("merge", "--abort");
    await expect(hub.mergeWorker(coordActor, "conflicter")).rejects.toThrow(/Merge conflict/);
    const rootStatus = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
      cwd: repoDir,
      encoding: "utf-8",
    }).trim();
    expect(rootStatus).toBe("");

    await hub.killWorker(coordActor, "all", { force: true });
  });

  test("watchdog suppresses needs-input coordinator wakeup while human is focused on that worker tab", async () => {
    const transport = new FakeMultiTabTransport();
    let clock = 1_700_000_000_000;
    const hub = new SwarmHub(repoDir, {
      transport,
      needsInputAlertMs: 45_000,
      now: () => clock,
    });
    const coordActor = {
      sessionId: "sess-coord",
      cwd: repoDir,
      availableModels: sampleModels,
      currentModelRef: "anthropic/claude-sonnet-4",
    };

    const added = await hub.addWorker(coordActor, {
      name: "focused",
      brief: "Needs permission",
      workspace: "inherit",
    });
    const worker = added.worker;
    const tab = transport.tabs.find((t) => t.sessionId === worker.sessionId)!;
    tab.status = "running";
    tab.waitingForInputCount = 1;
    hub.runWatchdogCheck(added.state.id);
    clock += 46_000;
    const alerts = hub.runWatchdogCheck(added.state.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.kind).toBe("needs-input");

    // Human is currently looking at the worker tab -> suppress coordinator LLM wakeup
    transport.activeTabId = worker.sessionId!;
    const before = transport.prompts.length;
    const wokenWhileFocused = await hub.notifyCoordinatorOfWatchdogAlerts(
      added.state.id,
      alerts,
      coordActor,
    );
    expect(wokenWhileFocused).toBe(false);
    expect(transport.prompts.length).toBe(before);

    // Human is on another tab -> coordinator wakes normally
    transport.activeTabId = "sess-coord";
    const wokenAway = await hub.notifyCoordinatorOfWatchdogAlerts(
      added.state.id,
      alerts,
      coordActor,
    );
    expect(wokenAway).toBe(true);
    expect(transport.prompts.length).toBe(before + 1);
  });
});
