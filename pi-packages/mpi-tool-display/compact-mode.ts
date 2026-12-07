import * as path from "node:path";
import type { ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Box, Container, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stopBashSpinner } from "./bash-display.js";
import { registerCleanup, registerTimer } from "./disposable.js";
import { extractTextOutput, shortenPath, stripAllEscapes, toRecord } from "./render-utils.js";
import {
  countWriteContentLines,
  getEditLineCount,
  getStringField,
  getToolContentArg,
  getToolPathArg,
  parseBashFailure,
} from "./tool-summaries.js";
import type { BashCallOutcome } from "./types.js";

type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
type ResultRenderer = NonNullable<ToolDefinition["renderResult"]>;
type RenderTheme = Parameters<CallRenderer>[1] & {
  bg?(color: string, text: string): string;
  getBgAnsi?(color: string): string;
};
type ToolRenderContext = Parameters<CallRenderer>[2];

const COMPACT_RESULT_STATE_KEY = "mpiToolDisplayCompactResult";
const COMPACT_STARTED_AT_STATE_KEY = "mpiToolDisplayCompactStartedAt";
const COMPACT_TIMER_KEY_FIELD = "__mpiToolDisplayCompactTimerId";

const STATUS_BADGE_WIDTH = 4;
const MIN_TOOL_NAME_WIDTH = 5;
const COLUMN_GAP = 2;
const MIN_DURATION_GAP = 1;
const MIN_PRIMARY_SUMMARY_WIDTH = 12;
const MIN_HINT_WIDTH = 12;
const MIN_ERROR_SNIPPET_WIDTH = 6;
const ERROR_SPLIT_PRIMARY_RATIO = 0.5;
const COMPACT_COMMAND_INSPECT_CHARS = 512;
const RUNNING_TIMER_INTERVAL_MS = 1000;
const MS_PER_SECOND = 1000;
const TENTHS_DURATION_MAX_MS = 9950;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

/** Priority order when extracting a single-line summary from arbitrary tool arguments. */
const GENERIC_SUMMARY_FIELDS = [
  "description",
  "path",
  "file_path",
  "command",
  "cmd",
  "pattern",
  "query",
  "url",
  "name",
  "toolName",
  "task",
  "prompt",
  "message",
  "target",
  "id",
] as const;

interface CompactResultSummary {
  isError: boolean;
  bashFailure?: Pick<BashCallOutcome, "exitCode" | "timedOut" | "aborted">;
  editAdded?: number;
  editRemoved?: number;
  errorSnippet?: string;
}

interface CompactTimerState {
  startedAt: number;
  timer?: ReturnType<typeof setInterval>;
  unregisterCleanup?: () => void;
}

interface MouseEventLike {
  type: string;
  button: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MouseEventResultLike {
  handled?: boolean;
  render?: boolean;
}

const activeTimersById = new Map<string, CompactTimerState>();
let nextSyntheticTimerId = 0;

/** Fallback keys for tool render calls whose context omits `toolCallId`. */
const syntheticEntryKeyByState = new WeakMap<object, string>();
let nextSyntheticEntryId = 0;

function collapseWhitespace(text: string): string {
  return stripAllEscapes(text).replace(/\s+/g, " ").trim();
}

function getStateCarrier(
  context: ToolRenderContext | undefined,
): Record<string, unknown> | undefined {
  return context?.state && typeof context.state === "object" && !Array.isArray(context.state)
    ? (context.state as Record<string, unknown>)
    : undefined;
}

function getTimerKey(context: ToolRenderContext): string | undefined {
  if (typeof context.toolCallId === "string" && context.toolCallId.trim().length > 0) {
    return context.toolCallId;
  }
  const carrier = getStateCarrier(context);
  if (!carrier) return undefined;
  if (typeof carrier[COMPACT_TIMER_KEY_FIELD] !== "string") {
    carrier[COMPACT_TIMER_KEY_FIELD] = `compact:${++nextSyntheticTimerId}`;
  }
  return carrier[COMPACT_TIMER_KEY_FIELD] as string;
}

function stopTimerEntry(key: string | undefined, state: CompactTimerState | undefined): void {
  if (!state) return;
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = undefined;
  }
  if (key) {
    activeTimersById.delete(key);
  }
  state.unregisterCleanup?.();
  state.unregisterCleanup = undefined;
}

export function stopCompactTimer(toolCallId: string | undefined): void {
  if (!toolCallId) return;
  stopTimerEntry(toolCallId, activeTimersById.get(toolCallId));
}

export function clearCompactTimers(): void {
  for (const [key, state] of [...activeTimersById.entries()]) {
    stopTimerEntry(key, state);
  }
}

function formatWholeSeconds(totalSeconds: number): string {
  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  if (totalMinutes < MINUTES_PER_HOUR) {
    return `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const minutes = totalMinutes % MINUTES_PER_HOUR;
  return `${hours}h ${minutes}m`;
}

export function formatCompactDuration(durationMs: number): string {
  const clamped = Math.max(0, durationMs);
  if (clamped < MS_PER_SECOND) {
    return `${Math.round(clamped)}ms`;
  }
  if (clamped < TENTHS_DURATION_MAX_MS) {
    return `${(Math.round(clamped / 100) / 10).toFixed(1)}s`;
  }
  return formatWholeSeconds(Math.round(clamped / MS_PER_SECOND));
}

function formatRunningElapsed(elapsedMs: number): string {
  return formatWholeSeconds(Math.max(0, Math.floor(elapsedMs / MS_PER_SECOND)));
}

function readCompactResult(state: unknown): CompactResultSummary | undefined {
  const raw = toRecord(state)[COMPACT_RESULT_STATE_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  return raw as CompactResultSummary;
}

function countDiffChanges(diffText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed += 1;
    }
  }
  return { added, removed };
}

function extractFirstNonEmptyLine(rawText: string): string | undefined {
  for (const line of rawText.split("\n")) {
    const cleaned = collapseWhitespace(line);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return undefined;
}

function extractBashErrorSnippet(
  rawText: string,
  failure: Pick<BashCallOutcome, "exitCode" | "timedOut" | "aborted">,
): string | undefined {
  const nonEmpty = rawText
    .split("\n")
    .map((line) => collapseWhitespace(line))
    .filter((line) => line.length > 0);
  if (nonEmpty.length === 0) return undefined;
  const hasTrailingStatus = failure.exitCode !== undefined || failure.timedOut || failure.aborted;
  const candidates = hasTrailingStatus ? nonEmpty.slice(0, -1) : nonEmpty;
  if (candidates.length === 0) return undefined;
  return hasTrailingStatus ? candidates[candidates.length - 1] : candidates[0];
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

function getNumericArg(args: unknown, key: string): number | undefined {
  const value = toRecord(args)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function summarizeGenericArgs(args: unknown): string {
  const record = toRecord(args);
  for (const field of GENERIC_SUMMARY_FIELDS) {
    const value = record[field];
    if (typeof value !== "string") continue;
    const cleaned = collapseWhitespace(value.slice(0, COMPACT_COMMAND_INSPECT_CHARS));
    if (!cleaned) continue;
    if (field === "path" || field === "file_path") {
      return shortenPath(cleaned);
    }
    return cleaned;
  }

  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") {
      const cleaned = collapseWhitespace(value.slice(0, COMPACT_COMMAND_INSPECT_CHARS));
      if (cleaned) return `${key}=${cleaned}`;
    } else if (typeof value === "number" || typeof value === "boolean") {
      return `${key}=${String(value)}`;
    }
  }
  return "";
}

interface CompactSummaryParts {
  primary: string;
  secondaryDim?: string;
  errorDetail?: string;
}

function buildCompactSummaryParts(
  toolName: string,
  args: unknown,
  isError: boolean,
  resultSummary: CompactResultSummary | undefined,
): CompactSummaryParts {
  switch (toolName) {
    case "read": {
      const rawPath = getToolPathArg(args);
      if (rawPath && path.basename(rawPath) === "SKILL.md") {
        const parent = path.basename(path.dirname(rawPath)) || rawPath;
        return {
          primary: `[skill] ${collapseWhitespace(parent)}`,
          errorDetail: isError ? resultSummary?.errorSnippet : undefined,
        };
      }
      const short = shortenPath(rawPath);
      const offset = getNumericArg(args, "offset");
      const limit = getNumericArg(args, "limit");
      let range = "";
      if (offset !== undefined || limit !== undefined) {
        const from = offset ?? 1;
        const to = limit !== undefined ? from + limit - 1 : undefined;
        range = to ? `:${from}-${to}` : `:${from}`;
      }
      return {
        primary: `${short || "..."}${range}`,
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
    }

    case "edit": {
      const short = shortenPath(getToolPathArg(args)) || "...";
      let secondaryDim: string | undefined;
      if (
        !isError &&
        resultSummary?.editAdded !== undefined &&
        resultSummary?.editRemoved !== undefined
      ) {
        secondaryDim = `(+${resultSummary.editAdded} -${resultSummary.editRemoved})`;
      } else if (!isError) {
        const lines = getEditLineCount(args);
        if (lines > 0) {
          secondaryDim = `(${lines} ${lines === 1 ? "line" : "lines"})`;
        }
      }
      return {
        primary: short,
        secondaryDim,
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
    }

    case "write": {
      const short = shortenPath(getToolPathArg(args)) || "...";
      const content = getToolContentArg(args);
      const lines = content !== undefined ? countWriteContentLines(content) : 0;
      const secondaryDim =
        !isError && content !== undefined
          ? `(${lines} ${lines === 1 ? "line" : "lines"})`
          : undefined;
      return {
        primary: short,
        secondaryDim,
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
    }

    case "bash": {
      const description = collapseWhitespace(getStringField(args, "description") ?? "");
      const command = collapseWhitespace(
        (getStringField(args, "command") ?? "").slice(0, COMPACT_COMMAND_INSPECT_CHARS),
      );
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
      const pattern = collapseWhitespace(getStringField(args, "pattern") ?? "");
      const shortPath = shortenPath(getToolPathArg(args));
      const parts: string[] = [];
      if (pattern) parts.push(`"${pattern}"`);
      if (shortPath) parts.push(`in ${shortPath}`);
      return {
        primary: parts.join(" "),
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
    }

    case "find": {
      const pattern = collapseWhitespace(getStringField(args, "pattern") ?? "");
      const shortPath = shortenPath(getToolPathArg(args));
      const parts: string[] = [];
      if (pattern) parts.push(pattern);
      if (shortPath) parts.push(`in ${shortPath}`);
      return {
        primary: parts.join(" "),
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
    }

    case "ls": {
      const shortPath = shortenPath(getToolPathArg(args)) || ".";
      return {
        primary: shortPath,
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
    }

    default:
      return {
        primary: summarizeGenericArgs(args),
        errorDetail: isError ? resultSummary?.errorSnippet : undefined,
      };
  }
}

function resolveCompactStatus(
  isRunning: boolean,
  isError: boolean,
): { label: string; color: "warning" | "error" | "success" } {
  if (isRunning) return { label: "run ", color: "warning" };
  if (isError) return { label: "fail", color: "error" };
  return { label: "ok  ", color: "success" };
}

function resolveCompactDurationText(
  context: ToolRenderContext,
  isRunning: boolean,
  elapsedMs: number | undefined,
): string {
  if (isRunning) {
    return context.executionStarted && elapsedMs !== undefined
      ? `~ ${formatRunningElapsed(elapsedMs)}`
      : "";
  }
  const resolvedDuration = context.durationMs ?? elapsedMs;
  if (
    resolvedDuration !== undefined &&
    Number.isFinite(resolvedDuration) &&
    resolvedDuration >= 0
  ) {
    return formatCompactDuration(resolvedDuration);
  }
  return "";
}

function buildCompactRowLine(
  toolName: string,
  args: unknown,
  theme: RenderTheme,
  context: ToolRenderContext,
  width: number,
  elapsedMs: number | undefined,
): string {
  const safeWidth = Math.max(1, width);
  const requestedPad = Math.max(0, context.outputPad ?? 1);
  const pad = Math.min(requestedPad, Math.floor((safeWidth - 1) / 2));
  const leftPad = " ".repeat(pad);
  const innerWidth = Math.max(1, safeWidth - pad * 2);

  const resultSummary = readCompactResult(context.state);
  const isRunning = context.isPartial;
  const isError = !isRunning && (context.isError || resultSummary?.isError === true);
  const status = resolveCompactStatus(isRunning, isError);

  const cleanName = collapseWhitespace(toolName) || "tool";
  const paddedName =
    visibleWidth(cleanName) < MIN_TOOL_NAME_WIDTH
      ? cleanName + " ".repeat(MIN_TOOL_NAME_WIDTH - visibleWidth(cleanName))
      : cleanName;

  const statusStyled = theme.fg(status.color, status.label.padEnd(STATUS_BADGE_WIDTH));
  const nameStyled = theme.fg("toolTitle", theme.bold(paddedName));
  const prefixStyled = `${statusStyled}${" ".repeat(COLUMN_GAP)}${nameStyled}`;
  const prefixWidth = STATUS_BADGE_WIDTH + COLUMN_GAP + visibleWidth(paddedName);

  if (prefixWidth >= innerWidth) {
    return leftPad + truncateToWidth(prefixStyled, innerWidth, "");
  }

  const durationPlain = resolveCompactDurationText(context, isRunning, elapsedMs);
  const durationWidth = visibleWidth(durationPlain);

  const afterPrefix = innerWidth - prefixWidth;
  const showDuration = durationWidth > 0 && afterPrefix >= MIN_DURATION_GAP + durationWidth;
  const effectiveDurationPlain = showDuration ? durationPlain : "";
  const effectiveDurationWidth = showDuration ? durationWidth : 0;

  const summaryBudget = showDuration
    ? afterPrefix - effectiveDurationWidth - MIN_DURATION_GAP
    : afterPrefix;

  const summaryParts = buildCompactSummaryParts(toolName, args, isError, resultSummary);
  let middleStyled = "";
  let middleWidth = 0;

  if (summaryBudget >= COLUMN_GAP + 1) {
    const textBudget = summaryBudget - COLUMN_GAP;
    const built = formatSummarySegment(summaryParts, theme, textBudget);
    if (built.width > 0) {
      middleStyled = `${" ".repeat(COLUMN_GAP)}${built.styled}`;
      middleWidth = COLUMN_GAP + built.width;
    }
  }

  const leftTotalWidth = prefixWidth + middleWidth;
  if (!showDuration) {
    return `${leftPad}${prefixStyled}${middleStyled}`;
  }

  const rightGapWidth = Math.max(
    MIN_DURATION_GAP,
    innerWidth - leftTotalWidth - effectiveDurationWidth,
  );
  const durationStyled = theme.fg("dim", effectiveDurationPlain);
  return `${leftPad}${prefixStyled}${middleStyled}${" ".repeat(rightGapWidth)}${durationStyled}`;
}

function formatSummarySegment(
  parts: CompactSummaryParts,
  theme: RenderTheme,
  budget: number,
): { styled: string; width: number } {
  const primary = parts.primary;
  const errorDetail = parts.errorDetail;
  const secondaryDim = parts.secondaryDim;

  if (!primary && !errorDetail && !secondaryDim) {
    return { styled: "", width: 0 };
  }

  if (!primary && errorDetail) {
    const clipped = stripAllEscapes(truncateToWidth(errorDetail, budget, "…"));
    return { styled: theme.fg("error", clipped), width: visibleWidth(clipped) };
  }

  // On failure, reserve room for the error detail if the row is wide enough to carry both.
  if (errorDetail) {
    const primaryWidth = visibleWidth(primary);
    const errorPrefix = " ";
    const errorWidth = visibleWidth(errorDetail);
    if (primaryWidth + errorPrefix.length + errorWidth <= budget) {
      return {
        styled: `${theme.fg("accent", primary)}${errorPrefix}${theme.fg("error", errorDetail)}`,
        width: primaryWidth + errorPrefix.length + errorWidth,
      };
    }
    const maxPrimaryForSplit = Math.max(
      MIN_PRIMARY_SUMMARY_WIDTH,
      Math.floor(budget * ERROR_SPLIT_PRIMARY_RATIO),
    );
    const shownPrimary =
      primaryWidth <= maxPrimaryForSplit
        ? primary
        : stripAllEscapes(truncateToWidth(primary, maxPrimaryForSplit, "…"));
    const shownPrimaryWidth = visibleWidth(shownPrimary);
    const remainingForError = budget - shownPrimaryWidth - errorPrefix.length;
    if (remainingForError >= MIN_ERROR_SNIPPET_WIDTH) {
      const shownError = stripAllEscapes(truncateToWidth(errorDetail, remainingForError, "…"));
      const shownErrorWidth = visibleWidth(shownError);
      return {
        styled: `${theme.fg("accent", shownPrimary)}${errorPrefix}${theme.fg("error", shownError)}`,
        width: shownPrimaryWidth + errorPrefix.length + shownErrorWidth,
      };
    }
  }

  const shownPrimary =
    visibleWidth(primary) <= budget
      ? primary
      : stripAllEscapes(truncateToWidth(primary, budget, "…"));
  const shownPrimaryWidth = visibleWidth(shownPrimary);

  if (secondaryDim && shownPrimary === primary) {
    const gap = secondaryDim.startsWith("(") ? " " : "  ";
    const remaining = budget - shownPrimaryWidth - gap.length;
    const minSecondary = secondaryDim.startsWith("(") ? visibleWidth(secondaryDim) : MIN_HINT_WIDTH;
    if (remaining >= minSecondary) {
      const shownSecondary =
        visibleWidth(secondaryDim) <= remaining
          ? secondaryDim
          : stripAllEscapes(truncateToWidth(secondaryDim, remaining, "…"));
      const shownSecondaryWidth = visibleWidth(shownSecondary);
      return {
        styled: `${theme.fg("accent", shownPrimary)}${gap}${theme.fg("dim", shownSecondary)}`,
        width: shownPrimaryWidth + gap.length + shownSecondaryWidth,
      };
    }
  }

  return { styled: theme.fg("accent", shownPrimary), width: shownPrimaryWidth };
}

function wrapExpandedComponent(
  inner: Component,
  fullRenderShell: ToolRenderers["renderShell"],
  theme: RenderTheme,
  context: ToolRenderContext,
): Component {
  if (fullRenderShell === "self") {
    return inner;
  }
  const pad = Math.max(0, context.outputPad ?? 1);
  const bgFn =
    typeof theme.bg === "function"
      ? (text: string) => {
          const color = context.isPartial
            ? "toolPendingBg"
            : context.isError
              ? "toolErrorBg"
              : "toolSuccessBg";
          return theme.bg!(color, text);
        }
      : undefined;
  const box = new Box(pad, 0, bgFn);
  box.addChild(inner);
  return box;
}

const FALLBACK_PREVIEW_LINES = 10;

function renderFallbackResult(
  result: Parameters<ResultRenderer>[0],
  theme: RenderTheme,
  isError: boolean,
  expanded: boolean,
  context: ToolRenderContext | undefined,
): Component | undefined {
  const output = extractTextOutput(result);
  if (!output) {
    return undefined;
  }
  const color = isError ? "error" : "toolOutput";
  const lines = output.split("\n");
  const shown = expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
  const remaining = lines.length - shown.length;
  let text = shown.map((line) => theme.fg(color, line)).join("\n");
  if (remaining > 0) {
    const hint =
      context?.keyHint?.("app.tools.expand", "to expand") ?? theme.fg("muted", "ctrl+o to expand");
    text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${hint}${theme.fg("muted", ")")}`;
  }
  return new Text(text, 0, 0);
}

function renderExpandedFallbackResult(
  result: Parameters<ResultRenderer>[0],
  theme: RenderTheme,
  isError: boolean,
): Component {
  return renderFallbackResult(result, theme, isError, true, undefined) ?? new Container();
}

function makeCardBgFn(
  theme: RenderTheme,
  isPartial: boolean,
  isError: boolean,
): ((text: string) => string) | undefined {
  if (typeof theme.bg !== "function") return undefined;
  return (text: string) => {
    const color = isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg";
    return theme.bg!(color, text);
  };
}

function syncRunningTimer(
  entry: CompactToolEntry,
  context: ToolRenderContext,
  onTick: () => void,
): void {
  const timerKey = getTimerKey(context);
  const carrier = getStateCarrier(context);
  const existing = timerKey ? activeTimersById.get(timerKey) : undefined;
  const shouldTick = context.executionStarted && context.isPartial && !entry.expanded;

  if (!shouldTick) {
    const startedAt =
      existing?.startedAt ??
      (typeof carrier?.[COMPACT_STARTED_AT_STATE_KEY] === "number"
        ? (carrier[COMPACT_STARTED_AT_STATE_KEY] as number)
        : undefined);
    const measured =
      !context.isPartial && startedAt !== undefined
        ? Math.max(0, Date.now() - startedAt)
        : undefined;
    stopTimerEntry(timerKey, existing);
    entry.setElapsed(undefined, context.durationMs ?? measured);
    return;
  }

  let state = existing;
  if (!state && timerKey) {
    const previousStart =
      typeof carrier?.[COMPACT_STARTED_AT_STATE_KEY] === "number"
        ? (carrier[COMPACT_STARTED_AT_STATE_KEY] as number)
        : Date.now();
    if (carrier) {
      carrier[COMPACT_STARTED_AT_STATE_KEY] = previousStart;
    }
    state = { startedAt: previousStart };
    activeTimersById.set(timerKey, state);
  }

  if (state && !state.timer && typeof context.invalidate === "function") {
    const timer = setInterval(() => {
      entry.setElapsed(Date.now() - state!.startedAt);
      onTick();
    }, RUNNING_TIMER_INTERVAL_MS);
    timer.unref?.();
    state.timer = timer;
    const unregisterTimer = registerTimer(timer);
    const unregisterCleanup = registerCleanup(() => {
      if (timerKey && activeTimersById.get(timerKey) === state) {
        stopTimerEntry(timerKey, state);
      }
    });
    state.unregisterCleanup = () => {
      unregisterTimer();
      unregisterCleanup();
    };
  }

  const elapsed = state ? Math.max(0, Date.now() - state.startedAt) : 0;
  entry.setElapsed(elapsed);
}

function getEntryKey(context: ToolRenderContext): string {
  if (typeof context.toolCallId === "string" && context.toolCallId.trim().length > 0) {
    return context.toolCallId;
  }
  const carrier = getStateCarrier(context);
  if (carrier) {
    let key = syntheticEntryKeyByState.get(carrier);
    if (!key) {
      key = `anon:${++nextSyntheticEntryId}`;
      syntheticEntryKeyByState.set(carrier, key);
    }
    return key;
  }
  return `anon:${++nextSyntheticEntryId}`;
}

function hasVisibleAssistantContent(message: unknown): boolean {
  const content = toRecord(message).content;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    const rec = toRecord(block);
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim().length > 0) {
      return true;
    }
    if (
      rec.type === "thinking" &&
      typeof rec.thinking === "string" &&
      rec.thinking.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

function extractToolCallIds(message: unknown): string[] {
  const content = toRecord(message).content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    const rec = toRecord(block);
    if (rec.type === "toolCall" && typeof rec.id === "string" && rec.id.trim().length > 0) {
      ids.push(rec.id);
    }
  }
  return ids;
}

function isErrorOrAbortedStopReason(message: unknown): boolean {
  const stopReason = toRecord(message).stopReason;
  return stopReason === "error" || stopReason === "aborted";
}

class CompactToolEntry {
  readonly key: string;
  toolName: string;
  full: ToolRenderers;
  args: unknown;
  theme: RenderTheme;
  callContext: ToolRenderContext;
  stateRef: unknown;
  hasResult = false;
  result?: Parameters<ResultRenderer>[0];
  resultOptions?: Parameters<ResultRenderer>[1];
  resultContext?: ToolRenderContext;
  expanded = false;
  private lastGlobalExpanded = false;
  private elapsedMs?: number;
  private finalElapsedMs?: number;
  private expandedCallInner?: Component;
  private expandedResultInner?: Component;
  private lastExpandedCallWrapper?: Component;
  private lastExpandedResultWrapper?: Component;

  constructor(
    key: string,
    toolName: string,
    full: ToolRenderers,
    args: unknown,
    theme: RenderTheme,
    context: ToolRenderContext,
  ) {
    this.key = key;
    this.toolName = toolName;
    this.full = full;
    this.args = args;
    this.theme = theme;
    this.callContext = context;
    this.stateRef = context.state;
    this.expanded = context.expanded;
    this.lastGlobalExpanded = context.expanded;
  }

  updateCall(
    toolName: string,
    full: ToolRenderers,
    args: unknown,
    theme: RenderTheme,
    context: ToolRenderContext,
  ): void {
    const remounted = this.stateRef !== context.state;
    this.toolName = toolName;
    this.full = full;
    this.args = args;
    this.theme = theme;
    this.callContext = context;
    if (remounted) {
      this.stateRef = context.state;
      this.hasResult = false;
      this.result = undefined;
      this.resultOptions = undefined;
      this.resultContext = undefined;
      this.expanded = context.expanded;
      this.lastGlobalExpanded = context.expanded;
      this.expandedCallInner = undefined;
      this.expandedResultInner = undefined;
      this.lastExpandedCallWrapper = undefined;
      this.lastExpandedResultWrapper = undefined;
      this.fullCallInner = undefined;
      this.fullResultInner = undefined;
      this.lastFullCardContainer = undefined;
      return;
    }
    this.syncGlobalExpanded(context.expanded);
  }

  updateResult(
    result: Parameters<ResultRenderer>[0],
    options: Parameters<ResultRenderer>[1],
    theme: RenderTheme,
    context: ToolRenderContext,
  ): void {
    this.hasResult = true;
    this.result = result;
    this.resultOptions = options;
    this.resultContext = context;
    this.theme = theme;
    this.syncGlobalExpanded(options.expanded);

    const isError = context.isError || toRecord(result).isError === true;
    if (!options.isPartial) {
      const carrier = getStateCarrier(context);
      if (carrier) {
        const rawOutput = extractTextOutput(result);
        const summary: CompactResultSummary = { isError };
        if (this.toolName === "bash" && isError) {
          const failure = parseBashFailure(rawOutput);
          summary.bashFailure = failure;
          summary.errorSnippet = extractBashErrorSnippet(rawOutput, failure);
        } else if (this.toolName === "edit" && !isError) {
          const details = toRecord(result.details);
          if (typeof details.diff === "string") {
            const counts = countDiffChanges(details.diff);
            summary.editAdded = counts.added;
            summary.editRemoved = counts.removed;
          }
        } else if (isError) {
          summary.errorSnippet = extractFirstNonEmptyLine(rawOutput);
        }
        carrier[COMPACT_RESULT_STATE_KEY] = summary;
      }
    }
  }

  private syncGlobalExpanded(nextGlobalExpanded: boolean): void {
    if (nextGlobalExpanded !== this.lastGlobalExpanded) {
      this.lastGlobalExpanded = nextGlobalExpanded;
      this.expanded = nextGlobalExpanded;
    }
  }

  setElapsed(elapsedMs?: number, finalElapsedMs?: number): void {
    if (elapsedMs !== undefined) {
      this.elapsedMs = elapsedMs;
      return;
    }
    this.elapsedMs = undefined;
    if (this.finalElapsedMs === undefined && finalElapsedMs !== undefined) {
      this.finalElapsedMs = finalElapsedMs;
    }
  }

  private renderExpandedCall(width: number, invalidateGroup: () => void): readonly string[] {
    const expandedCallContext: ToolRenderContext = {
      ...this.callContext,
      expanded: true,
      lastComponent: this.expandedCallInner,
      invalidate: () => {
        this.callContext.invalidate?.();
        invalidateGroup();
      },
    };
    const callInner = this.full.renderCall
      ? this.full.renderCall(this.args, this.theme as never, expandedCallContext)
      : new Text(this.theme.fg("toolTitle", this.theme.bold(this.toolName)), 0, 0);
    this.expandedCallInner = callInner;
    const callWrapper = wrapExpandedComponent(
      callInner,
      this.full.renderShell,
      this.theme,
      expandedCallContext,
    );
    this.lastExpandedCallWrapper = callWrapper;
    return callWrapper.render(width);
  }

  private renderExpandedResult(width: number, invalidateGroup: () => void): readonly string[] {
    if (!this.hasResult || !this.result || !this.resultContext || !this.resultOptions) {
      this.lastExpandedResultWrapper = undefined;
      return [];
    }

    const isError = this.resultContext.isError || toRecord(this.result).isError === true;
    const expandedResultContext: ToolRenderContext = {
      ...this.resultContext,
      expanded: true,
      lastComponent: this.expandedResultInner,
      invalidate: () => {
        this.resultContext?.invalidate?.();
        invalidateGroup();
      },
    };
    const expandedOptions = { ...this.resultOptions, expanded: true };
    const resultInner = this.full.renderResult
      ? this.full.renderResult(
          this.result,
          expandedOptions,
          this.theme as never,
          expandedResultContext,
        )
      : renderExpandedFallbackResult(this.result, this.theme, isError);
    this.expandedResultInner = resultInner;
    const resultWrapper = wrapExpandedComponent(
      resultInner,
      this.full.renderShell,
      this.theme,
      expandedResultContext,
    );
    this.lastExpandedResultWrapper = resultWrapper;
    return resultWrapper.render(width);
  }

  renderLines(width: number, invalidateGroup: () => void): string[] {
    if (!this.expanded) {
      this.lastExpandedCallWrapper = undefined;
      this.lastExpandedResultWrapper = undefined;
      const duration = this.callContext.isPartial ? this.elapsedMs : this.finalElapsedMs;
      return [
        buildCompactRowLine(
          this.toolName,
          this.args,
          this.theme,
          this.callContext,
          width,
          duration,
        ),
      ];
    }

    stopCompactTimer(getTimerKey(this.callContext));
    return [
      ...this.renderExpandedCall(width, invalidateGroup),
      ...this.renderExpandedResult(width, invalidateGroup),
    ];
  }

  private fullCallInner?: Component;
  private fullResultInner?: Component;
  private lastFullCardContainer?: Component;

  renderFullCard(width: number): readonly string[] {
    const callContext: ToolRenderContext = {
      ...this.callContext,
      lastComponent: this.fullCallInner,
    };
    const callInner = this.full.renderCall
      ? this.full.renderCall(this.args, this.theme as never, callContext)
      : new Text(this.theme.fg("toolTitle", this.theme.bold(this.toolName)), 0, 0);
    this.fullCallInner = callInner;

    let resultInner: Component | undefined;
    if (this.hasResult && this.result && this.resultContext && this.resultOptions) {
      const isError = this.resultContext.isError || toRecord(this.result).isError === true;
      const resultContext: ToolRenderContext = {
        ...this.resultContext,
        lastComponent: this.fullResultInner,
      };
      resultInner = this.full.renderResult
        ? this.full.renderResult(
            this.result,
            this.resultOptions,
            this.theme as never,
            resultContext,
          )
        : renderFallbackResult(
            this.result,
            this.theme,
            isError,
            this.resultOptions.expanded,
            resultContext,
          );
      this.fullResultInner = resultInner;
    }

    if (this.full.renderShell === "self") {
      const container = new Container();
      container.addChild(callInner);
      if (resultInner) container.addChild(resultInner);
      this.lastFullCardContainer = container;
      return container.render(width);
    }

    const pad = Math.max(0, this.callContext.outputPad ?? 1);
    const isError = this.resultContext
      ? this.resultContext.isError || toRecord(this.result).isError === true
      : this.callContext.isError;
    const isPartial = this.resultOptions
      ? this.resultOptions.isPartial
      : this.callContext.isPartial;
    const box = new Box(pad, 1, makeCardBgFn(this.theme, isPartial, isError));
    box.addChild(callInner);
    if (resultInner) box.addChild(resultInner);
    this.lastFullCardContainer = box;
    return box.render(width);
  }

  forwardMouseToFullCard(event: MouseEventLike): MouseEventResultLike | undefined {
    if (this.full.renderShell !== "self" || !this.lastFullCardContainer) {
      return undefined;
    }
    const handler = (
      this.lastFullCardContainer as Component & {
        handleMouse?: (ev: MouseEventLike) => MouseEventResultLike | undefined;
      }
    ).handleMouse;
    return typeof handler === "function"
      ? handler.call(this.lastFullCardContainer, event)
      : undefined;
  }

  forwardMouseToExpanded(
    event: MouseEventLike,
    localY: number,
    entryHeight: number,
  ): MouseEventResultLike | undefined {
    if (!this.expanded) return undefined;
    const wrappers = [this.lastExpandedCallWrapper, this.lastExpandedResultWrapper].filter(
      (w): w is Component => w !== undefined,
    );
    let offset = 0;
    for (const wrapper of wrappers) {
      const wrapperLines = wrapper.render(event.width);
      const height = wrapperLines.length;
      if (localY >= offset && localY < offset + height) {
        const handler = (
          wrapper as Component & {
            handleMouse?: (ev: MouseEventLike) => MouseEventResultLike | undefined;
          }
        ).handleMouse;
        if (typeof handler === "function") {
          const handled = handler.call(wrapper, {
            ...event,
            y: localY - offset,
            height,
          });
          if (handled) return handled;
        }
        break;
      }
      offset += height;
      if (offset >= entryHeight) break;
    }
    return undefined;
  }
}

interface GroupRowRange {
  entry: CompactToolEntry;
  startRow: number;
  endRow: number;
}

const SGR_SEQUENCE = /\x1b\[[0-9;]*m/g;

function isTerminalImageLine(line: string): boolean {
  return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

/**
 * Fills one hovered row with `selectedBg` and re-opens the background after every inner SGR
 * sequence so existing foreground colors survive across the row.
 */
function paintHoveredRow(line: string, width: number, theme: RenderTheme): string {
  if (typeof theme.bg !== "function" || isTerminalImageLine(line)) return line;
  const open = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi("selectedBg") : undefined;
  if (typeof theme.getBgAnsi === "function" && !open) return line;
  const pad = Math.max(0, width - visibleWidth(line));
  const filled = pad > 0 ? line + " ".repeat(pad) : line;
  if (!open) {
    return theme.bg("selectedBg", filled);
  }
  return theme.bg(
    "selectedBg",
    filled.replace(SGR_SEQUENCE, (sequence) => `${sequence}${open}`),
  );
}

/**
 * Only MixCode's TUI tracks hover targets and dispatches leave moves (`move(-1, -1)`). Upstream Pi
 * forwards passive moves without a leave signal, so painting row hover there leaves the highlight
 * stuck on the last touched row. Checking `MIXCODE_PID` alongside `MIXCODE` also avoids inheriting
 * MixCode's env when an upstream `pi` process is spawned inside a MixCode bash shell.
 */
export function supportsPointerHoverLeave(
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
): boolean {
  const raw = env.MIXCODE?.trim().toLowerCase();
  if (!raw || raw === "0" || raw === "false" || raw === "off") {
    return false;
  }
  const mixcodePid = env.MIXCODE_PID?.trim();
  return !mixcodePid || mixcodePid === String(pid);
}

/**
 * Renders consecutive compact tool calls with 0 blank lines between rows. Pointer hover highlights
 * the single entry under the cursor when the host supports hover leave, and left-clicking toggles
 * that entry's expanded view in place.
 */
class CompactToolGroupView implements Component {
  private readonly group: CompactToolGroup;
  private readonly pointerHoverEnabled: () => boolean;
  private rowRanges: GroupRowRange[] = [];
  private hoveredEntryKey: string | undefined;

  constructor(group: CompactToolGroup, pointerHoverEnabled: () => boolean) {
    this.group = group;
    this.pointerHoverEnabled = pointerHoverEnabled;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const lines: string[] = [];
    this.rowRanges = [];
    const allowHover = this.pointerHoverEnabled();
    if (!allowHover) {
      this.hoveredEntryKey = undefined;
    }
    for (const entry of this.group.entries) {
      const startRow = lines.length;
      const entryLines = entry.renderLines(width, () => this.group.invalidateLeader());
      const hovered = allowHover && this.hoveredEntryKey === entry.key;
      for (const line of entryLines) {
        lines.push(hovered ? paintHoveredRow(line, width, entry.theme) : line);
      }
      this.rowRanges.push({ entry, startRow, endRow: lines.length });
    }
    return lines;
  }

  handleMouse(event: MouseEventLike): MouseEventResultLike | undefined {
    // Consume passive moves only when the host dispatches leave moves (`move(-1, -1)`), so
    // MixCode gets single-row hover without leaving a stuck highlight on upstream Pi.
    if (event.type === "move" && event.button === "none") {
      if (!this.pointerHoverEnabled()) {
        if (this.hoveredEntryKey !== undefined) {
          this.hoveredEntryKey = undefined;
          this.group.invalidateLeader();
        }
        return undefined;
      }
      const inside =
        event.x >= 0 && event.x < event.width && event.y >= 0 && event.y < event.height;
      const hit = inside
        ? this.rowRanges.find((range) => event.y >= range.startRow && event.y < range.endRow)
        : undefined;
      const nextHoveredKey = hit?.entry.key;
      const changed = nextHoveredKey !== this.hoveredEntryKey;
      this.hoveredEntryKey = nextHoveredKey;
      if (changed) {
        this.group.invalidateLeader();
      }
      return { handled: true, render: changed };
    }

    const hit = this.rowRanges.find((range) => event.y >= range.startRow && event.y < range.endRow);
    if (!hit) return undefined;

    if (hit.entry.expanded) {
      const forwarded = hit.entry.forwardMouseToExpanded(
        event,
        event.y - hit.startRow,
        hit.endRow - hit.startRow,
      );
      if (forwarded) return forwarded;
    }

    if (event.type !== "click" || event.button !== "left") {
      return undefined;
    }
    if (!hit.entry.hasResult) {
      return undefined;
    }

    hit.entry.expanded = !hit.entry.expanded;
    if (!hit.entry.expanded && hit.entry.toolName === "bash") {
      stopBashSpinner(hit.entry.callContext.toolCallId);
    }
    this.group.invalidateLeader();
    return { handled: true, render: true };
  }
}

/** Renders one entry in standard (non-compact) mode while staying live-switchable. */
class FullToolCardView implements Component {
  private readonly entry: CompactToolEntry;

  constructor(entry: CompactToolEntry) {
    this.entry = entry;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    return this.entry.renderFullCard(width);
  }

  handleMouse(event: MouseEventLike): MouseEventResultLike | undefined {
    return this.entry.forwardMouseToFullCard(event);
  }
}

class CompactToolGroup {
  readonly id: string;
  readonly entries: CompactToolEntry[] = [];
  readonly entryByKey = new Map<string, CompactToolEntry>();
  readonly view: CompactToolGroupView;

  constructor(id: string, pointerHoverEnabled: () => boolean = supportsPointerHoverLeave) {
    this.id = id;
    this.view = new CompactToolGroupView(this, pointerHoverEnabled);
  }

  isLeader(entry: CompactToolEntry): boolean {
    return this.entries[0] === entry;
  }

  invalidateLeader(): void {
    this.entries[0]?.callContext.invalidate?.();
  }
}

/**
 * Coordinates consecutive compact tool calls within a single extension instance so adjacent tool
 * calls render back-to-back with zero blank rows between them, while non-tool content (assistant
 * text, thinking, user messages, notices) cleanly starts a fresh group below.
 */
export class CompactToolGroupCoordinator {
  private readonly groupIdByToolCallId = new Map<string, string>();
  private readonly groupsById = new Map<string, CompactToolGroup>();
  private activeLiveGroupId: string | undefined;
  private currentAssistantMsgSealed = false;
  private nextGroupSeq = 0;

  private allocateGroupId(prefix: "replay" | "live"): string {
    return `${prefix}:${++this.nextGroupSeq}`;
  }

  sealLiveGroup(): void {
    this.activeLiveGroupId = undefined;
  }

  reset(): void {
    this.groupIdByToolCallId.clear();
    this.groupsById.clear();
    this.activeLiveGroupId = undefined;
    this.currentAssistantMsgSealed = false;
  }

  /** Invalidates every mounted tool row so runtime config changes repaint existing rows live. */
  invalidateAll(): void {
    for (const group of this.groupsById.values()) {
      for (const entry of group.entries) {
        entry.callContext.invalidate?.();
      }
    }
  }

  /**
   * Pre-assigns deterministic group boundaries from the session branch before Pi replays
   * historical `ToolExecutionComponent` rows.
   */
  syncBranch(entries: ReadonlyArray<unknown>): void {
    this.reset();
    let openGroupId: string | undefined;

    for (const rawEntry of entries) {
      const entry = toRecord(rawEntry);
      const entryType = entry.type;
      if (entryType === "compaction" || entryType === "branch_summary" || entryType === "usage") {
        openGroupId = undefined;
        continue;
      }
      if (entryType === "custom_message") {
        if (entry.display !== false) {
          openGroupId = undefined;
        }
        continue;
      }
      if (entryType !== "message") {
        continue;
      }

      const message = toRecord(entry.message);
      const role = message.role;
      if (role === "toolResult") {
        continue;
      }
      if (role !== "assistant") {
        openGroupId = undefined;
        continue;
      }

      if (hasVisibleAssistantContent(message)) {
        openGroupId = undefined;
      }
      const toolCallIds = extractToolCallIds(message);
      if (toolCallIds.length > 0) {
        openGroupId ??= this.allocateGroupId("replay");
        for (const id of toolCallIds) {
          this.groupIdByToolCallId.set(id, openGroupId);
        }
      }
      if (toolCallIds.length === 0 || isErrorOrAbortedStopReason(message)) {
        openGroupId = undefined;
      }
    }

    this.activeLiveGroupId = openGroupId;
  }

  onMessageStart(message: unknown): void {
    const rec = toRecord(message);
    if (rec.role === "user") {
      this.sealLiveGroup();
      return;
    }
    if (rec.role === "custom") {
      if (rec.display !== false) {
        this.sealLiveGroup();
      }
      return;
    }
    if (rec.role === "assistant") {
      this.currentAssistantMsgSealed = false;
      if (hasVisibleAssistantContent(rec)) {
        this.sealLiveGroup();
        this.currentAssistantMsgSealed = true;
      }
    }
  }

  private recordAssistantToolCalls(message: Record<string, unknown>): string[] {
    if (!this.currentAssistantMsgSealed && hasVisibleAssistantContent(message)) {
      this.sealLiveGroup();
      this.currentAssistantMsgSealed = true;
    }

    const toolCallIds = extractToolCallIds(message);
    for (const id of toolCallIds) {
      if (!this.groupIdByToolCallId.has(id)) {
        this.activeLiveGroupId ??= this.allocateGroupId("live");
        this.groupIdByToolCallId.set(id, this.activeLiveGroupId);
      }
    }
    return toolCallIds;
  }

  onMessageUpdate(message: unknown): void {
    const rec = toRecord(message);
    if (rec.role !== "assistant") return;
    this.recordAssistantToolCalls(rec);
  }

  onMessageEnd(message: unknown): void {
    const rec = toRecord(message);
    if (rec.role !== "assistant") return;
    const toolCallIds = this.recordAssistantToolCalls(rec);
    if (toolCallIds.length === 0 || isErrorOrAbortedStopReason(rec)) {
      this.sealLiveGroup();
    }
  }

  onAgentEnd(): void {
    this.sealLiveGroup();
  }

  resolveGroup(entryKey: string): CompactToolGroup {
    let groupId = this.groupIdByToolCallId.get(entryKey);
    if (!groupId) {
      this.activeLiveGroupId ??= this.allocateGroupId("live");
      groupId = this.activeLiveGroupId;
      this.groupIdByToolCallId.set(entryKey, groupId);
    }

    let group = this.groupsById.get(groupId);
    if (!group) {
      group = new CompactToolGroup(groupId);
      this.groupsById.set(groupId, group);
    }
    return group;
  }
}

/**
 * Wraps a tool's resolved renderers with a live-switchable self-shell wrapper.
 * When `isCompactMode()` is true, consecutive tool calls coalesce into the first call's self-shell
 * container with zero blank lines between rows and per-row hover/click expansion.
 * When `isCompactMode()` is false, each tool renders its full card directly, so toggling settings
 * and calling `coordinator.invalidateAll()` updates already-rendered rows without `/reload`.
 */
export function wrapCompactToolRenderers(
  toolName: string,
  full: ToolRenderers,
  coordinator?: CompactToolGroupCoordinator,
  isCompactMode: () => boolean = () => true,
): ToolRenderers {
  const standaloneGroups = coordinator ? undefined : new Map<string, CompactToolGroup>();
  const resolveGroup = (entryKey: string): CompactToolGroup => {
    if (coordinator) {
      return coordinator.resolveGroup(entryKey);
    }
    let group = standaloneGroups!.get(entryKey);
    if (!group) {
      group = new CompactToolGroup(entryKey);
      standaloneGroups!.set(entryKey, group);
    }
    return group;
  };
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const castTheme = theme as RenderTheme;
      const entryKey = getEntryKey(context);
      const group = resolveGroup(entryKey);

      let entry = group.entryByKey.get(entryKey);
      if (!entry) {
        entry = new CompactToolEntry(entryKey, toolName, full, args, castTheme, context);
        group.entryByKey.set(entryKey, entry);
        group.entries.push(entry);
      } else {
        entry.updateCall(toolName, full, args, castTheme, context);
      }

      if (!isCompactMode()) {
        stopCompactTimer(getTimerKey(context));
        return new FullToolCardView(entry);
      }

      if (!entry.expanded && toolName === "bash") {
        stopBashSpinner(context.toolCallId);
      }
      syncRunningTimer(entry, context, () => group.invalidateLeader());

      if (group.isLeader(entry)) {
        return group.view;
      }
      // Followers emit zero lines so ToolExecutionComponent skips its gap row; repaint leader.
      group.invalidateLeader();
      return new Container();
    },

    renderResult(result, options, theme, context) {
      const castTheme = theme as RenderTheme;
      const entryKey = getEntryKey(context);
      const group = resolveGroup(entryKey);
      const entry = group.entryByKey.get(entryKey);
      if (!entry) {
        if (!isCompactMode()) {
          const isError = context.isError || toRecord(result).isError === true;
          return full.renderResult
            ? full.renderResult(result, options, theme, context)
            : (renderFallbackResult(result, castTheme, isError, options.expanded, context) ??
                new Container());
        }
        return new Container();
      }
      entry.updateResult(result, options, castTheme, context);
      if (isCompactMode() && !group.isLeader(entry)) {
        group.invalidateLeader();
      }
      return new Container();
    },
  };
}
