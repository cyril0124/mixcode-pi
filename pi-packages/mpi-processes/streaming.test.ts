import { createEventBus } from "@earendil-works/pi-coding-agent";
import { expect, test } from "bun:test";
import { registerLogSubscriptions } from "./extensions/processes/handlers/subscriptions.js";
import {
  createNotificationRegistry,
  createNotificationService,
} from "./extensions/processes/notifications/service.js";
import { connectToProcessLogs } from "./extensions/processes-logs/logs-client.js";
import {
  CHANNELS,
  type ProcessProtocolNotificationPayload,
} from "./extensions/shared/protocol/index.js";
import { ProcessManager } from "./src/manager/index.js";
import { MAX_LINES_PER_EMIT } from "./src/manager/limits.js";

for (const count of [8, MAX_LINES_PER_EMIT + 1]) {
  test.skipIf(process.platform === "win32")(
    `process streams ${count} lines exactly once across a subscription boundary and wakes on the first line`,
    async () => {
      const events = createEventBus();
      const manager = new ProcessManager();
      const registry = createNotificationRegistry();
      const service = createNotificationService({
        events,
        manager,
        registry,
        getProcess: (id) => manager.get(id),
      });
      const matches: string[] = [];
      const unsubscribe = events.on(CHANNELS.NOTIFICATION, (raw) => {
        const message = raw as ProcessProtocolNotificationPayload;
        if (message.logMatch) matches.push(message.logMatch.line);
      });
      const readers: string[][] = [];
      const close: (() => void)[] = [];
      const listen = (id: string) => {
        const connection = connectToProcessLogs(events, id, { tailLines: MAX_LINES_PER_EMIT });
        if (!("initialLines" in connection)) throw new Error(connection.error);
        const seen = connection.initialLines.map((line) => line.text);
        readers.push(seen);
        connection.onChunk((lines) => seen.push(...lines.map((line) => line.text)));
        close.push(connection.unsubscribe);
      };
      const ended = Promise.withResolvers<void>();
      const batches: number[] = [];
      // Listeners can open a log view on either side of the subscription dispatcher.
      const before = manager.onEvent((event) => {
        if (event.type === "process_ended") ended.resolve();
        if (event.type !== "process_output_changed" || !event.appendedText?.length) return;
        batches.push(event.appendedText.length);
        if (batches.length === 1) listen(event.id);
      });
      const disposeLogs = registerLogSubscriptions(events, manager);
      const after = manager.onEvent((event) => {
        if (event.type === "process_output_changed" && readers.length === 2) listen(event.id);
      });
      try {
        const child = await manager.start("lines", "exec cat", process.cwd(), undefined, ({ id }) =>
          registry.register(id, { logMatches: [{ pattern: "READY" }] }),
        );
        listen(child.id);
        const lines = ["READY", ...Array<string>(count - 2).fill("x"), "last"];
        const input = lines.join("\n") + (count > MAX_LINES_PER_EMIT ? "\n" : "");
        expect(await manager.writeToStdin(child.id, input, { end: true })).toEqual({ ok: true });
        await ended.promise;
        expect(matches).toEqual(["READY"]);
        expect(Math.max(...batches)).toBeLessThanOrEqual(MAX_LINES_PER_EMIT);
        expect(readers).toHaveLength(3);
        for (const seen of readers) {
          expect(seen.length).toBe(lines.length);
          expect(seen).toEqual(lines);
        }
        expect(manager.getCombinedOutput(child.id, count)?.map((line) => line.text)).toEqual(lines);
        expect(manager.clearFinished()).toBe(1);
        expect(manager.getCombinedOutput(child.id)).toBeNull();
      } finally {
        for (const dispose of close) dispose();
        before();
        after();
        disposeLogs();
        unsubscribe();
        service.dispose();
        manager.cleanup();
      }
    },
    10000,
  );
}
