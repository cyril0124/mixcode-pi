import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { requestConfig } from "./extensions/processes/client.js";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const shutdown: (() => Promise<void>)[] = [];
let cwd: string;
let globalPath: string;
let localPath: string;
let legacyPath: string;

async function createSession(trusted = true) {
  const { default: processes } = await import("./extensions/processes/index.js");
  const events = createEventBus();
  const messages: string[] = [];
  const startup: ((event: object, ctx: ExtensionCommandContext) => void | Promise<void>)[] = [];
  let ps!: Parameters<ExtensionAPI["registerCommand"]>[1];
  let exposure: ToolDefinition["exposure"];
  await processes({
    events,
    on(name: string, handler: () => Promise<void>) {
      if (name === "session_start") startup.push(handler);
      if (name === "session_shutdown") shutdown.push(handler);
      return () => {};
    },
    registerCommand(name: string, command: typeof ps) {
      if (name === "ps") ps = command;
    },
    registerTool(tool: ToolDefinition) {
      exposure = tool.exposure;
    },
    registerMessageRenderer() {},
  } as unknown as ExtensionAPI);

  const ctx = {
    cwd,
    isProjectTrusted: () => trusted,
    hasUI: true,
    mode: "tui",
    sessionManager: { getBranch: () => [] },
    ui: {
      setWidget() {},
      notify: (message: string) => messages.push(message),
    },
  } as unknown as ExtensionCommandContext;
  return {
    messages,
    exposure,
    config: () => requestConfig(events),
    async start() {
      for (const handler of startup) await handler({ type: "session_start" }, ctx);
    },
    async edit(scope: string, field: string, value: string) {
      const menus: string[][] = [];
      ctx.ui.select = async (_title, options) => {
        menus.push(options);
        if (menus.length === 1) return options.find((item) => item === scope);
        if (menus.length === 2) return options.find((item) => item.startsWith(`${field}:`));
        if (menus.length === 3) return options.find((item) => item === value);
        return undefined;
      };
      ctx.ui.input = async () => value;
      await ps.handler("config", ctx);
      return menus;
    },
  };
}

describe.skipIf(process.platform === "win32")("process settings", () => {
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "mpi-process-settings-"));
    const agentDir = join(cwd, "agent");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
    globalPath = join(agentDir, "extensions", "processes.json");
    legacyPath = join(agentDir, "extensions", "process.json");
    localPath = join(cwd, ".pi", "extensions", "processes.json");
  });

  afterEach(async () => {
    for (const close of shutdown.splice(0)) await close();
    for (const path of [globalPath, localPath, legacyPath]) rmSync(path, { force: true });
  });

  afterAll(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  test("two sessions in one workspace keep independent memory over project and global settings", async () => {
    writeFileSync(
      globalPath,
      JSON.stringify({ output: { maxOutputBytes: 500, maxOutputLines: 40 } }),
    );
    writeFileSync(localPath, JSON.stringify({ output: { maxOutputLines: 25 } }));
    const first = await createSession();
    await first.start();
    await first.edit("memory", "Log history lines", "60");
    expect(first.config().output.maxOutputLines).toBe(60);
    const second = await createSession();
    await second.start();
    expect(second.config().output).toMatchObject({ maxOutputBytes: 500, maxOutputLines: 25 });
    expect(first.config().output.maxOutputLines).toBe(60);
    await second.edit("memory", "Log history lines", "90");
    await first.edit("memory", "Dock rows", "7");
    expect(second.config().output.maxOutputLines).toBe(90);
    expect(first.config().output.maxOutputLines).toBe(60);
    expect(second.config().widget.dockHeight).not.toBe(7);
  });

  test("only the importing session receives the pending legacy notices, even if it starts last", async () => {
    writeFileSync(legacyPath, JSON.stringify({ widget: { dockDefaultState: "hidden" } }));
    const first = await createSession();
    const second = await createSession();
    await second.start();
    await first.start();
    expect(second.messages).toEqual([]);
    expect(first.messages.join("\n")).toContain(legacyPath);
    expect(first.messages.join("\n")).toContain("closed");
    expect(first.config().widget.dockDefaultState).toBe("closed");
  });

  test("migrating hidden preserves newer and custom fields, including during later edits", async () => {
    const settings = {
      toolExposure: "hidden",
      output: { maxOutputBytes: 500, custom: 4 },
      widget: { dockDefaultState: "hidden", dockHeight: 8, custom: true },
      custom: { enabled: false },
    };
    writeFileSync(globalPath, JSON.stringify(settings));
    const session = await createSession();
    await session.start();
    expect(session.exposure).toBe("hidden");
    expect(session.config().output.maxOutputBytes).toBe(500);
    expect(session.config().widget.dockDefaultState).toBe("closed");
    await session.edit("global", "Dock rows", "11");
    expect(JSON.parse(readFileSync(globalPath, "utf8"))).toMatchObject({
      ...settings,
      widget: { ...settings.widget, dockDefaultState: "closed", dockHeight: 11 },
      version: "0.10.6",
    });
  });

  test("project settings require trust and never override global tool exposure or newer versions", async () => {
    const global = JSON.stringify({
      version: "0.15.0",
      toolExposure: "hidden",
      widget: { dockHeight: 6 },
    });
    const local = JSON.stringify({ toolExposure: "direct", widget: { dockHeight: 16 } });
    writeFileSync(globalPath, global);
    writeFileSync(localPath, local);
    const untrusted = await createSession(false);
    await untrusted.start();
    expect(untrusted.config().widget.dockHeight).toBe(6);
    expect((await untrusted.edit("local", "Dock rows", "13"))[0]).not.toContain("local");
    expect(readFileSync(localPath, "utf8")).toBe(local);
    const trusted = await createSession();
    await trusted.start();
    expect(trusted.config().widget.dockHeight).toBe(16);
    expect(trusted.config().toolExposure).toBe("hidden");
    expect(readFileSync(globalPath, "utf8")).toBe(global);
  });

  for (const [raw, field] of [
    ['{"widget":null}', "widget"],
    ['{"version":"0.10.6","follow":false}', "follow"],
    [
      '{"widget":{"dockDefaultState":"hidden"},"output":{"maxOutputBytes":0}}',
      "output.maxOutputBytes",
    ],
    ['{"execution":{"shellPath":"relative"}}', "execution.shellPath"],
    ["[]", "object"],
    ["{", "processes.json"],
  ] as const) {
    test(`invalid settings are reported, never auto-stamped or overwritten: ${raw}`, async () => {
      writeFileSync(globalPath, raw);
      const session = await createSession();
      await session.start();
      expect(session.messages.join("\n")).toContain(field);
      expect(session.messages.join("\n")).toContain(globalPath);
      expect(session.config().widget.dockDefaultState).toBe("collapsed");
      expect(readFileSync(globalPath, "utf8")).toBe(raw);
      await session.edit("global", "Dock rows", "7");
      expect(readFileSync(globalPath, "utf8")).toBe(raw);
    });
  }

  test("a malformed local section leaves the global dock usable and a malformed legacy file is not imported", async () => {
    const raw = '{"widget":null}';
    writeFileSync(legacyPath, raw);
    const first = await createSession();
    await first.start();
    expect(first.messages.join("\n")).toContain("widget");
    expect(existsSync(globalPath)).toBe(false);
    writeFileSync(globalPath, JSON.stringify({ widget: { dockHeight: 6 } }));
    writeFileSync(localPath, raw);
    const second = await createSession();
    await second.start();
    expect(second.config().widget.dockHeight).toBe(6);
    expect(second.messages.join("\n")).toContain(localPath);
    expect(readFileSync(localPath, "utf8")).toBe(raw);
  });

  test("/ps config accepts only absolute executable files or an empty shell path", async () => {
    const session = await createSession();
    await session.start();
    const nonExecutable = join(cwd, "not-executable");
    writeFileSync(nonExecutable, "", { mode: 0o600 });
    for (const path of ["sh", join(cwd, "missing"), cwd, nonExecutable]) {
      await session.edit("global", "Shell path", path);
      expect(session.messages.pop()).toMatch(/absolute.*executable/i);
      expect(existsSync(globalPath)).toBe(false);
    }
    await session.edit("global", "Shell path", "/bin/sh");
    expect(session.config().execution.shellPath).toBe("/bin/sh");
    await session.edit("global", "Shell path", "");
    expect(session.config().execution.shellPath).toBeUndefined();
  });
});
