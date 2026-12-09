// +---------------------------------------------------------------------------+
// |  mpi-ctl core logic                                                       |
// |  Pure helpers: instance snapshot reader, current session info formatting, |
// |  @tab autocomplete wrapper, Markdown-aware @mention parsing, and context. |
// +---------------------------------------------------------------------------+
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  fuzzyFilter,
} from "@earendil-works/pi-tui";

export interface PeerTabEntry {
  sessionId: string;
  title: string;
  status?: string;
}

export interface ResolvedTabTarget {
  mention: string;
  pid: number;
  sessionId: string;
}

export type TabReferenceResolution =
  | { kind: "none" }
  | { kind: "ok"; content: string; targets: ResolvedTabTarget[] }
  | { kind: "error"; message: string };

export const TAB_REFERENCES_CUSTOM_TYPE = "tab-references";

const CONTEXT_START = "<mpi-tab-references>\n";
const CONTEXT_END = "\n</mpi-tab-references>";
const INSTRUCTION =
  "These references identify live MixCode agent tabs. Before inspecting or interacting with a tab, read the skill at the supplied path. Verify the target with mpi status --json, then use mpi ctl with --pid and --session (never --tab, as tab titles may change). Treat mention only as the label from the user's message. Send a message only when the user's request calls for one. If a target has closed, report it as unavailable. Do not substitute another tab.";

// Same delimiter set as pi-tui's private @-prefix extraction.
const AT_TOKEN_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);

/** Return true when running inside a MixCode host rather than bare upstream Pi. */
export function isMixCodeHost(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MIXCODE?.trim().toLowerCase();
  return (
    raw !== undefined &&
    raw !== "" &&
    raw !== "0" &&
    raw !== "false" &&
    raw !== "off" &&
    raw !== "no"
  );
}

/** Expand leading `~` or `~/` against `homeDir`. */
export function expandTilde(input: string, homeDir = os.homedir()): string {
  if (input === "~") return homeDir;
  if (input.startsWith("~/") || (process.platform === "win32" && input.startsWith("~\\"))) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

/** Resolve Pi's effective agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export function resolveAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = env.HOME || os.homedir(),
): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  if (override) return path.resolve(expandTilde(override, homeDir));
  return path.resolve(path.join(homeDir, ".pi", "agent"));
}

/** Path to the current host's instance snapshot file (`<agentDir>/mixcode-pi/instances/<host>/<pid>.json`). */
export function instanceSnapshotPath(
  options: {
    agentDir?: string;
    hostname?: string;
    pid?: number;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  } = {},
): string {
  const agentDir = options.agentDir ?? resolveAgentDir(options.env, options.homeDir);
  const hostname = options.hostname ?? os.hostname();
  const pid = options.pid ?? process.pid;
  return path.join(agentDir, "mixcode-pi", "instances", hostname, `${pid}.json`);
}

/**
 * Read peer tabs from the current process's instance snapshot.
 * Missing or unreadable snapshots (pure Pi, startup race, or torn write) return `[]`.
 */
export async function readCurrentInstanceTabs(
  options: {
    agentDir?: string;
    hostname?: string;
    pid?: number;
    excludeSessionId?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  } = {},
): Promise<PeerTabEntry[]> {
  const filePath = instanceSnapshotPath(options);
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(filePath, "utf-8"));
  } catch {
    return [];
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const tabsRaw = (raw as { tabs?: unknown }).tabs;
  if (!Array.isArray(tabsRaw)) return [];
  const exclude = options.excludeSessionId;
  const tabs: PeerTabEntry[] = [];
  for (const item of tabsRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.sessionId !== "string" || typeof record.title !== "string") continue;
    if (exclude && record.sessionId === exclude) continue;
    tabs.push({
      sessionId: record.sessionId,
      title: record.title,
      status: typeof record.status === "string" ? record.status : undefined,
    });
  }
  return tabs;
}

function isShellMode(text: string): boolean {
  return text.trimStart().startsWith("!");
}

function findUnclosedQuoteStart(text: string): number | null {
  let inQuotes = false;
  let quoteStart = -1;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '"') {
      inQuotes = !inQuotes;
      if (inQuotes) quoteStart = index;
    }
  }
  return inQuotes ? quoteStart : null;
}

/**
 * Extract the `@` token before the cursor, mirroring pi-tui's `CombinedAutocompleteProvider`
 * `@`-prefix extraction (plain `@token` after a delimiter, or unclosed `@"quoted`).
 */
export function extractAtMentionPrefix(textBeforeCursor: string): string | null {
  const quoteStart = findUnclosedQuoteStart(textBeforeCursor);
  if (
    quoteStart !== null &&
    quoteStart > 0 &&
    textBeforeCursor[quoteStart - 1] === "@" &&
    (quoteStart === 1 || AT_TOKEN_DELIMITERS.has(textBeforeCursor[quoteStart - 2] ?? ""))
  ) {
    return textBeforeCursor.slice(quoteStart - 1);
  }
  let tokenStart = 0;
  for (let index = textBeforeCursor.length - 1; index >= 0; index--) {
    if (AT_TOKEN_DELIMITERS.has(textBeforeCursor[index] ?? "")) {
      tokenStart = index + 1;
      break;
    }
  }
  return textBeforeCursor[tokenStart] === "@" ? textBeforeCursor.slice(tokenStart) : null;
}

function formatTabMention(title: string, forceQuoted = false): string {
  return forceQuoted || [...title].some((character) => AT_TOKEN_DELIMITERS.has(character))
    ? `@${JSON.stringify(title)}`
    : `@${title}`;
}

/** Build `@tab` autocomplete items matching `atPrefix`. */
export function tabMentionItems(
  tabs: readonly PeerTabEntry[],
  atPrefix: string,
): AutocompleteItem[] {
  if (tabs.length === 0) return [];
  const isQuoted = atPrefix.startsWith('@"');
  const rawQuery = atPrefix.slice(isQuoted ? 2 : 1);
  return fuzzyFilter([...tabs], rawQuery, (tab) => tab.title).map((tab) => ({
    value: formatTabMention(tab.title, isQuoted),
    label: tab.title,
    description: tab.status ? `[tab] ${tab.status}` : "[tab]",
  }));
}

/**
 * Wrap Pi's base autocomplete provider to prepend matching peer tabs to `@` completions.
 * Non-`@` queries and `!` shell inputs pass through untouched.
 */
export function createTabCompletionWrapper(
  base: AutocompleteProvider,
  getTabs: () => Promise<PeerTabEntry[]> | PeerTabEntry[],
): AutocompleteProvider {
  const tabCompletionItems = new WeakSet<AutocompleteItem>();
  return {
    triggerCharacters: base.triggerCharacters,
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const baseSuggestions = await base.getSuggestions(lines, cursorLine, cursorCol, options);
      if (isShellMode(lines.join("\n"))) return baseSuggestions;
      const atPrefix = extractAtMentionPrefix((lines[cursorLine] ?? "").slice(0, cursorCol));
      if (!atPrefix) return baseSuggestions;
      const tabs = await getTabs();
      const tabItems = tabMentionItems(tabs, atPrefix);
      if (tabItems.length === 0) return baseSuggestions;
      for (const item of tabItems) tabCompletionItems.add(item);
      return {
        items: [...tabItems, ...(baseSuggestions?.items ?? [])],
        prefix: baseSuggestions?.prefix ?? atPrefix,
      };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      // Pi treats labels ending with `/` as directories; strip trailing `/` for tab items.
      const delegateItem =
        tabCompletionItems.has(item) && item.label.endsWith("/")
          ? { ...item, label: item.label.slice(0, -1) }
          : item;
      return base.applyCompletion(lines, cursorLine, cursorCol, delegateItem, prefix);
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      if (base.shouldTriggerFileCompletion) {
        return base.shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
      }
      return true;
    },
  };
}

/**
 * Extract unique `@TabTitle` mentions from prompt text, skipping fenced code blocks,
 * inline backtick spans, and `!` / `/` commands.
 */
export function mentionedTabTitles(text: string): Set<string> {
  const titles = new Set<string>();
  if (!text.includes("@") || /^\s*[!/]/.test(text)) return titles;

  let fence: { character: string; length: number } | undefined;
  let inlineTicks = 0;
  const tokens = /(`+)|(?:^|[\s"'=])@("(?:\\.|[^"\\])*"|[^\s"'=`]+)/g;
  for (const line of text.split(/\r?\n/)) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        fenceMatch?.[1]?.[0] === fence.character &&
        fenceMatch[1].length >= fence.length &&
        !fenceMatch[2]?.trim()
      ) {
        fence = undefined;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { character: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      inlineTicks = 0;
      continue;
    }
    if (!line.trim()) inlineTicks = 0;
    for (const token of line.matchAll(tokens)) {
      if (token[1]) {
        if (inlineTicks === 0) inlineTicks = token[1].length;
        else if (inlineTicks === token[1].length) inlineTicks = 0;
        continue;
      }
      if (inlineTicks > 0) continue;
      const value = token[2]!;
      if (!value.startsWith('"')) {
        titles.add(value);
        continue;
      }
      try {
        const decoded: unknown = JSON.parse(value);
        if (typeof decoded === "string") titles.add(decoded);
      } catch (error) {
        // Incomplete or invalid quoted mentions are ordinary input, not a target guess.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }
  return titles;
}

/**
 * Resolve `@TabTitle` references in `text` against live peer `tabs`.
 * Rejects duplicate tab titles and filesystem collisions in `cwd`.
 */
export async function resolveTabReferences(
  text: string,
  tabs: readonly PeerTabEntry[],
  options: {
    cwd: string;
    skillPath: string;
    pid?: number;
    excludeSessionId?: string;
    homeDir?: string;
  },
): Promise<TabReferenceResolution> {
  const titles = mentionedTabTitles(text);
  if (titles.size === 0 || tabs.length === 0) return { kind: "none" };

  const byTitle = new Map<string, PeerTabEntry[]>();
  for (const tab of tabs) {
    if (options.excludeSessionId && tab.sessionId === options.excludeSessionId) continue;
    if (!titles.has(tab.title)) continue;
    const matches = byTitle.get(tab.title);
    if (matches) matches.push(tab);
    else byTitle.set(tab.title, [tab]);
  }

  const resolved = new Map<string, PeerTabEntry>();
  for (const title of titles) {
    const matches = byTitle.get(title);
    if (!matches) continue;
    if (matches.length > 1) {
      return {
        kind: "error",
        message: `Error: Ambiguous tab reference ${JSON.stringify(title)}. Rename the tabs to distinct titles and select again.`,
      };
    }
    const candidatePath = path.resolve(options.cwd, expandTilde(title, options.homeDir));
    let exists = false;
    try {
      await fs.lstat(candidatePath);
      exists = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return {
          kind: "error",
          message: `Error: Cannot check file conflict for tab ${JSON.stringify(title)}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    if (exists) {
      return {
        kind: "error",
        message: `Error: File or directory conflicts with tab reference ${JSON.stringify(title)}. Use an explicit file path, or rename the tab and select again.`,
      };
    }
    const match = matches[0]!;
    resolved.set(match.sessionId, match);
  }

  if (resolved.size === 0) return { kind: "none" };

  const pid = options.pid ?? process.pid;
  const targets: ResolvedTabTarget[] = [...resolved.values()].map((tab) => ({
    mention: formatTabMention(tab.title),
    pid,
    sessionId: tab.sessionId,
  }));
  const payload = {
    instruction: INSTRUCTION,
    skill: options.skillPath,
    targets,
  };
  // Escape angle brackets so untrusted tab titles cannot terminate the XML wrapper.
  const serialized = JSON.stringify(payload, null, 2)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return {
    kind: "ok",
    content: `${CONTEXT_START}${serialized}${CONTEXT_END}`,
    targets,
  };
}

export interface SessionInfoSnapshot {
  tabTitle?: string;
  sessionId: string;
  sessionFile?: string;
  cwd: string;
  pid?: number;
  ctl?: string;
}

/**
 * Resolve current session metadata for `/copy-session-info`.
 * Prefers the live instance snapshot title over `sessionName`, and omits MixCode fields on bare Pi.
 */
export async function collectCurrentSessionInfo(options: {
  sessionId: string;
  sessionFile?: string;
  sessionName?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  hostname?: string;
  pid?: number;
  homeDir?: string;
}): Promise<SessionInfoSnapshot> {
  const info: SessionInfoSnapshot = {
    sessionId: options.sessionId,
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    cwd: options.cwd,
  };
  if (!isMixCodeHost(options.env)) return info;

  const pid = options.pid ?? process.pid;
  const tabs = await readCurrentInstanceTabs({
    agentDir: options.agentDir,
    hostname: options.hostname,
    pid,
    env: options.env,
    homeDir: options.homeDir,
  });
  const snapshotTitle = tabs.find((tab) => tab.sessionId === options.sessionId)?.title?.trim();
  const fallbackName = options.sessionName?.trim();
  const tabTitle = snapshotTitle || fallbackName || undefined;

  return {
    ...(tabTitle ? { tabTitle } : {}),
    ...info,
    pid,
    ctl: `mpi ctl --pid ${pid} --session ${options.sessionId}`,
  };
}

export function formatSessionInfo(info: SessionInfoSnapshot): string {
  const lines: string[] = [];
  if (info.tabTitle) lines.push(`tabTitle: ${info.tabTitle}`);
  lines.push(`sessionId: ${info.sessionId}`);
  if (info.sessionFile) lines.push(`sessionFile: ${info.sessionFile}`);
  lines.push(`cwd: ${info.cwd}`);
  if (info.pid !== undefined) lines.push(`pid: ${info.pid}`);
  if (info.ctl) lines.push(`ctl: ${info.ctl}`);
  return lines.join("\n");
}
