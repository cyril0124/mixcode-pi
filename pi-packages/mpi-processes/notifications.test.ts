import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerNotificationDelivery } from "./extensions/processes/handlers/notifications.js";
import { isBackgroundCommand } from "./extensions/processes/hooks/background-blocker.js";
import type { ProcessNotificationSendOptions } from "./extensions/processes/notification-sender.js";
import type { NotifyConfig } from "./extensions/processes/notifications/registry.js";
import {
  createNotificationRegistry,
  createNotificationService,
} from "./extensions/processes/notifications/service.js";
import type { ProcessNotificationDetails } from "./extensions/processes/notifications/types.js";
import type { ProcessesParamsType } from "./extensions/processes/tools/schema.js";
import { executeStart } from "./extensions/processes/tools/start/index.js";
import { executeStop } from "./extensions/processes/tools/stop/index.js";
import { executeUpdate } from "./extensions/processes/tools/update/index.js";
import { ProcessManager } from "./src/manager/index.js";

const processTest = test.skipIf(process.platform === "win32");

function createFixture(startExitGraceMs = 50) {
  const manager = new ProcessManager({ startExitGraceMs, getConfiguredShellPath: () => "/bin/sh" });
  const registry = createNotificationRegistry();
  const events = createEventBus();
  const service = createNotificationService({
    events,
    manager,
    registry,
    getProcess: (id) => manager.get(id),
  });
  const messages: {
    details: ProcessNotificationDetails;
    options: ProcessNotificationSendOptions;
  }[] = [];
  const disposeDelivery = registerNotificationDelivery(events, {
    on: () => () => {},
    sendMessage(
      { details }: { details: ProcessNotificationDetails },
      options: ProcessNotificationSendOptions,
    ) {
      messages.push({ details, options });
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: tmpdir(),
    sessionManager: { getSessionId: () => "ephemeral", getSessionFile: () => undefined },
  } as unknown as ExtensionContext;

  return {
    manager,
    registry,
    service,
    messages,
    start(notify: NotifyConfig, command = "exec cat") {
      return executeStart(
        { action: "start", name: "consumer", command, notify },
        manager,
        ctx,
        registry,
      );
    },
    update(id: string, watches?: ProcessesParamsType["watches"], name?: string) {
      return executeUpdate({ action: "update", id, watches, name }, manager, registry);
    },
    async writeLine(id: string, text: string) {
      const output = Promise.withResolvers<void>();
      const unsubscribe = manager.onEvent((event) => {
        if (
          event.type === "process_output_changed" &&
          event.id === id &&
          event.appendedText?.some((line) => line.text === text)
        ) {
          output.resolve();
        }
      });
      const timeout = setTimeout(() => output.reject(new Error("No echoed line: " + text)), 3000);
      try {
        const written = await manager.writeToStdin(id, `${text}\n`);
        expect(written.ok).toBe(true);
        await output.promise;
      } finally {
        clearTimeout(timeout);
        unsubscribe();
      }
    },
    [Symbol.dispose]() {
      disposeDelivery();
      service.dispose();
      manager.cleanup();
    },
  };
}

for (const onKilled of ["turn", "ignore"] as const) {
  processTest(`intentional stop sends context once even with onKilled=${onKilled}`, async () => {
    using fixture = createFixture();
    const { process: child } = await fixture.start({ onKilled });
    const { result } = await executeStop(
      { action: "stop", id: child.id },
      fixture.manager,
      fixture.registry,
    );
    expect(result.ok).toBe(true);
    await setImmediate();
    expect(fixture.messages).toMatchObject([
      {
        details: { processId: child.id, attention: "context", kind: "killed" },
        options: { triggerTurn: false },
      },
    ]);
    expect(fixture.service.getWakeConditions(child.id)).toBeNull();

    const external = await fixture.start({ onKilled });
    expect((await fixture.manager.kill(external.process.id)).ok).toBe(true);
    await setImmediate();
    expect(fixture.messages.map((m) => m.options.triggerTurn)).toEqual(
      onKilled === "turn" ? [false, true] : [false],
    );
  });
}

for (const appendFirst of [false, true]) {
  processTest(
    `only surviving watches retain fire and cooldown state (append first: ${appendFirst})`,
    async () => {
      using fixture = createFixture();
      const once = { pattern: "READY" };
      const { process: child } = await fixture.start({
        logMatches: [once, { ...once, repeat: true }, { pattern: "OK" }],
      });
      const { id } = child;
      await fixture.writeLine(id, "READY OK 1");
      const fired = () =>
        fixture.service.getWakeConditions(id)?.watches.map((watch) => watch.fired);
      expect(fired()).toEqual([true, true, true]);
      const append = () => fixture.update(id, { mode: "append", items: [once] });
      if (appendFirst) {
        expect(append().ok).toBe(true);
        expect(fired()).toEqual([true, true, true, false]);
      }
      expect(fixture.update(id, { mode: "remove", items: [{ index: 0 }] }).ok).toBe(true);
      if (!appendFirst) expect(append().ok).toBe(true);
      expect(fired()).toEqual([true, true, false]);
      await fixture.writeLine(id, "READY OK 2");
      expect(fixture.messages.map((m) => m.details.logMatch?.matcherIndex)).toEqual([0, 1, 2, 2]);
      expect(fixture.update(id, { mode: "replace", items: [once] }).ok).toBe(true);
      expect(fired()).toEqual([false]);
    },
  );
}

processTest("renaming and clearing watches do not rewrite the start result", async () => {
  using fixture = createFixture();
  const start = await fixture.start({ logMatches: [{ pattern: "READY" }] });
  const snapshot = structuredClone(start);
  const update = fixture.update(start.process.id, { mode: "clear" }, "renamed");
  expect(update).toMatchObject({ ok: true, renamed: true, watches: { count: 0 } });
  expect(start).toEqual(snapshot);
});

const invalidUpdates: [string, ProcessesParamsType["watches"], RegExp][] = [
  ["missing pattern", { mode: "append", items: [{ index: 1 }] }, /watches\.items\[0\]\.pattern/],
  [
    "invalid regex",
    { mode: "replace", items: [{ mode: "regex", pattern: "[" }] },
    /regular expression/,
  ],
  [
    "overflow",
    { mode: "append", items: Array.from({ length: 20 }, () => ({ pattern: "request" })) },
    /20/,
  ],
];
for (const [reason, watches, expected] of invalidUpdates) {
  processTest(`invalid watch update cannot partially rename: ${reason}`, async () => {
    using fixture = createFixture();
    const { process: child } = await fixture.start({ logMatches: [{ pattern: "READY" }] });
    const before = fixture.registry.getWatchState(child.id);
    expect(() => fixture.update(child.id, watches, "invalid")).toThrow(expected);
    expect(fixture.manager.get(child.id)?.name).toBe("consumer");
    expect(fixture.registry.getWatchState(child.id)).toEqual(before);
  });
}

processTest("an update without name or watches reports an error", async () => {
  using fixture = createFixture();
  const { process: child } = await fixture.start({});
  expect(fixture.update(child.id)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/name.*watches/),
  });
});

processTest(
  "ephemeral children do not inherit session metadata or duplicate immediate exit messages",
  async () => {
    using fixture = createFixture(3000);
    const keys = ["PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];
    const previous = keys.map((key) => process.env[key]);
    try {
      for (const key of keys) process.env[key] = "inherited";
      const { process: child } = await fixture.start(
        {},
        `printf "%s:%s%s%s%s\\n" "$PI_SESSION_ID" "\${PI_SESSION_FILE+file}" "\${PI_PROVIDER+provider}" "\${PI_MODEL+model}" "\${PI_REASONING_LEVEL+reasoning}"`,
      );
      expect(child.status).toBe("exited");
      await setImmediate();
      expect(fixture.messages).toHaveLength(0);
      expect(fixture.manager.getOutput(child.id)?.stdout).toContain("ephemeral:");
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }
  },
);

for (const command of [
  "time nohup worker",
  "while setsid worker; do break; done",
  'echo "$(disown job)"',
  "value=$(worker &)",
  "export value=$(nohup worker)",
]) {
  test(`background blocker inspects nested statements: ${command}`, () => {
    expect(isBackgroundCommand(command)).toBe(true);
  });
}

test("background blocker does not interpret data as a command", () => {
  for (const command of [
    "time echo nohup",
    "while read -r line; do break; done",
    "echo '$(worker &)'",
    'printf "%s" "$(echo setsid)"',
  ]) {
    expect(isBackgroundCommand(command)).toBe(false);
  }
});
