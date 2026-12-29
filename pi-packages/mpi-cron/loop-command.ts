import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describeSchedule } from "./cron-engine.js";
import type { CronHub } from "./hub.js";
import {
  DEFAULT_INTERVAL,
  formatInterval,
  generateName,
  LoopInputError,
  MAX_AGE_MS,
  MIN_INTERVAL_MS,
  parseArgs,
  parseIntervalToken,
  parseMaxRuns,
} from "./loop-helpers.js";
import { CronStorageError } from "./storage.js";
import type { CronJob, JobSchedule } from "./types.js";

const USAGE_MESSAGE = `Usage: /loop [interval] [--max-runs N] [--] <prompt>

Run a prompt on a recurring interval.

Intervals: Ns, Nm, Nh, Nd (e.g. 5m, 30m, 2h, 1d). Minimum is 10s.
If no interval is specified, defaults to ${DEFAULT_INTERVAL}.
Max runs: positive safe integer, including the immediate first run; omitted means unlimited.
Place --max-runs before the prompt; the interval may appear before or after it.
Use -- to keep the remaining prompt literal.

Commands:
 /loop — open management overlay
 /loop help | --help | -h — show this usage message
 /loop [interval] [--max-runs N] [--] <prompt> — start a new loop
 /loop max-runs <id|name> <N|unlimited> — set total runs
 /loop stop <id|name> — stop a specific loop
 /loop interval <id|name> <interval> — reschedule an existing loop
 /loop prompt <id|name> <prompt> — rewrite an existing loop prompt

Examples:
 /loop 5m /review
 /loop 30m check the deploy
 /loop 1h run the tests
 /loop check the deploy (defaults to ${DEFAULT_INTERVAL})
 /loop check the deploy every 20m
 /loop interval 1 30s
 /loop 2h --max-runs 3 check deploy status
 /loop --max-runs 3 2h check deploy status
 /loop max-runs 1 5
 /loop max-runs 1 unlimited
 /loop prompt 1 check deploy status`;

const suggestions = [
  {
    label: "max-runs <id|name> <N|unlimited>",
    description: "Set total runs",
    value: "max-runs ",
  },
  { label: "stop <id|name>", description: "Stop a running loop", value: "stop " },
  {
    label: "interval <id|name> <interval>",
    description: "Reschedule a running loop",
    value: "interval ",
  },
  {
    label: "prompt <id|name> <prompt>",
    description: "Rewrite a running loop prompt",
    value: "prompt ",
  },
  { label: "30s <prompt>", description: "Run prompt every 30 seconds", value: "30s " },
  { label: "1m <prompt>", description: "Run prompt every 1 minute", value: "1m " },
  { label: "5m <prompt>", description: "Run prompt every 5 minutes", value: "5m " },
  { label: "help", description: "Show /loop usage and examples", value: "help" },
];
const optionsHead = (tokens: string[]): string | null => {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--max-runs") {
      if (!/^\d+$/.test(tokens[index + 1] ?? "")) return null;
      index++;
      continue;
    }
    if (parseIntervalToken(token) === null) return null;
  }
  return tokens.length > 0 ? `${tokens.join(" ")} ` : "";
};

/** Creation-form options, repeated onto the head because pi replaces the whole argument text. */
const creationOptions = (head: string) => [
  ...(!head.includes("--max-runs")
    ? [
        {
          label: "--max-runs <N>",
          description: "Cap the total number of runs",
          value: `${head}--max-runs `,
        },
      ]
    : []),
  {
    label: "--",
    description: "Treat the rest as the literal prompt",
    value: `${head}-- `,
  },
];

function complete(prefix: string, list: () => CronJob[]) {
  const trimmed = prefix.trim();
  if (!trimmed) return suggestions;
  const parts = prefix.trimStart().split(/\s+/);
  const tokens = parts.slice(0, -1);
  const partial = parts.at(-1)!;
  if (!partial || partial.startsWith("-")) {
    const head = optionsHead(tokens);
    if (head !== null) {
      const options = creationOptions(head).filter((option) =>
        option.value.slice(head.length).startsWith(partial),
      );
      if (options.length) return options;
    }
  }
  const [action, target, value, extra] = parts;
  if (target === undefined) {
    const matches = suggestions.filter((item) => item.value.startsWith(trimmed));
    if (matches.length && !matches.some((item) => item.value.trim() === trimmed)) return matches;
  }
  if (action !== "max-runs" && action !== "interval" && action !== "prompt" && action !== "stop")
    return null;
  if (value !== undefined) {
    if (
      action !== "max-runs" ||
      extra !== undefined ||
      !"unlimited".startsWith(value.toLowerCase())
    )
      return null;
    return [
      {
        label: "unlimited",
        description: `No total run limit for ${target}`,
        value: `max-runs ${target} unlimited`,
      },
    ];
  }
  const query = target?.toLowerCase() ?? "";
  const matches = list().filter(
    (job) => job.loopId?.startsWith(query) || job.name.toLowerCase().startsWith(query),
  );
  if (!matches.length) return null;
  return matches.map((job) => {
    let description = `Current: ${job.prompt}`;
    if (action === "max-runs")
      description = `Total: ${job.maxRuns ?? "unlimited"}; executed: ${job.runCount}`;
    if (action === "interval") description = `Current: ${describeSchedule(job.schedule)}`;
    if (action === "stop") description = `Stop "${job.prompt}"`;
    return {
      label: `${job.loopId} (${job.name})`,
      description,
      value: `${action} ${job.loopId}${action === "stop" ? "" : " "}`,
    };
  });
}

function scheduleFor(ctx: ExtensionContext, ms: number, token: string): JobSchedule {
  if (!Number.isFinite(ms)) throw new LoopInputError(`Error: Invalid interval "${token}".`);
  if (ms < MIN_INTERVAL_MS) {
    ctx.ui.notify(
      `Interval "${token}" is below the minimum. Using ${formatInterval(MIN_INTERVAL_MS)} instead.`,
      "warning",
    );
    return {
      kind: "interval",
      intervalMs: MIN_INTERVAL_MS,
      source: formatInterval(MIN_INTERVAL_MS),
    };
  }
  return { kind: "interval", intervalMs: ms, source: token };
}

function manage(hub: CronHub, ctx: ExtensionContext, jobs: CronJob[], args: string) {
  const [, action, target, value = ""] = args.match(/^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/)!;
  if (
    !target ||
    (action === "stop" ? !!value : !value) ||
    (action !== "prompt" && /\s/.test(value))
  )
    throw new LoopInputError(`Error: ${USAGE_MESSAGE}`);
  const job = jobs.find((job) => job.loopId === target) ?? jobs.find((job) => job.name === target);
  if (!job)
    throw new LoopInputError(
      `Error: No loop found with ID or name "${target}". Use /loop to see active loops.`,
    );
  const label = `Loop "${job.name}" (ID: ${job.loopId})`;
  switch (action) {
    case "stop":
      if (!hub.removeTemporary(job.id))
        throw new LoopInputError(`Error: ${label} is no longer active.`);
      ctx.ui.notify(`${label} stopped.`, "info");
      break;
    case "interval": {
      const ms = parseIntervalToken(value);
      if (ms === null)
        throw new LoopInputError(`Invalid interval "${value}". Use Ns/Nm/Nh/Nd (e.g. 30s, 5m).`);
      const schedule = scheduleFor(ctx, ms, value);
      hub.updateTemporary(job.id, { schedule });
      ctx.ui.notify(`${label} rescheduled to ${describeSchedule(schedule)}.`, "info");
      break;
    }
    case "prompt":
      hub.updateTemporary(job.id, { prompt: value });
      ctx.ui.notify(`${label} prompt updated to "${value}".`, "info");
      break;
    case "max-runs": {
      const maxRuns = parseMaxRuns(value, job.runCount);
      const stopped = maxRuns === job.runCount;
      hub.updateTemporary(job.id, { maxRuns });
      ctx.ui.notify(
        `${label} total runs: ${maxRuns ?? "unlimited"}.` +
          (stopped ? " Stopped: total already reached." : ""),
        "info",
      );
      break;
    }
  }
}

export function registerLoopCommand(
  pi: ExtensionAPI,
  getHub: (ctx: ExtensionContext) => CronHub,
  list: () => CronJob[],
  open: (ctx: ExtensionContext) => Promise<void>,
): void {
  pi.registerCommand("loop", {
    description: `Run a prompt on a recurring interval. Usage: /loop [interval] [--max-runs N] <prompt> (default: ${DEFAULT_INTERVAL})`,
    ...({ argumentHint: "[interval] [--max-runs N] [--] <prompt>" } as Record<string, unknown>),
    getArgumentCompletions: (prefix) => complete(prefix, list),
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) return open(ctx);
      if (["help", "--help", "-h"].includes(trimmed)) {
        ctx.ui.notify(USAGE_MESSAGE, "info");
        return;
      }
      try {
        if (/^(?:max-runs|stop|interval|prompt)(?:\s|$)/.test(trimmed))
          return manage(getHub(ctx), ctx, list(), trimmed);
        const parsed = parseArgs(trimmed);
        if (!parsed?.prompt) throw new LoopInputError(`Error: ${USAGE_MESSAGE}`);
        const { prompt, intervalMs, intervalLabel, maxFireCount } = parsed;
        const schedule = scheduleFor(ctx, intervalMs, intervalLabel);
        const job = await getHub(ctx).addLoop({
          createdBy: ctx.sessionManager.getSessionId(),
          name: generateName(prompt),
          prompt,
          schedule,
          maxRuns: maxFireCount ?? undefined,
        });
        pi.events.emit("mpi:prompt-history:record", { text: `/loop ${trimmed}` });
        ctx.ui.notify(
          [
            "Loop scheduled!",
            ` ID: ${job.loopId}`,
            ` Name: ${job.name}`,
            ` Prompt: "${prompt}"`,
            ` Interval: ${describeSchedule(schedule)}`,
            ` Total runs: ${maxFireCount ?? "unlimited"}`,
            " Conflict: defer (toggle in /loop detail with m)",
            ` Auto-expires: after ${formatInterval(MAX_AGE_MS)}`,
            ` Stop with: /loop stop ${job.loopId}`,
          ].join("\n"),
          "info",
        );
      } catch (error) {
        if (!(error instanceof LoopInputError || error instanceof CronStorageError)) throw error;
        ctx.ui.notify(error.message, "warning");
      }
    },
  });
}
