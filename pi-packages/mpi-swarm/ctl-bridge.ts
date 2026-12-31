/**
 * mpi-swarm: MixCode multi-tab ctl bridge (IPC over `<agentDir>/mixcode-pi/instances/<host>/<pid>.sock`).
 *
 * Uses only Node `node:net`, `node:fs`, `node:os`, `node:path` so the package stays
 * decoupled from MixCode internals and degrades cleanly on pure Pi.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export interface InstanceTabSnapshot {
  readonly sessionId: string;
  readonly title: string;
  readonly workdir?: string;
  readonly status: string;
  readonly unreadDone?: boolean;
  readonly waitingForInputCount?: number;
  readonly lastTool?: string;
  readonly tokensTotal?: number;
  readonly cost?: number;
  readonly contextPercent?: number;
}

export interface InstanceSnapshot {
  readonly createdAt?: string;
  readonly pid: number;
  readonly workdir?: string;
  readonly activeTabId?: string;
  readonly tabs: readonly InstanceTabSnapshot[];
}

export interface CtlSocketResponse {
  readonly ok: boolean;
  readonly tab?: string;
  readonly session?: string;
  readonly error?: string;
  readonly data?: Record<string, unknown>;
}

export interface TabPeekResult {
  readonly lastTool?: string;
  readonly lastMessage?: string;
  readonly screenTail?: string;
}

export interface MultiTabTransport {
  readonly isAvailable: () => boolean;
  readSnapshot(): InstanceSnapshot | undefined;
  createTab(options: {
    title: string;
    workdir: string;
    afterSessionId?: string;
    focus?: boolean;
  }): Promise<{ tab: string; session: string; workdir: string }>;
  cloneTab(options: {
    sourceSessionId: string;
    title: string;
    workdir: string;
    afterSessionId?: string;
    focus?: boolean;
  }): Promise<{ tab: string; session: string; workdir: string }>;
  closeTab(sessionId: string): Promise<void>;
  sendPrompt(options: {
    sessionId: string;
    prompt: string;
    fromTabTitle?: string;
    focus?: boolean;
  }): Promise<void>;
  interruptTab?(sessionId: string): Promise<void>;
  setTabColor?(sessionId: string, color: string): Promise<void>;
  renameTab?(sessionId: string, title: string): Promise<void>;
  peekTab?(sessionId: string, options?: { includeScreen?: boolean }): Promise<TabPeekResult>;
  focusTab(sessionId: string): Promise<void>;
}

/** Return true when running inside a MixCode host rather than bare upstream Pi. */
export function isMixCodeHost(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MIXCODE?.trim().toLowerCase();
  return (
    raw !== undefined &&
    raw !== "" &&
    raw !== "0" &&
    raw !== "false" &&
    raw !== "off" &&
    raw !== "no"
  );
}

function expandTilde(input: string, homeDir = os.homedir()): string {
  if (input === "~") return homeDir;
  if (input.startsWith("~/") || (process.platform === "win32" && input.startsWith("~\\"))) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

/** Resolve effective agentDir (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  const homeDir = env.HOME || os.homedir();
  if (override) return path.resolve(expandTilde(override, homeDir));
  return path.resolve(path.join(homeDir, ".pi", "agent"));
}

const CTL_SOCKET_TIMEOUT_MS = 30_000;
const TAB_READY_TIMEOUT_MS = 8_000;
const TAB_READY_POLL_MS = 60;
const CTL_SETTLE_TIMEOUT_SEC = 2;
const PEEK_COMMAND_MAX_CHARS = 120;
const PEEK_TOOL_BODY_MAX_CHARS = 360;
const PEEK_REPLY_MAX_CHARS = 600;
const PEEK_SCREEN_WIDTH = 100;
const PEEK_SCREEN_TAIL_LINES = 12;
const PEEK_SCREEN_MAX_CHARS = 700;

export interface InstancePathOptions {
  agentDir?: string;
  hostname?: string;
  pid?: number;
  env?: NodeJS.ProcessEnv;
}

function currentInstanceFilePath(ext: "sock" | "json", options?: InstancePathOptions): string {
  const agentDir = options?.agentDir ?? resolveAgentDir(options?.env);
  const hostname = options?.hostname ?? os.hostname();
  const pid = options?.pid ?? process.pid;
  return path.join(agentDir, "mixcode-pi", "instances", hostname, `${pid}.${ext}`);
}

/** Path to this process's MixCode ctl socket (`<agentDir>/mixcode-pi/instances/<host>/<pid>.sock`). */
export function currentInstanceSocketPath(options?: InstancePathOptions): string {
  return currentInstanceFilePath("sock", options);
}

/** Path to this process's MixCode snapshot JSON (`<agentDir>/mixcode-pi/instances/<host>/<pid>.json`). */
export function currentInstanceSnapshotPath(options?: InstancePathOptions): string {
  return currentInstanceFilePath("json", options);
}

/** Send one JSON-line request over the MixCode instance ctl Unix socket. */
export async function sendCtlSocketRequest(
  socketPath: string,
  payload: Record<string, unknown>,
  timeoutMs = CTL_SOCKET_TIMEOUT_MS,
): Promise<CtlSocketResponse> {
  const encoded = `${JSON.stringify(payload)}\n`;
  return await new Promise<CtlSocketResponse>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error(`mpi ctl socket timed out after ${timeoutMs}ms`));
    });
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("connect", () => {
      socket.write(encoded);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, nl)) as CtlSocketResponse);
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", reject);
    socket.on("end", () => {
      if (!buffer.includes("\n")) {
        reject(new Error("mpi ctl socket closed without a response"));
      }
    });
  });
}

/** Create the default MixCode multi-tab transport bound to the current process's ctl socket. */
export function createCtlMultiTabTransport(options?: {
  agentDir?: string;
  hostname?: string;
  pid?: number;
  env?: NodeJS.ProcessEnv;
}): MultiTabTransport {
  const env = options?.env ?? process.env;
  const socketPath = currentInstanceSocketPath(options);
  const snapshotPath = currentInstanceSnapshotPath(options);

  const call = async (payload: Record<string, unknown>): Promise<CtlSocketResponse> => {
    const res = await sendCtlSocketRequest(socketPath, payload);
    if (!res.ok) {
      throw new Error(res.error ?? `mpi ctl ${String(payload.op)} failed`);
    }
    return res;
  };

  const readSnapshot = (): InstanceSnapshot | undefined => {
    try {
      const raw = JSON.parse(fs.readFileSync(snapshotPath, "utf-8")) as InstanceSnapshot;
      if (raw && typeof raw === "object" && Array.isArray(raw.tabs)) {
        return raw;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  // Serialize every focus-touching ctl sequence so concurrent worker spawns never race on UI focus.
  let focusQueue: Promise<void> = Promise.resolve();
  const withFocusLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = focusQueue.then(fn, fn);
    focusQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const waitUntilTabReady = async (
    sessionId: string,
    timeoutMs = TAB_READY_TIMEOUT_MS,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let sawTab = false;
    while (Date.now() < deadline) {
      const tab = readSnapshot()?.tabs.find((t) => t.sessionId === sessionId);
      if (tab) {
        sawTab = true;
        const status = tab.status?.toLowerCase();
        if (status !== "not ready" && status !== "loading") {
          return;
        }
      } else if (sawTab) {
        // Tab was previously present and disappeared (closed); stop waiting.
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, TAB_READY_POLL_MS));
    }
  };

  const restoreFocus = async (prev: string | undefined, current: string): Promise<void> => {
    if (!prev || prev === current) return;
    try {
      await call({
        op: "wait",
        sessionId: prev,
        timeout: 0,
        focus: true,
      });
    } catch {
      // Best-effort restore of previous focus.
    }
  };

  const runFocusedSlashCommand = (sessionId: string, prompt: string): Promise<void> =>
    withFocusLock(async () => {
      await waitUntilTabReady(sessionId);
      const prev = readSnapshot()?.activeTabId;
      await call({
        op: "send-prompt",
        sessionId,
        focus: true,
        prompt,
      });
      // `send-prompt` ACKs before the focused slash command executes; wait until it settles
      // while this tab still holds UI focus so `/color` and `/rename` apply to the target tab.
      try {
        await call({
          op: "wait",
          sessionId,
          timeout: CTL_SETTLE_TIMEOUT_SEC,
          focus: true,
        });
      } catch {
        // Best-effort settle (e.g. target tab was already streaming during a rename).
      }
      await restoreFocus(prev, sessionId);
    });

  return {
    isAvailable: () => isMixCodeHost(env) && fs.existsSync(socketPath),

    readSnapshot,

    async createTab({ title, workdir, afterSessionId, focus }) {
      const res = await call({
        op: "create-tab",
        newTitle: title,
        newWorkdir: workdir,
        afterSessionId,
        focus: Boolean(focus),
      });
      const data = res.data ?? {};
      const session = typeof data.session === "string" ? data.session : res.session;
      const tab = typeof data.tab === "string" ? data.tab : (res.tab ?? title);
      const resolvedWorkdir = typeof data.workdir === "string" ? data.workdir : workdir;
      if (!session) throw new Error("create-tab response did not include session id");
      return { tab, session, workdir: resolvedWorkdir };
    },

    async cloneTab({ sourceSessionId, title, workdir, afterSessionId, focus }) {
      const res = await call({
        op: "clone-tab",
        sessionId: sourceSessionId,
        newTitle: title,
        newWorkdir: workdir,
        afterSessionId,
        focus: Boolean(focus),
      });
      const data = res.data ?? {};
      const session = typeof data.session === "string" ? data.session : res.session;
      const tab = typeof data.tab === "string" ? data.tab : (res.tab ?? title);
      const resolvedWorkdir = typeof data.workdir === "string" ? data.workdir : workdir;
      if (!session) throw new Error("clone-tab response did not include session id");
      return { tab, session, workdir: resolvedWorkdir };
    },

    async closeTab(sessionId) {
      await call({
        op: "close-tab",
        sessionId,
      });
    },

    async sendPrompt({ sessionId, prompt, fromTabTitle, focus }) {
      await waitUntilTabReady(sessionId);
      await call({
        op: "send-prompt",
        sessionId,
        prompt,
        fromTabTitle,
        focus: Boolean(focus),
      });
      if (!focus && prompt.startsWith("/model ")) {
        try {
          await call({
            op: "wait",
            sessionId,
            timeout: CTL_SETTLE_TIMEOUT_SEC,
            focus: false,
          });
        } catch {
          // Best-effort wait for model switch before subsequent prompts.
        }
      }
    },

    async interruptTab(sessionId) {
      // Prefer headless `abort-tab` (zero focus stealing); fall back to Escape on older hosts.
      try {
        await call({
          op: "abort-tab",
          sessionId,
          focus: false,
        });
        return;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/Unknown ctl op|not supported/i.test(msg)) throw error;
      }
      await withFocusLock(async () => {
        const prev = readSnapshot()?.activeTabId;
        await call({
          op: "send-keys",
          sessionId,
          focus: true,
          keys: ["\x1b"],
        });
        await restoreFocus(prev, sessionId);
      });
    },

    async setTabColor(sessionId, color) {
      // Prefer headless `set-color` (zero focus stealing); fall back on older hosts.
      try {
        await call({
          op: "set-color",
          sessionId,
          color,
          focus: false,
        });
        return;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/Unknown ctl op|not supported/i.test(msg)) throw error;
      }
      await runFocusedSlashCommand(sessionId, `/color ${color}`);
    },

    async renameTab(sessionId, title) {
      // Prefer headless `rename-tab` (zero focus stealing); fall back on older hosts.
      try {
        await call({
          op: "rename-tab",
          sessionId,
          newTitle: title,
          focus: false,
        });
        return;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/Unknown ctl op|not supported/i.test(msg)) throw error;
      }
      await runFocusedSlashCommand(sessionId, `/rename ${title}`);
    },

    async peekTab(sessionId, peekOptions) {
      const clip = (text: string, maxChars: number): string => {
        const clean = text.trim();
        if (clean.length <= maxChars) return clean;
        return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
      };

      let lastTool: string | undefined;
      let lastMessage: string | undefined;
      let screenTail: string | undefined;

      try {
        const res = await call({
          op: "last-tool",
          sessionId,
          from: 1,
          to: 1,
          focus: false,
        });
        const tools = (res.data as { tools?: Array<Record<string, unknown>> } | undefined)?.tools;
        const latest = tools?.[tools.length - 1];
        if (latest) {
          const title = typeof latest.title === "string" ? latest.title : "tool";
          const status = typeof latest.status === "string" ? latest.status : "";
          const command = typeof latest.command === "string" ? latest.command : "";
          const time = typeof latest.time === "string" ? latest.time : "";
          const text = typeof latest.text === "string" ? latest.text : "";
          const head = `${title}${status ? ` [${status}]` : ""}${time ? ` (${time})` : ""}${command ? ` · ${clip(command, PEEK_COMMAND_MAX_CHARS)}` : ""}`;
          const body = text.trim()
            ? `\n  ${clip(text.replace(/\s+/g, " "), PEEK_TOOL_BODY_MAX_CHARS)}`
            : "";
          lastTool = `${head}${body}`;
        }
      } catch {
        // Tab may not have any tool calls yet or may still be loading.
      }

      try {
        const res = await call({
          op: "last-message",
          sessionId,
          role: "assistant",
          from: 1,
          to: 1,
          focus: false,
        });
        const msgs = (res.data as { messages?: Array<Record<string, unknown>> } | undefined)
          ?.messages;
        const latest = msgs?.[msgs.length - 1];
        if (latest && typeof latest.text === "string" && latest.text.trim()) {
          const time = typeof latest.time === "string" ? latest.time : "";
          lastMessage = `${time ? `(${time}) ` : ""}${clip(latest.text, PEEK_REPLY_MAX_CHARS)}`;
        }
      } catch {
        // Tab may not have an assistant reply yet.
      }

      if (peekOptions?.includeScreen) {
        try {
          const res = await call({
            op: "dump-screen",
            sessionId,
            width: PEEK_SCREEN_WIDTH,
            focus: false,
          });
          const screenText = (res.data as { text?: string } | undefined)?.text;
          if (typeof screenText === "string" && screenText.trim()) {
            const nonEmpty = screenText
              .split("\n")
              .map((line) => line.trimEnd())
              .filter((line) => line.trim().length > 0);
            screenTail = clip(
              nonEmpty.slice(-PEEK_SCREEN_TAIL_LINES).join("\n"),
              PEEK_SCREEN_MAX_CHARS,
            );
          }
        } catch {
          // Best-effort screen tail when inspecting stalled/blocked tabs.
        }
      }

      return { lastTool, lastMessage, screenTail };
    },

    async focusTab(sessionId) {
      await call({
        op: "wait",
        sessionId,
        timeout: 0,
        focus: true,
      });
    },
  };
}
