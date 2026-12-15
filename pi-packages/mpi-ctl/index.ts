// +---------------------------------------------------------------------------+
// |  mpi-ctl extension                                                        |
// |  Exposes the mpi-ctl skill via resources_discover, adds @tab autocomplete |
// |  + hidden <mpi-tab-references> injection, and registers /copy-session-info|
// +---------------------------------------------------------------------------+
import * as path from "node:path";
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  collectCurrentSessionInfo,
  createTabCompletionWrapper,
  formatSessionInfo,
  isMixCodeHost,
  mentionedTabTitles,
  readCurrentInstanceTabs,
  resolveTabReferences,
  TAB_REFERENCES_CUSTOM_TYPE,
} from "./tab-refs-core.js";

const SKILLS_DIR = path.join(import.meta.dirname, "skills");
const SKILL_PATH = path.join(SKILLS_DIR, "mpi-ctl", "SKILL.md");

function extractUserMessageText(
  content: string | ReadonlyArray<{ type: string; text?: string }>,
): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" && part.text ? part.text : "")).join("\n");
}

export default function mpiCtlExtension(pi: ExtensionAPI): void {
  let autocompleteRegistered = false;

  const readPeerTabs = (ctx: ExtensionContext) => {
    if (!isMixCodeHost()) return Promise.resolve([]);
    return readCurrentInstanceTabs({
      excludeSessionId: ctx.sessionManager.getSessionId(),
    });
  };

  pi.on("resources_discover", () => ({
    skillPaths: [SKILLS_DIR],
  }));

  pi.registerCommand("copy-session-info", {
    description: "Copy current session info to clipboard",
    handler: async (args, ctx) => {
      if (args.trim().length > 0) {
        ctx.ui.notify("Usage: /copy-session-info", "error");
        return;
      }

      const info = await collectCurrentSessionInfo({
        sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile(),
        sessionName: ctx.sessionManager.getSessionName(),
        cwd: ctx.cwd,
      });
      const text = formatSessionInfo(info);

      try {
        await copyToClipboard(text);
        ctx.ui.notify("Session info copied to clipboard", "info");
      } catch (error) {
        ctx.ui.notify(
          `Failed to copy session info: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    if (!isMixCodeHost() || autocompleteRegistered) return;
    autocompleteRegistered = true;
    ctx.ui.addAutocompleteProvider((base) =>
      createTabCompletionWrapper(base, () => readPeerTabs(ctx)),
    );
  });

  pi.on("input", async (event, ctx) => {
    if (!isMixCodeHost() || event.source !== "interactive" || !event.text.includes("@")) return;
    const tabs = await readPeerTabs(ctx);
    const result = await resolveTabReferences(event.text, tabs, {
      cwd: ctx.cwd,
      skillPath: SKILL_PATH,
      excludeSessionId: ctx.sessionManager.getSessionId(),
    });
    if (result.kind !== "error") return;
    ctx.ui.notify(result.message, "error");
    ctx.ui.setEditorText(event.text);
    return { action: "handled" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!isMixCodeHost()) return;
    if (event.messageType !== "user") return;
    if (!event.prompt.includes("@")) return;
    const tabs = await readPeerTabs(ctx);
    const result = await resolveTabReferences(event.prompt, tabs, {
      cwd: ctx.cwd,
      skillPath: SKILL_PATH,
      excludeSessionId: ctx.sessionManager.getSessionId(),
    });
    if (result.kind !== "ok") return;
    return {
      message: {
        customType: TAB_REFERENCES_CUSTOM_TYPE,
        content: result.content,
        display: false,
      },
    };
  });

  pi.on("context", async (event, ctx) => {
    if (!isMixCodeHost()) return;
    const candidates: Array<{
      index: number;
      text: string;
      titles: Set<string>;
      timestamp: number;
    }> = [];
    for (let i = 0; i < event.messages.length; i++) {
      const message = event.messages[i]!;
      if (message.role !== "user") continue;
      const text = extractUserMessageText(message.content);
      if (!text.includes("@")) continue;
      const titles = mentionedTabTitles(text);
      if (titles.size === 0) continue;
      candidates.push({ index: i, text, titles, timestamp: message.timestamp });
    }
    if (candidates.length === 0) return;

    const tabs = await readPeerTabs(ctx);
    if (tabs.length === 0) return;

    const peerTitles = new Set(tabs.map((tab) => tab.title));
    const matchedCandidates = candidates.filter((candidate) => {
      for (const title of candidate.titles) {
        if (peerTitles.has(title)) return true;
      }
      return false;
    });
    if (matchedCandidates.length === 0) return;

    const existingBlocks = new Set<string>();
    for (const message of event.messages) {
      if (
        message.role === "custom" &&
        message.customType === TAB_REFERENCES_CUSTOM_TYPE &&
        typeof message.content === "string"
      ) {
        existingBlocks.add(message.content);
      }
    }

    const insertions = new Map<number, { content: string; timestamp: number }>();
    const excludeSessionId = ctx.sessionManager.getSessionId();
    for (const candidate of matchedCandidates) {
      const result = await resolveTabReferences(candidate.text, tabs, {
        cwd: ctx.cwd,
        skillPath: SKILL_PATH,
        excludeSessionId,
      });
      if (result.kind !== "ok" || existingBlocks.has(result.content)) continue;
      existingBlocks.add(result.content);
      insertions.set(candidate.index, { content: result.content, timestamp: candidate.timestamp });
    }
    if (insertions.size === 0) return;

    const messages: typeof event.messages = [];
    for (let i = 0; i < event.messages.length; i++) {
      messages.push(event.messages[i]!);
      const insert = insertions.get(i);
      if (insert) {
        messages.push({
          role: "custom",
          customType: TAB_REFERENCES_CUSTOM_TYPE,
          content: insert.content,
          display: false,
          timestamp: insert.timestamp,
        });
      }
    }
    return { messages };
  });
}
