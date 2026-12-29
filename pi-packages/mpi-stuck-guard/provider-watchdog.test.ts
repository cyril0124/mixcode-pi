import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ProviderCooldownStore,
  ProviderWatchdog,
  type ProviderWatchdogOptions,
} from "./provider-watchdog.js";

function options(overrides: Partial<ProviderWatchdogOptions> = {}): ProviderWatchdogOptions {
  return {
    providerId: "watchdog-test",
    modelId: "alpha",
    streamStartTimeoutMs: 100,
    streamIdleTimeoutMs: 100,
    streamRetryStartTimeoutMs: 10,
    knownTimeoutCooldownMs: 40,
    cooldowns: new ProviderCooldownStore(),
    ...overrides,
  };
}

test("timeout marks provider/model cooldown and shortens the next start window", async () => {
  const cooldowns = new ProviderCooldownStore();
  const first = new ProviderWatchdog(options({ cooldowns }));
  first.beginAttempt();
  first.timeout("start");
  const events: string[] = [];
  const next = new ProviderWatchdog(options({ cooldowns, onTimeout: (kind) => events.push(kind) }));
  next.beginAttempt();
  await Bun.sleep(20);
  assert.deepEqual(events, ["start"]);
  next.dispose();
  cooldowns.clearAll();
});

test("zero cooldown keeps the short-window state until explicitly cleared", () => {
  const cooldowns = new ProviderCooldownStore();
  const watchdog = new ProviderWatchdog(options({ cooldowns, knownTimeoutCooldownMs: 0 }));
  watchdog.beginAttempt();
  watchdog.timeout("start");
  const next = new ProviderWatchdog(options({ cooldowns, streamRetryStartTimeoutMs: 10 }));
  assert.equal(next.state, "cooldown_short_window");
  next.dispose();
  watchdog.dispose();
  cooldowns.clearAll();
});

test("disposed cooldown store ignores timeout retention from an in-flight watchdog", () => {
  const cooldowns = new ProviderCooldownStore();
  const watchdog = new ProviderWatchdog(options({ cooldowns, knownTimeoutCooldownMs: 0 }));
  watchdog.beginAttempt();
  cooldowns.dispose();

  watchdog.timeout("start");
  const replacement = new ProviderWatchdog(options({ cooldowns }));
  assert.equal(replacement.state, "idle");
  watchdog.dispose();
  replacement.dispose();
});

test("cooldown store is instance-local", () => {
  const a = new ProviderCooldownStore();
  const b = new ProviderCooldownStore();
  const first = new ProviderWatchdog(options({ cooldowns: a }));
  first.beginAttempt();
  first.timeout("start");
  const nextA = new ProviderWatchdog(options({ cooldowns: a }));
  const nextB = new ProviderWatchdog(options({ cooldowns: b }));
  assert.equal(nextA.state, "cooldown_short_window");
  assert.equal(nextB.state, "idle");
  first.dispose();
  nextA.dispose();
  nextB.dispose();
  a.clearAll();
  b.clearAll();
});

test("timeout disposes the watchdog and ignores re-entrant userAbort from onTimeout", () => {
  const controller = new AbortController();
  const states: string[] = [];
  let userAbortCount = 0;
  let observedTimeoutMs = -1;
  const watchdog = new ProviderWatchdog(
    options({
      streamStartTimeoutMs: 75,
      signal: controller.signal,
      onStateChange: (state) => states.push(state),
      onTimeout: (_kind, timeoutMs) => {
        observedTimeoutMs = timeoutMs;
        controller.abort();
        watchdog.userAbort();
      },
      onUserAbort: () => {
        userAbortCount += 1;
      },
    }),
  );
  watchdog.beginAttempt();
  watchdog.timeout("start");
  assert.equal(watchdog.state, "timed_out");
  assert.equal(observedTimeoutMs, 75);
  assert.equal(userAbortCount, 0);
  assert.deepEqual(states, ["idle", "timed_out"]);
});
