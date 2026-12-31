/**
 * mpi-swarm: `swarm` and `swarm_post` tools for multi-agent shared-board collaboration.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { SwarmActorContext, SwarmHub, SwarmPeekReport } from "./hub.js";
import type { SwarmMemberHealth, SwarmModelChoice, SwarmState, TspNode } from "./types.js";
import type { WorkspaceDiffReport } from "./workspace.js";

const swarmActionSchema = Type.Union(
  [
    Type.Literal("status"),
    Type.Literal("models"),
    Type.Literal("add"),
    Type.Literal("model"),
    Type.Literal("peek"),
    Type.Literal("diff"),
    Type.Literal("merge"),
    Type.Literal("interrupt"),
    Type.Literal("kill"),
    Type.Literal("title"),
  ],
  { description: "Swarm lifecycle action" },
);

const swarmWorkspaceSchema = Type.Union(
  [Type.Literal("inherit"), Type.Literal("share"), Type.Literal("branch")],
  {
    description:
      "Workspace isolation mode: inherit (shared cwd), share (git worktree), branch (git clone)",
  },
);

const swarmToolSchema = Type.Object({
  action: swarmActionSchema,
  name: Type.Optional(
    Type.String({
      description:
        "Worker roster name for add/model/peek/diff/merge/interrupt/kill (lowercase [a-z0-9_-], up to 24 chars; for add, use a unique role such as frontend; 'all' for model/interrupt; specific worker or group for kill; or 'coordinator' for peek).",
    }),
  ),
  brief: Type.Optional(
    Type.String({
      description: "One worker’s assignment for add, posted publicly on the shared board.",
    }),
  ),
  workspace: Type.Optional(swarmWorkspaceSchema),
  model: Type.Optional(
    Type.String({
      description: "Model ref (provider/id or display name) for add or model actions.",
    }),
  ),
  fork: Type.Optional(
    Type.String({
      description:
        "Existing member name (or 'coordinator') whose conversation history the new worker forks from.",
    }),
  ),
  title: Type.Optional(
    Type.String({
      description: "Short display title for the swarm (for title action).",
    }),
  ),
  all: Type.Optional(
    Type.Boolean({
      description: "For models: return every available model rather than a short suggested subset.",
    }),
  ),
  reason: Type.Optional(
    Type.String({
      description: "For model: short reason why the model is being switched.",
    }),
  ),
  force: Type.Optional(
    Type.Boolean({
      description:
        "For kill: discard uncommitted or unmerged changes in isolated workspaces instead of refusing.",
    }),
  ),
});

const swarmPostSchema = Type.Object({
  expectReply: Type.Optional(
    Type.Boolean({
      description:
        "Set true for assignments requiring a board report from each mentioned worker. Use false for updates and acknowledgements.",
    }),
  ),
  message: Type.String({
    description:
      "Message to post on the shared swarm board. Include @<name> (e.g. @coordinator or @worker-1) to wake specific members.",
  }),
});

export interface SwarmToolDetails {
  readonly action: string;
  readonly swarmId?: string;
  readonly title?: string;
  readonly summary: string;
  readonly error?: string;
}

export function buildActorContext(
  ctx: ExtensionContext,
  sendSelfFollowUp?: (text: string) => void,
): SwarmActorContext {
  const models = ctx.modelRegistry.getAvailable();
  const availableModels: SwarmModelChoice[] = models.map((m) => ({
    ref: `${m.provider}/${m.id}`,
    provider: m.provider,
    id: m.id,
    name: m.name,
  }));
  const currentModelRef = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    cwd: ctx.cwd,
    currentModelRef,
    availableModels,
    resolveModel: (query) => {
      const needle = query.trim().toLowerCase();
      return models.find(
        (m) =>
          `${m.provider}/${m.id}`.toLowerCase() === needle ||
          m.id.toLowerCase() === needle ||
          m.name.toLowerCase() === needle,
      );
    },
    sendSelfFollowUp,
  };
}

function formatHealthFragment(
  health: SwarmMemberHealth | undefined,
  healthReason: string | undefined,
): string {
  if (!health || health === "ok") return "";
  return healthReason ? ` health=${health}(${healthReason})` : ` health=${health}`;
}

export function formatSwarmStatus(state: SwarmState, messageCount: number): string {
  const badgePart = state.badge ? ` #${state.badge}` : "";
  const colorPart = state.color ? ` [${state.color}]` : "";
  const lines: string[] = [
    `Swarm${badgePart} "${state.title}" (${state.id})${colorPart} · ${messageCount} board message(s)`,
    `Coordinator: session=${state.coordinatorSessionId}${state.coordinatorTabTitle ? ` tab=${state.coordinatorTabTitle}` : ""}`,
  ];
  if (state.members.length === 0) {
    lines.push("Members: (none)");
    return lines.join("\n");
  }
  lines.push("Members:");
  for (const m of state.members) {
    const tabPart = m.tabTitle ? ` tab=${m.tabTitle}` : "";
    const branchPart = m.branch ? ` branch=${m.branch}` : "";
    const healthPart = formatHealthFragment(m.health, m.healthReason);
    const toolPart = m.lastTool ? ` lastTool="${m.lastTool}"` : "";
    lines.push(
      `  - ${m.name} [${m.status}]${healthPart} workspace=${m.workspace} model=${m.model ?? "inherit"} runtime=${m.runtimeKind}${tabPart}${branchPart}${toolPart}`,
    );
  }
  return lines.join("\n");
}

export function formatSwarmDiffReport(memberName: string, report: WorkspaceDiffReport): string {
  const branchPart = report.branch ? ` branch=${report.branch}` : "";
  const lines: string[] = [`@${memberName} [${report.mode}]${branchPart}: ${report.summary}`];
  if (report.commits.length > 0) {
    lines.push("Commits:");
    for (const commit of report.commits.slice(0, 20)) {
      lines.push(`  ${commit}`);
    }
  }
  if (report.stat) {
    lines.push("Diff stat:");
    lines.push(report.stat);
  }
  if (report.dirtyFiles.length > 0) {
    lines.push("Uncommitted files:");
    for (const file of report.dirtyFiles.slice(0, 20)) {
      lines.push(`  ${file}`);
    }
    if (report.dirtyStat) {
      lines.push(report.dirtyStat);
    }
  }
  return lines.join("\n");
}

export function formatSwarmPeekReport(report: SwarmPeekReport): string {
  const healthPart = formatHealthFragment(report.health, report.healthReason);
  const tabPart = report.tabTitle ? ` tab=${report.tabTitle}` : "";
  const wsPart = report.workspace ? ` workspace=${report.workspace}` : "";
  const branchPart = report.branch ? ` branch=${report.branch}` : "";
  const modelPart = report.model ? ` model=${report.model}` : "";
  const lines: string[] = [
    `@${report.targetName} [${report.status}]${healthPart}${tabPart}${wsPart}${branchPart}${modelPart}`,
  ];
  if (report.lastTool) lines.push(`Last tool: ${report.lastTool}`);
  if (report.lastMessage) lines.push(`Last reply: ${report.lastMessage}`);
  if (report.screenTail) lines.push(`Screen tail:\n${report.screenTail}`);
  if (report.lastBoardPost) lines.push(`Last board post: ${report.lastBoardPost}`);
  if (report.sessionFile) lines.push(`Session file: ${report.sessionFile}`);
  if (lines.length === 1) {
    lines.push("No tool calls, replies, or board posts recorded yet.");
  }
  return lines.join("\n");
}

function extractResultText(
  content: readonly { readonly type: string; readonly text?: string }[] | undefined,
): string {
  if (!content) return "";
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
}

function renderToolSummary(
  result: {
    readonly content?: readonly { readonly type: string; readonly text?: string }[];
    readonly details?: SwarmToolDetails;
  },
  options: { readonly expanded?: boolean } | undefined,
  theme: Theme,
) {
  const details = result.details;
  const summary = details?.summary ?? "swarm";
  const tone = details?.error ? "error" : "accent";
  const fullText = options?.expanded ? extractResultText(result.content) : "";
  const showBody = Boolean(fullText && fullText !== summary);
  const rendered = showBody
    ? `${theme.fg(tone, summary)}\n${theme.fg("dim", fullText)}`
    : theme.fg(tone, summary);
  const comp = new Text(rendered, 0, 0);
  return {
    render: (width: number) => comp.render(width),
    invalidate: () => comp.invalidate(),
    renderTsp: (): TspNode =>
      showBody
        ? {
            id: "swarm-tool-res",
            k: "column",
            p: { gap: "xs" },
            c: [
              {
                id: "swarm-tool-res.sum",
                k: "text",
                p: { text: summary, tone: details?.error ? "error" : "muted" },
              },
              {
                id: "swarm-tool-res.body",
                k: "text",
                p: { text: fullText, tone: "muted", mono: true },
              },
            ],
          }
        : {
            id: "swarm-tool-res",
            k: "text",
            p: { text: summary, tone: details?.error ? "error" : "muted" },
          },
  };
}

export const SWARM_TOOL_NAMES = ["swarm", "swarm_post"] as const;

export function createSwarmTool(options: {
  getHub: (cwd: string) => SwarmHub;
  onMutated: (ctx: ExtensionContext) => void;
  canAutoStart?: () => boolean;
  setSelfModel?: (model: Model<Api>) => Promise<boolean>;
  sendSelfFollowUp?: (text: string) => void;
}): ToolDefinition<typeof swarmToolSchema, SwarmToolDetails> {
  return {
    name: "swarm",
    label: "Swarm",
    defaultActive: false,
    description:
      'Coordinate a multi-agent swarm on a shared message board backed by MixCode multi-tab (or in-process sessions on pure Pi). While a swarm is active, proactively delegate bounded subtasks to 2-4 specialized workers by issuing one `add` call per worker in parallel, each with a unique `name` and its own `brief` (use `workspace: "share"` for parallel edits), check progress with `status`/`peek`, land isolated branches with `diff`/`merge`, and steer with `model`/`interrupt`/`title`. Keep workers in `waiting` after finishing a round (0 tokens until woken via `swarm_post`); do NOT auto-`kill` workers on completion (use `kill` only for a specific broken/obsolete worker; closing the whole swarm via `/swarm close` is user-controlled).',
    parameters: swarmToolSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const hub = options.getHub(ctx.cwd);
      const actor: SwarmActorContext = {
        ...buildActorContext(ctx, options.sendSelfFollowUp),
        setSelfModel: options.setSelfModel,
      };
      try {
        if (!hub.resolveActor(actor.sessionId)) {
          const allowAutoStart =
            Boolean(options.canAutoStart?.()) &&
            (params.action === "add" || params.action === "title" || params.action === "models");
          if (!allowAutoStart) {
            throw new Error(
              options.canAutoStart?.()
                ? 'No active swarm in this session. Call `swarm` with `action="add"` or `action="title"` when the user explicitly asks to start a new swarm, or ask the user to run `/swarm <goal>`.'
                : "No active swarm in this session. Ask the user to run `/swarm <goal>` first before calling `swarm`.",
            );
          }
        }
        switch (params.action) {
          case "models": {
            const list = params.all ? actor.availableModels : actor.availableModels.slice(0, 12);
            const text =
              list.length === 0
                ? "No configured models available."
                : list.map((m) => `- ${m.ref} (${m.name})`).join("\n");
            return {
              content: [{ type: "text", text }],
              details: {
                action: "models",
                summary: `Listed ${list.length} model(s)`,
              },
            };
          }

          case "status": {
            const resolved = hub.resolveActor(actor.sessionId);
            if (!resolved) {
              return {
                content: [{ type: "text", text: "No active swarm in this session." }],
                details: { action: "status", summary: "No active swarm" },
              };
            }
            const messages = hub.store.readMessages(resolved.swarm.id);
            const text = formatSwarmStatus(resolved.swarm, messages.length);
            return {
              content: [{ type: "text", text }],
              details: {
                action: "status",
                swarmId: resolved.swarm.id,
                title: resolved.swarm.title,
                summary: `Swarm "${resolved.swarm.title}" · ${resolved.swarm.members.length} members`,
              },
            };
          }

          case "title": {
            if (!params.title) throw new Error("title action requires `title`.");
            const state = hub.setTitle(actor, params.title);
            options.onMutated(ctx);
            return {
              content: [{ type: "text", text: `Renamed swarm ${state.id} to "${state.title}".` }],
              details: {
                action: "title",
                swarmId: state.id,
                title: state.title,
                summary: `Swarm titled "${state.title}"`,
              },
            };
          }

          case "add": {
            if (!params.name) throw new Error("add action requires `name`.");
            if (!params.brief) throw new Error("add action requires `brief`.");
            if ("n" in params || "tasks" in params) {
              throw new Error(
                "add creates one worker. Send separate calls in parallel with distinct names and briefs, without n or tasks.",
              );
            }
            const res = await hub.addWorker(actor, {
              name: params.name,
              brief: params.brief,
              workspace: params.workspace,
              model: params.model,
              fork: params.fork,
            });
            options.onMutated(ctx);
            const { name, tabTitle } = res.worker;
            return {
              content: [
                {
                  type: "text",
                  text: `Spawned worker: ${name}${tabTitle ? ` (${tabTitle})` : ""}\nBoard message #${res.message.id} posted.`,
                },
              ],
              details: {
                action: "add",
                swarmId: res.state.id,
                title: res.state.title,
                summary: `Added ${name}`,
              },
            };
          }

          case "model": {
            if (!params.model) throw new Error("model action requires `model`.");
            const res = await hub.switchModel(actor, {
              name: params.name,
              model: params.model,
              reason: params.reason,
            });
            options.onMutated(ctx);
            return {
              content: [
                {
                  type: "text",
                  text: `Switched model to ${res.modelRef} for: ${res.updated.join(", ")}`,
                },
              ],
              details: {
                action: "model",
                swarmId: res.state.id,
                title: res.state.title,
                summary: `Model -> ${res.modelRef} (${res.updated.join(", ")})`,
              },
            };
          }

          case "peek": {
            if (!params.name) {
              throw new Error("peek action requires `name` (worker name or 'coordinator').");
            }
            const report = await hub.peekWorker(actor, params.name);
            return {
              content: [{ type: "text", text: formatSwarmPeekReport(report) }],
              details: {
                action: "peek",
                swarmId: report.swarmId,
                summary: `Peeked @${report.targetName} [${report.status}]`,
              },
            };
          }

          case "diff": {
            if (!params.name) {
              throw new Error("diff action requires `name` (worker name).");
            }
            const { swarmId, memberName, report } = await hub.diffWorker(actor, params.name);
            return {
              content: [{ type: "text", text: formatSwarmDiffReport(memberName, report) }],
              details: {
                action: "diff",
                swarmId,
                summary: `Diff @${memberName}: ${report.summary}`,
              },
            };
          }

          case "merge": {
            if (!params.name) {
              throw new Error("merge action requires `name` (worker name).");
            }
            const { swarmId, result } = await hub.mergeWorker(actor, params.name);
            options.onMutated(ctx);
            const text = result.stat ? `${result.summary}\n${result.stat}` : result.summary;
            return {
              content: [{ type: "text", text }],
              details: {
                action: "merge",
                swarmId,
                summary: result.summary,
              },
            };
          }

          case "interrupt": {
            if (!params.name)
              throw new Error(
                "interrupt action requires `name` (worker name, base group, or 'all').",
              );
            const res = await hub.interruptWorker(actor, params.name);
            options.onMutated(ctx);
            return {
              content: [
                {
                  type: "text",
                  text: `Interrupted worker(s): ${res.interrupted.join(", ")} (workspace preserved).`,
                },
              ],
              details: {
                action: "interrupt",
                swarmId: res.state.id,
                title: res.state.title,
                summary: `Interrupted ${res.interrupted.join(", ")}`,
              },
            };
          }

          case "kill": {
            const target = params.name?.trim();
            if (!target) {
              throw new Error("kill action requires `name` (a single worker name or base group).");
            }
            if (target.toLowerCase() === "all" || target === "*") {
              throw new Error(
                "Refusing `swarm` kill all: closing the whole swarm is user-controlled via `/swarm close`. Leave finished workers in `waiting` (0 tokens) for reuse, or kill only a specific broken/obsolete worker by name.",
              );
            }
            const res = await hub.killWorker(actor, target, { force: params.force });
            options.onMutated(ctx);
            const killedText =
              res.killed.length > 0
                ? `Killed worker(s): ${res.killed.join(", ")}`
                : "No live workers to kill.";
            const closeNote = res.closed ? " Swarm closed and widget hidden." : "";
            return {
              content: [
                {
                  type: "text",
                  text: `${killedText}${closeNote}`,
                },
              ],
              details: {
                action: "kill",
                swarmId: res.state.id,
                title: res.state.title,
                summary: res.closed
                  ? `Closed swarm (${res.killed.length} killed)`
                  : `Killed ${res.killed.join(", ")}`,
              },
            };
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Swarm error: ${message}` }],
          isError: true,
          details: { action: params.action, summary: `Error: ${message}`, error: message },
        };
      }
    },
    renderResult: (result, options, theme) => renderToolSummary(result, options, theme),
  };
}

export function createSwarmPostTool(options: {
  getHub: (cwd: string) => SwarmHub;
  onMutated: (ctx: ExtensionContext) => void;
  sendSelfFollowUp?: (text: string) => void;
}): ToolDefinition<typeof swarmPostSchema, SwarmToolDetails> {
  return {
    name: "swarm_post",
    label: "Swarm Post",
    defaultActive: false,
    description:
      "Post a message to the shared swarm board in an active swarm. Prefer reusing waiting workers for follow-up tasks, review cycles, or peer handoffs by @mentioning them (e.g. @worker-1, @coordinator, or @all); only explicitly @mentioned members wake up.",
    parameters: swarmPostSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const hub = options.getHub(ctx.cwd);
      const actor = buildActorContext(ctx, options.sendSelfFollowUp);
      try {
        const res = await hub.postToBoard(actor, params.message, {
          expectReply: params.expectReply,
        });
        options.onMutated(ctx);
        const wokenText =
          res.woken.length > 0
            ? `Woke: ${res.woken.map((w) => `@${w}`).join(", ")}`
            : "No members woken (no @mentions).";
        return {
          content: [
            { type: "text", text: `Posted board message #${res.message.id}. ${wokenText}` },
          ],
          details: {
            action: "post",
            swarmId: res.state.id,
            title: res.state.title,
            summary: `Board #${res.message.id} -> ${res.woken.length > 0 ? res.woken.join(", ") : "public"}`,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Swarm post error: ${message}` }],
          isError: true,
          details: { action: "post", summary: `Error: ${message}`, error: message },
        };
      }
    },
    renderResult: (result, options, theme) => renderToolSummary(result, options, theme),
  };
}
