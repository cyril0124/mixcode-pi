import { Stack, truncateToWidth } from "../../../vendor/dependencies.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import type { ProcessInfo } from "../../../src/types.js";
import { LIVE_STATUSES } from "../../../src/types.js";
import { plainTextForDisplay, sanitizeForDisplay } from "../../shared/display-text.js";
import { displayTextOf, renderLogLine } from "../../shared/log-line.js";
import { renderProcessTab } from "../../shared/process-tabs.js";
import {
  clampNameColumn,
  LineComponent,
  LinesComponent,
  statusDot,
  statusColor,
} from "../../shared/ui.js";
import type { ProcessLogLine } from "../client.js";
import type { DockState } from "../widget/types.js";

export interface DockTspContext {
  cols: number;
  rows: number;
  capabilities?: { viewportPx?: { w: number }; touch?: boolean };
}

export interface DockTspEvent {
  ev: string;
  id?: string;
  act?: string;
  item?: string;
  value?: unknown;
}

export interface DockTspNode {
  id: string;
  k: string;
  p?: Record<string, unknown>;
  c?: DockTspNode[];
}

export const DOCK = "mpi.ps.dock";
export const ALL_RUNNING = "all-running";

export function dockButton(act: string, text: string): DockTspNode {
  return {
    id: DOCK + "." + act,
    k: "button",
    p: { text, size: "sm", variant: "quiet", actions: { click: act } },
  };
}

export function renderLogDockTsp(
  snapshot: LogDockSnapshot,
  context: DockTspContext,
  logRows: number,
): DockTspNode {
  const { pinnedProcess, processes, processLogStream, state } = snapshot;
  const children: DockTspNode[] = [];
  const root = { id: DOCK, k: "col", p: { gap: "xs" }, c: children };
  if (state.visibility === "closed" || !processes.length) return root;
  const expanded = state.visibility === "expanded";
  const viewportWidth = context.capabilities?.viewportPx?.w;
  const narrow =
    context.cols <= 64 ||
    (viewportWidth !== undefined && viewportWidth > 0 && viewportWidth <= 600);
  const live = processes.filter((process) => LIVE_STATUSES.has(process.status));
  const done = processes.filter((process) => process.success).length;
  const controls: DockTspNode[] = [
    {
      id: DOCK + ".label",
      k: "text",
      p: {
        spans: [
          {
            t: pinnedProcess ? plainTextForDisplay(pinnedProcess.name) : live.length + " running",
            s: "strong",
          },
          ...(!pinnedProcess && done ? [{ t: " · " + done + " done", s: "muted" }] : []),
        ],
        truncate: "end",
        grow: 1,
        min: { w: "0ch" },
      },
    },
  ];
  if (pinnedProcess) controls.push(dockButton("unpin", "Unpin"));
  controls.push(
    expanded ? dockButton("collapse", "Collapse") : dockButton("expand", "Expand"),
    dockButton("close", "Close"),
  );
  children.push({
    id: DOCK + ".head",
    k: "row",
    p: { align: "center", gap: "xs", wrap: true },
    c: controls,
  });
  if (expanded) {
    const options = live.slice();
    if (pinnedProcess && !LIVE_STATUSES.has(pinnedProcess.status)) options.push(pinnedProcess);
    const items = options.map((process) => ({
      id: process.id,
      label: plainTextForDisplay(process.name),
      tone: statusColor(process),
      badge: snapshot.notifyCounts.get(process.id)?.toString(),
    }));
    const active = pinnedProcess?.id ?? ALL_RUNNING;
    const id = DOCK + ".tabs";
    if (
      narrow ||
      items.reduce((sum, item) => sum + visibleWidth(item.label) + 6, 10) > context.cols
    ) {
      children.push({
        id,
        k: "select",
        p: {
          value: active,
          aria: "Pin process",
          options: [
            { value: ALL_RUNNING, label: "All running" },
            ...items.map((item) => ({ value: item.id, label: item.label, detail: item.badge })),
          ],
        },
      });
    } else {
      children.push({
        id,
        k: "tabs",
        p: { active, items: [{ id: ALL_RUNNING, label: "All running" }, ...items] },
      });
    }
    const failed = processes.filter(
      (process) =>
        !LIVE_STATUSES.has(process.status) && !process.success && process.id !== pinnedProcess?.id,
    );
    if (failed.length) {
      const spans = failed.map((process) => ({
        t: plainTextForDisplay(process.name) + " · " + process.status + "  ",
        s: String(statusColor(process)),
      }));
      children.push({ id: DOCK + ".finished", k: "text", p: { spans, truncate: "end" } });
    }
  }
  const height = expanded ? Math.max(1, Math.min(logRows, Math.floor(context.rows / 3))) : 2;
  const names = new Map(live.map((process) => [process.id, plainTextForDisplay(process.name)]));
  let entries: ProcessLogEntry[];
  if (pinnedProcess) {
    const lines =
      snapshot.pinnedLines.length || expanded
        ? snapshot.pinnedLines
        : processLogStream
            .filter((entry) => entry.processId === pinnedProcess.id)
            .map((entry) => entry.line);
    entries = compactRepeatedLines(lines).map((line) => ({ processId: pinnedProcess.id, line }));
  } else {
    entries = processLogStream.filter((entry) => names.has(entry.processId));
  }
  const labelWidth = Math.min(narrow ? 10 : 20, clampNameColumn(live, 20));
  const spans = entries.slice(-height).flatMap(({ line, processId }, index) => {
    const text = displayTextOf(line);
    const notified = snapshot.notifyLines.has(line.text) || snapshot.notifyLines.has(text);
    const prefix = pinnedProcess
      ? ""
      : truncateToWidth(names.get(processId) ?? processId, labelWidth, "…", true) + "  ";
    const width = Math.max(4, context.cols - visibleWidth(prefix) - 4);
    return [
      { t: (index ? "\n" : "") + prefix, s: "muted" },
      {
        t: truncateToWidth(text, width, "…") || " ",
        s: notified ? "accent" : line.type === "stderr" ? "warning" : "mono",
      },
    ];
  });
  if (!spans.length) spans.push({ t: "No output yet", s: "muted" });
  children.push({
    id: DOCK + ".output",
    k: "text",
    p: { role: "mpi.dlg.console-body", spans, wrap: "none", selectable: true },
  });
  return root;
}

export interface ProcessLogEntry {
  processId: string;
  line: ProcessLogLine;
}

export interface LogDockSnapshot {
  processes: ProcessInfo[];
  pinnedProcess: ProcessInfo | null;
  pinnedLines: ProcessLogLine[];
  processLogStream: ProcessLogEntry[];
  previews: Map<string, ProcessLogLine | null>;
  notifyLines: Set<string>;
  notifyCounts: Map<string, number>;
  state: DockState;
}

export function renderCollapsedDockLine(content: string, width: number): string {
  if (width <= 0) return "";

  const line = truncateToWidth(content, width, "", true);
  return `${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))}`;
}

export function renderLogDock(
  snapshot: LogDockSnapshot,
  theme: Theme,
  width: number,
  logRows: number,
): string[] {
  if (snapshot.state.visibility === "closed" || !snapshot.processes.length) return [];

  const body =
    snapshot.state.visibility === "expanded"
      ? buildExpandedBody(snapshot, theme, Math.max(1, logRows))
      : buildCollapsedBody(snapshot, theme);

  return renderMinimalBox(
    "Processes",
    body,
    theme,
    width,
    snapshot.state.visibility === "expanded",
  );
}

const SIDE_PADDING = 1;

// Omit the bottom border where the dock meets the editor.
function renderMinimalBox(
  title: string,
  body: Component,
  theme: Theme,
  width: number,
  withProcessStrip: boolean,
): string[] {
  const dim = (text: string) => theme.fg("dim", text);
  const lines: string[] = [];

  const label = `── ${title} `;
  const labelWidth = visibleWidth(label);
  if (labelWidth >= width) {
    lines.push(dim("─".repeat(Math.max(0, width))));
  } else {
    lines.push(dim(label) + dim("─".repeat(width - labelWidth)));
  }

  const innerWidth = Math.max(0, width - SIDE_PADDING * 2);
  const pad = " ".repeat(SIDE_PADDING);
  const bodyLines = body.render(innerWidth);

  if (!withProcessStrip) {
    for (const line of bodyLines) {
      const log = truncateToWidth(line, innerWidth, "", true);
      lines.push(`${pad}${log}${pad}`);
    }
    return lines;
  }

  if (bodyLines.length > 0) {
    const strip = truncateToWidth(bodyLines[0]!, innerWidth, "", true);
    lines.push(`${pad}${strip}${pad}`);
  }

  if (bodyLines.length > 1) {
    lines.push(dim("─".repeat(Math.max(0, width))));
    for (let i = 1; i < bodyLines.length; i++) {
      const log = truncateToWidth(bodyLines[i]!, innerWidth, "", true);
      lines.push(`${pad}${log}${pad}`);
    }
  }

  return lines;
}

function buildCollapsedBody(snapshot: LogDockSnapshot, theme: Theme): Component {
  return new LinesComponent((width) => renderCollapsedLogLines(snapshot, theme, width));
}

function buildExpandedBody(snapshot: LogDockSnapshot, theme: Theme, logRows: number): Component {
  const body = new Stack({ gap: 0 });
  body.addChild(new LineComponent((width) => renderProcessStrip(snapshot, theme, width)));
  body.addChild(
    new LinesComponent((width) => {
      const contentLines = snapshot.pinnedProcess
        ? renderPinnedLogLines(snapshot, theme, width, logRows)
        : renderAllRunningLogLines(snapshot, theme, width, logRows);
      return Array.from({ length: logRows }, (_, index) => contentLines[index] ?? "");
    }),
  );
  return body;
}

function renderCollapsedLogLines(snapshot: LogDockSnapshot, theme: Theme, width: number): string[] {
  const height = 2;
  const lines = snapshot.pinnedProcess
    ? renderCollapsedPinnedLogLines(snapshot, theme, width, height)
    : renderAllRunningLogLines(snapshot, theme, width, height);

  if (lines.length === 0) return ["", ""];
  return Array.from({ length: height }, (_, index) => lines[index] ?? "");
}

function renderCollapsedPinnedLogLines(
  snapshot: LogDockSnapshot,
  theme: Theme,
  width: number,
  height: number,
): string[] {
  if (snapshot.pinnedLines.length > 0) {
    return renderLogLines(snapshot.pinnedLines, snapshot, theme, width, height);
  }

  const processId = snapshot.pinnedProcess?.id;
  const lines = processId
    ? snapshot.processLogStream
        .filter((entry) => entry.processId === processId)
        .map((entry) => entry.line)
    : [];
  return renderLogLines(lines, snapshot, theme, width, height);
}

function renderProcessStrip(snapshot: LogDockSnapshot, theme: Theme, width: number): string {
  const liveOrVisible = snapshot.processes.filter(
    (process) => LIVE_STATUSES.has(process.status) || snapshot.pinnedProcess?.id === process.id,
  );
  const finished = snapshot.processes.filter(
    (process) => !LIVE_STATUSES.has(process.status) && snapshot.pinnedProcess?.id !== process.id,
  );

  // Show live and failed/killed processes individually; collapse only
  // exited-success into a single summary token.
  const exitedSuccess: ProcessInfo[] = [];
  const shown: ProcessInfo[] = [];
  for (const process of finished) {
    if (process.status === "exited" && process.success) {
      exitedSuccess.push(process);
    } else {
      shown.push(process);
    }
  }

  const ordered = [...liveOrVisible, ...shown];
  const parts = ordered.map((process) => renderProcessToken(process, snapshot, theme));
  if (exitedSuccess.length > 0) {
    const summary = {
      id: "_summary",
      name: "",
      status: "exited",
      success: true,
      exitCode: 0,
    } as ProcessInfo;
    parts.push(
      `${statusDot(summary, false, theme)} ${theme.fg("dim", `${exitedSuccess.length} done`)}`,
    );
  }

  return truncateToWidth(parts.join(" ") || theme.fg("dim", "No running processes"), width);
}

function renderPinnedLogLines(
  snapshot: LogDockSnapshot,
  theme: Theme,
  width: number,
  height: number,
): string[] {
  if (snapshot.pinnedLines.length === 0) {
    return centerLine(theme.fg("muted", "No output yet"), width, height);
  }

  return renderLogLines(snapshot.pinnedLines, snapshot, theme, width, height);
}

function renderAllRunningLogLines(
  snapshot: LogDockSnapshot,
  theme: Theme,
  width: number,
  height: number,
): string[] {
  const byId = new Map(snapshot.processes.map((process) => [process.id, process]));
  const stream = snapshot.processLogStream.filter(({ processId }) => {
    const process = byId.get(processId);
    return process ? LIVE_STATUSES.has(process.status) : false;
  });

  if (stream.length === 0) {
    return centerLine(theme.fg("muted", "No output yet"), width, height);
  }

  const activeProcesses = snapshot.processes.filter((process) => LIVE_STATUSES.has(process.status));
  const nameCol = clampNameColumn(activeProcesses);
  const separator = theme.fg("dim", " │ ");

  return stream.slice(-height).map(({ processId, line }) => {
    const process = byId.get(processId);
    const label = theme.fg("dim", padName(process?.name ?? processId, nameCol));
    return renderLogText(line, snapshot, theme, width, `${label}${separator}`);
  });
}

function renderLogLines(
  lines: ProcessLogLine[],
  snapshot: LogDockSnapshot,
  theme: Theme,
  width: number,
  height: number,
): string[] {
  const compacted = compactRepeatedLines(lines);
  return compacted.slice(-height).map((line) => renderLogText(line, snapshot, theme, width));
}

function renderLogText(
  line: ProcessLogLine,
  snapshot: LogDockSnapshot,
  theme: Theme,
  width: number,
  prefix = "",
): string {
  const notified =
    snapshot.notifyLines.has(line.text) || snapshot.notifyLines.has(displayTextOf(line));
  return renderLogLine(line, {
    theme,
    width,
    prefix,
    emphasis: notified ? "notify" : "none",
  });
}

function renderProcessToken(process: ProcessInfo, snapshot: LogDockSnapshot, theme: Theme): string {
  const tab = renderProcessTab(process, snapshot.pinnedProcess?.id === process.id, theme);
  const badge = snapshot.notifyCounts.get(process.id)
    ? theme.fg("warning", `▸${snapshot.notifyCounts.get(process.id)}`)
    : "";
  return badge ? `${tab}${badge}` : tab;
}

function compactRepeatedLines(lines: ProcessLogLine[]): ProcessLogLine[] {
  const result: ProcessLogLine[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    let repeats = 1;
    while (
      index + repeats < lines.length &&
      lines[index + repeats]?.type === line.type &&
      lines[index + repeats]?.text === line.text
    ) {
      repeats++;
    }
    result.push(line);
    if (repeats >= 3) {
      result.push({ type: line.type, text: `… repeated ${repeats - 1} times` });
    } else {
      for (let repeat = 1; repeat < repeats; repeat++) result.push(line);
    }
    index += repeats - 1;
  }
  return result;
}

function centerLine(content: string, width: number, height: number): string[] {
  const lines = Array.from({ length: height }, () => "");
  const row = Math.max(0, Math.floor((height - 1) / 2));
  const leftPad = Math.max(0, Math.floor((width - visibleWidth(content)) / 2));
  lines[row] = truncateToWidth(`${" ".repeat(leftPad)}${content}`, width);
  return lines;
}

function padName(value: string, width: number): string {
  const name = truncateToWidth(sanitizeForDisplay(value), width, "", true);
  return `${name}${" ".repeat(Math.max(0, width - visibleWidth(name)))}`;
}
