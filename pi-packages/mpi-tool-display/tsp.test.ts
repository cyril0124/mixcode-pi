import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import toolDisplayExtension from "./index.js";

type ResolverFn = (
  toolName: string,
  next: () => ToolRenderers | undefined,
  context?: { readonly isTsp?: boolean },
) => ToolRenderers | undefined;

function createMockExtensionHarness() {
  let resolver: ResolverFn | undefined;
  let commandHandler: ((args: string, ctx: unknown) => Promise<void> | void) | undefined;
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const transformers: Array<(markdown: string, context: { messageType: string }) => string> = [];

  const pi = {
    registerToolRenderer: (fn: ResolverFn) => {
      resolver = fn;
    },
    registerCommand: (_name: string, def: { handler: typeof commandHandler }) => {
      commandHandler = def.handler;
    },
    registerMarkdownTransformer: (
      fn: (markdown: string, context: { messageType: string }) => string,
    ) => {
      transformers.push(fn);
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;

  const emit = async (event: string, payload: unknown, ctx: unknown) => {
    let last: unknown;
    for (const handler of handlers.get(event) ?? []) {
      last = await handler(payload, ctx);
    }
    return last;
  };

  return {
    pi,
    getResolver: () => {
      assert.ok(resolver, "tool renderer resolver should be registered");
      return resolver;
    },
    getCommandHandler: () => {
      assert.ok(commandHandler, "mpi-tool-display command should be registered");
      return commandHandler;
    },
    transformers,
    emit,
  };
}

test("TSP resolve context passes through native tool renderers even before session_start", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-tsp-prebind-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const harness = createMockExtensionHarness();
    toolDisplayExtension(harness.pi);
    const resolve = harness.getResolver();

    const nativeTspRenderer: ToolRenderers = {
      renderCall: () =>
        ({
          render: () => ["cron list"],
          invalidate: () => undefined,
          renderTsp: () => ({ id: "call", k: "text", p: { text: "cron list" } }),
        }) as never,
      renderResult: () =>
        ({
          render: () => ["ok"],
          invalidate: () => undefined,
          renderTsp: () => ({ id: "jobs", k: "table", p: { cols: [], rows: [] } }),
        }) as never,
    };

    // Resumed tabs may resolve renderers before session_start fires; context.isTsp keeps them raw.
    assert.equal(
      resolve("cron", () => nativeTspRenderer, { isTsp: true }),
      nativeTspRenderer,
    );
    assert.equal(
      resolve("mcp_docs_search", () => undefined, { isTsp: true }),
      undefined,
    );

    // Classic TUI still receives the wrapped compact renderer.
    const tuiWrapped = resolve("cron", () => nativeTspRenderer, { isTsp: false });
    assert.notEqual(tuiWrapped, nativeTspRenderer);
    assert.equal(tuiWrapped?.renderShell, "self");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("TSP session disables tool wrapping, thinking labels, write pre-capture, and config overlay", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-tool-display-tsp-session-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const harness = createMockExtensionHarness();
    toolDisplayExtension(harness.pi);

    const notifications: Array<{ message: string; type?: string }> = [];
    const hiddenThinkingLabels: Array<string | undefined> = [];
    let customOverlayCalls = 0;

    const tspCtx = {
      cwd: dir,
      hasUI: true,
      sessionManager: { getBranch: () => [] },
      ui: {
        isTsp: true,
        theme: { fg: (_color: string, text: string) => text },
        notify: (message: string, type?: string) => notifications.push({ message, type }),
        setHiddenThinkingLabel: (label?: string) => hiddenThinkingLabels.push(label),
        custom: async () => {
          customOverlayCalls += 1;
        },
      },
    };

    await harness.emit("session_start", {}, tspCtx);

    // Resolver passes through even when resolveContext is omitted (e.g. export-html).
    const resolve = harness.getResolver();
    const nativeRenderer: ToolRenderers = {
      renderCall: () => ({ render: () => ["ask"], invalidate: () => undefined }),
    };
    assert.equal(
      resolve("ask_user_question", () => nativeRenderer),
      nativeRenderer,
    );
    assert.equal(
      resolve("mcp_unregistered", () => undefined),
      undefined,
    );

    // Hidden thinking label and markdown thinking transformer remain untouched in TSP.
    assert.deepEqual(hiddenThinkingLabels, []);
    assert.equal(harness.transformers.length, 1);
    assert.equal(
      harness.transformers[0]!("chain of thought", { messageType: "assistant-thinking" }),
      "chain of thought",
    );

    // Legacy context thinking sanitization is also inert in TSP.
    const ctxResult = await harness.emit(
      "context",
      {
        messages: [
          {
            role: "assistant",
            content: [{ type: "thinking", thinking: "Thinking: raw" }],
          },
        ],
      },
      tspCtx,
    );
    assert.equal(ctxResult, undefined);

    // /mpi-tool-display config notifies instead of opening a TUI overlay in TSP.
    await harness.getCommandHandler()("config", tspCtx);
    assert.equal(customOverlayCalls, 0);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!.message, /inactive in Tern TSP mode/i);
    assert.equal(notifications[0]!.type, "info");

    // Clean shutdown resets TSP state cleanly.
    await harness.emit("session_shutdown", { reason: "exit" }, tspCtx);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
