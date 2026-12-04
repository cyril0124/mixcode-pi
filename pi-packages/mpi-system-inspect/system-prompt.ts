/**
 * Effective system prompt extraction and section breakdown formatting.
 *
 * Replays recorded system messages from the session transcript so sections
 * written by `before_agent_start` handlers are included, then decomposes the
 * rendered prompt into exact contiguous rows for the token breakdown footer.
 */
import {
  contentText,
  getCurrentSystemMessage,
  getSystemMessageText,
  type TranscriptMessages,
} from "@earendil-works/pi-ai";
import { renderTokenBreakdown } from "./token-breakdown.js";

/** One named contiguous fragment of the final system prompt. */
export interface SystemPromptSection {
  name: string;
  /** Exact prompt bytes owned by this section; sections concatenate to the prompt. */
  text: string;
}

/** The prompt the provider receives, with the display rows that decompose it. */
export interface EffectiveSystemPrompt {
  /** Exact text after every recorded section patch is replayed. */
  text: string;
  /** Rows whose texts concatenate to `text`, for the section breakdown footer. */
  sections: SystemPromptSection[];
}

/** One `<project_instructions path="...">...</project_instructions>` block of the project group. */
const PROJECT_FILE_ROW_RE =
  /<project_instructions path="([^"]*)">[\s\S]*?<\/project_instructions>\n\n?/g;

/**
 * Leading system prompt of a transcript with all recorded section patches
 * replayed, or undefined before the first system message is recorded.
 */
export function getEffectiveSystemPrompt(
  messages: TranscriptMessages,
): EffectiveSystemPrompt | undefined {
  const message = getCurrentSystemMessage(messages);
  if (!message) return undefined;
  const content = contentText(message.content);
  // One row group per section value; a group is split further only for display
  // (one row per project file), and its rows stay contiguous in the footer.
  const groups: SystemPromptSection[][] = [];
  for (const [name, value] of Object.entries(message.sections ?? {})) {
    if (typeof value === "string") groups.push(sectionRowsForValue(name, value));
  }
  return { text: getSystemMessageText(message), sections: displayRows(content, groups) };
}

/**
 * Display rows for one replayed section value.
 *
 * Splits slice the original text rather than trimming it, keeping concatenation exact.
 */
export function sectionRowsForValue(name: string, text: string): SystemPromptSection[] {
  const files = name === "project_context" ? [...text.matchAll(PROJECT_FILE_ROW_RE)] : [];
  if (files.length === 0) return [{ name, text }];

  const rows: SystemPromptSection[] = [];
  let cursor = 0;
  for (const file of files) {
    const start = file.index ?? cursor;
    rows.push({ name: `${name} (frame)`, text: text.slice(cursor, start) });
    rows.push({
      name: `${name}: ${file[1] ?? ""}`,
      text: text.slice(start, start + file[0].length),
    });
    cursor = start + file[0].length;
  }
  rows.push({ name: `${name} (frame)`, text: text.slice(cursor) });
  return rows;
}

/**
 * Render the section breakdown footer for a system prompt.
 *
 * Per-turn extension overrides commonly wrap the base prompt with extra text,
 * so the delta becomes prefix/suffix rows and totals stay over the effective
 * prompt. When the base cannot be located inside the effective prompt, the
 * table describes the assembled base with a note line saying so.
 */
export function renderSystemPromptSectionStats(
  sections: readonly SystemPromptSection[],
  effectivePrompt: string,
): string {
  const assembled = sections.map((section) => section.text).join("");
  const rows = [...sections];
  let totalText = assembled;
  let mismatchNote: string | undefined;
  if (effectivePrompt !== assembled) {
    const baseAt = effectivePrompt.indexOf(assembled);
    if (baseAt === -1) {
      mismatchNote =
        "(describes the assembled base prompt; effective prompt differs - extension override or format drift)";
    } else {
      const prefix = effectivePrompt.slice(0, baseAt);
      const suffix = effectivePrompt.slice(baseAt + assembled.length);
      if (prefix) rows.unshift({ name: "(extension override prefix)", text: prefix });
      if (suffix) rows.push({ name: "(extension override suffix)", text: suffix });
      totalText = effectivePrompt;
    }
  }

  return renderTokenBreakdown(
    "System prompt section breakdown (token estimates are heuristic: ~4 chars/token, ~1/CJK char):",
    rows,
    totalText,
    mismatchNote ? [mismatchNote] : [],
  );
}

/** Render the full system prompt report from transcript messages or fallback prompt. */
export function renderSystemPromptText(
  messages: TranscriptMessages,
  fallbackSystemPrompt: string,
): string {
  const effective = getEffectiveSystemPrompt(messages);
  let text = effective?.text ?? fallbackSystemPrompt;
  if (effective) text += renderSystemPromptSectionStats(effective.sections, text);
  return text;
}

/**
 * Rows whose texts concatenate to the rendered prompt.
 *
 * `getSystemMessageText` renders content first, then every non-empty section,
 * joining the parts with a blank line. The separator belongs to the first
 * surviving row of each section so the footer rows stay an exact decomposition.
 */
function displayRows(
  content: string,
  groups: readonly SystemPromptSection[][],
): SystemPromptSection[] {
  const parts: SystemPromptSection[] =
    content.length === 0 ? [] : [{ name: "content", text: content }];
  for (const group of groups) {
    let groupHasRow = false;
    for (const row of group) {
      if (row.text.length === 0) continue;
      const needsSeparator = !groupHasRow && parts.length > 0;
      parts.push(needsSeparator ? { ...row, text: `\n\n${row.text}` } : row);
      groupHasRow = true;
    }
  }
  return parts;
}
