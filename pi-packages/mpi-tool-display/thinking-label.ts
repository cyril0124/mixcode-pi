// License notices: ./THIRD_PARTY_NOTICES.md.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { filterSgrSequences } from "./ansi-utils.js";
import { onReloadShutdown } from "./extension-lifecycle.js";
import { isRecord } from "./render-utils.js";

interface ThemeLike {
  fg(color: string, text: string): string;
}

interface AssistantMessageLike {
  role?: unknown;
  content?: unknown;
}

const THINKING_CHAT_PREFIX = "Thinking: ";
const THINKING_LABEL_PREFIX_PATTERN = /^\s*(?:thinking:\s*)+/i;
const MAX_THINKING_CONTENT_DEPTH = 16;

const registeredThinkingApis = new WeakSet<ExtensionAPI>();

function stripThinkingPresentationArtifacts(text: string): string {
  if (!text.includes("\u001b") && !THINKING_LABEL_PREFIX_PATTERN.test(text)) {
    return text;
  }
  // Only strip SGR sequences when a persisted Thinking: label is present so
  // genuine reasoning text that mentions ANSI escape codes stays byte-exact.
  const withoutSgr = filterSgrSequences(text, () => []);
  if (!THINKING_LABEL_PREFIX_PATTERN.test(withoutSgr)) {
    return text;
  }
  let current = withoutSgr;
  while (true) {
    const withoutLabel = current.replace(THINKING_LABEL_PREFIX_PATTERN, "").trimStart();
    if (withoutLabel === current) {
      return current;
    }
    current = withoutLabel;
  }
}

function formatThinkingLabel(theme: ThemeLike | undefined, thinkingText: string): string {
  if (!theme) {
    return `${THINKING_CHAT_PREFIX}${thinkingText}`;
  }

  const label = theme.fg("accent", THINKING_CHAT_PREFIX.trimEnd());
  const body = theme.fg("thinkingText", thinkingText);
  return `${label} ${body}`;
}

function prefixThinkingMarkdown(text: string, theme: ThemeLike | undefined): string {
  const normalizedThinking = stripThinkingPresentationArtifacts(text).trim();
  if (!normalizedThinking) {
    return text;
  }

  return formatThinkingLabel(theme, normalizedThinking);
}

function normalizeThinkingLineForContext(text: string): string {
  return stripThinkingPresentationArtifacts(text);
}

function isThinkingBlock(value: unknown): value is Record<string, unknown> & {
  type: "thinking";
  thinking: string;
} {
  if (!isRecord(value)) {
    return false;
  }

  return value.type === "thinking" && typeof value.thinking === "string";
}

function mapThinkingContentArray(
  content: unknown[],
  mapThinkingText: (text: string) => string,
  depth = 0,
  seen?: WeakSet<object>,
): { content: unknown[]; changed: boolean } {
  if (depth > MAX_THINKING_CONTENT_DEPTH || seen?.has(content)) {
    return { content, changed: false };
  }

  let activeSeen = seen;
  activeSeen?.add(content);
  let nextContent: unknown[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    let nextBlock = block;
    if (Array.isArray(block)) {
      if (!activeSeen) {
        activeSeen = new WeakSet<object>();
        activeSeen.add(content);
      }
      const nested = mapThinkingContentArray(block, mapThinkingText, depth + 1, activeSeen);
      if (nested.changed) {
        nextBlock = nested.content;
      }
    } else if (isThinkingBlock(block)) {
      const nextThinking = mapThinkingText(block.thinking);
      if (nextThinking !== block.thinking) {
        nextBlock = { ...block, thinking: nextThinking };
      }
    }

    if (nextBlock !== block) {
      if (!nextContent) nextContent = content.slice(0, i);
      nextContent.push(nextBlock);
    } else if (nextContent) {
      nextContent.push(block);
    }
  }

  return { content: nextContent ?? content, changed: nextContent !== undefined };
}

function sanitizeThinkingBlocksForContext(message: AssistantMessageLike): AssistantMessageLike {
  if (!Array.isArray(message.content)) {
    return message;
  }

  const mapped = mapThinkingContentArray(message.content, normalizeThinkingLineForContext);

  return mapped.changed ? { ...message, content: mapped.content } : message;
}

function handleThinkingContextEvent(
  event: unknown,
  ctx: ExtensionContext | undefined,
): AgentMessage[] | undefined {
  try {
    if (!isRecord(event) || !Array.isArray(event.messages)) {
      return undefined;
    }

    const messageList = event.messages as unknown[];
    let changed = false;
    for (let i = 0; i < messageList.length; i++) {
      const message = messageList[i];
      if (!isRecord(message) || message.role !== "assistant") {
        continue;
      }
      const sanitized = sanitizeThinkingBlocksForContext(message as AssistantMessageLike);
      if (sanitized !== message) {
        messageList[i] = sanitized;
        changed = true;
      }
    }
    return changed ? (event.messages as AgentMessage[]) : undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    ctx?.ui?.notify(`Thinking context sanitization failed: ${message}`, "warning");
    return undefined;
  }
}

function isTspUi(ctx: ExtensionContext | undefined): boolean {
  return (ctx?.ui as { isTsp?: unknown } | undefined)?.isTsp === true;
}

export function registerThinkingLabeling(
  pi: ExtensionAPI,
  options?: { isDisabled?: () => boolean },
): void {
  if (registeredThinkingApis.has(pi)) {
    return;
  }
  registeredThinkingApis.add(pi);

  let activeTheme: ThemeLike | undefined;
  let tspActive = false;
  const isDisabled = (): boolean => tspActive || options?.isDisabled?.() === true;
  const captureTheme = (ctx: ExtensionContext | undefined): void => {
    tspActive = isTspUi(ctx);
    if (isDisabled()) {
      activeTheme = undefined;
      return;
    }
    if (ctx?.ui?.theme) {
      activeTheme = ctx.ui.theme;
    }
  };

  onReloadShutdown(pi, () => {
    activeTheme = undefined;
    tspActive = false;
    registeredThinkingApis.delete(pi);
  });

  // Label thinking blocks via the display-only Markdown transformer so live
  // message state, persisted session transcripts, thinking signatures, and
  // provider prompt-cache digests stay byte-for-byte untouched.
  if (typeof pi.registerMarkdownTransformer === "function") {
    pi.registerMarkdownTransformer(
      (markdown, context) => {
        if (isDisabled() || context.messageType !== "assistant-thinking") {
          return markdown;
        }
        return prefixThinkingMarkdown(markdown, activeTheme);
      },
      { messageTypes: ["assistant-thinking"] },
    );
  }

  pi.on("session_start", (_event, ctx) => {
    captureTheme(ctx);
  });

  pi.on("before_agent_start", (_event, ctx) => {
    captureTheme(ctx);
  });

  // Legacy sessions persisted before display-only labeling may still hold
  // themed Thinking: prefixes in stored assistant messages.
  pi.on("context", async (event, ctx) => {
    captureTheme(ctx);
    if (isDisabled()) {
      return undefined;
    }
    const messages = handleThinkingContextEvent(event, ctx);
    return messages === undefined ? undefined : { messages };
  });
}
