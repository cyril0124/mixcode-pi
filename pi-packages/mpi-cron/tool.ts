import type { ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  CronParseError,
  describeSchedule,
  formatLocalStamp,
  formatUntil,
  nextRun,
  parseExpiresAt,
  parseSchedule,
} from "./cron-engine.js";
import type { TspNode } from "./cron-widget.js";
import { MAX_GATE_TIMEOUT_MS, MIN_GATE_TIMEOUT_MS, resolveGateWhen } from "./gate.js";
import { type CronHub, isJobVisibleToSession } from "./hub.js";
import type { CronJob, CronJobPatch, GateWhen, JobGate } from "./types.js";

/** Custom-entry type used to mark a fired prompt; also blocks recursive scheduling. */
export const SCHEDULED_PROMPT_TYPE = "scheduled_prompt";

const cronActionSchema = Type.Union(
  [
    Type.Literal("add"),
    Type.Literal("list"),
    Type.Literal("update"),
    Type.Literal("remove"),
    Type.Literal("enable"),
    Type.Literal("disable"),
    Type.Literal("fire"),
    Type.Literal("cleanup"),
  ],
  { description: "Operation to perform" },
);

const whenBusy = Type.Union(
  [Type.Literal("followUp"), Type.Literal("skip"), Type.Literal("defer")],
  { description: "Busy timer ticks: queue a follow-up (default), skip, or defer one until idle." },
);
const intervalAnchor = Type.Union([Type.Literal("relative"), Type.Literal("aligned")], {
  description: "Intervals: count from now, or align to epoch boundaries (default).",
});
const cronToolSchema = Type.Object({
  ephemeral: Type.Optional(
    Type.Boolean({ description: "Add only: keep in memory until this tab closes." }),
  ),
  runImmediately: Type.Optional(
    Type.Boolean({ description: "Add only: fire now as the first counted run." }),
  ),
  whenBusy: Type.Optional(whenBusy),
  intervalAnchor: Type.Optional(intervalAnchor),
  action: cronActionSchema,
  schedule: Type.Optional(
    Type.String({
      description:
        "When to run (local time unless the ISO timestamp includes a timezone). Cron (`0 9 * * *`, `*/15 * * * *`, 6-field with seconds), interval (`5m`, `every 2h`), relative (`+30s`), or an ISO timestamp. Required for add.",
    }),
  ),
  prompt: Type.Optional(
    Type.String({
      description: "Prompt or instruction to run at each fire time. Required for add.",
    }),
  ),
  name: Type.Optional(
    Type.String({ description: "Short job name; defaults to a name derived from the prompt." }),
  ),
  description: Type.Optional(
    Type.String({ description: "Optional note shown in the management view." }),
  ),
  jobId: Type.Optional(
    Type.String({
      description: "Target job id (or unique name prefix) for update/remove/enable/disable/fire.",
    }),
  ),
  enabled: Type.Optional(
    Type.Boolean({ description: "For update: set the enabled state explicitly." }),
  ),
  expiresAt: Type.Optional(
    Type.String({
      description:
        "Stop automatically after this time: relative offset (+30m, +2h, +1d) or ISO timestamp (local time unless a timezone is included). On update, pass an empty string to remove.",
    }),
  ),
  maxRuns: Type.Optional(
    Type.Number({
      description:
        "Maximum number of deliveries before the job stops automatically (positive integer, e.g. 10). On update, pass 0 to remove the limit.",
    }),
  ),
  gateCmd: Type.Optional(
    Type.String({
      description:
        "Smart Gate: lightweight shell command run before waking the agent. On update, pass an empty string to remove the gate.",
    }),
  ),
  gateWhen: Type.Optional(
    Type.Union([Type.Literal("exit_zero"), Type.Literal("exit_nonzero"), Type.Literal("changed")], {
      description:
        "Smart Gate trigger condition: exit_zero (default), exit_nonzero (alert on failure), or changed (wake only when exit code or output changes).",
    }),
  ),
  gateTimeoutMs: Type.Optional(
    Type.Number({
      description: `Smart Gate probe timeout in ms (${MIN_GATE_TIMEOUT_MS}-${MAX_GATE_TIMEOUT_MS}, default 10000).`,
    }),
  ),
  gateInjectOutput: Type.Optional(
    Type.Boolean({
      description: "Append truncated gate stdout/stderr to the delivered prompt (default: true).",
    }),
  ),
});

export type CronToolDetails = {
  action: string;
  jobs: CronJob[];
  jobId?: string;
  jobName?: string;
  error?: string;
  /** Set for a fire action that reached the store but did not deliver. */
  skipped?: boolean;
};

const cronJobOutputSchema = Type.Object({
  loopId: Type.Optional(Type.String()),
  ephemeral: Type.Optional(Type.Boolean()),
  pending: Type.Optional(Type.Boolean()),
  whenBusy: Type.Optional(whenBusy),
  intervalAnchor: Type.Optional(intervalAnchor),
  id: Type.String(),
  name: Type.String(),
  description: Type.Optional(Type.String()),
  prompt: Type.String(),
  schedule: Type.Union([
    Type.Object({ kind: Type.Literal("cron"), expr: Type.String(), source: Type.String() }),
    Type.Object({
      kind: Type.Literal("interval"),
      intervalMs: Type.Number(),
      source: Type.String(),
    }),
    Type.Object({ kind: Type.Literal("once"), atMs: Type.Number(), source: Type.String() }),
    Type.Object({ kind: Type.Literal("relative"), delayMs: Type.Number(), source: Type.String() }),
  ]),
  enabled: Type.Boolean(),
  runCount: Type.Number(),
  lastRun: Type.Optional(Type.Number()),
  lastStatus: Type.Optional(
    Type.Union([
      Type.Literal("ok"),
      Type.Literal("error"),
      Type.Literal("running"),
      Type.Literal("skipped"),
    ]),
  ),
  lastError: Type.Optional(Type.String()),
  runHistory: Type.Optional(
    Type.Array(
      Type.Object({
        at: Type.Number(),
        status: Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("skipped")]),
        detail: Type.Optional(Type.String()),
      }),
    ),
  ),
  nextRun: Type.Optional(Type.Number()),
  claim: Type.Optional(Type.String()),
  createdAt: Type.Number(),
  createdBy: Type.Optional(Type.String()),
  expiresAt: Type.Optional(Type.Number()),
  maxRuns: Type.Optional(Type.Number()),
  gate: Type.Optional(
    Type.Object({
      cmd: Type.String(),
      when: Type.Optional(
        Type.Union([
          Type.Literal("exit_zero"),
          Type.Literal("exit_nonzero"),
          Type.Literal("changed"),
        ]),
      ),
      timeoutMs: Type.Optional(Type.Number()),
      injectOutput: Type.Optional(Type.Boolean()),
    }),
  ),
  lastGateHash: Type.Optional(Type.String()),
  gateSkippedCount: Type.Optional(Type.Number()),
});

const cronToolOutputSchema = Type.Object({
  action: cronActionSchema,
  jobs: Type.Array(cronJobOutputSchema),
  jobId: Type.Optional(Type.String()),
  jobName: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  skipped: Type.Optional(Type.Boolean()),
});

function cronToolResult(details: CronToolDetails, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    structuredContent: details,
  };
}

/** Resolve a job by exact id first, then by unique name or id prefix. */
export function findJob(jobs: CronJob[], key: string): CronJob | undefined {
  const exact = jobs.find((job) => job.id === key);
  if (exact) return exact;
  const lowered = key.toLowerCase();
  const byName = jobs.filter((job) => job.name.toLowerCase() === lowered);
  if (byName.length === 1) return byName[0];
  const byPrefix = jobs.filter((job) => job.id.startsWith(key));
  if (byPrefix.length === 1) return byPrefix[0];
  return undefined;
}

/** Short readable id derived from the prompt, so jobs are addressable by name. */
export function deriveJobName(prompt: string, taken: Set<string>): string {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 1)
    .slice(0, 4);
  const base = words.join("-").slice(0, 32) || "job";
  if (!taken.has(base)) return base;
  for (let index = 2; index < 100; index++) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${taken.size + 1}`;
}

/**
 * True when the prompt currently being executed is itself a fired job prompt.
 *
 * The scan walks backwards from the newest entry and stops at the first user
 * message, so a marker left by an earlier run cannot block a legitimate `add` in
 * a later turn. Only a marker that arrived after the last real user message
 * counts. A session with no marker at all is never a fired-prompt run.
 */
export function isInsideScheduledRun(ctx: ExtensionContext): boolean {
  const entries = ctx.sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as {
      type?: string;
      customType?: string;
      message?: { role?: string };
    };
    if (entry.type === "message" && entry.message?.role === "user") return false;
    if (entry.type === "custom" && entry.customType === SCHEDULED_PROMPT_TYPE) return true;
  }
  return false;
}

function validateGateTimeout(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined;
  if (!Number.isFinite(timeoutMs) || !Number.isInteger(timeoutMs)) {
    throw new Error("`gateTimeoutMs` must be an integer.");
  }
  if (timeoutMs < MIN_GATE_TIMEOUT_MS || timeoutMs > MAX_GATE_TIMEOUT_MS) {
    throw new Error(
      `\`gateTimeoutMs\` must be between ${MIN_GATE_TIMEOUT_MS} and ${MAX_GATE_TIMEOUT_MS}.`,
    );
  }
  return timeoutMs;
}

function buildGateFromAdd(params: {
  gateCmd?: string;
  gateWhen?: GateWhen;
  gateTimeoutMs?: number;
  gateInjectOutput?: boolean;
}): JobGate | undefined {
  const hasAnyOption =
    params.gateWhen !== undefined ||
    params.gateTimeoutMs !== undefined ||
    params.gateInjectOutput !== undefined;
  if (params.gateCmd === undefined) {
    if (hasAnyOption) {
      throw new Error("`gateCmd` is required when setting gate options.");
    }
    return undefined;
  }
  const cmd = params.gateCmd.trim();
  if (!cmd) throw new Error("`gateCmd` must be a non-empty shell command.");
  const timeoutMs = validateGateTimeout(params.gateTimeoutMs);
  return {
    cmd,
    ...(params.gateWhen !== undefined ? { when: params.gateWhen } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(params.gateInjectOutput !== undefined ? { injectOutput: params.gateInjectOutput } : {}),
  };
}

function validateMaxRuns(
  maxRuns: number | undefined,
  mode: "add" | "update",
  currentRunCount = 0,
): number | null | undefined {
  if (maxRuns === undefined) return undefined;
  if (!Number.isFinite(maxRuns) || !Number.isInteger(maxRuns)) {
    throw new Error("`maxRuns` must be an integer.");
  }
  if (mode === "update" && maxRuns === 0) return null;
  if (maxRuns < 1) {
    throw new Error(
      mode === "update"
        ? "`maxRuns` must be a positive integer (or 0 to remove the limit)."
        : "`maxRuns` must be a positive integer.",
    );
  }
  if (mode === "update" && maxRuns <= currentRunCount) {
    throw new Error(
      `\`maxRuns\` (${maxRuns}) must be greater than current runCount (${currentRunCount}).`,
    );
  }
  return maxRuns;
}

function parseExpiresAtParam(
  expiresAt: string | undefined,
  now: number,
  mode: "add" | "update",
): number | null | undefined {
  if (expiresAt === undefined) return undefined;
  const trimmed = expiresAt.trim();
  if (mode === "update" && trimmed === "") return null;
  if (trimmed === "") {
    throw new Error("`expiresAt` must be a relative offset (+30m, +2h, +1d) or ISO timestamp.");
  }
  return parseExpiresAt(trimmed, now);
}

function summarizeJob(job: CronJob, now: number): string {
  const state = job.pending
    ? "waiting"
    : job.claim !== undefined
      ? "running"
      : job.enabled
        ? "enabled"
        : "paused";
  const next =
    job.nextRun !== undefined && job.enabled && job.claim === undefined
      ? `next ${formatUntil(job.nextRun, now)}`
      : "no pending run";
  const runs = `runs=${job.runCount}${job.maxRuns !== undefined ? `/${job.maxRuns}` : ""}`;
  const skipped = job.gateSkippedCount ? `  skipped=${job.gateSkippedCount}` : "";
  const expires =
    job.expiresAt !== undefined
      ? `  expires ${job.expiresAt > now ? formatUntil(job.expiresAt, now) : "expired"}`
      : "";
  return `${job.id}  ${job.ephemeral ? "[temporary] " : ""}${job.name}  [${state}]  ${describeSchedule(job.schedule)}  ${next}  ${runs}${skipped}${expires}`;
}

export function createCronTool(
  getHub: (ctx: ExtensionContext) => CronHub,
  /**
   * Creator recorded on a new job: the session whose tab owns the job.
   * Return undefined for a session that hosts no widget, which leaves the job
   * unowned so every interactive tab shows it.
   */
  resolveCreatedBy?: (ctx: ExtensionContext) => string | undefined,
): ToolDefinition<typeof cronToolSchema, CronToolDetails> {
  return {
    name: "cron",
    label: "Cron",
    description:
      "Manage reminders, delayed tasks, and recurring checks. Add jobs for user-requested future work even without naming cron; ask for a missing time or interval. Do not schedule work due now or unrequested follow-ups.",
    promptSnippet:
      "Use cron for user-requested future or recurring work; do not schedule work due now.",
    parameters: cronToolSchema,
    outputSchema: cronToolOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const hub = getHub(ctx);
      const ownerId = resolveCreatedBy ? resolveCreatedBy(ctx) : ctx.sessionManager.getSessionId();
      const visibleJobs = async () =>
        (await hub.refresh()).filter((job) => isJobVisibleToSession(job, ownerId));
      const details: CronToolDetails = { action: params.action, jobs: [] };
      const now = Date.now();

      try {
        if (
          params.action !== "add" &&
          (params.ephemeral !== undefined || params.runImmediately !== undefined)
        )
          throw new Error("ephemeral and runImmediately are creation options.");
        switch (params.action) {
          case "add": {
            if (!params.schedule) throw new Error("`schedule` is required for add.");
            if (!params.prompt) throw new Error("`prompt` is required for add.");
            if (isInsideScheduledRun(ctx)) {
              // A fired prompt must not schedule more work; without this guard a
              // job can chain into runaway growth.
              throw new Error(
                "Refusing to schedule a job from inside a fired prompt. Mention the schedule to the user instead.",
              );
            }
            const schedule = parseSchedule(params.schedule, now);
            const expiresAt = parseExpiresAtParam(params.expiresAt, now, "add") ?? undefined;
            const maxRuns = validateMaxRuns(params.maxRuns, "add") ?? undefined;
            if (params.intervalAnchor && schedule.kind !== "interval")
              throw new Error("intervalAnchor requires an interval.");
            if (params.runImmediately && (schedule.kind === "once" || schedule.kind === "relative"))
              throw new Error("runImmediately requires a repeating schedule.");
            if (expiresAt !== undefined && !params.runImmediately) {
              const firstRun = nextRun(schedule, now, params.intervalAnchor);
              if (firstRun > expiresAt) {
                throw new Error(
                  `Job would never fire before \`expiresAt\` (${formatLocalStamp(expiresAt)}).`,
                );
              }
            }
            const jobs = await visibleJobs();
            const name =
              params.name ?? deriveJobName(params.prompt, new Set(jobs.map((job) => job.name)));
            if (jobs.some((job) => job.name === name)) {
              throw new Error(
                `A job named "${name}" already exists. Pick another name or remove it first.`,
              );
            }
            const gate = buildGateFromAdd(params);
            const job = await hub.add({
              name,
              description: params.description,
              prompt: params.prompt,
              schedule,
              createdBy: ownerId,
              ephemeral: params.ephemeral,
              whenBusy: params.whenBusy,
              intervalAnchor: params.intervalAnchor,
              runImmediately: params.runImmediately,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
              ...(maxRuns !== undefined ? { maxRuns } : {}),
              ...(gate ? { gate } : {}),
            });
            details.jobs = [job];
            details.jobId = job.id;
            details.jobName = job.name;
            const limitLines = [
              ...(job.maxRuns !== undefined ? [`Max runs: ${job.maxRuns}\n`] : []),
              ...(job.expiresAt !== undefined
                ? [
                    `Expires: ${formatLocalStamp(job.expiresAt)} (${formatUntil(job.expiresAt, now)})\n`,
                  ]
                : []),
              ...(job.gate ? [`Gate: [${resolveGateWhen(job.gate)}] ${job.gate.cmd}\n`] : []),
            ].join("");
            return cronToolResult(
              details,
              `Created cron job "${job.name}" (${job.id})\n` +
                `Schedule: ${describeSchedule(job.schedule)}\n` +
                `Next run: ${job.nextRun !== undefined ? new Date(job.nextRun).toLocaleString() : "none"}\n` +
                limitLines +
                `Prompt: ${job.prompt}`,
            );
          }

          case "list": {
            const jobs = await visibleJobs();
            details.jobs = jobs;
            if (jobs.length === 0) {
              return cronToolResult(details, "No cron jobs configured.");
            }
            const lines = [`Cron jobs (${jobs.length}):`, ""];
            for (const job of jobs) {
              lines.push(summarizeJob(job, now));
              if (job.gate) {
                lines.push(`  gate: [${resolveGateWhen(job.gate)}] ${job.gate.cmd}`);
              }
              if (job.lastError) {
                lines.push(`  error: ${job.lastError.replace(/[\r\n]+/g, " ").slice(0, 160)}`);
              }
              lines.push(`  prompt: ${job.prompt.replace(/[\r\n]+/g, " ").slice(0, 120)}`);
            }
            return cronToolResult(details, lines.join("\n"));
          }

          case "update": {
            if (!params.jobId) throw new Error("`jobId` is required for update.");
            const jobs = await visibleJobs();
            const job = findJob(jobs, params.jobId);
            if (!job) throw new Error(`No cron job matching "${params.jobId}".`);
            const patch: CronJobPatch = {};
            if (params.whenBusy) patch.whenBusy = params.whenBusy;
            if (params.intervalAnchor) patch.intervalAnchor = params.intervalAnchor;
            if (params.name !== undefined) patch.name = params.name;
            if (params.description !== undefined) patch.description = params.description;
            if (params.prompt !== undefined) patch.prompt = params.prompt;
            if (params.enabled !== undefined) patch.enabled = params.enabled;
            if (params.schedule !== undefined) patch.schedule = parseSchedule(params.schedule, now);
            const nextExpiresAt = parseExpiresAtParam(params.expiresAt, now, "update");
            if (nextExpiresAt !== undefined) patch.expiresAt = nextExpiresAt;
            const nextMaxRuns = validateMaxRuns(params.maxRuns, "update", job.runCount);
            if (nextMaxRuns !== undefined) patch.maxRuns = nextMaxRuns;

            const effectiveEnabled = patch.enabled ?? job.enabled;
            const effectiveSchedule = patch.schedule ?? job.schedule;
            if (params.intervalAnchor && effectiveSchedule.kind !== "interval")
              throw new Error("intervalAnchor requires an interval.");
            const effectiveExpiresAt =
              patch.expiresAt === null ? undefined : (patch.expiresAt ?? job.expiresAt);
            const effectiveMaxRuns =
              patch.maxRuns === null ? undefined : (patch.maxRuns ?? job.maxRuns);
            if (effectiveEnabled && effectiveExpiresAt !== undefined) {
              const keepPlan =
                patch.schedule === undefined &&
                patch.enabled === undefined &&
                patch.intervalAnchor === undefined &&
                (job.ephemeral || (patch.expiresAt === undefined && patch.maxRuns === undefined));
              const firstRun =
                keepPlan && job.nextRun !== undefined
                  ? job.nextRun
                  : nextRun(effectiveSchedule, now, params.intervalAnchor ?? job.intervalAnchor);
              if (firstRun > effectiveExpiresAt) {
                throw new Error(
                  `Job would never fire before \`expiresAt\` (${formatLocalStamp(effectiveExpiresAt)}).`,
                );
              }
            }
            if (
              effectiveEnabled &&
              effectiveMaxRuns !== undefined &&
              job.runCount >= effectiveMaxRuns
            ) {
              throw new Error(
                `\`maxRuns\` (${effectiveMaxRuns}) must be greater than current runCount (${job.runCount}).`,
              );
            }
            const touchesGate =
              params.gateCmd !== undefined ||
              params.gateWhen !== undefined ||
              params.gateTimeoutMs !== undefined ||
              params.gateInjectOutput !== undefined;
            if (touchesGate) {
              if (params.gateCmd !== undefined && params.gateCmd.trim() === "") {
                patch.gate = null;
                patch.lastGateHash = null;
              } else {
                const baseGate = job.gate;
                const cmd = params.gateCmd !== undefined ? params.gateCmd.trim() : baseGate?.cmd;
                if (!cmd) throw new Error("`gateCmd` is required to add a gate to this job.");
                const timeoutMs = validateGateTimeout(params.gateTimeoutMs);
                const nextGate: JobGate = {
                  ...baseGate,
                  cmd,
                  ...(params.gateWhen !== undefined ? { when: params.gateWhen } : {}),
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ...(params.gateInjectOutput !== undefined
                    ? { injectOutput: params.gateInjectOutput }
                    : {}),
                };
                patch.gate = nextGate;
                // Reset baseline hash whenever the probe command or mode changes.
                if (params.gateCmd !== undefined || params.gateWhen !== undefined) {
                  patch.lastGateHash = null;
                }
              }
            }
            const updated = await hub.update(job.id, patch);
            details.jobs = [updated];
            details.jobId = updated.id;
            details.jobName = updated.name;
            return cronToolResult(
              details,
              `Updated cron job "${updated.name}" (${updated.id})\n${summarizeJob(updated, now)}`,
            );
          }

          case "remove": {
            if (!params.jobId) throw new Error("`jobId` is required for remove.");
            const jobs = await visibleJobs();
            const job = findJob(jobs, params.jobId);
            if (!job) throw new Error(`No cron job matching "${params.jobId}".`);
            await hub.remove(job.id);
            details.jobId = job.id;
            details.jobName = job.name;
            return cronToolResult(details, `Removed cron job "${job.name}" (${job.id}).`);
          }

          case "enable":
          case "disable": {
            if (!params.jobId) throw new Error(`\`jobId\` is required for ${params.action}.`);
            const jobs = await visibleJobs();
            const job = findJob(jobs, params.jobId);
            if (!job) throw new Error(`No cron job matching "${params.jobId}".`);
            const updated = await hub.update(job.id, { enabled: params.action === "enable" });
            details.jobs = [updated];
            details.jobId = updated.id;
            details.jobName = updated.name;
            return cronToolResult(
              details,
              `${updated.enabled ? "Enabled" : "Paused"} cron job "${updated.name}" (${updated.id}).`,
            );
          }

          case "fire": {
            if (!params.jobId) throw new Error("`jobId` is required for fire.");
            const jobs = await visibleJobs();
            const job = findJob(jobs, params.jobId);
            if (!job) throw new Error(`No cron job matching "${params.jobId}".`);
            const outcome = await hub.fireNow(job.id);
            const after = (await visibleJobs()).find((entry) => entry.id === job.id) ?? job;
            details.jobs = [after];
            details.jobId = job.id;
            details.jobName = job.name;
            details.skipped = outcome === "skipped" || outcome === "gated";
            return cronToolResult(
              details,
              outcome === "done"
                ? `Fired cron job "${job.name}" (${job.id}).`
                : outcome === "gated"
                  ? `Gate condition not met for "${job.name}" (${job.id}); prompt skipped.`
                  : outcome === "error"
                    ? `Gate probe failed for "${job.name}" (${job.id}); prompt not delivered.`
                    : `Cron job "${job.name}" (${job.id}) was already running or is disabled; nothing fired.`,
            );
          }

          case "cleanup": {
            const jobs = await visibleJobs();
            // Cleanup drops jobs the hub already stopped (a finished one-shot, or
            // an exhausted schedule). A job the user paused on purpose is removed
            // here too; the view asks for confirmation before calling this.
            const disabled = jobs.filter((job) => !job.enabled && !job.loopId);
            for (const job of disabled) await hub.remove(job.id);
            details.jobs = disabled;
            return cronToolResult(
              details,
              disabled.length === 0
                ? "No paused jobs to clean up."
                : `Removed ${disabled.length} paused job(s).\n${disabled
                    .map((job) => `  ${job.id}  ${job.name}`)
                    .join("\n")}`,
            );
          }

          default: {
            const exhaustive: never = params.action;
            throw new Error(`Unknown action: ${String(exhaustive)}`);
          }
        }
      } catch (error) {
        const message =
          error instanceof CronParseError || error instanceof Error ? error.message : String(error);
        details.error = message;
        return cronToolResult(details, `Error: ${message}`);
      }
    },

    renderCall(args, theme: Theme) {
      const target = args.jobId ? ` ${args.jobId}` : "";
      const name = args.name ? ` "${args.name}"` : "";
      const text = new Text(
        theme.fg("accent", `cron ${args.action}`) + theme.fg("text", `${target}${name}`),
        0,
        0,
      );
      return {
        render: (width: number) => text.render(width),
        invalidate: () => text.invalidate(),
        renderTsp: (): TspNode => ({
          id: "call",
          k: "row",
          p: { gap: "sm", align: "center" },
          c: [
            { id: "ic", k: "icon", p: { name: "clock", tone: "accent" } },
            { id: "act", k: "badge", p: { text: `cron ${args.action}`, tone: "accent" } },
            ...(args.name || args.jobId
              ? [
                  {
                    id: "target",
                    k: "text",
                    p: {
                      spans: [{ t: args.name ?? args.jobId ?? "", s: "strong" }],
                      truncate: "end",
                    },
                  } satisfies TspNode,
                ]
              : []),
            ...(args.schedule
              ? [
                  {
                    id: "sched",
                    k: "badge",
                    p: { text: args.schedule, tone: "neutral" },
                  } satisfies TspNode,
                ]
              : []),
            ...(args.maxRuns !== undefined
              ? [
                  {
                    id: "maxRuns",
                    k: "badge",
                    p: { text: `max:${args.maxRuns}`, tone: "neutral" },
                  } satisfies TspNode,
                ]
              : []),
            ...(args.expiresAt
              ? [
                  {
                    id: "expiresAt",
                    k: "badge",
                    p: { text: `exp:${args.expiresAt}`, tone: "neutral" },
                  } satisfies TspNode,
                ]
              : []),
            ...(args.gateCmd
              ? [
                  {
                    id: "gate",
                    k: "badge",
                    p: { text: `gate:${args.gateWhen ?? "exit_zero"}`, tone: "info" },
                  } satisfies TspNode,
                ]
              : []),
          ],
        }),
      };
    },

    renderResult(result, _options, theme: Theme) {
      const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      const fallback = result.details?.error
        ? new Text(theme.fg("error", text), 0, 0)
        : new Text(text, 0, 0);
      return {
        render: (width: number) => fallback.render(width),
        invalidate: () => fallback.invalidate(),
        renderTsp: (): TspNode => {
          const details = result.details;
          if (details?.error) {
            return {
              id: "err",
              k: "card",
              p: { tone: "error", icon: "warn", head: "Cron action failed" },
              c: [{ id: "err.t", k: "text", p: { text: details.error, wrap: "word" } }],
            };
          }
          if (details?.jobs && details.jobs.length > 0 && details.action === "list") {
            const now = Date.now();
            return {
              id: "jobs",
              k: "table",
              p: {
                cols: [
                  { id: "state", head: "State", priority: 3 },
                  { id: "name", head: "Job", grow: 1, truncate: "end", priority: 5 },
                  { id: "schedule", head: "Schedule", mono: true, priority: 3 },
                  { id: "next", head: "Next", align: "end", mono: true, priority: 4 },
                  { id: "runs", head: "Runs", align: "end", mono: true, priority: 2 },
                ],
                rows: details.jobs.map((job) => ({
                  id: job.id,
                  cells: {
                    state: {
                      badge: {
                        text: job.claim ? "running" : job.enabled ? "active" : "paused",
                        tone: job.claim ? "warning" : job.enabled ? "success" : "neutral",
                      },
                    },
                    name: job.name,
                    schedule: describeSchedule(job.schedule),
                    next:
                      job.claim !== undefined
                        ? "running"
                        : !job.enabled
                          ? "paused"
                          : job.nextRun !== undefined
                            ? formatUntil(job.nextRun, now)
                            : "—",
                    runs:
                      job.maxRuns !== undefined
                        ? `${job.runCount}/${job.maxRuns}`
                        : String(job.runCount),
                  },
                })),
              },
            };
          }
          if (details?.jobs?.length === 1 && details.action !== "cleanup") {
            const job = details.jobs[0]!;
            const now = Date.now();
            return {
              id: "job",
              k: "kv",
              p: {
                items: [
                  { k: "Job", v: [{ t: `${job.name} (${job.id})`, s: "strong" }] },
                  { k: "Schedule", v: [{ t: describeSchedule(job.schedule), s: "code" }] },
                  {
                    k: "State",
                    v: details.skipped
                      ? [{ t: "skipped (already running or paused)", s: "warning" }]
                      : job.enabled
                        ? [{ t: "active", s: "success" }]
                        : [{ t: "paused", s: "muted" }],
                  },
                  ...(job.maxRuns !== undefined
                    ? [{ k: "Runs", v: `${job.runCount}/${job.maxRuns}` }]
                    : []),
                  ...(job.expiresAt !== undefined
                    ? [
                        {
                          k: "Expires",
                          v: `${formatLocalStamp(job.expiresAt)} (${job.expiresAt > now ? formatUntil(job.expiresAt, now) : "expired"})`,
                        },
                      ]
                    : []),
                  ...(job.lastError
                    ? [{ k: "Last error", v: [{ t: job.lastError, s: "error" }] }]
                    : []),
                  { k: "Prompt", v: job.prompt },
                ],
              },
            };
          }
          return {
            id: "summary",
            k: "text",
            p: { text, wrap: "word" },
          };
        },
      };
    },
  };
}
