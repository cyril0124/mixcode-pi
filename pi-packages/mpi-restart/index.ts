import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { liveChildren, restartArguments } from "./launch.js";

const mixcode = process.env.MIXCODE_PID === String(process.pid);
const bundled = process.argv[1]?.startsWith("/$bunfs/") ?? false;
const entry = bundled ? process.execPath : process.argv[1];
const key = Symbol.for("mpi-restart.sessions");
interface State {
  sessions: Set<ExtensionContext>;
  restarting: boolean;
  original: string;
}

function fingerprint(path: string) {
  const file = statSync(path, { bigint: true });
  if (!file.isFile() || !file.size) throw new Error("Invalid CLI file: " + path);
  return `${file.dev}:${file.ino}:${file.mtimeNs}:${file.size}`;
}

function sharedState(path: string): State {
  const host = process as NodeJS.Process & { [key]?: State };
  host[key] ??= {
    sessions: new Set(),
    restarting: false,
    original: fingerprint(bundled ? "/proc/self/exe" : path),
  };
  return host[key];
}

function verifyTab(socketPath: string, sessionId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(1500, () => fail(new Error("Tab check timed out.")));
    socket.on("error", fail);
    socket.on("connect", () =>
      socket.write(JSON.stringify({ op: "wait", sessionId, timeout: 0 }) + "\n"),
    );
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () => {
      try {
        const reply = JSON.parse(response);
        if (!reply.ok || reply.session !== sessionId || reply.data?.status !== "finished") {
          reject(
            new Error(`Tab ${reply.tab ?? sessionId} is ${reply.data?.status ?? "unavailable"}.`),
          );
        } else resolve();
      } catch {
        reject(new Error("Could not verify the tab state."));
      }
    });
  });
}

async function checkSessions(state: State) {
  const sessions = [...state.sessions];
  if (mixcode) {
    const base = join(getAgentDir(), "mixcode-pi", "instances", hostname(), String(process.pid));
    const snapshot = JSON.parse(readFileSync(base + ".json", "utf8"));
    if (
      snapshot.pid !== process.pid ||
      !snapshot.tabs?.length ||
      !(Math.abs(Date.now() - Date.parse(snapshot.updatedAt)) < 15000)
    )
      throw new Error("Missing or stale tab list.");
    // The heartbeat identifies tabs, but only the live socket can check their current status.
    const ids = new Set<string>(sessions.map((ctx) => ctx.sessionManager.getSessionId()));
    for (const tab of snapshot.tabs) {
      if (typeof tab.sessionId !== "string" || !tab.sessionId) throw new Error("Unknown tab.");
      ids.add(tab.sessionId);
    }
    await Promise.all([...ids].map((id) => verifyTab(base + ".sock", id)));
  }
  if (
    !sessions.length ||
    sessions.length !== state.sessions.size ||
    sessions.some((ctx) => !state.sessions.has(ctx))
  )
    throw new Error("The session list changed. Try again.");
  for (const ctx of sessions) {
    if (!ctx.isIdle() || ctx.hasPendingMessages() || ctx.ui.getEditorText().length)
      throw new Error("Finish active work and clear pending messages or drafts first.");
  }
}

function runningChildren() {
  const running = new Set<string>();
  for (const tid of readdirSync("/proc/self/task")) {
    const children = readFileSync(`/proc/self/task/${tid}/children`, "utf8");
    const names = new Map<string, string>();
    const live = liveChildren(children, (pid) => {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const name = /^Name:\s+(.+)$/m.exec(status)?.[1];
      if (name) names.set(pid, name.replace(/[^a-zA-Z0-9._+-]/g, "?"));
      return status;
    });
    for (const pid of live) running.add(`${names.get(pid) ?? "unknown"} (PID ${pid})`);
  }
  return [...running];
}

async function checkRestart(state: State, force: boolean) {
  await checkSessions(state);
  if (force) return;
  const deadline = performance.now() + 2000;
  let children = runningChildren();
  while (children.length) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(`Child processes still running after 2s: ${children.join(", ")}.`);
    }
    await delay(Math.min(100, remaining));
    children = runningChildren();
    if (!children.length) {
      await checkSessions(state);
      children = runningChildren();
    }
  }
}

function restart(ctx: ExtensionContext, path: string) {
  const exec = process.execve;
  if (!exec || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Requires an interactive terminal with process.execve support.");
  const file = ctx.sessionManager.getSessionFile();
  if (!file) throw new Error("Cannot restart an ephemeral session.");
  if (!bundled && process.execArgv.length)
    throw new Error("Restart with a standard CLI launch first.");
  const resume = existsSync(file) ? file : undefined;
  if (!resume && ctx.sessionManager.getBranch().length) throw new Error("Session is not saved.");
  const args = restartArguments(process.argv.slice(2), resume);
  const argv = [process.execPath, ...(bundled ? [] : [path]), ...args];
  accessSync(process.execPath, constants.X_OK);
  accessSync(path, constants.R_OK);
  const expected = fingerprint(path);
  const env = { ...process.env };
  if (bundled) delete env.PI_PACKAGE_DIR;
  const replace = (code: number) => {
    if (code !== 0) return;
    try {
      if (expected !== fingerprint(path)) throw new Error("CLI changed during shutdown.");
      exec(process.execPath, argv, env);
    } catch (error) {
      process.exitCode = 1;
      console.error(`Restart failed. Reopen the CLI manually. ${error}`);
    }
  };
  // Arm only for the requested shutdown; a rejected shutdown must not restart a later /quit.
  process.once("exit", replace);
  const expiry = setTimeout(() => process.off("exit", replace), 30000);
  expiry.unref();
  try {
    ctx.shutdown();
  } catch (error) {
    clearTimeout(expiry);
    process.off("exit", replace);
    throw error;
  }
}

export default function install(pi: ExtensionAPI) {
  const sessions = new Map<string, () => void>();

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !entry || process.platform !== "linux" || !process.execve) return;
    const state = sharedState(entry);
    const id = ctx.sessionManager.getSessionId();
    sessions.get(id)?.();
    state.sessions.add(ctx);
    let changed = false;
    const timer = setInterval(() => {
      try {
        const update = fingerprint(entry) !== state.original;
        if (changed === update) return;
        ctx.ui.setStatus("mpi-restart", update ? "New build available · /restart" : undefined);
        changed = update;
      } catch {
        // The installer can briefly replace the file between checks.
      }
    }, 15000);
    timer.unref();
    sessions.set(id, () => {
      clearInterval(timer);
      state.sessions.delete(ctx);
      sessions.delete(id);
    });
  });
  pi.on("session_shutdown", (_event, ctx) => {
    sessions.get(ctx.sessionManager.getSessionId())?.();
  });
  pi.registerCommand("restart", {
    description: "Restart in the same terminal and restore saved sessions",
    ...({ argumentHint: "[--force | help]" } as Record<string, unknown>),
    getArgumentCompletions(prefix) {
      return ["help", "--help", "-h", "--force"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value }));
    },
    async handler(args, ctx) {
      const arg = args.trim();
      const force = arg === "--force";
      if (arg && !force) {
        const help = ["help", "--help", "-h"].includes(arg);
        ctx.ui.notify(
          help
            ? "/restart [--force]: restart the Linux CLI and restore saved sessions. --force skips only the child check. Background jobs may stop or remain running."
            : "Unknown argument. Use /restart help.",
          help ? "info" : "error",
        );
        return;
      }
      if (!entry || ctx.mode !== "tui" || !sessions.has(ctx.sessionManager.getSessionId()))
        return ctx.ui.notify(
          "Restart requires Linux and an interactive CLI with process.execve.",
          "error",
        );
      const state = sharedState(entry);
      if (state.restarting) return;
      state.restarting = true;
      try {
        await checkRestart(state, force);
        restart(ctx, entry);
      } catch (error) {
        state.restarting = false;
        ctx.ui.notify(
          `Restart blocked: ${error instanceof Error ? error.message : error}`,
          "error",
        );
      }
    },
  });
}
