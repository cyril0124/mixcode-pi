// ╔══════════════════════════════════════════════════════════════════════╗
// ║  mpi-tool-display: render-only bash/read/edit/write + Thinking UI      ║
// ╠══════════════════════════════════════════════════════════════════════╣
// ║  ToolExecutionComponent selects the compact display profile: ║
// ║    bash  `bash <label>` + status meta, spinner, live preview           ║
// ║    read  `read path[:range]`, `↳ loaded N lines`                      ║
// ║          SKILL.md → `[skill] <dir>`; collapsed result empty           ║
// ║    edit  pending preview + bars / split / wrap result diff             ║
// ║    write pending preview + pre-captured overwrite diff                 ║
// ║                                                                        ║
// ║  Tool definitions are never registered, replaced, or execute-wrapped. ║
// ║  Native ownership, cwd, settings, and PI_* session env stay intact.    ║
// ║  Optional global debugging appends raw JSON arguments after calls.     ║
// ║  tool_call captures prior write content only for diff presentation.    ║
// ╚══════════════════════════════════════════════════════════════════════╝

import * as path from "node:path";
import type { Component } from "@earendil-works/pi-tui";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type {
  EditToolDetails,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { formatSize, getAgentDir, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { renderBashCall, stopBashSpinner } from "./bash-display.js";
import {
  clearCompactTimers,
  CompactToolGroupCoordinator,
  stopCompactTimer,
  wrapCompactToolRenderers,
} from "./compact-mode.js";
import {
  DEFAULT_TOOL_DISPLAY_RUNTIME_CONFIG,
  loadToolDisplayRuntimeConfig,
  type ToolDisplayRuntimeConfig,
  writeToolDisplayRuntimeConfig,
} from "./config.js";
import { createToolDisplayConfigOverlay } from "./config-overlay.js";
import { renderEditDiffResult, renderWriteDiffResult } from "./diff-renderer.js";
import { disposeAll, resetDisposed } from "./disposable.js";
import {
  buildPendingEditPreviewData,
  buildPendingWritePreviewData,
  type PendingDiffPreviewData,
  readWorkspaceUtf8File,
} from "./pending-diff-preview.js";
import { extractTextOutput, toRecord } from "./render-utils.js";
import { registerThinkingLabeling } from "./thinking-label.js";
import { type CallRenderer, wrapToolCallRenderer } from "./tool-call-renderer.js";
import {
  buildEditCallSummaryText,
  buildWriteCallSummaryText,
  countWriteContentLines,
  getEditLineCount,
  getStringField,
  getToolContentArg,
  getToolPathArg,
  handleEditOrWriteResult,
  renderBashDisplayResult,
  renderReadDisplayCall,
  renderReadDisplayResult,
  textResult,
} from "./tool-summaries.js";
import { DEFAULT_TOOL_DISPLAY_CONFIG, type ToolDisplayConfig } from "./types.js";

/** Frozen display knobs. Values define the fixed package display profile. */
const CONFIG: ToolDisplayConfig = DEFAULT_TOOL_DISPLAY_CONFIG;
const CONFIG_SUBCOMMAND = "config";
const COMPACT_HIDDEN_THINKING_LABEL = "Thinking...";
/** Bounds for the write previous-content LRU cache (entry count and total UTF-8 bytes). */
const WRITE_EXECUTION_META_LIMIT = 64;
const WRITE_EXECUTION_META_MAX_BYTES = 4 * 1024 * 1024;

type RenderTheme = Parameters<NonNullable<ToolDefinition["renderResult"]>>[2];
type ResultRenderer = NonNullable<ToolDefinition["renderResult"]>;
/** Structural subset of Pi's ToolRenderContext consumed by this package. */
type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

interface WriteExecutionMeta {
  fileExistedBeforeWrite: boolean;
  previousContent?: string;
}

/** Slim metadata kept on per-row renderer state; raw previousContent stays in the bounded LRU. */
interface StoredWriteExecutionState {
  fileExistedBeforeWrite: boolean;
}

interface PendingDiffPreviewState {
  key?: string;
  data?: PendingDiffPreviewData;
}

const EDIT_PENDING_PREVIEW_STATE_KEY = "mpiToolDisplayEditPendingPreview";
const WRITE_PENDING_PREVIEW_STATE_KEY = "mpiToolDisplayWritePendingPreview";
const WRITE_EXECUTION_META_STATE_KEY = "mpiToolDisplayWriteExecutionMeta";

function getStateCarrier(
  context: ToolRenderContext | undefined,
): Record<string, unknown> | undefined {
  return context?.state && typeof context.state === "object"
    ? (context.state as Record<string, unknown>)
    : undefined;
}

function clearPendingDiffPreview(context: ToolRenderContext | undefined, stateKey: string): void {
  const carrier = getStateCarrier(context);
  if (carrier && stateKey in carrier) {
    delete carrier[stateKey];
  }
}

function resolvePendingDiffPreview(
  context: ToolRenderContext | undefined,
  stateKey: string,
  previewKey: string,
  compute: () => PendingDiffPreviewData | undefined,
): PendingDiffPreviewData | undefined {
  const carrier = getStateCarrier(context);
  if (!carrier) return compute();
  const current = carrier[stateKey];
  const state: PendingDiffPreviewState =
    current && typeof current === "object" ? (current as PendingDiffPreviewState) : {};
  carrier[stateKey] = state;
  if (state.key !== previewKey) {
    state.key = previewKey;
    state.data = compute();
  }
  return state.data;
}

function buildPendingDiffCallComponent(
  summary: Component,
  previewData: PendingDiffPreviewData | undefined,
  context: ToolRenderContext,
  theme: RenderTheme,
): Component {
  if (!context.isPartial || !previewData) return summary;
  const container = new Container();
  container.addChild(summary);
  container.addChild(new Spacer(1));
  if (previewData.notice || typeof previewData.nextContent !== "string") {
    container.addChild(
      new Text(theme.fg("warning", previewData.notice || "Preview unavailable."), 0, 0),
    );
    return container;
  }
  container.addChild(
    renderWriteDiffResult(
      previewData.nextContent,
      {
        expanded: context.expanded === true,
        expandHint: context.keyHint?.("app.tools.expand", "to expand"),
        filePath: previewData.filePath,
        previousContent: previewData.previousContent,
        fileExistedBeforeWrite: previewData.fileExistedBeforeWrite,
        headerLabel: previewData.headerLabel,
      },
      CONFIG,
      theme,
      "",
    ),
  );
  return container;
}

function previousContentBytes(meta: WriteExecutionMeta): number {
  return typeof meta.previousContent === "string"
    ? Buffer.byteLength(meta.previousContent, "utf8")
    : 0;
}

function totalPreviousContentBytes(metaByToolCallId: Map<string, WriteExecutionMeta>): number {
  let total = 0;
  for (const meta of metaByToolCallId.values()) {
    total += previousContentBytes(meta);
  }
  return total;
}

function recordWriteExecutionMeta(
  metaByToolCallId: Map<string, WriteExecutionMeta>,
  toolCallId: string,
  meta: WriteExecutionMeta,
): void {
  metaByToolCallId.delete(toolCallId);
  metaByToolCallId.set(toolCallId, meta);
  let totalBytes = totalPreviousContentBytes(metaByToolCallId);
  while (
    metaByToolCallId.size > WRITE_EXECUTION_META_LIMIT ||
    (metaByToolCallId.size > 1 && totalBytes > WRITE_EXECUTION_META_MAX_BYTES)
  ) {
    const oldest = metaByToolCallId.keys().next().value as string | undefined;
    if (oldest === undefined) return;
    const evicted = metaByToolCallId.get(oldest);
    metaByToolCallId.delete(oldest);
    if (evicted) totalBytes -= previousContentBytes(evicted);
  }
}

function getWriteExecutionMeta(
  context: ToolRenderContext | undefined,
  metaByToolCallId: Map<string, WriteExecutionMeta>,
): WriteExecutionMeta | undefined {
  if (!context) return undefined;
  const carrier = getStateCarrier(context);
  const toolCallId = context.toolCallId;
  const cached = toolCallId ? metaByToolCallId.get(toolCallId) : undefined;
  if (cached) {
    // Refresh LRU recency without duplicating raw previousContent onto per-row state.
    if (toolCallId) {
      metaByToolCallId.delete(toolCallId);
      metaByToolCallId.set(toolCallId, cached);
    }
    if (carrier) {
      const summary: StoredWriteExecutionState = {
        fileExistedBeforeWrite: cached.fileExistedBeforeWrite,
      };
      carrier[WRITE_EXECUTION_META_STATE_KEY] = summary;
    }
    return cached;
  }
  const stored = carrier ? carrier[WRITE_EXECUTION_META_STATE_KEY] : undefined;
  if (stored && typeof stored === "object") {
    const { fileExistedBeforeWrite } = stored as StoredWriteExecutionState;
    return { fileExistedBeforeWrite: fileExistedBeforeWrite === true };
  }
  return undefined;
}

interface ToolDisplayRenderer {
  renderCall: CallRenderer;
  renderResult: ResultRenderer;
}

interface ToolDisplayRendererCatalog {
  bash: ToolDisplayRenderer;
  read: ToolDisplayRenderer;
  edit: ToolDisplayRenderer;
  write: ToolDisplayRenderer;
}

function captureWritePreviousContent(
  metaByToolCallId: Map<string, WriteExecutionMeta>,
  toolCallId: string,
  cwd: string,
  input: unknown,
): void {
  const rawPath = getStringField(input, "path");
  if (!rawPath?.trim()) return;
  const existing = readWorkspaceUtf8File(cwd, rawPath);
  recordWriteExecutionMeta(metaByToolCallId, toolCallId, {
    fileExistedBeforeWrite: existing.exists,
    previousContent: existing.content,
  });
}

export function createToolDisplayRenderers(
  writeExecutionMetaByToolCallId = new Map<string, WriteExecutionMeta>(),
  /** Read per render so the settings overlay applies to later calls in the same tab. */
  readRuntimeConfig: () => ToolDisplayRuntimeConfig = () => DEFAULT_TOOL_DISPLAY_RUNTIME_CONFIG,
): ToolDisplayRendererCatalog {
  const bash: ToolDisplayRenderer = {
    renderCall: (args, theme, context) => {
      const config = readRuntimeConfig();
      return renderBashCall(
        args as never,
        theme as never,
        context as never,
        config.compactBashCallRow,
      );
    },
    renderResult: (result, options, theme, context) =>
      renderBashDisplayResult(
        result as never,
        {
          expanded: options.expanded,
          isPartial: options.isPartial,
          keyHint: context?.keyHint,
        },
        CONFIG,
        theme,
        context,
        readRuntimeConfig().compactBashCallRow,
      ),
  };
  const read: ToolDisplayRenderer = {
    renderCall: (args, theme) => renderReadDisplayCall(args, theme),
    renderResult: (result, options, theme, context) =>
      renderReadDisplayResult(
        result as never,
        {
          expanded: options.expanded,
          isPartial: options.isPartial,
          keyHint: context?.keyHint,
        },
        CONFIG,
        theme,
      ),
  };
  const edit: ToolDisplayRenderer = {
    renderCall: (args, theme, context) => {
      const summary = textResult(buildEditCallSummaryText(args, theme));
      if (!context?.isPartial) {
        clearPendingDiffPreview(context, EDIT_PENDING_PREVIEW_STATE_KEY);
        return summary;
      }
      if (!context.argsComplete) return summary;
      const previewKey = JSON.stringify({
        path: getToolPathArg(args) ?? null,
        edits: toRecord(args).edits ?? null,
        oldText: getStringField(args, "oldText") ?? null,
        newText: getStringField(args, "newText") ?? null,
      });
      const previewData = resolvePendingDiffPreview(
        context,
        EDIT_PENDING_PREVIEW_STATE_KEY,
        previewKey,
        () => buildPendingEditPreviewData(args, context.cwd),
      );
      return buildPendingDiffCallComponent(summary, previewData, context, theme);
    },
    renderResult: (result, options, theme, context) => {
      if (!options.isPartial) {
        clearPendingDiffPreview(context, EDIT_PENDING_PREVIEW_STATE_KEY);
      }
      const lineCount = getEditLineCount(context?.args);
      const { fallbackText, earlyResult } = handleEditOrWriteResult(
        result as never,
        options,
        context,
        theme,
        lineCount,
        "editing",
        "Edit failed.",
      );
      if (earlyResult) return earlyResult;
      return renderEditDiffResult(
        result.details as EditToolDetails | undefined,
        {
          expanded: options.expanded,
          expandHint: context?.keyHint?.("app.tools.expand", "to expand"),
          filePath: getToolPathArg(context?.args),
        },
        CONFIG,
        theme,
        fallbackText,
      );
    },
  };
  const write: ToolDisplayRenderer = {
    renderCall: (args, theme, context) => {
      const summary = textResult(buildWriteCallSummaryText(args, theme, formatSize));
      if (!context?.isPartial) {
        clearPendingDiffPreview(context, WRITE_PENDING_PREVIEW_STATE_KEY);
        return summary;
      }
      if (!context.argsComplete) return summary;
      const previewKey = JSON.stringify({
        path: getToolPathArg(args) ?? null,
        content: getToolContentArg(args) ?? null,
      });
      const previewData = resolvePendingDiffPreview(
        context,
        WRITE_PENDING_PREVIEW_STATE_KEY,
        previewKey,
        () => buildPendingWritePreviewData(args, context.cwd),
      );
      return buildPendingDiffCallComponent(summary, previewData, context, theme);
    },
    renderResult: (result, options, theme, context) => {
      if (!options.isPartial) {
        clearPendingDiffPreview(context, WRITE_PENDING_PREVIEW_STATE_KEY);
      }
      const content = getToolContentArg(context?.args);
      const lineCount = countWriteContentLines(content);
      const { fallbackText, earlyResult } = handleEditOrWriteResult(
        result as never,
        options,
        context,
        theme,
        lineCount,
        "writing",
        "Write failed.",
      );
      if (earlyResult) {
        if (!options.isPartial && context?.toolCallId) {
          writeExecutionMetaByToolCallId.delete(context.toolCallId);
        }
        return earlyResult;
      }
      const meta = getWriteExecutionMeta(context, writeExecutionMetaByToolCallId);
      return renderWriteDiffResult(
        content,
        {
          expanded: options.expanded,
          expandHint: context?.keyHint?.("app.tools.expand", "to expand"),
          filePath: getToolPathArg(context?.args),
          previousContent: meta?.previousContent,
          fileExistedBeforeWrite: meta?.fileExistedBeforeWrite ?? false,
        },
        CONFIG,
        theme,
        fallbackText,
      );
    },
  };
  return { bash, read, edit, write };
}

function rendererFor(
  catalog: ToolDisplayRendererCatalog,
  toolName: string,
): ToolDisplayRenderer | undefined {
  switch (toolName) {
    case "bash":
      return catalog.bash;
    case "read":
      return catalog.read;
    case "edit":
      return catalog.edit;
    case "write":
      return catalog.write;
    default:
      return undefined;
  }
}

function isSkillReadArgs(args: unknown): boolean {
  return path.basename(getToolPathArg(args) ?? "") === "SKILL.md";
}

/** Match Pi's generic formatter for unregistered tools: collapsed result text is not capped. */
const renderUnregisteredToolResult: ResultRenderer = (result) =>
  new Text(extractTextOutput(result), 0, 0);

/** `read` of `SKILL.md` uses the tool definition's native call and result renderers. */
function selectCallRenderer(
  catalog: ToolDisplayRendererCatalog,
  toolName: string,
  native: CallRenderer | undefined,
): CallRenderer | undefined {
  const custom = rendererFor(catalog, toolName)?.renderCall;
  if (toolName !== "read" || !custom || !native) return custom ?? native;
  return (args, theme, context) => (isSkillReadArgs(args) ? native : custom)(args, theme, context);
}

function selectResultRenderer(
  catalog: ToolDisplayRendererCatalog,
  toolName: string,
  native: ResultRenderer | undefined,
): ResultRenderer | undefined {
  const custom = rendererFor(catalog, toolName)?.renderResult;
  if (toolName !== "read" || !custom || !native) return custom ?? native;
  return (result, options, theme, context) =>
    (isSkillReadArgs(context.args) ? native : custom)(result, options, theme, context);
}

function loadRuntimeConfigOrThrow(agentDir: string): ToolDisplayRuntimeConfig {
  const loaded = loadToolDisplayRuntimeConfig(agentDir);
  if (!loaded.ok) {
    throw new Error(`mpi-tool-display config error (${loaded.path}): ${loaded.error}`);
  }
  return loaded.config;
}

async function openToolDisplayConfig(
  ctx: ExtensionCommandContext,
  agentDir: string,
  apply: (config: ToolDisplayRuntimeConfig) => void,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("mpi-tool-display config requires interactive UI", "error");
    return;
  }
  const loaded = loadToolDisplayRuntimeConfig(agentDir);
  if (!loaded.ok) {
    ctx.ui.notify(`mpi-tool-display config error (${loaded.path}): ${loaded.error}`, "error");
    return;
  }

  await ctx.ui.custom<void>(
    (tui, theme, _keybindings, done) =>
      createToolDisplayConfigOverlay({
        theme,
        requestRender: () => tui.requestRender(),
        done: () => done(undefined),
        configPath: loaded.path,
        initial: loaded.config,
        persist: (next) => {
          const written = writeToolDisplayRuntimeConfig(agentDir, next);
          if (!written.ok) {
            return {
              ok: false,
              error: `Failed to write ${written.path}: ${written.error}`,
            };
          }
          apply(written.config);
          return { ok: true, config: written.config };
        },
        onError: (message) => ctx.ui.notify(message, "error"),
      }),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "72%",
        maxHeight: "80%",
        margin: 1,
      },
    },
  );
}

function isTspUi(ctx: ExtensionContext | undefined): boolean {
  return (ctx?.ui as { isTsp?: unknown } | undefined)?.isTsp === true;
}

function isTspResolveContext(context: unknown): boolean {
  return (context as { isTsp?: unknown } | undefined)?.isTsp === true;
}

export default function toolDisplayExtension(pi: ExtensionAPI): void {
  // Initialize cleanup at extension activation because MixCode may load after session_start
  // registry immediately. MixCode can load an extension after session_start.
  const epoch = resetDisposed();
  const agentDir = getAgentDir();
  let runtimeConfig = loadRuntimeConfigOrThrow(agentDir);
  let tspActive = false;
  const writeExecutionMetaByToolCallId = new Map<string, WriteExecutionMeta>();
  const activeBashToolCallIds = new Set<string>();
  const clearActiveBashSpinners = (): void => {
    for (const toolCallId of activeBashToolCallIds) {
      stopBashSpinner(toolCallId);
    }
    activeBashToolCallIds.clear();
  };
  const compactGroups = new CompactToolGroupCoordinator();
  const clearActiveTimers = (): void => {
    clearActiveBashSpinners();
    clearCompactTimers();
  };
  const syncCompactGroupsFromBranch = (ctx: ExtensionContext): void => {
    const branch = ctx.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) {
      compactGroups.syncBranch(branch);
    } else {
      compactGroups.reset();
    }
  };
  const catalog = createToolDisplayRenderers(writeExecutionMetaByToolCallId, () => runtimeConfig);
  let appliedCompactThinkingLabel = false;
  const syncTspState = (ctx: ExtensionContext | undefined): boolean => {
    const nextTsp = isTspUi(ctx);
    if (nextTsp && !tspActive) {
      clearActiveTimers();
      compactGroups.reset();
      writeExecutionMetaByToolCallId.clear();
      if (appliedCompactThinkingLabel) {
        ctx?.ui?.setHiddenThinkingLabel?.(undefined);
        appliedCompactThinkingLabel = false;
      }
    }
    tspActive = nextTsp;
    return tspActive;
  };
  pi.registerToolRenderer(
    (toolName, next, resolveContext?: { readonly isTsp?: boolean }): ToolRenderers | undefined => {
      // TSP renders built-in tools and extension `renderTsp()` cards natively; wrapping here
      // would hide extension `renderTsp()` methods and degrade cards into raw ANSI rows.
      if (tspActive || isTspResolveContext(resolveContext)) {
        return next();
      }
      const native = next();
      const full: ToolRenderers = {
        renderCall: wrapToolCallRenderer(
          toolName,
          selectCallRenderer(catalog, toolName, native?.renderCall),
          () => runtimeConfig.showRawToolArguments,
        ),
        renderResult:
          selectResultRenderer(catalog, toolName, native?.renderResult) ??
          (native === undefined ? renderUnregisteredToolResult : undefined),
        renderShell: toolName === "edit" ? "default" : native?.renderShell,
      };
      return wrapCompactToolRenderers(
        toolName,
        full,
        compactGroups,
        () => runtimeConfig.compactMode,
        native,
      );
    },
  );

  const syncHiddenThinkingLabel = (ctx: ExtensionContext | undefined): void => {
    const setLabel = ctx?.ui?.setHiddenThinkingLabel;
    if (typeof setLabel !== "function") return;
    if (tspActive) {
      if (appliedCompactThinkingLabel) {
        setLabel(undefined);
        appliedCompactThinkingLabel = false;
      }
      return;
    }
    if (runtimeConfig.compactMode) {
      setLabel(COMPACT_HIDDEN_THINKING_LABEL);
      appliedCompactThinkingLabel = true;
    } else if (appliedCompactThinkingLabel) {
      setLabel(undefined);
      appliedCompactThinkingLabel = false;
    }
  };
  const applyRuntimeConfig = (next: ToolDisplayRuntimeConfig, ctx?: ExtensionContext): void => {
    const changed =
      next.compactMode !== runtimeConfig.compactMode ||
      next.compactBashCallRow !== runtimeConfig.compactBashCallRow ||
      next.showRawToolArguments !== runtimeConfig.showRawToolArguments;
    runtimeConfig = next;
    syncHiddenThinkingLabel(ctx);
    if (changed) {
      compactGroups.invalidateAll();
    }
  };
  const refreshRuntimeConfig = (ctx: ExtensionContext): void => {
    const loaded = loadToolDisplayRuntimeConfig(agentDir);
    if (!loaded.ok) {
      ctx.ui.notify(`mpi-tool-display config error (${loaded.path}): ${loaded.error}`, "error");
      return;
    }
    applyRuntimeConfig(loaded.config, ctx);
  };

  pi.registerCommand("mpi-tool-display", {
    description: "[global] Configure tool call rendering; config opens settings",
    ...({ argumentHint: "[config]" } as Record<string, unknown>),
    getArgumentCompletions: (prefix) => {
      const option = {
        value: CONFIG_SUBCOMMAND,
        label: CONFIG_SUBCOMMAND,
        description: "Open tool display settings",
      };
      return option.value.startsWith(prefix) ? [option] : null;
    },
    handler: async (args, ctx) => {
      const subcommand = args.trim().toLowerCase();
      if (subcommand !== CONFIG_SUBCOMMAND) {
        ctx.ui.notify("Usage: /mpi-tool-display config", "error");
        return;
      }
      if (syncTspState(ctx)) {
        ctx.ui.notify(
          "mpi-tool-display is inactive in Tern TSP mode (TSP uses native tool cards)",
          "info",
        );
        return;
      }
      await openToolDisplayConfig(ctx, agentDir, (next) => applyRuntimeConfig(next, ctx));
    },
  });

  pi.on("session_start", (_event, ctx) => {
    if (syncTspState(ctx)) return;
    refreshRuntimeConfig(ctx);
    syncCompactGroupsFromBranch(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    if (syncTspState(ctx)) return;
    syncCompactGroupsFromBranch(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    if (syncTspState(ctx)) return;
    syncCompactGroupsFromBranch(ctx);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    if (syncTspState(ctx)) return;
    refreshRuntimeConfig(ctx);
  });
  pi.on("message_start", (event) => {
    if (tspActive) return;
    compactGroups.onMessageStart(event.message);
  });
  pi.on("message_update", (event) => {
    if (tspActive) return;
    compactGroups.onMessageUpdate(event.message);
  });
  pi.on("message_end", (event) => {
    if (tspActive) return;
    compactGroups.onMessageEnd(event.message);
  });
  pi.on("agent_end", () => {
    if (tspActive) return;
    compactGroups.onAgentEnd();
  });
  pi.on("tool_call", (event, ctx) => {
    if (syncTspState(ctx)) return;
    if (event.toolName === "bash") {
      activeBashToolCallIds.add(event.toolCallId);
      return;
    }
    if (event.toolName === "write") {
      captureWritePreviousContent(
        writeExecutionMetaByToolCallId,
        event.toolCallId,
        ctx.cwd,
        event.input,
      );
    }
  });
  pi.on("tool_execution_end", (event) => {
    if (tspActive) return;
    stopCompactTimer(event.toolCallId);
    if (event.toolName === "bash") {
      activeBashToolCallIds.delete(event.toolCallId);
      stopBashSpinner(event.toolCallId);
    }
  });
  pi.on("agent_settled", () => {
    if (tspActive) return;
    clearActiveTimers();
    compactGroups.onAgentEnd();
  });
  pi.on("session_shutdown", (event, ctx) => {
    clearActiveTimers();
    compactGroups.reset();
    writeExecutionMetaByToolCallId.clear();
    if (appliedCompactThinkingLabel) {
      ctx?.ui?.setHiddenThinkingLabel?.(undefined);
      appliedCompactThinkingLabel = false;
    }
    tspActive = false;
    if (event.reason === "reload") disposeAll(epoch);
  });
  registerThinkingLabeling(pi, { isDisabled: () => tspActive });
}
