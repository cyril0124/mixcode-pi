import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import install from "./index.js";
import { liveChildren, restartArguments } from "./launch.js";

test("restart ignores zombies and reaped children but protects live or unknown children", () => {
  const status = (pid: string) => {
    if (pid === "12") throw Object.assign(new Error("reaped"), { code: "ENOENT" });
    if (pid === "13") return "Name:\tgit\nState:\tZ (zombie)\n";
    if (pid === "14") return "Name:\tgit\nState:\tS (sleeping)\n";
    return "";
  };
  expect(liveChildren("12 13 ", status)).toEqual([]);
  expect(liveChildren("12 13 14 15 ", status)).toEqual(["14", "15"]);
  expect(() =>
    liveChildren("14", () => {
      throw new Error("denied");
    }),
  ).toThrow("denied");
});

test("closing one session keeps the other session's restart checks active", async () => {
  const events = new Map<string, (event: object, ctx: ExtensionContext) => void>();
  const checked: string[] = [];
  const notices: string[] = [];
  let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
  install({
    on: (name: string, handler: (event: object, ctx: ExtensionContext) => void) =>
      events.set(name, handler),
    registerCommand: (_name: string, options: { handler: typeof command }) => {
      command = options.handler;
    },
  } as unknown as ExtensionAPI);
  const context = (id: string) =>
    ({
      mode: "tui",
      sessionManager: { getSessionId: () => id },
      ui: { notify: (message: string) => notices.push(message) },
      isIdle: () => {
        checked.push(id);
        return false;
      },
    }) as unknown as ExtensionContext;
  const start = events.get("session_start")!;
  const stop = events.get("session_shutdown")!;
  start({ reason: "startup" }, context("A"));
  start({ reason: "startup" }, context("B"));
  try {
    stop({ reason: "resume" }, context("A"));
    await command("", context("B"));
    if (process.platform !== "linux" || !process.execve) {
      expect(notices[0]).toContain("requires Linux");
      return;
    }
    expect(checked).toEqual(["B"]);
    expect(notices[0]).toContain("Finish active work");

    const idle = context("B");
    let draft = "";
    Object.assign(idle, { isIdle: () => true, hasPendingMessages: () => false });
    Object.assign(idle.ui, { getEditorText: () => draft });
    start({ reason: "resume" }, idle);
    const short = Bun.spawn(["sleep", "0.25"]);
    try {
      const pending = command("", idle);
      await Bun.sleep(50);
      draft = "keep this draft";
      await pending;
      expect(notices[1]).toContain("Finish active work");
    } finally {
      await short.exited;
    }

    draft = "";
    const server = Bun.spawn(["sleep", "10"]);
    try {
      await command("", idle);
      expect(notices[2]).toContain(`sleep (PID ${server.pid})`);

      await command("--force extra", idle);
      expect(notices[3]).toContain("Unknown argument");
      draft = "unsent";
      await command("--force", idle);
      expect(notices[4]).toContain("Finish active work");

      draft = "";
      Object.assign(idle.sessionManager, { getSessionFile: () => undefined });
      await command("--force", idle);
      expect(notices[5]).toMatch(/interactive terminal|ephemeral session/);
      expect(server.exitCode).toBeNull();
    } finally {
      server.kill();
      await server.exited;
    }
  } finally {
    stop({ reason: "quit" }, context("B"));
  }
});

describe("restart launch policy", () => {
  test("keeps resource restrictions and resumes the current Pi file, not the original session", () => {
    const flags = ["--offline", "-ne", "-e", "/opt/a b.ts", "--no-tools"];
    expect(restartArguments([...flags, "--session", "old"], "/sessions/new.jsonl")).toEqual([
      ...flags,
      "--session",
      "/sessions/new.jsonl",
    ]);
  });

  test("does not replay a session selector when starting without a saved file", () => {
    expect(restartArguments(["--offline", "--continue"])).toEqual(["--offline"]);
  });

  test("refuses ambiguous launches instead of replaying work or dropping restrictions", () => {
    for (const args of [
      ["--batch", "run.ts"],
      ["--no-session"],
      ["--unknown"],
      ["run again"],
      ["-e"],
    ]) {
      expect(() => restartArguments(args)).toThrow();
    }
  });
});
