import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";

import { LIVE_STATUSES, type ProcessInfo } from "../../src/types.js";
import { formatStatus } from "../../src/utils/format.js";
import { sanitizeForDisplay } from "./display-text.js";

export class LineComponent implements Component {
  constructor(private readonly renderLine: (width: number) => string) {}

  render(width: number): string[] {
    return [this.renderLine(width)];
  }

  invalidate(): void {}
}

export class LinesComponent implements Component {
  constructor(private readonly renderLines: (width: number) => string[]) {}

  render(width: number): string[] {
    return this.renderLines(width);
  }

  invalidate(): void {}
}

export class RuleComponent implements Component {
  constructor(private readonly theme: Theme) {}

  render(width: number): string[] {
    return [this.theme.fg("dim", "─".repeat(Math.max(0, width)))];
  }

  invalidate(): void {}
}

/** Maximum visible width for a process name or tab label. */
export const MAX_TAB_NAME = 12;

/** Minimum width for the dock log-line sidebar column. */
export const MIN_NAME_COLUMN = 4;

// Size the column to the longest visible name so short labels leave more space for logs.
export function clampNameColumn(
  processes: ProcessInfo[],
  max: number = MAX_TAB_NAME,
  min: number = MIN_NAME_COLUMN,
): number {
  const longest = processes.reduce(
    (acc, p) => Math.max(acc, visibleWidth(sanitizeForDisplay(p.name))),
    0,
  );
  return Math.min(Math.max(longest, min), max);
}

export function statusColor(process: ProcessInfo): ThemeColor {
  if (process.success === false && process.status !== "killed") {
    return "error";
  }
  if (process.status === "terminating") {
    return "warning";
  }
  if (LIVE_STATUSES.has(process.status)) {
    return "accent";
  }
  if (process.status === "exited" && process.success) {
    return "success";
  }
  return "dim";
}

export function statusDot(process: ProcessInfo, active: boolean, theme: Theme): string {
  if (process.success === false && process.status !== "killed") {
    return theme.fg("error", "!");
  }
  if (process.status === "terminating") {
    return theme.fg("warning", "●");
  }
  if (LIVE_STATUSES.has(process.status)) {
    return active ? theme.fg("accent", "●") : theme.fg("dim", "○");
  }
  if (process.status === "exited" && process.success) {
    return theme.fg("success", "✓");
  }
  return theme.fg("dim", "■");
}

// Process names are untrusted in both the picker and autocomplete.
export function formatProcessSelectionLabel(process: ProcessInfo): string {
  return `${sanitizeForDisplay(process.name)} (${process.id})`;
}

export function formatProcessSelectionDescription(process: ProcessInfo, suffix = ""): string {
  const base = `${formatStatus(process)} — ${sanitizeForDisplay(process.command)}`;
  return suffix ? `${base}${suffix}` : base;
}
