// ╔══════════════════════════════════════════════════════════════════════════════╗
// ║                Prompt history overlay                                        ║
// ╠══════════════════════════════════════════════════════════════════════════════╣
// ║  Layout                                                                      ║
// ║                                                                              ║
// ║  ┌ Prompt History — Session (12) ─────────┐                                  ║
// ║  │                                        │                                  ║
// ║  │ ❯ #12  This is the most recent prompt  │                                  ║
// ║  │   #11  Another prompt from earlier     │                                  ║
// ║  │                                        │                                  ║
// ║  ├────────────────────────────────────────┤                                  ║
// ║  │ j/k move · / search · q close          │                                  ║
// ║  └────────────────────────────────────────┘                                  ║
// ║                                                                              ║
// ║  Keyboard:                                                                   ║
// ║    j/k ↑/↓   next / previous item                                            ║
// ║    Ctrl+D/U  half page down / up                                             ║
// ║    g/G       first / last item                                               ║
// ║    /         open search                                                     ║
// ║    Enter     insert selected prompt                                          ║
// ║    c         copy selected prompt to clipboard                               ║
// ║    Ctrl+G    cycle Session / Workdir / Global                                ║
// ║    Esc       cancel search, or close                                         ║
// ║    q         close                                                           ║
// ║                                                                              ║
// ╚══════════════════════════════════════════════════════════════════════════════╝

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// ─── Minimal structural TSP types (keeps pure Pi free of host-only imports) ──

interface TspNode {
  readonly id: string;
  readonly k: string;
  readonly p?: Record<string, unknown>;
  readonly c?: readonly TspNode[];
}

interface TspRenderContext {
  readonly cols: number;
  readonly rows: number;
}

interface TspEvent {
  readonly ev: string;
  readonly id?: string;
  readonly act?: string;
  readonly item?: string;
  readonly text?: string;
  readonly from?: number;
  readonly to?: number;
  readonly cursor?: number;
}

const TSP_OV_ID = "mpi.ph.ov";
const TSP_CLOSE_ID = `${TSP_OV_ID}.close`;
const TSP_SCOPE_ID = `${TSP_OV_ID}.scope`;
const TSP_SEARCH_ID = `${TSP_OV_ID}.search`;
const TSP_LIST_ID = `${TSP_OV_ID}.list`;
const TSP_ITEM_PREFIX = `${TSP_OV_ID}.item.`;
const TSP_FOOT_ID = `${TSP_OV_ID}.foot`;
const TSP_MAX_LIST_ITEMS = 300;

// ─── Types ───────────────────────────────────────────────────────────────────

interface PromptItem {
  index: number; // Sequence number (newest = highest)
  text: string;
  searchText: string;
  timeDisplay: string; // Formatted time string
}

type Scope = "session" | "workdir" | "global";

type LoadableScope = Exclude<Scope, "session">;

interface BrowserState {
  selectedIndex: number;
  query: string;
  scope: Scope;
  searching: boolean;
  queryCursor: number;
}

/**
 * Workdir and Global items come off disk, so the browser renders a placeholder
 * while waiting for the history snapshot.
 */
type ScopeLoad =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; items: PromptItem[] }
  | { kind: "error"; message: string };

// ─── Data Preparation ────────────────────────────────────────────────────────

function formatTime(timestamp?: string): string {
  if (!timestamp) return "";

  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  // Relative time
  let relative: string;
  if (diffSecs < 60) {
    relative = `${diffSecs}s ago`;
  } else if (diffMins < 60) {
    relative = `${diffMins}m ago`;
  } else if (diffHours < 24) {
    relative = `${diffHours}h ago`;
  } else {
    relative = `${diffDays}d ago`;
  }

  // Absolute time
  const hours = date.getHours().toString().padStart(2, "0");
  const mins = date.getMinutes().toString().padStart(2, "0");
  const absolute = `${hours}:${mins}`;

  // Same day: only show time, otherwise show date too
  const isToday = date.toDateString() === now.toDateString();
  const absoluteFull = isToday
    ? absolute
    : `${(date.getMonth() + 1).toString().padStart(2, "0")}-${date.getDate().toString().padStart(2, "0")} ${absolute}`;

  return `${relative} (${absoluteFull})`;
}

function buildItems(rawItems: Array<{ text: string; timestamp?: string }>): PromptItem[] {
  // Reverse so newest is first, assign sequence numbers
  return rawItems
    .slice()
    .reverse()
    .map((item, idx) => ({
      index: rawItems.length - idx,
      text: item.text,
      searchText: item.text.toLowerCase(),
      timeDisplay: formatTime(item.timestamp),
    }));
}

// ─── Search Filter ───────────────────────────────────────────────────────────

interface FilterResult {
  items: PromptItem[];
  highlightPattern?: RegExp;
  error?: string;
}

function filterItems(items: PromptItem[], rawQuery: string): FilterResult {
  const query = rawQuery.trim();
  if (query === "") return { items };

  let pattern: RegExp;
  try {
    pattern = new RegExp(query, "i");
  } catch (error: unknown) {
    return { items: [], error: error instanceof Error ? error.message : String(error) };
  }
  return {
    items: items.filter((item) => pattern.test(item.searchText)),
    highlightPattern: new RegExp(pattern.source, "gi"),
  };
}

// ─── Rendering ───────────────────────────────────────────────────────────────

const POINTER_ACTIVE = "❯ ";
const POINTER_INACTIVE = "  ";
/** Top border, inner pads, footer rule, hint, bottom border. */
const CHROME_BASE = 6;

function hintText(searching: boolean, width: number): string {
  const parts = searching
    ? ["Enter select", "↑/↓ navigate", "Esc cancel"]
    : [
        "j/k move",
        "Enter select",
        "c copy",
        "Ctrl+D/U page",
        "g/G top/bot",
        "/ search",
        "Ctrl+G cycle",
        "q close",
      ];
  const line = () => parts.join(" · ");
  while (parts.length > 2 && visibleWidth(line()) > width) parts.splice(1, 1);
  return line();
}

function panelTitle(scope: Scope, count: string, workdir?: string): string {
  let label: string;
  if (scope === "session") {
    label = "Session";
  } else if (scope === "workdir") {
    label = workdir ? `Workdir: ${workdir}` : "Workdir";
  } else {
    label = "Global";
  }
  return `Prompt History — ${label} (${count})`;
}

function renderSearchLine(
  query: string,
  cursorPosition: number,
  searching: boolean,
  theme: Theme,
  width: number,
): string {
  const before = query.slice(0, cursorPosition);
  const atCursor = query[cursorPosition] ?? " ";
  const after = query.slice(cursorPosition + (cursorPosition < query.length ? 1 : 0));
  return truncateToWidth(
    `${theme.fg("muted", " Search: ")}${before}${searching ? `\x1b[7m${atCursor}\x1b[27m` : ""}${after}`,
    width,
  );
}

function padVisible(text: string, width: number): string {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width);
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function renderPanel(
  title: string,
  body: string[],
  footer: string,
  theme: Theme,
  width: number,
): string[] {
  const inner = Math.max(0, width - 2);
  const edge = (text: string) => theme.fg("accent", text);
  const heading = ` ${title} `;
  const clipped = visibleWidth(heading) > inner ? truncateToWidth(heading, inner) : heading;
  const fill = "─".repeat(Math.max(0, inner - visibleWidth(clipped)));
  const row = (text: string) => `${edge("│")}${padVisible(text, inner)}${edge("│")}`;
  return [
    `${edge("┌")}${edge(clipped + fill)}${edge("┐")}`,
    ...body.map(row),
    `${edge("├")}${edge("─".repeat(inner))}${edge("┤")}`,
    row(` ${footer}`),
    `${edge("└")}${edge("─".repeat(inner))}${edge("┘")}`,
  ];
}

interface TextSpan {
  start: number;
  end: number;
}

function originalTextSpans(item: PromptItem): TextSpan[] | undefined {
  if (item.searchText.length === item.text.length) return undefined;

  // Lowercasing can expand a character (İ becomes i plus a combining dot).
  const spans: TextSpan[] = [];
  let start = 0;
  for (const character of item.text) {
    const end = start + character.length;
    const lowercaseLength = character.toLowerCase().length;
    for (let index = 0; index < lowercaseLength; index++) {
      spans.push({ start, end });
    }
    start = end;
  }
  return spans;
}

const graphemeSegmenter = new Intl.Segmenter();
const PRINTABLE_ASCII = /^[ -~]*$/;
const DEFAULT_BACKGROUND = "\x1b[49m";
const BLACK_ON_BRIGHT_YELLOW = "\x1b[30;103m";
const RESET_TEXT_COLORS = "\x1b[39;49m";

function graphemeSpanLookup(text: string): (offset: number) => TextSpan {
  const segments = graphemeSegmenter.segment(text)[Symbol.iterator]();
  let current = segments.next().value;
  // Lookups advance through the display text in order.
  return (offset: number): TextSpan => {
    while (current && current.index + current.segment.length <= offset) {
      current = segments.next().value;
    }
    return current
      ? { start: current.index, end: current.index + current.segment.length }
      : { start: offset, end: offset + 1 };
  };
}

function renderPromptText(
  item: PromptItem,
  selected: boolean,
  theme: Theme,
  pattern: RegExp | undefined,
  width: number,
): string {
  const displayText = item.text.replace(/\n/g, " ");
  const plain = (text: string) => (selected && text ? theme.fg("accent", text) : text);
  if (!pattern) return plain(displayText);

  const asciiPreview = PRINTABLE_ASCII.test(displayText.slice(0, width + 1));
  const previewEnd = asciiPreview
    ? width
    : truncateToWidth(displayText, width, "").replace(/\x1b\[0m$/, "").length;
  const graphemeAt = asciiPreview ? undefined : graphemeSpanLookup(displayText);
  const originalSpans = originalTextSpans(item);

  const matchBackground = theme.getBgAnsi("searchMatchBg");
  // The system theme can use the terminal default background when no palette is reported.
  const useThemeBackground = Boolean(matchBackground) && matchBackground !== DEFAULT_BACKGROUND;

  let result = "";
  let cursor = 0;
  for (const match of item.searchText.matchAll(pattern)) {
    const start = originalSpans?.[match.index]?.start ?? match.index;
    if (start >= previewEnd) break;
    const length = match[0].length;
    if (length === 0) continue;

    const lastIndex = match.index + length - 1;
    const end = originalSpans?.[lastIndex]?.end ?? lastIndex + 1;
    if (end <= cursor) continue;

    // ANSI boundaries must not split a grapheme when the terminal measures it.
    const visibleStart = start < cursor ? cursor : (graphemeAt?.(start).start ?? start);
    const visibleEnd = graphemeAt?.(end - 1).end ?? end;

    result += plain(displayText.slice(cursor, visibleStart));
    const matchedText = displayText.slice(visibleStart, visibleEnd);
    result += useThemeBackground
      ? theme.bg("searchMatchBg", theme.fg("searchMatchText", matchedText))
      : `${BLACK_ON_BRIGHT_YELLOW}${matchedText}${RESET_TEXT_COLORS}`;
    cursor = visibleEnd;
  }
  return result + plain(displayText.slice(cursor));
}

function renderList(
  items: PromptItem[],
  selectedIndex: number,
  theme: Theme,
  width: number,
  maxVisible: number,
  highlightPattern?: RegExp,
): string[] {
  if (items.length === 0) {
    return [` ${theme.fg("dim", "No matching prompts.")}`];
  }

  const clampedIndex = Math.max(0, Math.min(selectedIndex, items.length - 1));

  // Window centered on selection
  const half = Math.floor(maxVisible / 2);
  let start = Math.max(0, clampedIndex - half);
  let end = Math.min(items.length, start + maxVisible);
  start = Math.max(0, end - maxVisible);

  const lines: string[] = [];
  for (const [offset, item] of items.slice(start, end).entries()) {
    const selected = start + offset === clampedIndex;
    const num = theme.fg("dim", `#${item.index.toString().padStart(2, " ")}`);
    const pointer = selected ? theme.fg("accent", POINTER_ACTIVE) : POINTER_INACTIVE;

    // Time display
    const time = item.timeDisplay ? theme.fg("muted", ` [${item.timeDisplay}]`) : "";

    const promptText = renderPromptText(item, selected, theme, highlightPattern, width);

    lines.push(truncateToWidth(`${pointer}${num}${time}  ${promptText}`, width));
  }

  if (start > 0) lines.unshift(truncateToWidth(` ${theme.fg("dim", "↑ more")}`, width));
  if (end < items.length) lines.push(truncateToWidth(` ${theme.fg("dim", "↓ more")}`, width));

  return lines;
}

// ─── Component ───────────────────────────────────────────────────────────────

export interface PromptHistoryBrowserConfig {
  tui: { terminal: { columns: number; rows: number }; requestRender(): void };
  theme: Theme;
  items: Array<{ text: string; timestamp?: string }>;
  done: (result: string | null) => void;
  /** Copies the selected prompt when `c` is pressed; the browser then closes. */
  copy?: (text: string) => void;
  /** Current working directory used by the Workdir scope. */
  workdir?: string;
  /** Supplies prompts recorded by sessions in the current workdir. */
  loadWorkdirItems?: () => Promise<Array<{ text: string; timestamp?: string }>>;
  /**
   * Supplies every recorded prompt for the Global scope. Omit both scope
   * loaders to disable the scope toggle entirely (Ctrl+G then does nothing).
   */
  loadGlobalItems?: () => Promise<Array<{ text: string; timestamp?: string }>>;
}

export function createPromptHistoryBrowserComponent(config: PromptHistoryBrowserConfig): {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
  renderTsp(context: TspRenderContext): TspNode;
  handleTspEvent(event: TspEvent): boolean;
  getTspFocusId(): string | null;
} {
  const { tui, theme, done, copy, loadWorkdirItems, loadGlobalItems } = config;
  const sessionItems = buildItems(config.items);
  const state: BrowserState = {
    selectedIndex: 0,
    query: "",
    scope: "session",
    searching: false,
    queryCursor: 0,
  };
  const scopeLoads: Record<LoadableScope, ScopeLoad> = {
    workdir: { kind: "idle" },
    global: { kind: "idle" },
  };
  const scopeLoaders: Partial<
    Record<LoadableScope, () => Promise<Array<{ text: string; timestamp?: string }>>>
  > = {
    ...(loadWorkdirItems ? { workdir: loadWorkdirItems } : {}),
    ...(loadGlobalItems ? { global: loadGlobalItems } : {}),
  };
  let closed = false;
  let filterCache: { items: PromptItem[]; query: string; result: FilterResult } | undefined;
  let tspListRows: number | undefined;

  function finish(result: string | null): void {
    closed = true;
    done(result);
  }

  function scopeItems(): PromptItem[] {
    if (state.scope === "session") return sessionItems;
    const load = scopeLoads[state.scope];
    return load.kind === "ready" ? load.items : [];
  }

  function availableScopes(): Scope[] {
    return [
      "session",
      ...(scopeLoaders.workdir ? ["workdir" as const] : []),
      ...(scopeLoaders.global ? ["global" as const] : []),
    ];
  }

  const filteredItems = (): FilterResult => {
    const items = scopeItems();
    if (filterCache?.items === items && filterCache.query === state.query)
      return filterCache.result;
    const result = filterItems(items, state.query);
    filterCache = { items, query: state.query, result };
    return result;
  };

  const visibleItems = (): PromptItem[] => filteredItems().items;

  function startScopeLoad(scope: LoadableScope): void {
    const loader = scopeLoaders[scope];
    if (!loader) return;
    scopeLoads[scope] = { kind: "loading" };
    // A load that lands after close must not build items for, or render into, a
    // component the host has already torn down.
    void loader().then(
      (items) => {
        if (closed) return;
        scopeLoads[scope] = { kind: "ready", items: buildItems(items) };
        tui.requestRender();
      },
      (error: unknown) => {
        if (closed) return;
        scopeLoads[scope] = {
          kind: "error",
          message: `Error: ${error instanceof Error ? error.message : String(error)}`,
        };
        tui.requestRender();
      },
    );
  }

  function selectedPrompt(): string | undefined {
    return visibleItems()[state.selectedIndex]?.text;
  }

  function printableChar(data: string): string | undefined {
    if (data.length === 0) return undefined;
    if (data.charCodeAt(0) < 0x20) return undefined;
    if (data === "\x7f") return undefined;
    return data;
  }

  function maxVisibleRows(): number {
    if (tspListRows !== undefined) return tspListRows;
    const searchRow = state.searching || state.query.length > 0 ? 1 : 0;
    const byTerminal = Math.max(3, tui.terminal.rows - CHROME_BASE - searchRow);
    const byRatio = Math.max(3, Math.floor(tui.terminal.rows * 0.6));
    return Math.min(byTerminal, byRatio);
  }

  function moveSelection(delta: number, wrap: boolean): void {
    const count = visibleItems().length;
    if (count === 0) return;
    if (wrap) {
      state.selectedIndex = (state.selectedIndex + delta + count) % count;
    } else {
      state.selectedIndex = Math.max(0, Math.min(count - 1, state.selectedIndex + delta));
    }
    tui.requestRender();
  }

  function switchScope(nextScope: Scope): void {
    if (nextScope === state.scope) return;
    if (!availableScopes().includes(nextScope)) return;
    state.scope = nextScope;
    state.selectedIndex = 0;
    if (
      state.scope !== "session" &&
      (scopeLoads[state.scope].kind === "idle" || scopeLoads[state.scope].kind === "error")
    ) {
      startScopeLoad(state.scope);
    }
    tui.requestRender();
  }

  function handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      if (state.searching) {
        state.searching = false;
        state.query = "";
        state.queryCursor = 0;
        state.selectedIndex = 0;
        tui.requestRender();
        return;
      }
      finish(null);
      return;
    }

    if (matchesKey(data, Key.enter)) {
      const prompt = selectedPrompt();
      // Empty filter: stay open so the user can refine the query (Esc still closes).
      if (prompt === undefined) return;
      finish(prompt);
      return;
    }

    // Scope switching keeps the query so a search can be carried across scopes.
    if (matchesKey(data, Key.ctrl("g"))) {
      const scopes = availableScopes();
      if (scopes.length < 2) return;
      const currentIndex = scopes.indexOf(state.scope);
      const nextScope = scopes[(currentIndex + 1) % scopes.length]!;
      switchScope(nextScope);
      return;
    }

    if (state.searching && matchesKey(data, Key.left)) {
      state.queryCursor = Math.max(0, state.queryCursor - 1);
      tui.requestRender();
      return;
    }
    if (state.searching && matchesKey(data, Key.right)) {
      state.queryCursor = Math.min(state.query.length, state.queryCursor + 1);
      tui.requestRender();
      return;
    }
    if (state.searching && matchesKey(data, Key.home)) {
      state.queryCursor = 0;
      tui.requestRender();
      return;
    }
    if (state.searching && matchesKey(data, Key.end)) {
      state.queryCursor = state.query.length;
      tui.requestRender();
      return;
    }

    const browsing = !state.searching;

    if (browsing && matchesKey(data, "/")) {
      state.searching = true;
      state.queryCursor = state.query.length;
      tui.requestRender();
      return;
    }

    if (browsing && matchesKey(data, "q")) {
      finish(null);
      return;
    }

    if (browsing && copy && matchesKey(data, "c")) {
      const prompt = selectedPrompt();
      if (prompt === undefined) return;
      copy(prompt);
      finish(null);
      return;
    }

    if (matchesKey(data, Key.up) || (browsing && matchesKey(data, "k"))) {
      moveSelection(-1, true);
      return;
    }
    if (matchesKey(data, Key.down) || (browsing && matchesKey(data, "j"))) {
      moveSelection(1, true);
      return;
    }

    if (matchesKey(data, "ctrl+d")) {
      moveSelection(Math.max(1, Math.floor(maxVisibleRows() / 2)), false);
      return;
    }
    if (matchesKey(data, "ctrl+u")) {
      moveSelection(-Math.max(1, Math.floor(maxVisibleRows() / 2)), false);
      return;
    }

    if (browsing && matchesKey(data, "g")) {
      state.selectedIndex = 0;
      tui.requestRender();
      return;
    }
    if (browsing && matchesKey(data, "shift+g")) {
      const count = visibleItems().length;
      if (count > 0) state.selectedIndex = count - 1;
      tui.requestRender();
      return;
    }

    if (browsing) return;

    if (matchesKey(data, Key.backspace)) {
      if (state.queryCursor > 0) {
        state.query =
          state.query.slice(0, state.queryCursor - 1) + state.query.slice(state.queryCursor);
        state.queryCursor -= 1;
        state.selectedIndex = 0;
        tui.requestRender();
      }
      return;
    }

    const ch = printableChar(data);
    if (ch !== undefined) {
      state.query =
        state.query.slice(0, state.queryCursor) + ch + state.query.slice(state.queryCursor);
      state.queryCursor += ch.length;
      state.selectedIndex = 0;
      tui.requestRender();
    }
  }

  function renderTsp(context: TspRenderContext): TspNode {
    const isNarrow = context.cols < 84;
    tspListRows = isNarrow ? 7 : 12;
    const scopes = availableScopes();
    const currentLoad = state.scope === "session" ? undefined : scopeLoads[state.scope];
    const pending = currentLoad !== undefined && currentLoad.kind !== "ready";
    const totalCount = pending ? "…" : String(scopeItems().length);
    const workdirTail = config.workdir?.split("/").filter(Boolean).pop();
    const scopeMeta =
      state.scope === "session"
        ? `Session · ${totalCount}`
        : state.scope === "workdir"
          ? `${workdirTail ? `Workdir (${workdirTail})` : "Workdir"} · ${totalCount}`
          : `Global · ${totalCount}`;

    const filterResult = pending || currentLoad?.kind === "error" ? undefined : filteredItems();
    const items = filterResult?.items ?? [];
    const clampedIndex =
      items.length > 0 ? Math.max(0, Math.min(state.selectedIndex, items.length - 1)) : 0;
    const selectedItem = items[clampedIndex];

    const bodyNodes: TspNode[] = [];

    if (scopes.length > 1) {
      const scopeLabels: Record<Scope, string> = {
        session: "Session",
        workdir: "Workdir",
        global: "Global",
      };
      bodyNodes.push({
        id: TSP_SCOPE_ID,
        k: "tabs",
        p: {
          variant: "segmented",
          active: state.scope,
          items: scopes.map((scope) => ({
            id: scope,
            label: scopeLabels[scope],
          })),
        },
      });
    }

    bodyNodes.push({
      id: TSP_SEARCH_ID,
      k: "input",
      p: {
        variant: "field",
        icon: "search",
        clear: true,
        keys: ["/"],
        text: state.query,
        cursor: Math.max(0, Math.min(state.queryCursor, state.query.length)),
        placeholder: "Filter prompts (regex supported)…",
        aria: "Filter prompts",
      },
    });

    if (currentLoad?.kind === "loading") {
      bodyNodes.push({
        id: `${TSP_OV_ID}.loading`,
        k: "row",
        p: { gap: "sm", align: "center" },
        c: [
          {
            id: `${TSP_OV_ID}.spin`,
            k: "spinner",
            p: { text: `Loading ${state.scope} history…`, tone: "accent" },
          },
        ],
      });
    } else if (currentLoad?.kind === "error") {
      bodyNodes.push({
        id: `${TSP_OV_ID}.load-err`,
        k: "card",
        p: { tone: "error", icon: "warn", head: "Failed to load history" },
        c: [
          {
            id: `${TSP_OV_ID}.load-err.t`,
            k: "text",
            p: { text: currentLoad.message, wrap: "word" },
          },
        ],
      });
    } else if (filterResult?.error) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.regex-err`,
        k: "card",
        p: { tone: "warning", icon: "warn", head: "Invalid regular expression" },
        c: [
          {
            id: `${TSP_OV_ID}.regex-err.t`,
            k: "text",
            p: { text: filterResult.error, wrap: "word" },
          },
        ],
      });
    } else if (items.length === 0) {
      const hasQuery = state.query.trim().length > 0;
      bodyNodes.push({
        id: `${TSP_OV_ID}.empty`,
        k: "empty",
        p: {
          icon: hasQuery ? "search" : "history",
          title: hasQuery ? "No matching prompts" : "No prompts in this scope",
          text: hasQuery
            ? "Adjust or clear the search query to see recorded prompts."
            : scopes.length > 1
              ? "Switch to Workdir or Global scope to inspect earlier sessions."
              : "Prompts you submit in this session will appear here.",
        },
        c: hasQuery
          ? [
              {
                id: `${TSP_OV_ID}.empty.clear`,
                k: "button",
                p: {
                  text: "Clear filter",
                  variant: "quiet",
                  size: "sm",
                  keys: ["esc"],
                  actions: { click: "clear-filter" },
                },
              },
            ]
          : [],
      });
    } else {
      const windowStart =
        items.length > TSP_MAX_LIST_ITEMS
          ? Math.max(
              0,
              Math.min(
                clampedIndex - Math.floor(TSP_MAX_LIST_ITEMS / 2),
                items.length - TSP_MAX_LIST_ITEMS,
              ),
            )
          : 0;
      const windowItems = items.slice(windowStart, windowStart + TSP_MAX_LIST_ITEMS);
      const listChildren: TspNode[] = windowItems.map((item, offset) => {
        const idx = windowStart + offset;
        const oneLine = item.text.replace(/\s+/g, " ").trim() || "(empty)";
        const summary = oneLine.length > 96 ? `${oneLine.slice(0, 95)}…` : oneLine;
        const meta = item.timeDisplay ? `#${item.index} · ${item.timeDisplay}` : `#${item.index}`;
        return {
          id: `${TSP_ITEM_PREFIX}${idx}`,
          k: "item",
          p: {
            label: summary,
            value: meta,
          },
        };
      });

      const listCol: TspNode = {
        id: `${TSP_OV_ID}.list-col`,
        k: "col",
        p: { gap: "xs", min: { w: "0ch" } },
        c: [
          {
            id: TSP_LIST_ID,
            k: "list",
            p: {
              selected: `${TSP_ITEM_PREFIX}${clampedIndex}`,
              ...(state.query.trim() ? { filter: state.query.trim() } : {}),
              max: { lines: isNarrow ? 7 : 12 },
              virtual: windowItems.length > 80,
            },
            c: listChildren,
          },
          ...(items.length > TSP_MAX_LIST_ITEMS
            ? [
                {
                  id: `${TSP_OV_ID}.list-note`,
                  k: "text",
                  p: {
                    role: "mpi.dlg.sub",
                    text: `Showing ${windowItems.length} of ${items.length} prompts — filter to narrow`,
                  },
                } satisfies TspNode,
              ]
            : []),
        ],
      };

      const previewLineCount = selectedItem ? selectedItem.text.split("\n").length : 0;
      const previewCharCount = selectedItem ? selectedItem.text.length : 0;
      const previewCol: TspNode = {
        id: `${TSP_OV_ID}.preview`,
        k: "col",
        p: { role: "mpi.dlg.preview", gap: "sm", min: { w: "0ch" } },
        c: [
          {
            id: `${TSP_OV_ID}.preview.head`,
            k: "row",
            p: { role: "mpi.dlg.preview.head", gap: "sm", align: "center" },
            c: [
              {
                id: `${TSP_OV_ID}.preview.num`,
                k: "text",
                p: {
                  spans: [{ t: selectedItem ? `#${selectedItem.index}` : "Preview", s: "strong" }],
                  wrap: "none",
                },
              },
              ...(selectedItem?.timeDisplay
                ? [
                    {
                      id: `${TSP_OV_ID}.preview.time`,
                      k: "text",
                      p: {
                        spans: [{ t: selectedItem.timeDisplay, s: "muted" }],
                        wrap: "none",
                      },
                    } satisfies TspNode,
                  ]
                : []),
              { id: `${TSP_OV_ID}.preview.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
              {
                id: `${TSP_OV_ID}.preview.meta`,
                k: "text",
                p: {
                  spans: [
                    {
                      t: `${previewLineCount} ${previewLineCount === 1 ? "line" : "lines"} · ${previewCharCount} chars`,
                      s: "muted",
                    },
                  ],
                  wrap: "none",
                },
              },
            ],
          },
          {
            id: `${TSP_OV_ID}.preview.text`,
            k: "text",
            p: {
              text: selectedItem?.text ?? "",
              wrap: "word",
              selectable: true,
            },
          },
        ],
      };

      bodyNodes.push(
        isNarrow
          ? {
              id: `${TSP_OV_ID}.stack`,
              k: "col",
              p: { gap: "sm" },
              c: [listCol, previewCol],
            }
          : {
              id: `${TSP_OV_ID}.cols`,
              k: "row",
              p: { role: "mpi.dlg.columns", gap: "md" },
              c: [listCol, previewCol],
            },
      );
    }

    const hasSelection = selectedItem !== undefined;
    const footChildren: TspNode[] = [
      ...(!isNarrow
        ? [
            {
              id: `${TSP_OV_ID}.hint`,
              k: "text",
              p: {
                role: "mpi.dlg.sub",
                text:
                  scopes.length > 1
                    ? "↑↓/jk move · ^D/U page · g/G top/end · / search · ^G scope · q close"
                    : "↑↓/jk move · ^D/U page · g/G top/end · / search · q close",
                truncate: "end",
                grow: 1,
                min: { w: "0ch" },
              },
            } satisfies TspNode,
          ]
        : [{ id: `${TSP_OV_ID}.foot-sp`, k: "spacer", p: { size: "xs", grow: 1 } }]),
      ...(copy
        ? [
            {
              id: `${TSP_OV_ID}.copy`,
              k: "button",
              p: {
                text: "Copy",
                icon: "copy",
                variant: "quiet",
                keys: ["c"],
                disabled: !hasSelection,
                actions: { click: "copy" },
              },
            } satisfies TspNode,
          ]
        : []),
      {
        id: `${TSP_OV_ID}.cancel`,
        k: "button",
        p: {
          text: "Close",
          variant: "quiet",
          actions: { click: "close" },
        },
      },
      {
        id: `${TSP_OV_ID}.insert`,
        k: "button",
        p: {
          text: "Insert",
          icon: "send",
          variant: "primary",
          keys: ["enter"],
          disabled: !hasSelection,
          actions: { click: "insert" },
        },
      },
    ];

    return {
      id: TSP_OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: isNarrow ? "full" : "lg",
        modal: true,
        role: "mpi.dlg.sheet",
        ...(isNarrow ? { mark: "narrow" } : {}),
        icon: "history",
        head: "Prompt History",
        meta: scopeMeta,
        end: TSP_CLOSE_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "close" },
      },
      c: [
        {
          id: TSP_CLOSE_ID,
          k: "button",
          p: {
            icon: "x",
            variant: "quiet",
            size: "sm",
            aria: "Close prompt history",
            title: "Close (Esc)",
            actions: { click: "close" },
          },
        },
        ...bodyNodes,
        {
          id: TSP_FOOT_ID,
          k: "row",
          p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
          c: footChildren,
        },
      ],
    };
  }

  function handleTspEvent(event: TspEvent): boolean {
    const id = typeof event.id === "string" ? event.id : "";

    if (id === TSP_SCOPE_ID && event.ev === "select" && typeof event.item === "string") {
      if (event.item === "session" || event.item === "workdir" || event.item === "global") {
        switchScope(event.item);
        return true;
      }
      return false;
    }

    if (id === TSP_SEARCH_ID) {
      if (event.ev === "focus") {
        state.searching = true;
        state.queryCursor = state.query.length;
        tui.requestRender();
        return true;
      }
      if (event.ev === "blur") {
        state.searching = false;
        tui.requestRender();
        return true;
      }
      if (event.ev === "edit") {
        const from = Math.max(0, Math.min(state.query.length, event.from ?? 0));
        const to = Math.max(from, Math.min(state.query.length, event.to ?? from));
        const inserted = typeof event.text === "string" ? event.text : "";
        const nextQuery = state.query.slice(0, from) + inserted + state.query.slice(to);
        const changed = nextQuery !== state.query;
        state.query = nextQuery;
        state.queryCursor =
          typeof event.cursor === "number"
            ? Math.max(0, Math.min(state.query.length, event.cursor))
            : from + inserted.length;
        state.searching = true;
        if (changed) state.selectedIndex = 0;
        tui.requestRender();
        return true;
      }
      if (event.ev === "submit") {
        const prompt = selectedPrompt();
        if (prompt !== undefined) finish(prompt);
        return true;
      }
      if (event.ev === "action" && event.act === "clear") {
        state.query = "";
        state.queryCursor = 0;
        state.selectedIndex = 0;
        tui.requestRender();
        return true;
      }
      return false;
    }

    if (
      id === TSP_LIST_ID &&
      (event.ev === "select" || event.ev === "activate") &&
      typeof event.item === "string" &&
      event.item.startsWith(TSP_ITEM_PREFIX)
    ) {
      const idx = Number.parseInt(event.item.slice(TSP_ITEM_PREFIX.length), 10);
      const count = visibleItems().length;
      if (!Number.isInteger(idx) || idx < 0 || idx >= count) return false;
      state.selectedIndex = idx;
      if (event.ev === "activate") {
        const prompt = selectedPrompt();
        if (prompt !== undefined) finish(prompt);
        return true;
      }
      tui.requestRender();
      return true;
    }

    if (event.ev === "action" && typeof event.act === "string") {
      switch (event.act) {
        case "clear-filter": {
          state.query = "";
          state.queryCursor = 0;
          state.searching = false;
          state.selectedIndex = 0;
          tui.requestRender();
          return true;
        }
        case "copy": {
          const prompt = selectedPrompt();
          if (copy && prompt !== undefined) {
            copy(prompt);
            finish(null);
          }
          return true;
        }
        case "insert": {
          const prompt = selectedPrompt();
          if (prompt !== undefined) finish(prompt);
          return true;
        }
        case "close": {
          finish(null);
          return true;
        }
      }
    }

    return false;
  }

  return {
    render(width: number): string[] {
      tspListRows = undefined;
      const inner = Math.max(0, width - 2);
      const currentLoad = state.scope === "session" ? undefined : scopeLoads[state.scope];
      const pending = currentLoad !== undefined && currentLoad.kind !== "ready";
      const body: string[] = [""];
      if (state.searching || state.query.length > 0) {
        body.push(renderSearchLine(state.query, state.queryCursor, state.searching, theme, inner));
      }

      const maxVisible = maxVisibleRows();
      if (currentLoad?.kind === "loading") {
        const scopeLabel = state.scope === "workdir" ? "workdir" : "global";
        body.push(truncateToWidth(` ${theme.fg("dim", `Loading ${scopeLabel} history…`)}`, inner));
      } else if (currentLoad?.kind === "error") {
        body.push(truncateToWidth(` ${theme.fg("error", currentLoad.message)}`, inner));
      } else {
        const { items, error, highlightPattern } = filteredItems();
        if (error) {
          body.push(truncateToWidth(` ${theme.fg("error", `Invalid regex: ${error}`)}`, inner));
        } else {
          body.push(
            ...renderList(items, state.selectedIndex, theme, inner, maxVisible, highlightPattern),
          );
        }
      }
      body.push("");

      return renderPanel(
        panelTitle(state.scope, pending ? "…" : String(scopeItems().length), config.workdir),
        body,
        hintText(state.searching, inner - 1),
        theme,
        width,
      );
    },
    invalidate(): void {},
    handleInput,
    renderTsp,
    handleTspEvent,
    getTspFocusId(): string | null {
      return state.searching ? TSP_SEARCH_ID : null;
    },
  };
}
