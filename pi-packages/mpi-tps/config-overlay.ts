import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  DEFAULT_TPS_METRICS,
  TPS_CONFIG_FILENAME,
  TPS_METRIC_DESCRIPTIONS,
  TPS_METRICS,
  type TpsConfig,
  type TpsMetric,
} from "./config.js";

const METRIC_COLUMN_WIDTH = 9;

type ThemeLike = {
  fg(color: string, text: string): string;
};

export interface TpsConfigOverlayOptions {
  theme: ThemeLike;
  requestRender: () => void;
  done: () => void;
  initial: TpsConfig;
  persist: (next: TpsConfig) => { ok: true; config: TpsConfig } | { ok: false; error: string };
  onError?: (message: string) => void;
}

function toggleMetric(current: readonly TpsMetric[], target: TpsMetric): TpsMetric[] {
  if (current.includes(target)) {
    return current.filter((metric) => metric !== target);
  }
  return [...current, target];
}

function padLine(text: string, width: number): string {
  const singleLine = text.replace(/[\r\n]+/g, " ");
  const clipped =
    visibleWidth(singleLine) <= width ? singleLine : truncateToWidth(singleLine, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function renderPanel(
  theme: ThemeLike,
  body: string[],
  width: number,
  panelTitle: string,
): string[] {
  const innerWidth = Math.max(0, width - 2);
  const title = ` ${panelTitle} `;
  const topFill = "─".repeat(Math.max(0, innerWidth - visibleWidth(title)));
  const top = `${title}${topFill}`;
  const border = (text: string) => theme.fg("border", text);
  return [
    `${border("┌")}${border(padLine(top, innerWidth))}${border("┐")}`,
    ...body.map((line) => `${border("│")}${padLine(line, innerWidth)}${border("│")}`),
    `${border("└")}${border("─".repeat(innerWidth))}${border("┘")}`,
  ];
}

export function createTpsConfigOverlay(options: TpsConfigOverlayOptions): {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
} {
  const { theme, requestRender, done, persist, onError } = options;
  let draft: TpsConfig = {
    metrics: [...options.initial.metrics],
    ...(options.initial.schemaRef !== undefined ? { schemaRef: options.initial.schemaRef } : {}),
  };
  let selectedIndex = 0;

  function applyMetrics(nextMetrics: TpsMetric[]): void {
    const candidate: TpsConfig = {
      metrics: nextMetrics,
      ...(draft.schemaRef !== undefined ? { schemaRef: draft.schemaRef } : {}),
    };
    const result = persist(candidate);
    if (!result.ok) {
      onError?.(result.error);
      return;
    }
    draft = {
      metrics: [...result.config.metrics],
      ...(result.config.schemaRef !== undefined ? { schemaRef: result.config.schemaRef } : {}),
    };
    requestRender();
  }

  function handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      done();
      return;
    }

    if (matchesKey(data, "up") || data === "k") {
      selectedIndex = (selectedIndex - 1 + TPS_METRICS.length) % TPS_METRICS.length;
      requestRender();
      return;
    }

    if (matchesKey(data, "down") || data === "j") {
      selectedIndex = (selectedIndex + 1) % TPS_METRICS.length;
      requestRender();
      return;
    }

    if (matchesKey(data, "enter") || matchesKey(data, "return") || data === " ") {
      const target = TPS_METRICS[selectedIndex];
      if (!target) return;
      applyMetrics(toggleMetric(draft.metrics, target));
      return;
    }

    if (data === "r" || data === "R") {
      applyMetrics([...DEFAULT_TPS_METRICS]);
    }
  }

  function render(width: number): string[] {
    const activeSummary = draft.metrics.length > 0 ? draft.metrics.join(" · ") : "(hidden)";
    const body: string[] = [
      theme.fg("dim", ` Active: ${activeSummary}`),
      theme.fg("dim", " Changes apply immediately · Space/Enter toggle · r reset"),
      "",
    ];

    for (let i = 0; i < TPS_METRICS.length; i++) {
      const metric = TPS_METRICS[i]!;
      const enabled = draft.metrics.includes(metric);
      const selected = i === selectedIndex;
      const pointer = selected ? theme.fg("accent", "› ") : "  ";
      const box = enabled ? "[x]" : "[ ]";
      const label = `${box} ${metric.padEnd(METRIC_COLUMN_WIDTH)}`;
      const coloredLabel = selected ? theme.fg("accent", label) : label;
      const desc = selected
        ? theme.fg("accent", TPS_METRIC_DESCRIPTIONS[metric])
        : theme.fg("dim", TPS_METRIC_DESCRIPTIONS[metric]);
      body.push(`${pointer}${coloredLabel} ${desc}`);
    }

    body.push("");
    body.push(theme.fg("dim", " ↑↓/jk move · Space/Enter toggle · r reset · Esc/q close"));
    return renderPanel(theme, body, width, TPS_CONFIG_FILENAME);
  }

  return {
    invalidate() {},
    handleInput,
    render,
  };
}
