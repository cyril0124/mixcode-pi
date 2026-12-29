import type { EventBus, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getNestedValue, type Scope, setNestedValue } from "../../../vendor/dependencies.js";
import { CHANNELS } from "../../shared/protocol/index.js";
import { getShellPathError, type ProcessConfigLoader, TOOL_EXPOSURES } from "../config/index.js";

const toggle = ["on", "off"];
const fields: [string, string, (readonly string[])?][] = [
  ["execution.shellPath", "Shell path"],
  ["toolExposure", "Tool exposure (next session)", TOOL_EXPOSURES],
  ["interception.blockBackgroundCommands", "Block background shell commands", toggle],
  ["widget.showStatusWidget", "Show status widget", toggle],
  ["widget.dockDefaultState", "Initial dock state", ["closed", "collapsed", "expanded"]],
  ["widget.dockHeight", "Dock rows"],
  ["processList.maxVisibleProcesses", "Visible processes"],
  ["processList.maxPreviewLines", "Preview rows"],
  ["output.maxOutputLines", "Log history lines"],
  ["output.maxOutputBytes", "Log history bytes"],
  ["follow.enabledByDefault", "Follow logs", toggle],
  ["follow.autoHideOnFinish", "Hide logs on finish", toggle],
];

export async function openSettings(
  ctx: ExtensionCommandContext,
  events: EventBus,
  configLoader: ProcessConfigLoader,
): Promise<void> {
  if (!ctx.hasUI) {
    console.log(configLoader.getScopePath("global"));
    return;
  }
  const scopes = configLoader
    .getEnabledScopes()
    .filter((scope) => configLoader.getScopeState(scope) === "trusted");
  const selected = await ctx.ui.select("Process settings", scopes);
  const scope = scopes.find((scope) => scope === selected);
  if (!scope) return;
  const error = configLoader.getScopeError(scope);
  if (error) return ctx.ui.notify(error, "error");
  await editSettings(ctx, scope, events, configLoader);
}

async function editSettings(
  ctx: ExtensionCommandContext,
  scope: Scope,
  events: EventBus,
  configLoader: ProcessConfigLoader,
): Promise<void> {
  const available = fields.filter(([key]) => scope === "global" || key !== "toolExposure");
  while (true) {
    const current = configLoader.getRawConfig(scope) ?? {};
    const labels = available.map(([key, label]) => {
      const own = getNestedValue(current, key);
      const value = own ?? getNestedValue(configLoader.getConfig(), key) ?? "system default";
      return `${label}: ${value}${own === undefined ? " (inherited)" : ""}`;
    });
    const choice = await ctx.ui.select(`Process settings · ${scope}`, labels);
    if (!choice) return;
    const [key, label, options] = available[labels.indexOf(choice)]!;
    const value = options
      ? await ctx.ui.select(label, [...options])
      : await ctx.ui.input(
          label,
          key === "execution.shellPath" ? "Empty for system default" : "Positive integer",
        );
    if (value === undefined) continue;
    if (key === "execution.shellPath") {
      const error = getShellPathError(value);
      if (error) {
        ctx.ui.notify(error, "warning");
        continue;
      }
    }
    const numeric = !options && key !== "execution.shellPath";
    if (numeric && (!Number.isSafeInteger(Number(value)) || Number(value) < 1)) {
      ctx.ui.notify("Enter a positive integer.", "warning");
      continue;
    }
    const next = structuredClone(current);
    setNestedValue(
      next,
      key,
      numeric ? Number(value) : options === toggle ? value === "on" : value || undefined,
    );
    try {
      await configLoader.save(scope, next);
    } catch (error) {
      ctx.ui.notify(`Failed to save process settings: ${String(error)}`, "error");
      return;
    }
    if (key.startsWith("widget.")) events.emit(CHANNELS.CONFIG_CHANGED, {});
  }
}
