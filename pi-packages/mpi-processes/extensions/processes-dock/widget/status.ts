import { truncateToWidth } from "../../../vendor/dependencies.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { LIVE_STATUSES, type ProcessInfo } from "../../../src/types.js";
import { plainTextForDisplay, truncateForDisplay } from "../../shared/display-text.js";
import { statusColor, statusDot } from "../../shared/ui.js";

import type { DockTspContext, DockTspNode } from "../components/log-dock-component.js";

export const STATUS = "mpi.ps.status";

interface StatusPart {
  text: string;
  tone: "accent" | "success" | "error" | "muted";
}

function statusParts(
  processes: ProcessInfo[],
  pendingTerminalIds: ReadonlySet<string>,
  cols: number,
): StatusPart[] {
  const { individual, failed, killed, exitedSuccess } = partitionForStatusLine(
    processes,
    pendingTerminalIds,
  );
  const live = individual.filter((process) => LIVE_STATUSES.has(process.status));
  const recent = individual.filter((process) => !LIVE_STATUSES.has(process.status));
  const parts: StatusPart[] = [];
  const latest = recent[0];
  if (latest) {
    const stopped = latest.status === "killed";
    parts.push({
      text:
        truncateToWidth(plainTextForDisplay(latest.name), MAX_PROCESS_NAME) +
        (stopped ? " stopped" : " failed"),
      tone: stopped ? "muted" : "error",
    });
  }
  const count = (n: number, label: string, tone: StatusPart["tone"]) => {
    if (n) parts.push({ text: n + " " + label, tone });
  };
  count(live.length, "running", "accent");
  const namesIndex = parts.length;
  count(failed.length, "failed", "error");
  count(killed.length, "killed", "muted");
  count(exitedSuccess.length, "done", "success");
  if (recent.length > 1) count(recent.length - 1, "more", "muted");
  const budget =
    Math.min(84, cols) - 14 - parts.reduce((used, part) => used + visibleWidth(part.text) + 5, 0);
  const names: string[] = [];
  for (const process of live) {
    const name = truncateToWidth(plainTextForDisplay(process.name), MAX_PROCESS_NAME);
    if (visibleWidth([...names, name].join(", ")) > budget) break;
    names.push(name);
  }
  if (names.length)
    parts.splice(namesIndex, 0, {
      text:
        names.join(", ") + (names.length < live.length ? " +" + (live.length - names.length) : ""),
      tone: "muted",
    });
  return parts;
}

export function renderStatusTsp(
  processes: ProcessInfo[],
  pending: ReadonlySet<string>,
  context: DockTspContext,
): DockTspNode {
  return {
    id: STATUS,
    k: "status",
    p: { transparent: true, aria: "Processes" },
    c: [
      {
        id: STATUS + ".expand",
        k: "seg",
        p: { icon: "terminal", text: "Processes", priority: 4, actions: { click: "expand" } },
      },
      ...statusParts(processes, pending, context.cols).map(({ text, tone }, index) => ({
        id: STATUS + "." + index,
        k: "seg",
        p: { text, tone, priority: tone === "error" ? 5 : 2, actions: { click: "expand" } },
      })),
    ],
  };
}

export function renderStatusStrip(
  processes: ProcessInfo[],
  pending: ReadonlySet<string>,
  theme: Theme,
  cols: number,
): string[] {
  const parts = [
    theme.bold("Processes"),
    ...statusParts(processes, pending, cols).map(({ text, tone }) => theme.fg(tone, text)),
  ];
  return [truncateToWidth(parts.join(theme.fg("dim", "  ·  ")), cols)];
}

const MAX_PROCESS_NAME = 20;
const DEFAULT_MAX_WIDTH = 200;

function formatProcessName(process: ProcessInfo, theme: Theme): string {
  return theme.fg(statusColor(process), truncateForDisplay(process.name, MAX_PROCESS_NAME));
}

// The dot carries the status so narrow rows have more room for the process name.
function formatProcessLabel(process: ProcessInfo, theme: Theme): string {
  const dot = statusDot(process, true, theme);
  const name = formatProcessName(process, theme);
  return `${dot} ${name}`;
}

type SummaryKind = "done" | "failed" | "killed";

/**
 * The synthetic ProcessInfo makes statusDot draw the same glyph
 * (`✓` / `!` / `■`) the individual rows use.
 */
const SUMMARY_TOKENS: Record<SummaryKind, { process: ProcessInfo; label: string }> = {
  done: {
    process: {
      id: "_summary",
      name: "",
      status: "exited",
      success: true,
      exitCode: 0,
    } as ProcessInfo,
    label: "done",
  },
  failed: {
    process: {
      id: "_summary",
      name: "",
      status: "exited",
      success: false,
      exitCode: 1,
    } as ProcessInfo,
    label: "failed",
  },
  killed: {
    process: {
      id: "_summary",
      name: "",
      status: "killed",
      success: false,
      exitCode: null,
    } as ProcessInfo,
    label: "killed",
  },
};

function formatSummary(kind: SummaryKind, count: number, theme: Theme): string {
  const { process, label } = SUMMARY_TOKENS[kind];
  return `${statusDot(process, false, theme)} ${theme.fg("dim", `${count} ${label}`)}`;
}

// Keep fresh failures and kills visible by name until the next process starts.
function partitionForStatusLine(
  processes: ProcessInfo[],
  pendingTerminalIds: ReadonlySet<string>,
): {
  individual: ProcessInfo[];
  failed: ProcessInfo[];
  killed: ProcessInfo[];
  exitedSuccess: ProcessInfo[];
} {
  const individual: ProcessInfo[] = [];
  const failed: ProcessInfo[] = [];
  const killed: ProcessInfo[] = [];
  const exitedSuccess: ProcessInfo[] = [];

  const live = processes.filter((p) => LIVE_STATUSES.has(p.status));
  const finished = processes.filter((p) => !LIVE_STATUSES.has(p.status));
  finished.sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));

  for (const p of [...live, ...finished]) {
    if (LIVE_STATUSES.has(p.status) || pendingTerminalIds.has(p.id)) {
      individual.push(p);
      continue;
    }
    if (p.status === "killed") {
      killed.push(p);
      continue;
    }
    if (p.status === "exited" && p.success) {
      exitedSuccess.push(p);
      continue;
    }
    failed.push(p);
  }

  return { individual, failed, killed, exitedSuccess };
}

export function renderStatusWidget(
  processes: ProcessInfo[],
  theme: Theme,
  maxWidth: number = DEFAULT_MAX_WIDTH,
  pendingTerminalIds: ReadonlySet<string> = new Set(),
): string[] {
  if (!processes.length) return [];

  const { individual, failed, killed, exitedSuccess } = partitionForStatusLine(
    processes,
    pendingTerminalIds,
  );

  const prefix = theme.fg("dim", "ps: ");
  const prefixLen = visibleWidth(prefix);
  const separator = theme.fg("dim", "  ");
  const separatorLen = visibleWidth(separator);

  const tokens: string[] = [];
  for (const process of individual) {
    tokens.push(formatProcessLabel(process, theme));
  }
  if (failed.length > 0) {
    tokens.push(formatSummary("failed", failed.length, theme));
  }
  if (killed.length > 0) {
    tokens.push(formatSummary("killed", killed.length, theme));
  }
  if (exitedSuccess.length > 0) {
    tokens.push(formatSummary("done", exitedSuccess.length, theme));
  }

  const parts: string[] = [];
  let currentLen = prefixLen;
  let includedCount = 0;

  for (const token of tokens) {
    const tokenLen = visibleWidth(token);
    const remaining = tokens.length - includedCount - 1;
    const needed = includedCount > 0 ? separatorLen + tokenLen : tokenLen;
    const reservedForSuffix = remaining > 0 ? separatorLen + visibleWidth(`+${remaining} more`) : 0;

    if (currentLen + needed + reservedForSuffix > maxWidth && includedCount > 0) {
      const hiddenCount = tokens.length - includedCount;
      if (hiddenCount > 0) {
        parts.push(theme.fg("dim", `+${hiddenCount} more`));
      }
      break;
    }

    parts.push(token);
    currentLen += needed;
    includedCount++;
  }

  // Width too small for even one entry: show the first token anyway.
  if (includedCount === 0) {
    parts.push(tokens[0] as string);
  }

  if (parts.length === 0) return [];

  const line = prefix + parts.join(separator);
  return [visibleWidth(line) > maxWidth ? truncateToWidth(line, maxWidth) : line];
}
