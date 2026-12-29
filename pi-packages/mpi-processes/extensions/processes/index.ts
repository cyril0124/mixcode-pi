import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProcessManager } from "../../src/manager/index.js";
import { isWindowsPlatform } from "../../src/utils/platform.js";
import { bindProjectConfig } from "../../vendor/dependencies.js";
import { type DockController, setupDockWidgets } from "../processes-dock/widget/setup.js";
import { registerPsCommand } from "./commands/index.js";
import { ProcessConfigLoader } from "./config/index.js";
import { registerCommandHandlers } from "./handlers/commands.js";
import { registerNotificationDelivery } from "./handlers/notifications.js";
import { registerRequestHandlers } from "./handlers/requests.js";
import { registerLogSubscriptions } from "./handlers/subscriptions.js";
import { registerBackgroundBlocker } from "./hooks/background-blocker.js";
import { registerCleanupHook } from "./hooks/cleanup.js";
import { registerEventBridge } from "./hooks/event-bridge.js";
import { registerStoppedNoticeHook } from "./hooks/stopped-notice.js";
import { registerProcessMessageRenderers } from "./message-renderer.js";
import { createNotificationRegistry, createNotificationService } from "./notifications/service.js";
import { registerProcessTool } from "./tools/index.js";

export default async function processesExtension(pi: ExtensionAPI): Promise<void> {
  if (isWindowsPlatform()) {
    // POSIX-only: the manager relies on detached process groups and
    // negative-pid group kill (src/utils/process-group.ts), neither of
    // which exists on Windows. Bail before touching the config or spawning.
    pi.on("session_start", (_event, ctx) => {
      if (!ctx.hasUI) return;
      ctx.ui.notify("The pi-processes extension is not available on Windows.", "warning");
    });
    return;
  }

  const configLoader = new ProcessConfigLoader();
  await configLoader.load();
  bindProjectConfig(pi, configLoader);
  registerMigrationMessageNotifications(pi, configLoader);

  const manager = new ProcessManager({
    getConfiguredShellPath: () => configLoader.getConfig().execution.shellPath,
  });
  const notifications = createNotificationRegistry();
  const notificationService = createNotificationService({
    events: pi.events,
    manager,
    registry: notifications,
    getProcess: (id) => manager.get(id),
  });

  const getConfig = () => configLoader.getConfig();

  const openOverlays = new Set<{ dispose: () => void }>();
  const registerOverlay = (overlay: { dispose: () => void }) => {
    openOverlays.add(overlay);
    return () => openOverlays.delete(overlay);
  };

  const disposers = [
    registerEventBridge(pi.events, manager),
    registerRequestHandlers(pi.events, manager, getConfig, (id) =>
      notificationService.getWakeConditions(id),
    ),
    registerCommandHandlers(pi.events, manager, notifications),
    registerLogSubscriptions(pi.events, manager),
    registerNotificationDelivery(pi.events, pi),
  ];

  registerBackgroundBlocker(pi, () => getConfig().interception.blockBackgroundCommands);

  registerStoppedNoticeHook(pi);

  registerProcessMessageRenderers(pi);
  registerProcessTool(pi, manager, notifications, getConfig().toolExposure);
  let dock: DockController | null = null;
  pi.on("session_start", (_event, ctx) => {
    dock?.dispose();
    dock = setupDockWidgets(ctx, pi.events);
  });
  disposers.unshift(() => {
    dock?.dispose();
    dock = null;
  });
  registerPsCommand(pi, { events: pi.events, registerOverlay }, () => dock, configLoader);

  registerCleanupHook(pi, {
    manager,
    notifications,
    notificationService,
    disposers,
    disposeOverlays: () => {
      for (const overlay of [...openOverlays]) overlay.dispose();
      openOverlays.clear();
    },
  });
}

function registerMigrationMessageNotifications(
  pi: ExtensionAPI,
  configLoader: ProcessConfigLoader,
): void {
  pi.on("session_start", (_event, ctx) => {
    for (const scope of configLoader.getEnabledScopes()) {
      if (!configLoader.hasConfig(scope)) continue;
      const error = configLoader.getScopeError(scope);
      if (!error) continue;
      if (ctx.hasUI) ctx.ui.notify(error, "error");
      else console.warn(error);
    }

    const messages = configLoader.drainMessages();
    if (messages.length === 0) return;

    const formattedMessages = messages.map((m) => `- ${m}`);

    const message = `[processes]\n${formattedMessages.join("\n")}`;
    if (ctx.hasUI) {
      ctx.ui.notify(message, "info");
    } else {
      console.warn(message);
    }
  });
}
