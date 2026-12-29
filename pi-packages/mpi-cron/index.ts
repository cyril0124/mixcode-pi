import type {
  EntryRenderer,
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI } from "@earendil-works/pi-tui";
import { CronManagementView } from "./cron-management-view.js";
import {
  CRON_WIDGET_ID,
  CronWidgetComponent,
  nextWidgetRefreshMs,
  type TspNode,
} from "./cron-widget.js";
import { type CronHub, getCronHub, isJobVisibleToSession } from "./hub.js";
import { registerLoopCommand } from "./loop-command.js";
import { generateName, MIN_INTERVAL_MS } from "./loop-helpers.js";
import { CronStore } from "./storage.js";
import { createCronTool, findJob, SCHEDULED_PROMPT_TYPE } from "./tool.js";
import type { CronInstance, CronJob } from "./types.js";

/**
 * pi-subagents names a child session `<type>#<8 chars of the agent id>`. A name
 * matching this shape marks a subagent session: it may create and read jobs, but
 * it owns no timers and no widget, which belong to the parent session.
 */
const SUBAGENT_SESSION_NAME = /^[^#\s]+#[0-9A-Za-z]{8}$/;

/** Marker payload for a fired or finished job. */
interface ScheduledPromptData {
  job?: string;
  name?: string;
  state?: "fired" | "ok" | "error";
  text?: string;
  /** Body field used by entries recorded before `text` existed. */
  prompt?: string;
}

function isSubagentSession(ctx: ExtensionContext): boolean {
  const name = ctx.sessionManager.getSessionName();
  return name !== undefined && SUBAGENT_SESSION_NAME.test(name);
}

/**
 * Render a `scheduled_prompt` entry: job name, state, and the run output.
 */
const scheduledPromptRenderer: EntryRenderer<ScheduledPromptData> = (entry, _options, theme) => {
  const data = entry.data ?? {};
  const container = new Container();
  const state = data.state === "error" ? "failed" : data.state === "ok" ? "finished" : "fired";
  const tone = data.state === "error" ? "error" : "accent";
  container.addChild(
    new Text(
      `${theme.fg(tone, "cron")} ${theme.fg("text", data.name ?? data.job ?? "scheduled job")} ${theme.fg("dim", state)}`,
      0,
      0,
    ),
  );
  const body = data.text ?? data.prompt;
  const bodyOneLine = body ? body.replace(/[\r\n]+/g, " ").trim() : "";
  if (bodyOneLine) {
    container.addChild(new Text(theme.fg("dim", bodyOneLine), 2, 0));
  }
  return {
    render: (width: number) => container.render(width),
    invalidate: () => container.invalidate(),
    renderTsp: (): TspNode => {
      const badgeTone =
        data.state === "error" ? "error" : data.state === "ok" ? "success" : "accent";
      return {
        id: "entry",
        k: "col",
        p: { gap: "xs" },
        c: [
          {
            id: "head",
            k: "row",
            p: { gap: "sm", align: "center" },
            c: [
              { id: "ic", k: "icon", p: { name: "clock", tone: badgeTone } },
              {
                id: "name",
                k: "text",
                p: {
                  spans: [{ t: data.name ?? data.job ?? "scheduled job", s: "strong" }],
                  truncate: "end",
                },
              },
              { id: "state", k: "badge", p: { text: state, tone: badgeTone } },
            ],
          },
          ...(bodyOneLine
            ? [
                {
                  id: "body",
                  k: "text",
                  p: { spans: [{ t: bodyOneLine, s: "muted" }], wrap: "word" },
                } satisfies TspNode,
              ]
            : []),
        ],
      };
    },
  };
};

class TabJobs {
  private ids = new Map<string, string>();
  private readonly defaultNames = new WeakMap<CronJob, string>();
  private snapshot?: CronJob[];

  constructor(
    private readonly hub: CronHub,
    private readonly ownerId?: string,
  ) {}

  invalidate() {
    this.snapshot = undefined;
  }

  get = (): CronJob[] => {
    if (this.snapshot) return this.snapshot;
    const jobs = this.hub.cachedJobs().filter((job) => isJobVisibleToSession(job, this.ownerId));
    const used = new Set<string>();
    const ids = new Map<string, string>();
    for (const job of jobs) {
      if (job.loopId) used.add(job.loopId);
    }
    for (const job of jobs) {
      const previous = this.ids.get(job.id);
      if (previous && !used.has(previous)) {
        ids.set(job.id, previous);
        used.add(previous);
      }
    }
    let next = 1;
    this.snapshot = jobs.map((job) => {
      if (job.loopId) {
        if (!this.defaultNames.has(job)) this.defaultNames.set(job, generateName(job.prompt));
        return {
          ...job,
          displayId: job.loopId,
          displayName:
            job.name === this.defaultNames.get(job)
              ? job.prompt.replace(/[\r\n]+/g, " ")
              : undefined,
          cleanupEligible: false,
          minIntervalMs: MIN_INTERVAL_MS,
        };
      }
      if (!ids.has(job.id)) {
        while (used.has(String(next))) next++;
        ids.set(job.id, String(next++));
      }
      return { ...job, displayId: ids.get(job.id) };
    });
    this.ids = ids;
    return this.snapshot;
  };
}

/** One tab's owned state. Per-tab, because this module instance is shared. */
interface TabState {
  hub: CronHub;
  instance: CronInstance;
  context: ExtensionContext;
  /** Latest job snapshot, so a repaint needs no await. */
  jobs: TabJobs;
  timer?: ReturnType<typeof setTimeout>;
  mountedWidget?: CronWidgetComponent;
  mountedTui?: TUI;
  overlayOpen?: boolean;
  activeView?: CronManagementView;
  onSelectJob: (jobId: string | undefined) => void;
}

/** Per-session transcript writer for run markers. */
interface MarkerWriter {
  append: (data: ScheduledPromptData) => void;
  /** False for subagent sessions, which never receive a run. */
  interactive: boolean;
}

const MARKER_KEY = Symbol.for("mpi-cron.markers");

/**
 * Process-wide map of session id to transcript writer. Pi calls the extension
 * factory once per session, so a factory-local map holds one tab only; a run
 * delivered into another tab would have its marker written into this one. The
 * hub uses the same `globalThis` symbol key for the same reason.
 */
function markerWriters(): Map<string, MarkerWriter> {
  const registry = globalThis as unknown as Record<symbol, unknown>;
  const existing = registry[MARKER_KEY];
  if (existing instanceof Map) return existing as Map<string, MarkerWriter>;
  const created = new Map<string, MarkerWriter>();
  registry[MARKER_KEY] = created;
  return created;
}

export default function mpiCron(pi: ExtensionAPI) {
  const tabs = new Map<string, TabState>();
  let currentSessionId: string | undefined;
  let currentCwd: string | undefined;

  const ensureHub = (cwd: string): CronHub =>
    getCronHub({
      store: new CronStore({ cwd }),
      onRunFinished: ({ job, status, detail, sessionId }) => {
        // Gate-skipped ticks stay silent so polling jobs do not flood the transcript.
        if (status === "skipped") return;
        // The marker belongs in the session that received the prompt, so it sits
        // next to what it reports on. When that session has exited, the first
        // interactive tab takes it instead.
        const writers = markerWriters();
        const target =
          (sessionId !== undefined ? writers.get(sessionId) : undefined) ??
          [...writers.values()].find((writer) => writer.interactive);
        target?.append({
          job: job.id,
          name: job.name,
          state: status,
          text: detail.trim() ? detail.trim().slice(0, 400) : "(no output)",
        });
      },
    });

  const teardownSession = (sessionId: string): void => {
    const tab = tabs.get(sessionId);
    if (tab) {
      tab.overlayOpen = false;
      tab.activeView?.dispose();
      tab.activeView = undefined;
    }
    stopWidget(tab);
    tabs.delete(sessionId);
    markerWriters().delete(sessionId);
    // A subagent never registered, and unregister is a no-op for unknown ids.
    tab?.hub.unregister(sessionId);
    if (currentSessionId === sessionId) currentSessionId = undefined;
  };

  const openCronManagement = async (
    ctx: ExtensionContext,
    initialJobId?: string,
  ): Promise<void> => {
    if (ctx.hasUI === false || typeof ctx.ui.custom !== "function") return;
    const cronHub = ensureHub(ctx.cwd);
    const sessionId = ctx.sessionManager.getSessionId();
    const ownerId = isSubagentSession(ctx) ? undefined : sessionId;
    const tab = tabs.get(sessionId);
    if (tab) tab.overlayOpen = true;
    let view: CronManagementView | undefined;
    try {
      const jobs = tab?.jobs ?? new TabJobs(cronHub, ownerId);
      await cronHub.refresh();
      jobs.invalidate();
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) => {
          view = new CronManagementView(
            theme,
            () => tui.requestRender(),
            () => {
              // Clear synchronously so a click right after close is not dropped before the promise settles.
              if (tab) {
                tab.overlayOpen = false;
                if (tab.activeView === view) tab.activeView = undefined;
              }
              done(undefined);
            },
            () => Math.floor(tui.terminal.rows * 0.8),
            {
              getJobs: jobs.get,
              add: async (input) => {
                const job = await cronHub.add({ ...input, createdBy: ownerId });
                jobs.invalidate();
                return job;
              },
              update: async (id, patch) => {
                const job = await cronHub.update(id, patch);
                jobs.invalidate();
                return job;
              },
              setEnabled: async (id, enabled) => {
                await cronHub.update(id, { enabled });
              },
              fireNow: async (id) => {
                await cronHub.fireNow(id);
              },
              remove: async (id) => {
                await cronHub.remove(id);
              },
              cleanup: async () => {
                const jobs = (await cronHub.refresh()).filter((job) =>
                  isJobVisibleToSession(job, ownerId),
                );
                const paused = jobs.filter((job) => !job.enabled && !job.loopId);
                for (const job of paused) await cronHub.remove(job.id);
                return paused.length;
              },
            },
            initialJobId,
          );
          if (tab) tab.activeView = view;
          return view;
        },
        {
          overlay: true,
          overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%", margin: 1 },
        },
      );
      // The overlay mutated the store; republish a fresh snapshot for the widget.
      await refreshTabs(cronHub);
    } finally {
      view?.dispose();
      if (tab) {
        if (tab.activeView === view) tab.activeView = undefined;
        tab.overlayOpen = false;
      }
    }
  };

  pi.registerTool(
    createCronTool(
      (ctx) => ensureHub(ctx.cwd || currentCwd || process.cwd()),
      // A subagent session hosts no widget, so its jobs stay unowned and show in
      // the interactive tabs instead of disappearing from every widget.
      (ctx) => (isSubagentSession(ctx) ? undefined : ctx.sessionManager.getSessionId()),
    ),
  );

  registerLoopCommand(
    pi,
    (ctx) => tabs.get(ctx.sessionManager.getSessionId())?.hub ?? ensureHub(ctx.cwd),
    () => {
      const tab = currentSessionId ? tabs.get(currentSessionId) : undefined;
      return tab?.hub.loopsFor(tab.instance.sessionId) ?? [];
    },
    (ctx) => openCronManagement(ctx),
  );

  pi.on("agent_settled", async (event, ctx) => {
    if (!event.aborted)
      await tabs
        .get(ctx.sessionManager.getSessionId())
        ?.hub.settled(ctx.sessionManager.getSessionId());
  });

  pi.registerCommand("cron", {
    description: "Show and manage scheduled cron jobs. Usage: /cron [stop <id|name>]",
    ...({ argumentHint: "[stop <id|name>]" } as Record<string, unknown>),
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trim();
      if (!trimmed) {
        return [
          { label: "stop <id|name>", description: "Remove a job by id or name", value: "stop " },
        ];
      }
      if (trimmed.startsWith("stop")) {
        const activeHub = currentCwd ? ensureHub(currentCwd) : undefined;
        const jobs = (activeHub?.cachedJobs() ?? []).filter((job) =>
          isJobVisibleToSession(job, currentSessionId),
        );
        if (jobs.length === 0) return null;
        return jobs.map((job) => ({
          label: `${job.id} (${job.name})`,
          description: job.prompt.slice(0, 60),
          value: `stop ${job.id}`,
        }));
      }
      return null;
    },
    handler: async (args, ctx) => {
      const cronHub = ensureHub(ctx.cwd);
      const sessionId = ctx.sessionManager.getSessionId();
      const ownerId = isSubagentSession(ctx) ? undefined : sessionId;
      const trimmed = args.trim();

      // ── stop subcommand ──────────────────────────────────────────────────
      if (trimmed.startsWith("stop")) {
        const idOrName = trimmed.slice(4).trim();
        if (!idOrName) {
          ctx.ui.notify("Error: Usage: /cron stop <id|name>", "warning");
          return;
        }
        const jobs = (await cronHub.refresh()).filter((job) => isJobVisibleToSession(job, ownerId));
        const job = findJob(jobs, idOrName);
        if (!job) {
          ctx.ui.notify(
            `Error: No job found: "${idOrName}". Use /cron to see this tab's jobs.`,
            "warning",
          );
          return;
        }
        await cronHub.remove(job.id);
        await refreshTabs(cronHub);
        ctx.ui.notify(`Job "${job.name}" (${job.id}) removed.`, "info");
        return;
      }

      await openCronManagement(ctx);
    },
  });

  /** Re-read the store and repaint this factory's tab widget. */
  const refreshTabs = async (cronHub: CronHub): Promise<void> => {
    if (tabs.size === 0) return;
    await cronHub.refresh();
    for (const tab of tabs.values()) {
      if (tab.hub !== cronHub) continue;
      tab.jobs.invalidate();
      if (!tab.instance.isSubagent) renderWidget(tab);
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (currentSessionId !== undefined && currentSessionId !== sessionId) {
      teardownSession(currentSessionId);
    }
    const cronHub = ensureHub(ctx.cwd);
    currentSessionId = sessionId;
    currentCwd = ctx.cwd;
    const subagent = isSubagentSession(ctx);
    const tab: TabState = {
      hub: cronHub,
      context: ctx,
      jobs: new TabJobs(cronHub, subagent ? undefined : sessionId),
      onSelectJob: (jobId) => {
        if (tab.overlayOpen) return;
        void openCronManagement(ctx, jobId).catch(() => {});
      },
      instance: {
        sessionId,
        sessionFile: ctx.sessionManager.getSessionFile(),
        parentSession: ctx.sessionManager.getHeader()?.parentSession,
        sessionName: ctx.sessionManager.getSessionName(),
        isSubagent: subagent,
        cwd: ctx.cwd,
        isIdle: () => ctx.isIdle(),
        deliver: (prompt) => deliverIntoSession(pi, ctx, prompt),
        notify: (message) => ctx.ui.notify(message, "info"),
        refresh: (inPlace) => {
          tab.jobs.invalidate();
          if (inPlace && tab.mountedTui?.requestRender && tab.timer) {
            tab.mountedTui.requestRender();
            tab.activeView?.refreshExternal();
            return;
          }
          renderWidget(tab);
          tab.activeView?.refreshExternal();
        },
      },
    };
    tabs.set(sessionId, tab);
    markerWriters().set(sessionId, {
      append: (data) => {
        try {
          pi.appendEntry<ScheduledPromptData>(SCHEDULED_PROMPT_TYPE, data);
        } catch {
          // A context that went stale mid-run cannot take the marker; the store
          // already holds the outcome, so swallowing this is safe.
        }
      },
      interactive: !subagent,
    });

    if (subagent) return;
    await cronHub.refresh();
    cronHub.register(tab.instance);
    renderWidget(tab);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    teardownSession(ctx.sessionManager.getSessionId());
  });

  pi.registerEntryRenderer(SCHEDULED_PROMPT_TYPE, scheduledPromptRenderer);
}

/**
 * Inject a fired prompt. `expandPromptTemplates` matches typed input, so a job
 * may hold `/command`, `$skill`, or a prompt template; a busy agent receives the
 * prompt as a follow-up rather than losing it.
 */
function deliverIntoSession(pi: ExtensionAPI, ctx: ExtensionContext, prompt: string): boolean {
  try {
    if (ctx.isIdle()) pi.sendUserMessage(prompt, { expandPromptTemplates: true });
    else pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: true });
    return true;
  } catch {
    // A replaced session throws here; the caller drops the instance and plans the
    // next run instead of reporting a delivery it did not make.
    return false;
  }
}

/** Register or refresh this tab's widget from its current job snapshot. */
function renderWidget(tab: TabState): void {
  const { context } = tab;
  // Show the jobs this tab created, so the widget does not appear in unrelated
  // tabs. A job with no createdBy (stored before the field existed, or created by
  // a subagent session, which hosts no widget) is shown in every tab.
  const visibleJobs = tab.jobs.get;
  const jobs = visibleJobs();
  try {
    if (jobs.length === 0) {
      resetWidgetMount(tab);
      context.ui.setWidget(CRON_WIDGET_ID, undefined);
      stopWidget(tab);
      return;
    }
    const canRepaintInPlace = Boolean(
      tab.mountedWidget && typeof tab.mountedTui?.requestRender === "function",
    );
    if (canRepaintInPlace) {
      tab.mountedTui!.requestRender();
    } else {
      context.ui.setWidget(
        CRON_WIDGET_ID,
        (tui: TUI, theme: Theme) => {
          const component = new CronWidgetComponent(visibleJobs, theme, tab.onSelectJob, () => {
            if (tab.mountedWidget !== component) return;
            resetWidgetMount(tab);
          });
          tab.mountedWidget = component;
          tab.mountedTui = tui;
          return component;
        },
        { placement: "belowEditor" },
      );
    }
    // Reschedule dynamically so sub-hour countdowns advance every second even
    // when the host has no other animations ticking (such as Tern TSP).
    stopWidget(tab);
    const delayMs = nextWidgetRefreshMs(jobs, Date.now());
    if (delayMs !== null) {
      tab.timer = setTimeout(() => {
        tab.timer = undefined;
        try {
          renderWidget(tab);
        } catch {
          stopWidget(tab);
        }
      }, delayMs);
      tab.timer.unref?.();
    }
  } catch {
    // A replaced session leaves a stale context behind; stop repainting and let
    // the next session_start register a fresh widget.
    resetWidgetMount(tab);
    stopWidget(tab);
  }
}

function resetWidgetMount(tab: TabState): void {
  tab.mountedWidget = undefined;
  tab.mountedTui = undefined;
}

function stopWidget(tab: TabState | undefined): void {
  if (!tab?.timer) return;
  clearTimeout(tab.timer);
  tab.timer = undefined;
}
