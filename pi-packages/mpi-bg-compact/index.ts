import {
  type ExtensionAPI,
  type ExtensionContext,
  estimateTokens,
  type SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import { type Config, configPath, configure, readConfig, summaryModel } from "./config.js";
import { showDetails } from "./details.js";
import {
  type Budget,
  budgetFor,
  isCurrent,
  prepare,
  reuse,
  type Snapshot,
  type Summary,
  summarize,
} from "./summary.js";

const STATUS = "mpi-bg-compact";
const PREPARATION_TIMEOUT_MS = 300_000;
const SAVINGS_DURATION_MS = 4_000;
const HELP = [
  "/bg-compact — Show thresholds, current status and session statistics",
  "/bg-compact config — Save the default switch, summary model and thinking level",
  "/bg-compact on — Enable background requests for this session",
  "/bg-compact off — Cancel and discard the prepared summary",
  "Background requests can incur additional charges. Pi handles manual and overflow compaction.",
].join("\n");
const number = new Intl.NumberFormat("en-US");
const compactNumber = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

type Job =
  | { kind: "waiting" }
  | { kind: "preparing"; snapshot: Snapshot; controller: AbortController; started: number }
  | { kind: "ready"; snapshot: Snapshot; summary: Summary; seconds: number }
  | { kind: "failed" | "timeout"; snapshot: Snapshot };

function sessionStats() {
  return {
    preparations: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    generationSeconds: 0,
    triggers: 0,
    hits: 0,
    fallbacks: 0,
    freed: 0,
    cachedWait: 0,
    nativeWait: 0,
    input: 0,
    output: 0,
    cost: 0,
  };
}

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});

function statisticsLines(stats: ReturnType<typeof sessionStats>) {
  const rate = stats.triggers ? ` · ${Math.round((100 * stats.hits) / stats.triggers)}%` : "";
  const waits = [];
  if (stats.hits) waits.push(`${(stats.cachedWait / stats.hits).toFixed(2)}s cached`);
  if (stats.fallbacks) waits.push(`${(stats.nativeWait / stats.fallbacks).toFixed(2)}s native`);
  const usage =
    stats.input || stats.output
      ? `${number.format(stats.input)} in · ${number.format(stats.output)} out`
      : "—";
  return [
    "This session",
    `Preparation triggers: ${stats.preparations}`,
    `Auto-compaction triggers: ${stats.triggers}`,
    `Cache hits: ${stats.hits}/${stats.triggers}${rate}`,
    `Native fallbacks: ${stats.fallbacks}`,
    `Failed / Cancelled: ${stats.failed} / ${stats.cancelled}`,
    `Context freed: ~${number.format(stats.freed)} tokens`,
    `Avg. generation: ${stats.completed ? (stats.generationSeconds / stats.completed).toFixed(1) + "s" : "—"}`,
    `Avg. wait: ${waits.join(" · ") || "—"}`,
    `Token usage: ${usage}`,
    `Estimated cost: ${stats.cost > 0 ? dollars.format(stats.cost) : "—"}`,
  ];
}

type Compaction = {
  state: "Compacting" | "Compact failed" | "Cancelled";
  reason: SessionCompactFailedEvent["reason"];
};

function compactionDistance(budget: Budget) {
  if (budget.used === null) return "Usage unknown";
  const remaining = budget.threshold - budget.used;
  return `${compactNumber.format(Math.abs(remaining))} ${remaining < 0 ? "over" : "left"}`;
}

function statusLine(budget: Budget, job: Job, compaction?: Compaction): string {
  if (compaction) return `BG ${compaction.state} · ${compactionDistance(budget)}`;
  if (!budget.enabled) return "BG · Auto-compact off";
  if (budget.used === null) return "BG · Usage unknown";
  const preparing = budget.used < budget.prepare;
  const start = preparing ? 0 : budget.prepare;
  const target = preparing ? budget.prepare : budget.threshold;
  const left = Math.max(0, target - budget.used);
  const filled = Math.max(
    0,
    Math.min(10, Math.round((10 * (budget.used - start)) / Math.max(1, target - start))),
  );
  const short = (process.stdout.columns ?? 100) < 76;
  const bar = short ? "" : `  ${"━".repeat(filled)}${"╌".repeat(10 - filled)}`;
  const count = compactNumber.format(left);
  const remaining =
    short && !preparing ? `${count} left` : `${count} to ${preparing ? "prepare" : "compact"}`;
  const prefix = `BG ${remaining}${bar}`;
  switch (job.kind) {
    case "waiting":
      return prefix;
    case "preparing": {
      const seconds = Math.floor((Date.now() - job.started) / 1000);
      const spinner = ["◐", "◓", "◑", "◒"][seconds % 4];
      return `${prefix}  ${spinner} ${short ? "" : "Preparing "}${seconds}s`;
    }
    case "ready":
      return `${prefix}  ✓ Ready`;
    case "failed":
    case "timeout":
      return `BG ${job.kind === "timeout" ? "Timed out" : "Summary failed"} · ${compactionDistance(budget)}${short ? "" : " · Native fallback"}`;
  }
}

export default function backgroundCompact(pi: ExtensionAPI) {
  let stats = sessionStats();
  let pendingAuto: { started: number; summary?: string } | undefined;
  let enabled = false;
  let config: Config = { enabled: false };
  let job: Job = { kind: "waiting" };
  let timer: ReturnType<typeof setInterval> | undefined;
  let completed: string | undefined;
  let compaction: Compaction | undefined;
  let live: ExtensionContext | undefined;
  let budget: Budget | undefined;
  let lastStatus: string | undefined;

  function publish() {
    if (!live?.hasUI) return;
    const text = enabled && budget ? (completed ?? statusLine(budget, job, compaction)) : undefined;
    if (text === lastStatus) return;
    live.ui.setStatus(STATUS, text);
    lastStatus = text;
  }

  function clear(reason: "cancel" | "timeout" = "cancel") {
    compaction = undefined;
    completed = undefined;
    clearInterval(timer);
    timer = undefined;
    if (job.kind === "preparing") {
      if (reason === "timeout") stats.failed++;
      else stats.cancelled++;
      job.controller.abort();
    }
    job = { kind: "waiting" };
  }

  function target(ctx: ExtensionContext) {
    return summaryModel(ctx, config.model);
  }

  function start(ctx: ExtensionContext, current: Budget) {
    const plan = prepare(ctx, current);
    if (!plan) return;
    const model = target(ctx);
    const { snapshot } = plan;
    if (!model) {
      job = { kind: "failed", snapshot };
      return;
    }
    const controller = new AbortController();
    const started = Date.now();
    const running = { kind: "preparing", snapshot, controller, started } as const;
    job = running;
    stats.preparations++;
    timer = setInterval(() => {
      if (Date.now() - started >= PREPARATION_TIMEOUT_MS) {
        clear("timeout");
        job = { kind: "timeout", snapshot };
      }
      publish();
    }, 1000);
    timer.unref();
    void summarize(ctx, plan, model, controller.signal, config.thinking).then(
      (summary) => {
        if (job !== running) return;
        clearInterval(timer);
        const seconds = (Date.now() - started) / 1000;
        stats.completed++;
        stats.generationSeconds += seconds;
        const { usage } = summary;
        stats.input += usage.input + usage.cacheRead + usage.cacheWrite;
        stats.output += usage.output;
        stats.cost += usage.cost.total;
        job = { kind: "ready", snapshot, summary, seconds };
        publish();
      },
      () => {
        if (job !== running) return;
        clearInterval(timer);
        stats.failed++;
        job = { kind: "failed", snapshot };
        publish();
      },
    );
  }

  function refresh(ctx: ExtensionContext) {
    live = ctx;
    if (!enabled) return;
    budget = budgetFor(pi, ctx);
    if (compaction) {
      publish();
      return;
    }
    if (!budget?.enabled || budget.used === null || budget.used < budget.prepare) clear();
    else {
      if (
        job.kind !== "waiting" &&
        !isCurrent(job.snapshot, budget, ctx.sessionManager.getBranch())
      )
        clear();
      if (job.kind === "waiting" && budget.used < budget.threshold) start(ctx, budget);
    }
    publish();
  }

  pi.on("session_start", (_event, ctx) => {
    clear();
    stats = sessionStats();
    pendingAuto = undefined;
    const path = configPath();
    try {
      config = readConfig(path);
    } catch (error) {
      config = { enabled: false };
      ctx.ui.notify(`Background compaction config: ${path}: ${error}`, "error");
    }
    enabled = config.enabled;
    lastStatus = undefined;
    refresh(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clear();
    if (lastStatus) ctx.ui.setStatus(STATUS, undefined);
    live = undefined;
    enabled = false;
  });
  pi.on("session_tree", (_event, ctx) => {
    clear();
    refresh(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    clear();
    refresh(ctx);
  });
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome === "completed") refresh(ctx);
  });
  pi.on("session_before_compact", (event, ctx) => {
    if (!enabled) return;
    if (event.reason === "threshold") {
      stats.triggers++;
      pendingAuto = { started: performance.now() };
    }
    const previous = job;
    clear();
    compaction = { state: "Compacting", reason: event.reason };
    refresh(ctx);
    if (previous.kind !== "ready" || !budget) return;
    const result = reuse(event, ctx, budget, previous.snapshot, previous.summary);
    if (result) {
      if (pendingAuto) pendingAuto.summary = result.summary;
      return { compaction: result };
    }
  });
  pi.on("session_compact", (event, ctx) => {
    const attempt = event.reason === "threshold" ? pendingAuto : undefined;
    pendingAuto = undefined;
    const hit = attempt && event.fromExtension && attempt.summary === event.compactionEntry.summary;
    if (attempt) {
      const seconds = (performance.now() - attempt.started) / 1000;
      if (hit) {
        stats.hits++;
        stats.cachedWait += seconds;
      } else if (!event.fromExtension) {
        stats.fallbacks++;
        stats.nativeWait += seconds;
      }
    }
    clear();
    if (!enabled && !hit) return;
    live = ctx;
    budget = budgetFor(pi, ctx);
    const before = event.compactionEntry.tokensBefore;
    const after = ctx.sessionManager
      .buildSessionProjection()
      .messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (hit && after > 0) stats.freed += Math.max(0, before - after);
    if (!enabled) return;
    if (before > after && after > 0) {
      completed = `BG ${compactNumber.format(before)} → ~${compactNumber.format(after)} · ~${compactNumber.format(before - after)} freed`;
      timer = setTimeout(() => {
        completed = undefined;
        publish();
      }, SAVINGS_DURATION_MS);
      timer.unref();
    }
    publish();
  });
  pi.on("session_compact_failed", (event, ctx) => {
    pendingAuto = undefined;
    if (!enabled) return;
    clear();
    compaction = { state: event.aborted ? "Cancelled" : "Compact failed", reason: event.reason };
    refresh(ctx);
  });

  pi.registerCommand("bg-compact", {
    description: "Show or toggle background compaction and choose the summary model",
    ...({ argumentHint: "[config|on|off|help]" } as Record<string, unknown>),
    getArgumentCompletions(prefix) {
      const options = ["config", "on", "off", "help", "--help", "-h"];
      return options.filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    async handler(args, ctx) {
      live = ctx;
      const arg = args.trim();
      if (["help", "-h", "--help"].includes(arg)) return ctx.ui.notify(HELP, "info");
      if (arg === "config") {
        const path = configPath();
        try {
          await configure(ctx, path, (saved, field) => {
            if (field === "enabled") enabled = saved.enabled;
            if (!enabled || saved.model !== config.model || saved.thinking !== config.thinking)
              clear();
            config = saved;
            refresh(ctx);
            publish();
          });
        } catch (error) {
          ctx.ui.notify(`Background compaction config: ${path}: ${error}`, "error");
        }
        return;
      }
      if (arg === "off") {
        clear();
        enabled = false;
        publish();
        return ctx.ui.notify("Background compaction off", "info");
      }
      if (arg === "on") {
        const current = budgetFor(pi, ctx);
        if (!target(ctx))
          return ctx.ui.notify(
            "Summary model unavailable. Choose one in /bg-compact config.",
            "error",
          );
        if (!current)
          return ctx.ui.notify("Select an available model with a context window first.", "error");
        if (!current.enabled) return ctx.ui.notify("Enable Pi auto-compaction first.", "error");
        if (compaction && compaction.state !== "Compacting") clear();
        enabled = true;
        refresh(ctx);
        return ctx.ui.notify(
          `Background compaction on · ${config.model ?? "session"}. Background requests may incur charges.`,
          "info",
        );
      }
      if (arg) return ctx.ui.notify(`Unknown argument: ${arg}. Use /bg-compact help.`, "error");
      const current = budgetFor(pi, ctx);
      const model = target(ctx);
      const state =
        compaction?.state ??
        {
          waiting: "Waiting",
          preparing: "Preparing",
          ready: "Ready",
          failed: "Summary failed",
          timeout: "Timed out",
        }[job.kind];
      const lines = [
        `State: ${enabled ? state : "Off"}`,
        `Default: ${config.enabled ? "On" : "Off"}`,
      ];
      if (compaction && compaction.state !== "Compacting") {
        lines.push(
          `Trigger: ${compaction.reason}`,
          compaction.state === "Cancelled"
            ? "Next: /compact when ready"
            : "Next: Check the Pi error and retry /compact",
        );
      } else if (job.kind === "failed" || job.kind === "timeout") {
        lines.push("Next: Pi handles compaction. Run /bg-compact off and /bg-compact on to retry.");
      }
      if (current) {
        lines.push(
          `Context: ${current.used === null ? "?" : number.format(current.used)} / ${number.format(current.window)} tokens`,
          `Prepare at: ${number.format(current.prepare)} tokens`,
          `Compact above: ${current.enabled ? `${number.format(current.threshold)} tokens` : "disabled"}`,
        );
        if (enabled && current.enabled && current.used !== null) {
          const waiting = !compaction && current.used < current.prepare;
          const left = Math.max(0, (waiting ? current.prepare : current.threshold) - current.used);
          lines.splice(
            1,
            0,
            current.used > current.threshold
              ? `Over threshold: ${number.format(current.used - current.threshold)} tokens`
              : `Remaining: ${number.format(left)} tokens to ${waiting ? "prepare" : "compact"}`,
          );
          if (job.kind === "preparing")
            lines.push(`Elapsed: ${Math.floor((Date.now() - job.started) / 1000)}s`);
        }
      }
      lines.push(
        `Summary model: ${model ? `${model.provider}/${model.id}` : (config.model ?? "session")}`,
      );
      lines.push(`Thinking: ${config.thinking ?? "off"}`);
      if (job.kind === "ready") {
        lines.push(
          `Generation: ${job.seconds.toFixed(1)}s · ${job.summary.usage.output} output tokens`,
        );
        if (current && current.used !== null && job.snapshot.budget.used !== null) {
          const growth = Math.max(0, current.used - job.snapshot.budget.used);
          lines.push(`Added since snapshot: ~${number.format(growth)} tokens`);
        }
      }
      lines.push(
        ...(compaction ? [] : ["Fallback: Native compaction"]),
        ...statisticsLines(stats),
        enabled ? "/bg-compact off to disable" : "/bg-compact on to enable",
      );
      if (ctx.mode === "tui") await showDetails(ctx, lines, current);
      else ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
