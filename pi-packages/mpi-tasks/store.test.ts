import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, taskPath } from "./store.js";
import type { TaskStatus } from "./types.js";

const dirs: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "mpi-tasks-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("phase plan advances only when idle, preserves parallel work and rejects invalid edits atomically", () => {
  const store = new TaskStore();
  const initial = store.apply({
    action: "init",
    phases: [
      { name: "Build", tasks: ["Design", "Implement"] },
      { name: "Verify", tasks: ["Test", "Release"] },
    ],
  });
  expect(initial.map((t) => [t.phase, t.status])).toEqual([
    ["Build", "in_progress"],
    ["Build", "pending"],
    ["Verify", "pending"],
    ["Verify", "pending"],
  ]);
  initial[0]!.metadata.result = "external";
  expect(store.list()[0]!.metadata).toEqual({});
  const update = (id: string, blockedBy: string[]) =>
    store.apply({ action: "update", id, blockedBy });
  update("2", ["1"]);
  update("3", ["2"]);
  const before = update("4", ["3"]);
  expect(() => update("2", ["4"])).toThrow(/cycle/i);
  expect(() => update("3", ["missing"])).toThrow();
  expect(() => store.apply({ action: "update", id: "2", status: "completed" })).toThrow(/block/i);
  expect(() =>
    store.apply({ action: "update", id: "3", status: "broken" as TaskStatus }),
  ).toThrow();
  expect(() => store.apply({ action: "init", tasks: ["discard"] })).toThrow();
  expect(() => store.apply({ action: "add", tasks: ["valid", " "] })).toThrow();
  expect(store.list()).toEqual(before);
  update("4", []);
  expect(
    store.apply({ action: "update", id: "1", status: "pending" }).map((t) => t.status),
  ).toEqual(["pending", "pending", "pending", "in_progress"]);
  store.apply({ action: "update", id: "1", status: "in_progress" });
  store.apply({ action: "update", id: "4", status: "in_progress", phase: "" });
  store.apply({ action: "update", id: "1", status: "completed" });
  expect(store.list().map((t) => t.status)).toEqual([
    "completed",
    "pending",
    "pending",
    "in_progress",
  ]);
  expect(store.list()[3]!.phase).toBeUndefined();
  expect(store.apply({ action: "update", id: "4", status: "abandoned" })[1]!.status).toBe(
    "in_progress",
  );
  const removed = store.apply({ action: "remove", id: "2" });
  expect(removed[0]!.blocks).toEqual([]);
  expect(removed[1]).toMatchObject({ id: "3", blockedBy: [], status: "in_progress" });
  store.apply({ action: "update", id: "3", status: "completed" });
  expect(store.apply({ action: "init", tasks: ["Next sprint"] })).toMatchObject([
    { subject: "Next sprint", status: "in_progress" },
  ]);
});

test("old records and counters survive reopen; corrupt snapshots never get overwritten", () => {
  const file = join(workspace(), "tasks.json");
  const old = {
    id: "8",
    subject: "Compile",
    description: "",
    status: "completed",
    activeForm: "Compiling",
    metadata: { agentId: "abc", result: "ok" },
    createdAt: 1,
    updatedAt: 2,
    extra: true,
  };
  writeFileSync(file, JSON.stringify({ tasks: [old], nextId: 12, version: 3 }));
  const store = new TaskStore(file);
  store.apply({ action: "add", subject: "Deploy", blockedBy: ["8"] });
  expect(new TaskStore(file).list()).toMatchObject([
    { ...old, updatedAt: expect.any(Number), blocks: ["12"] },
    { id: "12", blockedBy: ["8"], status: "in_progress" },
  ]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ nextId: 13, version: 3 });
  for (const bad of [
    "{",
    "{}",
    JSON.stringify({ nextId: 9, tasks: [old, old] }),
    JSON.stringify({ nextId: 9, tasks: [{ ...old, createdAt: null }] }),
    JSON.stringify({ nextId: 9, tasks: [{ ...old, updatedAt: "never" }] }),
    JSON.stringify({ nextId: 9, tasks: [{ ...old, status: "bad" }] }),
    JSON.stringify({ nextId: 9, tasks: [{ ...old, blockedBy: ["7"] }] }),
    JSON.stringify({ nextId: 9, tasks: [{ ...old, blockedBy: ["8"] }] }),
  ]) {
    writeFileSync(file, bad);
    expect(() => store.apply({ action: "add", subject: "overwrite" })).toThrow();
    expect(() => store.apply({ action: "init", tasks: ["overwrite"] })).toThrow();
    expect(readFileSync(file, "utf8")).toBe(bad);
    expect(existsSync(file + ".lock")).toBe(false);
  }
});

test("reopens legacy tasks after a dead writer but never unlinks a live writer's lock", () => {
  const file = join(workspace(), "tasks.json");
  const lock = `${file}.lock`;
  const old = { id: "1", subject: "Compile", status: "in_progress", activeForm: null, owner: null };
  writeFileSync(file, JSON.stringify({ tasks: [old], nextId: 2 }));
  const store = new TaskStore(file);
  const [legacy] = store.list();
  expect(legacy?.activeForm).toBeUndefined();
  expect(legacy?.owner).toBeUndefined();
  expect(Number.isFinite(legacy?.createdAt)).toBe(true);
  expect(Number.isFinite(legacy?.updatedAt)).toBe(true);
  const active = `${process.pid}:active`;
  writeFileSync(lock, active);
  expect(() => store.apply({ action: "add", subject: "Denied" })).toThrow(/locked/);
  expect(readFileSync(lock, "utf8")).toBe(active);
  const dead = Bun.spawnSync([process.execPath, "-e", "process.exit(0)"]);
  writeFileSync(lock, `${dead.pid}:abandoned`);
  const next = store.apply({ action: "add", subject: "Release" });
  expect(next.map((task) => task.subject)).toEqual(["Compile", "Release"]);
  expect(new TaskStore(file).list()[0]).toEqual(legacy);
  expect(existsSync(lock)).toBe(false);
});

test("concurrent clients append without lost updates and cannot both claim the same task", async () => {
  const file = join(workspace(), "tasks.json");
  const store = new TaskStore(file);
  store.apply({ action: "init", tasks: ["Design", "Ship"] });
  const workers = ["alpha", "beta", "gamma"].map((owner) =>
    Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { TaskStore } from ${JSON.stringify(join(import.meta.dir, "store.ts"))};
    const store=new TaskStore(${JSON.stringify(file)});
    for(let i=0;i<8;i++)store.apply({action:"add",subject:"${owner} "+i});
    try {store.apply({action:"update",id:"1",owner:"${owner}",status:"in_progress"})}
    catch (err) {if(!/owner|claim|assigned/i.test(err.message))throw err;process.exit(2)}
  `,
      ],
      { stderr: "inherit" },
    ),
  );
  expect((await Promise.all(workers.map((w) => w.exited))).sort()).toEqual([0, 2, 2]);
  expect(new Set(store.list().map((t) => t.id)).size).toBe(26);
  expect(store.apply({ action: "update", id: "1", owner: "" })[0]!.owner).toBeUndefined();
});

test("session-global prefers existing local data and PI_TASKS overrides scope", () => {
  const previous = process.env.PI_TASKS;
  const root = workspace();
  const resolvePath = (scope: Parameters<typeof taskPath>[3], id: string | undefined) =>
    taskPath(root, id, root, scope);
  try {
    delete process.env.PI_TASKS;
    expect(resolvePath("memory", "s1")).toBeUndefined();
    expect(resolvePath("session", undefined)).toBeUndefined();
    expect(resolvePath("project", undefined)).toBe(join(root, ".pi/tasks/tasks.json"));
    expect(resolvePath("session-global", "s1")).toBe(
      join(root, "tasks/sessions", `--${root.slice(1).replaceAll("/", "-")}--`, "tasks-s1.json"),
    );
    const local = resolvePath("session", "s1");
    new TaskStore(local).apply({ action: "add", subject: "local" });
    expect(resolvePath("session-global", "s1")).toBe(local);
    process.env.PI_TASKS = "shared";
    expect(resolvePath("memory", undefined)).toBe(join(homedir(), ".pi/tasks/shared.json"));
    process.env.PI_TASKS = "./relative.json";
    expect(resolvePath("project", undefined)).toBe(join(root, "relative.json"));
    process.env.PI_TASKS = "off";
    expect(resolvePath("project", undefined)).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.PI_TASKS;
    else process.env.PI_TASKS = previous;
  }
});
