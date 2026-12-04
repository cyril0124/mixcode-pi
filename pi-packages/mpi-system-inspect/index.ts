import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  type EditorFlagRequest,
  openInExternalEditor,
  parseStrictEditorFlag,
  resolveOutputEditor,
} from "./editor.js";
import { renderSystemPromptText } from "./system-prompt.js";
import { renderSystemToolsText } from "./system-tools.js";

const SYSTEM_PROMPT_USAGE = "Usage: /system-prompt [--editor[=<cmd>|false]]";
const SYSTEM_TOOLS_USAGE = "Usage: /system-tools [--editor[=<cmd>|false]]";

function isHelpArg(args: string): boolean {
  const trimmed = args.trim();
  return trimmed === "help" || trimmed === "--help" || trimmed === "-h";
}

async function showInspectionOutput(
  pi: Pick<ExtensionAPI, "getSettings">,
  ctx: ExtensionCommandContext,
  text: string,
  options: { title: string; filename: string; request?: EditorFlagRequest },
): Promise<void> {
  let editor: string | undefined;
  if (!options.request?.editorDisabled) {
    const configured = pi.getSettings().externalEditor;
    editor =
      options.request?.editor ||
      resolveOutputEditor(typeof configured === "string" ? configured : undefined);
  }

  if (editor) {
    if (!ctx.hasUI) {
      ctx.ui.notify(`Cannot launch external editor "${editor}" without interactive UI.`, "error");
      return;
    }
    const result = await openInExternalEditor(ctx, editor, text, options.filename);
    if (!result.ok) {
      ctx.ui.notify(`External editor "${editor}" exited with an error.`, "error");
    }
    return;
  }

  if (!ctx.hasUI) {
    ctx.ui.notify(text, "info");
    return;
  }
  await ctx.ui.editor(options.title, text);
}

const extension: ExtensionFactory = (pi: ExtensionAPI) => {
  pi.registerCommand("system-prompt", {
    description: "Show the active agent system prompt",
    handler: async (args, ctx) => {
      if (isHelpArg(args)) {
        ctx.ui.notify(
          `${SYSTEM_PROMPT_USAGE} — Show the effective system prompt and its section token breakdown.`,
          "info",
        );
        return;
      }

      const request = parseStrictEditorFlag(args);
      if (!request) {
        ctx.ui.notify(SYSTEM_PROMPT_USAGE, "error");
        return;
      }

      const messages = ctx.sessionManager.buildSessionProjection().messages;
      const text = renderSystemPromptText(messages, ctx.getSystemPrompt());
      await showInspectionOutput(pi, ctx, text, {
        title: "System Prompt",
        filename: "system-prompt.md",
        request,
      });
    },
  });

  pi.registerCommand("system-tools", {
    description: "Show the active agent tools",
    handler: async (args, ctx) => {
      if (isHelpArg(args)) {
        ctx.ui.notify(
          `${SYSTEM_TOOLS_USAGE} — Show every active tool definition and its token breakdown.`,
          "info",
        );
        return;
      }

      const request = parseStrictEditorFlag(args);
      if (!request) {
        ctx.ui.notify(SYSTEM_TOOLS_USAGE, "error");
        return;
      }

      const activeNames = new Set(pi.getActiveTools());
      const activeTools = pi.getAllTools().filter((tool) => activeNames.has(tool.name));
      const text = renderSystemToolsText(activeTools);
      await showInspectionOutput(pi, ctx, text, {
        title: "System Tools",
        filename: "system-tools.md",
        request,
      });
    },
  });
};

export default extension;
