import type { MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Text,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { plainTextForDisplay, truncateForDisplay } from "../../shared/display-text.js";
import type { ProcessNotificationDetails } from "../notifications/types.js";
import { formatPatternForDisplay, quoteFilter } from "../tools/components/index.js";
import type { TspNode } from "../tools/components/tool-layout.js";

export function renderProcessNotificationMessage(
  message: { details?: ProcessNotificationDetails },
  options: MessageRenderOptions,
  theme: Theme,
): Component | undefined {
  const details = message.details;
  if (!details) {
    return undefined;
  }

  return new ProcessNotificationComponent(details, theme, options.outputPad ?? 0, options.expanded);
}

export abstract class ExpandableMessage extends Container {
  protected readonly detailList = new Container();

  constructor(protected expanded: boolean) {
    super();
  }

  protected setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    if (expanded) this.addChild(this.detailList);
    else this.removeChild(this.detailList);
    this.invalidate();
  }

  protected abstract summaryNode(): TspNode;
  protected abstract detailNodes(): TspNode[];

  renderTsp(): TspNode {
    return {
      id: "notice",
      k: "col",
      p: { gap: "xs" },
      c: [
        {
          id: "header",
          k: "row",
          p: { wrap: true, align: "center", gap: "xs" },
          c: [
            this.summaryNode(),
            {
              id: this.getTspFocusId(),
              k: "button",
              p: {
                text: this.expanded ? "Collapse" : "Expand",
                variant: "quiet",
                size: "sm",
                actions: { click: "toggle" },
              },
            },
          ],
        },
        ...(this.expanded ? this.detailNodes() : []),
      ],
    };
  }

  getTspFocusId(): string {
    return "toggle";
  }

  handleTspEvent(event: { id?: string; ev: string; act?: string }): boolean {
    if (event.id !== this.getTspFocusId() || event.ev !== "action" || event.act !== "toggle")
      return false;
    this.setExpanded(!this.expanded);
    return true;
  }
}

class ProcessNotificationComponent extends ExpandableMessage {
  constructor(
    private readonly details: ProcessNotificationDetails,
    theme: Theme,
    outputPad: number,
    expanded: boolean,
  ) {
    super(expanded);
    this.addChild(
      new ProcessNotificationSummary(details, theme, outputPad, () =>
        this.setExpanded(!this.expanded),
      ),
    );
    this.detailList.addChild(buildDetails(details, theme, outputPad));
    if (expanded) this.addChild(this.detailList);
  }

  protected summaryNode(): TspNode {
    const { attention, processName, kind } = this.details;
    return {
      id: "summary",
      k: "text",
      p: {
        wrap: "word",
        spans: [
          { t: "[process] ", s: "accent" },
          attention === "turn" ? { t: "alerted ", s: "warning" } : { t: "info ", s: "muted" },
          { t: plainTextForDisplay(truncateForDisplay(processName, 60)), s: "strong" },
          { t: " " + plainTextForDisplay(summaryVerb(this.details)), s: outcomeTone(kind) },
        ],
      },
    };
  }

  protected detailNodes(): TspNode[] {
    return detailRows(this.details).map(([label, value]) => ({
      id: label,
      k: "text",
      p: {
        wrap: "word",
        spans: [
          { t: label + ": ", s: "muted" },
          {
            t: plainTextForDisplay(value),
            s: label === "exit" ? outcomeTone(this.details.kind) : "mono",
          },
        ],
      },
    }));
  }
}

class ProcessNotificationSummary extends Text {
  constructor(
    details: ProcessNotificationDetails,
    theme: Theme,
    outputPad: number,
    private readonly toggle: () => void,
  ) {
    super(formatSummary(details, theme), outputPad, 0);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click") return undefined;
    this.toggle();
    return { handled: true };
  }
}

function formatSummary(details: ProcessNotificationDetails, theme: Theme): string {
  const prefix = theme.fg("accent", "[process]");
  const attention =
    details.attention === "turn" ? theme.fg("warning", "alerted") : theme.fg("dim", "info");
  const name = theme.bold(`\`${truncateForDisplay(details.processName, 60)}\``);

  const outcome = summaryVerb(details);
  const severity = details.logMatch
    ? attentionText(details, outcome, theme)
    : details.kind === "killed" && details.signal
      ? outcome
      : theme.fg(outcomeTone(details.kind), outcome);
  return `${prefix} ${attention} ${name} ${severity}`;
}

function detailRows(details: ProcessNotificationDetails): Array<[string, string]> {
  const rows: Array<[string, string]> = [["id", details.processId]];

  if (details.logMatch) {
    const pattern = quoteFilter(
      formatPatternForDisplay(details.logMatch.pattern),
      details.logMatch.mode,
    );
    rows.push(["pattern", pattern], ["stream", `[${details.logMatch.stream}]`]);
    return rows;
  }

  if (details.status) rows.push(["status", details.status]);
  if (details.exitCode !== undefined && details.exitCode !== null) {
    rows.push(["exit", String(details.exitCode)]);
  }
  if (details.endReason) rows.push(["reason", details.endReason]);
  if (details.signal) {
    const number =
      details.signal.number === null
        ? ""
        : ` (${details.signal.number}, ${details.signal.description})`;
    rows.push(["signal", `${details.signal.name}${number}`]);
  }
  return rows;
}

function buildDetails(
  details: ProcessNotificationDetails,
  theme: Theme,
  outputPad: number,
): Component {
  const text = detailRows(details)
    .map(
      ([label, value]) =>
        `${theme.fg("muted", `${label}:`)} ${attentionText(details, value, theme)}`,
    )
    .join("  ");
  return new Text(`  ${text}`, outputPad, 0);
}

function attentionText(details: ProcessNotificationDetails, text: string, theme: Theme): string {
  return details.attention === "turn" ? text : theme.fg("dim", text);
}

function summaryVerb(details: ProcessNotificationDetails): string {
  if (details.logMatch) {
    const line = truncateForDisplay(details.logMatch.line, 160);
    return `matched ${details.logMatch.stream}: ${line}`;
  }
  if (details.kind === "killed" && details.signal) {
    const number = details.signal.number === null ? "" : ` (${details.signal.number})`;
    return `killed by ${details.signal.name}${number}`;
  }
  if (details.summary) {
    const prefix = `Process "${details.processName}" `;
    return details.summary.startsWith(prefix)
      ? details.summary.slice(prefix.length)
      : details.summary;
  }

  switch (details.kind) {
    case "success":
      return "succeeded";
    case "failure":
    case "crash":
      return details.exitCode === null || details.exitCode === undefined
        ? "failed"
        : `failed exit(${details.exitCode})`;
    case "killed":
      return "killed";
    case "log_match":
      return "matched log output";
    case "log_match_suppressed":
      return "suppressed repeated log matches";
  }
}

function outcomeTone(kind: ProcessNotificationDetails["kind"]) {
  switch (kind) {
    case "success":
      return "success";
    case "killed":
      return "warning";
    case "failure":
    case "crash":
      return "error";
    case "log_match":
    case "log_match_suppressed":
      return "accent";
  }
}
