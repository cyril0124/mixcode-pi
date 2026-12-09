/**
 * mpi-auto-rename generates a short kebab-case session title from the current context.
 *
 * Usage: /auto-rename [config | help]
 * Force: /auto-rename-force (overwrite an existing title without asking)
 * Cancel: /auto-rename-cancel
 * Config: /auto-rename config
 *   <agentDir>/mpi-auto-rename.json  { "model"?: "provider/id", "thinking"?: "low", "onFirstMessage"?: true, "maxContextChars"?: 4000 }
 * Progress: aboveEditor widget (does not take over the input editor).
 */

import {
  getSupportedThinkingLevels,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionFactory,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  AUTO_RENAME_INHERIT,
  AUTO_RENAME_THINKING_LEVELS,
  DEFAULT_MAX_CONTEXT_CHARS,
  loadAutoRenameConfig,
  parseAutoRenameModelRef,
  resolveAutoRenameTarget,
  resolveMaxContextChars,
  writeAutoRenameConfig,
} from "./config.js";
import { createAutoRenameConfigOverlay } from "./config-overlay.js";

export const MAX_CONTEXT_CHARS = DEFAULT_MAX_CONTEXT_CHARS;
export const RECENT_MESSAGE_WINDOW = 20;
export const MAX_ATTEMPTS = 5;
export const MAX_TITLE_LENGTH = 50;

export const AUTO_RENAME_USAGE = [
  "Usage: /auto-rename [config | help]",
  "  /auto-rename         Generate a kebab-case session title from recent conversation",
  "  /auto-rename config  Open settings (model, thinking, onFirstMessage, maxContextChars)",
  "  /auto-rename help    Show this usage (--help, -h)",
  "  /auto-rename-force   Generate a title and overwrite any existing title without asking",
  "  /auto-rename-cancel  Abort an in-flight title generation",
].join("\n");

const TITLE_SEGMENT = "[a-z0-9]+";
const TITLE_PATTERN = new RegExp(`^${TITLE_SEGMENT}(?:-${TITLE_SEGMENT}){1,4}$`);
const SECTION_SEPARATOR = "\n\n";
const COMPACT_ELLIPSIS = "\n...\n";
const SECTION_ELLIPSIS = "\n\n...\n\n";
const WIDE_CONTEXT_THRESHOLD = 60;
const SINGLE_MESSAGE_HEAD_RATIO = 0.6;
const OPENING_ANCHOR_BUDGET_RATIO = 0.35;
const MIN_SPLIT_OVERHEAD = 4;

const SYSTEM_PROMPT = `You name coding-agent sessions.

Return ONLY one English kebab-case title.
Rules:
- 2 to 5 hyphen-separated segments
- lowercase ASCII letters and digits only in each segment
- at least one letter in the whole title
- max ${MAX_TITLE_LENGTH} characters
- no quotes, markdown, punctuation, or explanation
Examples: fix-login-button, implement-auto-rename, fix-gpt-5-auth`;

export type TitleFailure = {
  raw: string;
  error: string;
};

export type AutoRenameResult = { ok: true; title: string } | { ok: false; reason: string };

type ContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
};

type SessionMessage = {
  role?: string;
  content?: unknown;
};

type ContextSection = {
  text: string;
  isUser: boolean;
  isCompaction: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHelpToken(token: string): boolean {
  const lower = token.toLowerCase();
  return lower === "help" || lower === "--help" || lower === "-h";
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceHeadSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceTailSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  if (start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  return text.slice(start);
}

function truncateHeadAndTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= COMPACT_ELLIPSIS.length + 2) {
    return sliceHeadSafe(text, maxChars);
  }
  const remaining = maxChars - COMPACT_ELLIPSIS.length;
  const headBudget = Math.ceil(remaining * SINGLE_MESSAGE_HEAD_RATIO);
  const tailBudget = remaining - headBudget;
  return `${sliceHeadSafe(text, headBudget)}${COMPACT_ELLIPSIS}${sliceTailSafe(text, tailBudget)}`;
}

function selectTailSections(
  sections: readonly ContextSection[],
  budget: number,
): { kept: string[]; keptCount: number } {
  const kept: string[] = [];
  let used = 0;

  for (let i = sections.length - 1; i >= 0; i--) {
    const text = sections[i]!.text;
    const needed = kept.length === 0 ? text.length : text.length + SECTION_SEPARATOR.length;
    if (used + needed > budget) break;
    kept.unshift(text);
    used += needed;
  }

  return { kept, keptCount: kept.length };
}

function extractTextBlocks(content: unknown): string[] {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(content)) return [];

  const lines: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    const block = part as ContentBlock;
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed) lines.push(trimmed);
    }
  }
  return lines;
}

function entrySection(entry: SessionEntry): ContextSection | undefined {
  if (entry.type === "compaction") {
    const summary = entry.summary.trim();
    return summary
      ? { text: `Compaction: ${summary}`, isUser: false, isCompaction: true }
      : undefined;
  }
  if (entry.type !== "message") return undefined;

  const message = entry.message as SessionMessage;
  if (message.role !== "user" && message.role !== "assistant") return undefined;

  const lines = extractTextBlocks(message.content);
  if (lines.length === 0) return undefined;

  const isUser = message.role === "user";
  const label = isUser ? "User" : "Assistant";
  return { text: `${label}: ${lines.join("\n")}`, isUser, isCompaction: false };
}

function hasPriorUserMessage(entries: readonly SessionEntry[]): boolean {
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as SessionMessage;
    if (message.role === "user") return true;
  }
  return false;
}

/** True only when first-message auto-rename should start. Named sessions and later turns stay manual. */
export function shouldAutoRenameOnFirstMessage(options: {
  onFirstMessage?: boolean;
  entries: readonly SessionEntry[];
  sessionName?: string;
  prompt: string;
}): boolean {
  return (
    options.onFirstMessage === true &&
    Boolean(options.prompt.trim()) &&
    !options.sessionName &&
    !hasPriorUserMessage(options.entries)
  );
}

/**
 * Build a bounded conversation excerpt preserving the opening user goal and the most recent turns.
 * Truncation respects UTF-16 surrogate pairs and keeps total length <= maxChars.
 */
export function buildConversationContext(
  entries: readonly SessionEntry[],
  maxChars: number = MAX_CONTEXT_CHARS,
): string {
  if (maxChars <= 0) return "";

  const sections: ContextSection[] = [];
  for (const entry of entries) {
    const section = entrySection(entry);
    if (section) sections.push(section);
  }
  if (sections.length === 0) return "";

  const recentStart = Math.max(0, sections.length - RECENT_MESSAGE_WINDOW);
  const recent = sections.slice(recentStart);
  const firstUserIdx = sections.findIndex((section) => section.isUser);
  const hasCompactionInRecent = recent.some((section) => section.isCompaction);
  const prependedOpeningUser =
    firstUserIdx >= 0 && firstUserIdx < recentStart && !hasCompactionInRecent;

  const candidates: ContextSection[] = prependedOpeningUser
    ? [sections[firstUserIdx]!, ...recent]
    : recent;

  if (candidates.length === 1) {
    return truncateHeadAndTail(candidates[0]!.text, maxChars);
  }

  const joined = candidates.map((section) => section.text).join(SECTION_SEPARATOR);
  if (joined.length <= maxChars) return joined;

  const anchorIdx = Math.max(
    0,
    candidates.findIndex((section) => section.isUser),
  );
  const anchor = candidates[anchorIdx]!;
  const tailCandidates = candidates.slice(anchorIdx + 1);
  if (tailCandidates.length === 0) {
    return truncateHeadAndTail(anchor.text, maxChars);
  }

  const gap = maxChars >= WIDE_CONTEXT_THRESHOLD ? SECTION_ELLIPSIS : COMPACT_ELLIPSIS;
  if (maxChars <= gap.length + MIN_SPLIT_OVERHEAD) {
    return sliceTailSafe(tailCandidates.at(-1)!.text, maxChars);
  }

  const maxAnchorBudget = Math.max(
    1,
    Math.floor((maxChars - gap.length) * OPENING_ANCHOR_BUDGET_RATIO),
  );
  const anchorText =
    anchor.text.length <= maxAnchorBudget
      ? anchor.text
      : sliceHeadSafe(anchor.text, maxAnchorBudget);
  const tailBudget = maxChars - anchorText.length - gap.length;

  const { kept: keptTail, keptCount } = selectTailSections(tailCandidates, tailBudget);
  if (keptTail.length === 0) {
    const newest = tailCandidates.at(-1)!.text;
    return `${anchorText}${gap}${truncateHeadAndTail(newest, tailBudget)}`;
  }

  const droppedBetween =
    keptCount < tailCandidates.length || (prependedOpeningUser && anchorIdx === 0);
  const connector = droppedBetween ? gap : SECTION_SEPARATOR;
  return `${anchorText}${connector}${keptTail.join(SECTION_SEPARATOR)}`;
}

export function parseCandidateTitle(raw: string): string {
  let text = raw.trim();
  text = text
    .replace(/^```(?:\w+)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  return firstLine.replace(/^['"`]+|['"`]+$/g, "").trim();
}

export function titleValidationError(title: string): string | undefined {
  if (!title) return "title is empty";
  if (title.length > MAX_TITLE_LENGTH) return `title exceeds ${MAX_TITLE_LENGTH} characters`;
  if (!TITLE_PATTERN.test(title)) {
    return "must be kebab-case with 2-5 lowercase alphanumeric segments";
  }
  if (!/[a-z]/.test(title)) return "title must contain at least one letter";
  return undefined;
}

export function buildTitlePrompt(
  conversationContext: string,
  previous?: TitleFailure,
  rejectedTitles?: readonly string[],
): string {
  const lines = [
    "Generate a session title for this conversation.",
    "",
    "<conversation_context>",
    conversationContext || "No conversation context was available.",
    "</conversation_context>",
  ];
  if (rejectedTitles && rejectedTitles.length > 0) {
    lines.push(
      "",
      `Previously rejected titles (do not repeat any of these): ${rejectedTitles.join(", ")}`,
    );
  }
  if (previous) {
    lines.push(
      "",
      `Previous invalid title: ${previous.raw}`,
      `Validation error: ${previous.error}`,
      "Return a corrected kebab-case title only.",
    );
  }
  return lines.join("\n");
}

function assistantText(response: AssistantMessage): string {
  return response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const WIDGET_KEY = "mpi-auto-rename";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Per-factory cancel slot so each MixCode tab isolates in-flight rename. */
export type AutoRenameAbortSlot = {
  controller?: AbortController;
  stopProgress?: () => void;
};

/** Abort in-flight rename; stops progress UI even if the HTTP stream hangs. */
export function cancelAutoRename(slot: AutoRenameAbortSlot): boolean {
  const controller = slot.controller;
  if (!controller || controller.signal.aborted) return false;
  controller.abort();
  try {
    slot.stopProgress?.();
  } finally {
    slot.stopProgress = undefined;
    if (slot.controller === controller) slot.controller = undefined;
  }
  return true;
}

function notifyAutoRenameCancel(
  ctx: { ui: { notify(message: string, type?: string): void } },
  slot: AutoRenameAbortSlot,
): void {
  if (cancelAutoRename(slot)) {
    ctx.ui.notify("Cancelled", "info");
    return;
  }
  ctx.ui.notify("No auto-rename run in progress", "warning");
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min <= 0) return `${sec}s`;
  return `${min}m ${sec.toString().padStart(2, "0")}s`;
}

function renderAutoRenameProgressLines(
  theme: {
    fg(color: string, text: string): string;
    bg?(color: string, text: string): string;
    bold?(text: string): string;
  },
  state: {
    frame: number;
    startedAt: number;
    modelLabel: string;
    thinkingLabel: string;
    sourceChars: number;
  },
  width?: number,
  hovered = false,
): string[] {
  const spinner = SPINNER_FRAMES[state.frame % SPINNER_FRAMES.length]!;
  const elapsed = formatElapsed(Date.now() - state.startedAt);
  const bold = (text: string) => theme.bold?.(text) ?? text;
  const title = bold(`${theme.fg("accent", spinner)} ${theme.fg("accent", "Generating title")}`);
  const meta = [
    theme.fg("success", elapsed),
    theme.fg("warning", state.modelLabel),
    theme.fg("accent", `think:${state.thinkingLabel}`),
    theme.fg("success", `${state.sourceChars} chars`),
    theme.fg("warning", "click or /auto-rename-cancel"),
  ].join(theme.fg("border", " · "));
  let line = ` ${title}  ${meta}`;
  if (width !== undefined) {
    const targetWidth = Math.max(1, width);
    const clipped =
      visibleWidth(line) <= targetWidth ? line : truncateToWidth(line, targetWidth, "…");
    line = clipped + " ".repeat(Math.max(0, targetWidth - visibleWidth(clipped)));
  }
  if (hovered && typeof theme.bg === "function") {
    line = theme.bg("selectedBg", line);
  }
  return [line];
}

function startAutoRenameProgressWidget(
  ctx: ExtensionContext,
  info: { modelLabel: string; thinkingLabel: string; sourceChars: number },
  onCancel: () => void,
): () => void {
  const startedAt = Date.now();
  let frame = 0;
  let hovered = false;
  let pressed = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  ctx.ui.setWidget(
    WIDGET_KEY,
    (tui, theme) => {
      if (timer) clearInterval(timer);
      timer = setInterval(() => {
        frame += 1;
        tui.requestRender();
      }, 120);
      timer.unref?.();
      return {
        render: (width?: number) =>
          renderAutoRenameProgressLines(
            theme,
            {
              frame,
              startedAt,
              modelLabel: info.modelLabel,
              thinkingLabel: info.thinkingLabel,
              sourceChars: info.sourceChars,
            },
            width,
            hovered,
          ),
        handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
          const PROGRESS_ROW = 0;
          const x = Math.floor(event.x);
          const y = Math.floor(event.y);
          const inside = y === PROGRESS_ROW && x >= 0 && x < event.width;

          const isPassiveMove = event.type === "move" && event.button === "none";
          if (isPassiveMove) {
            pressed = false;
            const changed = inside !== hovered;
            hovered = inside;
            if (inside) return { handled: true, render: changed };
            return changed ? { handled: true, render: true } : undefined;
          }

          if (event.type === "drag") {
            pressed = false;
            return undefined;
          }

          const isPrimaryPressOrClick =
            event.button === "left" && (event.type === "press" || event.type === "click");
          if (!isPrimaryPressOrClick) return undefined;

          if (event.type === "press") {
            if (!inside) return undefined;
            // Handle press so non-selection dock surfaces still synthesize a click on release.
            pressed = true;
            hovered = false;
            return { handled: true, render: false };
          }

          const shouldCancel = pressed || inside;
          pressed = false;
          if (!shouldCancel) return undefined;
          onCancel();
          return { handled: true };
        },
        invalidate: () => {},
        dispose: () => {
          hovered = false;
          pressed = false;
          if (timer) {
            clearInterval(timer);
            timer = undefined;
          }
        },
      };
    },
    { placement: "aboveEditor" },
  );

  return () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    try {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
    } catch {
      // Session may already be gone.
    }
  };
}

function listModelOptions(ctx: ExtensionCommandContext): string[] {
  const registry = ctx.modelRegistry as {
    getAvailable?: () => Array<{ provider: string; id: string }>;
    getAll?: () => Array<{ provider: string; id: string }>;
    find?: (provider: string, id: string) => { provider: string; id: string } | undefined;
  };
  const models = registry.getAvailable?.() ?? registry.getAll?.() ?? [];
  const refs = models
    .filter((model) => model.provider && model.id && model.provider !== "faux")
    .map((model) => `${model.provider}/${model.id}`);
  if (ctx.model?.provider && ctx.model.id) {
    refs.unshift(`${ctx.model.provider}/${ctx.model.id}`);
  }
  return [...new Set(refs)].sort();
}

function findConfiguredModel(ctx: ExtensionCommandContext, modelRef: string | undefined): unknown {
  if (!modelRef || modelRef === AUTO_RENAME_INHERIT) return ctx.model;
  const parsed = parseAutoRenameModelRef(modelRef);
  if (!parsed) return ctx.model;
  const registry = ctx.modelRegistry as {
    find?: (provider: string, id: string) => unknown;
  };
  return registry.find?.(parsed.provider, parsed.modelId) ?? ctx.model;
}

function listThinkingOptions(model: unknown): string[] {
  const levels =
    model && typeof model === "object"
      ? getSupportedThinkingLevels(model as Model<string>)
      : AUTO_RENAME_THINKING_LEVELS;
  return [AUTO_RENAME_INHERIT, ...new Set(levels)];
}

/** Clamp requested thinking level to what the target model supports, preferring lower levels. */
export function resolveSupportedThinkingLevel(model: Model<string>, requested: string): string {
  const supported = getSupportedThinkingLevels(model);
  if (supported.length === 0) return "off";

  const supportedSet = new Set<string>(supported);
  if (supportedSet.has(requested)) return requested;

  const order: readonly string[] = AUTO_RENAME_THINKING_LEVELS;
  const requestedIdx = order.indexOf(requested);
  if (requestedIdx === -1) return supported[0] ?? "off";

  for (let i = requestedIdx - 1; i >= 0; i--) {
    const candidate = order[i]!;
    if (supportedSet.has(candidate)) return candidate;
  }
  return supported[0] ?? "off";
}

export async function generateValidTitle(options: {
  model: Model<string>;
  conversationContext: string;
  thinkingLevel: string;
  modelRegistry: ExtensionContext["modelRegistry"];
  signal?: AbortSignal;
  previous?: TitleFailure;
  rejectedTitles?: readonly string[];
}): Promise<AutoRenameResult> {
  let previous: TitleFailure | undefined = options.previous;
  const rejectedSet = new Set(options.rejectedTitles ?? []);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (options.signal?.aborted) return { ok: false, reason: "cancelled" };

    let response: AssistantMessage;
    try {
      const streamOptions: SimpleStreamOptions = { signal: options.signal };
      if (options.thinkingLevel !== "off") {
        streamOptions.reasoning = options.thinkingLevel as SimpleStreamOptions["reasoning"];
      }

      // Resolve provider authentication for every attempt, including format retries.
      response = await options.modelRegistry
        .streamSimple(
          options.model,
          {
            systemPrompt: SYSTEM_PROMPT,
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: buildTitlePrompt(
                      options.conversationContext,
                      previous,
                      options.rejectedTitles,
                    ),
                  },
                ],
                timestamp: Date.now(),
              },
            ],
          },
          streamOptions,
        )
        .result();
    } catch (error: unknown) {
      return { ok: false, reason: options.signal?.aborted ? "cancelled" : formatError(error) };
    }

    if (response.stopReason === "aborted" || options.signal?.aborted) {
      return { ok: false, reason: "cancelled" };
    }
    if (response.stopReason === "error") {
      return { ok: false, reason: response.errorMessage || "model request failed" };
    }

    const raw = assistantText(response);
    const candidate = parseCandidateTitle(raw)
      .toLowerCase()
      .replace(/[_\s]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const error =
      titleValidationError(candidate) ??
      (rejectedSet.has(candidate)
        ? "must be different from previously rejected titles"
        : undefined);
    if (!error) return { ok: true, title: candidate };

    previous = { raw: raw || candidate || "(empty)", error };
  }

  return {
    ok: false,
    reason: `could not produce a valid title after ${MAX_ATTEMPTS} attempts`,
  };
}

export async function runAutoRenameConfig(options: {
  ctx: ExtensionCommandContext;
  agentDir?: string;
}): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const { ctx } = options;
  const agentDir = options.agentDir ?? getAgentDir();
  const loaded = loadAutoRenameConfig(agentDir);
  if (!loaded.ok) {
    ctx.ui.notify(`Auto-rename config error (${loaded.path}): ${loaded.error}`, "error");
    return { ok: false, reason: "bad_config" };
  }

  let draft = { ...loaded.config };
  const persist = (config: typeof draft): void => {
    draft = { ...config };
    const written = writeAutoRenameConfig(agentDir, draft);
    if (!written.ok) {
      ctx.ui.notify(`Failed to write ${written.path}: ${written.error}`, "error");
    }
  };

  await ctx.ui.custom(
    (tui, theme, _kb, done) =>
      createAutoRenameConfigOverlay({
        theme,
        requestRender: () => tui.requestRender(),
        done: () => done(undefined),
        onChange: persist,
        initial: draft,
        modelOptions: listModelOptions(ctx),
        getThinkingOptions: (modelRef) => listThinkingOptions(findConfiguredModel(ctx, modelRef)),
        getMaxVisible: () => Math.max(3, Math.floor(tui.terminal.rows * 0.8) - 10),
      }),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "72%",
        maxHeight: "80%",
        margin: 1,
      },
    },
  );

  return { ok: true, path: loaded.path };
}

export async function runAutoRename(options: {
  ctx: ExtensionContext;
  setSessionName: (name: string) => void;
  getThinkingLevel: () => string;
  agentDir?: string;
  abortSlot?: AutoRenameAbortSlot;
  seedPrompt?: string;
  /** Replace an existing session title without asking for confirmation. */
  overwrite?: boolean;
  /** Silently abort without prompting if the session already has a title before or after generation. */
  skipIfNamed?: boolean;
}): Promise<AutoRenameResult> {
  const { ctx } = options;
  const notify = (message: string, level: "info" | "warning" | "error" = "info") => {
    ctx.ui.notify(message, level);
  };

  if (options.skipIfNamed && ctx.sessionManager.getSessionName()) {
    return { ok: false, reason: "already_named" };
  }

  const agentDir = options.agentDir ?? getAgentDir();
  const loaded = loadAutoRenameConfig(agentDir);
  if (!loaded.ok) {
    notify(`Auto-rename config error (${loaded.path}): ${loaded.error}`, "error");
    return { ok: false, reason: "bad_config" };
  }
  const config = loaded.config;

  const activeModel = ctx.model;
  if (!activeModel && (!config.model || config.model === AUTO_RENAME_INHERIT)) {
    notify("No model selected", "error");
    return { ok: false, reason: "no_model" };
  }

  const maxContextChars = resolveMaxContextChars(config);
  const fromSession = buildConversationContext(
    ctx.sessionManager.buildContextEntries(),
    maxContextChars,
  );
  const seed = options.seedPrompt?.trim();
  let conversationContext = fromSession;
  if (!conversationContext && seed) {
    conversationContext = truncateHeadAndTail(`User: ${seed}`, maxContextChars);
  }
  if (!conversationContext.trim()) {
    notify("No conversation context available to rename", "error");
    return { ok: false, reason: "empty_context" };
  }

  const abortSlot = options.abortSlot ?? {};
  const abort = new AbortController();
  if (abortSlot.controller && !abortSlot.controller.signal.aborted) {
    abortSlot.controller.abort();
  }
  try {
    abortSlot.stopProgress?.();
  } finally {
    abortSlot.stopProgress = undefined;
  }
  abortSlot.controller = abort;
  try {
    const target = resolveAutoRenameTarget(
      {
        provider: activeModel?.provider ?? "",
        modelId: activeModel?.id ?? "",
        thinkingLevel: options.getThinkingLevel(),
      },
      config,
    );
    const model =
      config.model && config.model !== AUTO_RENAME_INHERIT
        ? ctx.modelRegistry.find(target.provider, target.modelId)
        : activeModel;
    if (!model) {
      notify(`Unknown model: ${target.provider}/${target.modelId}`, "error");
      return { ok: false, reason: "unknown_model" };
    }

    if (abort.signal.aborted) {
      notify("Cancelled", "info");
      return { ok: false, reason: "cancelled" };
    }

    const thinkingLevel = resolveSupportedThinkingLevel(model, target.thinkingLevel);
    const generateTitle = async (
      previous?: TitleFailure,
      rejectedTitles?: readonly string[],
    ): Promise<AutoRenameResult> => {
      const stopProgress = ctx.hasUI
        ? startAutoRenameProgressWidget(
            ctx,
            {
              modelLabel: `${target.provider}/${target.modelId}`,
              thinkingLabel: thinkingLevel,
              sourceChars: conversationContext.length,
            },
            () => notifyAutoRenameCancel(ctx, abortSlot),
          )
        : () => {};
      abortSlot.stopProgress = stopProgress;
      try {
        return await generateValidTitle({
          model,
          modelRegistry: ctx.modelRegistry,
          conversationContext,
          thinkingLevel,
          signal: abort.signal,
          previous,
          rejectedTitles,
        });
      } catch (error: unknown) {
        return abort.signal.aborted
          ? { ok: false, reason: "cancelled" }
          : { ok: false, reason: formatError(error) };
      } finally {
        // Only the request that owns the shared widget may clear it.
        if (abortSlot.stopProgress === stopProgress) {
          abortSlot.stopProgress = undefined;
          stopProgress();
        }
      }
    };

    let previous: TitleFailure | undefined;
    const rejectedTitles: string[] = [];
    for (;;) {
      const result = await generateTitle(previous, rejectedTitles);
      if (abort.signal.aborted) return { ok: false, reason: "cancelled" };
      if (!result.ok) {
        if (result.reason === "cancelled") notify("Cancelled", "info");
        else notify(`Auto-rename failed: ${result.reason}`, "error");
        return result;
      }

      const currentName = ctx.sessionManager.getSessionName();
      if (currentName) {
        if (options.skipIfNamed) {
          return { ok: false, reason: "already_named" };
        }
        if (!options.overwrite) {
          // MixCode select shows title only; preview + question go in the title.
          let choice: string | undefined;
          try {
            choice = await ctx.ui.select(
              `${currentName} -> ${result.title}\nOverwrite the current session title?`,
              ["Yes", "No", "Regenerate"],
            );
          } catch (error) {
            // Session replacement can reject an open dialog after aborting this run.
            if (abort.signal.aborted) return { ok: false, reason: "cancelled" };
            throw error;
          }
          if (abort.signal.aborted) return { ok: false, reason: "cancelled" };
          if (choice === "Regenerate") {
            if (!rejectedTitles.includes(result.title)) {
              rejectedTitles.push(result.title);
            }
            previous = {
              raw: result.title,
              error: "user rejected this title; generate a different one",
            };
            continue;
          }
          if (choice !== "Yes") {
            notify("Kept existing title", "info");
            return { ok: false, reason: "declined" };
          }
        }
      }

      options.setSessionName(result.title);
      notify(`Session renamed: ${result.title}`, "info");
      return result;
    }
  } finally {
    if (abortSlot.controller === abort) abortSlot.controller = undefined;
  }
}

/** Start first-message auto-rename when the gate passes. Returns the in-flight run, or undefined. */
export function tryAutoRenameOnFirstMessage(options: {
  prompt: string;
  ctx: ExtensionContext;
  setSessionName: (name: string) => void;
  getThinkingLevel: () => string;
  abortSlot?: AutoRenameAbortSlot;
  agentDir?: string;
}): Promise<AutoRenameResult> | undefined {
  const agentDir = options.agentDir ?? getAgentDir();
  const loaded = loadAutoRenameConfig(agentDir);
  if (!loaded.ok) return undefined;
  if (
    !shouldAutoRenameOnFirstMessage({
      onFirstMessage: loaded.config.onFirstMessage,
      entries: options.ctx.sessionManager.buildContextEntries(),
      sessionName: options.ctx.sessionManager.getSessionName(),
      prompt: options.prompt,
    })
  ) {
    return undefined;
  }
  return runAutoRename({
    ctx: options.ctx,
    setSessionName: options.setSessionName,
    getThinkingLevel: options.getThinkingLevel,
    abortSlot: options.abortSlot,
    agentDir,
    seedPrompt: options.prompt,
    skipIfNamed: true,
  });
}

const autoRename: ExtensionFactory = (pi) => {
  const abortSlot: AutoRenameAbortSlot = {};

  pi.on("session_shutdown", () => {
    cancelAutoRename(abortSlot);
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Older Pi versions omit messageType; their startup events always carry a user prompt.
    if ("messageType" in event && event.messageType !== "user") return;
    void tryAutoRenameOnFirstMessage({
      prompt: event.prompt,
      ctx,
      setSessionName: (name) => pi.setSessionName(name),
      getThinkingLevel: () => pi.getThinkingLevel(),
      abortSlot,
    });
  });

  pi.registerCommand("auto-rename", {
    description: "Generate a kebab-case session title (config|help)",
    ...({ argumentHint: "[config|help]" } as Record<string, unknown>),
    getArgumentCompletions: (prefix: string) => {
      const items = [
        {
          value: "config",
          label: "config",
          description: "Open settings list (model / thinking / first message / max context chars)",
        },
        {
          value: "help",
          label: "help",
          description: "Show /auto-rename usage",
        },
      ];
      const filtered = items.filter((item) => item.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const tokens = args.trim() ? args.trim().split(/\s+/) : [];
      if (tokens.length === 0) {
        void runAutoRename({
          ctx,
          setSessionName: (name) => pi.setSessionName(name),
          getThinkingLevel: () => pi.getThinkingLevel(),
          abortSlot,
        });
        return;
      }
      const rawSub = tokens[0]!;
      const sub = rawSub.toLowerCase();
      if (isHelpToken(sub)) {
        ctx.ui.notify(AUTO_RENAME_USAGE, "info");
        return;
      }
      if (sub === "config") {
        if (tokens.length > 1) {
          ctx.ui.notify(
            "/auto-rename config takes no arguments. Use /auto-rename help for usage.",
            "error",
          );
          return;
        }
        await runAutoRenameConfig({ ctx });
        return;
      }
      ctx.ui.notify(
        `Unknown /auto-rename argument "${rawSub}". Use /auto-rename help for usage.`,
        "error",
      );
    },
  });

  pi.registerCommand("auto-rename-force", {
    description: "Generate a kebab-case session title and overwrite the existing title",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed) {
        if (isHelpToken(trimmed)) {
          ctx.ui.notify(AUTO_RENAME_USAGE, "info");
          return;
        }
        ctx.ui.notify(
          "/auto-rename-force takes no arguments. Use /auto-rename help for usage.",
          "error",
        );
        return;
      }
      void runAutoRename({
        ctx,
        setSessionName: (name) => pi.setSessionName(name),
        getThinkingLevel: () => pi.getThinkingLevel(),
        abortSlot,
        overwrite: true,
      });
    },
  });

  pi.registerCommand("auto-rename-cancel", {
    description: "Abort in-flight /auto-rename title generation",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed) {
        if (isHelpToken(trimmed)) {
          ctx.ui.notify(AUTO_RENAME_USAGE, "info");
          return;
        }
        ctx.ui.notify(
          "/auto-rename-cancel takes no arguments. Use /auto-rename help for usage.",
          "error",
        );
        return;
      }
      notifyAutoRenameCancel(ctx, abortSlot);
    },
  });
};

export default autoRename;
