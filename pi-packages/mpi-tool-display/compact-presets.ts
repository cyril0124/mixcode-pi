import * as path from "node:path";
import { shortenPath, stripAllEscapes, toRecord } from "./render-utils.js";
import {
  countWriteContentLines,
  getEditLineCount,
  getStringField,
  getToolContentArg,
  getToolPathArg,
} from "./tool-summaries.js";
import type { BashCallOutcome } from "./types.js";

const COMPACT_INSPECT_CHARS = 512;
const COMPACT_CODE_INSPECT_CHARS = 2048;
const COMPACT_CODE_LINE_SCAN_LIMIT = 16_384;
const COMPACT_ERROR_INSPECT_CHARS = 4096;
const GENERIC_ARRAY_SCAN_LIMIT = 4;
const ASK_MAX_QUESTIONS = 4;
const ASK_MAX_SELECTED_LABELS = 4;
const CODEMODE_MAX_CALLS_SCAN = 64;
const RESPONSE_ID_PREFIX_CHARS = 8;
const RECOMMENDED_SUFFIX = /\s*\(Recommended\)$/;
const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

const PATH_FIELDS = new Set(["path", "paths", "file_path", "files"]);
const URL_FIELDS = new Set(["url", "urls"]);

/** Priority order when extracting a single-line summary from arbitrary tool arguments. */
const GENERIC_SUMMARY_FIELDS = [
  "subject",
  "description",
  "path",
  "paths",
  "file_path",
  "files",
  "command",
  "cmd",
  "pattern",
  "claim",
  "findText",
  "query",
  "queries",
  "url",
  "urls",
  "name",
  "toolName",
  "task",
  "prompt",
  "message",
  "target",
  "agent_id",
  "taskId",
  "jobId",
  "responseId",
  "id",
  "action",
] as const;

export interface CompactResultSummary {
  isError: boolean;
  bashFailure?: Pick<BashCallOutcome, "exitCode" | "timedOut" | "aborted">;
  editAdded?: number;
  editRemoved?: number;
  /** Optional single-line primary summary derived from structured tool `details`. */
  presetPrimary?: string;
  /** Single-line dim metadata extracted from structured tool `details`. */
  presetMeta?: string;
  errorSnippet?: string;
}

export interface CompactSummaryParts {
  primary: string;
  secondaryDim?: string;
  diffCounts?: { added: number; removed: number };
  errorDetail?: string;
}

interface StringArraySummary {
  first: string;
  total: number;
}

export function collapseWhitespace(text: string): string {
  return stripAllEscapes(text).replace(/\s+/g, " ").trim();
}

function collapseBounded(text: string, limit = COMPACT_INSPECT_CHARS): string {
  return collapseWhitespace(text.slice(0, limit));
}

function extractFirstNonEmptyLine(rawText: string): string | undefined {
  for (const line of rawText.slice(0, COMPACT_ERROR_INSPECT_CHARS).split("\n")) {
    const cleaned = collapseBounded(line);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return undefined;
}

function formatCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatCompactChars(chars: number): string {
  const safe = Math.max(0, Math.round(chars));
  if (safe < 1000) return `${safe} chars`;
  if (safe < 100_000) return `${(safe / 1000).toFixed(1)}k chars`;
  return `${Math.round(safe / 1000)}k chars`;
}

function shortenUrl(raw: string): string {
  const cleaned = collapseBounded(raw);
  if (!cleaned) return "";

  const withoutScheme = cleaned.replace(/^https?:\/\//i, "");
  if (withoutScheme.length > 1 && withoutScheme.endsWith("/")) {
    return withoutScheme.slice(0, -1);
  }
  return withoutScheme;
}

function getFiniteNumber(source: unknown, key: string): number | undefined {
  const value = toRecord(source)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function getTrimmedString(source: unknown, key: string): string | undefined {
  const value = toRecord(source)[key];
  if (typeof value !== "string") return undefined;
  const cleaned = collapseBounded(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function summarizeStringArray(
  value: unknown,
  transform: (item: string) => string = collapseBounded,
): StringArraySummary | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;

  const scanLimit = Math.min(value.length, GENERIC_ARRAY_SCAN_LIMIT);
  for (let i = 0; i < scanLimit; i += 1) {
    const item = value[i];
    if (typeof item !== "string") continue;
    const formatted = transform(item);
    if (formatted) {
      return { first: formatted, total: value.length };
    }
  }
  return undefined;
}

function formatArraySummary(summary: StringArraySummary, quote = false): string {
  const lead = quote ? `"${summary.first}"` : summary.first;
  return summary.total > 1 ? `${lead} (+${summary.total - 1})` : lead;
}

function formatBashFailureTag(
  failure: Pick<BashCallOutcome, "exitCode" | "timedOut" | "aborted"> | undefined,
): string {
  if (!failure) return "(failed)";
  if (failure.exitCode !== undefined) return `(exit ${failure.exitCode})`;
  if (failure.timedOut) return "(timed out)";
  if (failure.aborted) return "(aborted)";
  return "(failed)";
}

/**
 * Parses `ask_user_question`'s `questions` field, tolerating both an array and a JSON-encoded
 * string from providers that double-encode nested parameters in replayed transcripts.
 */
function parseAskQuestions(args: unknown): Array<{ header: string; question: string }> {
  const raw = toRecord(args).questions;
  let list: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        list = JSON.parse(trimmed) as unknown;
      } catch {
        return [];
      }
    }
  }
  if (!Array.isArray(list)) return [];

  const limit = Math.min(list.length, ASK_MAX_QUESTIONS);
  const parsed: Array<{ header: string; question: string }> = [];
  for (let i = 0; i < limit; i += 1) {
    const rec = toRecord(list[i]);
    parsed.push({
      header: typeof rec.header === "string" ? collapseBounded(rec.header) : "",
      question: typeof rec.question === "string" ? collapseBounded(rec.question) : "",
    });
  }
  return parsed;
}

function stripRecommendedSuffix(text: string): string {
  return collapseBounded(text).replace(RECOMMENDED_SUFFIX, "").trim();
}

function formatAskAnswer(raw: unknown): string | undefined {
  const rec = toRecord(raw);
  const kind = typeof rec.kind === "string" ? rec.kind : "";
  const rawAnswer = typeof rec.answer === "string" ? collapseBounded(rec.answer) : "";

  if (kind === "option") {
    return rawAnswer ? stripRecommendedSuffix(rawAnswer) : undefined;
  }
  if (kind === "custom") {
    return rawAnswer ? `"${rawAnswer}"` : undefined;
  }
  if (kind === "multi") {
    const picks: string[] = [];
    if (Array.isArray(rec.selected)) {
      const limit = Math.min(rec.selected.length, ASK_MAX_SELECTED_LABELS);
      for (let i = 0; i < limit; i += 1) {
        const item = rec.selected[i];
        if (typeof item !== "string") continue;
        const cleaned = stripRecommendedSuffix(item);
        if (cleaned) picks.push(cleaned);
      }
    }
    if (rawAnswer) picks.push(`"${rawAnswer}"`);
    return picks.length > 0 ? picks.join(", ") : undefined;
  }
  return rawAnswer ? stripRecommendedSuffix(rawAnswer) : undefined;
}

function extractFirstCodeLine(rawCode: string): string {
  const snippet = rawCode.slice(0, COMPACT_CODE_INSPECT_CHARS);
  let fallback = "";
  for (const line of snippet.split("\n")) {
    const cleaned = collapseBounded(line);
    if (!cleaned) continue;
    if (!fallback) fallback = cleaned;
    if (
      cleaned.startsWith("//") ||
      cleaned.startsWith("/*") ||
      cleaned.startsWith("*") ||
      cleaned.startsWith("*/")
    ) {
      continue;
    }
    return cleaned;
  }
  return fallback;
}

function formatCodeSizeMeta(rawCode: string): string | undefined {
  if (!rawCode) return undefined;
  if (rawCode.length > COMPACT_CODE_LINE_SCAN_LIMIT) {
    return `(${Math.max(1, Math.round(rawCode.length / 1024))} KB)`;
  }
  const lines = countWriteContentLines(rawCode);
  return lines > 0 ? `(${formatCount(lines, "line", "lines")})` : undefined;
}

function extractAskUserQuestionSummary(
  details: Record<string, unknown>,
  rawOutput: string,
  isError: boolean,
  detailsError: string | undefined,
): CompactResultSummary {
  if (isError || detailsError) {
    return {
      isError: true,
      errorSnippet: extractFirstNonEmptyLine(rawOutput) ?? detailsError,
    };
  }
  if (!Array.isArray(details.answers) || typeof details.cancelled !== "boolean") {
    return { isError: false };
  }
  if (details.cancelled) {
    return { isError: false, presetMeta: "✗ no answer" };
  }

  const ordered = details.answers
    .slice(0, ASK_MAX_QUESTIONS)
    .map((entry, idx) => {
      const index = getFiniteNumber(entry, "questionIndex");
      return { entry, order: index ?? idx };
    })
    .sort((a, b) => a.order - b.order);

  const formatted = ordered
    .map((item) => formatAskAnswer(item.entry))
    .filter((value): value is string => Boolean(value));

  return {
    isError: false,
    presetMeta: formatted.length > 0 ? `✓ ${formatted.join(" · ")}` : "✓",
  };
}

function extractWebSearchSummary(
  details: Record<string, unknown>,
  rawOutput: string,
  isError: boolean,
  detailsError: string | undefined,
): CompactResultSummary {
  if (isError || detailsError) {
    return {
      isError: true,
      errorSnippet: detailsError ?? extractFirstNonEmptyLine(rawOutput),
    };
  }

  const totalResults = getFiniteNumber(details, "totalResults");
  if (totalResults === undefined) return { isError: false };

  const queryCount = getFiniteNumber(details, "queryCount");
  const successfulQueries = getFiniteNumber(details, "successfulQueries");
  const sourceText = formatCount(totalResults, "source", "sources");
  const hasPartialFailures =
    queryCount !== undefined &&
    queryCount > 1 &&
    successfulQueries !== undefined &&
    successfulQueries < queryCount;

  const meta = hasPartialFailures
    ? `${successfulQueries}/${queryCount} queries · ${sourceText}`
    : sourceText;
  return { isError: false, presetMeta: meta };
}

function extractFetchContentSummary(
  details: Record<string, unknown>,
  rawOutput: string,
  isError: boolean,
  detailsError: string | undefined,
): CompactResultSummary {
  if (isError || detailsError) {
    return {
      isError: true,
      errorSnippet: detailsError ?? extractFirstNonEmptyLine(rawOutput),
    };
  }

  const urlCount = getFiniteNumber(details, "urlCount");
  const successful = getFiniteNumber(details, "successful");
  const totalChars = getFiniteNumber(details, "totalChars");
  const title = getTrimmedString(details, "title");

  if (urlCount === 1) {
    const parts: string[] = [];
    if (title) parts.push(title);
    if (totalChars !== undefined && totalChars > 0) parts.push(formatCompactChars(totalChars));
    return { isError: false, presetMeta: parts.length > 0 ? parts.join(" · ") : undefined };
  }
  if (urlCount !== undefined && urlCount > 1) {
    const parts = [`${successful ?? urlCount}/${urlCount} URLs`];
    if (totalChars !== undefined && totalChars > 0) parts.push(formatCompactChars(totalChars));
    return { isError: false, presetMeta: parts.join(" · ") };
  }
  return { isError: false };
}

function extractGetSearchContentSummary(
  details: Record<string, unknown>,
  rawOutput: string,
  isError: boolean,
  detailsError: string | undefined,
): CompactResultSummary {
  if (isError || detailsError) {
    return {
      isError: true,
      errorSnippet: detailsError ?? extractFirstNonEmptyLine(rawOutput),
    };
  }

  const matchCount = getFiniteNumber(details, "matchCount");
  if (matchCount !== undefined) {
    return { isError: false, presetMeta: formatCount(matchCount, "match", "matches") };
  }
  const resultCount = getFiniteNumber(details, "resultCount");
  if (resultCount !== undefined) {
    return { isError: false, presetMeta: formatCount(resultCount, "result", "results") };
  }
  const contentLength = getFiniteNumber(details, "contentLength");
  if (contentLength !== undefined) {
    return { isError: false, presetMeta: formatCompactChars(contentLength) };
  }
  return { isError: false };
}

function extractAgentSummary(
  details: Record<string, unknown>,
  rawOutput: string,
  isError: boolean,
): CompactResultSummary {
  if (isError) {
    return { isError: true, errorSnippet: extractFirstNonEmptyLine(rawOutput) };
  }

  const status = typeof details.status === "string" ? details.status : undefined;
  if (status === "background") {
    const agentId = getTrimmedString(details, "agentId");
    return { isError: false, presetMeta: agentId ? `bg ${agentId}` : "background" };
  }
  if (status === "stopped") {
    return { isError: false, presetMeta: "stopped" };
  }
  if (status !== "completed" && status !== "steered") {
    return { isError: false };
  }

  const parts: string[] = [];
  const toolUses = getFiniteNumber(details, "toolUses");
  if (toolUses !== undefined && toolUses > 0) {
    parts.push(formatCount(toolUses, "tool", "tools"));
  }
  const tokens = getTrimmedString(details, "tokens");
  if (tokens) parts.push(tokens);
  if (parts.length === 0 && status === "steered") {
    parts.push("steered");
  }
  return { isError: false, presetMeta: parts.length > 0 ? parts.join(" · ") : undefined };
}

function extractCodemodeSummary(
  details: Record<string, unknown>,
  rawOutput: string,
  isError: boolean,
): CompactResultSummary {
  const calls = Array.isArray(details.calls) ? details.calls : undefined;
  let presetPrimary: string | undefined;
  let presetMeta: string | undefined;

  if (calls && calls.length > 0) {
    const countsByName = new Map<string, number>();
    let failedCalls = 0;
    const scanLimit = Math.min(calls.length, CODEMODE_MAX_CALLS_SCAN);
    for (let i = 0; i < scanLimit; i += 1) {
      const rec = toRecord(calls[i]);
      const name = getTrimmedString(rec, "name");
      if (name) {
        countsByName.set(name, (countsByName.get(name) ?? 0) + 1);
      }
      if (rec.status === "error") {
        failedCalls += 1;
      }
    }

    const totalText = formatCount(calls.length, "call", "calls");
    presetPrimary = failedCalls > 0 ? `${totalText} (${failedCalls} failed)` : totalText;

    const toolList = [...countsByName.entries()].map(([name, count]) =>
      count > 1 ? `${name} ×${count}` : name,
    );
    if (calls.length > scanLimit) {
      toolList.push("…");
    }
    if (toolList.length > 0) {
      presetMeta = toolList.join(", ");
    }
  }

  if (isError) {
    const head = rawOutput.slice(0, COMPACT_ERROR_INSPECT_CHARS);
    const stripped = head.replace(CODEMODE_SCRIPT_HEADER, "");
    return {
      isError: true,
      presetPrimary,
      errorSnippet: extractFirstNonEmptyLine(stripped) ?? extractFirstNonEmptyLine(head),
    };
  }
  return { isError: false, presetPrimary, presetMeta };
}

/** Extracts single-line result metadata and `details.error` status for preset tools. */
export function extractPresetResultSummary(
  toolName: string,
  resultDetails: unknown,
  rawOutput: string,
  isError: boolean,
): CompactResultSummary {
  const details = toRecord(resultDetails);
  const detailsError = getTrimmedString(details, "error");

  switch (toolName) {
    case "ask_user_question":
      return extractAskUserQuestionSummary(details, rawOutput, isError, detailsError);

    case "web_search":
      return extractWebSearchSummary(details, rawOutput, isError, detailsError);

    case "fetch_content":
      return extractFetchContentSummary(details, rawOutput, isError, detailsError);

    case "get_search_content":
      return extractGetSearchContentSummary(details, rawOutput, isError, detailsError);

    case "Agent":
      return extractAgentSummary(details, rawOutput, isError);

    case "codemode":
      return extractCodemodeSummary(details, rawOutput, isError);

    default:
      if (isError) {
        return { isError: true, errorSnippet: extractFirstNonEmptyLine(rawOutput) };
      }
      return { isError: false };
  }
}

function selectFieldFormatter(field: string): (item: string) => string {
  if (PATH_FIELDS.has(field)) {
    return (item: string) => shortenPath(collapseBounded(item));
  }
  if (URL_FIELDS.has(field)) {
    return shortenUrl;
  }
  return collapseBounded;
}

export function summarizeGenericArgs(args: unknown): string {
  const record = toRecord(args);

  for (const field of GENERIC_SUMMARY_FIELDS) {
    const value = record[field];
    const transform = selectFieldFormatter(field);

    if (typeof value === "string") {
      const formatted = transform(value);
      if (formatted) return formatted;
      continue;
    }

    const arraySummary = summarizeStringArray(value, transform);
    if (arraySummary) {
      return formatArraySummary(arraySummary);
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") {
      const cleaned = collapseBounded(value);
      if (cleaned) return `${key}=${cleaned}`;
    } else if (typeof value === "number" || typeof value === "boolean") {
      return `${key}=${String(value)}`;
    } else {
      const arraySummary = summarizeStringArray(value);
      if (arraySummary) return `${key}=${formatArraySummary(arraySummary)}`;
    }
  }
  return "";
}

export function buildCompactSummaryParts(
  toolName: string,
  args: unknown,
  isError: boolean,
  resultSummary: CompactResultSummary | undefined,
): CompactSummaryParts {
  const errorDetail = isError ? resultSummary?.errorSnippet : undefined;

  switch (toolName) {
    case "read": {
      const rawPath = getToolPathArg(args);
      if (rawPath && path.basename(rawPath) === "SKILL.md") {
        const parent = path.basename(path.dirname(rawPath)) || rawPath;
        return { primary: `[skill] ${collapseWhitespace(parent)}`, errorDetail };
      }

      const short = shortenPath(rawPath);
      const offset = getFiniteNumber(args, "offset");
      const limit = getFiniteNumber(args, "limit");
      let range = "";
      if (offset !== undefined || limit !== undefined) {
        const from = offset ?? 1;
        const to = limit !== undefined ? from + limit - 1 : undefined;
        range = to ? `:${from}-${to}` : `:${from}`;
      }
      return { primary: `${short || "..."}${range}`, errorDetail };
    }

    case "edit": {
      const short = shortenPath(getToolPathArg(args)) || "...";
      let secondaryDim: string | undefined;
      let diffCounts: { added: number; removed: number } | undefined;
      if (
        !isError &&
        resultSummary?.editAdded !== undefined &&
        resultSummary?.editRemoved !== undefined
      ) {
        secondaryDim = `(+${resultSummary.editAdded} -${resultSummary.editRemoved})`;
        diffCounts = { added: resultSummary.editAdded, removed: resultSummary.editRemoved };
      } else if (!isError) {
        const lines = getEditLineCount(args);
        if (lines > 0) {
          secondaryDim = `(${formatCount(lines, "line", "lines")})`;
        }
      }
      return { primary: short, secondaryDim, diffCounts, errorDetail };
    }

    case "write": {
      const short = shortenPath(getToolPathArg(args)) || "...";
      const content = getToolContentArg(args);
      const lines = content !== undefined ? countWriteContentLines(content) : 0;
      const secondaryDim =
        !isError && content !== undefined ? `(${formatCount(lines, "line", "lines")})` : undefined;
      return { primary: short, secondaryDim, errorDetail };
    }

    case "bash": {
      const description = collapseBounded(getStringField(args, "description") ?? "");
      const command = collapseBounded(getStringField(args, "command") ?? "");
      const primary = description || command || "...";
      const excerpt = command && command !== primary ? command : undefined;

      if (isError) {
        const tag = formatBashFailureTag(resultSummary?.bashFailure);
        const detail = resultSummary?.errorSnippet ? `${tag} · ${resultSummary.errorSnippet}` : tag;
        return { primary, errorDetail: detail };
      }
      return { primary, secondaryDim: excerpt };
    }

    case "grep": {
      const pattern = collapseBounded(getStringField(args, "pattern") ?? "");
      const shortPath = shortenPath(getToolPathArg(args));
      const parts: string[] = [];
      if (pattern) parts.push(`"${pattern}"`);
      if (shortPath) parts.push(`in ${shortPath}`);
      return { primary: parts.join(" "), errorDetail };
    }

    case "find": {
      const pattern = collapseBounded(getStringField(args, "pattern") ?? "");
      const shortPath = shortenPath(getToolPathArg(args));
      const parts: string[] = [];
      if (pattern) parts.push(pattern);
      if (shortPath) parts.push(`in ${shortPath}`);
      return { primary: parts.join(" "), errorDetail };
    }

    case "ls": {
      const shortPath = shortenPath(getToolPathArg(args)) || ".";
      return { primary: shortPath, errorDetail };
    }

    case "web_search": {
      const queriesSummary = summarizeStringArray(toRecord(args).queries);
      const singleQuery = collapseBounded(getStringField(args, "query") ?? "");
      let primary = "";
      if (queriesSummary) {
        primary = formatArraySummary(queriesSummary, true);
      } else if (singleQuery) {
        primary = `"${singleQuery}"`;
      }

      let secondaryDim = !isError ? resultSummary?.presetMeta : undefined;
      if (!isError && !secondaryDim) {
        const hints = [
          collapseBounded(getStringField(args, "provider") ?? ""),
          collapseBounded(getStringField(args, "recencyFilter") ?? ""),
        ].filter(Boolean);
        if (hints.length > 0) secondaryDim = hints.join(" · ");
      }
      return { primary, secondaryDim, errorDetail };
    }

    case "fetch_content": {
      const urlsSummary = summarizeStringArray(toRecord(args).urls, shortenUrl);
      const singleUrl = shortenUrl(getStringField(args, "url") ?? "");
      const primary = urlsSummary ? formatArraySummary(urlsSummary) : singleUrl;

      let secondaryDim = !isError ? resultSummary?.presetMeta : undefined;
      if (!isError && !secondaryDim) {
        const mode = collapseBounded(getStringField(args, "mode") ?? "");
        const prompt = collapseBounded(getStringField(args, "prompt") ?? "");
        if (mode && mode !== "readable") {
          secondaryDim = mode;
        } else if (prompt) {
          secondaryDim = prompt;
        }
      }
      return { primary, secondaryDim, errorDetail };
    }

    case "get_search_content": {
      const findSummary = summarizeStringArray(toRecord(args).findText);
      const findSingle = collapseBounded(getStringField(args, "findText") ?? "");
      const query = collapseBounded(getStringField(args, "query") ?? "");
      const url = shortenUrl(getStringField(args, "url") ?? "");
      const responseId = collapseBounded(getStringField(args, "responseId") ?? "");
      const offset = getFiniteNumber(args, "offset");

      let primary = "";
      if (findSummary) {
        primary = `find ${formatArraySummary(findSummary, true)}`;
      } else if (findSingle) {
        primary = `find "${findSingle}"`;
      } else if (query) {
        primary = `"${query}"`;
      } else if (url) {
        primary = url;
      } else if (responseId) {
        primary = `#${responseId.slice(0, RESPONSE_ID_PREFIX_CHARS)}`;
      }

      if (offset !== undefined && offset > 0) {
        primary = primary ? `${primary} @ ${offset}` : `offset=${offset}`;
      }

      let secondaryDim: string | undefined;
      if (!isError) {
        if (resultSummary?.presetMeta) {
          secondaryDim = resultSummary.presetMeta;
        } else if (responseId && !primary.startsWith("#")) {
          secondaryDim = `#${responseId.slice(0, RESPONSE_ID_PREFIX_CHARS)}`;
        }
      }
      return { primary, secondaryDim, errorDetail };
    }

    case "ask_user_question": {
      const questions = parseAskQuestions(args);
      const headers = questions.map((q) => q.header).filter(Boolean);
      const firstQuestion = questions.find((q) => q.question)?.question ?? "";
      const primary = headers.length > 0 ? headers.join(" · ") : firstQuestion;
      return {
        primary,
        secondaryDim: !isError ? resultSummary?.presetMeta : undefined,
        errorDetail,
      };
    }

    case "Agent": {
      const subagentType = collapseBounded(getStringField(args, "subagent_type") ?? "");
      const description = collapseBounded(getStringField(args, "description") ?? "");
      const prompt = collapseBounded(getStringField(args, "prompt") ?? "");
      const label = description || prompt;
      const primary = subagentType && label ? `${subagentType} · ${label}` : subagentType || label;

      let secondaryDim = !isError ? resultSummary?.presetMeta : undefined;
      if (!isError && !secondaryDim) {
        const name = collapseBounded(getStringField(args, "name") ?? "");
        const model = collapseBounded(getStringField(args, "model") ?? "");
        const hints = [name ? `@${name}` : "", model].filter(Boolean);
        if (hints.length > 0) secondaryDim = hints.join(" · ");
      }
      return { primary, secondaryDim, errorDetail };
    }

    case "process": {
      const action = collapseBounded(getStringField(args, "action") ?? "");
      const name = collapseBounded(getStringField(args, "name") ?? "");
      const id = collapseBounded(getStringField(args, "id") ?? "");
      const target = name || id;
      const primary = action && target ? `${action} ${target}` : action || target;

      let secondaryDim: string | undefined;
      if (!isError) {
        if (action === "start") {
          const command = collapseBounded(getStringField(args, "command") ?? "");
          if (command && command !== target) secondaryDim = command;
        } else if (action === "output") {
          const pattern = collapseBounded(getStringField(args, "pattern") ?? "");
          const tailLines = getFiniteNumber(args, "tailLines");
          if (pattern) secondaryDim = `"${pattern}"`;
          else if (tailLines !== undefined) secondaryDim = `tail ${tailLines}`;
        } else if (action === "write") {
          const input = collapseBounded(getStringField(args, "input") ?? "");
          if (input) secondaryDim = input;
        }
      }
      return { primary, secondaryDim, errorDetail };
    }

    case "TaskUpdate": {
      const taskId = collapseBounded(getStringField(args, "taskId") ?? "");
      const status = collapseBounded(getStringField(args, "status") ?? "");
      const subject = collapseBounded(getStringField(args, "subject") ?? "");
      const owner = collapseBounded(getStringField(args, "owner") ?? "");
      const idTag = taskId ? `#${taskId}` : "";

      let primary = idTag;
      if (status) {
        primary = idTag ? `${idTag} → ${status}` : status;
      } else if (subject) {
        primary = idTag ? `${idTag} ${subject}` : subject;
      }

      const secondaryParts: string[] = [];
      if (status && subject) secondaryParts.push(subject);
      if (owner) secondaryParts.push(`@${owner}`);
      const secondaryDim =
        !isError && secondaryParts.length > 0 ? secondaryParts.join(" · ") : undefined;
      return { primary, secondaryDim, errorDetail };
    }

    case "cron": {
      const action = collapseBounded(getStringField(args, "action") ?? "");
      const name = collapseBounded(getStringField(args, "name") ?? "");
      const jobId = collapseBounded(getStringField(args, "jobId") ?? "");
      const prompt = collapseBounded(getStringField(args, "prompt") ?? "");
      const target = name || jobId || prompt;
      const primary = action && target ? `${action} ${target}` : action || target;
      const schedule = collapseBounded(getStringField(args, "schedule") ?? "");
      return {
        primary,
        secondaryDim: !isError && schedule ? schedule : undefined,
        errorDetail,
      };
    }

    case "codemode": {
      if (resultSummary?.presetPrimary) {
        return {
          primary: resultSummary.presetPrimary,
          secondaryDim: !isError ? resultSummary.presetMeta : undefined,
          errorDetail,
        };
      }

      const rawCode = getStringField(args, "code") ?? "";
      const primary = extractFirstCodeLine(rawCode) || "script";
      const secondaryDim = !isError ? formatCodeSizeMeta(rawCode) : undefined;
      return { primary, secondaryDim, errorDetail };
    }

    default:
      return { primary: summarizeGenericArgs(args), errorDetail };
  }
}
