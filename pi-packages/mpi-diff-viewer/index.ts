import {
  isEditToolResult,
  isWriteToolResult,
  type ExtensionCommandContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { DiffViewer } from "./diff-viewer.js";
import { composeReviewPrompt, type ReviewDraft } from "./review.js";
import {
  buildGitDiffAsync,
  buildSessionDiff,
  DIRECT_MOD_ENTRY_TYPE,
  FILE_MOD_ENTRY_TYPE,
  type DirectModEntry,
  type FileModEntry,
  type SessionDiff,
  type SessionEntry,
} from "./session-diff.js";

const DIFF_HELP_TEXT = [
  "Usage: /diff [last|N|N-M|<git-ref>|help|--help|-h]",
  "",
  "  /diff         Show all file modifications in this session",
  "  /diff last    Last user turn (= /diff 1, alias: /dl)",
  "  /diff N       Nth-to-last user turn",
  "  /diff N-M     Range between Nth-to-last and Mth-to-last turns",
  "  /diff HEAD    Uncommitted tracked text changes against HEAD",
  "  /diff <ref>   Tracked text changes against a Git ref (e.g. refs/heads/last)",
  "  /diff help    Show this usage (--help, -h)",
].join("\n");

function isHelpArg(value: string): boolean {
  return value === "help" || value === "--help" || value === "-h";
}

function userMessageIndexes(entries: SessionEntry[]): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < entries.length; index++) {
    if (entries[index]?.type === "message" && entries[index]?.message?.role === "user") {
      indexes.push(index);
    }
  }
  return indexes;
}

function getRangeTurnSlice(
  entries: SessionEntry[],
  first: number,
  last: number,
): { baseline: SessionEntry[]; scope: SessionEntry[] } {
  const indexes = userMessageIndexes(entries);
  const farthest = Math.max(first, last);
  const nearest = Math.min(first, last);
  if (nearest < 1 || farthest > indexes.length) return { baseline: [], scope: [] };
  const start = indexes[indexes.length - farthest]!;
  const end = nearest > 1 ? indexes[indexes.length - nearest + 1]! : entries.length;
  return { baseline: entries.slice(0, start), scope: entries.slice(start, end) };
}

async function openDiff(
  diff: SessionDiff,
  ctx: Pick<ExtensionCommandContext, "ui">,
  emptyMessage: string,
  title = "SESSION DIFF",
): Promise<void> {
  if (diff.trackedFiles === 0) {
    ctx.ui.notify(emptyMessage, "info");
    return;
  }
  if (diff.files.length === 0) {
    ctx.ui.notify("Files were modified but have no text changes to display.", "info");
    return;
  }

  const review = await ctx.ui.custom<ReviewDraft | undefined>(
    (tui, theme, _keybindings, done) => new DiffViewer({ tui, theme, diff, title, done }),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "100%",
        maxHeight: "100%",
        minWidth: 40,
      },
    },
  );
  if (!review) return;
  const prompt = composeReviewPrompt(review);
  const existing = ctx.ui.getEditorText?.() ?? "";
  ctx.ui.setEditorText(existing.trim() ? `${existing.replace(/\s*$/, "")}\n\n${prompt}` : prompt);
  ctx.ui.notify("Inserted review feedback into the editor.", "info");
}

async function showDiff(
  entries: SessionEntry[],
  cwd: string,
  ctx: Pick<ExtensionCommandContext, "ui">,
  baselineEntries: SessionEntry[] = [],
): Promise<void> {
  if (entries.length === 0) {
    ctx.ui.notify("No entries found for the specified range.", "info");
    return;
  }
  await openDiff(
    buildSessionDiff(entries, cwd, baselineEntries),
    ctx,
    "No file modifications found in this session.",
    "SESSION DIFF",
  );
}

async function showGitDiff(
  cwd: string,
  ref: string,
  ctx: Pick<ExtensionCommandContext, "ui">,
): Promise<void> {
  let diff: SessionDiff;
  try {
    diff = await buildGitDiffAsync(cwd, ref);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(message, "error");
    return;
  }
  await openDiff(diff, ctx, `No file modifications found against ${ref}.`, `GIT DIFF ${ref}`);
}

const extension: ExtensionFactory = (pi) => {
  pi.on("tool_result", (event) => {
    if (event.isError) return;

    if (isWriteToolResult(event)) {
      const { path, content } = event.input;
      if (typeof path !== "string" || typeof content !== "string") return;
      if (event.parentToolCallId) {
        pi.appendEntry(FILE_MOD_ENTRY_TYPE, { kind: "write", path, content } satisfies FileModEntry);
      } else {
        pi.appendEntry(DIRECT_MOD_ENTRY_TYPE, { toolCallId: event.toolCallId } satisfies DirectModEntry);
      }
      return;
    }

    if (isEditToolResult(event)) {
      const path = event.input.path;
      const patch = event.details?.patch;
      if (typeof path !== "string" || typeof patch !== "string" || !patch) return;
      if (event.parentToolCallId) {
        pi.appendEntry(FILE_MOD_ENTRY_TYPE, { kind: "edit", path, patch } satisfies FileModEntry);
      } else {
        pi.appendEntry(DIRECT_MOD_ENTRY_TYPE, { toolCallId: event.toolCallId } satisfies DirectModEntry);
      }
    }
  });

  pi.registerCommand("diff", {
    description: "Show session or git file changes in the built-in diff viewer",
    ...({ argumentHint: "[last|N|N-M|<git-ref>|help]" } as Record<string, unknown>),
    getArgumentCompletions: (prefix: string) => {
      const items = [
        { value: "last", label: "last", description: "Last turn (= /diff 1)" },
        { value: "1", label: "1", description: "Last turn" },
        { value: "2", label: "2", description: "2nd-to-last turn" },
        { value: "3", label: "3", description: "3rd-to-last turn" },
        { value: "HEAD", label: "HEAD", description: "Uncommitted text changes against HEAD" },
        { value: "help", label: "help", description: "Show /diff usage" },
      ];
      return items.filter((item) => item.value.startsWith(prefix));
    },
    handler: async (args, ctx) => {
      const value = (args ?? "").trim();
      if (isHelpArg(value)) {
        ctx.ui.notify(DIFF_HELP_TEXT, "info");
        return;
      }

      const entries = ctx.sessionManager.getBranch() as unknown as SessionEntry[];
      let scope: SessionEntry[];
      let baseline: SessionEntry[] = [];

      if (!value) scope = entries;
      else if (value === "last") {
        ({ baseline, scope } = getRangeTurnSlice(entries, 1, 1));
      } else if (/^\d+$/.test(value)) {
        const n = Number(value);
        ({ baseline, scope } = getRangeTurnSlice(entries, n, n));
      } else if (/^\d+-\d+$/.test(value)) {
        const [first, last] = value.split("-").map(Number);
        ({ baseline, scope } = getRangeTurnSlice(entries, first!, last!));
      } else {
        await showGitDiff(ctx.cwd, value, ctx);
        return;
      }

      await showDiff(scope, ctx.cwd, ctx, baseline);
    },
  });

  pi.registerCommand("dl", {
    description: "Show file changes from the last turn (alias for /diff last)",
    handler: async (_args, ctx) => {
      const entries = ctx.sessionManager.getBranch() as unknown as SessionEntry[];
      const { baseline, scope } = getRangeTurnSlice(entries, 1, 1);
      await showDiff(scope, ctx.cwd, ctx, baseline);
    },
  });
};

export default extension;
