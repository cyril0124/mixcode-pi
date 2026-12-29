import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  loadSkills,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ExtensionCommandContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

test.skipIf(process.platform === "win32")(
  "single manager: watch, stdin, output, stop, clear and session cleanup",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "mpi-processes-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    const events = createEventBus();
    const tools: ToolDefinition[] = [];
    const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
    const shutdown: (() => unknown)[] = [];
    const resources: (() => unknown)[] = [];
    const matched = Promise.withResolvers<string>();
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
    } as unknown as ExtensionToolContext;
    const pi = {
      events,
      on(name: string, handler: () => unknown) {
        if (name === "session_shutdown") shutdown.push(handler);
        if (name === "resources_discover") resources.push(handler);
        return () => {};
      },
      registerTool: (tool: ToolDefinition) => tools.push(tool),
      registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) =>
        commands.set(name, command),
      registerMessageRenderer() {},
      appendEntry() {},
      sendMessage({ content }: { content: string }) {
        if (content.includes("accepted:测试")) matched.resolve(content);
      },
    } as unknown as ExtensionAPI;
    try {
      const { default: load } = await import("./index.js");
      const settings = join(dir, "settings.json");
      writeFileSync(settings, JSON.stringify({ packages: ["npm:@aliou/pi-processes@0.15.0"] }));
      await load(pi);
      expect(tools).toHaveLength(0);
      writeFileSync(
        settings,
        JSON.stringify({ packages: [{ source: "npm:@aliou/pi-processes", extensions: [] }] }),
      );
      await load(pi);
      await load(pi);
      expect(tools.map((t) => t.name)).toEqual(["process"]);
      expect([...commands.keys()]).toEqual(["ps"]);
      expect(resources).toHaveLength(1);
      const { skillPaths } = resources[0]!() as { skillPaths: string[] };
      const skills = loadSkills({ cwd: dir, agentDir: dir, skillPaths, includeDefaults: false });
      expect(skills.skills.map(({ name }) => name)).toEqual(["mpi-processes"]);
      const ps = commands.get("ps")!;
      const messages: string[] = [];
      const commandCtx = {
        hasUI: true,
        mode: "tui",
        ui: { notify: (line: string) => messages.push(line) },
      } as unknown as ExtensionCommandContext;
      const complete = async (prefix: string) =>
        (await ps.getArgumentCompletions!(prefix))?.map((x) => x.value.trim()) ?? [];
      expect(await complete("")).toEqual(
        expect.arrayContaining(["logs", "pin", "kill", "dock", "clear", "config", "help"]),
      );
      expect(await complete("lo")).toContain("logs");
      for (const exact of [
        "logs",
        "dock",
        "pin",
        "kill",
        "clear",
        "config",
        "help",
        "dock expand",
        "dock close",
        "pin clear",
      ]) {
        expect(await complete(exact)).toEqual([]);
      }
      expect(await complete("dock e")).toContain("dock expand");
      expect(await complete("dock cl")).toContain("dock close");
      for (const arg of ["help", "--help", "-h", "kill help", "dock --help"]) {
        await ps.handler(arg, commandCtx);
        expect(messages.at(-1)).toContain("/ps");
      }
      const run = async (params: Record<string, unknown>) => {
        const result = await tools[0]!.execute("test", params, undefined, undefined, ctx);
        return result.structuredContent as Record<string, any>;
      };
      const { process: child } = await run({
        action: "start",
        name: "consumer",
        command: 'while read -r line; do echo "accepted:$line" >&2; done',
      });
      const id = child.id;
      expect(
        (
          await run({
            action: "update",
            id,
            name: "consumer-2",
            watches: {
              mode: "append",
              items: [{ pattern: "accepted:", stream: "stderr", on: "context" }],
            },
          })
        ).ok,
      ).toBe(true);
      expect((await run({ action: "write", id, input: "测试\n" })).ok).toBe(true);
      expect(await matched.promise).toContain("accepted:测试");
      expect((await run({ action: "output", id, stream: "stderr" })).stderr).toContain(
        "accepted:测试",
      );
      expect(await commands.get("ps")?.getArgumentCompletions?.("consumer-2")).toEqual([
        expect.objectContaining({ value: id }),
      ]);
      for (const cmd of ["kill", "pin", "logs"]) {
        expect(await complete(cmd + " consumer")).toContain(cmd + " " + id);
        expect(await complete(cmd + " " + id)).toEqual([]);
      }
      for (const invalid of [
        "kill " + id + " extra",
        "kill -h",
        "kill unknown",
        "clear extra",
        "no-such-command",
      ]) {
        await ps.handler(invalid, commandCtx);
      }
      expect((await run({ action: "list", statuses: ["running"] })).processes).toHaveLength(1);
      expect((await run({ action: "clear" })).cleared).toBe(0);
      await run({ action: "stop", id });
      expect(await complete("kill consumer")).not.toContain("kill " + id);
      expect(await complete("logs consumer")).toContain("logs " + id);
      await ps.handler("clear extra", commandCtx);
      expect((await run({ action: "list" })).processes).toHaveLength(1);
      await ps.handler("clear", commandCtx);
      expect(messages.at(-1)).toContain("Cleared 1");
      expect((await run({ action: "list" })).processes).toHaveLength(0);
      const next = await run({ action: "start", name: "kill-target", command: "exec cat" });
      await ps.handler("kill " + next.process.id, commandCtx);
      expect(messages.at(-1)).toContain("Killed kill-target");
      expect((await run({ action: "clear" })).cleared).toBe(1);
      const last = await run({ action: "start", name: "cleanup", command: "exec cat" });
      for (const close of shutdown.splice(0)) await close();
      expect(() => process.kill(last.process.pid, 0)).toThrow();
    } finally {
      for (const close of shutdown) await close();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  10000,
);

test.skipIf(process.platform === "win32")(
  "honors Pi's upstream extension resource filters",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "mpi-processes-filter-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const { default: load } = await import("./index.js");
      const upstream = join(dir, "npm", "node_modules", "@aliou", "pi-processes");
      mkdirSync(upstream, { recursive: true });
      writeFileSync(
        join(upstream, "package.json"),
        JSON.stringify({
          name: "@aliou/pi-processes",
          version: "0.15.0",
          pi: { extensions: ["./index.ts"] },
        }),
      );
      writeFileSync(join(upstream, "index.ts"), "export default () => {};");
      for (const [extensions, expected] of [
        [["**"], false],
        [["**", "-index.ts"], true],
        [["!**"], true],
        [["!**", "+index.ts"], false],
      ] as const) {
        const packages = [{ source: "npm:@aliou/pi-processes", extensions }];
        writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages }));
        const registered: string[] = [];
        const shutdown: (() => Promise<void>)[] = [];
        const pi = {
          events: createEventBus(),
          registerCommand(name: string) {
            registered.push(name);
          },
          registerTool(tool: ToolDefinition) {
            registered.push(tool.name);
          },
          registerMessageRenderer() {},
          on(name: string, handler: () => Promise<void>) {
            if (name === "session_shutdown") shutdown.push(handler);
            return () => {};
          },
        } as unknown as ExtensionAPI;
        try {
          await load(pi);
          expect(registered, JSON.stringify(extensions)).toEqual(expected ? ["process", "ps"] : []);
        } finally {
          for (const close of shutdown) await close();
        }
      }
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
