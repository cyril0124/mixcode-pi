import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { ProcessActionTitle } from "../components/index.js";
import { ToolText } from "../components/tool-layout.js";
import type { ClearDetails, ProcessesParamsType } from "../schema.js";
import { formatCount } from "../utils.js";

export function buildHeader(_args: ProcessesParamsType, theme: Theme): Container {
  const header = new Container();
  header.addChild(new ProcessActionTitle("clear", theme));
  return header;
}

export function buildExpanded(details: ClearDetails, theme: Theme): Container {
  return buildCollapsed(details, theme);
}

export function buildCollapsed(details: ClearDetails, theme: Theme): Container {
  const container = new Container();
  const tone = details.cleared > 0 ? "success" : "muted";
  container.addChild(
    new ToolText(theme.fg(tone, `${formatCount(details.cleared, "process")} cleared`), tone),
  );
  return container;
}

export function buildFooter(
  _details: ClearDetails,
  _options: { expanded?: boolean },
  _theme: Theme,
): Container | null {
  return null;
}
