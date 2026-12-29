import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { renderProcessNotificationMessage } from "./components/notification-message.js";
import { renderStoppedNoticeMessage } from "./components/stopped-notice-message.js";
import {
  MESSAGE_TYPE_PROCESS_NOTIFICATION,
  MESSAGE_TYPE_PROCESS_NOTIFICATION_LEGACY,
  MESSAGE_TYPE_PROCESSES_STOPPED,
} from "./constants.js";
import type { ProcessesStoppedDetails } from "./hooks/stopped-notice.js";
import type { ProcessNotificationDetails } from "./notifications/types.js";

export function registerProcessMessageRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<ProcessNotificationDetails>(
    MESSAGE_TYPE_PROCESS_NOTIFICATION,
    renderProcessNotificationMessage,
  );
  pi.registerMessageRenderer<ProcessNotificationDetails>(
    MESSAGE_TYPE_PROCESS_NOTIFICATION_LEGACY,
    renderProcessNotificationMessage,
  );
  pi.registerMessageRenderer<ProcessesStoppedDetails>(
    MESSAGE_TYPE_PROCESSES_STOPPED,
    renderStoppedNoticeMessage,
  );
}
