import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, NestedToolCalls } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionCommandContext,
  ExtensionFactory,
  SessionEntry,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  estimateTokens,
  getAgentDir,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
// Prefer the host collector when exported; the fork omits it from the public
// package surface, so the local collector preserves transcript annotations.
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { collectCacheMisses as collectPortableCacheMisses } from "./cache-miss.js";
import {
  DEFAULT_TRANSCRIPT_FOLD_THRESHOLD,
  loadTranscriptConfig,
  writeTranscriptConfig,
} from "./config.js";
import { resolveTranscriptEditor, transcriptEditorOptions } from "./editor.js";
import { createTranscriptConfigOverlay } from "./config-overlay.js";
import type { Component, TUI } from "@earendil-works/pi-tui";

// ─── Cache-miss types (structural copies of upstream's unexported shapes) ─────
//
// Upstream defines these in `./core/cache-stats`, which the package `exports`
// map does not expose, so they cannot be imported. Only the members this
// extension reads are declared.

/** A counted cache miss on a single assistant message. */
interface CacheMiss {
  /** Prompt tokens that were in the previous turn's prompt but not cache-read. */
  missedTokens: number;
  /** Extra dollars paid vs. a full cache hit; 0 when pricing is unknown. */
  missedCost: number;
  /** Milliseconds since the previous request (which last refreshed the cache). */
  idleMs: number;
  /** True when the model changed relative to the previous request. */
  modelChanged: boolean;
}

/** Minimal pricing lookup, satisfied by ModelRuntime. Cost is $/million tokens. */
interface ModelPriceSource {
  getModel(provider: string, modelId: string): { cost: { cacheRead: number } } | undefined;
}

/**
 * All counted cache misses across a session, keyed by the assistant message
 * that paid for them. The fallback uses the same session entry and pricing
 * contract when the host does not export its own collector.
 */
const collectCacheMisses =
  (
    piCodingAgent as {
      collectCacheMisses?: (
        entries: SessionEntry[],
        models: ModelPriceSource,
      ) => Map<AssistantMessage, CacheMiss>;
    }
  ).collectCacheMisses ?? collectPortableCacheMisses;

// ─── Session content types (subset of SDK AgentMessage we consume) ────────────
// We read only the fields we need from getBranch() entries. The SDK's
// AgentMessage is a union; narrowing by `role` and content `type` here keeps
// this extension decoupled from the full type surface.

interface TextBlock {
  type: "text";
  text?: string;
}
interface ThinkingBlock {
  type: "thinking";
  thinking?: string;
  redacted?: boolean;
}
interface ToolCallBlock {
  type: "toolCall";
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  argumentsBytes?: number;
}
type AssistantBlock = TextBlock | ThinkingBlock | ToolCallBlock | { type: string };

// ─── View targets ─────────────────────────────────────────────────────────────

/** Canonical target ids plus the human title rendered above the content. */
const TARGETS = [
  { id: "context", title: "LLM Context", label: "Context (as the LLM sees it)" },
  { id: "chatlog", title: "Chat Export", label: "Chatlog" },
  { id: "growth", title: "Context Growth", label: "Context growth" },
  { id: "thinking", title: "Thinking Export", label: "Thinking" },
  { id: "latest-agent", title: "Latest Agent Reply", label: "Latest agent reply" },
  { id: "latest-user", title: "Latest User Message", label: "Latest user message" },
  {
    id: "raw",
    title: "Raw Session JSONL",
    label: "Raw session JSONL file (read-only)",
  },
  {
    id: "raw-edit",
    title: "Editable Session JSONL",
    label: "Raw session JSONL file (editable)",
  },
] as const;

type TargetId = (typeof TARGETS)[number]["id"];

/** Targets rendered from branch entries. The raw targets open the session file itself. */
type ViewTargetId = Exclude<TargetId, "raw" | "raw-edit">;

function normalizeTarget(raw: string): TargetId | undefined {
  const value = raw.trim().toLowerCase();
  switch (value) {
    case "chatlog":
      return "chatlog";
    case "growth":
      return "growth";
    case "context":
      return "context";
    case "thinking":
      return "thinking";
    case "latest-agent":
      return "latest-agent";
    case "latest-user":
      return "latest-user";
    case "raw":
    case "jsonl":
      return "raw";
    case "raw-edit":
      return "raw-edit";
    default:
      return undefined;
  }
}

// ─── Transcript statistics ────────────────────────────────────────────────────

interface TranscriptStats {
  totalToolCalls: number;
  nestedCallsComplete: boolean;
  toolCalls: ReadonlyMap<string, number>;
  skills: ReadonlyMap<string, number>;
  sessionTurns: number;
  messageCount: number;
  durationMs: number | undefined;
  resultCounts: { success: number; errors: number; pending: number };
}

/** Count model-issued and recorded nested tool calls, including skill reads. */
function collectTranscriptStats(entries: SessionEntry[]): TranscriptStats {
  const toolCalls = new Map<string, number>();
  const skills = new Map<string, number>();
  const resultById = new Map<string, { isError: boolean; nestedCalls?: NestedToolCalls }>();
  let totalToolCalls = 0;
  let nestedCallsComplete = true;
  let sessionTurns = 0;
  let messageCount = 0;
  let firstAt: number | undefined;
  let lastAt: number | undefined;

  for (const entry of entries) {
    const entryAt = Date.parse(entry.timestamp);
    if (!Number.isNaN(entryAt)) {
      firstAt = firstAt === undefined ? entryAt : Math.min(firstAt, entryAt);
      lastAt = lastAt === undefined ? entryAt : Math.max(lastAt, entryAt);
    }
    if (entry.type !== "message") continue;
    messageCount += 1;
    const message = messageOf(entry);
    if (message?.role === "user" && blockText(message.content).trim()) sessionTurns += 1;
    if (message?.role === "toolResult" && message.toolCallId) {
      resultById.set(message.toolCallId, {
        isError: Boolean(message.isError),
        nestedCalls: message.nestedCalls,
      });
    }
  }

  const resultCounts = { success: 0, errors: 0, pending: 0 };
  const recordCall = (
    call: Pick<ToolCallBlock, "name" | "arguments">,
    status: keyof typeof resultCounts,
  ): void => {
    const toolName = call.name ?? "(unknown)";
    toolCalls.set(toolName, (toolCalls.get(toolName) ?? 0) + 1);
    totalToolCalls += 1;
    resultCounts[status] += 1;

    if (toolName !== "read") return;
    const rawPath = call.arguments?.file_path ?? call.arguments?.path;
    if (typeof rawPath !== "string" || path.basename(rawPath) !== "SKILL.md") return;
    const skillName = path.basename(path.dirname(rawPath)) || "SKILL.md";
    skills.set(skillName, (skills.get(skillName) ?? 0) + 1);
  };

  for (const entry of entries) {
    const message = messageOf(entry);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content as AssistantBlock[]) {
      if (block.type !== "toolCall") continue;
      const call = block as ToolCallBlock;
      const result = call.id === undefined ? undefined : resultById.get(call.id);
      let resultStatus: keyof typeof resultCounts = "pending";
      if (result) resultStatus = result.isError ? "errors" : "success";
      recordCall(call, resultStatus);

      const nested = result?.nestedCalls;
      if (!nested) continue;
      if (!nested.complete) nestedCallsComplete = false;
      for (const nestedCall of nested.calls) {
        let nestedStatus: keyof typeof resultCounts = "pending";
        if (nestedCall.status === "ok") nestedStatus = "success";
        else if (nestedCall.status === "error") nestedStatus = "errors";
        recordCall(nestedCall, nestedStatus);
      }
    }
  }

  return {
    totalToolCalls,
    nestedCallsComplete,
    toolCalls,
    skills,
    sessionTurns,
    messageCount,
    durationMs: firstAt !== undefined && lastAt !== undefined ? lastAt - firstAt : undefined,
    resultCounts,
  };
}

/**
 * Itemized stats value (Tools/Skills): `summary: name ×N · …`, sorted by count
 * desc then name, or `summary: none`. Names stay in code spans so legacy
 * markdown syntax does not read `a_b_c` as italics.
 */
function statItemsValue(summary: string, items: ReadonlyMap<string, number>): string {
  const sorted = [...items.entries()].sort(
    ([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB),
  );
  const list = sorted.map(([name, count]) => `\`${name}\` ×${count}`).join(" · ");
  return `${summary}: ${list || "none"}`;
}

/**
 * Stats header shown before the selected transcript content. Unboxed on
 * purpose: a right border padded to the longest line (usually the session file
 * path) overflows narrow windows and wraps every row in two.
 */
function renderTranscriptStats(
  stats: TranscriptStats,
  sessionFile: string | null | undefined,
): string {
  const row = (label: string, value: string) => `   ${label.padEnd(7)}${value}`;
  const { success, errors, pending } = stats.resultCounts;
  const skillReads = [...stats.skills.values()].reduce((total, count) => total + count, 0);
  return [
    `📊 Session · ${stats.sessionTurns} turn${stats.sessionTurns === 1 ? "" : "s"} · ${stats.messageCount} message${stats.messageCount === 1 ? "" : "s"} · ${stats.durationMs === undefined ? "duration n/a" : fmtDuration(stats.durationMs)}`,
    row("File", sessionFile ?? "In-memory"),
    row("Result", `${success} success · ${errors} errors · ${pending} pending`),
    row(
      "Tools",
      statItemsValue(
        `${stats.totalToolCalls} ${stats.nestedCallsComplete ? "total" : "recorded (incomplete)"}`,
        stats.toolCalls,
      ),
    ),
    row("Skills", statItemsValue(`${skillReads} reads`, stats.skills)),
  ].join("\n");
}

// ─── Output assembly ───────────────────────────────────────────────────────

/**
 * Markdown output: `# <title>` followed by blank-line-separated sections.
 * ANSI escape sequences are stripped — session entries may carry terminal-
 * styled text, which renders as raw bytes in an editor — and so is trailing
 * whitespace on every line.
 */
export function formatViewText(title: string, body: string[]): string {
  return [`# ${title}`, ...body]
    .join("\n\n")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/[ \t]+$/gm, "");
}

// ─── Content reconstruction from the session branch ───────────────────────────

/** Narrow a branch entry to its message when it is a normal chat message. */
function messageOf(entry: SessionEntry):
  | {
      role: string;
      content: unknown;
      toolCallId?: string;
      isError?: boolean;
      nestedCalls?: NestedToolCalls;
    }
  | undefined {
  if (entry.type !== "message") return undefined;
  return entry.message as unknown as { role: string; content: unknown };
}

/**
 * Flatten a message's content (string or block array) to plain text.
 * Image blocks render as a `📷 [image]` placeholder.
 */
function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const b = block as { type: string; text?: string };
      if (b.type === "image") return "📷 [image]";
      return b.text !== undefined ? b.text : "";
    })
    .filter((text) => text.trim())
    .join("\n");
}

/** Elapsed time as `3.2s` (<10s), `42s` (<60s), `2m 5s` (<1h), or `17h 7m`. */
function fmtDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    return `${m}m ${Math.round(s - m * 60)}s`;
  }
  const h = Math.floor(s / 3600);
  return `${h}h ${Math.floor((s - h * 3600) / 60)}m`;
}

/** Entry timestamp as local `YYYY-MM-DD HH:mm:ss`; raw value if unparsable. */
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Thinking block text with the redacted placeholder applied. */
function thinkingText(block: ThinkingBlock): string {
  return block.redacted ? "[Reasoning redacted]" : (block.thinking ?? "");
}

/**
 * All thinking blocks across every assistant message, in order. Each block is
 * labeled with its round (1-based count of non-empty user messages so far) so
 * long exports stay navigable; blocks before any user message are unlabeled.
 */
function collectThinking(entries: SessionEntry[], turnOffset = 0): string[] {
  const out: string[] = [];
  let turn = turnOffset;
  for (const entry of entries) {
    const msg = messageOf(entry);
    if (msg?.role === "user" && blockText(msg.content).trim()) turn += 1;
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content as AssistantBlock[]) {
      if (block.type !== "thinking") continue;
      const text = thinkingText(block as ThinkingBlock);
      const label = turn > 0 ? `**Turn ${turn}**\n\n` : "";
      if (text.trim()) out.push(`---\n\n${label}${text.trim()}`);
    }
  }
  return out;
}

/** Last assistant text reply (thinking/tool-only turns are skipped). */
function latestAgentReply(entries: SessionEntry[]): string | undefined {
  for (const entry of entries.toReversed()) {
    const msg = messageOf(entry);
    if (msg?.role !== "assistant") continue;
    const text = blockText(msg.content);
    if (text.trim()) return text;
  }
  return undefined;
}

/** Last user message text. */
function latestUserMessage(entries: SessionEntry[]): string | undefined {
  for (const entry of entries.toReversed()) {
    const msg = messageOf(entry);
    if (msg?.role !== "user") continue;
    const text = blockText(msg.content);
    if (text.trim()) return text;
  }
  return undefined;
}

/** Tool result output is capped at this many lines; the rest is summarized. */
const TOOL_RESULT_MAX_LINES = 20;

/** Shortest backtick fence that safely wraps `text` (which may contain fences). */
function fenceFor(text: string): string {
  const runs = text.match(/`{3,}/g);
  return "`".repeat(runs ? Math.max(3, ...runs.map((r) => r.length)) + 1 : 3);
}

// ─── Skill reads: a successful read of SKILL.md renders as a skill card ─────

interface SkillReadInfo {
  name: string;
  description: string;
  /** Content after the closing frontmatter fence, trimmed. */
  body: string;
  /** Path argument exactly as passed to the read tool. */
  path: string;
}

/** Strip one pair of matching surrounding quotes, if present. */
function unquote(value: string): string {
  const q = value[0];
  return (q === '"' || q === "'") && value.endsWith(q) && value.length >= 2
    ? value.slice(1, -1)
    : value;
}

/**
 * Recognize a successful `read` of a `SKILL.md` whose result opens with a
 * `---` frontmatter block, and parse it into card fields. For anything else,
 * including other tools, other paths, error or missing results, and
 * unterminated frontmatter, returns undefined so the caller keeps the
 * generic tool rendering.
 */
function skillReadInfo(
  call: ToolCallBlock,
  result: { status: string; text: string } | undefined,
): SkillReadInfo | undefined {
  if (call.name !== "read" || !result || result.status !== "success") return undefined;
  const rawPath = call.arguments?.file_path ?? call.arguments?.path;
  if (typeof rawPath !== "string" || path.basename(rawPath) !== "SKILL.md") return undefined;
  const lines = result.text.split("\n");
  if (lines[0]?.trim() !== "---") return undefined;
  // Line-oriented frontmatter parse: `name:`/`description:` values, with
  // indented continuation lines folded into one space-joined value.
  let name = "";
  let description = "";
  let key: "name" | "description" | undefined;
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "---") {
      close = i;
      break;
    }
    const m = line.match(/^([\w-]+):\s*(.*)$/);
    if (m) {
      key = m[1] === "name" || m[1] === "description" ? m[1] : undefined;
      const value = m[2]!.trim();
      if (key === "name") name = value;
      else if (key === "description") description = value;
    } else if (key && /^\s+\S/.test(line)) {
      const value = ` ${line.trim()}`;
      if (key === "name") name += value;
      else description += value;
    }
  }
  if (close < 0) return undefined;
  const dir = path.basename(path.dirname(rawPath));
  return {
    name: unquote(name) || (dir && dir !== "." ? dir : "SKILL.md"),
    description: unquote(description),
    body: lines
      .slice(close + 1)
      .join("\n")
      .trim(),
    path: rawPath,
  };
}

/**
 * Skill card section: name heading, path line, description paragraph, and
 * the frontmatter-stripped body rendered as markdown. The body keeps the
 * generic head-side tool-output cap; `fullToolOutput` uncaps it.
 */
function renderSkillCard(skill: SkillReadInfo, fullToolOutput: boolean | undefined): string {
  const description = skill.description ? `${skill.description}\n\n` : "";
  let body = "";
  if (skill.body) {
    const lines = skill.body.split("\n");
    const cap = fullToolOutput ? Infinity : TOOL_RESULT_MAX_LINES;
    const kept = lines.slice(0, cap).join("\n");
    const more = lines.length - cap;
    body = more > 0 ? `${kept}\n\n_… +${more} more lines_` : kept;
  }
  return `### 📘 Skill: ${skill.name} — ✅ success\n\n_${skill.path}_\n\n${description}${body}`;
}

/** Tokens as a compact k-suffixed figure: 8432 → "8.4k", 200000 → "200k". */
function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}k`;
}

/**
 * Ten-cell bar for a context share, readable without parsing the percentage
 * beside it. Clamped at both ends. A turn kept across a compaction boundary
 * can report more tokens than the window holds.
 */
function contextBar(share: number): string {
  const cells = 10;
  const filled = Math.max(0, Math.min(cells, Math.round(share * cells)));
  return "█".repeat(filled) + "░".repeat(cells - filled);
}

/** Resolves a model's context window in tokens; undefined when unknown. */
type ContextWindowLookup = (provider: string, modelId: string) => number | undefined;

/** Model attributes the transcript reads: context window and cache-read price. */
interface TranscriptModel {
  contextWindow: number;
  cost: { cacheRead: number };
}

/** Registry surface the transcript needs: exact lookup plus a full listing. */
export interface TranscriptModelRegistry {
  find(provider: string, modelId: string): TranscriptModel | undefined;
  getAll(): readonly (TranscriptModel & { provider: string; id: string })[];
}

/**
 * Model lookup for archived assistant messages, which record the id the
 * provider echoed in its response (`output.model = event.message.model` in
 * pi-ai), not the configured `model.id`. Proxies commonly echo a different
 * case, so an exact miss retries case-insensitively before giving up; without
 * it the turn loses its context bar and cache pricing.
 */
export function resolveModel(
  registry: TranscriptModelRegistry,
  provider: string,
  modelId: string,
): TranscriptModel | undefined {
  const exact = registry.find(provider, modelId);
  if (exact) return exact;
  const lower = modelId.toLowerCase();
  return registry.getAll().find((m) => m.provider === provider && m.id.toLowerCase() === lower);
}

/**
 * Upstream `estimateTextTokens` (chars/4). Reimplemented because pi-ai keeps it
 * behind `./utils/estimate`, which its package `exports` map does not expose.
 */
function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Prompt-side context that precedes the messages on every request. */
export interface ContextPrefix {
  /** Fully assembled system prompt, as sent to the model. */
  systemPrompt: string;
  /** Tool definitions serialized into the request, already filtered to active tools. */
  tools: ToolInfo[];
}

export interface ContextSizeEstimate {
  total: number;
  systemPrompt: number;
  tools: number;
  messages: number;
  messageCount: number;
}

/**
 * Estimated size of the effective LLM context: system prompt + tool schemas +
 * every message the entries expand to.
 *
 * Deliberately never seeded from assistant `usage`. Messages kept across a
 * compaction boundary still carry their pre-compaction usage, which reports the
 * old (larger) context and would inflate the total — the same trap upstream
 * guards against in `AgentSession.getContextUsage`. Pure chars/4 throughout, so
 * the result is an estimate and must be labeled as one.
 */
export function estimateContextSize(
  entries: SessionEntry[],
  prefix: ContextPrefix,
): ContextSizeEstimate {
  // Upstream expansion: compaction and branch_summary entries become summary
  // messages here, so their text is counted instead of silently dropped.
  const messages = entries.flatMap(sessionEntryToContextMessages);
  let messageTokens = 0;
  for (const message of messages) messageTokens += estimateTokens(message);
  const systemPromptTokens = estimateTextTokens(prefix.systemPrompt);
  const toolTokens = prefix.tools.length ? estimateTextTokens(JSON.stringify(prefix.tools)) : 0;
  return {
    total: systemPromptTokens + toolTokens + messageTokens,
    systemPrompt: systemPromptTokens,
    tools: toolTokens,
    messages: messageTokens,
    messageCount: messages.length,
  };
}

/**
 * Summary line for the context view. Always reflects the whole effective
 * context, never the `lastTurns` display slice — the model sees all of it.
 */
function contextSizeLine(estimate: ContextSizeEstimate, contextWindow: number | undefined): string {
  const share = contextWindow
    ? `~${fmtTokens(estimate.total)}/${fmtTokens(contextWindow)} ${contextBar(estimate.total / contextWindow)} (${((estimate.total / contextWindow) * 100).toFixed(1)}%)`
    : `~${fmtTokens(estimate.total)}`;
  const parts = [
    `${fmtTokens(estimate.systemPrompt)} system`,
    `${fmtTokens(estimate.tools)} tools`,
    `${fmtTokens(estimate.messages)} across ${estimate.messageCount} message${estimate.messageCount === 1 ? "" : "s"}`,
  ];
  return `_${share} estimated — ${parts.join(" + ")}_`;
}

// ─── Context growth view ────────────────────────────────────────────────────

/** One assistant turn's observed context size for the growth view. */
interface GrowthPoint {
  /** Round number of the user message this reply answers (0 before any). */
  turn: number;
  /** Context size reported by the request's usage, in tokens. */
  tokens: number;
  /** Delta vs the previous assistant turn; null for the first point. */
  delta: number | null;
  /** The producing model's context window; undefined when unknown. */
  contextWindow?: number;
  /** The producing message, for cache-miss annotation. */
  message: AssistantMessage;
  /** A compaction entry sits between this and the previous point. */
  afterCompaction: boolean;
}

interface GrowthOptions {
  contextWindowFor?: ContextWindowLookup;
}

/**
 * Per-assistant-turn context sizes read from request usage, in branch order.
 * Mirrors collectChatlog's ctxTokens rule (usage.totalTokens, falling back to
 * the component sum) so the two views never disagree; turns without usage
 * (aborted requests, legacy sessions) are skipped rather than shown as zero.
 */
function collectContextGrowth(entries: SessionEntry[], options: GrowthOptions = {}): GrowthPoint[] {
  const { contextWindowFor } = options;
  const points: GrowthPoint[] = [];
  // Round counter matches collectChatlog so chart rows and chatlog sections
  // reference the same turns.
  let turn = 0;
  let afterCompaction = false;
  for (const entry of entries) {
    if (entry.type === "compaction") {
      afterCompaction = true;
      continue;
    }
    const msg = messageOf(entry);
    if (!msg) continue;
    if (msg.role === "user") {
      if (blockText(msg.content).trim()) turn += 1;
      continue;
    }
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const detailed = msg as {
      provider?: string;
      model?: string;
      usage?: {
        totalTokens?: number;
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
      };
    };
    const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = detailed.usage ?? {};
    const tokens = detailed.usage?.totalTokens || input + output + cacheRead + cacheWrite;
    if (tokens <= 0) continue;
    const prev = points[points.length - 1];
    points.push({
      turn,
      tokens,
      delta: prev ? tokens - prev.tokens : null,
      contextWindow:
        detailed.provider && detailed.model
          ? contextWindowFor?.(detailed.provider, detailed.model)
          : undefined,
      message: msg as unknown as AssistantMessage,
      afterCompaction,
    });
    afterCompaction = false;
  }
  return points;
}

/** Sparkline levels, bottom-up. */
const SPARK_LEVELS = "▁▂▃▄▅▆▇█";

/**
 * Context sizes as a stacked Unicode sparkline (top row first). Rows multiply
 * the 8 block levels, so 3 rows span 24 amplitude steps. Long sessions are
 * thinned to at most `width` buckets, keeping each bucket's max: spikes
 * explain growth better than dips.
 */
function growthSparkline(values: number[], width = 40, rows = 3): string[] {
  let vals = values;
  if (vals.length > width) {
    const step = vals.length / width;
    vals = Array.from({ length: width }, (_, i) =>
      Math.max(...values.slice(Math.floor(i * step), Math.floor((i + 1) * step))),
    );
  }
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min;
  const levels = SPARK_LEVELS.length * rows;
  const pos = vals.map((v) => (span === 0 ? (levels - 1) / 2 : ((v - min) / span) * (levels - 1)));
  return Array.from({ length: rows }, (_, d) =>
    pos
      .map((t) => {
        // Rows above the point's position are blank, rows below are full.
        const overflow = t - (rows - 1 - d) * SPARK_LEVELS.length;
        if (overflow < 0) return " ";
        return SPARK_LEVELS[Math.min(SPARK_LEVELS.length - 1, Math.floor(overflow))];
      })
      .join(""),
  );
}

/** Signed compact token figure: 2200 → "+2.2k", -52400 → "-52.4k", 0 → "+0". */
function fmtSignedTokens(n: number): string {
  return `${n < 0 ? "-" : "+"}${fmtTokens(Math.abs(n))}`;
}

/** Signed one-decimal percentage: 3.85 → "+3.9%", -40.4 → "-40.4%". */
function fmtSignedPct(n: number): string {
  return `${n < 0 ? "-" : "+"}${Math.abs(n).toFixed(1)}%`;
}

/**
 * The growth chart: a summary header, a sparkline of per-turn context sizes,
 * and a per-turn table inside a fence so columns align in every editor. Bars
 * share one denominator — the latest model's context window, or the session
 * peak when unknown — so row heights stay comparable across model switches.
 */
function renderGrowthChart(
  points: GrowthPoint[],
  cacheMisses: Map<AssistantMessage, CacheMiss> | undefined,
): string[] {
  const tokens = points.map((p) => p.tokens);
  const peak = Math.max(...tokens);
  const window = points[points.length - 1]?.contextWindow;
  const denominator = window ?? peak;
  const head = [
    `${points.length} turns`,
    window ? `window ${fmtTokens(window)}` : "peak-scaled",
    `peak ${fmtTokens(peak)}${window ? ` (${((peak / window) * 100).toFixed(1)}%)` : ""}`,
  ].join(" · ");

  const rows = points.map((p, i) => {
    const miss = cacheMisses?.get(p.message);
    const notes = [
      p.afterCompaction ? "<- compaction" : undefined,
      miss && cacheMissNotice(miss) ? "(!) cache miss" : undefined,
    ].filter((note): note is string => note !== undefined);
    // Growth rate = delta relative to the previous turn's context. Every
    // point's tokens are > 0, so the denominator is safe.
    const prevTokens = i > 0 ? points[i - 1]!.tokens : undefined;
    // A turn label repeats on every tool-loop step; printing it only on the
    // turn's first row makes each round read as one visual group.
    const sameTurn = i > 0 && points[i - 1]!.turn === p.turn;
    const cells = [
      sameTurn ? "    " : `#${String(p.turn).padStart(3)}`,
      fmtTokens(p.tokens).padStart(7),
      `${((p.tokens / denominator) * 100).toFixed(1)}%`.padStart(6),
      contextBar(p.tokens / denominator),
      p.delta === null ? "" : fmtSignedTokens(p.delta).padStart(7),
      prevTokens === undefined ? "" : fmtSignedPct((p.delta! / prevTokens) * 100).padStart(6),
    ];
    return `${cells.join("  ")}${notes.length ? `  ${notes.join(" · ")}` : ""}`;
  });

  const minLabel = fmtTokens(Math.min(...tokens));
  const maxLabel = fmtTokens(peak);
  const sparkRows = growthSparkline(tokens);
  const labelWidth = Math.max(minLabel.length, maxLabel.length);
  const table = [
    `${maxLabel.padStart(labelWidth)} ${sparkRows[0]}`,
    ...sparkRows.slice(1, -1).map((row) => `${" ".repeat(labelWidth)} ${row}`),
    `${minLabel.padStart(labelWidth)} ${sparkRows[sparkRows.length - 1]}`,
    "",
    // Same widths and joiner as the row cells, so the header stays aligned.
    [
      "turn".padEnd(4),
      "ctx".padStart(7),
      "%win".padStart(6),
      "bar".padEnd(10),
      "delta".padStart(7),
      "%delta".padStart(6),
    ].join("  "),
    ...rows,
  ].join("\n");
  const f = fenceFor(table);
  return [`_${head}_`, `${f}\n${table}\n${f}`];
}

/** Context window of the model that produced the latest assistant reply. */
function currentContextWindow(
  entries: SessionEntry[],
  contextWindowFor: ContextWindowLookup | undefined,
): number | undefined {
  if (!contextWindowFor) return undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type !== "message") continue;
    const message = entry.message as AssistantMessage;
    if (message.role !== "assistant" || !message.provider || !message.model) continue;
    return contextWindowFor(message.provider, message.model);
  }
  return undefined;
}

/**
 * One-line warning for a counted cache miss, or undefined when it is noise:
 * below 20k missed tokens and $0.10 excess cost nothing is shown. The label
 * attributes the miss to a model switch or a cache-TTL idle gap when it can.
 */
function cacheMissNotice(miss: CacheMiss): string | undefined {
  if (miss.missedTokens < 20_000 && miss.missedCost < 0.1) return undefined;
  const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
  let label = "Cache miss";
  if (miss.modelChanged) label = "Cache miss after model switch";
  else if (miss.idleMs >= CACHE_TTL_MS)
    label = `Cache miss after ${Math.round(miss.idleMs / 60_000)}m idle`;
  return `${label}: ${fmtTokens(miss.missedTokens)} tokens re-billed${cost}`;
}

/**
 * Prompt-cache TTL: idle gaps longer than this attribute a miss to the gap.
 * Upstream keeps this behind an unexported module path (see the import note
 * above), so the value is repeated here; Anthropic's default cache TTL is five
 * minutes and a mismatch only mislabels the idle cause, never hides a miss.
 */
const CACHE_TTL_MS = 5 * 60 * 1000;

interface ToolResultInfo {
  status: "success" | "error" | "unfinished";
  text: string;
  durationMs?: number;
  nestedCalls?: NestedToolCalls;
}

/**
 * A tool's arguments as the reader wants them: a one-line summary for the
 * heading plus input fences. Every input fence carries a language tag, which
 * the editor scripts use to tell input folds from (untagged) output folds.
 */
interface ToolArgsView {
  summary?: string;
  blocks: Array<{ lang: string; text: string }>;
}

/** Heading-safe single line, capped so the badge row stays one screen row. */
function oneLine(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Fence language for a file path's extension; `text` when there is none. */
function langForPath(filePath: string): string {
  return path.extname(filePath).slice(1).replace(/\W/g, "") || "text";
}

/**
 * Built-in tools whose arguments carry code or file content render that
 * content verbatim, since JSON escaping folds a multi-line script onto one
 * line. Fields the special case does not consume, and every other tool, fall
 * back to pretty-printed JSON.
 */
function toolArgsView(name: string | undefined, args: Record<string, unknown>): ToolArgsView {
  const rest: Record<string, unknown> = { ...args };
  const take = (key: string): string | undefined => {
    const value = rest[key];
    if (typeof value !== "string") return undefined;
    delete rest[key];
    return value;
  };
  const blocks: ToolArgsView["blocks"] = [];
  let summary: string | undefined;
  if (name === "bash") {
    const command = take("command");
    const description = take("description");
    if (command !== undefined) blocks.push({ lang: "bash", text: command });
    if (description) summary = oneLine(description);
  } else if (name === "codemode") {
    const code = take("code");
    if (code !== undefined) blocks.push({ lang: "js", text: code });
  } else if (name === "read" || name === "write" || name === "edit") {
    const filePath = take("path") ?? take("file_path");
    if (filePath !== undefined) summary = oneLine(filePath, 120);
    const lang = langForPath(filePath ?? "");
    if (name === "write") {
      const content = take("content");
      if (content !== undefined) blocks.push({ lang, text: content });
    }
    if (name === "edit" && Array.isArray(rest.edits) && rest.edits.every(isTextEdit)) {
      const edits = rest.edits;
      delete rest.edits;
      const diff = edits.map((edit) => [
        ...edit.oldText.split("\n").map((line) => `-${line}`),
        ...edit.newText.split("\n").map((line) => `+${line}`),
      ]);
      blocks.push({ lang: "diff", text: diff.map((hunk) => hunk.join("\n")).join("\n@@\n") });
    }
  }
  if (Object.keys(rest).length) {
    blocks.push({ lang: "json", text: JSON.stringify(rest, null, 2) });
  }
  return { summary, blocks };
}

function isTextEdit(value: unknown): value is { oldText: string; newText: string } {
  const edit = value as { oldText?: unknown; newText?: unknown } | null;
  return typeof edit?.oldText === "string" && typeof edit.newText === "string";
}

/**
 * Expand tool-output lines that are whole JSON objects carrying multi-line
 * strings (codemode's `{"output":"…\\n…"}` records): scalar fields join on one
 * line, and each multi-line string prints verbatim under a `── key ──` rule.
 * Nested objects flatten to dotted keys. Other lines pass through unchanged.
 */
function expandJsonLines(text: string): string {
  if (!text.includes("{")) return text;
  return text
    .split("\n")
    .flatMap((line) => expandJsonLine(line) ?? [line])
    .join("\n");
}

function expandJsonLine(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}") || !trimmed.includes("\\n")) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const scalars: string[] = [];
  const blocks: string[] = [];
  const walk = (node: unknown, key: string): void => {
    if (typeof node === "string" && node.includes("\n")) {
      blocks.push(`── ${key || "value"} ──`, node.replace(/\n+$/, ""));
    } else if (node !== null && typeof node === "object" && !Array.isArray(node)) {
      for (const [child, childValue] of Object.entries(node)) {
        walk(childValue, key ? `${key}.${child}` : child);
      }
    } else {
      scalars.push(`${key}: ${typeof node === "string" ? node : JSON.stringify(node)}`);
    }
  };
  walk(value, "");
  if (!blocks.length) return undefined;
  return [...(scalars.length ? [scalars.join(" · ")] : []), ...blocks];
}

function renderToolCall(
  call: ToolCallBlock,
  result: ToolResultInfo | undefined,
  fullToolOutput: boolean | undefined,
  parentToolName?: string,
): string {
  const skill = skillReadInfo(call, result);
  if (skill) return renderSkillCard(skill, fullToolOutput);

  let status = "⏳ no result";
  if (result?.status === "success") status = "✅ success";
  else if (result?.status === "error") status = "❌ error";
  else if (result?.status === "unfinished") status = "⏳ unfinished";
  if (parentToolName) status += ` · via ${parentToolName}`;
  if (result?.durationMs !== undefined) status += ` · ${fmtDuration(result.durationMs)}`;

  const args = toolArgsView(call.name, call.arguments ?? {});
  if (args.summary) status += ` · ${args.summary}`;
  const argsBlock = args.blocks
    .map(({ lang, text }) => {
      const f = fenceFor(text);
      return `\n\n${f}${lang}\n${text}\n${f}`;
    })
    .join("");

  const resultText = expandJsonLines(result?.text.trim() ?? "");
  let body = "";
  if (resultText) {
    const lines = resultText.split("\n");
    const isError = result?.status === "error";
    // Failed output keeps the tail, where stack traces and error summaries live.
    const cap = fullToolOutput ? Infinity : TOOL_RESULT_MAX_LINES;
    const kept = (isError ? lines.slice(-cap) : lines.slice(0, cap)).join("\n");
    const f = fenceFor(kept);
    const more = lines.length - cap;
    const block = `${f}\n${kept}\n${f}`;
    if (more <= 0) body = `\n\n${block}`;
    else if (isError) body = `\n\n_… +${more} earlier lines_\n\n${block}`;
    else body = `\n\n${block}\n\n_… +${more} more lines_`;
  }
  const omitted =
    call.argumentsBytes === undefined
      ? ""
      : `\n\n_Arguments omitted: ${call.argumentsBytes} bytes._`;
  return `### 🔧 Tool: ${call.name ?? "(unknown)"} — ${status}${argsBlock}${body}${omitted}`;
}

interface ChatlogOptions {
  includeNestedCalls?: boolean;
  turnOffset?: number;
  contextWindowFor?: ContextWindowLookup;
  cacheMisses?: Map<AssistantMessage, CacheMiss>;
  /** Render complete tool results instead of the 20-line cap. */
  fullToolOutput?: boolean;
}

function collectChatlog(entries: SessionEntry[], options: ChatlogOptions = {}): string[] {
  const { turnOffset = 0, contextWindowFor, cacheMisses, fullToolOutput } = options;
  const resultById = new Map<string, ToolResultInfo>();
  // Labels for context-edit targets: the edit section names what was changed,
  // using the target's role and original content so the raw chatlog stays
  // self-describing even when the target entry itself is outside the slice.
  const editTargetLabelById = new Map<string, string>();
  for (const entry of entries) {
    const msg = messageOf(entry);
    if (msg?.role === "toolResult" && msg.toolCallId) {
      resultById.set(msg.toolCallId, {
        status: msg.isError ? "error" : "success",
        text: blockText(msg.content),
        nestedCalls: msg.nestedCalls,
      });
    }
    if (entry.type === "message" && msg) {
      const snippet = blockText(msg.content).trim().replace(/\s+/g, " ").slice(0, 60);
      editTargetLabelById.set(entry.id, snippet ? `${msg.role} · "${snippet}"` : msg.role);
    } else if (entry.type === "custom_message") {
      const snippet = blockText(entry.content).trim().replace(/\s+/g, " ").slice(0, 60);
      editTargetLabelById.set(
        entry.id,
        snippet ? `custom:${entry.customType} · "${snippet}"` : `custom:${entry.customType}`,
      );
    } else if (entry.type !== "context_edit") {
      editTargetLabelById.set(entry.id, entry.type);
    }
  }

  const sections: string[] = [];
  // Round counter: each non-empty user message starts a new round; assistant
  // sections carry the round of the user message they answer.
  let turn = turnOffset;
  // Previous assistant turn's context size, for the context-growth delta.
  let prevContext: number | undefined;
  // Previous message entry's epoch ms, for the assistant elapsed-time display.
  let prevMsgAt: number | undefined;
  for (const entry of entries) {
    // One-line timeline events: model / thinking level switches explain why
    // the conversation's behavior changed mid-session.
    if (entry.type === "model_change") {
      sections.push(`---\n\n_🔄 model → ${entry.provider}/${entry.modelId}_`);
      continue;
    }
    if (entry.type === "thinking_level_change") {
      sections.push(`---\n\n_🔄 thinking → ${entry.thinkingLevel}_`);
      continue;
    }
    // Compaction replaces all prior context with its summary; branch summaries
    // stand in for another branch. Both are LLM-visible, so the chatlog must
    // show them or the transcript reads as if context appeared from nowhere.
    if (entry.type === "compaction") {
      const tokens = entry.tokensBefore.toLocaleString("en-US");
      sections.push(
        `---\n\n## 📦 Compaction · ${tokens} tokens before\n\n_${formatTime(entry.timestamp)}_\n\n${entry.summary.trim()}`,
      );
      continue;
    }
    if (entry.type === "branch_summary") {
      sections.push(`---\n\n## 🌿 Branch Summary\n\n${entry.summary.trim()}`);
      continue;
    }
    // Context edits change what the model sees without rewriting history.
    // Like compaction and injected messages they are LLM-visible, so the
    // chatlog must show them or replaced/omitted turns read as current.
    if (entry.type === "context_edit") {
      const label = editTargetLabelById.get(entry.targetId) ?? entry.targetId;
      const replacement = entry.replacement ? blockText(entry.replacement.content).trim() : "";
      const snippet = replacement.replace(/\s+/g, " ").slice(0, 60);
      sections.push(
        [
          `---`,
          ``,
          `## ✏️ Context Edit · ${entry.replacement ? "replaced" : "omitted"} · ${label}`,
          ``,
          `_${formatTime(entry.timestamp)}_`,
          ...(snippet ? [``, `> ${snippet}`] : []),
        ].join("\n"),
      );
      continue;
    }
    // Extension-injected context messages. They join LLM context as user
    // messages but are not real user turns, so they do not advance the round
    // counter. display:false means hidden in the TUI — surfaced here with a
    // marker since this view exists to reveal them.
    if (entry.type === "custom_message") {
      const text = blockText(entry.content);
      const hidden = entry.display ? "" : " · _hidden_";
      if (text.trim())
        sections.push(`---\n\n## 📥 Injected · \`${entry.customType}\`${hidden}\n\n${text.trim()}`);
      continue;
    }
    const msg = messageOf(entry) as
      | {
          role: string;
          content?: unknown;
          stopReason?: string;
          errorMessage?: string;
          provider?: string;
          model?: string;
          usage?: {
            totalTokens?: number;
            input?: number;
            output?: number;
            cacheRead?: number;
            cacheWrite?: number;
            cost?: { total?: number };
          };
        }
      | undefined;
    if (!msg) continue;
    const entryAt = Date.parse(entry.timestamp);
    if (msg.role === "user") {
      const text = blockText(msg.content);
      if (text.trim()) {
        turn += 1;
        sections.push(
          `---\n\n## 👤 User · #${turn}\n\n_${formatTime(entry.timestamp)}_\n\n${text.trim()}`,
        );
      }
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const block of msg.content as AssistantBlock[]) {
        if (block.type === "text") {
          const text = (block as TextBlock).text ?? "";
          if (text.trim()) parts.push(text.trim());
        } else if (block.type === "thinking") {
          const text = thinkingText(block as ThinkingBlock);
          // Render thinking as a labeled blockquote
          if (text.trim())
            parts.push(`> **💭 Thinking**\n>\n> ${text.trim().replace(/\n/g, "\n> ")}`);
        } else if (block.type === "toolCall") {
          const call = block as ToolCallBlock;
          const result = call.id ? resultById.get(call.id) : undefined;
          parts.push(renderToolCall(call, result, fullToolOutput));
          const nested = options.includeNestedCalls ? result?.nestedCalls : undefined;
          if (nested) {
            if (!nested.complete) {
              parts.push(
                "_Nested call record incomplete: calls or arguments may be missing, or calls unfinished._",
              );
            }
            if (nested.calls.length)
              parts.push("_Nested tool outputs are not recorded in the session._");
            for (const nestedCall of nested.calls) {
              parts.push(
                renderToolCall(
                  { type: "toolCall", ...nestedCall },
                  {
                    status: nestedCall.status === "ok" ? "success" : nestedCall.status,
                    text: nestedCall.error ?? "",
                    durationMs: nestedCall.durationMs,
                  },
                  fullToolOutput,
                  call.name ?? "(unknown)",
                ),
              );
            }
          }
        }
      }
      // Surface failed/interrupted turns; without this an errored turn with no
      // text would vanish from the transcript.
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        const em = msg.errorMessage ?? "";
        // Multi-line messages (API error bodies, stack traces) would break the
        // inline bold marker; give them a fenced block instead.
        if (em.includes("\n")) {
          const f = fenceFor(em);
          parts.push(`**❗ ${msg.stopReason}**\n\n${f}\n${em}\n${f}`);
        } else {
          parts.push(`**❗ ${msg.stopReason}**${em ? `: ${em}` : ""}`);
        }
      }
      // messageOf returns the entry's message by reference, so the miss map
      // (keyed by assistant message identity) resolves directly.
      const miss = cacheMisses?.get(msg as unknown as AssistantMessage);
      const notice = miss ? cacheMissNotice(miss) : undefined;
      if (notice) parts.push(`**❗ ${notice}**`);
      if (parts.length) {
        // Meta line: model, token/cost totals (omitted when zero), timestamp.
        const meta: string[] = [];
        if (msg.model) meta.push(msg.provider ? `${msg.provider}/${msg.model}` : msg.model);
        {
          const num = (n: number) => n.toLocaleString("en-US");
          const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = msg.usage ?? {};
          // Context size follows the host's calculateContextTokens semantics.
          // Its per-turn delta tracks context growth; negative after compaction,
          // which is exactly the signal worth spotting.
          const ctxTokens = msg.usage?.totalTokens || input + output + cacheRead + cacheWrite;
          if (ctxTokens > 0) {
            const delta = prevContext !== undefined ? ctxTokens - prevContext : 0;
            const deltaPart = delta !== 0 ? `${delta > 0 ? "+" : "-"}${num(Math.abs(delta))}` : "";
            const cw =
              msg.provider && msg.model ? contextWindowFor?.(msg.provider, msg.model) : undefined;
            if (cw) {
              const inner = [`${((ctxTokens / cw) * 100).toFixed(1)}%`, deltaPart]
                .filter(Boolean)
                .join(", ");
              meta.push(
                `${fmtTokens(ctxTokens)}/${fmtTokens(cw)} ${contextBar(ctxTokens / cw)} (${inner})`,
              );
            } else {
              meta.push(`${num(ctxTokens)} tok${deltaPart ? ` (${deltaPart})` : ""}`);
            }
            prevContext = ctxTokens;
          }
          // in = newly billed uncached input, out = completion — matching the
          // usage-normalized semantics (usage.input excludes cache read/write).
          if (input > 0 || output > 0) {
            meta.push(`in ${num(input)}`, `out ${num(output)}`);
          }
          // Cache hit rate = cacheRead / all prompt tokens; shown only when the
          // request touched the cache at all (read or write).
          const prompt = input + cacheRead + cacheWrite;
          if (prompt > 0 && cacheRead + cacheWrite > 0) {
            meta.push(`cache ${((cacheRead / prompt) * 100).toFixed(1)}%`);
          }
        }
        if (msg.usage?.cost?.total) meta.push(`$${msg.usage.cost.total.toFixed(4)}`);
        // Elapsed since the previous message (usually the user prompt or the
        // prior tool-loop step); skipped when clocks are missing or go backwards.
        if (prevMsgAt !== undefined && !Number.isNaN(entryAt) && entryAt > prevMsgAt) {
          meta.push(fmtDuration(entryAt - prevMsgAt));
        }
        meta.push(formatTime(entry.timestamp));
        sections.push(
          `---\n\n## 🤖 Assistant${turn > 0 ? ` · #${turn}` : ""}\n\n_${meta.join(" · ")}_\n\n${parts.join("\n\n")}`,
        );
      }
    }
    // Every message entry (any role) advances the elapsed-time reference.
    if (!Number.isNaN(entryAt)) prevMsgAt = entryAt;
  }
  return sections;
}

// Cut the branch down to its last N rounds (a round starts at a non-empty
// user message). Returns the retained tail plus the number of omitted rounds,
// so turn numbering stays global across the cut.
function cutForLastTurns(
  entries: SessionEntry[],
  lastTurns: number | undefined,
): { sliced: SessionEntry[]; turnOffset: number } {
  if (!lastTurns) return { sliced: entries, turnOffset: 0 };
  const starts: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const msg = messageOf(entries[i]!);
    if (msg?.role === "user" && blockText(msg.content).trim()) starts.push(i);
  }
  if (starts.length <= lastTurns) return { sliced: entries, turnOffset: 0 };
  const omitted = starts.length - lastTurns;
  return { sliced: entries.slice(starts[omitted]!), turnOffset: omitted };
}

export interface BuildViewOptions {
  /**
   * Restrict chatlog/thinking/context to the last N rounds; omitted rounds
   * are announced in a leading notice line.
   */
  lastTurns?: number;
  /** Enables per-turn context-usage percentages next to token counts. */
  contextWindowFor?: ContextWindowLookup;
  /** Enables cache-miss notices in chatlog/context when provided. */
  priceSource?: ModelPriceSource;
  /** Render complete tool results instead of the 20-line cap. */
  fullToolOutput?: boolean;
  /** Absolute session JSONL path; null when the session is not persisted. */
  sessionFile?: string | null;
  /**
   * Prompt-side context for the `context` view's size estimate. Omitted for
   * other targets and when the caller cannot resolve it; the summary line is
   * then left out rather than estimated from messages alone.
   */
  contextPrefix?: ContextPrefix;
}

/** Build the final editor text for a rendered target from the session branch. */
export function buildViewText(
  target: ViewTargetId,
  entries: SessionEntry[],
  options: BuildViewOptions = {},
): string {
  const { lastTurns, contextWindowFor, priceSource, fullToolOutput, contextPrefix, sessionFile } =
    options;
  const meta = TARGETS.find((t) => t.id === target)!;
  const stats = renderTranscriptStats(collectTranscriptStats(entries), sessionFile);
  if (target === "thinking" || target === "chatlog" || target === "context") {
    const { sliced, turnOffset } = cutForLastTurns(entries, lastTurns);
    const note =
      turnOffset > 0
        ? [`_… earlier ${turnOffset} turn${turnOffset === 1 ? "" : "s"} omitted_`]
        : [];
    if (target === "thinking") {
      const thinking = collectThinking(sliced, turnOffset);
      return formatViewText(meta.title, [
        stats,
        ...note,
        ...(thinking.length ? thinking : ["No thinking entries."]),
      ]);
    }
    // Both views share the renderer; context omits nested-call metadata.
    // Misses are computed on the unsliced entries so the first assistant
    // message in a lastTurns cut still sees its previous request.
    const cacheMisses = priceSource ? collectCacheMisses(entries, priceSource) : undefined;
    // Sized from the unsliced entries: a lastTurns cut hides rounds from the
    // reader, not from the model.
    const sizeLine =
      target === "context" && contextPrefix
        ? [
            contextSizeLine(
              estimateContextSize(entries, contextPrefix),
              currentContextWindow(entries, contextWindowFor),
            ),
          ]
        : [];
    return formatViewText(meta.title, [
      stats,
      ...sizeLine,
      ...note,
      ...collectChatlog(sliced, {
        turnOffset,
        contextWindowFor,
        cacheMisses,
        fullToolOutput,
        // Nested records are session metadata, not part of the model's context.
        includeNestedCalls: target === "chatlog",
      }),
    ]);
  }
  // Growth always covers the whole session: the value is the full trend, and
  // N/full flags are accepted but meaningless here (same as latest-*).
  if (target === "growth") {
    const points = collectContextGrowth(entries, { contextWindowFor });
    const chartCacheMisses = priceSource ? collectCacheMisses(entries, priceSource) : undefined;
    return formatViewText(meta.title, [
      stats,
      ...(points.length
        ? renderGrowthChart(points, chartCacheMisses)
        : ["No usage data in this session."]),
    ]);
  }
  if (target === "latest-agent") {
    return formatViewText(meta.title, [
      stats,
      latestAgentReply(entries) ?? "No assistant message.",
    ]);
  }
  return formatViewText(meta.title, [stats, latestUserMessage(entries) ?? "No user message."]);
}

/**
 * Effective-context entries as the model sees them after Pi 0.87 context edits.
 * `buildContextEntries()` trims at compaction but ignores `context_edit`, so the
 * context view would present replaced or omitted messages as still current.
 * `buildSessionProjection()` pairs every contributing entry with its post-edit
 * messages: message/custom_message entries carry the replacement (empty means
 * omitted), retained non-contributing compaction checkpoints drop, and state
 * entries (usage, labels, timeline events, the edits themselves) pass through
 * so stats and the chatlog timeline stay intact.
 */
export function projectedContextEntries(sessionManager: {
  buildSessionProjection(): {
    entries: ReadonlyArray<{ sourceEntry: SessionEntry; messages: ReadonlyArray<object> }>;
  };
}): SessionEntry[] {
  const projected: SessionEntry[] = [];
  sessionManager.buildSessionProjection().entries.forEach((item, index) => {
    const source = item.sourceEntry;
    if (source.type === "message") {
      if (item.messages.length > 0)
        projected.push({ ...source, message: item.messages[0] as AgentMessage });
      return;
    }
    if (source.type === "custom_message") {
      if (item.messages.length > 0) {
        const content = (item.messages[0] as { content?: unknown }).content;
        projected.push({ ...source, content: content as (typeof source)["content"] });
      }
      return;
    }
    // Only the newest compaction (projection index 0) contributes its summary;
    // older checkpoints retained inside the kept range project to nothing.
    if (source.type === "compaction" && index > 0) return;
    projected.push(source);
  });
  return projected;
}

// ─── Display: configured external editor with in-app editor fallback ─────────

type ExternalEditorResult = { ok: true } | { ok: false; error: string };

function transcriptConfigError(loaded: { ok: false; path: string; error: string }): string {
  return `mpi-transcript config error (${loaded.path}): ${loaded.error}`;
}

/**
 * Extra CLI flags for vim/nvim (matched on the binary's basename). `--clean`
 * skips the user's init, plugins, and colorscheme; plugins cost seconds on
 * multi-MB transcript buffers (measured 6s to 0.4s on a 178k-line export),
 * and the view ships its own styling. `-R` makes the buffer readonly, `-n`
 * disables swap, `+normal G` jumps to the end where the latest content
 * lives. nvim sources `luafile` and vim sources the view script when a path
 * is given. Other editors get none.
 */
export function editorExtraArgs(cmd: string, scriptFile?: string): string[] {
  const base = path.basename(cmd);
  if (base !== "nvim" && base !== "vim") return [];
  // --clean implies -u NONE / --noplugin / no shada, so no separate -i NONE.
  const args = ["--clean", "-R", "-n", "+normal G"];
  if (!scriptFile) return args;
  if (base === "nvim") args.push("-c", `luafile ${scriptFile}`);
  else args.push("-c", `source ${scriptFile}`);
  return args;
}

/** Sourced into nvim after the transcript buffer loads (`-c luafile`). */
export const NVIM_TRANSCRIPT_LUA = `
-- Legacy markdown syntax, not treesitter. The treesitter parser walks the
-- whole buffer up front (seconds on multi-MB transcripts), while legacy
-- syntax highlights only the visible window at redraw. filetype is already
-- "markdown" under --clean, so enabling syntax is all this needs.
vim.cmd("syntax enable")
-- The default colorscheme leaves legacy markdown code spans and fenced
-- blocks uncolored. Special is the same color treesitter gives them.
vim.api.nvim_set_hl(0, "markdownCodeDelimiter", { link = "Special" })
vim.api.nvim_set_hl(0, "markdownCode", { link = "Special" })
vim.api.nvim_set_hl(0, "markdownCodeBlock", { link = "Special" })

-- --clean skips init. unnamedplus + OSC 52 (when not in tmux) send yanks
-- to the outer terminal. OSC 52 paste is a no-op: those reads hang.
if not vim.env.TMUX or vim.env.TMUX == "" then
  local osc52 = require("vim.ui.clipboard.osc52")
  local function no_paste()
    return 0
  end
  vim.g.clipboard = {
    name = "OSC 52",
    copy = {
      ["+"] = osc52.copy("+"),
      ["*"] = osc52.copy("*"),
    },
    paste = {
      ["+"] = no_paste,
      ["*"] = no_paste,
    },
  }
end
vim.opt.clipboard = "unnamedplus"

vim.opt_local.conceallevel = 2
-- Overlay virt_text replaces headings and metadata. Without this the raw
-- markup pops back in whenever the cursor lands on such a line, and the whole
-- view jitters while scrolling.
vim.opt_local.concealcursor = "nvic"
vim.opt_local.wrap = true
vim.opt_local.linebreak = true
vim.opt_local.signcolumn = "no"
vim.opt_local.foldmethod = "manual"
vim.opt_local.foldenable = true
-- The configured threshold counts text lines, not wrapped screen rows.
vim.opt_local.foldminlines = 0
local fold_threshold = vim.g.mpi_transcript_fold_threshold or ${DEFAULT_TRANSCRIPT_FOLD_THRESHOLD}
vim.opt_local.fillchars:append({ fold = " " })

-- Every color the view uses is a named group linked to a group that always
-- exists (no treesitter dependency), declared with default = true so a user
-- colorscheme defining MpiTranscript* wins.
local ROLES = {
  MpiTranscriptUser = "Title",
  MpiTranscriptAssistant = "Identifier",
  MpiTranscriptTool = "Statement",
  MpiTranscriptSkill = "Question",
  MpiTranscriptInjected = "Special",
  MpiTranscriptCompaction = "WarningMsg",
  MpiTranscriptBranch = "Type",
  MpiTranscriptError = "ErrorMsg",
}
local CHROME = { MpiTranscriptTurn = "Identifier", MpiTranscriptRule = "NonText" }
for _, group in ipairs({ ROLES, CHROME }) do
  for name, link in pairs(group) do
    vim.api.nvim_set_hl(0, name, { default = true, link = link })
  end
end

-- Badge chips reuse the role color as a background. reverse swaps fg/bg at
-- render time, so this stays correct on a transparent Normal background where
-- reading Normal.bg would yield nil.
for name in pairs(ROLES) do
  local resolved = vim.api.nvim_get_hl(0, { name = name, link = false })
  vim.api.nvim_set_hl(0, name .. "Badge", { fg = resolved.fg, reverse = true, bold = true })
end

local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
local tick3 = string.rep(string.char(96), 3)

local function role_heading(line)
  if line:match([[^## 👤 User]]) then return "user" end
  if line:match([[^## 🤖 Assistant]]) then return "assistant" end
  if line:match([[^## 📥 Injected]]) then return "injected" end
  if line:match([[^## 📦 Compaction]]) then return "compaction" end
  if line:match([[^## 🌿 Branch Summary]]) then return "branch" end
  return nil
end

local function tool_heading(line)
  return line:match([[^### 🔧 Tool]]) ~= nil
end

local function fence_open(line)
  return line:match("^(" .. tick3 .. "+)")
end

function _G.MpiTranscriptFoldtext()
  local s, e = vim.v.foldstart, vim.v.foldend
  local name = "tool"
  for k = s, 1, -1 do
    local line = vim.fn.getline(k)
    if tool_heading(line) then
      local raw = line:match("Tool:%s*(.-)%s*—") or line:match("Tool:%s*(.+)$") or ""
      -- Headings carry bare tool names, so only trim spaces.
      name = raw:gsub("^%s+", ""):gsub("%s+$", "")
      if name == "" then name = "tool" end
      break
    end
  end
  local open = vim.fn.getline(math.max(1, s - 1))
  local lang = open:match(tick3 .. "+(%w*)") or ""
  local io = lang ~= "" and "in" or "out"
  return "  ▸ " .. name .. " " .. io .. " · " .. (e - s + 1) .. " lines"
end
vim.opt_local.foldtext = "v:lua.MpiTranscriptFoldtext()"

-- A '---' separator becomes a full-width rule, and every role heading becomes
-- a colored badge chip followed by its remainder. Both draw as overlay
-- virt_text over concealed markup, so no '##' or em-dash reaches the screen
-- while the document itself stays valid markdown.

-- The heading suffix after a fixed prefix, with the ' · ' joiner dropped. The
-- joiner cannot be an optional pattern item. '·' is two bytes, and a Lua '?'
-- would make only its second byte optional, which fails on a turn-0
-- '## 🤖 Assistant' that carries no joiner.
local function suffix_after(line, prefix)
  local rest = line:match("^" .. prefix .. "(.*)$")
  if not rest then return nil end
  return (rest:gsub("^%s*·%s*", ""))
end

local function heading_badge(line)
  local rest = suffix_after(line, "## 👤 User")
  if rest then return " 👤 USER ", rest, "MpiTranscriptUser" end
  rest = suffix_after(line, "## 🤖 Assistant")
  if rest then return " 🤖 AGENT ", rest, "MpiTranscriptAssistant" end
  local name, status = line:match("^### 🔧 Tool:%s*(.-)%s*—%s*(.+)$")
  if name then
    -- A failed call takes the error color so the chip reads as red at a
    -- glance. Its status text stays in the suffix for readers who cannot
    -- rely on color.
    local role = line:match("❌") and "MpiTranscriptError" or "MpiTranscriptTool"
    return " 🔧 " .. name .. " ", status, role
  end
  name, status = line:match("^### 📘 Skill:%s*(.-)%s*—%s*(.+)$")
  if name then return " 📘 " .. name .. " ", status, "MpiTranscriptSkill" end
  rest = suffix_after(line, "## 📥 Injected")
  if rest then return " 📥 INJECTED ", rest, "MpiTranscriptInjected" end
  rest = suffix_after(line, "## 📦 Compaction")
  if rest then return " 📦 COMPACTION ", rest, "MpiTranscriptCompaction" end
  rest = suffix_after(line, "## 🌿 Branch Summary")
  if rest then return " 🌿 BRANCH ", rest, "MpiTranscriptBranch" end
  return nil
end

local deco_ns = vim.api.nvim_create_namespace("mpi_transcript_deco")
local rule = string.rep("─", vim.o.columns)
-- Verbatim tool output must reach the screen exactly as captured, so nothing
-- inside a tool fence is decorated or counted as a turn. The scan covers only
-- the fences directly under a Tool heading. This extension emits those itself
-- with a delimiter longer than any run inside them, so they always close.
-- Model prose carries no such guarantee, and one unclosed fence in a truncated
-- reply would leave every later heading and separator undecorated. Stop at the
-- first non-blank, non-fence line except our generated truncation notices, so
-- prose following a tool call is untouched and truncated errors stay foldable.
local tool_fences = {}
local in_fence = {}
local scan = 1
while scan <= #lines do
  if not tool_heading(lines[scan]) then
    scan = scan + 1
  else
    scan = scan + 1
    while scan <= #lines do
      if lines[scan]:match("^%s*$")
        or lines[scan]:match("^_… %+%d+ earlier lines_$")
        or lines[scan]:match("^_… %+%d+ more lines_$") then
        scan = scan + 1
      else
        local ticks = fence_open(lines[scan])
        if not ticks then break end
        local close = scan + 1
        while close <= #lines and not lines[close]:match("^" .. ticks) do
          close = close + 1
        end
        for k = scan, math.min(close, #lines) do in_fence[k] = true end
        tool_fences[#tool_fences + 1] = { open = scan, close = close }
        scan = math.min(close, #lines) + 1
      end
    end
  end
end

for i, line in ipairs(lines) do
  if not in_fence[i] then
    if line == "---" then
      vim.api.nvim_buf_set_extmark(0, deco_ns, i - 1, 0, {
        virt_text = { { rule, "MpiTranscriptRule" } },
        virt_text_pos = "overlay",
        virt_text_win_col = 0,
        priority = 200,
      })
    else
      local badge, rest, role = heading_badge(line)
      if badge then
        local chunks = { { badge, role .. "Badge" } }
        if rest ~= "" then chunks[#chunks + 1] = { "  " .. rest, role } end
        vim.api.nvim_buf_set_extmark(0, deco_ns, i - 1, 0, {
          end_col = #line,
          conceal = "",
          virt_text = chunks,
          virt_text_pos = "overlay",
          virt_text_win_col = 0,
          priority = 200,
        })
      end
    end
  end
end

local dim_ns = vim.api.nvim_create_namespace("mpi_transcript_dim")
local t = 1
while t <= #lines do
  local line = lines[t]
  local dim = line:match("^_🔄") or line:match("^_%d%d%d%d%-") or line:match("^_.+ · %d%d%d%d%-")
  if dim then
    vim.api.nvim_buf_set_extmark(0, dim_ns, t - 1, 0, { line_hl_group = "Comment" })
    if line:sub(1, 1) == "_" and line:sub(-1) == "_" and #line >= 2 then
      vim.api.nvim_buf_set_extmark(0, dim_ns, t - 1, 0, { end_col = 1, conceal = "" })
      vim.api.nvim_buf_set_extmark(0, dim_ns, t - 1, #line - 1, { end_col = #line, conceal = "" })
    end
    t = t + 1
  elseif line:match("^>") and line:match("💭 Thinking") then
    while t <= #lines and lines[t]:match("^>") do
      vim.api.nvim_buf_set_extmark(0, dim_ns, t - 1, 0, { line_hl_group = "Comment" })
      t = t + 1
    end
  else
    t = t + 1
  end
end

-- Count only body text lines in the already-scanned spans. Unterminated fences
-- stay open, and the threshold does not change which lines are decorated.
for _, f in ipairs(tool_fences) do
  local body_lines = f.close - f.open - 1
  if f.close <= #lines and body_lines > fold_threshold then
    vim.cmd(("silent %d,%dfold"):format(f.open + 1, f.close - 1))
  end
end

-- turns drives ]t/[t and the winbar label. users is the ]u/[u subset, holding
-- only the reader's own messages.
local turns = {}
local users = {}
for n, line in ipairs(lines) do
  local kind = not in_fence[n] and role_heading(line) or nil
  if kind == "user" or kind == "assistant" then
    local turn = { lnum = n, text = line }
    turns[#turns + 1] = turn
    if kind == "user" then users[#users + 1] = turn end
  end
end

local function turn_at(lnum)
  local s, e, info = 1, #lines, nil
  for i, t in ipairs(turns) do
    if t.lnum <= lnum then
      info = t
      s = t.lnum
      e = turns[i + 1] and (turns[i + 1].lnum - 1) or #lines
    else
      break
    end
  end
  return s, e, info
end

local function heading_label(info)
  if not info then return "" end
  local h = info.text:gsub("^#+%s+", "")
  local below = lines[info.lnum + 1] or ""
  if below == "" then below = lines[info.lnum + 2] or "" end
  local dur = below:match([[· ([%d%.]+s) · %d%d%d%d%-]])
    or below:match([[· (%d+m %d+s) · %d%d%d%d%-]])
    or below:match([[· (%d+h %d+m) · %d%d%d%d%-]])
  if dur then h = h .. " · " .. dur end
  return h
end

_G.MpiTranscriptTurn = { s = 1, e = 1 }
-- Wrapped continuation rows (v:virtnum > 0) re-evaluate 'statuscolumn'; the
-- native %s and %l items render with different widths there, which shifts the
-- turn bar. Build the whole column (bar, number) in one function that emits
-- identical-width content for every screen row of a line.
function _G.MpiTranscriptStc()
  local t = _G.MpiTranscriptTurn
  local l = vim.v.lnum
  local bar = (t and l > t.s and l <= t.e) and "│" or " "
  local virt = vim.v.virtnum > 0
  local num = virt and string.rep(" ", #tostring(l)) or tostring(l)
  return "%#MpiTranscriptTurn#" .. bar .. "%#LineNr#" .. num .. " "
end
vim.opt_local.statuscolumn = "%!v:lua.MpiTranscriptStc()"

local function refresh()
  local s, e, info = turn_at(vim.api.nvim_win_get_cursor(0)[1])
  _G.MpiTranscriptTurn.s = s
  _G.MpiTranscriptTurn.e = e
  local h = heading_label(info)
  local keys = "%=[t/]t turn  [u/]u user"
  vim.wo.winbar = h == "" and keys or (" " .. h:gsub("%%", "%%%%") .. keys)
end

-- Cursor stays put when there is no heading left in that direction, matching
-- how ]] and [[ behave at the ends of a buffer.
local function jump_to(list, dir)
  local lnum = vim.api.nvim_win_get_cursor(0)[1]
  if dir > 0 then
    for _, t in ipairs(list) do
      if t.lnum > lnum then
        vim.api.nvim_win_set_cursor(0, { t.lnum, 0 })
        return
      end
    end
  else
    for i = #list, 1, -1 do
      if list[i].lnum < lnum then
        vim.api.nvim_win_set_cursor(0, { list[i].lnum, 0 })
        return
      end
    end
  end
end
local function map_jump(lhs, list, dir)
  vim.keymap.set("n", lhs, function() jump_to(list, dir) end, { buffer = true, silent = true })
end
map_jump("]t", turns, 1)
map_jump("[t", turns, -1)
map_jump("]u", users, 1)
map_jump("[u", users, -1)

vim.api.nvim_create_autocmd("CursorMoved", {
  buffer = 0,
  callback = refresh,
})
refresh()
`;

/** Sourced into vim after the transcript buffer loads (`-c source`). */
export const VIM_TRANSCRIPT_VIM = `
" mpi-transcript vim view. Sourced after the buffer loads (-c source).
set encoding=utf-8
scriptencoding utf-8
if !has('conceal') || !has('eval') || !has('folding')
  echoerr 'mpi-transcript: vim view requires +conceal, +eval, and +folding'
  finish
endif

" View options after syntax enable: markdown ftplugin would otherwise change
" foldmethod and conceallevel.
syntax enable
" --clean skips vimrc; unnamedplus (or unnamed) so yanks leave vim.
if has('unnamedplus')
  set clipboard=unnamedplus
elseif has('clipboard')
  set clipboard=unnamed
endif
setlocal conceallevel=2
setlocal concealcursor=nvic
setlocal wrap
setlocal linebreak
setlocal signcolumn=no
setlocal foldmethod=manual
setlocal foldenable
" The configured threshold counts text lines, not wrapped screen rows.
setlocal foldminlines=0
let s:fold_threshold = get(g:, 'mpi_transcript_fold_threshold', ${DEFAULT_TRANSCRIPT_FOLD_THRESHOLD})
let s:fc = []
for s:item in split(&fillchars, ',')
  if s:item !~# '^fold:'
    call add(s:fc, s:item)
  endif
endfor
call add(s:fc, 'fold:' . nr2char(32))
let &l:fillchars = join(s:fc, ',')

hi default link MpiTranscriptUser Title
hi default link MpiTranscriptAssistant Identifier
hi default link MpiTranscriptTool Statement
hi default link MpiTranscriptSkill Question
hi default link MpiTranscriptInjected Special
hi default link MpiTranscriptCompaction WarningMsg
hi default link MpiTranscriptBranch Type
hi default link MpiTranscriptError ErrorMsg
hi default link MpiTranscriptRule NonText

let s:tick = nr2char(96)
let s:lines = getline(1, '$')
let s:in_fence = {}
let s:tool_fences = []

function! s:role_heading(line) abort
  if a:line =~# '^## 👤 User' | return 'user' | endif
  if a:line =~# '^## 🤖 Assistant' | return 'assistant' | endif
  if a:line =~# '^## 📥 Injected' | return 'injected' | endif
  if a:line =~# '^## 📦 Compaction' | return 'compaction' | endif
  if a:line =~# '^## 🌿 Branch Summary' | return 'branch' | endif
  return ''
endfunction

function! s:tool_heading(line) abort
  return a:line =~# '^### 🔧 Tool'
endfunction

function! s:fence_open(line) abort
  return matchstr(a:line, '^' . s:tick . '\\+')
endfunction

function! s:heading_hl(line) abort
  if a:line =~# '^## 👤 User' | return 'MpiTranscriptUser' | endif
  if a:line =~# '^## 🤖 Assistant' | return 'MpiTranscriptAssistant' | endif
  if a:line =~# '^### 🔧 Tool'
    return a:line =~# '❌' ? 'MpiTranscriptError' : 'MpiTranscriptTool'
  endif
  if a:line =~# '^### 📘 Skill' | return 'MpiTranscriptSkill' | endif
  if a:line =~# '^## 📥 Injected' | return 'MpiTranscriptInjected' | endif
  if a:line =~# '^## 📦 Compaction' | return 'MpiTranscriptCompaction' | endif
  if a:line =~# '^## 🌿 Branch Summary' | return 'MpiTranscriptBranch' | endif
  return ''
endfunction

function! MpiTranscriptFoldtext() abort
  let l:s = v:foldstart
  let l:e = v:foldend
  let l:name = 'tool'
  let l:k = l:s
  while l:k >= 1
    let l:line = getline(l:k)
    if s:tool_heading(l:line)
      let l:raw = matchstr(l:line, 'Tool:\\s*\\zs.\\{-}\\ze\\s*—')
      if l:raw ==# ''
        let l:raw = matchstr(l:line, 'Tool:\\s*\\zs.*')
      endif
      let l:name = substitute(substitute(l:raw, '^\\s\\+', '', ''), '\\s\\+$', '', '')
      if l:name ==# '' | let l:name = 'tool' | endif
      break
    endif
    let l:k -= 1
  endwhile
  let l:open = getline(max([1, l:s - 1]))
  let l:lang = matchstr(l:open, s:tick . '\\+\\zs\\w*')
  let l:io = l:lang !=# '' ? 'in' : 'out'
  return '  ▸ ' . l:name . ' ' . l:io . ' · ' . (l:e - l:s + 1) . ' lines'
endfunction
setlocal foldtext=MpiTranscriptFoldtext()

let s:scan = 1
while s:scan <= len(s:lines)
  if !s:tool_heading(s:lines[s:scan - 1])
    let s:scan += 1
  else
    let s:scan += 1
    while s:scan <= len(s:lines)
      " Generated truncation notices may separate tool input from error output.
      if s:lines[s:scan - 1] =~# '^\\s*$' || s:lines[s:scan - 1] =~# '^_… +\\d\\+ earlier lines_$' || s:lines[s:scan - 1] =~# '^_… +\\d\\+ more lines_$'
        let s:scan += 1
      else
        let s:ticks = s:fence_open(s:lines[s:scan - 1])
        if s:ticks ==# ''
          break
        endif
        let s:close = s:scan + 1
        while s:close <= len(s:lines) && s:lines[s:close - 1] !~# '^' . s:ticks
          let s:close += 1
        endwhile
        let s:k = s:scan
        while s:k <= min([s:close, len(s:lines)])
          let s:in_fence[s:k] = 1
          let s:k += 1
        endwhile
        call add(s:tool_fences, {'open': s:scan, 'close': s:close})
        let s:scan = min([s:close, len(s:lines)]) + 1
      endif
    endwhile
  endif
endwhile

let s:i = 1
while s:i <= len(s:lines)
  if !has_key(s:in_fence, s:i)
    let s:line = s:lines[s:i - 1]
    if s:line ==# '---'
      execute 'syntax match MpiTranscriptRule /^\\%' . s:i . 'l---$/ conceal cchar=─ containedin=ALL'
    else
      let s:hl = s:heading_hl(s:line)
      if s:hl !=# ''
        call matchaddpos(s:hl, [s:i])
        if s:line =~# '^### '
          execute 'syntax match MpiTranscriptHide /^\\%' . s:i . 'l### / conceal containedin=ALL'
        else
          execute 'syntax match MpiTranscriptHide /^\\%' . s:i . 'l## / conceal containedin=ALL'
        endif
      endif
    endif
  endif
  let s:i += 1
endwhile

let s:t = 1
while s:t <= len(s:lines)
  let s:line = s:lines[s:t - 1]
  if s:line =~# '^_🔄' || s:line =~# '^_\\d\\d\\d\\d-' || s:line =~# '^_.* · \\d\\d\\d\\d-'
    call matchaddpos('Comment', [s:t])
    if s:line =~# '^_.*_$' && strlen(s:line) >= 2
      execute 'syntax match MpiTranscriptHide /^\\%' . s:t . 'l_/ conceal containedin=ALL'
      execute 'syntax match MpiTranscriptHide /\\%' . s:t . 'l_$/ conceal containedin=ALL'
    endif
    let s:t += 1
  elseif s:line =~# '^>' && s:line =~# '💭 Thinking'
    while s:t <= len(s:lines) && s:lines[s:t - 1] =~# '^>'
      call matchaddpos('Comment', [s:t])
      let s:t += 1
    endwhile
  else
    let s:t += 1
  endif
endwhile

for s:f in s:tool_fences
  let s:body_lines = s:f.close - s:f.open - 1
  if s:f.close <= len(s:lines) && s:body_lines > s:fold_threshold
    execute 'silent ' . (s:f.open + 1) . ',' . (s:f.close - 1) . 'fold'
  endif
endfor

let g:MpiTranscriptTurns = []
let g:MpiTranscriptUsers = []
let s:n = 1
while s:n <= len(s:lines)
  if !has_key(s:in_fence, s:n)
    let s:kind = s:role_heading(s:lines[s:n - 1])
    if s:kind ==# 'user' || s:kind ==# 'assistant'
      let s:turn = {'lnum': s:n, 'text': s:lines[s:n - 1]}
      call add(g:MpiTranscriptTurns, s:turn)
      if s:kind ==# 'user'
        call add(g:MpiTranscriptUsers, s:turn)
      endif
    endif
  endif
  let s:n += 1
endwhile

function! MpiTranscriptStatus() abort
  let l:lnum = line('.')
  let l:info = {}
  for l:t in g:MpiTranscriptTurns
    if l:t.lnum <= l:lnum
      let l:info = l:t
    else
      break
    endif
  endfor
  if empty(l:info)
    return ''
  endif
  let l:h = substitute(l:info.text, '^#\\+\\s\\+', '', '')
  let l:below = getline(l:info.lnum + 1)
  if l:below ==# ''
    let l:below = getline(l:info.lnum + 2)
  endif
  let l:dur = matchstr(l:below, '· \\zs[0-9.]\\+s\\ze · [0-9][0-9][0-9][0-9]-')
  if l:dur ==# ''
    let l:dur = matchstr(l:below, '· \\zs[0-9]\\+m [0-9]\\+s\\ze · [0-9][0-9][0-9][0-9]-')
  endif
  if l:dur ==# ''
    let l:dur = matchstr(l:below, '· \\zs[0-9]\\+h [0-9]\\+m\\ze · [0-9][0-9][0-9][0-9]-')
  endif
  if l:dur !=# ''
    let l:h = l:h . ' · ' . l:dur
  endif
  return l:h
endfunction

set laststatus=2
setlocal statusline=\\ %{MpiTranscriptStatus()}%=[t/]t\\ turn\\ \\ [u/]u\\ user

function! MpiTranscriptJump(which, dir) abort
  let l:list = a:which ==# 'u' ? g:MpiTranscriptUsers : g:MpiTranscriptTurns
  let l:lnum = line('.')
  if a:dir > 0
    for l:t in l:list
      if l:t.lnum > l:lnum
        call cursor(l:t.lnum, 1)
        return
      endif
    endfor
  else
    let l:i = len(l:list) - 1
    while l:i >= 0
      if l:list[l:i].lnum < l:lnum
        call cursor(l:list[l:i].lnum, 1)
        return
      endif
      let l:i -= 1
    endwhile
  endif
endfunction

nnoremap <buffer> <silent> <nowait> ]t :call MpiTranscriptJump('t', 1)<CR>
nnoremap <buffer> <silent> <nowait> [t :call MpiTranscriptJump('t', -1)<CR>
nnoremap <buffer> <silent> <nowait> ]u :call MpiTranscriptJump('u', 1)<CR>
nnoremap <buffer> <silent> <nowait> [u :call MpiTranscriptJump('u', -1)<CR>
`;

/** Build the editor view script with a threshold already validated by config loading. */
export function buildTranscriptEditorScript(editor: "nvim" | "vim", foldThreshold: number): string {
  if (editor === "nvim") {
    return `vim.g.mpi_transcript_fold_threshold = ${foldThreshold}\n${NVIM_TRANSCRIPT_LUA}`;
  }
  return `let g:mpi_transcript_fold_threshold = ${foldThreshold}\n${VIM_TRANSCRIPT_VIM}`;
}

/** TUI surface needed to hand the terminal over to an external editor process. */
interface ExternalEditorUiContext {
  ui: {
    custom<T>(
      factory: (
        tui: TUI,
        theme: unknown,
        keybindings: unknown,
        done: (result: T) => void,
      ) => Component,
    ): Promise<T>;
  };
}

/**
 * Run `editorCmd` on the inherited tty and restore the TUI afterwards.
 *
 * `prepare` receives the resolved binary name and a `register` callback for
 * temp paths it creates; every registered path is deleted after the editor
 * exits, on success and on failure alike. It returns the editor's extra CLI
 * arguments (the file to open is its last one). TUI state is always restored
 * before the result is returned to the caller.
 */
function runInExternalEditor(
  ctx: ExternalEditorUiContext,
  editorCmd: string,
  prepare: (cmd: string, register: (tempPath: string) => void) => Promise<string[]>,
): Promise<ExternalEditorResult> {
  return ctx.ui.custom<ExternalEditorResult>((tui, _theme, _keybindings, done) => {
    const t = tui as unknown as {
      stop: () => void;
      start: () => void;
      requestRender: (f?: boolean) => void;
    };
    t.stop();
    const tempPaths: string[] = [];
    let resumed = false;
    const resume = (result: ExternalEditorResult) => {
      if (resumed) return;
      resumed = true;
      for (const tempPath of tempPaths) {
        // node:fs — pure pi runs on Node; Bun.file is unavailable there.
        void fs.unlink(tempPath).catch(() => {
          /* ENOENT: tmp already gone */
        });
      }
      t.start();
      t.requestRender(true);
      done(result);
    };
    void (async () => {
      try {
        const [cmd, ...cmdArgs] = editorCmd.split(" ").filter(Boolean);
        if (!cmd) throw new Error("External editor command is empty");
        const args = await prepare(cmd, (tempPath) => tempPaths.push(tempPath));
        const child = spawn(cmd, [...cmdArgs, ...args], { stdio: "inherit" });
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, signal) => resolve({ code, signal }));
          },
        );
        if (exit.code !== 0) {
          const reason = exit.signal ?? exit.code ?? "unknown";
          throw new Error(`External editor exited with ${reason}`);
        }
        resume({ ok: true });
      } catch (error) {
        resume({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return { render: () => [], invalidate: () => {}, handleInput: () => {} };
  });
}

/** Render `content` into a temp markdown file (plus the view script) and open it. */
function openInExternalEditor(
  ctx: ExternalEditorUiContext,
  editorCmd: string,
  content: string,
  foldThreshold: number,
): Promise<ExternalEditorResult> {
  return runInExternalEditor(ctx, editorCmd, async (cmd, register) => {
    const tmpFile = path.join(os.tmpdir(), `transcript-${process.pid}-${Date.now()}.md`);
    register(tmpFile);
    await fs.writeFile(tmpFile, `${content}\n`);
    const base = path.basename(cmd);
    let scriptFile: string | undefined;
    if (base === "nvim" || base === "vim") {
      scriptFile = tmpFile.replace(/\.md$/, base === "nvim" ? ".lua" : ".vim");
      register(scriptFile);
      await fs.writeFile(scriptFile, buildTranscriptEditorScript(base, foldThreshold));
    }
    return [...editorExtraArgs(cmd, scriptFile), tmpFile];
  });
}

/**
 * Open the persisted session JSONL file in place: no rendering, no temp copy.
 * A writable buffer changes the session file itself on save; a read-only one
 * cannot. The editor runs with its normal config, so the user's own
 * highlighting and plugins apply. `.jsonl` has no default filetype, so the
 * buffer is set to `json` (each line is a complete JSON object). Swap files
 * stay off (`-n`). Editors other than vim/nvim receive only the path.
 */
function openSessionFileInExternalEditor(
  ctx: ExternalEditorUiContext,
  editorCmd: string,
  sessionFile: string,
  writable: boolean,
): Promise<ExternalEditorResult> {
  return runInExternalEditor(ctx, editorCmd, async (cmd) => {
    const base = path.basename(cmd);
    const readonlyArgs = writable ? [] : ["-R"];
    const editorArgs =
      base === "nvim" || base === "vim"
        ? [...readonlyArgs, "-n", "-c", "set filetype=json", "+normal G"]
        : [];
    return [...editorArgs, sessionFile];
  });
}

// ─── Extension entry point ────────────────────────────────────────────────────

const extension: ExtensionFactory = (pi) => {
  const agentDir = getAgentDir();
  // Read live rather than snapshotted at startup, so the estimate reflects the
  // tools currently enabled and the system prompt as it stands now.
  const resolveContextPrefix = (ctx: { getSystemPrompt(): string }): ContextPrefix => {
    const active = new Set(pi.getActiveTools());
    return {
      // The getter returns the prompt the model receives, including the sections
      // the host assembler adds, which the collected options alone do not describe.
      systemPrompt: ctx.getSystemPrompt(),
      tools: pi.getAllTools().filter((tool) => active.has(tool.name)),
    };
  };

  type UiCtx = {
    ui: {
      select(title: string, options: string[]): Promise<string | undefined>;
      notify(message: string, type?: "info" | "warning" | "error"): void;
    };
  };

  // Parse "/transcript [target] [N] [full]" (or bare "/transcript N"). Returns undefined
  // after notifying on any invalid token — no silent recovery.
  const parseArgs = (
    args: string,
    ctx: UiCtx,
  ): { targetToken?: string; lastTurns?: number; fullToolOutput?: boolean } | undefined => {
    const allTokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
    // "full" is positionless: strip every occurrence before positional parsing.
    const tokens = allTokens.filter((t) => t.toLowerCase() !== "full");
    const fullToolOutput = tokens.length < allTokens.length;
    if (tokens.length > 2) {
      ctx.ui.notify("Error: Usage: /transcript [target] [N] [full]", "error");
      return undefined;
    }
    let targetToken: string | undefined;
    let countToken: string | undefined;
    if (tokens.length === 2) [targetToken, countToken] = tokens as [string, string];
    else if (tokens.length === 1) {
      if (/^\d+$/.test(tokens[0]!)) countToken = tokens[0];
      else targetToken = tokens[0];
    }
    let lastTurns: number | undefined;
    if (countToken !== undefined) {
      const n = Number(countToken);
      if (!Number.isInteger(n) || n < 1) {
        ctx.ui.notify(
          `Error: Invalid turn count: ${countToken}. Expected a positive integer.`,
          "error",
        );
        return undefined;
      }
      lastTurns = n;
    }
    return { targetToken, lastTurns, fullToolOutput };
  };

  // Resolve the target: explicit token, or the select chooser when absent.
  // Returns undefined when the user cancels or passes an unknown id.
  const resolveTarget = async (
    targetToken: string | undefined,
    ctx: UiCtx,
  ): Promise<TargetId | undefined> => {
    if (targetToken) {
      const target = normalizeTarget(targetToken);
      if (!target) {
        ctx.ui.notify(
          `Error: Unknown transcript target: ${targetToken}. Try: ${TARGETS.map((t) => t.id).join(", ")}`,
          "error",
        );
      }
      return target;
    }
    const labels = TARGETS.map((t) => t.label);
    const picked = await ctx.ui.select("Which content would you like to view?", labels);
    if (picked === undefined) return undefined;
    return TARGETS.find((t) => t.label === picked)?.id;
  };

  const openTranscriptConfig = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (!ctx.hasUI) {
      ctx.ui.notify("/transcript config requires interactive UI.", "error");
      return;
    }
    const loaded = loadTranscriptConfig(agentDir);
    if (!loaded.ok) {
      ctx.ui.notify(transcriptConfigError(loaded), "error");
      return;
    }
    const options = transcriptEditorOptions();
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
      createTranscriptConfigOverlay({
        theme,
        requestRender: () => tui.requestRender(),
        done: () => done(undefined),
        configPath: loaded.path,
        initial: loaded.config,
        options,
        persist: (config) => {
          const written = writeTranscriptConfig(agentDir, config);
          return written.ok
            ? { ok: true, config: written.config }
            : { ok: false, error: `${written.path}: ${written.error}` };
        },
        onError: (message) => ctx.ui.notify(message, "error"),
      }),
    );
  };

  const openView = async (
    target: ViewTargetId,
    lastTurns: number | undefined,
    fullToolOutput: boolean | undefined,
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    // context = the effective LLM context (branch resolution, compaction,
    // summaries, and 0.87 context edits applied); other targets read the full
    // branch, where edited entries keep their original content.
    const entries =
      target === "context"
        ? projectedContextEntries(ctx.sessionManager)
        : ctx.sessionManager.getBranch();
    const meta = TARGETS.find((t) => t.id === target)!;
    const content = buildViewText(target, entries, {
      lastTurns,
      fullToolOutput,
      contextPrefix: target === "context" ? resolveContextPrefix(ctx) : undefined,
      contextWindowFor: (provider, modelId) =>
        resolveModel(ctx.modelRegistry, provider, modelId)?.contextWindow,
      priceSource: {
        getModel: (provider, modelId) => resolveModel(ctx.modelRegistry, provider, modelId),
      },
      sessionFile: ctx.sessionManager.getSessionFile(),
    });
    const loaded = loadTranscriptConfig(agentDir);
    if (!loaded.ok) {
      ctx.ui.notify(transcriptConfigError(loaded), "error");
      return;
    }
    const mode = loaded.config.editor;
    const editorCmd = resolveTranscriptEditor(mode);
    if (!editorCmd) {
      await ctx.ui.editor(meta.title, content);
      return;
    }
    const result = await openInExternalEditor(ctx, editorCmd, content, loaded.config.foldThreshold);
    if (result.ok) return;
    ctx.ui.notify(result.error, "error");
    await ctx.ui.editor(meta.title, content);
  };

  // The raw targets bypass view rendering and open the persisted session JSONL
  // file itself as written on disk (every branch, not just the current one),
  // with no temp copy. `raw` opens it read-only, `raw-edit` writable.
  const openRawSessionFile = async (
    ctx: ExtensionCommandContext,
    target: "raw" | "raw-edit",
  ): Promise<void> => {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
      ctx.ui.notify("Error: Session is not persisted; no session JSONL file to open.", "error");
      return;
    }
    try {
      await fs.access(sessionFile);
    } catch (error) {
      // Include the underlying cause (ENOENT, EACCES, …) in the message.
      const reason = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Error: Session file is not readable: ${reason}`, "error");
      return;
    }
    const meta = TARGETS.find((t) => t.id === target)!;
    const loaded = loadTranscriptConfig(agentDir);
    if (!loaded.ok) {
      ctx.ui.notify(transcriptConfigError(loaded), "error");
      return;
    }
    const editorCmd = resolveTranscriptEditor(loaded.config.editor);
    if (editorCmd) {
      const result = await openSessionFileInExternalEditor(
        ctx,
        editorCmd,
        sessionFile,
        target === "raw-edit",
      );
      if (result.ok) return;
      ctx.ui.notify(result.error, "error");
    }
    await ctx.ui.editor(meta.title, await fs.readFile(sessionFile, "utf8"));
  };

  pi.registerCommand("transcript", {
    description:
      "View transcript slices or configure editor and folding; N = last N turns, full = untruncated tool output",
    ...({ argumentHint: "[target] [N] [full] | config" } as Record<string, unknown>),
    getArgumentCompletions: (prefix: string) =>
      [
        ...TARGETS.map((t) => ({ value: t.id, label: t.id, description: t.label })),
        { value: "jsonl", label: "jsonl", description: "Alias for raw" },
        {
          value: "config",
          label: "config",
          description: "Configure transcript editor and folding",
        },
        { value: "full", label: "full", description: "Untruncated tool output" },
      ].filter((item) => item.value.startsWith(prefix.trim())),
    handler: async (args, ctx) => {
      if ((args ?? "").trim().toLowerCase() === "config") {
        await openTranscriptConfig(ctx);
        return;
      }
      const parsed = parseArgs(args, ctx);
      if (!parsed) return;
      const target = await resolveTarget(parsed.targetToken, ctx);
      if (!target) return;
      if (target === "raw" || target === "raw-edit") {
        if (parsed.lastTurns !== undefined || parsed.fullToolOutput) {
          ctx.ui.notify(`Error: Turn count and full are not supported for ${target}.`, "error");
          return;
        }
        await openRawSessionFile(ctx, target);
        return;
      }
      if (
        parsed.lastTurns !== undefined &&
        (target === "latest-agent" || target === "latest-user")
      ) {
        ctx.ui.notify(`Error: Turn count is not supported for ${target}.`, "error");
        return;
      }
      if (parsed.fullToolOutput && target !== "chatlog" && target !== "context") {
        ctx.ui.notify(`Error: full is not supported for ${target}.`, "error");
        return;
      }
      await openView(target, parsed.lastTurns, parsed.fullToolOutput, ctx);
    },
  });
};

export default extension;
