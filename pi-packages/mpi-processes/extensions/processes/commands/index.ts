import type {
  EventBus,
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { LIVE_STATUSES } from "../../../src/types.js";
import type { DockController } from "../../processes-dock/widget/setup.js";
import { openLogs } from "../../processes-logs/commands/logs.js";
import { formatProcessSelectionDescription, formatProcessSelectionLabel } from "../../shared/ui.js";
import {
  requestClear,
  requestKill,
  requestPin,
  requestProcess,
  requestProcessList,
} from "../client.js";
import type { ProcessConfigLoader } from "../config/index.js";
import { openSettings } from "../settings/index.js";
import { type OpenOverviewOptions, openOverview } from "./overview.js";

const commands = [
  { name: "logs", args: "[id]", description: "Inspect and search process output" },
  { name: "dock", args: "[expand|collapse|close]", description: "Show or hide the log dock" },
  { name: "pin", args: "[id|clear]", description: "Focus the dock on a process or unpin it" },
  {
    name: "kill",
    args: "[id]",
    description: "Stop a process (the only live one if no ID is given)",
  },
  { name: "clear", args: "", description: "Remove finished processes and their logs" },
  { name: "config", args: "", description: "Edit process and dock settings" },
];
const dockActions = ["expand", "collapse", "close"] as const;
const helpFlags = ["help", "--help", "-h"];
const usage = [
  "/ps [id] — Open the process panel",
  ...commands.map(
    ({ name, args, description }) => `/ps ${name}${args ? ` ${args}` : ""} — ${description}`,
  ),
].join("\n");

function report(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" = "info") {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else console.log(message);
}

function targets(events: EventBus, command: string, pinned?: string | null): AutocompleteItem[] {
  const items = requestProcessList(events)
    .filter(
      (process) => (command !== "kill" && command !== "pin") || LIVE_STATUSES.has(process.status),
    )
    .map((process) => ({
      label: formatProcessSelectionLabel(process),
      value: process.id,
      description: formatProcessSelectionDescription(
        process,
        process.id === pinned ? " — pinned" : "",
      ),
    }));
  if (command === "pin" && pinned)
    items.unshift({ label: "clear", value: "clear", description: "Unpin the current process" });
  return items;
}

function complete(
  prefix: string,
  events: EventBus,
  dock: DockController | null,
): AutocompleteItem[] | null {
  const [first = "", second, extra] = prefix.trimStart().split(/\s+/);
  if (extra !== undefined) return null;
  const nested = second !== undefined;
  const command = nested ? first : "";
  const query = (second ?? first).toLowerCase();
  const items: AutocompleteItem[] = [];
  if (!nested) {
    for (const { name, args, description } of commands) {
      if (name.startsWith(query))
        items.push({
          value: name + (args ? " " : ""),
          label: `${name} ${args}`.trim(),
          description,
        });
    }
  } else if (!commands.some((entry) => entry.name === command)) return null;
  const base = nested ? `${command} ` : "";
  if (command === "dock") {
    for (const action of dockActions) {
      if (action.startsWith(query)) items.push({ value: base + action, label: action });
    }
  } else if (command === "logs" || command === "kill" || command === "pin" || (!nested && query)) {
    for (const item of targets(events, command, dock?.actions.getFocusedProcessId())) {
      if (item.value.startsWith(query) || item.label.toLowerCase().includes(query))
        items.push({ ...item, value: base + item.value });
    }
  }
  for (const flag of helpFlags) {
    if ((!nested || query) && flag.startsWith(query) && (query || flag === "help")) {
      items.push({ value: base + flag, label: flag, description: "Show process command help" });
    }
  }
  // Pi accepts a highlighted completion instead of submitting on Enter.
  if (items.some((item) => item.value.trimEnd() === prefix.trimStart())) return null;
  return items.length ? items : null;
}

async function chooseTarget(
  ctx: ExtensionCommandContext,
  events: EventBus,
  command: "pin" | "kill",
  dock: DockController | null,
) {
  const items = targets(events, command, dock?.actions.getFocusedProcessId());
  if (!items.length) return report(ctx, `No running processes to ${command}.`, "warning");
  if (command === "kill" && items.length === 1) return items[0]!.value;
  if (ctx.mode !== "tui") return report(ctx, `Usage: /ps ${command} <id>`, "warning");
  const labels = items.map((item) => `${item.label} — ${item.description}`);
  const choice = await ctx.ui.select(command === "pin" ? "Pin process" : "Stop process", labels);
  return choice ? items[labels.indexOf(choice)]?.value : undefined;
}

export function registerPsCommand(
  pi: ExtensionAPI,
  options: OpenOverviewOptions,
  getDock: () => DockController | null,
  configLoader: ProcessConfigLoader,
) {
  const { events } = options;
  pi.registerCommand("ps", {
    description: "Manage processes, logs and the dock",
    ...({ argumentHint: "[id|logs|dock|pin|kill|clear|config|help]" } as Record<string, unknown>),
    getArgumentCompletions: (prefix) => complete(prefix, events, getDock()),
    async handler(args, ctx) {
      const [command = "", arg = "", extra] = args.trim().split(/\s+/);
      if (helpFlags.includes(command) || helpFlags.includes(arg)) return report(ctx, usage);
      if (!command || command.startsWith("proc_")) {
        if (arg) return report(ctx, usage, "warning");
        return openOverview(
          command,
          ctx,
          options,
          () => getDock()?.actions.getFocusedProcessId() ?? null,
        );
      }
      const spec = commands.find((entry) => entry.name === command);
      if (!spec || extra !== undefined || (!spec.args && arg)) return report(ctx, usage, "warning");
      if (command === "logs") return openLogs(arg, ctx, options);
      if (command === "config") return openSettings(ctx, events, configLoader);
      if (command === "clear") {
        const count = requestClear(events);
        return report(
          ctx,
          count
            ? `Cleared ${count} finished process${count === 1 ? "" : "es"}.`
            : "No finished processes to clear.",
        );
      }
      const dock = getDock();
      if (command === "dock" || command === "pin") {
        if (!dock) return report(ctx, "Process dock is only available in UI mode.", "warning");
        if (command === "dock") {
          const action = dockActions.find((value) => value === (arg || "expand"));
          if (!action) return report(ctx, "Usage: /ps dock [expand|collapse|close]", "warning");
          if (action === "expand" && !requestProcessList(events).length)
            return report(ctx, "No managed processes.");
          dock.actions[action]();
          return;
        }
        const id = arg || (await chooseTarget(ctx, events, "pin", dock));
        if (!id) return;
        const result = await requestPin(events, id === "clear" ? null : id);
        if (!result.ok) report(ctx, result.error, "warning");
        return;
      }
      if (command !== "kill") return;
      const id = arg || (await chooseTarget(ctx, events, "kill", dock));
      if (!id) return;
      const process = requestProcess(events, id);
      if (!process) return report(ctx, `Process not found: ${id}`, "warning");
      const label = formatProcessSelectionLabel(process);
      if (!LIVE_STATUSES.has(process.status))
        return report(ctx, `${label} is not running.`, "warning");
      const result = await requestKill(
        events,
        id,
        process.status === "terminate_timeout" ? { signal: "SIGKILL", timeoutMs: 200 } : {},
      );
      if (result.ok) report(ctx, `Killed ${label}.`);
      else report(ctx, `Failed to kill ${label}: ${result.reason}.`, "warning");
    },
  });
}
