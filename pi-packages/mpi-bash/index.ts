/**
 * mpi-bash - bash execution policy for MixCode.
 *
 * Assembles the pieces: `exec.ts` runs commands, `widget.ts` shows the ones
 * still running, `bash-logs.ts` reads their logs back.
 */

import {
  createBashToolDefinition,
  type ExtensionContext,
  type ExtensionFactory,
  getAgentDir,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { BashLogs } from "./bash-logs.js";
import {
  createDetachingBashOperations,
  formatBashExecutionPolicy,
  formatCompletionNotice,
  formatRunningJobs,
  pruneOldLogs,
  resolveForegroundSeconds,
  resolveIdleTimeoutSeconds,
  stopBashJob,
  xmlElement,
} from "./exec.js";
import {
  formatStallNotice,
  resolveStallSeconds,
  StallMonitor,
  stallCheckIntervalMs,
} from "./heartbeat.js";
import { openInExternalEditor, type SuspendableTui } from "./log-view.js";
import { compactBashCallRowEnabled } from "./tool-display-config.js";
import {
  BackgroundStatus,
  type DetachedExitDetails,
  hasEnded,
  readLogForView,
  renderCompletionMessage,
  renderCompletionMessageTsp,
  renderStallMessage,
  renderStallMessageTsp,
  type StallDetails,
  type StallMessageDetails,
} from "./widget.js";

/** Custom message type carrying a detached command's exit code. */
export const BASH_DETACHED_EXIT_CUSTOM_TYPE = "bash-detached-exit";

/** Custom message type warning that a background command has gone silent. */
export const BASH_STALL_CUSTOM_TYPE = "bash-detached-stall";

/**
 * Bash parameters are Pi's own plus a required `description`, which the compact call row in
 * `mpi-tool-display` shows as the call's label. The argument documents the capital-letter convention
 * the rows rely on. Pi's property definitions are copied so upstream types and per-argument docs
 * stay authoritative.
 *
 * Applied only while that package renders the compact row: with the row off, the tool keeps Pi's own
 * schema. A session registers the tool once, so a change applies from the next session.
 */
function withRequiredDescription<T extends ToolDefinition<any, any, any>>(definition: T): T {
  const parameters = definition.parameters as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return {
    ...definition,
    parameters: {
      ...parameters,
      properties: {
        ...parameters.properties,
        description: {
          type: "string",
          description:
            "One-line statement of what this command does, starting with a capital letter and shown as the call's label in the transcript.",
        },
      },
      required: [...(parameters.required ?? []), "description"],
    },
    // Pi validates calls against this schema object, and no caller inside this package reads the
    // static parameter type, so widening it past T's own shape is sound here.
  } as unknown as T;
}

const bashExtension: ExtensionFactory = (pi) => {
  let jobsOverlayOpen = false;
  let detachEnabled = true;
  let idleTimeoutSeconds = 0;
  const openBashJobs = async (ctx: ExtensionContext, initialSelectedId?: number): Promise<void> => {
    const runs = backgroundStatus.list();
    if (runs.length === 0) return;
    if (ctx.hasUI === false || typeof ctx.ui.custom !== "function") return;
    const requested =
      initialSelectedId === undefined
        ? undefined
        : runs.find((run) => run.id === initialSelectedId);
    const initialRun = requested ?? runs[0]!;
    jobsOverlayOpen = true;
    try {
      let initialText = "";
      try {
        initialText = await readLogForView(initialRun.logPath);
      } catch (error) {
        initialText = `Cannot read ${initialRun.logPath}: ${(error as Error).message}`;
      }
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) =>
          new BashLogs({
            theme,
            list: () => backgroundStatus.list(),
            requestRender: () => tui.requestRender(),
            done: () => {
              // Clear synchronously so a click right after close is not dropped before the promise settles.
              jobsOverlayOpen = false;
              done(undefined);
            },
            terminalRows: () => tui.terminal.rows,
            initialSelectedId: initialRun.id,
            initialText,
            openExternal: (logPath) => {
              void openInExternalEditor(tui as unknown as SuspendableTui, logPath).then((error) => {
                if (error) ctx.ui.notify(error, "error");
              });
            },
            kill: (run) => {
              if (hasEnded(run) || !backgroundStatus.running().some((live) => live.id === run.id)) {
                ctx.ui.notify(`Job #${run.id} has already finished.`, "info");
                return;
              }
              stopBashJob(run.id);
              ctx.ui.notify(`Stopping job #${run.id} and its children.`, "info");
            },
          }),
        {
          overlay: true,
          overlayOptions: { anchor: "center", width: "78%", maxHeight: "80%", margin: 1 },
        },
      );
    } finally {
      jobsOverlayOpen = false;
    }
  };

  const backgroundStatus = new BackgroundStatus({
    onSelect: (runId, ctx) => {
      if (jobsOverlayOpen) return;
      void openBashJobs(ctx, runId).catch(() => {});
    },
  });

  const stallMs = resolveStallSeconds() * 1000;
  // One timer per live session, paired with backgroundStatus.bind/dispose. The
  // factory runs again on every services build (/reload, /workdir, each tab
  // restored at boot), so a factory-scoped timer would accumulate.
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  let stallSession:
    | { ctx: ExtensionContext; monitor: StallMonitor; checking: boolean; pending: boolean }
    | undefined;
  const stopStallTimer = () => {
    stallSession = undefined;
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = undefined;
  };
  const checkStalls = async (state: NonNullable<typeof stallSession>) => {
    if (stallSession !== state) return;
    state.pending = true;
    if (state.checking || !state.ctx.isIdle()) return;
    state.checking = true;
    try {
      do {
        state.pending = false;
        const report = await state.monitor.check(backgroundStatus.running());
        if (stallSession !== state) return;
        if (!state.ctx.isIdle()) {
          state.pending = true;
          return;
        }
        if (!report) continue;
        // A child can exit while stat/read awaits. Keep only jobs still owned
        // by this live session, then send synchronously while it is idle.
        const running = new Map(backgroundStatus.running().map((run) => [run.id, run]));
        const jobs = report.jobs.filter((job) => running.has(job.id));
        if (jobs.length === 0) continue;
        const runningPids = [...running.keys()];
        const notices = jobs.map((job) =>
          formatStallNotice({ ...job, logPath: running.get(job.id)!.logPath }),
        );
        pi.sendMessage<StallMessageDetails>(
          {
            customType: BASH_STALL_CUSTOM_TYPE,
            content: [...notices, xmlElement("running_jobs", formatRunningJobs(runningPids))].join(
              "\n\n",
            ),
            display: true,
            details: { jobs, runningPids },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
        report.markDelivered(jobs.map((job) => job.id));
      } while (state.pending && stallSession === state && state.ctx.isIdle());
    } catch (error) {
      // Shutdown can invalidate an in-flight check's context; it has no receiver.
      if (stallSession !== state) return;
      state.ctx.ui.notify(`Error: Bash stall check failed: ${(error as Error).message}`, "error");
    } finally {
      state.checking = false;
    }
  };
  const startStallTimer = (ctx: ExtensionContext) => {
    stopStallTimer();
    if (stallMs <= 0) return;
    const state = { ctx, monitor: new StallMonitor(stallMs), checking: false, pending: false };
    stallSession = state;
    stallTimer = setInterval(() => {
      void checkStalls(state);
    }, stallCheckIntervalMs(stallMs));
    // Unref so a session waiting on nothing else can still exit.
    stallTimer.unref?.();
  };

  // agent_settled fires after queued continuations, retries and compaction;
  // agent_end still belongs to the active run.
  pi.on("agent_settled", () => {
    const state = stallSession;
    if (state?.pending) return checkStalls(state);
  });

  pi.registerMessageRenderer<DetachedExitDetails>(
    BASH_DETACHED_EXIT_CUSTOM_TYPE,
    (message, _options, theme) => {
      const details = message.details;
      if (!details) return undefined;
      return {
        render: (width: number) => renderCompletionMessage(details, theme, width),
        renderTsp: () => renderCompletionMessageTsp(details),
        invalidate: () => {},
      };
    },
  );

  pi.registerMessageRenderer<StallMessageDetails | StallDetails[]>(
    BASH_STALL_CUSTOM_TYPE,
    (message, _options, theme) => {
      const details = message.details;
      if (!details) return undefined;
      // Stored stall messages used a bare job array, without a running snapshot.
      const jobs = Array.isArray(details) ? details : details.jobs;
      const runningPids = Array.isArray(details) ? undefined : details.runningPids;
      return {
        render: (width: number) => renderStallMessage(jobs, theme, width, runningPids),
        renderTsp: () => renderStallMessageTsp(jobs, runningPids),
        invalidate: () => {},
      };
    },
  );

  pi.on("before_agent_start", (event, ctx?: ExtensionContext) => {
    // A named section composes with later hooks and persists in the transcript.
    event.systemPromptOptions.sections["mpi-bash-policy"] = formatBashExecutionPolicy(
      detachEnabled && ctx?.hasUI !== false,
      ctx?.hasUI === false ? idleTimeoutSeconds : 0,
    );
  });

  pi.registerCommand("bash-jobs", {
    description: "Inspect background bash jobs and their logs",
    handler: async (_args, ctx) => {
      if (backgroundStatus.list().length === 0) {
        ctx.ui.notify("No command has been sent to the background in this session.", "info");
        return;
      }
      await openBashJobs(ctx);
    },
  });

  // The bash tool must be rebuilt per session: cwd and shell settings are
  // session-scoped, and pi lets a registered tool override the builtin by name.
  pi.on("session_shutdown", () => {
    jobsOverlayOpen = false;
    detachEnabled = true;
    idleTimeoutSeconds = 0;
    backgroundStatus.dispose();
    stopStallTimer();
  });

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    // Headless sessions (subagents, print/JSON) exit when the turn ends, so detached exit notices cannot wake them.
    const configuredForeground = resolveForegroundSeconds();
    const foregroundSeconds = ctx.hasUI === false ? 0 : configuredForeground;
    const configuredIdleTimeout = resolveIdleTimeoutSeconds();
    idleTimeoutSeconds = ctx.hasUI === false ? configuredIdleTimeout : 0;
    detachEnabled = foregroundSeconds > 0;
    backgroundStatus.bind(ctx);
    if (detachEnabled) startStallTimer(ctx);
    else stopStallTimer();
    void pruneOldLogs();
    const settings = SettingsManager.create(ctx.cwd);
    const definition = createBashToolDefinition(ctx.cwd, {
      commandPrefix: settings.getShellCommandPrefix(),
      shellPath: settings.getShellPath(),
      operations: createDetachingBashOperations({
        shellPath: settings.getShellPath(),
        commandPrefix: settings.getShellCommandPrefix(),
        foregroundSeconds,
        idleTimeoutSeconds,
        onDetached: (start) => backgroundStatus.add(start),
        getRunningPids: () => backgroundStatus.running().map((run) => run.id),
        onDetachedProcessExit: (run) => backgroundStatus.finish(run),
        onDetachedExit: (run) => {
          backgroundStatus.completeLog(run.logPath);
          // Capture once after log flush; both model and UI retain this snapshot.
          const runningPids = backgroundStatus.running().map((live) => live.id);
          try {
            // Starts a turn so the model can act on the exit code.
            pi.sendMessage(
              {
                customType: BASH_DETACHED_EXIT_CUSTOM_TYPE,
                content: formatCompletionNotice(run, runningPids),
                display: true,
                details: {
                  id: run.id,
                  runningPids,
                  command: run.command,
                  exitCode: run.exitCode,
                  timedOut: run.timedOut,
                  tail: run.tail,
                  lineCount: run.lineCount,
                  elapsedMs: run.elapsedMs,
                  logPath: run.logPath,
                  logError: run.logError,
                } satisfies DetachedExitDetails,
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          } catch {
            // The session was replaced or closed while the command ran, so the
            // notice has nowhere to land. The log file keeps the output.
          }
        },
      }),
    });
    // One read per session: the schema cannot change while a session runs, so the requirement
    // follows the display setting as of this session's start.
    pi.registerTool(
      compactBashCallRowEnabled(getAgentDir()) ? withRequiredDescription(definition) : definition,
    );
  });
};

export default bashExtension;
