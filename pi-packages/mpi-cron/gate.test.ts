/**
 * Real shell probe and decision tests for mpi-cron Smart Gate.
 */

import { describe, expect, test } from "bun:test";
import { evaluateGate, formatGatedPrompt, MAX_GATE_INJECT_CHARS } from "./gate.js";

describe("evaluateGate", () => {
  test("exit_zero opens on code 0 and closes on non-zero", async () => {
    const opened = await evaluateGate({ cmd: "printf 'build failed\n'" }, { cwd: process.cwd() });
    expect(opened.decision).toBe("open");
    expect(opened.exitCode).toBe(0);
    expect(opened.output).toBe("build failed");

    const closed = await evaluateGate({ cmd: "exit 3", when: "exit_zero" }, { cwd: process.cwd() });
    expect(closed.decision).toBe("closed");
    expect(closed.exitCode).toBe(3);
  });

  test("exit_nonzero opens on non-zero exit and closes on 0", async () => {
    const closed = await evaluateGate(
      { cmd: "exit 0", when: "exit_nonzero" },
      { cwd: process.cwd() },
    );
    expect(closed.decision).toBe("closed");

    const opened = await evaluateGate(
      { cmd: "echo 'healthcheck down' >&2; exit 2", when: "exit_nonzero" },
      { cwd: process.cwd() },
    );
    expect(opened.decision).toBe("open");
    expect(opened.exitCode).toBe(2);
    expect(opened.output).toContain("healthcheck down");
  });

  test("changed records baseline silently, skips unchanged output, and opens on change", async () => {
    const first = await evaluateGate(
      { cmd: "printf 'v1'", when: "changed" },
      { cwd: process.cwd() },
    );
    expect(first.decision).toBe("closed");
    expect(first.hash).toBeDefined();

    const same = await evaluateGate(
      { cmd: "printf 'v1\n'", when: "changed" },
      { cwd: process.cwd(), previousHash: first.hash },
    );
    expect(same.decision).toBe("closed");
    expect(same.hash).toBe(first.hash);

    const changed = await evaluateGate(
      { cmd: "printf 'v2'", when: "changed" },
      { cwd: process.cwd(), previousHash: first.hash },
    );
    expect(changed.decision).toBe("open");
    expect(changed.hash).not.toBe(first.hash);
    expect(changed.output).toBe("v2");
  });

  test("kills timed-out probes and reports error instead of opening", async () => {
    const outcome = await evaluateGate(
      { cmd: "sleep 5", when: "exit_nonzero", timeoutMs: 150 },
      { cwd: process.cwd() },
    );
    expect(outcome.decision).toBe("error");
    expect(outcome.reason).toContain("timed out");
  });
});

describe("formatGatedPrompt", () => {
  test("appends bounded output after prompt so leading slash commands remain intact", () => {
    const big = "x".repeat(MAX_GATE_INJECT_CHARS + 500);
    const formatted = formatGatedPrompt(
      "/triage check CI",
      { cmd: "gh run list" },
      { decision: "open", exitCode: 0, output: big, reason: "gate exited 0" },
    );
    expect(formatted.startsWith("/triage check CI\n\n[cron gate output")).toBe(true);
    expect(formatted).toContain("… (truncated)");
  });

  test("omits probe output when injectOutput is false", () => {
    const formatted = formatGatedPrompt(
      "inspect repo",
      { cmd: "git status -s", injectOutput: false },
      { decision: "open", exitCode: 0, output: "M a.ts", reason: "gate exited 0" },
    );
    expect(formatted).toBe("inspect repo");
  });
});
