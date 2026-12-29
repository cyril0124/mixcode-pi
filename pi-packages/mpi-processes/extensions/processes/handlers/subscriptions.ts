import type { EventBus } from "@earendil-works/pi-coding-agent";

import type { ProcessManager } from "../../../src/manager/index.js";
import {
  CHANNELS,
  type LogsSubscribePayload,
  type LogsUnsubscribePayload,
} from "../../shared/protocol/index.js";

interface LogSubscriber {
  subscriberId: string;
  processId: string;
  sequence: number;
}

export function registerLogSubscriptions(events: EventBus, manager: ProcessManager): () => void {
  const subscribers = new Map<string, LogSubscriber>();

  const disposeSubscribe = events.on(CHANNELS.LOGS_SUBSCRIBE, (payload) => {
    const request = payload as LogsSubscribePayload;

    const snapshot = manager.getLogSnapshot(request.processId, request.tailLines ?? 100);
    if (!snapshot) {
      request.reply({ ok: false, error: "Process not found" });
      return;
    }

    subscribers.set(request.subscriberId, {
      subscriberId: request.subscriberId,
      processId: request.processId,
      sequence: snapshot.sequence,
    });

    request.reply({ ok: true, initialLines: snapshot.lines });
  });

  const disposeUnsubscribe = events.on(CHANNELS.LOGS_UNSUBSCRIBE, (payload) => {
    const request = payload as LogsUnsubscribePayload;

    subscribers.delete(request.subscriberId);
  });

  const disposeManager = manager.onEvent((event) => {
    if (event.type === "process_ended") {
      removeSubscribersForProcess(subscribers, event.info.id);
      return;
    }

    if (event.type === "processes_changed") {
      removeStaleSubscribers(subscribers, manager);
      return;
    }

    if (event.type !== "process_output_changed") return;
    for (const subscriber of subscribers.values()) {
      // A listener earlier in this dispatch may have opened a view from this very batch.
      if (subscriber.processId !== event.id || event.sequence <= subscriber.sequence) continue;
      subscriber.sequence = event.sequence;
      events.emit(CHANNELS.LOGS_CHUNK, {
        subscriberId: subscriber.subscriberId,
        processId: subscriber.processId,
        lines: event.appendedText,
      });
    }
  });

  return () => {
    disposeSubscribe();
    disposeUnsubscribe();
    disposeManager();
    subscribers.clear();
  };
}

function removeSubscribersForProcess(
  subscribers: Map<string, LogSubscriber>,
  processId: string,
): void {
  for (const [subscriberId, subscriber] of subscribers.entries()) {
    if (subscriber.processId === processId) subscribers.delete(subscriberId);
  }
}

function removeStaleSubscribers(
  subscribers: Map<string, LogSubscriber>,
  manager: ProcessManager,
): void {
  for (const [subscriberId, subscriber] of subscribers.entries()) {
    if (!manager.get(subscriber.processId)) subscribers.delete(subscriberId);
  }
}
