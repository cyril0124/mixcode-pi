import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { resolveOutputEditor } from "./editor.js";
import systemInspect from "./index.js";
import {
  getEffectiveSystemPrompt,
  renderSystemPromptSectionStats,
  renderSystemPromptText,
} from "./system-prompt.js";
import { renderSystemToolsText } from "./system-tools.js";

interface Notification {
  message: string;
  level: string | undefined;
}

interface EditorOpen {
  title: string;
  text: string;
}

interface TuiTrace {
  events: string[];
}

interface HarnessOptions {
  session?: SessionManager;
  fallbackSystemPrompt?: string;
  activeTools?: string[];
  allTools?: ToolInfo[];
  externalEditor?: string;
  hasUI?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const notifications: Notification[] = [];
  const inAppEdits: EditorOpen[] = [];
  const tuiTrace: TuiTrace = { events: [] };

  const session = options.session ?? SessionManager.inMemory("/tmp/project");
  const fallbackSystemPrompt = options.fallbackSystemPrompt ?? "Base fallback prompt";
  const activeTools = options.activeTools ?? [];
  const allTools = options.allTools ?? [];
  const hasUI = options.hasUI ?? true;

  const pi = {
    registerCommand: (
      name: string,
      cmd: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
    ) => {
      commands.set(name, cmd.handler);
    },
    getActiveTools: () => activeTools,
    getAllTools: () => allTools,
    getSettings: () => ({
      ...(options.externalEditor !== undefined ? { externalEditor: options.externalEditor } : {}),
    }),
  } as unknown as ExtensionAPI;

  systemInspect(pi);

  const ctx = {
    hasUI,
    sessionManager: session,
    getSystemPrompt: () => fallbackSystemPrompt,
    ui: {
      notify: (message: string, level?: string) => {
        notifications.push({ message, level });
      },
      editor: async (title: string, text = "") => {
        inAppEdits.push({ title, text });
        return text;
      },
      custom: async <T>(
        factory: (
          tui: unknown,
          theme: unknown,
          keybindings: unknown,
          done: (result: T) => void,
        ) => unknown,
      ): Promise<T> => {
        return await new Promise<T>((resolve) => {
          const fakeTui = {
            stop: () => tuiTrace.events.push("stop"),
            start: () => tuiTrace.events.push("start"),
            requestRender: (force?: boolean) =>
              tuiTrace.events.push(force ? "render:force" : "render"),
          };
          factory(fakeTui, {}, {}, (result) => resolve(result));
        });
      },
    },
  } as unknown as ExtensionCommandContext;

  return {
    commands,
    notifications,
    inAppEdits,
    tuiTrace,
    run: async (name: string, args = "") => {
      const handler = commands.get(name);
      assert.ok(handler, `expected command ${name} to be registered`);
      await handler(args, ctx);
    },
  };
}

test("system-prompt replays system sections, splits project_context files, and counts CJK tokens", async () => {
  const session = SessionManager.inMemory("/tmp/project");
  const projectContext = [
    "<project_context>",
    '<project_instructions path="/repo/AGENTS.md">\n中文规则一\n</project_instructions>\n\n',
    '<project_instructions path="/repo/sub/AGENTS.md">\nEnglish rule\n</project_instructions>\n\n',
    "</project_context>",
  ].join("");

  session.appendMessage({
    role: "system",
    content: "Leading system content",
    sections: {
      tools: "Available tools: read, bash",
      removed_section: "Will be deleted later",
      project_context: projectContext,
    },
    timestamp: 1000,
  });
  session.appendMessage({
    role: "system",
    content: "",
    sections: {
      removed_section: null,
      dynamic_note: "Appended in later turn",
    },
    timestamp: 2000,
  });

  const harness = createHarness({ session });
  await harness.run("system-prompt", "--editor=false");

  assert.equal(harness.inAppEdits.length, 1);
  assert.equal(harness.inAppEdits[0]!.title, "System Prompt");

  const output = harness.inAppEdits[0]!.text;
  const effective = getEffectiveSystemPrompt(session.buildSessionProjection().messages);
  assert.ok(effective);
  assert.equal(
    effective.sections.map((section) => section.text).join(""),
    effective.text,
    "section rows must concatenate back to the exact effective prompt",
  );
  assert.equal(
    output,
    `${effective.text}${renderSystemPromptSectionStats(effective.sections, effective.text)}`,
  );
  assert.match(output, /project_context: \/repo\/AGENTS\.md/);
  assert.match(output, /project_context: \/repo\/sub\/AGENTS\.md/);
  assert.match(output, /dynamic_note/);
  assert.doesNotMatch(output, /removed_section/);
  assert.equal(output, renderSystemPromptText(session.buildSessionProjection().messages, "unused"));
});

test("system-prompt falls back to ctx.getSystemPrompt() before any system message is recorded", async () => {
  const session = SessionManager.inMemory("/tmp/project");
  const harness = createHarness({
    session,
    fallbackSystemPrompt: "Base prompt before first turn",
  });

  await harness.run("system-prompt", "--editor=false");

  assert.equal(harness.inAppEdits.length, 1);
  assert.equal(harness.inAppEdits[0]!.text, "Base prompt before first turn");
});

test("system-tools filters active tools in order and formats sources and token breakdown", async () => {
  const allTools: ToolInfo[] = [
    {
      name: "read",
      description: "Read file contents\n",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      exposure: "always",
      sourceInfo: {
        source: "builtin",
        scope: "global",
        origin: "core",
        path: "<builtin:read>",
      },
    } as unknown as ToolInfo,
    {
      name: "inactive_tool",
      description: "Should not appear",
      parameters: { type: "object" },
      exposure: "always",
      sourceInfo: {
        source: "extension",
        scope: "user",
        origin: "top-level",
        path: "/tmp/ext.ts",
      },
    } as unknown as ToolInfo,
    {
      name: "custom_search",
      description: "搜索代码库内容",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      exposure: "always",
      sourceInfo: {
        source: "sdk",
        scope: "project",
        origin: "package",
        path: "<sdk:custom_search>",
      },
    } as unknown as ToolInfo,
  ];

  const harness = createHarness({
    activeTools: ["read", "custom_search"],
    allTools,
  });

  await harness.run("system-tools", "--editor=false");

  assert.equal(harness.inAppEdits.length, 1);
  assert.equal(harness.inAppEdits[0]!.title, "System Tools");
  const output = harness.inAppEdits[0]!.text;
  assert.equal(output, renderSystemToolsText([allTools[0]!, allTools[2]!]));
  assert.match(output, /^System Tools\n\n## == read ==/);
  assert.match(output, /source: pi-builtin \| global \| core \| <pi-builtin:read>/);
  assert.match(
    output,
    /source: mixcode-custom \| project \| package \| <mixcode-custom:custom_search>/,
  );
  assert.doesNotMatch(output, /inactive_tool/);
  assert.match(output, /Tool definition breakdown/);
});

test("system-tools reports empty state when no tools are active", async () => {
  const harness = createHarness({ activeTools: [], allTools: [] });
  await harness.run("system-tools", "--editor=false");
  assert.equal(harness.inAppEdits[0]!.text, "System Tools\n\nNo tools available.");
});

test("external editor receives exact report bytes and restores TUI cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-system-inspect-test-"));
  try {
    const captureFile = join(dir, "captured.md");
    const editorScript = join(dir, "capture-editor.sh");
    writeFileSync(
      editorScript,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\ncp "$1" "${captureFile}"\n`,
      "utf-8",
    );
    chmodSync(editorScript, 0o755);

    const session = SessionManager.inMemory("/tmp/project");
    session.appendMessage({
      role: "system",
      content: "Prompt body",
      sections: { tools: "Tool rules" },
      timestamp: 1000,
    });

    const harness = createHarness({ session });
    await harness.run("system-prompt", `--editor=${editorScript}`);

    assert.equal(harness.notifications.length, 0);
    assert.deepEqual(harness.tuiTrace.events, ["stop", "start", "render:force"]);
    const expected = renderSystemPromptText(
      session.buildSessionProjection().messages,
      "Base fallback prompt",
    );
    assert.equal(readFileSync(captureFile, "utf-8"), expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external editor non-zero exit reports error and still restores TUI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mpi-system-inspect-fail-"));
  try {
    const editorScript = join(dir, "fail-editor.sh");
    writeFileSync(editorScript, "#!/bin/sh\nexit 7\n", "utf-8");
    chmodSync(editorScript, 0o755);

    const harness = createHarness();
    await harness.run("system-tools", `--editor=${editorScript}`);

    assert.deepEqual(harness.tuiTrace.events, ["stop", "start", "render:force"]);
    assert.equal(harness.notifications.length, 1);
    assert.equal(harness.notifications[0]!.level, "error");
    assert.match(harness.notifications[0]!.message, /exited with an error/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("help flags and invalid arguments report explicit usage messages", async () => {
  const harness = createHarness();

  await harness.run("system-prompt", "help");
  await harness.run("system-prompt", "--help");
  await harness.run("system-tools", "-h");
  await harness.run("system-prompt", "unexpected-arg");
  await harness.run("system-tools", "unexpected-arg");

  assert.equal(harness.notifications.length, 5);
  assert.equal(harness.notifications[0]!.level, "info");
  assert.match(harness.notifications[0]!.message, /Usage: \/system-prompt/);
  assert.equal(harness.notifications[1]!.level, "info");
  assert.equal(harness.notifications[2]!.level, "info");
  assert.match(harness.notifications[2]!.message, /Usage: \/system-tools/);
  assert.equal(harness.notifications[3]!.level, "error");
  assert.equal(harness.notifications[3]!.message, "Usage: /system-prompt [--editor[=<cmd>|false]]");
  assert.equal(harness.notifications[4]!.level, "error");
  assert.equal(harness.notifications[4]!.message, "Usage: /system-tools [--editor[=<cmd>|false]]");
});

test("resolveOutputEditor respects priority and does not fall back past an unavailable explicit editor", () => {
  assert.equal(
    resolveOutputEditor("custom-ed", (ed) => ed === "custom-ed", { VISUAL: "vi" }),
    "custom-ed",
  );
  assert.equal(
    resolveOutputEditor("broken-ed", (ed) => ed === "nvim", { VISUAL: "nvim" }),
    undefined,
  );
  assert.equal(
    resolveOutputEditor(undefined, (ed) => ed === "vim", {}),
    "vim",
  );
  assert.equal(
    resolveOutputEditor(undefined, (ed) => ed === "code", { VISUAL: "code", EDITOR: "vim" }),
    "code",
  );
});
