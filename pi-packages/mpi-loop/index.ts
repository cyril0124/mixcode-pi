/**
 * mpi-loop — Run a prompt on a recurring interval with TUI management
 *
 * Adapted from: https://github.com/emanuelcasco/pi-mono-extensions/blob/main/extensions/loop/index.ts
 * Adds: TUI widget (always-visible status below editor) + interactive overlay (keyboard nav + management)
 *
 * Usage:
 * /loop — open management overlay
 * /loop [interval] [--max-runs N] [--] <prompt> — start a new loop
 * /loop max-runs <id|name> <N|unlimited> — set total runs
 * /loop stop <id|name> — stop a specific loop
 * /loop interval <id|name> <interval> — reschedule an existing loop
 * /loop prompt <id|name> <prompt> — rewrite an existing loop prompt
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Text,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ParseResult } from "./loop-helpers.js";
import {
  DEFAULT_INTERVAL,
  formatInterval,
  formatRelativeTime,
  generateName,
  isStaleCtxError,
  type LoopConflictMode,
  LoopInputError,
  MAX_AGE_MS,
  MIN_INTERVAL_MS,
  parseArgs,
  parseIntervalToken,
  parseMaxRuns,
  validateRunLimit,
} from "./loop-helpers.js";
import { LoopManagementView, type TspEvent, type TspNode } from "./loop-management-view.js";

const USAGE_MESSAGE = `Usage: /loop [interval] [--max-runs N] [--] <prompt>

Run a prompt on a recurring interval.

Intervals: Ns, Nm, Nh, Nd (e.g. 5m, 30m, 2h, 1d). Minimum is 10s.
If no interval is specified, defaults to ${DEFAULT_INTERVAL}.
Max runs: positive safe integer, including the immediate first run; omitted means unlimited.
Place --max-runs before the prompt; the interval may appear before or after it.
Use -- to keep the remaining prompt literal.

Commands:
 /loop — open management overlay
 /loop help | --help | -h — show this usage message
 /loop [interval] [--max-runs N] [--] <prompt> — start a new loop
 /loop max-runs <id|name> <N|unlimited> — set total runs
 /loop stop <id|name> — stop a specific loop
 /loop interval <id|name> <interval> — reschedule an existing loop
 /loop prompt <id|name> <prompt> — rewrite an existing loop prompt

Examples:
 /loop 5m /review
 /loop 30m check the deploy
 /loop 1h run the tests
 /loop check the deploy (defaults to ${DEFAULT_INTERVAL})
 /loop check the deploy every 20m
 /loop interval 1 30s
 /loop 2h --max-runs 3 check deploy status
 /loop --max-runs 3 2h check deploy status
 /loop max-runs 1 5
 /loop max-runs 1 unlimited
 /loop prompt 1 check deploy status`;

interface LoopEntry {
  id: string;
  name: string;
  prompt: string;
  intervalMs: number;
  intervalLabel: string;
  fireCount: number;
  maxFireCount: number | null;
  nextRunAt: number;
  /** Timer-tick conflict policy. Manual fire / first immediate fire ignore this. */
  mode: LoopConflictMode;
  /** defer: at most one coalesced fire waiting for agent idle. */
  pending: boolean;
  timer: ReturnType<typeof setInterval>;
  expiryTimer: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// TUI Widget (always visible below editor)
// ---------------------------------------------------------------------------

const WIDGET_ID = "loop-widget";

/**
 * Opt-in prompt-history channel. The host dispatches registered commands before
 * the `input` event, so a history recorder never sees `/loop` input otherwise.
 * Nothing listens outside MixCode, which makes the emit a no-op there.
 */
const PROMPT_HISTORY_RECORD_EVENT = "mpi:prompt-history:record";

interface LoopHitRow {
  start: number;
  height: number;
  id: string;
}

/** Interactive below-editor table for active loops with per-row hover and click. */
class LoopWidgetComponent implements Component {
  private hits: LoopHitRow[] = [];
  private hoveredId: string | undefined;
  private pressedId: string | undefined;

  constructor(
    private readonly listLoops: () => LoopEntry[],
    private readonly theme: Theme,
    private readonly onSelect: (loopId: string) => void,
    private readonly onDispose: () => void,
  ) {}

  render(width: number): string[] {
    const loops = this.listLoops();
    if (loops.length === 0) {
      this.hits = [];
      this.hoveredId = undefined;
      return [];
    }
    if (this.hoveredId !== undefined && !loops.some((loop) => loop.id === this.hoveredId)) {
      this.hoveredId = undefined;
    }

    const theme = this.theme;
    const borderColor = (s: string) => theme.fg("accent", s);
    const output: string[] = [];
    const hits: LoopHitRow[] = [];
    const append = (component: Component) => {
      const start = output.length;
      const rendered = component.render(width);
      output.push(...rendered);
      return { start, height: rendered.length };
    };

    const innerWidth = Math.max(0, width - 2);
    append(new DynamicBorder(borderColor));
    const titleBase =
      theme.fg("accent", theme.bold("Active Loops")) + theme.fg("dim", ` (${loops.length})`);
    const titleHint = theme.fg("dim", "  ·  click or /loop to manage");
    const titleLine =
      visibleWidth(titleBase) + visibleWidth(titleHint) <= innerWidth
        ? titleBase + titleHint
        : truncateToWidth(titleBase, innerWidth, "");
    append(new Text(titleLine, 1, 0));

    const fitCell = (value: string, cellWidth: number): string => {
      const clipped = truncateToWidth(value.replace(/[\r\n]+/g, " "), cellWidth, "…");
      return clipped + " ".repeat(Math.max(0, cellWidth - visibleWidth(clipped)));
    };
    const runLabel = (loop: LoopEntry) =>
      loop.maxFireCount === null
        ? String(loop.fireCount)
        : `${loop.fireCount}/${loop.maxFireCount}`;
    const idWidth = Math.max(3, ...loops.map((loop) => visibleWidth(`#${loop.id}`)));
    const intervalWidth = 8;
    const nextWidth = 9;
    const runsWidth = Math.max(4, ...loops.map((loop) => visibleWidth(runLabel(loop))));
    const modeWidth = 5;

    // Reserve fixed columns first and give remaining width to PROMPT so narrow
    // terminals never wrap rows and wide terminals do not cap PROMPT at 28 chars.
    const showRuns = innerWidth >= 32;
    const showInterval = innerWidth >= 42;
    const showMode = innerWidth >= 50;
    const fixedWidth =
      idWidth +
      (showMode ? 1 + modeWidth : 0) +
      (showInterval ? 1 + intervalWidth : 0) +
      1 +
      nextWidth +
      (showRuns ? 1 + runsWidth : 0);
    const promptWidth = Math.max(6, innerWidth - fixedWidth - 1);

    const headerCells = [
      fitCell("ID", idWidth),
      ...(showMode ? [fitCell("MODE", modeWidth)] : []),
      ...(showInterval ? [fitCell("INTERVAL", intervalWidth)] : []),
      fitCell("PROMPT", promptWidth),
      fitCell("NEXT", nextWidth),
      ...(showRuns ? [fitCell("RUNS", runsWidth)] : []),
    ];
    append(new Text(theme.fg("dim", truncateToWidth(headerCells.join(" "), innerWidth, "")), 1, 0));

    for (const loop of loops) {
      const idText = theme.fg("accent", fitCell(`#${loop.id}`, idWidth));
      const modeText = theme.fg("dim", fitCell(loop.mode, modeWidth));
      const intervalText = theme.fg("dim", fitCell(loop.intervalLabel, intervalWidth));
      const promptText = theme.fg("text", fitCell(loop.prompt, promptWidth));
      const nextLabel = loop.pending ? "waiting" : formatRelativeTime(loop.nextRunAt);
      const nextText = theme.fg(loop.pending ? "warning" : "accent", fitCell(nextLabel, nextWidth));
      const countText = theme.fg("accent", fitCell(runLabel(loop), runsWidth));
      const rowCells = [
        idText,
        ...(showMode ? [modeText] : []),
        ...(showInterval ? [intervalText] : []),
        promptText,
        nextText,
        ...(showRuns ? [countText] : []),
      ];
      const rowLine = truncateToWidth(rowCells.join(" "), innerWidth, "");
      const bg =
        this.hoveredId === loop.id && typeof theme.bg === "function"
          ? (line: string) => theme.bg("selectedBg", line)
          : undefined;
      const { start, height } = append(new Text(rowLine, 1, 0, bg));
      hits.push({ start, height, id: loop.id });
    }

    append(new DynamicBorder(borderColor));
    this.hits = hits;
    return output;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const x = Math.floor(event.x);
    const y = Math.floor(event.y);
    const insideX = x >= 0 && x < event.width;
    const hit = insideX
      ? this.hits.find((entry) => y >= entry.start && y < entry.start + entry.height)
      : undefined;

    const isPassiveMove = event.type === "move" && event.button === "none";
    if (isPassiveMove) {
      this.pressedId = undefined;
      const nextId = hit?.id;
      const changed = nextId !== this.hoveredId;
      this.hoveredId = nextId;
      if (nextId !== undefined) return { handled: true, render: changed };
      return changed ? { handled: true, render: true } : undefined;
    }

    if (event.type === "drag") {
      this.pressedId = undefined;
      return undefined;
    }

    const isPrimaryPressOrClick =
      event.button === "left" && (event.type === "press" || event.type === "click");
    if (!isPrimaryPressOrClick) return undefined;

    if (event.type === "press") {
      if (!hit) return undefined;
      // Handle press so non-selection dock surfaces still synthesize a click on release.
      this.pressedId = hit.id;
      this.hoveredId = undefined;
      return { handled: true, render: false };
    }

    const targetId = this.pressedId ?? hit?.id;
    this.pressedId = undefined;
    if (targetId === undefined) return undefined;
    this.onSelect(targetId);
    return { handled: true };
  }

  invalidate(): void {}

  renderTsp(): TspNode | null {
    const loops = this.listLoops();
    if (loops.length === 0) return null;
    const anyPending = loops.some((loop) => loop.pending);
    return {
      id: "root",
      k: "section",
      p: {
        head: "Active Loops",
        meta: `${loops.length} active · click or /loop`,
        mark: anyPending ? "warning" : "live",
      },
      c: [
        {
          id: "loops",
          k: "table",
          p: {
            selectable: true,
            cols: [
              { id: "id", head: "ID", mono: true, priority: 3 },
              { id: "prompt", head: "Prompt", grow: 1, truncate: "end", priority: 5 },
              { id: "interval", head: "Interval", mono: true, priority: 2 },
              { id: "next", head: "Next", align: "end", mono: true, priority: 4 },
              { id: "runs", head: "Runs", align: "end", mono: true, priority: 1 },
            ],
            rows: loops.map((loop) => ({
              id: loop.id,
              cells: {
                id: { text: `#${loop.id}`, dot: loop.pending ? "warning" : "accent" },
                prompt: loop.prompt.replace(/[\r\n]+/g, " "),
                interval: loop.intervalLabel,
                next: loop.pending ? "waiting" : formatRelativeTime(loop.nextRunAt),
                runs:
                  loop.maxFireCount === null
                    ? String(loop.fireCount)
                    : `${loop.fireCount}/${loop.maxFireCount}`,
              },
            })),
          },
        },
      ],
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (
      event.id === "loops" &&
      typeof event.item === "string" &&
      (event.ev === "select" || event.ev === "activate")
    ) {
      this.onSelect(event.item);
      return true;
    }
    return false;
  }

  dispose(): void {
    this.hoveredId = undefined;
    this.pressedId = undefined;
    this.onDispose();
  }
}

class LoopWidget {
  private refreshInterval?: NodeJS.Timeout;
  private ctx?: ExtensionContext;
  private unsubscribe?: () => void;
  private mountedComponent?: LoopWidgetComponent;
  private mountedTui?: TUI;

  constructor(
    private pi: ExtensionAPI,
    /** Loops for THIS tab/extension instance only (factory-scoped map). */
    private listLoops: () => LoopEntry[],
    private onSelect: (loopId: string, ctx: ExtensionContext) => void,
  ) {}

  show(ctx: ExtensionContext): void {
    const ctxChanged = this.ctx !== ctx;
    this.ctx = ctx;

    try {
      if (this.listLoops().length === 0) {
        this.hide(ctx);
        return;
      }

      const canRepaintInPlace =
        !ctxChanged &&
        this.mountedComponent !== undefined &&
        typeof this.mountedTui?.requestRender === "function";
      if (canRepaintInPlace) {
        this.mountedTui!.requestRender();
      } else {
        this.resetMount();
        ctx.ui.setWidget(
          WIDGET_ID,
          (tui: TUI, theme: Theme) => {
            const component = new LoopWidgetComponent(
              this.listLoops,
              theme,
              (loopId) => {
                if (!this.ctx) return;
                this.onSelect(loopId, this.ctx);
              },
              () => {
                if (this.mountedComponent !== component) return;
                this.resetMount();
              },
            );
            this.mountedComponent = component;
            this.mountedTui = tui;
            return component;
          },
          { placement: "belowEditor" },
        );
      }

      if (!this.refreshInterval) {
        this.refreshInterval = setInterval(() => this.refresh(), 30000);
      }

      // Listen for loop changes
      if (!this.unsubscribe) {
        this.unsubscribe = this.pi.events.on("loop:change", () => this.refresh());
      }
    } catch (e) {
      if (!isStaleCtxError(e)) throw e;
      // Captured ctx died (session replace/reload) — stop async refresh paths.
      this.destroy();
    }
  }

  hide(ctx?: ExtensionContext): void {
    this.resetMount();
    const target = ctx ?? this.ctx;
    if (target) {
      try {
        target.ui.setWidget(WIDGET_ID, undefined);
      } catch (e) {
        if (!isStaleCtxError(e)) throw e;
      }
    }
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = undefined;
    }
  }

  private resetMount(): void {
    this.mountedComponent = undefined;
    this.mountedTui = undefined;
  }

  private refresh(): void {
    if (this.ctx) this.show(this.ctx);
  }

  destroy(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    this.hide();
    this.ctx = undefined;
  }
}

// Extension
// ---------------------------------------------------------------------------
// Loop state is factory-scoped so each MixCode tab (each ExtensionRunner load)
// gets an isolated pool. A module-level Map would leak loops across tabs.

export default function (pi: ExtensionAPI) {
  const activeLoops = new Map<string, LoopEntry>();
  let nextLoopId = 1;
  let widget: LoopWidget | undefined;
  let managementOverlayOpen = false;

  const listLoops = () => Array.from(activeLoops.values());

  // Command ctx is captured at schedule/reschedule time — dies on session replacement.
  const makeOnTimerTick = (loopId: string, ctx: ExtensionContext) => () => {
    const entry = activeLoops.get(loopId);
    if (!entry) return;
    try {
      if (ctx.isIdle()) {
        commitFire(entry, true);
        return;
      }
      if (entry.mode === "skip") {
        entry.nextRunAt = Date.now() + entry.intervalMs;
        pi.events.emit("loop:change", {});
        return;
      }
      entry.pending = true;
      pi.events.emit("loop:change", {});
    } catch (e) {
      if (!isStaleCtxError(e)) throw e;
      cancelLoop(entry);
      pi.events.emit("loop:change", {});
    }
  };

  const openLoopManagement = async (
    ctx: ExtensionContext,
    initialLoopId?: string,
  ): Promise<void> => {
    if (ctx.hasUI === false || typeof ctx.ui.custom !== "function") return;
    managementOverlayOpen = true;
    try {
      await ctx.ui.custom<void>(
        (tui, theme, _kb, done) =>
          new LoopManagementView(
            theme,
            () => tui.requestRender(),
            () => {
              // Clear synchronously so a click right after close is not dropped before the promise settles.
              managementOverlayOpen = false;
              done(undefined);
            },
            () => Math.floor(tui.terminal.rows * 0.8),
            {
              getLoops: listLoops,
              fire: (prompt) => {
                deliverPrompt(prompt, ctx.isIdle());
              },
              setMode: (id, mode) => {
                const entry = activeLoops.get(id);
                if (!entry) return;
                entry.mode = mode;
                if (mode === "skip") entry.pending = false;
                pi.events.emit("loop:change", {});
              },
              setMaxFireCount: (id, maxFireCount) => {
                const entry = activeLoops.get(id);
                if (entry) setMaxFireCount(entry, maxFireCount);
              },
              setInterval: (id, intervalMs) => {
                const entry = activeLoops.get(id);
                if (!entry) return;
                rescheduleLoop(
                  entry,
                  Math.max(intervalMs, MIN_INTERVAL_MS),
                  makeOnTimerTick(id, ctx),
                );
                pi.events.emit("loop:change", {});
              },
              setPrompt: (id, prompt) => {
                const entry = activeLoops.get(id);
                if (!entry) return;
                entry.prompt = prompt;
                pi.events.emit("loop:change", {});
              },
              remove: (id) => {
                const entry = activeLoops.get(id);
                if (entry) cancelLoop(entry);
                pi.events.emit("loop:change", {});
              },
              clear: () => {
                cancelAllLoops();
                pi.events.emit("loop:change", {});
              },
            },
            initialLoopId,
          ),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "78%",
            maxHeight: "80%",
            margin: 1,
          },
        },
      );
    } finally {
      managementOverlayOpen = false;
    }
  };

  const generateId = () => String(nextLoopId++);

  const cancelLoop = (entry: LoopEntry): void => {
    clearInterval(entry.timer);
    clearTimeout(entry.expiryTimer);
    activeLoops.delete(entry.id);
  };

  const setMaxFireCount = (entry: LoopEntry, maxFireCount: number | null): void => {
    validateRunLimit(maxFireCount, entry.fireCount);
    entry.maxFireCount = maxFireCount;
    if (maxFireCount !== null && entry.fireCount === maxFireCount) cancelLoop(entry);
    pi.events.emit("loop:change", {});
  };

  /** Replace the recurring timer only — prompt/mode/expiry/pending stay put. */
  const rescheduleLoop = (entry: LoopEntry, intervalMs: number, onTimerTick: () => void): void => {
    clearInterval(entry.timer);
    entry.intervalMs = intervalMs;
    entry.intervalLabel = formatInterval(intervalMs);
    entry.nextRunAt = Date.now() + intervalMs;
    entry.timer = setInterval(onTimerTick, intervalMs);
  };

  const cancelAllLoops = (): number => {
    const count = activeLoops.size;
    for (const entry of activeLoops.values()) {
      cancelLoop(entry);
    }
    return count;
  };

  const findLoop = (idOrName: string): LoopEntry | undefined => {
    const byId = activeLoops.get(idOrName);
    if (byId) return byId;
    for (const entry of activeLoops.values()) {
      if (entry.name === idOrName) return entry;
    }
    return undefined;
  };

  // A loop prompt is scheduled user input, so it expands like typed input:
  // `/cmd` dispatches, `/skill:x` and prompt templates expand. Without
  // expandPromptTemplates (pi defaults it to false) they reach the model as literal text.
  const deliverPrompt = (prompt: string, idle: boolean): boolean => {
    try {
      if (idle) pi.sendUserMessage(prompt, { expandPromptTemplates: true });
      else pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: true });
      return true;
    } catch (e) {
      if (!isStaleCtxError(e)) throw e;
      return false;
    }
  };

  const commitFire = (entry: LoopEntry, idle: boolean) => {
    entry.pending = false;
    entry.fireCount++;
    entry.nextRunAt = Date.now() + entry.intervalMs;
    const reachedLimit = entry.maxFireCount !== null && entry.fireCount >= entry.maxFireCount;
    if (reachedLimit) cancelLoop(entry);
    pi.events.emit("loop:change", {});
    if (!deliverPrompt(entry.prompt, idle)) {
      // Runtime/pi for this extension instance is dead — drop all local loops.
      cancelAllLoops();
      widget?.destroy();
      widget = undefined;
    }
  };

  /** Flush coalesced defer ticks once the agent is actually idle. */
  const flushPending = (ctx: { isIdle: () => boolean }) => {
    try {
      if (!ctx.isIdle()) return;
      for (const entry of activeLoops.values()) {
        if (!entry.pending) continue;
        commitFire(entry, ctx.isIdle());
      }
    } catch (e) {
      if (!isStaleCtxError(e)) throw e;
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    // Replace widget without leaking the previous interval/subscription.
    widget?.destroy();
    widget = new LoopWidget(pi, listLoops, (loopId, targetCtx) => {
      if (managementOverlayOpen) return;
      void openLoopManagement(targetCtx, loopId).catch(() => {});
    });
    if (activeLoops.size > 0) {
      widget.show(ctx);
    }
  });

  // agent_end fires while isIdle is still false; only agent_settled is truly idle.
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted) return;
    flushPending(ctx);
  });

  pi.on("session_shutdown", () => {
    managementOverlayOpen = false;
    cancelAllLoops();
    if (widget) {
      widget.destroy();
      widget = undefined;
    }
  });

  /**
   * Option area of the creation form — interval tokens and a complete
   * "--max-runs N" — with the head to build candidates from. Null once prompt
   * text has started or the count is still missing.
   */
  const optionsHead = (tokens: string[]): string | null => {
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token === "--max-runs") {
        if (!/^\d+$/.test(tokens[index + 1] ?? "")) return null;
        index++;
        continue;
      }
      if (parseIntervalToken(token) === null) return null;
    }
    return tokens.length > 0 ? `${tokens.join(" ")} ` : "";
  };

  /** Creation-form options, repeated onto the head because pi replaces the whole argument text. */
  const creationOptions = (head: string) => [
    ...(head === "" || /^(?:\d+(?:\.\d+)?[smhd]\s+)*$/i.test(head)
      ? [
          {
            label: "--max-runs <N>",
            description: "Cap the total number of runs",
            value: `${head}--max-runs `,
          },
        ]
      : []),
    {
      label: "--",
      description: "Treat the rest as the literal prompt",
      value: `${head}-- `,
    },
  ];

  pi.registerCommand("loop", {
    description: `Run a prompt on a recurring interval. Usage: /loop [interval] [--max-runs N] <prompt> (default: ${DEFAULT_INTERVAL})`,
    ...({ argumentHint: "[interval] [--max-runs N] <prompt>" } as Record<string, unknown>),
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trim();

      // If empty or only whitespace, show subcommands
      if (!trimmed) {
        return [
          {
            label: "max-runs <id|name> <N|unlimited>",
            description: "Set total runs",
            value: "max-runs ",
          },
          { label: "stop <id|name>", description: "Stop a running loop", value: "stop " },
          {
            label: "interval <id|name> <interval>",
            description: "Reschedule a running loop",
            value: "interval ",
          },
          {
            label: "prompt <id|name> <prompt>",
            description: "Rewrite a running loop prompt",
            value: "prompt ",
          },
          { label: "30s <prompt>", description: "Run prompt every 30 seconds", value: "30s " },
          { label: "1m <prompt>", description: "Run prompt every 1 minute", value: "1m " },
          { label: "5m <prompt>", description: "Run prompt every 5 minutes", value: "5m " },
          { label: "help", description: "Show /loop usage and examples", value: "help" },
        ];
      }

      // A partial token starting with "-" is a creation-form option being typed.
      const tokens = trimmed.split(/\s+/);
      const partial = /\s$/.test(prefix) ? "" : (tokens.pop() ?? "");
      if (partial.startsWith("-")) {
        const head = optionsHead(tokens);
        if (head !== null) {
          const matched = creationOptions(head).filter((option) =>
            option.label.startsWith(partial),
          );
          return matched.length > 0 ? matched : null;
        }
      }

      // A trailing space inside the option area leaves the remaining options free
      // to suggest; any other trailing word means the prompt has started.
      if (/\s$/.test(prefix)) {
        const head = optionsHead(tokens);
        if (head !== null) return creationOptions(head);
      }

      if (/^max-runs(?:\s|$)/.test(trimmed)) {
        const rest = trimmed.slice("max-runs".length).trim();
        const parts = rest.split(/\s+/).filter(Boolean);
        const [id, value] = parts;
        // The value token accepts any positive integer, so only "unlimited" is offered.
        if (id !== undefined && (parts.length > 1 || /\s$/.test(prefix))) {
          if (value !== undefined && !"unlimited".startsWith(value.toLowerCase())) return null;
          return [
            {
              label: "unlimited",
              description: `No total run limit for ${id}`,
              value: `max-runs ${id} unlimited`,
            },
          ];
        }
        const query = rest.toLowerCase();
        const matched = listLoops().filter(
          (loop) => loop.id.startsWith(query) || loop.name.toLowerCase().startsWith(query),
        );
        if (matched.length === 0) return null;
        return matched.map((loop) => ({
          label: `${loop.id} (${loop.name})`,
          description: `Total: ${loop.maxFireCount ?? "unlimited"}; executed: ${loop.fireCount}`,
          value: `max-runs ${loop.id} `,
        }));
      }

      // If starts with "stop", show loop IDs
      if (trimmed.startsWith("stop")) {
        const loops = Array.from(activeLoops.values());
        if (loops.length === 0) return null;
        return loops.map((loop) => ({
          label: `${loop.id} (${loop.name})`,
          description: `Stop "${loop.prompt}"`,
          value: `stop ${loop.id}`,
        }));
      }

      // "interval" / "interval <id>" → loop ids; after id, suggest interval tokens
      if (trimmed === "interval" || trimmed.startsWith("interval ")) {
        const rest = trimmed.slice("interval".length).trim();
        const loops = Array.from(activeLoops.values());
        if (!rest) {
          if (loops.length === 0) return null;
          return loops.map((loop) => ({
            label: `${loop.id} (${loop.name})`,
            description: `Current: ${loop.intervalLabel}`,
            value: `interval ${loop.id} `,
          }));
        }
        const parts = rest.split(/\s+/);
        // After id is chosen, do not force interval presets — free-type Ns/Nm/Nh/Nd.
        if (parts.length >= 2) return null;
        const q = parts[0]!.toLowerCase();
        const matched = loops.filter(
          (loop) => loop.id.startsWith(q) || loop.name.toLowerCase().startsWith(q),
        );
        if (matched.length === 0) return null;
        return matched.map((loop) => ({
          label: `${loop.id} (${loop.name})`,
          description: `Current: ${loop.intervalLabel}`,
          value: `interval ${loop.id} `,
        }));
      }

      // "prompt" / "prompt <id>" → loop ids; after id, free-type new prompt text.
      if (trimmed === "prompt" || trimmed.startsWith("prompt ")) {
        const rest = trimmed.slice("prompt".length).trim();
        const loops = Array.from(activeLoops.values());
        if (!rest) {
          if (loops.length === 0) return null;
          return loops.map((loop) => ({
            label: `${loop.id} (${loop.name})`,
            description: `Current: ${loop.prompt}`,
            value: `prompt ${loop.id} `,
          }));
        }
        const parts = rest.split(/\s+/);
        if (parts.length >= 2) return null;
        const q = parts[0]!.toLowerCase();
        const matched = loops.filter(
          (loop) => loop.id.startsWith(q) || loop.name.toLowerCase().startsWith(q),
        );
        if (matched.length === 0) return null;
        return matched.map((loop) => ({
          label: `${loop.id} (${loop.name})`,
          description: `Current: ${loop.prompt}`,
          value: `prompt ${loop.id} `,
        }));
      }

      return null;
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();

      // ── No args: open management overlay ──────────────────────────
      if (!trimmed) {
        await openLoopManagement(ctx);
        return;
      }

      if (trimmed === "help" || trimmed === "--help" || trimmed === "-h") {
        ctx.ui.notify(USAGE_MESSAGE, "info");
        return;
      }

      if (/^max-runs(?:\s|$)/.test(trimmed)) {
        const parts = trimmed.split(/\s+/);
        if (parts.length !== 3) {
          ctx.ui.notify("Error: Usage: /loop max-runs <id|name> <N|unlimited>", "warning");
          return;
        }
        const entry = findLoop(parts[1]!);
        if (!entry) {
          ctx.ui.notify(`Error: No loop found with ID or name "${parts[1]}".`, "warning");
          return;
        }
        let maxFireCount: number | null;
        try {
          maxFireCount = parseMaxRuns(parts[2]!, entry.fireCount);
        } catch (error) {
          if (!(error instanceof LoopInputError)) throw error;
          ctx.ui.notify(error.message, "warning");
          return;
        }
        setMaxFireCount(entry, maxFireCount);
        const stopped = maxFireCount !== null && maxFireCount === entry.fireCount;
        ctx.ui.notify(
          `Loop "${entry.name}" (ID: ${entry.id}) total runs: ${maxFireCount ?? "unlimited"}.` +
            (stopped ? " Stopped: total already reached." : ""),
          "info",
        );
        if (widget) widget.show(ctx);
        return;
      }

      // ── Stop subcommand ─────────────────────────────────────────────
      if (trimmed.startsWith("stop ")) {
        const idOrName = trimmed.slice(5).trim();
        const entry = findLoop(idOrName);
        if (!entry) {
          ctx.ui.notify(
            `No loop found with ID or name "${idOrName}". Use /loop to see active loops.`,
            "warning",
          );
          return;
        }
        cancelLoop(entry);
        ctx.ui.notify(`Loop "${entry.name}" (ID: ${entry.id}) stopped.`, "info");
        pi.events.emit("loop:change", {});
        if (widget) widget.show(ctx);
        return;
      }

      if (trimmed === "stop") {
        ctx.ui.notify(USAGE_MESSAGE, "warning");
        return;
      }

      // ── Interval (reschedule) subcommand ─────────────────────────────
      if (trimmed === "interval" || trimmed.startsWith("interval ")) {
        const rest = trimmed.slice("interval".length).trim();
        const parts = rest.split(/\s+/).filter(Boolean);
        if (parts.length < 2) {
          ctx.ui.notify(USAGE_MESSAGE, "warning");
          return;
        }
        const idOrName = parts[0]!;
        const intervalToken = parts[1]!;
        const entry = findLoop(idOrName);
        if (!entry) {
          ctx.ui.notify(
            `No loop found with ID or name "${idOrName}". Use /loop to see active loops.`,
            "warning",
          );
          return;
        }
        const intervalMs = parseIntervalToken(intervalToken);
        if (intervalMs === null) {
          ctx.ui.notify(
            `Invalid interval "${intervalToken}". Use Ns/Nm/Nh/Nd (e.g. 30s, 5m).`,
            "warning",
          );
          return;
        }
        if (intervalMs < MIN_INTERVAL_MS) {
          ctx.ui.notify(
            `Interval "${intervalToken}" is below the minimum (${formatInterval(MIN_INTERVAL_MS)}). Using ${formatInterval(MIN_INTERVAL_MS)} instead.`,
            "warning",
          );
        }
        const effectiveMs = Math.max(intervalMs, MIN_INTERVAL_MS);
        rescheduleLoop(entry, effectiveMs, makeOnTimerTick(entry.id, ctx));
        ctx.ui.notify(
          `Loop "${entry.name}" (ID: ${entry.id}) rescheduled to every ${formatInterval(effectiveMs)}.`,
          "info",
        );
        pi.events.emit("loop:change", {});
        if (widget) widget.show(ctx);
        return;
      }

      // ── Prompt rewrite subcommand ────────────────────────────────────
      if (trimmed === "prompt" || trimmed.startsWith("prompt ")) {
        const rest = trimmed.slice("prompt".length).trim();
        // Keep remainder intact so multiline prompts survive (do not split on whitespace).
        const space = rest.search(/\s/);
        const idOrName = space === -1 ? rest : rest.slice(0, space);
        const newPrompt = space === -1 ? "" : rest.slice(space + 1).trim();
        if (!idOrName || !newPrompt) {
          ctx.ui.notify(USAGE_MESSAGE, "warning");
          return;
        }
        const entry = findLoop(idOrName);
        if (!entry) {
          ctx.ui.notify(
            `No loop found with ID or name "${idOrName}". Use /loop to see active loops.`,
            "warning",
          );
          return;
        }
        entry.prompt = newPrompt;
        ctx.ui.notify(
          `Loop "${entry.name}" (ID: ${entry.id}) prompt updated to "${newPrompt}".`,
          "info",
        );
        pi.events.emit("loop:change", {});
        if (widget) widget.show(ctx);
        return;
      }

      // ── Schedule ─────────────────────────────────────────────────────
      let parsed: ParseResult | null;
      try {
        parsed = parseArgs(trimmed);
      } catch (error) {
        if (!(error instanceof LoopInputError)) throw error;
        ctx.ui.notify(error.message, "warning");
        return;
      }
      if (!parsed?.prompt) {
        ctx.ui.notify(`Error: ${USAGE_MESSAGE}`, "warning");
        return;
      }

      const { prompt, intervalMs, intervalLabel } = parsed;

      if (intervalMs < MIN_INTERVAL_MS) {
        ctx.ui.notify(
          `Interval "${intervalLabel}" is below the minimum (${formatInterval(MIN_INTERVAL_MS)}). Using ${formatInterval(MIN_INTERVAL_MS)} instead.`,
          "warning",
        );
      }
      const effectiveMs = Math.max(intervalMs, MIN_INTERVAL_MS);

      const id = generateId();
      const name = generateName(prompt);

      // Timer ticks only: skip or coalesce-defer while busy. First/manual fire bypass this.
      const onTimerTick = makeOnTimerTick(id, ctx);
      const timer = setInterval(onTimerTick, effectiveMs);

      const expiryTimer = setTimeout(() => {
        const entry = activeLoops.get(id);
        if (!entry) return;
        cancelLoop(entry);
        try {
          ctx.ui.notify(
            `Loop "${entry.name}" (ID: ${id}) auto-expired after ${formatInterval(MAX_AGE_MS)}.`,
            "info",
          );
          pi.events.emit("loop:change", {});
          if (widget) widget.show(ctx);
        } catch (e) {
          if (!isStaleCtxError(e)) throw e;
          pi.events.emit("loop:change", {});
        }
      }, MAX_AGE_MS);

      const entry: LoopEntry = {
        id,
        name,
        prompt,
        intervalMs: effectiveMs,
        intervalLabel: formatInterval(effectiveMs),
        fireCount: 0,
        maxFireCount: parsed.maxFireCount,
        nextRunAt: Date.now() + effectiveMs,
        mode: "defer",
        pending: false,
        timer,
        expiryTimer,
      };
      activeLoops.set(id, entry);

      ctx.ui.notify(
        `Loop scheduled!\n` +
          ` ID: ${id}\n` +
          ` Name: ${name}\n` +
          ` Prompt: "${prompt}"\n` +
          ` Interval: every ${formatInterval(effectiveMs)}\n` +
          ` Total runs: ${parsed.maxFireCount ?? "unlimited"}\n` +
          ` Conflict: defer (toggle in /loop detail with m)\n` +
          ` Auto-expires: after ${formatInterval(MAX_AGE_MS)}\n` +
          ` Stop with: /loop stop ${id}`,
        "info",
      );

      // Only loop creation carries a reusable prompt; management subcommands do not.
      pi.events.emit(PROMPT_HISTORY_RECORD_EVENT, { text: `/loop ${trimmed}` });

      pi.events.emit("loop:change", {});
      if (widget) widget.show(ctx);

      // Immediate first run always delivers (not subject to skip/defer).
      commitFire(entry, ctx.isIdle());
    },
  });
}
