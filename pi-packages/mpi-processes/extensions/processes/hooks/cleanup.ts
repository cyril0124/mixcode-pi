import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { ProcessManager } from "../../../src/manager/index.js";
import { LIVE_STATUSES } from "../../../src/types.js";
import type { NotificationRegistry } from "../notifications/registry.js";
import { appendStoppedProcessesEntry } from "./stopped-notice.js";

interface NotificationService {
  dispose(): void;
}

type Disposer = () => void;

interface CleanupHookDeps {
  manager: ProcessManager;
  notifications: NotificationRegistry;
  notificationService: NotificationService;
  disposers?: Disposer[];
  disposeOverlays?: () => void;
}

export function registerCleanupHook(pi: ExtensionAPI, deps: CleanupHookDeps): void {
  let shuttingDown = false;

  pi.on("session_shutdown", async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    // Close any open overview panels first so they stop listening to events
    // before the manager and protocol handlers are torn down.
    deps.disposeOverlays?.();

    for (const dispose of deps.disposers ?? []) {
      dispose();
    }

    deps.notificationService.dispose();
    deps.notifications.clear();

    const liveProcesses = deps.manager.list().filter((info) => LIVE_STATUSES.has(info.status));
    if (liveProcesses.length > 0) {
      appendStoppedProcessesEntry(
        pi,
        liveProcesses.map(({ id, name, command }) => ({ id, name, command })),
      );
    }

    await Promise.allSettled(
      liveProcesses.map(({ id }) => deps.manager.kill(id, { signal: "SIGKILL" })),
    );
    deps.manager.cleanup();
  });
}
