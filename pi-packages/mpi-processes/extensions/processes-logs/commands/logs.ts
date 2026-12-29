import type { EventBus, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { ProcessInfo } from "../../../src/types.js";
import { sanitizeForDisplay } from "../../shared/display-text.js";
import type { ProcessProtocolConfig } from "../../shared/protocol/index.js";
import { requestConfig, requestProcess, requestProcessList } from "../client.js";
import { LogOverlayComponent } from "../components/log-overlay-component.js";

export interface OpenLogsOptions {
  events: EventBus;
  registerOverlay: (overlay: { dispose: () => void }) => () => void;
}

export async function openLogs(
  args: string,
  ctx: ExtensionCommandContext,
  options: OpenLogsOptions,
): Promise<void> {
  const requestedId = args.trim().split(/\s+/, 1)[0] || undefined;
  const initialProcessId = requestedId
    ? requestProcess(options.events, requestedId)?.id
    : undefined;

  if (requestedId && !initialProcessId) {
    const message = `Process not found: ${requestedId}`;
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.log(message);
    return;
  }

  if (ctx.mode !== "tui") {
    const processes = requestProcessList(options.events);
    const message = formatPlainProcessList(processes);
    if (ctx.hasUI) ctx.ui.notify(message, "info");
    else console.log(message);
    return;
  }

  let config: ProcessProtocolConfig;
  try {
    config = requestConfig(options.events);
  } catch (error) {
    ctx.ui.notify(String(error), "error");
    return;
  }

  const result = await ctx.ui.custom<"closed">(
    (tui, theme: Theme, _keybindings, done) => {
      let unregister: () => void = () => undefined;
      const overlay = new LogOverlayComponent({
        events: options.events,
        tui,
        theme,
        initialProcessId,
        config,
        onClose: () => {
          unregister();
          done("closed");
        },
      });
      unregister = options.registerOverlay(overlay);
      return overlay;
    },
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "90%",
        maxHeight: "90%",
        margin: 2,
      },
    },
  );

  if (result === undefined) {
    const processes = requestProcessList(options.events);
    ctx.ui.notify(formatPlainProcessList(processes), "info");
  }
}

function formatPlainProcessList(processes: ProcessInfo[]): string {
  if (processes.length === 0) return "No managed processes.";
  return processes
    .map(
      (process) =>
        `${process.id}\t${sanitizeForDisplay(process.name)}\t${process.status}\t${sanitizeForDisplay(process.command)}`,
    )
    .join("\n");
}
