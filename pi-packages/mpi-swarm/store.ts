/**
 * mpi-swarm: persistence store for swarm state and append-only message board.
 *
 * Files live under `<rootCwd>/<CONFIG_DIR_NAME>/swarm/<swarmId>/` so every
 * worker tab in the same swarm shares one authoritative state.json + board.jsonl.
 * Also keeps a `<rootCwd>/<CONFIG_DIR_NAME>/swarm/index.json` mapping session ids
 * to their swarm id so worker tabs auto-discover their swarm on session_start.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { SwarmBoardMessage, SwarmMember, SwarmState } from "./types.js";

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_NAMES = new Set(["all", "coordinator"]);
const MAX_PARENT_DISCOVERY_DEPTH = 5;

export interface SwarmIndex {
  readonly bySessionId: Record<string, { swarmId: string; memberName: string }>;
  readonly latestSwarmId?: string;
}

/** Validate a swarm worker roster name. */
export function validateWorkerName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!WORKER_NAME_RE.test(name)) {
    throw new Error(
      `Invalid worker name "${raw}": must be 1-24 chars [a-z0-9_-] starting with a letter or digit.`,
    );
  }
  if (RESERVED_NAMES.has(name) || name.startsWith("coordinator-")) {
    throw new Error(
      `Reserved worker name "${raw}": cannot use all, coordinator, or coordinator-*.`,
    );
  }
  return name;
}

/** Extract `@mention` targets from a message body (skipping code fences and inline code). */
export function parseBoardMentions(text: string, validNames: ReadonlySet<string>): string[] {
  const stripped = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const found: string[] = [];
  const seen = new Set<string>();
  const pattern = /(?:^|[\s([{"'.,:;!?])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-])/gi;
  let match = pattern.exec(stripped);
  while (match) {
    const candidate = match[1]!.toLowerCase();
    if ((candidate === "all" || validNames.has(candidate)) && !seen.has(candidate)) {
      seen.add(candidate);
      found.push(candidate);
    }
    match = pattern.exec(stripped);
  }
  return found;
}

/** Resolve the swarm root directory under `<rootCwd>/<CONFIG_DIR_NAME>/swarm`. */
export function swarmBaseDir(rootCwd: string): string {
  return path.join(rootCwd, CONFIG_DIR_NAME, "swarm");
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, filePath);
}

export class SwarmStore {
  readonly baseDir: string;

  constructor(readonly rootCwd: string) {
    this.baseDir = swarmBaseDir(rootCwd);
  }

  private indexPath(): string {
    return path.join(this.baseDir, "index.json");
  }

  swarmDir(swarmId: string): string {
    return path.join(this.baseDir, swarmId);
  }

  statePath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "state.json");
  }

  boardPath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "board.jsonl");
  }

  readIndex(): SwarmIndex {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath(), "utf-8")) as SwarmIndex;
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.bySessionId &&
        typeof parsed.bySessionId === "object"
      ) {
        return parsed;
      }
    } catch {
      // Missing or corrupted index starts empty.
    }
    return { bySessionId: {} };
  }

  writeIndex(index: SwarmIndex): void {
    atomicWriteJson(this.indexPath(), index);
  }

  registerSession(sessionId: string, swarmId: string, memberName: string): void {
    const index = this.readIndex();
    const next: SwarmIndex = {
      bySessionId: {
        ...index.bySessionId,
        [sessionId]: { swarmId, memberName },
      },
      latestSwarmId: swarmId,
    };
    this.writeIndex(next);
  }

  unregisterSession(sessionId: string): void {
    const index = this.readIndex();
    if (!(sessionId in index.bySessionId)) return;
    const bySessionId = { ...index.bySessionId };
    delete bySessionId[sessionId];
    this.writeIndex({ ...index, bySessionId });
  }

  findMembershipBySession(sessionId: string): { swarmId: string; memberName: string } | undefined {
    return this.readIndex().bySessionId[sessionId];
  }

  loadState(swarmId: string): SwarmState | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath(swarmId), "utf-8")) as SwarmState;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.members)) {
        return parsed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  saveState(state: SwarmState): void {
    atomicWriteJson(this.statePath(state.id), state);
    const index = this.readIndex();
    const bySessionId = { ...index.bySessionId };
    bySessionId[state.coordinatorSessionId] = { swarmId: state.id, memberName: "coordinator" };
    for (const member of state.members) {
      if (member.sessionId && member.status !== "killed") {
        bySessionId[member.sessionId] = { swarmId: state.id, memberName: member.name };
      }
    }
    this.writeIndex({ bySessionId, latestSwarmId: state.id });
  }

  listSwarms(): SwarmState[] {
    if (!fs.existsSync(this.baseDir)) return [];
    const out: SwarmState[] = [];
    for (const entry of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const state = this.loadState(entry.name);
      if (state) out.push(state);
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  appendMessage(
    swarmId: string,
    input: {
      from: string;
      text: string;
      mentions?: readonly string[];
      kind?: "post" | "brief" | "system";
    },
  ): { state: SwarmState; message: SwarmBoardMessage } {
    const state = this.loadState(swarmId);
    if (!state) throw new Error(`Swarm not found: ${swarmId}`);
    const validNames = new Set<string>(["coordinator"]);
    for (const member of state.members) {
      if (member.status !== "killed") validNames.add(member.name);
    }
    const mentions =
      input.mentions !== undefined
        ? [...input.mentions]
        : parseBoardMentions(input.text, validNames);
    const now = Date.now();
    const message: SwarmBoardMessage = {
      id: state.nextMessageId,
      ts: now,
      from: input.from,
      mentions,
      text: input.text,
      kind: input.kind ?? "post",
    };
    const filePath = this.boardPath(swarmId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(message)}\n`, "utf-8");
    const nextState: SwarmState = {
      ...state,
      nextMessageId: state.nextMessageId + 1,
      updatedAt: now,
    };
    this.saveState(nextState);
    return { state: nextState, message };
  }

  readMessages(
    swarmId: string,
    options?: { limit?: number; sinceId?: number },
  ): SwarmBoardMessage[] {
    const filePath = this.boardPath(swarmId);
    if (!fs.existsSync(filePath)) return [];
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch {
      return [];
    }
    const messages: SwarmBoardMessage[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as SwarmBoardMessage;
        if (
          typeof parsed.id === "number" &&
          typeof parsed.from === "string" &&
          typeof parsed.text === "string"
        ) {
          if (options?.sinceId !== undefined && parsed.id <= options.sinceId) continue;
          messages.push(parsed);
        }
      } catch {
        // Ignore partial trailing line during concurrent writes.
      }
    }
    if (options?.limit !== undefined && options.limit > 0 && messages.length > options.limit) {
      return messages.slice(messages.length - options.limit);
    }
    return messages;
  }

  upsertMember(swarmId: string, member: SwarmMember): SwarmState {
    const state = this.loadState(swarmId);
    if (!state) throw new Error(`Swarm not found: ${swarmId}`);
    const members = [...state.members];
    const idx = members.findIndex((item) => item.name === member.name);
    if (idx >= 0) members[idx] = member;
    else members.push(member);
    const nextState: SwarmState = {
      ...state,
      members,
      updatedAt: Date.now(),
    };
    this.saveState(nextState);
    return nextState;
  }

  /**
   * Apply a partial patch onto the latest on-disk member record so async callers
   * never clobber concurrent `sessionFile` / `lastProgressAt` / `lastBoardPostAt` writes.
   */
  patchMember(
    swarmId: string,
    memberName: string,
    patch: Partial<SwarmMember>,
  ): SwarmState | undefined {
    const state = this.loadState(swarmId);
    if (!state) return undefined;
    const idx = state.members.findIndex((item) => item.name === memberName);
    if (idx < 0) return undefined;
    const members = [...state.members];
    const current = members[idx]!;
    members[idx] = { ...current, ...patch };
    const nextState: SwarmState = {
      ...state,
      members,
      updatedAt: Date.now(),
    };
    this.saveState(nextState);
    return nextState;
  }
}

/**
 * Resolve the root project cwd when a worker runs inside a swarm worktree or clone
 * (`.mpi-swarm-workspaces/<swarmId>/<worker>`). Falls back to `cwd`.
 */
export function resolveSwarmRootCwd(cwd: string): string {
  const marker = `${path.sep}.mpi-swarm-workspaces${path.sep}`;
  const idx = cwd.indexOf(marker);
  if (idx > 0) {
    return cwd.slice(0, idx);
  }
  const normalized = path.resolve(cwd);
  // Walk up ancestor directories to locate an existing swarm index from a nested subdir.
  let current = normalized;
  for (let depth = 0; depth < MAX_PARENT_DISCOVERY_DEPTH; depth++) {
    if (fs.existsSync(path.join(current, CONFIG_DIR_NAME, "swarm", "index.json"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return normalized;
}
