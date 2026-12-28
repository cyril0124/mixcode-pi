/**
 * mpi-swarm: dock widget summarizing live swarm members and recent board activity.
 * Runs on both classic TUI and Tern Surface Protocol (TSP) with native semantic nodes.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Spacer,
  Text,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { SwarmBoardMessage, SwarmMember, SwarmState, TspEvent, TspNode } from "./types.js";

export const SWARM_WIDGET_ID = "mpi-swarm-widget";
const MAX_ROWS = 6;
const MORE_KEY = "__more__";

interface WidgetHitRow {
  readonly start: number;
  readonly height: number;
  readonly key: string;
  readonly memberName: string | undefined;
}

export interface SwarmWidgetSnapshot {
  readonly swarm: SwarmState | undefined;
  readonly messages: readonly SwarmBoardMessage[];
  readonly selfName: string;
}

function pad(text: string, width: number): string {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export function memberStatusGlyph(
  status: SwarmMember["status"],
  health?: SwarmMember["health"],
): {
  glyph: string;
  label: string;
  tone: "success" | "warning" | "error" | "dim";
  dot: "success" | "warning" | "error" | "muted";
} {
  if (status !== "killed" && health === "error") {
    return { glyph: "!", label: "error", tone: "error", dot: "error" };
  }
  if (status !== "killed" && health === "needs-input") {
    return { glyph: "?", label: "needs-input", tone: "warning", dot: "warning" };
  }
  if (status !== "killed" && health === "stalled") {
    return { glyph: "!", label: "stalled", tone: "error", dot: "error" };
  }
  switch (status) {
    case "working":
      return { glyph: "*", label: "working", tone: "warning", dot: "warning" };
    case "waiting":
      return { glyph: "-", label: "waiting", tone: "success", dot: "success" };
    case "stopped":
      return { glyph: "!", label: "stopped", tone: "error", dot: "error" };
    case "killed":
      return { glyph: "x", label: "killed", tone: "dim", dot: "muted" };
  }
}

export function sortSwarmMembers(members: readonly SwarmMember[]): SwarmMember[] {
  const order: Record<SwarmMember["status"], number> = {
    working: 0,
    waiting: 1,
    stopped: 2,
    killed: 3,
  };
  return [...members].sort((a, b) => {
    const diff = order[a.status] - order[b.status];
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
}

function widgetBorderTone(
  hasStopped: boolean,
  stalled: number,
  errored: number,
  needsInput: number,
): "error" | "warning" | "accent" {
  if (hasStopped || stalled > 0 || errored > 0) return "error";
  if (needsInput > 0) return "warning";
  return "accent";
}

function widgetHealthMark(counts: {
  hasStopped: boolean;
  stalled: number;
  errored: number;
  needsInput: number;
  working: number;
  liveTotal: number;
}): "error" | "warning" | "live" | "idle" {
  if (counts.hasStopped || counts.stalled > 0 || counts.errored > 0) return "error";
  if (counts.needsInput > 0 || counts.working > 0) return "warning";
  if (counts.liveTotal > 0) return "live";
  return "idle";
}

export function formatAlertSummary(counts: {
  errored: number;
  stalled: number;
  needsInput: number;
  stopped?: number;
}): string {
  const parts: string[] = [];
  if (counts.errored > 0) parts.push(`${counts.errored} error`);
  if (counts.stalled > 0) parts.push(`${counts.stalled} stalled`);
  if (counts.needsInput > 0) parts.push(`${counts.needsInput} needs-input`);
  if ((counts.stopped ?? 0) > 0) parts.push(`${counts.stopped} stopped`);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

export function formatCompactTokens(tokens: number | undefined): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${Math.round(tokens)}`;
}

export function formatMemberUsage(
  member: Pick<SwarmMember, "tokensTotal" | "cost" | "contextPercent">,
): string {
  const parts: string[] = [];
  const tok = formatCompactTokens(member.tokensTotal);
  if (tok) parts.push(`${tok} tok`);
  if (member.contextPercent !== undefined && Number.isFinite(member.contextPercent)) {
    parts.push(`${Math.round(member.contextPercent)}%`);
  }
  if (member.cost !== undefined && Number.isFinite(member.cost) && member.cost > 0) {
    parts.push(`$${member.cost < 0.01 ? member.cost.toFixed(4) : member.cost.toFixed(2)}`);
  }
  return parts.join(" · ");
}

export function formatSwarmTotalUsage(members: readonly SwarmMember[]): string {
  let tokens = 0;
  let cost = 0;
  for (const m of members) {
    if (m.tokensTotal) tokens += m.tokensTotal;
    if (m.cost) cost += m.cost;
  }
  const parts: string[] = [];
  const tok = formatCompactTokens(tokens);
  if (tok) parts.push(`${tok} tok`);
  if (cost > 0) parts.push(`$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

export function formatSwarmHeading(
  swarm: Pick<SwarmState, "badge" | "title">,
  sep: ":" | "·",
): string {
  const prefix = swarm.badge ? `Swarm #${swarm.badge}` : "Swarm";
  const title = swarm.title.trim();
  if (!title || title.toLowerCase() === prefix.toLowerCase()) {
    return prefix;
  }
  return sep === ":" ? `${prefix}: ${title}` : `${prefix} · ${title}`;
}

function summarizeSwarmWidget(swarm: SwarmState, selfName: string) {
  const liveMembers = sortSwarmMembers(swarm.members.filter((m) => m.status !== "killed"));
  const working = liveMembers.filter((m) => m.status === "working").length;
  const waiting = liveMembers.filter((m) => m.status === "waiting").length;
  const needsInput = liveMembers.filter((m) => m.health === "needs-input").length;
  const stalled = liveMembers.filter((m) => m.health === "stalled").length;
  const errored = liveMembers.filter((m) => m.health === "error").length;
  const stopped = liveMembers.filter((m) => m.status === "stopped").length;
  const hasStopped = stopped > 0;
  const shown = liveMembers.slice(0, MAX_ROWS);
  const hidden = liveMembers.length - shown.length;
  const ownerMeta =
    selfName !== "coordinator"
      ? ` · you: @${selfName} · coord: ${swarm.coordinatorTabTitle ?? "coordinator"}`
      : "";
  const alertMeta = formatAlertSummary({ errored, stalled, needsInput, stopped });
  const usageMeta = formatSwarmTotalUsage(swarm.members);
  return {
    liveMembers,
    working,
    waiting,
    needsInput,
    stalled,
    errored,
    hasStopped,
    shown,
    hidden,
    ownerMeta,
    alertMeta,
    usageMeta,
  };
}

function buildSwarmWidgetLines(
  snapshot: SwarmWidgetSnapshot,
  width: number,
  theme: Theme,
  hoveredKey?: string,
): { lines: string[]; hits: WidgetHitRow[] } {
  const swarm = snapshot.swarm;
  if (!swarm) return { lines: [], hits: [] };

  const stats = summarizeSwarmWidget(swarm, snapshot.selfName);
  const {
    working,
    waiting,
    needsInput,
    stalled,
    errored,
    hasStopped,
    shown,
    hidden,
    ownerMeta,
    alertMeta,
    usageMeta,
  } = stats;

  const borderTone = widgetBorderTone(hasStopped, stalled, errored, needsInput);
  const borderColor = (text: string) => theme.fg(borderTone, text);
  const output: string[] = [];
  const hits: WidgetHitRow[] = [];
  const append = (component: Component) => {
    const start = output.length;
    const rendered = component.render(width);
    output.push(...rendered);
    return { start, height: rendered.length };
  };

  append(new DynamicBorder(borderColor));
  const headerHit = append(
    new Text(
      theme.fg("accent", theme.bold(formatSwarmHeading(swarm, ":"))) +
        theme.fg(
          "dim",
          ` (${working} working · ${waiting} waiting${alertMeta} · ${snapshot.messages.length} msgs${usageMeta}${ownerMeta})  ·  click or /swarm`,
        ),
      1,
      0,
    ),
  );
  hits.push({ ...headerHit, key: MORE_KEY, memberName: undefined });
  append(new Spacer(1));

  const contentWidth = Math.max(24, width - 6);
  const nameWidth = Math.min(20, Math.max(10, Math.floor(contentWidth * 0.25)));
  const wsWidth = 9;
  const statusWidth = 11;
  const modelWidth = Math.max(10, contentWidth - nameWidth - wsWidth - statusWidth - 8);

  const bgFor = (key: string) =>
    hoveredKey === key && typeof theme.bg === "function"
      ? (line: string) => theme.bg("selectedBg", line)
      : undefined;

  if (shown.length === 0) {
    const { start, height } = append(
      new Text(theme.fg("dim", " No workers yet. Use /swarm or swarm tool to add workers."), 1, 0),
    );
    hits.push({ start, height, key: MORE_KEY, memberName: undefined });
  } else {
    for (const member of shown) {
      const { glyph, label: statusLabel, tone } = memberStatusGlyph(member.status, member.health);
      const statusCell = theme.fg(tone, pad(`${glyph} ${statusLabel}`, statusWidth + 2));
      const label = member.tabTitle ? `${member.name} (${member.tabTitle})` : member.name;
      const nameCell = theme.fg("text", pad(label, nameWidth));
      const wsCell = theme.fg("dim", pad(member.workspace, wsWidth));
      const usage = formatMemberUsage(member);
      const detail = member.lastTool
        ? usage
          ? `${member.lastTool} · ${usage}`
          : member.lastTool
        : usage
          ? `${member.model ?? "inherit"} · ${usage}`
          : (member.model ?? "inherit");
      const modelCell = theme.fg("dim", pad(detail, modelWidth));
      const line = ` ${statusCell} ${nameCell} ${wsCell} ${modelCell}`.trimEnd();
      const { start, height } = append(new Text(line, 1, 0, bgFor(member.name)));
      hits.push({ start, height, key: member.name, memberName: member.name });
    }
    if (hidden > 0) {
      const { start, height } = append(
        new Text(theme.fg("dim", ` … ${hidden} more workers`), 1, 0, bgFor(MORE_KEY)),
      );
      hits.push({ start, height, key: MORE_KEY, memberName: undefined });
    }
  }

  const lastMsg = snapshot.messages[snapshot.messages.length - 1];
  if (lastMsg) {
    const preview = truncateToWidth(
      `Board #${lastMsg.id} [${lastMsg.from}]: ${lastMsg.text.replace(/\s+/g, " ")}`,
      contentWidth,
      "…",
    );
    const previewHit = append(new Text(theme.fg("dim", ` ${preview}`), 1, 0));
    hits.push({ ...previewHit, key: MORE_KEY, memberName: undefined });
  }

  append(new DynamicBorder(borderColor));
  return { lines: output, hits };
}

export class SwarmWidgetComponent implements Component {
  private hits: WidgetHitRow[] = [];
  private hoveredKey: string | undefined;
  private pressedHit: WidgetHitRow | undefined;

  constructor(
    private readonly getSnapshot: () => SwarmWidgetSnapshot,
    private readonly theme: Theme,
    private readonly onOpenBoard: (memberName: string | undefined) => void,
    private readonly onFocusMember?: (memberName: string) => void,
  ) {}

  render(width: number): string[] {
    const rendered = buildSwarmWidgetLines(this.getSnapshot(), width, this.theme, this.hoveredKey);
    this.hits = rendered.hits;
    if (
      this.hoveredKey !== undefined &&
      !this.hits.some((entry) => entry.key === this.hoveredKey)
    ) {
      this.hoveredKey = undefined;
    }
    return rendered.lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const x = Math.floor(event.x);
    const y = Math.floor(event.y);
    const insideX = x >= 0 && x < event.width;
    const hit = insideX
      ? this.hits.find((entry) => y >= entry.start && y < entry.start + entry.height)
      : undefined;

    if (event.type === "move" && event.button === "none") {
      this.pressedHit = undefined;
      const nextKey = hit?.key;
      const changed = nextKey !== this.hoveredKey;
      this.hoveredKey = nextKey;
      if (nextKey !== undefined) return { handled: true, render: changed };
      return changed ? { handled: true, render: true } : undefined;
    }

    if (event.type === "drag") {
      this.pressedHit = undefined;
      return undefined;
    }

    const isPrimary = event.button === "left" && (event.type === "press" || event.type === "click");
    if (!isPrimary) return undefined;

    if (event.type === "press") {
      if (!hit) return undefined;
      this.pressedHit = hit;
      this.hoveredKey = undefined;
      return { handled: true, render: false };
    }

    const target = this.pressedHit ?? hit;
    this.pressedHit = undefined;
    if (!target) return undefined;
    this.onOpenBoard(target.memberName);
    return { handled: true };
  }

  invalidate(): void {}

  renderTsp(): TspNode | null {
    const snap = this.getSnapshot();
    const swarm = snap.swarm;
    if (!swarm) return null;

    const stats = summarizeSwarmWidget(swarm, snap.selfName);
    const {
      liveMembers,
      working,
      waiting,
      needsInput,
      stalled,
      errored,
      hasStopped,
      shown,
      hidden,
      ownerMeta,
      alertMeta,
      usageMeta,
    } = stats;
    const mark = widgetHealthMark({
      hasStopped,
      stalled,
      errored,
      needsInput,
      working,
      liveTotal: liveMembers.length,
    });
    const children: TspNode[] = [];

    if (shown.length > 0) {
      children.push({
        id: "members",
        k: "table",
        p: {
          selectable: true,
          cols: [
            { id: "name", head: "Worker", grow: 1, truncate: "end", priority: 5 },
            { id: "status", head: "State", mono: true, priority: 4 },
            { id: "activity", head: "Activity", mono: true, truncate: "end", priority: 3 },
            { id: "usage", head: "Usage", mono: true, priority: 2 },
            { id: "model", head: "Model", mono: true, truncate: "end", priority: 1 },
          ],
          rows: shown.map((member) => {
            const st = memberStatusGlyph(member.status, member.health);
            return {
              id: member.name,
              cells: {
                name: {
                  text: member.tabTitle ? `${member.name} (${member.tabTitle})` : member.name,
                  dot: st.dot,
                },
                status: st.label,
                activity: member.lastTool ?? member.workspace,
                usage: formatMemberUsage(member) || "-",
                model: member.model ?? "inherit",
              },
            };
          }),
        },
      });
    } else {
      children.push({
        id: "empty",
        k: "text",
        p: {
          text: "No workers yet. Open /swarm to spawn workers or post to the board.",
          tone: "muted",
        },
      });
    }

    const lastMsg = snap.messages[snap.messages.length - 1];
    if (lastMsg) {
      children.push({
        id: "latest",
        k: "text",
        p: {
          text: `#${lastMsg.id} [${lastMsg.from}]: ${lastMsg.text.replace(/\s+/g, " ").slice(0, 120)}`,
          tone: "muted",
          truncate: "end",
        },
      });
    }

    const footerButtons: TspNode[] = [
      {
        id: "open-board",
        k: "button",
        p: {
          text: hidden > 0 ? `Open board (+${hidden} more)` : "Open board",
          variant: "quiet",
          size: "sm",
          actions: { click: "open-board" },
        },
      },
      ...(snap.selfName !== "coordinator" && this.onFocusMember
        ? [
            {
              id: "focus-coord",
              k: "button",
              p: {
                text: `Coord (${swarm.coordinatorTabTitle ?? "coordinator"})`,
                variant: "quiet",
                size: "sm",
                actions: { click: "focus-coordinator" },
              },
            } satisfies TspNode,
          ]
        : []),
    ];
    children.push({
      id: "actions",
      k: "row",
      p: { gap: "sm", align: "center" },
      c: footerButtons,
    });

    return {
      id: "root",
      k: "section",
      p: {
        head: formatSwarmHeading(swarm, "·"),
        meta: `${working} working · ${waiting} waiting${alertMeta} · ${snap.messages.length} msgs${usageMeta}${ownerMeta}`,
        mark,
      },
      c: children,
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (
      event.id === "members" &&
      typeof event.item === "string" &&
      (event.ev === "select" || event.ev === "activate")
    ) {
      if (event.ev === "activate" && this.onFocusMember) {
        this.onFocusMember(event.item);
      } else {
        this.onOpenBoard(event.item);
      }
      return true;
    }
    if (event.ev === "action" && event.act === "open-board") {
      this.onOpenBoard(undefined);
      return true;
    }
    if (event.ev === "action" && event.act === "focus-coordinator" && this.onFocusMember) {
      this.onFocusMember("coordinator");
      return true;
    }
    return false;
  }
}
