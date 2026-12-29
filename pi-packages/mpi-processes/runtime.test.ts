import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { registerCommandHandlers } from "./extensions/processes/handlers/commands.js";
import { createNotificationRegistry } from "./extensions/processes/notifications/registry.js";
import { executeWrite } from "./extensions/processes/tools/write/index.js";
import { CHANNELS, type CommandWritePayload } from "./extensions/shared/protocol/index.js";
import { type ProcessInfo, ProcessManager, type WriteResult } from "./src/manager/index.js";

const posixTest = test.skipIf(process.platform === "win32");
const cwd = process.cwd();

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${condition}`);
    await delay(10);
  }
}

function watchEnds(manager: ProcessManager): ProcessInfo[] {
  const ends: ProcessInfo[] = [];
  manager.onEvent((event) => {
    if (event.type === "process_ended") ends.push(event.info);
  });
  return ends;
}

posixTest("open logs before spawn and roll them back on synchronous spawn failure", async () => {
  let logDir: string | undefined;
  const attempts: string[][] = [];
  using manager = new ProcessManager({
    getConfiguredShellPath() {
      if (logDir) attempts.push(existsSync(logDir) ? readdirSync(logDir) : []);
      return "/bin/sh";
    },
  });
  const first = await manager.start("first", "exit 0", cwd);
  await until(() => manager.get(first.id)?.status === "exited");
  logDir = dirname(first.stdoutFile);
  expect(manager.clearFinished()).toBe(1);

  await expect(manager.start("invalid", "invalid\0command", cwd)).rejects.toThrow();
  expect(manager.list()).toEqual([]);
  expect(readdirSync(logDir)).toEqual([]);
  expect(attempts[0]).toHaveLength(3);

  rmdirSync(logDir);
  await expect(manager.start("no logs", "exit 0", cwd)).rejects.toThrow();
  expect(attempts).toHaveLength(1);
});

posixTest("adoption preserves pre-handover output and a completed child's exit", async () => {
  using manager = new ProcessManager();
  const ends = watchEnds(manager);
  const child = spawn("/bin/sh", ["-c", "exit 9"], { detached: true });
  await once(child, "close");
  const info = manager.adopt("closed", "exit 9", cwd, child, {
    initialStdout: Buffer.from("before"),
    initialStderr: Buffer.from("diagnostic"),
    startTime: 42,
  });
  await until(() => ends.length > 0);
  expect(ends).toHaveLength(1);
  expect(ends[0]).toMatchObject({ startTime: 42, exitCode: 9, endReason: "exit", success: false });
  expect(manager.getFullOutput(info.id)).toEqual({ stdout: "before", stderr: "diagnostic" });
});

posixTest("a stop racing exit waits for all 128 KiB of backpressured stdout", async () => {
  using manager = new ProcessManager();
  const ends = watchEnds(manager);
  const chunkSize = 64 * 1024;
  const command = `process.stdout.write(Buffer.alloc(${2 * chunkSize}, 65))`;
  const child = spawn(process.execPath, ["-e", command], { detached: true });
  // Read only the first chunk. The other half must survive the gap between exit and close.
  let firstChunk = false;
  const hold = () => {
    if (!firstChunk && child.stdout.readableLength >= chunkSize) {
      firstChunk = true;
      child.stdout.read(chunkSize);
    }
  };
  child.stdout.on("readable", hold);
  const info = manager.adopt("buffered", command, cwd, child);
  try {
    await once(child, "exit");
    await until(() => child.stdout.readableLength === chunkSize);
    const stop = manager.kill(info.id, { timeoutMs: 1000 });
    await delay(10);
    expect(manager.get(info.id)?.endTime).toBeNull();
    expect(ends).toHaveLength(0);
    child.stdout.off("readable", hold);
    child.stdout.resume();
    expect(await stop).toMatchObject({ ok: true, info: { status: "exited", exitCode: 0 } });
    expect(ends).toHaveLength(1);
    expect(manager.getFileSize(info.id)?.stdout).toBe(2 * chunkSize);
  } finally {
    child.stdout.off("readable", hold);
    child.stdout.resume();
  }
});

function running(pid: number): boolean {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return result.status === 0 && !result.stdout.trim().startsWith("Z");
}

for (const action of ["stop", "cleanup"]) {
  posixTest(`${action} controls a live group after the leader closes its pipes`, async () => {
    const manager = new ProcessManager();
    const ends = watchEnds(manager);
    const command = 'sleep 10 </dev/null >/dev/null 2>&1 & printf "%s" "$!"';
    const child = spawn("/bin/sh", ["-c", command], { detached: true });
    const info = manager.adopt("leader", command, cwd, child);
    let stopped = false;
    try {
      await once(child, "close");
      await until(() => Boolean(manager.getFullOutput(info.id)?.stdout));
      const descendant = Number(manager.getFullOutput(info.id)?.stdout);
      expect(running(descendant)).toBe(true);
      expect(manager.get(info.id)).toMatchObject({ status: "running", endTime: null });
      expect(ends).toHaveLength(0);
      expect(manager.clearFinished()).toBe(0);
      if (action === "stop") {
        const result = await manager.kill(info.id, { timeoutMs: 700 });
        expect(result).toMatchObject({ ok: true, info: { status: "killed" } });
        expect(ends).toHaveLength(1);
        expect(manager.clearFinished()).toBe(1);
      } else {
        manager.cleanup();
      }
      await until(() => !running(descendant));
      stopped = true;
    } finally {
      if (action !== "cleanup" || !stopped) manager.cleanup();
      if (!stopped) {
        try {
          process.kill(-info.pid, "SIGKILL");
        } catch (error) {
          expect(error).toMatchObject({ code: "ESRCH" });
        }
      }
    }
  });
}

for (const retry of [false, true]) {
  posixTest(
    `TERM timeout stays live until ${retry ? "SIGKILL retry" : "natural exit"}`,
    async () => {
      using manager = new ProcessManager();
      const ends = watchEnds(manager);
      const command = "trap '' TERM; printf partial; read -r -t 10 input; printf ' line'; exit 7";
      const { id } = await manager.start("ignore term", command, cwd);
      await until(() => manager.getFullOutput(id)?.stdout === "partial");
      const result = await manager.kill(id, { timeoutMs: 20 });
      expect(result).toMatchObject({
        ok: false,
        reason: "timeout",
        info: { status: "terminate_timeout", endTime: null },
      });
      expect(manager.clearFinished()).toBe(0);
      expect(ends).toHaveLength(0);
      if (retry) {
        expect(await manager.kill(id, { signal: "SIGKILL" })).toMatchObject({
          ok: true,
          info: { status: "killed", signal: { name: "SIGKILL" } },
        });
      } else {
        expect(await manager.writeToStdin(id, "done\n", { end: true })).toEqual({ ok: true });
        await until(() => ends.length > 0);
        expect(ends[0]).toMatchObject({
          exitCode: 7,
          status: "exited",
          endReason: "exit",
          signal: null,
        });
        expect(manager.getCombinedOutput(id)).toEqual([{ type: "stdout", text: "partial line" }]);
      }
      expect(ends[0]?.endTime).toBeNumber();
      expect((await manager.kill(id)).ok).toBe(true);
      expect(ends).toHaveLength(1);
      expect(manager.clearFinished()).toBe(1);
    },
  );
}

for (const channel of ["tool", "bus"]) {
  posixTest(
    `${channel} reports asynchronous stdin EPIPE instead of acknowledging bytes`,
    async () => {
      using manager = new ProcessManager();
      const { id } = await manager.start(
        "closed stdin",
        "exec 0<&-; printf ready; exec sleep 10",
        cwd,
      );
      await until(() => manager.getFullOutput(id)?.stdout === "ready");
      const input = "x".repeat(128 * 1024);
      if (channel === "tool") {
        const result = await executeWrite({ action: "write", id, input, end: true }, manager);
        expect(result).toMatchObject({ ok: false, reason: "write_error", bytes: 0, end: true });
      } else {
        const bus = createEventBus();
        const dispose = registerCommandHandlers(bus, manager, createNotificationRegistry());
        const replies: WriteResult[] = [];
        try {
          bus.emit(CHANNELS.COMMAND_WRITE, {
            id,
            input,
            reply: (result) => replies.push(result),
          } satisfies CommandWritePayload);
          await until(() => replies.length > 0);
          expect(replies).toEqual([{ ok: false, reason: "write_error" }]);
        } finally {
          dispose();
        }
      }
      expect(await manager.writeToStdin(id, "again")).toEqual({
        ok: false,
        reason: "stdin_closed",
      });
    },
  );
}
