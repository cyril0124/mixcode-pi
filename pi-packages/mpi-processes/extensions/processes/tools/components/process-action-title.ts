import type { Theme } from "@earendil-works/pi-coding-agent";
import { ToolText } from "./tool-layout.js";

export class ProcessActionTitle extends ToolText {
  constructor(action: string, theme: Theme, suffix?: string) {
    const parts = [theme.fg("toolTitle", theme.bold("Process:")), theme.fg("muted", action)];

    if (suffix) {
      parts.push(suffix);
    }

    super(parts.join(" "), "accent");
  }
}
