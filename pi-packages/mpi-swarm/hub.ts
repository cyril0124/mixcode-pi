/**
 * mpi-swarm: SwarmHub coordinator + shared board routing + multi-tab & pure-Pi runtimes.
 */

import * as crypto from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createCtlMultiTabTransport,
  type InstanceSnapshot,
  type MultiTabTransport,
} from "./ctl-bridge.js";
import { SwarmStore, validateWorkerName } from "./store.js";
import type {
  SwarmBoardMessage,
  SwarmMember,
  SwarmMemberHealth,
  SwarmMemberStatus,
  SwarmModelChoice,
  SwarmState,
  SwarmTabColor,
  SwarmWorkspaceMode,
} from "./types.js";
import {
  cleanupWorkerWorkspace,
  diffWorkerWorkspace,
  inspectWorkerWorkspaceSafety,
  mergeWorkerWorkspace,
  prepareWorkerWorkspace,
  type WorkspaceDiffReport,
  type WorkspaceMergeResult,
} from "./workspace.js";

const SWARM_TAB_PREFIX = "S:";
export const SWARM_TAB_COLOR_PALETTE: readonly SwarmTabColor[] = [
  "cyan",
  "magenta",
  "green",
  "yellow",
  "blue",
  "red",
];
const MAX_BOARD_HOPS_PER_MINUTE = 24;
const RECENT_WAKE_CONTEXT_LIMIT = 5;
const RECENT_WAKE_ENTRY_MAX_CHARS = 280;
const COMPACTION_RECENT_MESSAGES_LIMIT = 3;
const COMPACTION_MSG_MAX_CHARS = 160;
const COMPACTION_BRIEF_MAX_CHARS = 220;
const PEEK_BOARD_POST_MAX_CHARS = 240;
const PEEK_IN_PROCESS_REPLY_MAX_CHARS = 600;
const PROGRESS_HEARTBEAT_MIN_INTERVAL_MS = 10_000;
const WATCHDOG_PEEK_TAIL_MAX_CHARS = 240;
export const DEFAULT_NEEDS_INPUT_ALERT_MS = 45_000;
export const DEFAULT_STALLED_ALERT_MS = 5 * 60_000;

export interface SwarmWatchdogThresholds {
  readonly needsInputAlertMs?: number;
  readonly stalledAlertMs?: number;
  readonly now?: () => number;
}

export type SwarmWatchdogAlertKind =
  | "needs-input"
  | "stalled"
  | "error"
  | "stopped"
  | "silent-finish";

export interface SwarmWatchdogAlert {
  readonly memberName: string;
  readonly kind: SwarmWatchdogAlertKind;
  readonly elapsedMs: number;
  readonly message: string;
}

export interface SwarmPeekReport {
  readonly swarmId: string;
  readonly targetName: string;
  readonly status: SwarmMemberStatus;
  readonly health: SwarmMemberHealth;
  readonly healthReason?: string;
  readonly tabTitle?: string;
  readonly workspace?: SwarmWorkspaceMode;
  readonly branch?: string;
  readonly model?: string;
  readonly lastTool?: string;
  readonly lastMessage?: string;
  readonly screenTail?: string;
  readonly lastBoardPost?: string;
  readonly sessionFile?: string;
}

/**
 * Compact post-compaction identity anchor so a worker or coordinator never forgets
 * its swarm role, isolated worktree/branch, or how to reply via `swarm_post`.
 */
export function formatCompactionIdentityAnchor(
  swarm: SwarmState,
  memberName: string,
  recentMessages: readonly SwarmBoardMessage[],
): string {
  const member = swarm.members.find((m) => m.name === memberName);
  const roleLine =
    memberName === "coordinator"
      ? `Role: coordinator of swarm "${swarm.title}" (${swarm.id}), rootCwd=${swarm.rootCwd}`
      : `Role: worker @${memberName} in swarm "${swarm.title}" (${swarm.id}), workspace=${member?.workspace ?? "inherit"}, cwd=${member?.workdir ?? swarm.rootCwd}${member?.branch ? `, branch=${member.branch}` : ""}`;
  const liveRoster = swarm.members
    .filter((m) => m.status !== "killed")
    .map((m) => `@${m.name}(${m.status})`)
    .join(", ");
  const recent = recentMessages
    .slice(-COMPACTION_RECENT_MESSAGES_LIMIT)
    .map(
      (m) =>
        `  #${m.id} [@${m.from}]: ${m.text.replace(/\s+/g, " ").slice(0, COMPACTION_MSG_MAX_CHARS)}`,
    )
    .join("\n");
  return [
    "<mpi-swarm-identity>",
    "Context was compacted. Keep your swarm identity and collaboration contract:",
    roleLine,
    `Active roster: @coordinator${liveRoster ? `, ${liveRoster}` : ""}`,
    member?.brief
      ? `Original brief: ${member.brief.replace(/\s+/g, " ").slice(0, COMPACTION_BRIEF_MAX_CHARS)}`
      : undefined,
    recent ? `Recent board messages:\n${recent}` : "Recent board messages: (none)",
    "Always report results or hand off work via `swarm_post` with explicit `@<name>` (e.g. `@coordinator`).",
    "</mpi-swarm-identity>",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface SwarmActorContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly currentModelRef?: string;
  readonly availableModels: readonly SwarmModelChoice[];
  readonly resolveModel?: (query: string) => Model<Api> | undefined;
  readonly setSelfModel?: (model: Model<Api>) => Promise<boolean>;
  readonly sendSelfFollowUp?: (text: string) => void;
}

export interface AddWorkerOptions {
  readonly name: string;
  readonly brief: string;
  readonly workspace?: SwarmWorkspaceMode;
  readonly model?: string;
  readonly fork?: string;
  readonly n?: number;
  readonly tasks?: readonly string[];
}

export interface AddWorkerResult {
  readonly state: SwarmState;
  readonly added: readonly SwarmMember[];
  readonly message: SwarmBoardMessage;
}

interface InProcessWorkerHandle {
  readonly session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  busy: boolean;
}

/** Build the Multi-Tab title for a worker (`S:<name>` when solo, `S<badge>:<name>` when multi-swarm). */
export function formatWorkerTabTitle(
  swarm: Pick<SwarmState, "badge">,
  workerName: string,
  numbered: boolean,
): string {
  const badge = swarm.badge ?? 1;
  return numbered || badge > 1 ? `S${badge}:${workerName}` : `${SWARM_TAB_PREFIX}${workerName}`;
}

/** Normalize a live tab status into a swarm member status. */
export function mapTabStatusToMemberStatus(tabStatus: string | undefined): SwarmMemberStatus {
  if (!tabStatus) return "stopped";
  const s = tabStatus.toLowerCase();
  if (s === "running" || s === "thinking" || s === "compacting" || s === "not ready") {
    return "working";
  }
  return "waiting";
}

/** Resolve a requested model string against available models (exact provider/id, id, or display name). */
export function findMatchingModelChoice(
  query: string,
  choices: readonly SwarmModelChoice[],
): SwarmModelChoice | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return (
    choices.find((m) => m.ref.toLowerCase() === needle) ??
    choices.find((m) => m.id.toLowerCase() === needle) ??
    choices.find((m) => m.name.toLowerCase() === needle) ??
    choices.find(
      (m) => m.ref.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle),
    )
  );
}

/** Format the board message delivered into a worker or coordinator prompt. */
export function formatBoardWakePrompt(
  swarm: SwarmState,
  recipientName: string,
  message: SwarmBoardMessage,
  recentMessages: readonly SwarmBoardMessage[],
): string {
  const recent = recentMessages
    .filter((m) => m.id !== message.id)
    .slice(-RECENT_WAKE_CONTEXT_LIMIT)
    .map((m) => {
      const compact = m.text.replace(/\s+/g, " ").trim();
      const clipped =
        compact.length > RECENT_WAKE_ENTRY_MAX_CHARS
          ? `${compact.slice(0, RECENT_WAKE_ENTRY_MAX_CHARS - 1)}…`
          : compact;
      return `#${m.id} [${m.from}]: ${clipped}`;
    })
    .join("\n");
  const member = swarm.members.find((m) => m.name === recipientName);
  const workspaceHint = member
    ? `Your roster name is "${member.name}" (workspace: ${member.workspace}, cwd: ${member.workdir}${member.branch ? `, branch: ${member.branch}` : ""}).`
    : `You are the coordinator of swarm "${swarm.title}".`;
  return [
    `[Swarm "${swarm.title}" · Board Message #${message.id}]`,
    workspaceHint,
    `From: @${message.from}`,
    "",
    message.text,
    "",
    "Recent board context (prior messages, truncated):",
    recent || "(none)",
    "",
    "When you want to reply or hand off work, call `swarm_post` with `@<name>` (e.g. `@coordinator` or another worker) so only mentioned members wake up.",
  ].join("\n");
}

function hostExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export class SwarmHub {
  readonly store: SwarmStore;
  readonly transport: MultiTabTransport;
  private readonly listeners = new Set<() => void>();
  private readonly inProcessWorkers = new Map<string, InProcessWorkerHandle>();
  private readonly recentWakeTimestamps = new Map<string, number[]>();
  private readonly killingMembers = new Set<string>();
  private readonly alertedHealthByMember = new Map<string, SwarmWatchdogAlertKind>();
  private readonly silentFinishNotifiedDispatch = new Map<string, number>();
  private readonly appliedTabColors = new Map<string, string>();
  private readonly needsInputAlertMs: number;
  private readonly stalledAlertMs: number;
  private readonly nowFn: () => number;

  constructor(
    readonly rootCwd: string,
    options?: { transport?: MultiTabTransport } & SwarmWatchdogThresholds,
  ) {
    this.store = new SwarmStore(rootCwd);
    this.transport = options?.transport ?? createCtlMultiTabTransport();
    this.needsInputAlertMs = options?.needsInputAlertMs ?? DEFAULT_NEEDS_INPUT_ALERT_MS;
    this.stalledAlertMs = options?.stalledAlertMs ?? DEFAULT_STALLED_ALERT_MS;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Never let one subscriber break others.
      }
    }
  }

  /** Identify which active swarm and roster role `sessionId` belongs to, if any. */
  resolveActor(sessionId: string): { swarm: SwarmState; memberName: string } | undefined {
    const entry = this.store.findMembershipBySession(sessionId);
    if (!entry) return undefined;
    const swarm = this.store.loadState(entry.swarmId);
    if (!swarm || swarm.closed) return undefined;
    if (entry.memberName === "coordinator") {
      if (swarm.coordinatorSessionId !== sessionId) return undefined;
    } else {
      const member = swarm.members.find(
        (m) => m.name === entry.memberName && m.status !== "killed",
      );
      if (member?.sessionId !== sessionId) return undefined;
    }
    return { swarm: this.syncLiveStatuses(swarm), memberName: entry.memberName };
  }

  /** Persist the on-disk `.jsonl` transcript path for `sessionId` once known. */
  recordSessionFile(sessionId: string, sessionFile: string | undefined): void {
    if (!sessionFile) return;
    const entry = this.store.findMembershipBySession(sessionId);
    if (!entry) return;
    const swarm = this.store.loadState(entry.swarmId);
    if (!swarm || swarm.closed) return;
    if (entry.memberName === "coordinator") {
      if (swarm.coordinatorSessionFile === sessionFile) return;
      this.store.saveState({
        ...swarm,
        coordinatorSessionFile: sessionFile,
        updatedAt: Date.now(),
      });
      return;
    }
    const member = swarm.members.find((m) => m.name === entry.memberName && m.status !== "killed");
    if (!member || member.sessionId !== sessionId || member.sessionFile === sessionFile) return;
    this.store.upsertMember(swarm.id, {
      ...member,
      sessionFile,
      updatedAt: Date.now(),
    });
  }

  /**
   * Zero-token liveness heartbeat updated from worker tool/turn events so long-running
   * active tasks do not false-alarm as stalled. Pass `force: true` on `turn_end` so short
   * turns still record completion activity past `lastDispatchedAt`.
   */
  recordProgress(sessionId: string, options?: { force?: boolean }): void {
    const entry = this.store.findMembershipBySession(sessionId);
    if (!entry || entry.memberName === "coordinator") return;
    const swarm = this.store.loadState(entry.swarmId);
    if (!swarm || swarm.closed) return;
    const member = swarm.members.find((m) => m.name === entry.memberName && m.status !== "killed");
    if (!member || member.sessionId !== sessionId) return;
    const now = this.nowFn();
    if (
      !options?.force &&
      member.health !== "stalled" &&
      member.lastProgressAt !== undefined &&
      now - member.lastProgressAt < PROGRESS_HEARTBEAT_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.store.upsertMember(swarm.id, {
      ...member,
      lastProgressAt: now,
      ...(member.health === "stalled" ? { health: "ok", healthReason: undefined } : {}),
      updatedAt: now,
    });
  }

  /**
   * Bounded live inspection of a swarm member (last tool call, last reply, optional screen tail
   * when blocked/stalled, last board post, and on-disk sessionFile path for archival lookup).
   */
  async peekWorker(actor: SwarmActorContext, name: string): Promise<SwarmPeekReport> {
    const resolved = this.resolveActor(actor.sessionId);
    if (!resolved) throw new Error("No active swarm in this session.");
    const target = name.trim().toLowerCase();
    if (!target) throw new Error("peek requires a target member name.");

    const messages = this.store.readMessages(resolved.swarm.id);
    const latestBoard = [...messages].reverse().find((m) => m.from === target);
    const lastBoardPost = latestBoard
      ? `#${latestBoard.id}: ${latestBoard.text.replace(/\s+/g, " ").slice(0, PEEK_BOARD_POST_MAX_CHARS)}`
      : undefined;

    if (target === "coordinator") {
      const live =
        this.transport.isAvailable() && this.transport.peekTab
          ? await this.transport.peekTab(resolved.swarm.coordinatorSessionId)
          : {};
      return {
        swarmId: resolved.swarm.id,
        targetName: "coordinator",
        status: "waiting",
        health: "ok",
        tabTitle: resolved.swarm.coordinatorTabTitle,
        lastTool: live.lastTool,
        lastMessage: live.lastMessage,
        lastBoardPost,
        sessionFile: resolved.swarm.coordinatorSessionFile,
      };
    }

    const member = resolved.swarm.members.find((m) => m.name === target);
    if (!member) {
      throw new Error(`Unknown swarm member "${name}".`);
    }

    let lastTool: string | undefined;
    let lastMessage: string | undefined;
    let screenTail: string | undefined;
    const includeScreen =
      member.health === "needs-input" || member.health === "stalled" || member.health === "error";

    if (
      member.status !== "killed" &&
      member.runtimeKind === "multi-tab" &&
      member.sessionId &&
      this.transport.isAvailable() &&
      this.transport.peekTab
    ) {
      const live = await this.transport.peekTab(member.sessionId, { includeScreen });
      lastTool = live.lastTool;
      lastMessage = live.lastMessage;
      screenTail = live.screenTail;
    } else if (member.runtimeKind === "in-process") {
      const handle = this.inProcessWorkers.get(`${resolved.swarm.id}:${member.name}`);
      const sessionMsgs = handle?.session.messages ?? [];
      for (let i = sessionMsgs.length - 1; i >= 0; i--) {
        const msg = sessionMsgs[i] as { role?: string; content?: unknown };
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          for (let j = msg.content.length - 1; j >= 0; j--) {
            const part = msg.content[j] as {
              type?: string;
              text?: string;
              name?: string;
            };
            if (!lastTool && part.type === "toolCall" && part.name) {
              lastTool = part.name;
            }
            if (!lastMessage && part.type === "text" && part.text?.trim()) {
              lastMessage = part.text.trim().slice(0, PEEK_IN_PROCESS_REPLY_MAX_CHARS);
            }
          }
          if (lastMessage || lastTool) break;
        }
      }
    }

    return {
      swarmId: resolved.swarm.id,
      targetName: member.name,
      status: member.status,
      health: member.health ?? "ok",
      healthReason: member.healthReason,
      tabTitle: member.tabTitle,
      workspace: member.workspace,
      branch: member.branch,
      model: member.model,
      lastTool,
      lastMessage,
      screenTail,
      lastBoardPost,
      sessionFile: member.sessionFile,
    };
  }

  /** Ensure a swarm exists for this session (creating one with `sessionId` as coordinator if needed). */
  ensureSwarm(
    actor: SwarmActorContext,
    initialTitle?: string,
  ): { swarm: SwarmState; memberName: string } {
    const existing = this.resolveActor(actor.sessionId);
    if (existing) {
      return existing;
    }
    const now = Date.now();
    const id = `sw-${crypto.randomBytes(3).toString("hex")}`;
    const snap = this.transport.isAvailable() ? this.transport.readSnapshot() : undefined;
    const coordTab = snap?.tabs.find((t) => t.sessionId === actor.sessionId);
    const activeSwarms = this.store.listSwarms().filter((s) => !s.closed);
    const usedBadges = new Set(activeSwarms.map((s) => s.badge).filter((b): b is number => !!b));
    let badge = 1;
    while (usedBadges.has(badge)) badge++;
    const title = initialTitle?.trim() || `Swarm #${badge}`;
    const usedColors = new Set(
      activeSwarms.map((s) => s.color).filter((c): c is SwarmTabColor => !!c),
    );
    const color =
      SWARM_TAB_COLOR_PALETTE.find((c) => !usedColors.has(c)) ??
      SWARM_TAB_COLOR_PALETTE[(badge - 1) % SWARM_TAB_COLOR_PALETTE.length]!;
    const state: SwarmState = {
      version: 1,
      id,
      title,
      badge,
      color,
      rootCwd: this.rootCwd,
      coordinatorSessionId: actor.sessionId,
      coordinatorTabTitle: coordTab?.title,
      hostPid: snap?.pid ?? process.pid,
      createdAt: now,
      updatedAt: now,
      members: [],
      nextMessageId: 1,
    };
    this.store.saveState(state);
    void this.syncMultiSwarmTabVisuals(state);
    this.emitChange();
    return { swarm: state, memberName: "coordinator" };
  }

  private countActiveSwarms(): number {
    return this.store.listSwarms().filter((s) => !s.closed).length;
  }

  /**
   * Apply coordinator tab color and, when multiple swarms run concurrently, upgrade any
   * unnumbered `S:<name>` worker tabs on sibling swarms to `S<badge>:<name>` for clarity.
   */
  async syncMultiSwarmTabVisuals(swarm: SwarmState): Promise<void> {
    if (!this.transport.isAvailable()) return;
    if (
      swarm.color &&
      this.transport.setTabColor &&
      this.appliedTabColors.get(swarm.coordinatorSessionId) !== swarm.color
    ) {
      this.appliedTabColors.set(swarm.coordinatorSessionId, swarm.color);
      try {
        await this.transport.setTabColor(swarm.coordinatorSessionId, swarm.color);
      } catch {
        this.appliedTabColors.delete(swarm.coordinatorSessionId);
        // Best-effort color sync; never fail swarm creation.
      }
    }
    const openSwarms = this.store.listSwarms().filter((s) => !s.closed);
    if (openSwarms.length < 2 || !this.transport.renameTab) return;

    for (const other of openSwarms) {
      const badge = other.badge ?? 1;
      for (const member of other.members) {
        if (member.status === "killed" || member.runtimeKind !== "multi-tab" || !member.sessionId) {
          continue;
        }
        const unnumbered = `${SWARM_TAB_PREFIX}${member.name}`;
        if (member.tabTitle === unnumbered) {
          const nextTitle = `S${badge}:${member.name}`;
          try {
            await this.transport.renameTab(member.sessionId, nextTitle);
            this.store.patchMember(other.id, member.name, {
              tabTitle: nextTitle,
              updatedAt: Date.now(),
            });
          } catch {
            // Best-effort rename when sibling tab is busy or gone.
          }
        }
      }
    }
  }

  private localSnapshot(): InstanceSnapshot | undefined {
    return this.transport.isAvailable() ? this.transport.readSnapshot() : undefined;
  }

  // Mirrored tabs have independent runtimes. A peer's idle snapshot says nothing
  // about the owner's workers, and a read from a file watcher must never publish.
  syncLiveStatuses(swarm: SwarmState, snap = this.localSnapshot()): SwarmState {
    if (swarm.hostPid !== undefined && swarm.hostPid !== (snap?.pid ?? process.pid)) return swarm;
    const tabsBySession = new Map((snap?.tabs ?? []).map((t) => [t.sessionId, t]));
    const now = this.nowFn();
    let changed = false;
    const members = swarm.members.map((member) => {
      if (member.status === "killed") return member;
      let nextStatus: SwarmMemberStatus = member.status;
      let nextTabTitle = member.tabTitle;
      let waitingForInputCount = 0;
      let tabErrored = false;
      let nextLastTool = member.lastTool;
      let nextTokensTotal = member.tokensTotal;
      let nextCost = member.cost;
      let nextContextPercent = member.contextPercent;

      if (member.runtimeKind === "multi-tab") {
        if (!snap) return member;
        if (member.sessionId) {
          const tab = tabsBySession.get(member.sessionId);
          nextStatus = tab ? mapTabStatusToMemberStatus(tab.status) : "stopped";
          if (tab && tab.title !== member.tabTitle) nextTabTitle = tab.title;
          tabErrored = tab?.status?.toLowerCase() === "error";
          waitingForInputCount = tab?.waitingForInputCount ?? 0;
          if (tab) {
            if (tab.lastTool !== undefined) nextLastTool = tab.lastTool;
            if (tab.tokensTotal !== undefined) nextTokensTotal = tab.tokensTotal;
            if (tab.cost !== undefined) nextCost = tab.cost;
            if (tab.contextPercent !== undefined) nextContextPercent = tab.contextPercent;
          }
        }
      } else {
        const handle = this.inProcessWorkers.get(`${swarm.id}:${member.name}`);
        nextStatus = handle ? (handle.busy ? "working" : "waiting") : "stopped";
      }

      const nextWorkingSince = nextStatus === "working" ? (member.workingSince ?? now) : undefined;
      let nextLastProgressAt = member.lastProgressAt;
      if (nextStatus === "working") {
        if (member.workingSince === undefined) {
          nextLastProgressAt = now;
        } else if (nextLastProgressAt === undefined) {
          nextLastProgressAt = nextWorkingSince;
        }
      }
      const observedRunning =
        member.workingSince !== undefined ||
        (member.lastDispatchedAt !== undefined &&
          member.lastProgressAt !== undefined &&
          member.lastProgressAt > member.lastDispatchedAt);
      let nextLastWorkingEndedAt = member.lastWorkingEndedAt;
      if (
        member.status === "working" &&
        nextStatus === "waiting" &&
        !tabErrored &&
        observedRunning
      ) {
        nextLastWorkingEndedAt = now;
      } else if (nextStatus === "working") {
        nextLastWorkingEndedAt = undefined;
      }
      const nextWaitingInputSince =
        waitingForInputCount > 0 ? (member.waitingForInputSince ?? now) : undefined;

      let nextHealth: SwarmMemberHealth = "ok";
      let nextHealthReason: string | undefined;
      if (tabErrored) {
        nextHealth = "error";
        nextHealthReason = "tab reported an error";
      } else if (nextWaitingInputSince !== undefined) {
        const waitSec = Math.max(0, Math.round((now - nextWaitingInputSince) / 1000));
        if (now - nextWaitingInputSince >= this.needsInputAlertMs) {
          nextHealth = "needs-input";
          nextHealthReason = `waiting for input (${waitSec}s)`;
        }
      } else if (nextWorkingSince !== undefined) {
        const progressRef = nextLastProgressAt ?? nextWorkingSince;
        if (now - progressRef >= this.stalledAlertMs) {
          const stallSec = Math.max(1, Math.round((now - progressRef) / 1000));
          nextHealth = "stalled";
          nextHealthReason = `working without progress (${stallSec}s)`;
        }
      }

      if (
        nextStatus !== member.status ||
        nextTabTitle !== member.tabTitle ||
        nextHealth !== (member.health ?? "ok") ||
        nextHealthReason !== member.healthReason ||
        nextWorkingSince !== member.workingSince ||
        nextLastProgressAt !== member.lastProgressAt ||
        nextLastWorkingEndedAt !== member.lastWorkingEndedAt ||
        nextWaitingInputSince !== member.waitingForInputSince ||
        nextLastTool !== member.lastTool ||
        nextTokensTotal !== member.tokensTotal ||
        nextCost !== member.cost ||
        nextContextPercent !== member.contextPercent
      ) {
        changed = true;
        return {
          ...member,
          status: nextStatus,
          tabTitle: nextTabTitle,
          health: nextHealth,
          healthReason: nextHealthReason,
          workingSince: nextWorkingSince,
          lastProgressAt: nextLastProgressAt,
          lastWorkingEndedAt: nextLastWorkingEndedAt,
          waitingForInputSince: nextWaitingInputSince,
          lastTool: nextLastTool,
          tokensTotal: nextTokensTotal,
          cost: nextCost,
          contextPercent: nextContextPercent,
          updatedAt: now,
        };
      }
      return member;
    });
    return changed ? { ...swarm, members, updatedAt: now } : swarm;
  }

  /**
   * Run one watchdog check across `swarmId`: emit one-shot board system alerts when a
   * worker enters `needs-input`, `stalled`, `error`, unexpected `stopped`, or finishes a
   * dispatched turn without posting (`silent-finish`), and clear latches once recovered.
   */
  runWatchdogCheck(swarmId: string): SwarmWatchdogAlert[] {
    const raw = this.store.loadState(swarmId);
    if (!raw || raw.closed) return [];
    const snap = this.localSnapshot();
    if (!snap && raw.members.some((m) => m.runtimeKind === "multi-tab" && m.status !== "killed"))
      return [];
    const hostPid = snap?.pid ?? process.pid;
    if (raw.hostPid !== hostPid) {
      if (raw.hostPid !== undefined && !hostExited(raw.hostPid)) return [];
      if (snap && !snap.tabs.some((tab) => tab.sessionId === raw.coordinatorSessionId)) return [];
    }
    const owned = raw.hostPid === hostPid ? raw : { ...raw, hostPid };
    const swarm = this.syncLiveStatuses(owned, snap);
    if (swarm !== raw) this.store.saveState(swarm);
    const now = this.nowFn();
    const alerts: SwarmWatchdogAlert[] = [];

    for (const member of swarm.members) {
      const key = `${swarm.id}:${member.name}`;
      if (this.killingMembers.has(key)) continue;
      if (member.status === "killed") {
        this.alertedHealthByMember.delete(key);
        this.silentFinishNotifiedDispatch.delete(key);
        continue;
      }

      const health: SwarmMemberHealth = member.health ?? "ok";
      let activeAlert: Exclude<SwarmWatchdogAlertKind, "silent-finish"> | undefined;
      if (member.status === "stopped") {
        activeAlert = "stopped";
      } else if (health !== "ok") {
        activeAlert = health;
      }

      const tabLabel = member.tabTitle ? ` (${member.tabTitle})` : "";
      const prev = this.alertedHealthByMember.get(key);

      if (activeAlert) {
        if (prev === activeAlert) continue;
        this.alertedHealthByMember.set(key, activeAlert);

        let elapsedMs = 0;
        let text: string;
        if (activeAlert === "needs-input") {
          elapsedMs = Math.max(0, now - (member.waitingForInputSince ?? now));
          const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
          text = `Watchdog: @${member.name}${tabLabel} needs user input (${elapsedSec}s). Switch to its tab or run /swarm board to inspect.`;
        } else if (activeAlert === "stalled") {
          const ref = member.lastProgressAt ?? member.workingSince ?? now;
          elapsedMs = Math.max(0, now - ref);
          const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
          text = `Watchdog: @${member.name}${tabLabel} appears stalled (${elapsedSec}s without progress). Switch to its tab or run /swarm interrupt ${member.name}.`;
        } else if (activeAlert === "error") {
          text = `Watchdog: @${member.name}${tabLabel} tab reported an error. Run /swarm peek ${member.name} or switch to its tab to inspect.`;
        } else {
          text = `Watchdog: @${member.name}${tabLabel} tab stopped unexpectedly. Post @${member.name} to revive or kill it to clean up.`;
        }

        this.store.appendMessage(swarm.id, {
          from: "watchdog",
          text,
          mentions: [],
          kind: "system",
        });
        alerts.push({ memberName: member.name, kind: activeAlert, elapsedMs, message: text });
        continue;
      }

      if (prev !== undefined) {
        this.alertedHealthByMember.delete(key);
      }

      if (
        member.status === "waiting" &&
        member.lastDispatchedAt !== undefined &&
        member.lastWorkingEndedAt !== undefined &&
        member.lastWorkingEndedAt >= member.lastDispatchedAt &&
        (member.lastBoardPostAt ?? 0) < member.lastDispatchedAt &&
        this.silentFinishNotifiedDispatch.get(key) !== member.lastDispatchedAt
      ) {
        this.silentFinishNotifiedDispatch.set(key, member.lastDispatchedAt);
        const elapsedMs = Math.max(0, now - member.lastWorkingEndedAt);
        const text = `Watchdog: @${member.name}${tabLabel} finished its turn without posting to the board. Run /swarm peek ${member.name} or nudge via swarm_post.`;
        this.store.appendMessage(swarm.id, {
          from: "watchdog",
          text,
          mentions: [],
          kind: "system",
        });
        alerts.push({ memberName: member.name, kind: "silent-finish", elapsedMs, message: text });
      }
    }

    if (alerts.length > 0) this.emitChange();
    return alerts;
  }

  /**
   * Wake the coordinator once with a bounded peek summary for newly emitted watchdog alerts
   * so stalled/errored/silent workers are surfaced directly to the coordinator LLM.
   * Suppresses `needs-input` LLM wakeups while the human is actively focused on that worker tab.
   */
  async notifyCoordinatorOfWatchdogAlerts(
    swarmId: string,
    alerts: readonly SwarmWatchdogAlert[],
    actor: SwarmActorContext,
  ): Promise<boolean> {
    if (alerts.length === 0) return false;
    const swarm = this.store.loadState(swarmId);
    if (!swarm || swarm.closed) return false;

    const activeTabId = this.transport.isAvailable()
      ? this.transport.readSnapshot()?.activeTabId
      : undefined;
    const actionable = alerts.filter((alert) => {
      if (alert.kind !== "needs-input" || !activeTabId) return true;
      const member = swarm.members.find((m) => m.name === alert.memberName);
      return member?.sessionId !== activeTabId;
    });
    if (actionable.length === 0) return false;

    const lines: string[] = [];
    for (const alert of actionable) {
      const details: string[] = [];
      try {
        const peek = await this.peekWorker(actor, alert.memberName);
        if (peek.lastTool) details.push(`lastTool=${peek.lastTool}`);
        if (peek.lastMessage) {
          const reply = peek.lastMessage
            .replace(/\s+/g, " ")
            .slice(0, WATCHDOG_PEEK_TAIL_MAX_CHARS);
          details.push(`lastMessage="${reply}"`);
        }
        if (peek.screenTail) {
          const tail = peek.screenTail.replace(/\s+/g, " ").slice(0, WATCHDOG_PEEK_TAIL_MAX_CHARS);
          details.push(`screenTail="${tail}"`);
        }
      } catch {
        // Best-effort peek enrichment; still deliver the watchdog alert.
      }
      const suffix = details.length > 0 ? ` | ${details.join(" · ")}` : "";
      lines.push(`- [${alert.kind}] @${alert.memberName}: ${alert.message}${suffix}`);
    }

    const prompt = [
      `[Swarm "${swarm.title}" · watchdog alert]`,
      ...lines,
      "",
      "Decide whether to inspect (`swarm` action=`peek`), nudge (`swarm_post`), soft-interrupt (`swarm` action=`interrupt`), or kill (`swarm` action=`kill`).",
    ].join("\n");

    try {
      this.checkHopRateLimit(swarm.id);
    } catch {
      return false;
    }

    if (this.transport.isAvailable()) {
      await this.transport.sendPrompt({
        sessionId: swarm.coordinatorSessionId,
        prompt,
        fromTabTitle: "watchdog",
        focus: false,
      });
      return true;
    }
    if (actor.sendSelfFollowUp) {
      actor.sendSelfFollowUp(prompt);
      return true;
    }
    return false;
  }

  /** Soft-interrupt a running worker (or group / all) without deleting its workspace. */
  async interruptWorker(
    actor: SwarmActorContext,
    name: string,
  ): Promise<{ state: SwarmState; interrupted: string[] }> {
    const resolved = this.resolveActor(actor.sessionId);
    if (!resolved) throw new Error("No active swarm in this session.");
    const target = name.trim().toLowerCase();
    const candidates = this.resolveMutableTargets(resolved.swarm, resolved.memberName, target);
    if (candidates.length === 0) {
      throw new Error(`No matching live worker to interrupt for "${name}".`);
    }

    const interrupted: string[] = [];
    const now = this.nowFn();
    for (const worker of candidates) {
      if (
        worker.runtimeKind === "multi-tab" &&
        worker.sessionId &&
        this.transport.isAvailable() &&
        this.transport.interruptTab
      ) {
        await this.transport.interruptTab(worker.sessionId);
      } else {
        const handle = this.inProcessWorkers.get(`${resolved.swarm.id}:${worker.name}`);
        if (handle) {
          await handle.session.abort();
          handle.busy = false;
        }
      }
      this.alertedHealthByMember.delete(`${resolved.swarm.id}:${worker.name}`);
      this.silentFinishNotifiedDispatch.delete(`${resolved.swarm.id}:${worker.name}`);
      this.store.patchMember(resolved.swarm.id, worker.name, {
        status: "waiting",
        health: "ok",
        healthReason: undefined,
        workingSince: undefined,
        lastProgressAt: undefined,
        lastDispatchedAt: undefined,
        lastWorkingEndedAt: undefined,
        waitingForInputSince: undefined,
        updatedAt: now,
      });
      interrupted.push(worker.name);
    }

    this.store.appendMessage(resolved.swarm.id, {
      from: resolved.memberName,
      text: `Interrupted ${interrupted.map((n) => `@${n}`).join(", ")} (workspace preserved).`,
      mentions: [],
      kind: "system",
    });
    const nextState = this.store.loadState(resolved.swarm.id) ?? resolved.swarm;
    this.emitChange();
    return { state: nextState, interrupted };
  }

  /** Set the swarm's display title (coordinator only). */
  setTitle(actor: SwarmActorContext, title: string): SwarmState {
    const clean = title.trim();
    if (!clean) throw new Error("Swarm title cannot be empty.");
    const { swarm, memberName } = this.ensureSwarm(actor, clean);
    if (memberName !== "coordinator") {
      throw new Error("Only the coordinator can rename the swarm.");
    }
    const next: SwarmState = { ...swarm, title: clean, updatedAt: Date.now() };
    this.store.saveState(next);
    this.emitChange();
    return next;
  }

  /** Spawn one worker, `n` copies (`<name>-1..n`), or sharded `tasks`, and post their brief on the board. */
  async addWorkers(actor: SwarmActorContext, options: AddWorkerOptions): Promise<AddWorkerResult> {
    const baseName = validateWorkerName(options.name);
    const brief = options.brief.trim();
    if (!brief) throw new Error("add requires a non-empty brief.");
    const workspace: SwarmWorkspaceMode = options.workspace ?? "inherit";

    if (options.n !== undefined && options.tasks !== undefined && options.tasks.length > 0) {
      throw new Error("Pass either `n` or `tasks`, not both.");
    }

    const targets: Array<{ name: string; taskBrief: string }> = [];
    if (options.tasks && options.tasks.length > 0) {
      for (let i = 0; i < options.tasks.length; i++) {
        const name = validateWorkerName(`${baseName}-${i + 1}`);
        targets.push({
          name,
          taskBrief: `${brief}\n\nAssigned slice: ${options.tasks[i]}`,
        });
      }
    } else if (options.n !== undefined && options.n > 1) {
      if (!Number.isInteger(options.n) || options.n < 1 || options.n > 12) {
        throw new Error("`n` must be an integer between 1 and 12.");
      }
      for (let i = 1; i <= options.n; i++) {
        targets.push({ name: validateWorkerName(`${baseName}-${i}`), taskBrief: brief });
      }
    } else {
      targets.push({ name: baseName, taskBrief: brief });
    }

    const { swarm: initialSwarm, memberName: creatorName } = this.ensureSwarm(actor);
    let state = initialSwarm;

    // Validate no live collision before mutating disk/tabs.
    for (const target of targets) {
      const existing = state.members.find((m) => m.name === target.name);
      if (existing && existing.status !== "killed") {
        throw new Error(`Worker "${target.name}" already exists (status: ${existing.status}).`);
      }
    }

    const chosenModel = options.model
      ? findMatchingModelChoice(options.model, actor.availableModels)
      : undefined;
    if (options.model && !chosenModel) {
      throw new Error(
        `Unknown model "${options.model}". Call swarm action="models" to list available models.`,
      );
    }
    // Resolve fork source session if requested.
    let forkSourceSessionId: string | undefined;
    let forkSourceModelRef: string | undefined;
    if (options.fork) {
      const forkTarget = options.fork.trim().toLowerCase();
      if (forkTarget === "coordinator") {
        forkSourceSessionId = state.coordinatorSessionId;
        forkSourceModelRef = actor.currentModelRef;
      } else {
        const sourceMember = state.members.find(
          (m) => m.name === forkTarget && m.status !== "killed",
        );
        if (!sourceMember?.sessionId) {
          throw new Error(`Cannot fork from "${options.fork}": live member session not found.`);
        }
        forkSourceSessionId = sourceMember.sessionId;
        forkSourceModelRef = sourceMember.model;
      }
    }

    const effectiveModelRef = chosenModel?.ref ?? forkSourceModelRef ?? actor.currentModelRef;

    const useMultiTab = this.transport.isAvailable();
    if (useMultiTab) {
      await this.syncMultiSwarmTabVisuals(state);
    }
    const numberedTabs = (state.badge ?? 1) > 1 || this.countActiveSwarms() >= 2;
    const added: SwarmMember[] = [];
    let anchorSessionId = state.coordinatorSessionId;
    const liveMembers = state.members.filter((m) => m.status !== "killed" && m.sessionId);
    if (liveMembers.length > 0) {
      anchorSessionId = liveMembers[liveMembers.length - 1]!.sessionId!;
    }

    for (const target of targets) {
      const prepared = await prepareWorkerWorkspace({
        rootCwd: this.rootCwd,
        swarmId: state.id,
        workerName: target.name,
        mode: workspace,
      });

      const tabTitle = formatWorkerTabTitle(state, target.name, numberedTabs);
      let sessionId: string | undefined;
      let actualTabTitle: string | undefined;
      let runtimeKind: "multi-tab" | "in-process" = "in-process";

      if (useMultiTab) {
        runtimeKind = "multi-tab";
        try {
          const created = forkSourceSessionId
            ? await this.transport.cloneTab({
                sourceSessionId: forkSourceSessionId,
                title: tabTitle,
                workdir: prepared.workdir,
                afterSessionId: anchorSessionId,
                focus: false,
              })
            : await this.transport.createTab({
                title: tabTitle,
                workdir: prepared.workdir,
                afterSessionId: anchorSessionId,
                focus: false,
              });
          sessionId = created.session;
          actualTabTitle = created.tab;
          anchorSessionId = created.session;
          if (state.color && this.transport.setTabColor) {
            try {
              await this.transport.setTabColor(created.session, state.color);
            } catch {
              // Best-effort worker tab color sync.
            }
          }
          if (effectiveModelRef) {
            try {
              await this.transport.sendPrompt({
                sessionId: created.session,
                prompt: `/model ${effectiveModelRef}`,
                focus: false,
              });
            } catch (error) {
              if (chosenModel) throw error;
            }
          }
        } catch (error) {
          if (sessionId) {
            try {
              await this.transport.closeTab(sessionId);
            } catch {
              // Best-effort cleanup of half-initialized tab on spawn failure.
            }
          }
          await cleanupWorkerWorkspace({
            rootCwd: this.rootCwd,
            workdir: prepared.workdir,
            mode: workspace,
          });
          throw error;
        }
      } else {
        // Pure Pi fallback: create an isolated in-process AgentSession.
        const sm = SessionManager.inMemory(prepared.workdir);
        const resolvedModel = effectiveModelRef
          ? actor.resolveModel?.(effectiveModelRef)
          : undefined;
        const created = await createAgentSession({
          cwd: prepared.workdir,
          sessionManager: sm,
          ...(resolvedModel ? { model: resolvedModel } : {}),
        });
        sessionId = created.session.sessionId;
        this.inProcessWorkers.set(`${state.id}:${target.name}`, {
          session: created.session,
          busy: false,
        });
      }

      const now = Date.now();
      const member: SwarmMember = {
        name: target.name,
        role: "worker",
        workspace,
        workdir: prepared.workdir,
        branch: prepared.branch,
        model: effectiveModelRef,
        brief: target.taskBrief,
        parentName: creatorName,
        forkedFrom: options.fork?.trim().toLowerCase(),
        sessionId,
        tabTitle: actualTabTitle,
        runtimeKind,
        status: "working",
        createdAt: now,
        updatedAt: now,
      };
      state = this.store.upsertMember(state.id, member);
      added.push(member);
    }

    // Post the assignment brief onto the public shared board and wake every newly added worker.
    const mentionLine = added.map((m) => `@${m.name}`).join(" ");
    const boardText =
      added.length === 1
        ? `${mentionLine} ${added[0]!.brief}`
        : `${mentionLine} ${brief}\n${added.map((m) => `- @${m.name}: ${m.brief}`).join("\n")}`;

    const posted = this.store.appendMessage(state.id, {
      from: creatorName,
      text: boardText,
      mentions: added.map((m) => m.name),
      kind: "brief",
    });
    state = posted.state;

    const recentMessages = this.store.readMessages(state.id, { limit: 10 });
    for (const member of added) {
      const targetMsg: SwarmBoardMessage = {
        ...posted.message,
        text: `@${member.name} ${member.brief ?? brief}`,
      };
      await this.wakeMember(state, member, targetMsg, recentMessages, actor);
    }

    this.emitChange();
    return { state, added, message: posted.message };
  }

  /** Post a message onto the shared board and wake every explicitly `@mentioned` member. */
  async postToBoard(
    actor: SwarmActorContext,
    text: string,
    options?: { fromOverride?: string },
  ): Promise<{ state: SwarmState; message: SwarmBoardMessage; woken: string[] }> {
    const clean = text.trim();
    if (!clean) throw new Error("Board message cannot be empty.");
    const resolved = this.resolveActor(actor.sessionId);
    if (!resolved) {
      throw new Error("This session is not part of an active swarm yet.");
    }
    const sender = options?.fromOverride ?? resolved.memberName;
    const posted = this.store.appendMessage(resolved.swarm.id, {
      from: sender,
      text: clean,
      kind: "post",
    });

    let postState = posted.state;
    if (sender !== "coordinator") {
      const senderMember = postState.members.find(
        (m) => m.name === sender && m.status !== "killed",
      );
      if (senderMember) {
        const postNow = this.nowFn();
        postState = this.store.upsertMember(postState.id, {
          ...senderMember,
          lastBoardPostAt: postNow,
          updatedAt: postNow,
        });
        this.silentFinishNotifiedDispatch.delete(`${postState.id}:${sender}`);
      }
    }

    const state = this.syncLiveStatuses(postState);
    const recent = this.store.readMessages(state.id, { limit: 10 });
    const targets = new Set<string>();
    for (const mention of posted.message.mentions) {
      if (mention === "all") {
        for (const m of state.members) {
          if (m.status !== "killed" && m.name !== sender) targets.add(m.name);
        }
      } else if (mention !== sender) {
        targets.add(mention);
      }
    }

    const woken: string[] = [];
    for (const targetName of targets) {
      if (targetName === "coordinator") {
        await this.wakeCoordinator(state, posted.message, recent, actor);
        woken.push("coordinator");
        continue;
      }
      const member = state.members.find((m) => m.name === targetName && m.status !== "killed");
      if (!member) continue;
      await this.wakeMember(state, member, posted.message, recent, actor);
      woken.push(member.name);
    }

    this.emitChange();
    return { state: this.store.loadState(state.id) ?? state, message: posted.message, woken };
  }

  /** Switch model for a worker, `<name>-<k>` group, `all`, or coordinator/self while preserving context. */
  async switchModel(
    actor: SwarmActorContext,
    options: { name?: string; model: string; reason?: string },
  ): Promise<{ state: SwarmState; updated: string[]; modelRef: string }> {
    const match = findMatchingModelChoice(options.model, actor.availableModels);
    if (!match) {
      throw new Error(
        `Unknown model "${options.model}". Call swarm action="models" to list available models.`,
      );
    }
    const { swarm, memberName } = this.ensureSwarm(actor);
    const target = options.name?.trim().toLowerCase();
    const updated: string[] = [];

    const wantsSelf =
      !target ||
      target === memberName ||
      (target === "coordinator" && memberName === "coordinator");
    if (wantsSelf) {
      const modelObj = actor.resolveModel?.(match.ref);
      if (modelObj && actor.setSelfModel) {
        const ok = await actor.setSelfModel(modelObj);
        if (!ok) throw new Error(`Failed to switch current session model to ${match.ref}.`);
      } else if (this.transport.isAvailable()) {
        await this.transport.sendPrompt({
          sessionId: actor.sessionId,
          prompt: `/model ${match.ref}`,
          focus: false,
        });
      }
      updated.push(memberName);
    } else {
      const candidates = this.resolveMutableTargets(swarm, memberName, target);
      if (candidates.length === 0) {
        throw new Error(`No matching live worker for "${options.name}".`);
      }
      for (const worker of candidates) {
        if (worker.status === "working") {
          throw new Error(
            `Worker "${worker.name}" is currently working; wait until it is waiting or stopped before switching model.`,
          );
        }
      }
      for (const worker of candidates) {
        if (
          worker.status !== "stopped" &&
          worker.runtimeKind === "multi-tab" &&
          worker.sessionId &&
          this.transport.isAvailable()
        ) {
          await this.transport.sendPrompt({
            sessionId: worker.sessionId,
            prompt: `/model ${match.ref}`,
            focus: false,
          });
        } else {
          const handle = this.inProcessWorkers.get(`${swarm.id}:${worker.name}`);
          const modelObj = actor.resolveModel?.(match.ref);
          if (handle && modelObj) {
            await handle.session.setModel(modelObj);
          }
        }
        this.store.patchMember(swarm.id, worker.name, {
          model: match.ref,
          updatedAt: Date.now(),
        });
        updated.push(worker.name);
      }
    }

    const reasonText = options.reason ? ` (${options.reason})` : "";
    const note = `Model switched to ${match.ref} for ${updated.map((n) => `@${n}`).join(", ")}${reasonText}.`;
    this.store.appendMessage(swarm.id, {
      from: memberName,
      text: note,
      mentions: [],
      kind: "system",
    });
    const nextState = this.store.loadState(swarm.id) ?? swarm;
    this.emitChange();
    return { state: nextState, updated, modelRef: match.ref };
  }

  /**
   * Permanently kill a worker, `<name>-<k>` group, or `"all"`, cleaning up isolated
   * workspaces and tabs. Refuses when an isolated workspace has uncommitted or unmerged
   * changes unless `options.force` is true.
   */
  async killWorker(
    actor: SwarmActorContext,
    name: string,
    options?: { force?: boolean; closeSwarm?: boolean },
  ): Promise<{ state: SwarmState; killed: string[]; closed: boolean }> {
    const resolved = this.resolveActor(actor.sessionId);
    if (!resolved) throw new Error("No active swarm in this session.");
    const target = name.trim().toLowerCase();
    const candidates = this.resolveMutableTargets(resolved.swarm, resolved.memberName, target);
    if (options?.closeSwarm && resolved.memberName !== "coordinator") {
      throw new Error("Only the coordinator can close the swarm.");
    }
    const wantsClose =
      resolved.memberName === "coordinator" && (Boolean(options?.closeSwarm) || target === "all");

    if (candidates.length === 0) {
      if (wantsClose) {
        const closedState: SwarmState = {
          ...resolved.swarm,
          closed: true,
          updatedAt: Date.now(),
        };
        this.store.saveState(closedState);
        this.store.unregisterSession(closedState.coordinatorSessionId);
        if (closedState.color && this.transport.isAvailable() && this.transport.setTabColor) {
          this.appliedTabColors.delete(closedState.coordinatorSessionId);
          try {
            await this.transport.setTabColor(closedState.coordinatorSessionId, "clear");
          } catch {
            // Best-effort color cleanup on close.
          }
        }
        this.emitChange();
        return { state: closedState, killed: [], closed: true };
      }
      throw new Error(`No matching live worker to kill for "${name}".`);
    }

    // Refuse destroying isolated workspaces with unlanded work unless `force: true`.
    if (!options?.force) {
      const blocked: string[] = [];
      for (const worker of candidates) {
        const check = await inspectWorkerWorkspaceSafety({
          rootCwd: this.rootCwd,
          workdir: worker.workdir,
          mode: worker.workspace,
          branch: worker.branch,
        });
        if (!check.safe) {
          blocked.push(
            `@${worker.name} (${check.reasons.join(", ")}; workdir: ${worker.workdir}${worker.branch ? `, branch: ${worker.branch}` : ""})`,
          );
        }
      }
      if (blocked.length > 0) {
        throw new Error(
          `Refusing to kill with unlanded git changes:\n${blocked.map((b) => `  - ${b}`).join("\n")}\nMerge/commit the branch first, or re-run with force=true / --force to discard.`,
        );
      }
    }

    const killed: string[] = [];
    for (const worker of candidates) {
      const key = `${resolved.swarm.id}:${worker.name}`;
      if (this.killingMembers.has(key)) throw new Error(`Already closing worker "${worker.name}".`);
      this.killingMembers.add(key);
      try {
        if (
          worker.runtimeKind === "multi-tab" &&
          worker.sessionId &&
          this.transport.isAvailable()
        ) {
          if (options?.force && worker.status === "working" && this.transport.interruptTab) {
            try {
              await this.transport.interruptTab(worker.sessionId);
            } catch {
              // Best-effort soft interrupt before closing a stuck worker tab.
            }
          }
          try {
            await this.transport.closeTab(worker.sessionId);
          } catch (error) {
            const snapshot = this.transport.readSnapshot();
            if (!snapshot || snapshot.tabs.some((tab) => tab.sessionId === worker.sessionId)) {
              throw error;
            }
          }
        } else {
          const handle = this.inProcessWorkers.get(key);
          if (handle) {
            if (options?.force && handle.busy) {
              try {
                await handle.session.abort();
              } catch {
                // Ignore abort errors during teardown.
              }
            }
            handle.session.dispose();
            this.inProcessWorkers.delete(key);
          }
        }
        this.alertedHealthByMember.delete(key);
        this.silentFinishNotifiedDispatch.delete(key);
        if (worker.sessionId) {
          this.store.unregisterSession(worker.sessionId);
        }
        await cleanupWorkerWorkspace({
          rootCwd: this.rootCwd,
          workdir: worker.workdir,
          mode: worker.workspace,
          branch: worker.branch,
          force: options?.force,
        });
        this.store.upsertMember(resolved.swarm.id, {
          ...worker,
          status: "killed",
          updatedAt: Date.now(),
        });
        killed.push(worker.name);
      } finally {
        this.killingMembers.delete(key);
      }
    }

    this.store.appendMessage(resolved.swarm.id, {
      from: resolved.memberName,
      text: `Killed ${killed.join(", ")} and cleaned isolated workspaces.`,
      mentions: [],
      kind: "system",
    });

    let nextState = this.store.loadState(resolved.swarm.id) ?? resolved.swarm;
    const anyLiveRemaining = nextState.members.some((m) => m.status !== "killed");
    const shouldClose = wantsClose && !anyLiveRemaining;
    if (shouldClose) {
      nextState = { ...nextState, closed: true, updatedAt: Date.now() };
      this.store.saveState(nextState);
      this.store.unregisterSession(nextState.coordinatorSessionId);
      if (nextState.color && this.transport.isAvailable() && this.transport.setTabColor) {
        this.appliedTabColors.delete(nextState.coordinatorSessionId);
        try {
          await this.transport.setTabColor(nextState.coordinatorSessionId, "clear");
        } catch {
          // Best-effort color cleanup on close.
        }
      }
    }
    this.emitChange();
    return { state: nextState, killed, closed: shouldClose };
  }

  /** Inspect committed & uncommitted git changes inside a worker's isolated workspace. */
  async diffWorker(
    actor: SwarmActorContext,
    name: string,
  ): Promise<{ swarmId: string; memberName: string; report: WorkspaceDiffReport }> {
    const resolved = this.resolveActor(actor.sessionId);
    if (!resolved) throw new Error("No active swarm in this session.");
    const target = name.trim().toLowerCase();
    const member = resolved.swarm.members.find((m) => m.name === target && m.status !== "killed");
    if (!member) {
      throw new Error(`No live worker named "${name}".`);
    }
    const report = await diffWorkerWorkspace({
      rootCwd: this.rootCwd,
      workdir: member.workdir,
      mode: member.workspace,
      branch: member.branch,
    });
    return { swarmId: resolved.swarm.id, memberName: member.name, report };
  }

  /** Safely merge an isolated worker's committed branch into root HEAD. */
  async mergeWorker(
    actor: SwarmActorContext,
    name: string,
  ): Promise<{ swarmId: string; memberName: string; result: WorkspaceMergeResult }> {
    const resolved = this.resolveActor(actor.sessionId);
    if (!resolved) throw new Error("No active swarm in this session.");
    const target = name.trim().toLowerCase();
    const member = resolved.swarm.members.find((m) => m.name === target && m.status !== "killed");
    if (!member) {
      throw new Error(`No live worker named "${name}".`);
    }
    if (member.status === "working") {
      throw new Error(
        `Worker "${member.name}" is currently working; wait until it is waiting before merging.`,
      );
    }
    const result = await mergeWorkerWorkspace({
      rootCwd: this.rootCwd,
      workdir: member.workdir,
      mode: member.workspace,
      branch: member.branch,
      workerName: member.name,
    });
    if (result.merged) {
      this.store.appendMessage(resolved.swarm.id, {
        from: resolved.memberName,
        text: result.summary,
        mentions: [],
        kind: "system",
      });
      this.emitChange();
    }
    return { swarmId: resolved.swarm.id, memberName: member.name, result };
  }

  /** Focus a worker's native MixCode tab (no-op returning false in pure Pi). */
  async focusMemberTab(swarmId: string, memberName: string): Promise<boolean> {
    const swarm = this.store.loadState(swarmId);
    if (!swarm || !this.transport.isAvailable()) return false;
    const sessionId =
      memberName === "coordinator"
        ? swarm.coordinatorSessionId
        : swarm.members.find((m) => m.name === memberName && m.status !== "killed")?.sessionId;
    if (!sessionId) return false;
    await this.transport.focusTab(sessionId);
    return true;
  }

  private resolveMutableTargets(
    swarm: SwarmState,
    actorName: string,
    target: string,
  ): SwarmMember[] {
    const live = swarm.members.filter((m) => m.status !== "killed");
    const allowed =
      actorName === "coordinator" ? live : live.filter((m) => m.parentName === actorName);
    if (target === "all") return allowed;
    const exact = allowed.find((m) => m.name === target);
    if (exact) return [exact];
    const groupPrefix = `${target}-`;
    return allowed.filter((m) => m.name.startsWith(groupPrefix));
  }

  private checkHopRateLimit(swarmId: string): void {
    const now = Date.now();
    const list = (this.recentWakeTimestamps.get(swarmId) ?? []).filter((ts) => now - ts < 60_000);
    if (list.length >= MAX_BOARD_HOPS_PER_MINUTE) {
      throw new Error(
        `Swarm wake rate limit exceeded (${MAX_BOARD_HOPS_PER_MINUTE}/min) to prevent ping-pong loops.`,
      );
    }
    list.push(now);
    this.recentWakeTimestamps.set(swarmId, list);
  }

  private async wakeCoordinator(
    swarm: SwarmState,
    message: SwarmBoardMessage,
    recent: readonly SwarmBoardMessage[],
    actor: SwarmActorContext,
  ): Promise<void> {
    this.checkHopRateLimit(swarm.id);
    const prompt = formatBoardWakePrompt(swarm, "coordinator", message, recent);
    if (this.transport.isAvailable()) {
      await this.transport.sendPrompt({
        sessionId: swarm.coordinatorSessionId,
        prompt,
        fromTabTitle: `${SWARM_TAB_PREFIX}${message.from}`,
        focus: false,
      });
      return;
    }
    actor.sendSelfFollowUp?.(prompt);
  }

  private async wakeMember(
    swarm: SwarmState,
    member: SwarmMember,
    message: SwarmBoardMessage,
    recent: readonly SwarmBoardMessage[],
    actor: SwarmActorContext,
  ): Promise<void> {
    this.checkHopRateLimit(swarm.id);
    const prompt = formatBoardWakePrompt(swarm, member.name, message, recent);

    if (member.runtimeKind === "multi-tab" && this.transport.isAvailable()) {
      let sessionId = member.sessionId;
      let tabTitle = member.tabTitle;
      const snap = this.transport.readSnapshot();
      const exists = sessionId && snap?.tabs.some((t) => t.sessionId === sessionId);
      if (!exists) {
        // Revive a stopped tab in its preserved workdir.
        const numberedTabs = (swarm.badge ?? 1) > 1 || this.countActiveSwarms() >= 2;
        const created = await this.transport.createTab({
          title: member.tabTitle ?? formatWorkerTabTitle(swarm, member.name, numberedTabs),
          workdir: member.workdir,
          afterSessionId: swarm.coordinatorSessionId,
          focus: false,
        });
        sessionId = created.session;
        tabTitle = created.tab;
        if (swarm.color && this.transport.setTabColor) {
          try {
            await this.transport.setTabColor(sessionId, swarm.color);
          } catch {
            // Best-effort worker tab color sync on revive.
          }
        }
        if (member.model) {
          await this.transport.sendPrompt({
            sessionId,
            prompt: `/model ${member.model}`,
            focus: false,
          });
        }
      }
      const dispatchNow = this.nowFn();
      this.store.patchMember(swarm.id, member.name, {
        sessionId,
        tabTitle,
        status: "working",
        lastDispatchedAt: dispatchNow,
        lastProgressAt: dispatchNow,
        lastWorkingEndedAt: undefined,
        updatedAt: dispatchNow,
      });
      await this.transport.sendPrompt({
        sessionId: sessionId!,
        prompt,
        fromTabTitle:
          message.from === "coordinator"
            ? (swarm.coordinatorTabTitle ?? "coordinator")
            : `${SWARM_TAB_PREFIX}${message.from}`,
        focus: false,
      });
      return;
    }

    // Pure Pi in-process execution path.
    const key = `${swarm.id}:${member.name}`;
    let handle = this.inProcessWorkers.get(key);
    if (!handle) {
      const sm = SessionManager.inMemory(member.workdir);
      const modelObj = member.model ? actor.resolveModel?.(member.model) : undefined;
      const created = await createAgentSession({
        cwd: member.workdir,
        sessionManager: sm,
        ...(modelObj ? { model: modelObj } : {}),
      });
      handle = { session: created.session, busy: false };
      this.inProcessWorkers.set(key, handle);
    }

    handle.busy = true;
    const dispatchNow = this.nowFn();
    this.store.patchMember(swarm.id, member.name, {
      sessionId: handle.session.sessionId,
      status: "working",
      lastDispatchedAt: dispatchNow,
      lastProgressAt: dispatchNow,
      lastWorkingEndedAt: undefined,
      updatedAt: dispatchNow,
    });

    const activeHandle = handle;
    void activeHandle.session
      .prompt(prompt)
      .then(() => {
        activeHandle.busy = false;
        const latest = this.store.loadState(swarm.id);
        const cur = latest?.members.find((m) => m.name === member.name);
        if (cur && cur.status !== "killed") {
          const finishNow = this.nowFn();
          this.store.upsertMember(swarm.id, {
            ...cur,
            status: "waiting",
            lastWorkingEndedAt: finishNow,
            updatedAt: finishNow,
          });
        }
        this.emitChange();
      })
      .catch((error: unknown) => {
        activeHandle.busy = false;
        const errText = error instanceof Error ? error.message : String(error);
        this.store.appendMessage(swarm.id, {
          from: member.name,
          text: `Worker error: ${errText}`,
          mentions: [],
          kind: "system",
        });
        const latest = this.store.loadState(swarm.id);
        const cur = latest?.members.find((m) => m.name === member.name);
        if (cur && cur.status !== "killed") {
          this.store.upsertMember(swarm.id, {
            ...cur,
            status: "waiting",
            updatedAt: Date.now(),
          });
        }
        this.emitChange();
      });
  }
}

const hubsByRoot = new Map<string, SwarmHub>();

/** Return the process-wide SwarmHub for `rootCwd`. */
export function getSwarmHub(rootCwd: string): SwarmHub {
  const key = rootCwd;
  let hub = hubsByRoot.get(key);
  if (!hub) {
    hub = new SwarmHub(rootCwd);
    hubsByRoot.set(key, hub);
  }
  return hub;
}
