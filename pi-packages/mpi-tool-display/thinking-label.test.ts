import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssistantMessageComponent,
  type ExtensionAPI,
  getMarkdownTheme,
  initTheme,
  type MarkdownTransformer,
  type MarkdownTransformerOptions,
} from "@earendil-works/pi-coding-agent";
import { registerThinkingLabeling } from "./thinking-label.js";

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

function registerHarness(options?: { omitMarkdownTransformer?: boolean }) {
  const handlers = new Map<string, Handler[]>();
  const transformers: Array<{
    transformer: MarkdownTransformer;
    options?: MarkdownTransformerOptions;
  }> = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
    ...(options?.omitMarkdownTransformer
      ? {}
      : {
          registerMarkdownTransformer: (
            transformer: MarkdownTransformer,
            transformerOptions?: MarkdownTransformerOptions,
          ) => {
            transformers.push({ transformer, options: transformerOptions });
          },
        }),
  } as unknown as ExtensionAPI;
  registerThinkingLabeling(pi);
  return {
    handlers,
    transformers,
    ctx: {
      ui: {
        theme: {
          fg: (color: string, text: string) =>
            color === "accent" ? `\u001b[36m${text}\u001b[0m` : `\u001b[2m${text}\u001b[0m`,
        },
        notify: () => {},
      },
    },
  };
}

async function emit(
  handlers: Map<string, Handler[]>,
  event: string,
  payload: unknown,
  ctx: unknown,
): Promise<unknown> {
  let result: unknown;
  for (const handler of handlers.get(event) ?? []) {
    result = await handler(payload, ctx);
  }
  return result;
}

test("registers display-only assistant-thinking markdown transformer with themed prefix", async () => {
  const { handlers, transformers, ctx } = registerHarness();

  assert.equal(transformers.length, 1);
  assert.deepEqual(transformers[0]!.options, { messageTypes: ["assistant-thinking"] });

  await emit(handlers, "session_start", { reason: "startup" }, ctx);

  const output = transformers[0]!.transformer("inspect the call graph\n\n", {
    messageType: "assistant-thinking",
    isStreaming: true,
    availableWidth: 80,
  });

  assert.equal(output, "\u001b[36mThinking:\u001b[0m \u001b[2minspect the call graph\u001b[0m");

  const assistantText = transformers[0]!.transformer("plain answer", {
    messageType: "assistant",
    isStreaming: false,
    availableWidth: 80,
  });
  assert.equal(assistantText, "plain answer");
});

test("markdown transformer renders Thinking label in AssistantMessageComponent without mutating message content", async () => {
  initTheme("dark");
  const { handlers, transformers, ctx } = registerHarness();
  await emit(handlers, "session_start", { reason: "startup" }, ctx);

  const originalThinking = "Both checks are clean.\n\nMoving to the summary.\n\n";
  const message = {
    role: "assistant" as const,
    api: "claude-bridge" as const,
    provider: "claude-bridge" as const,
    model: "claude-opus-5-5",
    content: [
      { type: "thinking" as const, thinking: originalThinking, thinkingSignature: "sig-abc" },
      { type: "text" as const, text: "Done." },
    ],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };

  const component = new AssistantMessageComponent(
    message,
    false,
    getMarkdownTheme(),
    undefined,
    1,
    [transformers[0]!.transformer],
  );
  const rendered = component.render(80).join("\n");

  assert.match(rendered, /\u001b\[36mThinking:\u001b\[0m/);
  assert.match(rendered, /Both checks are clean\./);
  assert.equal(message.content[0]!.thinking, originalThinking);
  assert.equal(message.content[0]!.thinkingSignature, "sig-abc");
});

test("markdown transformer deduplicates legacy persisted Thinking labels and falls back without theme", () => {
  const { transformers } = registerHarness();

  const labeled = transformers[0]!.transformer(
    "\u001b[36mThinking:\u001b[0m \u001b[2m  Thinking: evaluate evidence\u001b[0m",
    {
      messageType: "assistant-thinking",
      isStreaming: false,
      availableWidth: 80,
    },
  );

  assert.equal(labeled, "Thinking: evaluate evidence");
  assert.equal((labeled.match(/Thinking:/g) ?? []).length, 1);
});

test("context event strips legacy persisted labels and ANSI presentation artifacts", async () => {
  const { handlers, ctx } = registerHarness();
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "\u001b[36mThinking:\u001b[0m \u001b[2mThinking: evaluate evidence\u001b[0m",
        },
        { type: "text", text: "answer" },
      ],
    },
    { role: "user", content: "keep" },
  ];

  const result = (await emit(handlers, "context", { messages }, ctx)) as {
    messages: typeof messages;
  };

  const assistantContent = messages[0]!.content as Array<{
    type: string;
    thinking?: string;
    text?: string;
  }>;
  assert.equal(assistantContent[0]!.thinking, "evaluate evidence");
  assert.deepEqual(assistantContent[1], { type: "text", text: "answer" });
  assert.deepEqual(messages[1], { role: "user", content: "keep" });
  assert.deepEqual(result.messages, messages);
  assert.equal(result.messages, messages);
});

test("context sanitization never strips ordinary text, trailing newlines, or unprefixed ANSI sequences", async () => {
  const { handlers, ctx } = registerHarness();
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Both checks are clean.\n\n" },
        { type: "thinking", thinking: "5m walk to station" },
        { type: "thinking", thinking: "Check why \u001b[39m resets color\n\n" },
      ],
    },
    { role: "user", content: "question" },
  ];

  const result = await emit(handlers, "context", { messages }, ctx);

  assert.equal(result, undefined);
  const content = messages[0]!.content as Array<{ thinking?: string }>;
  assert.equal(content[0]!.thinking, "Both checks are clean.\n\n");
  assert.equal(content[1]!.thinking, "5m walk to station");
  assert.equal(content[2]!.thinking, "Check why \u001b[39m resets color\n\n");
});

test("context sanitization strips leading whitespace before legacy Thinking label without touching measurements", async () => {
  const { handlers, ctx } = registerHarness();
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Thinking: 38m cable needed" },
        { type: "thinking", thinking: "  Thinking: evaluate evidence" },
      ],
    },
  ];

  const result = (await emit(handlers, "context", { messages }, ctx)) as {
    messages: typeof messages;
  };
  const content = result.messages[0]!.content as Array<{ thinking?: string }>;
  assert.equal(content[0]!.thinking, "38m cable needed");
  assert.equal(content[1]!.thinking, "evaluate evidence");
});

test("registerThinkingLabeling installs handlers once, never hooks message_update/end, and degrades without markdown transformer", () => {
  const handlers = new Map<string, Handler[]>();
  let transformerCalls = 0;
  const pi = {
    on: (event: string, handler: Handler) => {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
    registerMarkdownTransformer: () => {
      transformerCalls++;
    },
  } as unknown as ExtensionAPI;

  registerThinkingLabeling(pi);
  registerThinkingLabeling(pi);

  assert.equal(transformerCalls, 1);
  assert.equal(handlers.get("message_update"), undefined);
  assert.equal(handlers.get("message_end"), undefined);
  assert.equal(handlers.get("session_start")?.length, 1);
  assert.equal(handlers.get("before_agent_start")?.length, 1);
  assert.equal(handlers.get("context")?.length, 1);
  assert.equal(handlers.get("session_shutdown")?.length, 1);

  assert.doesNotThrow(() => registerHarness({ omitMarkdownTransformer: true }));
});
