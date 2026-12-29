import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type TranscriptContext,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import {
  ProviderWatchdog,
  type ProviderCooldownStore,
  type ProviderWatchdogState,
} from "./provider-watchdog.js";

const WATCHDOG_WRAPPED = Symbol.for("mixcode.mpi-stuck-guard.provider-watchdog");
type WatchdogProvider = Provider & { readonly [WATCHDOG_WRAPPED]?: true };

export interface ProviderWrapperOptions {
  enabled: boolean;
  streamStartTimeoutMs: number;
  streamIdleTimeoutMs: number;
  streamRetryStartTimeoutMs: number;
  knownTimeoutCooldownMs: number;
  cooldowns: ProviderCooldownStore;
  onStateChange?: (providerId: string, modelId: string, state: ProviderWatchdogState) => void;
  onTimeout?: (providerId: string, modelId: string, kind: "start" | "idle") => void;
  /** Release watchdog resources on termination, or immediately when protection is bypassed. */
  onSettled?: () => void;
}

export type ProviderWrapperOptionsResolver = (
  options: StreamOptions | SimpleStreamOptions | undefined,
) => ProviderWrapperOptions;

function emptyMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function terminalError(
  model: Model<Api>,
  reason: "error" | "aborted",
  message: string,
  partial: AssistantMessage,
): AssistantMessageEvent {
  return {
    type: "error",
    reason,
    error: {
      ...partial,
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: reason,
      errorMessage: message,
      timestamp: Date.now(),
    },
  };
}

function invokeProviderErrorObserver(
  observer: StreamOptions["onProviderError"],
  error: unknown,
  model: Model<Api>,
): void {
  if (!observer) return;
  try {
    const result: unknown = observer(error, model);
    // A `void` callback may still be implemented by an async function.
    const then = (result as { then?: unknown } | null)?.then;
    if (typeof then === "function") {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Observer failures are isolated so diagnostics never replace the provider's terminal result.
  }
}

function isAbortLikeError(error: unknown, abortReason: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== undefined && current !== null) {
    if (abortReason !== undefined && current === abortReason) return true;
    if (typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);
    const record = current as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      record.name === "AbortError" ||
      record.name === "APIUserAbortError" ||
      record.code === "ABORT_ERR"
    ) {
      return true;
    }
    if (
      record.name === "Error" &&
      typeof record.message === "string" &&
      (record.message === "Request was aborted" || record.message === "Request was aborted.")
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function wrapStream(
  provider: Provider,
  model: Model<Api>,
  _context: TranscriptContext,
  options: StreamOptions | SimpleStreamOptions | undefined,
  open: (options: StreamOptions | SimpleStreamOptions | undefined) => AssistantMessageEventStream,
  watchdogOptions: ProviderWrapperOptions,
): AssistantMessageEventStream {
  if (!watchdogOptions.enabled) {
    try {
      return open(options);
    } finally {
      watchdogOptions.onSettled?.();
    }
  }
  const output = createAssistantMessageEventStream();
  const parentSignal = options?.signal;
  const requestController = new AbortController();
  const abortRequest = () => requestController.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", abortRequest, { once: true });
  if (parentSignal?.aborted) requestController.abort(parentSignal.reason);
  let partial = emptyMessage(model);
  let settled = false;
  let iterator: AsyncIterator<AssistantMessageEvent> | undefined;
  const finish = (event: AssistantMessageEvent): void => {
    if (settled) return;
    settled = true;
    watchdog.dispose();
    parentSignal?.removeEventListener("abort", abortRequest);
    output.push(event);
    watchdogOptions.onSettled?.();
  };
  const closeIterator = (): void => {
    try {
      const result = iterator?.return?.();
      if (result !== undefined) {
        void result.catch((error) =>
          console.error(
            `Provider stream iterator cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    } catch (error) {
      console.error(
        `Provider stream iterator cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  let watchdogAbortReason: Error | undefined;
  const watchdog = new ProviderWatchdog({
    providerId: provider.id,
    modelId: model.id,
    ...watchdogOptions,
    signal: parentSignal,
    onTimeout: (kind, timeoutMs) => {
      watchdogAbortReason = new Error(`provider stream ${kind} timeout`);
      requestController.abort(watchdogAbortReason);
      closeIterator();
      watchdogOptions.onTimeout?.(provider.id, model.id, kind);
      finish(
        terminalError(
          model,
          "error",
          timeoutMs > 0
            ? `Provider stream ${kind} timeout for ${provider.id}/${model.id} after ${timeoutMs}ms`
            : `Provider stream ${kind} timeout for ${provider.id}/${model.id}`,
          partial,
        ),
      );
    },
    onUserAbort: () => {
      requestController.abort(parentSignal?.reason);
      closeIterator();
      finish(terminalError(model, "aborted", "Provider stream aborted by user", partial));
    },
    onStateChange: (state) => watchdogOptions.onStateChange?.(provider.id, model.id, state),
  });
  const consume = async (): Promise<void> => {
    if (parentSignal?.aborted) {
      watchdog.userAbort();
      return;
    }
    if (!watchdog.beginAttempt()) return;
    try {
      const callerOnProviderError = options?.onProviderError;
      const onProviderError = callerOnProviderError
        ? (error: unknown, errorModel: Model<Api>): void => {
            if (watchdogAbortReason !== undefined && isAbortLikeError(error, watchdogAbortReason)) {
              return;
            }
            invokeProviderErrorObserver(callerOnProviderError, error, errorModel);
          }
        : undefined;
      const forwardedOptions = options
        ? {
            ...options,
            signal: requestController.signal,
            ...(onProviderError ? { onProviderError } : {}),
          }
        : { signal: requestController.signal };
      const source = open(forwardedOptions);
      iterator = source[Symbol.asyncIterator]();
      while (!settled) {
        const next = await iterator.next();
        if (next.done) break;
        const event = next.value;
        if (!watchdog.onEvent()) return;
        if ("partial" in event) partial = event.partial;
        if (event.type === "done") {
          watchdog.complete();
          finish(event);
          return;
        }
        if (event.type === "error") {
          watchdog.providerError();
          finish(event);
          return;
        }
        output.push(event);
      }
      if (!settled) {
        watchdog.providerError();
        finish(
          terminalError(model, "error", "Provider stream ended without a terminal event", partial),
        );
      }
    } catch (error) {
      if (settled) return;
      watchdog.providerError();
      finish(
        terminalError(
          model,
          "error",
          error instanceof Error ? error.message : String(error),
          partial,
        ),
      );
    }
  };
  void consume();
  return output;
}

/** Wrap both public stream entry points while preserving the provider's other capabilities.
 * Each stream captures its policy and callbacks at open time and retains them through
 * subsequent configuration reloads or session replacement.
 */
export function wrapProvider(
  provider: Provider,
  options: ProviderWrapperOptions | ProviderWrapperOptionsResolver,
): Provider {
  const marked = provider as WatchdogProvider;
  if (marked[WATCHDOG_WRAPPED]) return provider;
  const resolveOptions = typeof options === "function" ? options : () => options;
  const wrapped = Object.create(provider) as WatchdogProvider;
  Object.defineProperty(wrapped, "stream", {
    value: (model: Model<Api>, context: TranscriptContext, streamOptions?: StreamOptions) =>
      wrapStream(
        provider,
        model,
        context,
        streamOptions,
        (forwarded) => provider.stream(model, context, forwarded as StreamOptions),
        { ...resolveOptions(streamOptions) },
      ),
  });
  Object.defineProperty(wrapped, "streamSimple", {
    value: (model: Model<Api>, context: TranscriptContext, streamOptions?: SimpleStreamOptions) =>
      wrapStream(
        provider,
        model,
        context,
        streamOptions,
        (forwarded) => provider.streamSimple(model, context, forwarded as SimpleStreamOptions),
        { ...resolveOptions(streamOptions) },
      ),
  });
  Object.defineProperty(wrapped, WATCHDOG_WRAPPED, { value: true });
  return wrapped;
}

export function isWatchdogWrappedProvider(provider: Provider): boolean {
  return (provider as WatchdogProvider)[WATCHDOG_WRAPPED] === true;
}
