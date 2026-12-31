import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Task, TaskActions, TaskInput } from "./types.js";

export function taskPath(
  cwd: string,
  sessionId: string | undefined,
  agentDir: string,
  scope: "session" | "session-global" | "project" | "memory",
): string | undefined {
  const override = process.env.PI_TASKS;
  if (override === "off") return undefined;
  if (override) {
    if (isAbsolute(override) || override.startsWith(".")) return resolve(cwd, override);
    return join(homedir(), ".pi", "tasks", `${override}.json`);
  }
  if (scope === "project") return join(cwd, ".pi", "tasks", "tasks.json");
  if (scope === "memory" || !sessionId) return undefined;
  const filename = `tasks-${sessionId}.json`;
  const local = join(cwd, ".pi", "tasks", filename);
  if (scope !== "session-global" || existsSync(local)) return local;
  const key = resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-");
  return join(agentDir, "tasks", "sessions", `--${key}--`, filename);
}

interface Plan {
  nextId: number;
  tasks: Task[];
}

function text(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label} must be non-empty text`);
  return value.trim();
}

function checkStatus(status: unknown) {
  if (
    status !== "pending" &&
    status !== "in_progress" &&
    status !== "completed" &&
    status !== "abandoned"
  )
    throw new Error(`Invalid task status: ${status}`);
}

function dependencies(ids: string[]): string[] {
  if (!Array.isArray(ids)) throw new Error("Expected an array of task IDs");
  return [...new Set(ids.map((id) => text(id, "Dependency ID")))];
}

function load(path: string): Plan {
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { nextId: 1, tasks: [] };
    throw error;
  }
  const plan: Plan = JSON.parse(json);
  if (!Array.isArray(plan?.tasks) || !Number.isSafeInteger(plan.nextId) || plan.nextId < 1)
    throw new Error(`Invalid task file: ${path}`);
  const byId = new Map<string, Task>();
  let modified: number | undefined;
  for (const task of plan.tasks) {
    const id = text(task?.id, "Task ID");
    if (byId.has(id) || id !== task.id || Number(id) >= plan.nextId)
      throw new Error(`Duplicate or invalid task ID: ${id}`);
    byId.set(id, task);
    text(task.subject, "Subject");
    checkStatus(task.status);
    if (task.metadata === undefined) task.metadata = {};
    if (!task.metadata || typeof task.metadata !== "object" || Array.isArray(task.metadata))
      throw new Error(`Invalid metadata on #${id}`);
    task.blocks = dependencies(task.blocks === undefined ? [] : task.blocks);
    task.blockedBy = dependencies(task.blockedBy === undefined ? [] : task.blockedBy);
    if (task.owner === null) task.owner = undefined;
    if (task.activeForm === null) task.activeForm = undefined;
    for (const field of [task.phase, task.owner, task.activeForm, task.description]) {
      if (field !== undefined && typeof field !== "string")
        throw new Error(`Invalid text field on #${id}`);
    }
    task.description ??= "";
    if (task.createdAt === undefined) {
      modified ??= statSync(path).mtimeMs;
      task.createdAt = task.updatedAt ?? modified;
    }
    if (task.updatedAt === undefined) task.updatedAt = task.createdAt;
    for (const timestamp of [task.createdAt, task.updatedAt]) {
      if (!Number.isFinite(timestamp) || timestamp < 0)
        throw new Error(`Invalid timestamp on #${id}`);
    }
  }
  for (const task of plan.tasks) {
    for (const target of task.blocks) {
      if (!byId.get(target)?.blockedBy.includes(task.id))
        throw new Error(`Inconsistent dependency: #${task.id} blocks #${target}`);
    }
  }
  reconcile(plan.tasks, undefined, false);
  return plan;
}

function reclaimDeadLock(path: string): boolean {
  try {
    const token = readFileSync(path, "utf8");
    const match = /^([1-9]\d{0,9}):[\w-]{1,80}$/.exec(token);
    if (!match) return false;
    try {
      process.kill(Number(match[1]), 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
    // Only one contender may compare and unlink this token, or a second could remove the next writer's lock.
    const guard = `${path}.reap-${token.replace(":", "-")}`;
    linkSync(path, guard);
    try {
      if (readFileSync(path, "utf8") !== token) return false;
      rmSync(path);
      return true;
    } finally {
      rmSync(guard, { force: true });
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EEXIST") return false;
    throw error;
  }
}

function acquireLock(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + 1500;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      writeFileSync(path, token, { flag: "wx", mode: 0o600 });
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (reclaimDeadLock(path)) continue;
      if (Date.now() >= deadline) throw new Error(`Task file locked: ${path}`);
      Atomics.wait(wait, 0, 0, 10);
    }
  }
}

function append(plan: Plan, input: TaskInput) {
  const now = Date.now();
  const groups = input.phases ?? [
    { name: input.phase ?? "", tasks: input.tasks ?? [input.subject ?? ""] },
  ];
  if (!Array.isArray(groups) || !groups.length) throw new Error("Expected phases or tasks");
  if ([input.tasks, input.phases, input.subject].filter((v) => v !== undefined).length !== 1)
    throw new Error("Choose one of phases, tasks or subject");
  if (input.action === "init" && input.subject !== undefined)
    throw new Error("Initialize with phases or tasks");
  for (const group of groups) {
    if (!Array.isArray(group.tasks) || !group.tasks.length)
      throw new Error("Expected at least one task");
    const phase = input.phases ? text(group.name, "Phase") : group.name.trim() || undefined;
    for (const subject of group.tasks) {
      if (!Number.isSafeInteger(plan.nextId + 1)) throw new Error("Task ID limit reached");
      plan.tasks.push({
        id: String(plan.nextId++),
        subject: text(subject, "Subject"),
        description: input.description ?? "",
        status: input.status ?? "pending",
        phase,
        owner: input.owner?.trim() || undefined,
        metadata: {},
        blocks: [],
        blockedBy: dependencies(input.blockedBy ?? []),
        createdAt: now,
        updatedAt: now,
      });
    }
  }
}

function change(plan: Plan, input: TaskInput, expectedSubject?: string) {
  if (input.status !== undefined) checkStatus(input.status);
  if (input.description !== undefined && typeof input.description !== "string")
    throw new Error("Task description must be text");
  if (input.action === "init" || input.action === "add") {
    if (input.action === "init") {
      if (plan.tasks.some((t) => t.status === "pending" || t.status === "in_progress"))
        throw new Error("Cannot replace a plan with unfinished tasks");
      plan.tasks = [];
    }
    append(plan, input);
    return;
  }
  const task = plan.tasks.find((t) => t.id === input.id);
  if (!task) throw new Error(`Task not found: ${input.id}`);
  if (expectedSubject !== undefined && task.subject !== expectedSubject)
    throw new Error(
      "Task title mismatch. Check the id with list, then send only action, id and status.",
    );
  if (input.action === "remove") {
    plan.tasks = plan.tasks.filter((t) => t !== task);
    for (const other of plan.tasks) {
      if (other.blockedBy.includes(task.id)) {
        other.blockedBy = other.blockedBy.filter((id) => id !== task.id);
        other.updatedAt = Date.now();
      }
    }
    return;
  }
  if (input.action !== "update") throw new Error(`Invalid action: ${input.action}`);
  if (input.owner !== undefined) {
    const owner = input.owner.trim();
    if (owner && task.owner && owner !== task.owner)
      throw new Error(`Task #${task.id} already claimed by ${task.owner}`);
    task.owner = owner || undefined;
  }
  if (input.phase !== undefined) task.phase = input.phase.trim() || undefined;
  if (input.subject !== undefined) task.subject = text(input.subject, "Subject");
  if (input.description !== undefined) task.description = input.description;
  if (input.blockedBy !== undefined) task.blockedBy = dependencies(input.blockedBy);
  if (input.status !== undefined) task.status = input.status;
  task.updatedAt = Date.now();
}

function reconcile(tasks: Task[], deferredId?: string, promote = true) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(task: Task) {
    if (visited.has(task.id)) return;
    if (visiting.has(task.id)) throw new Error(`Dependency cycle at #${task.id}`);
    visiting.add(task.id);
    for (const id of task.blockedBy) {
      const blocker = byId.get(id);
      if (!blocker) throw new Error(`Unknown dependency #${id}`);
      visit(blocker);
      blocker.blocks.push(task.id);
    }
    visiting.delete(task.id);
    visited.add(task.id);
  }
  for (const task of tasks) task.blocks = [];
  for (const task of tasks) visit(task);
  let ready: Task | undefined;
  for (const task of tasks) {
    const blocker = task.blockedBy.find((id) => byId.get(id)?.status !== "completed");
    if (blocker && (task.status === "in_progress" || task.status === "completed"))
      throw new Error(`Task #${task.id} is blocked by #${blocker}`);
    if (!blocker && task.status === "pending" && task.id !== deferredId) ready ??= task;
  }
  if (promote && ready && !tasks.some((t) => t.status === "in_progress")) {
    ready.status = "in_progress";
    ready.updatedAt = Date.now();
  }
}

export class TaskStore implements TaskActions {
  private memory: Plan = { nextId: 1, tasks: [] };
  constructor(readonly path?: string) {}
  list(): Task[] {
    return this.path ? load(this.path).tasks : structuredClone(this.memory.tasks);
  }
  apply(input: TaskInput, expectedSubject?: string): Task[] {
    if (input.action === "list") return this.list();
    const lock = this.path ? `${this.path}.lock` : undefined;
    const token = lock ? acquireLock(lock) : undefined;
    try {
      const plan = this.path ? load(this.path) : structuredClone(this.memory);
      change(plan, input, expectedSubject);
      reconcile(
        plan.tasks,
        input.action === "update" && input.status === "pending" ? input.id : undefined,
      );
      if (this.path) {
        const temp = `${this.path}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temp, JSON.stringify(plan, null, 2), { flag: "wx", mode: 0o600 });
          renameSync(temp, this.path);
        } finally {
          rmSync(temp, { force: true });
        }
      } else this.memory = plan;
      return structuredClone(plan.tasks);
    } finally {
      if (lock && readFileSync(lock, "utf8") === token) rmSync(lock);
    }
  }
}
