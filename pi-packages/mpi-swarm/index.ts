/**
 * mpi-swarm: Multi-agent shared-board swarm extension integrated with MixCode multi-tab.
 *
 * - On MixCode (`MIXCODE=1`): each worker runs as a native background tab (`S:<name>`)
 *   with its own workdir (`inherit` / `share` worktree / `branch` clone), full TUI & TSP
 *   parity, live status in the tab bar, and zero-cost `waiting` state while idle.
 * - On pure Pi: degrades cleanly to in-process `createAgentSession` workers.
 */

import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BlockedCloseView } from "./blocked-close-view.js";
import { SwarmBoardView } from "./board-view.js";
import {
  CloseBlockedError,
  formatCompactionIdentityAnchor,
  getSwarmHub,
  type SwarmHub,
} from "./hub.js";
import { resolveSwarmRootCwd } from "./store.js";
import {
  buildActorContext,
  createSwarmPostTool,
  createSwarmTool,
  formatSwarmDiffReport,
  formatSwarmPeekReport,
  formatSwarmStatus,
  SWARM_TOOL_NAMES,
} from "./tools.js";
import type { SwarmState } from "./types.js";
import { SWARM_WIDGET_ID, SwarmWidgetComponent } from "./widget.js";

const SWARM_ARGUMENT_HINT =
  "[<goal>|board|status|peek|diff|merge|post|interrupt|kill|close|title|help]";

const SWARM_SUBCOMMAND_COMPLETIONS = [
  { value: "board", label: "board", description: "Open Swarm Board & Roster overlay" },
  { value: "status", label: "status", description: "Show live members, health, and board summary" },
  { value: "peek ", label: "peek <worker>", description: "Inspect a worker's latest tool/reply" },
  {
    value: "diff ",
    label: "diff <worker>",
    description: "Show isolated worker git commits & diff stat",
  },
  {
    value: "merge ",
    label: "merge <worker>",
    description: "Safely merge worker branch into root HEAD",
  },
  { value: "post ", label: "post <message>", description: "Post to shared board (supports @name)" },
  {
    value: "interrupt ",
    label: "interrupt <worker|all>",
    description: "Soft-interrupt a stuck or working worker",
  },
  {
    value: "kill ",
    label: "kill <worker|all> [--force]",
    description: "Kill worker(s) and clean isolated workspaces",
  },
  { value: "close", label: "close [--force]", description: "Kill all workers and close the swarm" },
  { value: "title ", label: "title <name>", description: "Rename the active swarm" },
  { value: "help", label: "help", description: "Show /swarm usage" },
] as const;

const SWARM_HELP = [
  "Usage: /swarm [subcommand | goal]",
  "  /swarm                       Open the interactive Swarm Board & Roster overlay",
  "  /swarm <goal>                Start a swarm for <goal> and instruct the coordinator to delegate",
  "  /swarm status                Show current swarm members, health, and board summary",
  "  /swarm peek <name>           Inspect a worker's latest tool call, reply, and sessionFile",
  "  /swarm diff <name>           Show isolated worker commits and git diff stat",
  "  /swarm merge <name>          Safely merge an isolated worker's branch into root HEAD",
  "  /swarm board                 Open the Swarm Board overlay",
  "  /swarm title <name>          Rename the current swarm",
  "  /swarm post <text>           Post directly to the shared board (supports @worker mentions)",
  "  /swarm interrupt <name|all>  Soft-interrupt a stuck/working worker without removing its workspace",
  "  /swarm kill <name|all> [-f]  Kill a worker, group, or all (closes swarm & hides widget; -f interrupts & discards unlanded git changes)",
  "  /swarm close [--force|-f]    Alias for /swarm kill all",
  "  /swarm help | -h             Show this help",
].join("\n");

const SWARM_IDENTITY_CUSTOM_TYPE = "mpi-swarm-identity";
const SWARM_LAUNCH_CUSTOM_TYPE = "mpi-swarm-launch";
const SWARM_COORDINATOR_NUDGE_CUSTOM_TYPE = "mpi-swarm-coordinator-nudge";
const SWARM_TAG_PREFIX_RE = /^\[Swarm(?:\s+#\d+)?\]\s+\S/;
const SWARM_LEGACY_REPLAY_HEADER_RE = /^Swarm "([^"\n]+)" is active \(/m;
const SWARM_INTERNAL_PROMPT_RE =
  /^(?:This prompt came from another MixCode tab\b[\s\S]*?\n\n)?\[Swarm "[^"\n]+" · (?:Board Message #\d+|watchdog alert)\]/;
const STATUS_POLL_INTERVAL_MS = 2_000;

function extractReplayedSwarmLaunch(
  prompt: string | undefined,
): { matched: true; title?: string } | undefined {
  if (!prompt) return undefined;
  const trimmed = prompt.trim();
  if (SWARM_TAG_PREFIX_RE.test(trimmed)) {
    return { matched: true };
  }
  const legacy = SWARM_LEGACY_REPLAY_HEADER_RE.exec(trimmed);
  if (legacy?.[1]?.trim()) {
    return { matched: true, title: legacy[1].trim() };
  }
  return undefined;
}

function isInternalSwarmPrompt(prompt: string | undefined): boolean {
  if (!prompt) return false;
  return SWARM_INTERNAL_PROMPT_RE.test(prompt.trimStart());
}

function formatSwarmLaunchInstruction(modeLabel: string): string {
  return [
    `<mpi-swarm-launch>`,
    `Swarm is active (${modeLabel}). You are the coordinator.`,
    `Delegate proactively instead of implementing everything solo:`,
    `- Decompose non-trivial work into 2-4 bounded worker roles with clear scope and deliverables; issue one \`swarm\` (\`action="add"\`) call per role in parallel, each with a distinct \`name\` and its own \`brief\`. Use \`workspace="share"\` for parallel edits.`,
    `- After dispatching workers, end your turn and wait for \`@coordinator\` board replies instead of duplicating their work.`,
    `- Focus your own turns on task decomposition, reviewing worker outputs (\`peek\`/\`diff\`), landing branches (\`merge\`), and final verification.`,
    `- On follow-up requests, reuse waiting workers via \`swarm_post\` with \`@<name>\` (or add new specialists) while the swarm stays active.`,
    `- Keep workers in \`waiting\` (0 tokens) after finishing or merging a round so the user can inspect tabs and follow-ups stay warm; never auto-\`kill\` workers on completion (use \`kill\` only for a specific broken/obsolete worker; closing the whole swarm is user-controlled via \`/swarm close\`).`,
    `- Optionally call \`swarm\` with \`action="title"\` to set a concise short title for the swarm widget.`,
    `</mpi-swarm-launch>`,
  ].join("\n");
}

function formatCoordinatorFollowUpNudge(swarm: SwarmState): string {
  const live = swarm.members.filter((m) => m.status !== "killed");
  if (live.length === 0) {
    return [
      `<mpi-swarm-coordinator>`,
      `Swarm "${swarm.title}" is active with no workers yet. Proactively spawn 2-4 focused workers with \`swarm\` (\`action="add"\`, \`workspace="share"\` for parallel edits) instead of implementing everything solo.`,
      `</mpi-swarm-coordinator>`,
    ].join("\n");
  }
  const waiting = live.filter((m) => m.status === "waiting").map((m) => `@${m.name}`);
  const working = live.filter((m) => m.status === "working").map((m) => `@${m.name}`);
  const stopped = live.filter((m) => m.status === "stopped").map((m) => `@${m.name}`);
  const parts: string[] = [];
  if (waiting.length > 0) parts.push(`waiting: ${waiting.join(", ")}`);
  if (working.length > 0) parts.push(`working: ${working.join(", ")}`);
  if (stopped.length > 0) parts.push(`stopped: ${stopped.join(", ")}`);
  return [
    `<mpi-swarm-coordinator>`,
    `Swarm "${swarm.title}" is active (${parts.join("; ")}). Delegate follow-up work via \`swarm_post\` (@name) to reuse waiting workers or \`swarm\` (\`action="add"\`) for new roles, and avoid duplicating active workers' tasks.`,
    `</mpi-swarm-coordinator>`,
  ].join("\n");
}

export default function mpiSwarmExtension(pi: ExtensionAPI): void {
  let activeCtx: ExtensionContext | undefined;
  let unsubscribeHub: (() => void) | undefined;
  let boardWatcher: fs.FSWatcher | undefined;
  let watchedDir: string | undefined;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let widgetAttached = false;
  let pendingCompactionAnchor = false;
  let pendingLaunchInstruction = false;

  const hubFor = (cwd: string): SwarmHub => getSwarmHub(resolveSwarmRootCwd(cwd));

  const getCurrentActorState = (ctx: ExtensionContext) => {
    const hub = hubFor(ctx.cwd);
    const resolved = hub.resolveActor(ctx.sessionManager.getSessionId());
    if (!resolved) return { hub, swarm: undefined, selfName: "coordinator", messages: [] };
    const messages = hub.store.readMessages(resolved.swarm.id);
    return { hub, swarm: resolved.swarm, selfName: resolved.memberName, messages };
  };

  /**
   * Progressive additive activation: tools start inactive (`defaultActive: false`) so
   * ordinary sessions pay 0 schema tokens. Once activated via `/swarm` or an active swarm
   * session, tools are added once and intentionally never removed to preserve prompt cache.
   */
  const ensureSwarmToolsActive = (): void => {
    const active = pi.getActiveTools();
    const missing = SWARM_TOOL_NAMES.filter((name) => !active.includes(name));
    if (missing.length === 0) return;
    pi.setActiveTools([...new Set([...active, ...SWARM_TOOL_NAMES])]);
  };

  const syncWidgetAndWatcher = (ctx: ExtensionContext) => {
    const hub = hubFor(ctx.cwd);
    const swarm = hub.resolveActor(ctx.sessionManager.getSessionId())?.swarm;
    if (!swarm) {
      if (widgetAttached && ctx.hasUI) {
        ctx.ui.setWidget(SWARM_WIDGET_ID, undefined);
        widgetAttached = false;
      }
      if (boardWatcher) {
        boardWatcher.close();
        boardWatcher = undefined;
        watchedDir = undefined;
      }
      return;
    }

    ensureSwarmToolsActive();

    const dir = hub.store.swarmDir(swarm.id);
    if (watchedDir !== dir && fs.existsSync(dir)) {
      boardWatcher?.close();
      try {
        boardWatcher = fs.watch(dir, (_event, file) => {
          if (file && file !== "state.json" && file !== "board.jsonl") return;
          if (activeCtx && watchedDir === dir) syncWidgetAndWatcher(activeCtx);
        });
        boardWatcher.unref?.();
        watchedDir = dir;
      } catch {
        boardWatcher = undefined;
      }
    }

    if (!ctx.hasUI) return;
    if (!widgetAttached) {
      widgetAttached = true;
      ctx.ui.setWidget(
        SWARM_WIDGET_ID,
        (tui, theme) => {
          const widget = new SwarmWidgetComponent(
            () => {
              const cur = activeCtx
                ? getCurrentActorState(activeCtx)
                : { swarm: undefined, messages: [], selfName: "coordinator" };
              return {
                swarm: cur.swarm,
                messages: cur.messages,
                selfName: cur.selfName,
              };
            },
            theme,
            (memberName) => {
              if (activeCtx) void openBoardOverlay(activeCtx, memberName);
            },
            (memberName) => {
              if (!activeCtx) return;
              const cur = getCurrentActorState(activeCtx);
              if (cur.swarm) {
                void cur.hub.focusMemberTab(cur.swarm.id, memberName);
              }
            },
          );
          tui.requestRender();
          return widget;
        },
        { placement: "belowEditor" },
      );
    }
  };

  const refreshUi = (ctx: ExtensionContext) => {
    hubFor(ctx.cwd).recordSessionFile(
      ctx.sessionManager.getSessionId(),
      ctx.sessionManager.getSessionFile?.(),
    );
    syncWidgetAndWatcher(ctx);
  };

  const openBoardOverlay = async (ctx: ExtensionContext, initialMember?: string): Promise<void> => {
    const { hub, swarm: existingSwarm, selfName: existingSelfName } = getCurrentActorState(ctx);
    if (!existingSwarm) {
      ctx.ui.notify(
        "No active swarm in this session. Run /swarm <goal> to start one, or /swarm help for commands.",
        "info",
      );
      return;
    }
    if (!ctx.hasUI) return;
    syncWidgetAndWatcher(ctx);

    await ctx.ui.custom<void>(
      (tui, theme, _kb, done) => {
        const unsubscribe = hub.subscribe(() => tui.requestRender());
        const closeOverlay = () => {
          unsubscribe();
          done(undefined);
        };
        const view = new SwarmBoardView(
          theme,
          () => tui.requestRender(),
          closeOverlay,
          () => Math.max(14, Math.floor(tui.terminal.rows * 0.8)),
          {
            getData: () => {
              const cur = hub.resolveActor(ctx.sessionManager.getSessionId());
              const swarm = cur?.swarm ?? existingSwarm;
              return {
                swarm,
                messages: hub.store.readMessages(swarm.id),
                selfName: cur?.memberName ?? existingSelfName,
                hasMultiTab: hub.transport.isAvailable(),
                models: buildActorContext(ctx).availableModels,
              };
            },
            postMessage: async (text) => {
              await hub.postToBoard(buildActorContext(ctx), text);
              syncWidgetAndWatcher(ctx);
              tui.requestRender();
            },
            focusTab: async (memberName) => {
              const cur = hub.resolveActor(ctx.sessionManager.getSessionId());
              return await hub.focusMemberTab((cur?.swarm ?? existingSwarm).id, memberName);
            },
            switchModel: async (memberName, model) => {
              await hub.switchModel(
                {
                  ...buildActorContext(ctx),
                  setSelfModel: (m) => pi.setModel(m),
                },
                { name: memberName, model },
              );
              syncWidgetAndWatcher(ctx);
              tui.requestRender();
            },
            interruptWorker: async (memberName) => {
              await hub.interruptWorker(buildActorContext(ctx), memberName);
              syncWidgetAndWatcher(ctx);
              tui.requestRender();
            },
            killWorker: async (memberName, killOptions) => {
              await hub.killWorker(buildActorContext(ctx), memberName, killOptions);
              syncWidgetAndWatcher(ctx);
              tui.requestRender();
            },
            refresh: () => {
              hub.resolveActor(ctx.sessionManager.getSessionId());
              tui.requestRender();
            },
          },
          initialMember,
        );
        return Object.assign(view, {
          dispose: unsubscribe,
        });
      },
      { overlay: true },
    );
  };

  pi.registerTool(
    createSwarmTool({
      getHub: hubFor,
      onMutated: (ctx) => refreshUi(ctx),
      canAutoStart: () => pi.getActiveTools().includes("swarm"),
      setSelfModel: (model) => pi.setModel(model),
      sendSelfFollowUp: (text) => pi.sendUserMessage(text, { deliverAs: "followUp" }),
    }),
  );

  pi.registerTool(
    createSwarmPostTool({
      getHub: hubFor,
      onMutated: (ctx) => refreshUi(ctx),
      sendSelfFollowUp: (text) => pi.sendUserMessage(text, { deliverAs: "followUp" }),
    }),
  );

  const completeSwarmArguments = (argumentPrefix: string) => {
    const trimmedLeft = argumentPrefix.trimStart();
    const cur = activeCtx ? getCurrentActorState(activeCtx) : undefined;
    const liveMembers = (cur?.swarm?.members ?? []).filter((m) => m.status !== "killed");

    // Top-level subcommand completion (only before first whitespace so free-form goals stay unobstructed).
    if (!/\s/.test(trimmedLeft)) {
      const lowered = trimmedLeft.toLowerCase();
      const matches = SWARM_SUBCOMMAND_COMPLETIONS.filter((item) =>
        item.value.trim().startsWith(lowered),
      );
      return matches.length > 0 ? matches.map((item) => ({ ...item })) : null;
    }

    const match = /^(\S+)(\s+)(.*)$/.exec(trimmedLeft);
    if (!match) return null;
    const sub = match[1]!.toLowerCase();
    const rest = match[3]!;

    if (sub === "close") {
      const token = rest.trim().toLowerCase();
      if (!token || "--force".startsWith(token) || "-f".startsWith(token)) {
        return [
          {
            value: "close --force",
            label: "--force",
            description: "Interrupt stuck workers and discard unlanded git changes",
          },
        ];
      }
      return null;
    }

    if (sub === "diff" || sub === "merge") {
      const token = rest.trim().toLowerCase();
      const items = liveMembers
        .map((m) => ({
          value: `${sub} ${m.name}`,
          label: m.name,
          description: `${m.workspace}${m.branch ? ` · ${m.branch}` : ""}`,
        }))
        .filter((item) => item.label.toLowerCase().startsWith(token));
      return items.length > 0 ? items : null;
    }

    if (sub === "peek") {
      const token = rest.trim().toLowerCase();
      const items = [
        ...liveMembers.map((m) => {
          const healthNote = m.health && m.health !== "ok" ? ` · ${m.health}` : "";
          return {
            value: `peek ${m.name}`,
            label: m.name,
            description: `${m.status}${healthNote} · ${m.workspace}`,
          };
        }),
        {
          value: "peek coordinator",
          label: "coordinator",
          description: "Inspect coordinator tab",
        },
      ].filter((item) => item.label.toLowerCase().startsWith(token));
      return items.length > 0 ? items : null;
    }

    if (sub === "interrupt" || sub === "kill") {
      const parts = rest.trimStart().split(/\s+/).filter(Boolean);
      const endsWithSpace = /\s$/.test(rest);

      if (sub === "kill" && ((parts.length === 1 && endsWithSpace) || parts.length >= 2)) {
        const target = parts[0]!;
        const flagPrefix = (endsWithSpace ? "" : (parts[1] ?? "")).toLowerCase();
        if (!flagPrefix || "--force".startsWith(flagPrefix) || "-f".startsWith(flagPrefix)) {
          return [
            {
              value: `kill ${target} --force`,
              label: "--force",
              description: "Interrupt running worker and discard unlanded git changes",
            },
          ];
        }
        return null;
      }

      const token = (parts[0] ?? "").toLowerCase();
      const items = [
        ...liveMembers.map((m) => {
          const healthNote = m.health && m.health !== "ok" ? ` · ${m.health}` : "";
          return {
            value: `${sub} ${m.name}`,
            label: m.name,
            description: `${m.status}${healthNote} · ${m.workspace}`,
          };
        }),
        {
          value: `${sub} all`,
          label: "all",
          description:
            sub === "kill"
              ? "Kill all workers and close swarm"
              : "Soft-interrupt all working/stuck workers",
        },
      ].filter((item) => item.label.toLowerCase().startsWith(token));
      return items.length > 0 ? items : null;
    }

    if (sub === "post") {
      const mentionMatch = /^(.*(?:^|\s))@([a-z0-9_-]*)$/i.exec(rest);
      const shouldSuggestMentions = rest.length === 0 || mentionMatch !== null;
      if (!shouldSuggestMentions) return null;
      const beforeAt = mentionMatch ? mentionMatch[1]! : "";
      const needle = (mentionMatch ? mentionMatch[2]! : "").toLowerCase();
      const targets = [
        ...liveMembers.map((m) => ({
          name: m.name,
          description: `Wake @${m.name} (${m.status})`,
        })),
        { name: "coordinator", description: "Mention @coordinator" },
        { name: "all", description: "Broadcast and wake all live workers" },
      ].filter((t) => t.name.startsWith(needle));
      return targets.length > 0
        ? targets.map((t) => ({
            value: `post ${beforeAt}@${t.name} `,
            label: `@${t.name}`,
            description: t.description,
          }))
        : null;
    }

    return null;
  };

  pi.registerCommand("swarm", {
    description: "Start or manage a multi-agent swarm (multi-tab integrated)",
    ...({ argumentHint: SWARM_ARGUMENT_HINT } as Record<string, unknown>),
    getArgumentCompletions: completeSwarmArguments,
    handler: async (rawArgs, ctx) => {
      activeCtx = ctx;
      const args = rawArgs.trim();
      const [sub, ...restParts] = args ? args.split(/\s+/) : [];
      const rest = restParts.join(" ").trim();

      if (sub === "help" || sub === "--help" || sub === "-h") {
        ctx.ui.notify(SWARM_HELP, "info");
        return;
      }

      const hub = hubFor(ctx.cwd);
      const actor = buildActorContext(ctx);

      const activeResolved = hub.resolveActor(actor.sessionId);

      if (!sub || (sub === "board" && !rest)) {
        await openBoardOverlay(ctx);
        return;
      }

      if (sub === "status" && !rest) {
        if (!activeResolved) {
          ctx.ui.notify("No active swarm in this session. Run /swarm <goal> to start one.", "info");
          return;
        }
        const msgs = hub.store.readMessages(activeResolved.swarm.id);
        ctx.ui.notify(formatSwarmStatus(activeResolved.swarm, msgs.length), "info");
        return;
      }

      if (sub === "title" && activeResolved) {
        if (!rest) {
          ctx.ui.notify("Usage: /swarm title <new title>", "error");
          return;
        }
        try {
          const state = hub.setTitle(actor, rest);
          refreshUi(ctx);
          ctx.ui.notify(`Swarm renamed to "${state.title}".`, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (sub === "post" && activeResolved) {
        if (!rest) {
          ctx.ui.notify("Usage: /swarm post <message with optional @worker>", "error");
          return;
        }
        try {
          const res = await hub.postToBoard(actor, rest);
          refreshUi(ctx);
          ctx.ui.notify(
            `Posted #${res.message.id}${res.woken.length > 0 ? ` · woke ${res.woken.join(", ")}` : ""}`,
            "info",
          );
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (sub === "peek" && activeResolved && restParts.length <= 1) {
        if (!rest) {
          ctx.ui.notify("Usage: /swarm peek <worker-name|coordinator>", "error");
          return;
        }
        try {
          const report = await hub.peekWorker(actor, rest);
          ctx.ui.notify(formatSwarmPeekReport(report), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (sub === "diff" && activeResolved && restParts.length <= 1) {
        if (!rest) {
          ctx.ui.notify("Usage: /swarm diff <worker-name>", "error");
          return;
        }
        try {
          const { memberName, report } = await hub.diffWorker(actor, rest);
          ctx.ui.notify(formatSwarmDiffReport(memberName, report), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (sub === "merge" && activeResolved && restParts.length <= 1) {
        if (!rest) {
          ctx.ui.notify("Usage: /swarm merge <worker-name>", "error");
          return;
        }
        try {
          const { result } = await hub.mergeWorker(actor, rest);
          refreshUi(ctx);
          ctx.ui.notify(result.stat ? `${result.summary}\n${result.stat}` : result.summary, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (sub === "interrupt" && activeResolved && restParts.length <= 1) {
        if (!rest) {
          ctx.ui.notify("Usage: /swarm interrupt <worker-name|all>", "error");
          return;
        }
        try {
          const res = await hub.interruptWorker(actor, rest);
          refreshUi(ctx);
          ctx.ui.notify(`Interrupted: ${res.interrupted.join(", ")}`, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      const closeTokens = sub === "close" ? restParts : [];
      const isStrictClose =
        sub === "close" &&
        closeTokens.every((t) => t === "--force" || t === "-f") &&
        closeTokens.length <= 1;
      const killNonFlagTokens =
        sub === "kill" ? restParts.filter((t) => t !== "--force" && t !== "-f") : [];
      const isStrictKill = sub === "kill" && activeResolved && killNonFlagTokens.length <= 1;

      if (isStrictKill || isStrictClose) {
        const force = restParts.includes("--force") || restParts.includes("-f");
        const targetName = sub === "close" ? "all" : killNonFlagTokens.join(" ");
        if (!targetName) {
          ctx.ui.notify("Usage: /swarm kill <worker-name|all> [--force|-f]", "error");
          return;
        }
        try {
          const closeSwarm = sub === "close" || targetName.toLowerCase() === "all";
          const res = await hub
            .killWorker(actor, targetName, { force, closeSwarm })
            .catch(async (error: unknown) => {
              if (!(error instanceof CloseBlockedError) || !ctx.hasUI || force) throw error;
              const confirmed = await ctx.ui.custom<boolean>(
                (tui, theme, _kb, done) =>
                  new BlockedCloseView(
                    theme,
                    error.review,
                    () => Math.floor(tui.terminal.rows * 0.9),
                    () => tui.requestRender(),
                    done,
                  ),
                {
                  overlay: true,
                  overlayOptions: { anchor: "center", width: "90%", maxHeight: "90%" },
                },
              );
              if (!confirmed) return;
              return hub.killWorker(actor, targetName, { closeSwarm, confirmed: error.review });
            });
          if (!res) return;
          refreshUi(ctx);
          const summary =
            res.killed.length > 0 ? `Killed: ${res.killed.join(", ")}` : "No live workers.";
          ctx.ui.notify(res.closed ? `${summary} · Swarm closed.` : summary, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      const { swarm } = hub.ensureSwarm(actor);
      ensureSwarmToolsActive();
      refreshUi(ctx);
      pendingLaunchInstruction = true;
      const prefix = swarm.badge ? `[Swarm #${swarm.badge}]` : "[Swarm]";
      pi.sendUserMessage(`${prefix} ${args}`, { deliverAs: "followUp" });
    },
  });

  pi.on("session_compact", (_event, ctx) => {
    activeCtx = ctx;
    const { swarm } = getCurrentActorState(ctx);
    if (swarm) {
      pendingCompactionAnchor = true;
      ensureSwarmToolsActive();
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    activeCtx = ctx;
    const prompt =
      event && typeof event === "object" && "prompt" in event && typeof event.prompt === "string"
        ? event.prompt
        : undefined;
    let { hub, swarm, selfName, messages } = getCurrentActorState(ctx);
    if (!swarm) {
      const replayed = extractReplayedSwarmLaunch(prompt);
      if (replayed) {
        const started = hub.ensureSwarm(buildActorContext(ctx), replayed.title);
        swarm = started.swarm;
        selfName = started.memberName;
        messages = hub.store.readMessages(swarm.id);
        pendingLaunchInstruction = true;
      }
    }
    if (swarm) {
      ensureSwarmToolsActive();
      refreshUi(ctx);
      if (pendingCompactionAnchor) {
        pendingCompactionAnchor = false;
        pendingLaunchInstruction = false;
        return {
          message: {
            customType: SWARM_IDENTITY_CUSTOM_TYPE,
            content: formatCompactionIdentityAnchor(swarm, selfName, messages),
            display: false,
          },
        };
      }
      if (pendingLaunchInstruction) {
        pendingLaunchInstruction = false;
        const modeLabel = hub.transport.isAvailable()
          ? "MixCode multi-tab mode"
          : "in-process mode";
        return {
          message: {
            customType: SWARM_LAUNCH_CUSTOM_TYPE,
            content: formatSwarmLaunchInstruction(modeLabel),
            display: false,
          },
        };
      }
      if (selfName === "coordinator" && prompt?.trim() && !isInternalSwarmPrompt(prompt)) {
        return {
          message: {
            customType: SWARM_COORDINATOR_NUDGE_CUSTOM_TYPE,
            content: formatCoordinatorFollowUpNudge(swarm),
            display: false,
          },
        };
      }
    }
  });

  pi.on("tool_execution_end", (_event, ctx) => {
    activeCtx = ctx;
    hubFor(ctx.cwd).recordProgress(ctx.sessionManager.getSessionId());
  });

  pi.on("turn_end", (_event, ctx) => {
    activeCtx = ctx;
    hubFor(ctx.cwd).recordProgress(ctx.sessionManager.getSessionId(), { force: true });
  });

  pi.on("session_start", (_event, ctx) => {
    activeCtx = ctx;
    const hub = hubFor(ctx.cwd);
    unsubscribeHub?.();
    unsubscribeHub = hub.subscribe(() => {
      if (activeCtx) syncWidgetAndWatcher(activeCtx);
    });
    refreshUi(ctx);

    if (!statusTimer) {
      statusTimer = setInterval(() => {
        if (!activeCtx) return;
        const cur = getCurrentActorState(activeCtx);
        if (!cur.swarm) return;
        // Only the coordinator runs watchdog checks so worker tabs never swallow
        // shared-hub alert latches before the coordinator can notify or wake up.
        if (cur.selfName === "coordinator") {
          const alerts = cur.hub.runWatchdogCheck(cur.swarm.id);
          if (alerts.length > 0) {
            if (activeCtx.hasUI) {
              for (const alert of alerts) {
                const isCritical =
                  alert.kind === "stalled" || alert.kind === "error" || alert.kind === "stopped";
                activeCtx.ui.notify(alert.message, isCritical ? "error" : "warning");
              }
            }
            void cur.hub
              .notifyCoordinatorOfWatchdogAlerts(
                cur.swarm.id,
                alerts,
                buildActorContext(activeCtx, (text) =>
                  pi.sendUserMessage(text, { deliverAs: "followUp" }),
                ),
              )
              .catch(() => {});
          }
        }
        syncWidgetAndWatcher(activeCtx);
      }, STATUS_POLL_INTERVAL_MS);
      statusTimer.unref?.();
    }
  });

  pi.on("session_shutdown", () => {
    unsubscribeHub?.();
    unsubscribeHub = undefined;
    boardWatcher?.close();
    boardWatcher = undefined;
    watchedDir = undefined;
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = undefined;
    }
    widgetAttached = false;
    activeCtx = undefined;
  });
}
