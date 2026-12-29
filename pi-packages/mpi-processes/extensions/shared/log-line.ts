import { truncateToWidth } from "../../vendor/dependencies.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { closeSgr, plainTextForDisplay, sanitizeForDisplay, stripSgr } from "./display-text.js";
import { wrapToWidth } from "./wrap.js";

export interface DisplayLogLine {
  type: "stdout" | "stderr";
  text: string;
}

/** The current search match takes priority over other search hits, then watch markers. */
export type LogLineEmphasis = "none" | "notify" | "search" | "search-current";

export interface RenderLogLineOptions {
  theme: Theme;
  /** Total row width, including `prefix`. */
  width: number;
  emphasis?: LogLineEmphasis;
  /** Already-styled row prefix, such as the dock's process label. */
  prefix?: string;
  /** Drop colors from the log text itself. Match and stream tones still apply. */
  plain?: boolean;
}

export function renderLogLine(line: DisplayLogLine, options: RenderLogLineOptions): string {
  const { theme, width, emphasis = "none", prefix = "", plain = false } = options;
  if (width <= 0) return "";

  const prefixWidth = visibleWidth(prefix);
  const textWidth = Math.max(1, width - prefixWidth);
  const safe = sanitizeForDisplay(line.text);
  const text = closeSgr(truncateToWidth(plain ? stripSgr(safe) : safe, textWidth, "→", true));

  return `${prefix}${toneLogText(text, line.type, emphasis, theme)}`;
}

/** Wrapped rows preserve SGR state. Continuation markers distinguish wraps from new lines. */
export function renderLogLineWrap(line: DisplayLogLine, options: RenderLogLineOptions): string[] {
  const { theme, width, emphasis = "none", prefix = "", plain = false } = options;
  if (width <= 0) return [];

  const prefixWidth = visibleWidth(prefix);
  const textWidth = Math.max(1, width - prefixWidth);
  const safe = sanitizeForDisplay(line.text);
  const source = plain ? stripSgr(safe) : safe;

  const contMarker = "↳ ";
  const contIndent = visibleWidth(contMarker);

  const wrapped = wrapToWidth(source, textWidth, contIndent);

  return wrapped.map((row, index) => {
    const toned = toneLogText(row, line.type, emphasis, theme);
    if (index === 0) {
      return `${prefix}${toned}`;
    }
    return `${theme.fg("dim", contMarker)}${toned}`;
  });
}

/** Text of a log line as the views display it, for match comparisons. */
export function displayTextOf(line: DisplayLogLine): string {
  return plainTextForDisplay(line.text);
}

function toneLogText(
  text: string,
  type: DisplayLogLine["type"],
  emphasis: LogLineEmphasis,
  theme: Theme,
): string {
  if (emphasis === "search-current") return theme.bold(theme.inverse(text));
  if (emphasis === "search") return theme.fg("warning", text);
  if (emphasis === "notify") return theme.underline(text);
  if (type === "stderr") return theme.fg("warning", text);
  return text;
}
