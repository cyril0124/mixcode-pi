import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  type AssistantMessageEventStream,
  type Provider,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { ProviderCooldownStore } from "./provider-watchdog.js";
import {
  isWatchdogWrappedProvider,
  wrapProvider,
  type ProviderWrapperOptions,
} from "./provider-wrapper.js";

function options(overrides: Partial<ProviderWrapperOptions> = {}): ProviderWrapperOptions {
  return {
    enabled: true,
    streamStartTimeoutMs: 20,
    streamIdleTimeoutMs: 20,
    streamRetryStartTimeoutMs: 10,
    knownTimeoutCooldownMs: 100,
    cooldowns: new ProviderCooldownStore(),
    ...overrides,
  };
}

function makeProvider(
  open: (options?: SimpleStreamOptions) => AssistantMessageEventStream,
): Provider {
  const base = fauxProvider({
    provider: "watchdog-test",
    models: [{ id: "alpha", name: "Watchdog Test", contextWindow: 100_000, maxTokens: 1000 }],
  }).provider;
  const provider = Object.create(base) as Provider;
  Object.defineProperty(provider, "streamSimple", {
    value: (_model: unknown, _context: unknown, options?: SimpleStreamOptions) => open(options),
  });
  Object.defineProperty(provider, "stream", {
    value: (_model: unknown, _context: unknown, options?: SimpleStreamOptions) => open(options),
  });
  return provider;
}

function modelOf(provider: Provider) {
  return provider.getModels()[0]!;
}

const context = normalizeContext({ messages: [] });

for (const entryPoint of ["stream", "streamSimple"] as const) {
  for (const enabled of [true, false]) {
    test(`provider wrapper preserves transcript changes through ${entryPoint}, enabled=${enabled}`, async () => {
      const initialTool = {
        name: "inspect",
        description: "Inspect the workspace.",
        parameters: { type: "object" as const, properties: {} },
      };
      const nextTool = { ...initialTool, name: "write" };
      const transcript = normalizeContext({
        systemPrompt: "Initial instructions.",
        tools: [initialTool],
        messages: [
          { role: "user", content: "Update the workspace.", timestamp: 1 },
          {
            role: "system",
            content: "Later instructions.",
            toolsRemoved: [{ name: "inspect" }],
            toolsAdded: [nextTool],
            timestamp: 2,
          },
        ],
      });
      const { provider, setResponses } = fauxProvider({
        provider: "watchdog-transcript-test",
      });
      setResponses([
        (received) =>
          fauxAssistantMessage(
            JSON.stringify({
              prompt: getCurrentSystemPrompt(received.messages),
              tools: getCurrentTools(received.messages).map((tool) => tool.name),
              roles: received.messages.map((message) => message.role),
            }),
          ),
      ]);
      const wrapped = wrapProvider(provider, options({ enabled }));
      const result = await wrapped[entryPoint](modelOf(provider), transcript).result();
      assert.equal(result.stopReason, "stop");
      const text = result.content.find((block) => block.type === "text");
      assert.ok(text);
      const observed = JSON.parse(text.text);
      assert.match(observed.prompt, /Initial instructions\./);
      assert.match(observed.prompt, /Later instructions\./);
      assert.deepEqual(observed.tools, ["write"]);
      assert.deepEqual(observed.roles, ["system", "user", "system"]);
    });
  }
}

test("provider wrapper forwards the public stream entry point", async () => {
  const source = createAssistantMessageEventStream();
  const provider = makeProvider(() => source);
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 100 }));
  const stream = wrapped.stream(modelOf(provider), context, { signal: undefined });
  const message = fauxAssistantMessage("done", { stopReason: "stop" });
  source.push({ type: "done", reason: "stop", message });
  assert.equal((await stream.result()).stopReason, "stop");
});

test("provider wrapper preserves provider capabilities and forwards normal done", async () => {
  const source = createAssistantMessageEventStream();
  const provider = makeProvider(() => source);
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 100 }));
  assert.equal(wrapped.id, provider.id);
  assert.equal(wrapped.auth, provider.auth);
  assert.deepEqual(wrapped.getModels(), provider.getModels());
  assert.equal(isWatchdogWrappedProvider(wrapped), true);
  assert.equal(wrapProvider(wrapped, options()), wrapped);

  const stream = wrapped.streamSimple(modelOf(provider), context, { signal: undefined });
  const message = fauxAssistantMessage("done", { stopReason: "stop" });
  source.push({ type: "done", reason: "stop", message });
  assert.equal((await stream.result()).stopReason, "stop");
});

test("provider wrapper converts first-event timeout into retryable error and aborts source", async () => {
  let providerSignal: AbortSignal | undefined;
  const provider = makeProvider((providerOptions) => {
    providerSignal = providerOptions?.signal;
    return createAssistantMessageEventStream();
  });
  const wrapped = wrapProvider(provider, options());
  const result = await wrapped.streamSimple(modelOf(provider), context).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /start timeout/);
  assert.equal(providerSignal?.aborted, true);
});

test("provider wrapper converts idle timeout after a received event", async () => {
  const source = createAssistantMessageEventStream();
  const provider = makeProvider(() => source);
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 100 }));
  const stream = wrapped.streamSimple(modelOf(provider), context);
  const partial = fauxAssistantMessage("partial", { stopReason: "toolUse" });
  source.push({ type: "start", partial });
  await Bun.sleep(2);
  const resultPromise = stream.result();
  const result = await resultPromise;
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /idle timeout/);
});
test("provider wrapper turns an already-aborted request into user abort", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled before open"));
  const provider = makeProvider(() => {
    throw new Error("provider should not open");
  });
  const wrapped = wrapProvider(provider, options());
  const result = await wrapped
    .streamSimple(modelOf(provider), context, { signal: controller.signal })
    .result();
  assert.equal(result.stopReason, "aborted");
  assert.match(result.errorMessage ?? "", /aborted by user/);
});

test("provider wrapper forwards partial events before terminal completion", async () => {
  const source = createAssistantMessageEventStream();
  const provider = makeProvider(() => source);
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 100 }));
  const stream = wrapped.streamSimple(modelOf(provider), context);
  const partial = fauxAssistantMessage("partial", { stopReason: "pending" });
  const iterator = stream[Symbol.asyncIterator]();
  source.push({ type: "start", partial });
  const first = await iterator.next();
  assert.equal(first.value?.type, "start");
  const message = fauxAssistantMessage("done", { stopReason: "stop" });
  source.push({ type: "done", reason: "stop", message });
  const second = await iterator.next();
  assert.equal(second.value?.type, "done");
});

test("request-owned cooldown is released after a watchdog timeout", async () => {
  const cooldowns = new ProviderCooldownStore();
  const provider = makeProvider(() => createAssistantMessageEventStream());
  const model = modelOf(provider);
  const wrapped = wrapProvider(
    provider,
    options({
      cooldowns,
      knownTimeoutCooldownMs: 0,
      onSettled: () => cooldowns.dispose(),
    }),
  );
  const result = await wrapped.streamSimple(model, context).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /start timeout/);
  assert.equal(cooldowns.isOnCooldown(provider.id, model.id), false);
});

test("provider wrapper keeps user abort distinct from watchdog timeout", async () => {
  const controller = new AbortController();
  const source = createAssistantMessageEventStream();
  const provider = makeProvider(() => source);
  const wrapped = wrapProvider(provider, options());
  const resultPromise = wrapped
    .streamSimple(modelOf(provider), context, { signal: controller.signal })
    .result();
  controller.abort();
  const result = await resultPromise;
  assert.equal(result.stopReason, "aborted");
  assert.match(result.errorMessage ?? "", /aborted by user/);
});

test("provider wrapper suppresses watchdog-induced async AbortError in onProviderError and includes timeoutMs", async () => {
  const observed: unknown[] = [];
  const provider = makeProvider((providerOptions) => {
    const source = createAssistantMessageEventStream();
    providerOptions?.signal?.addEventListener(
      "abort",
      () => {
        queueMicrotask(() => {
          const abortError = new Error("Request aborted");
          abortError.name = "AbortError";
          providerOptions.onProviderError?.(abortError, modelOf(provider));
        });
      },
      { once: true },
    );
    return source;
  });
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 25 }));
  const result = await wrapped
    .streamSimple(modelOf(provider), context, {
      onProviderError: (error) => observed.push(error),
    })
    .result();
  await Bun.sleep(5);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /start timeout for watchdog-test\/alpha after 25ms/);
  assert.deepEqual(observed, []);
});

test("provider wrapper forwards concurrent non-abort upstream errors even after watchdog timeout", async () => {
  const observed: unknown[] = [];
  const upstreamError = Object.assign(new Error("502 Upstream request failed"), { status: 502 });
  const provider = makeProvider((providerOptions) => {
    const source = createAssistantMessageEventStream();
    providerOptions?.signal?.addEventListener(
      "abort",
      () => {
        queueMicrotask(() => {
          providerOptions.onProviderError?.(upstreamError, modelOf(provider));
        });
      },
      { once: true },
    );
    return source;
  });
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 20 }));
  const result = await wrapped
    .streamSimple(modelOf(provider), context, {
      onProviderError: (error) => observed.push(error),
    })
    .result();
  await Bun.sleep(5);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(observed, [upstreamError]);
});

test("provider wrapper isolates rejecting async onProviderError observers", async () => {
  let called = 0;
  const upstreamError = Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
  const provider = makeProvider((providerOptions) => {
    const source = createAssistantMessageEventStream();
    providerOptions?.onProviderError?.(upstreamError, modelOf(provider));
    source.push({
      type: "done",
      reason: "stop",
      message: fauxAssistantMessage("ok", { stopReason: "stop" }),
    });
    return source;
  });
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 100 }));
  const result = await wrapped
    .streamSimple(modelOf(provider), context, {
      onProviderError: async () => {
        called += 1;
        throw new Error("observer failure");
      },
    })
    .result();
  await Bun.sleep(5);
  assert.equal(result.stopReason, "stop");
  assert.equal(called, 1);
});

test("provider wrapper forwards user abort errors unchanged to onProviderError", async () => {
  const controller = new AbortController();
  const observed: unknown[] = [];
  const abortError = Object.assign(new Error("Request aborted"), { name: "AbortError" });
  const provider = makeProvider((providerOptions) => {
    const source = createAssistantMessageEventStream();
    providerOptions?.signal?.addEventListener(
      "abort",
      () => {
        providerOptions.onProviderError?.(abortError, modelOf(provider));
      },
      { once: true },
    );
    return source;
  });
  const wrapped = wrapProvider(provider, options({ streamStartTimeoutMs: 100 }));
  const resultPromise = wrapped
    .streamSimple(modelOf(provider), context, {
      signal: controller.signal,
      onProviderError: (error) => observed.push(error),
    })
    .result();
  controller.abort();
  const result = await resultPromise;
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(observed, [abortError]);
});
