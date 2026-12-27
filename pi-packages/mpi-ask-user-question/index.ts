import * as path from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
  type AskUserQuestionConfig,
  askUserQuestionConfigPath,
  loadAskUserQuestionConfig,
  parseAskUserQuestionConfig,
  type TimeoutFallbackMode,
  writeAskUserQuestionConfig,
} from "./config.js";
import { AskUserQuestionConfigOverlay } from "./config-overlay.js";
import { QuestionnaireDialogComponent } from "./dialog.js";
import { formatQuestionnaireToolResult } from "./state.js";
import { renderAskCall, renderAskResult } from "./transcript.js";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  CUSTOM_OPTION_LABEL,
  MAX_OPTIONS,
  MAX_QUESTIONS,
  MIN_OPTIONS,
  type NormalizedQuestionnaire,
  normalizeAndValidateParams,
  prepareQuestionArguments,
  type QuestionAnswer,
  type QuestionnaireResult,
  QuestionParamsSchema,
} from "./types.js";

const PROMPT_SNIPPET = `Ask the user up to ${MAX_QUESTIONS} structured questions (${MIN_OPTIONS}-${MAX_OPTIONS} options each) when requirements are ambiguous`;

const PROMPT_GUIDELINES: string[] = [
  `Use ${ASK_USER_QUESTION_TOOL_NAME} whenever requirements are underspecified and concrete user decisions are needed — ask up to ${MAX_QUESTIONS} questions per call.`,
  `Each question must provide ${MIN_OPTIONS}-${MAX_OPTIONS} options with concise labels and descriptions. "${CUSTOM_OPTION_LABEL}" is appended automatically; do not author "Other" or "${CUSTOM_OPTION_LABEL}" yourself.`,
  `Set multiSelect: true when multiple options may apply. Provide options[].preview markdown when visual side-by-side comparison helps (single-select only). Put a recommended option first with "(Recommended)" appended to its label.`,
  `Group clarifying questions into one invocation rather than calling ${ASK_USER_QUESTION_TOOL_NAME} back-to-back.`,
];

const TOOL_DESCRIPTION = `Ask the user 1-${MAX_QUESTIONS} structured clarifying questions with native TUI and Tern TSP rendering. Users can choose preset options or write a custom reply.`;

/** Sequential fallback using built-in select/input primitives for RPC hosts without custom UI. */
async function runDialogPrimitiveFallback(
  ui: ExtensionContext["ui"],
  data: NormalizedQuestionnaire,
): Promise<QuestionnaireResult> {
  const answers: QuestionAnswer[] = [];
  for (let qi = 0; qi < data.questions.length; qi++) {
    const q = data.questions[qi]!;
    if (q.multiSelect) {
      const optionLines = q.options
        .map((o, idx) => `${idx + 1}. ${o.label} — ${o.description}`)
        .join("\n");
      const raw = await ui.input(
        `${q.header}: ${q.question}\n${optionLines}\nEnter comma-separated option numbers (e.g. 1,3) or custom text:`,
        "1,2",
      );
      if (raw === undefined) return { cancelled: true, answers: [] };
      const selected: string[] = [];
      const customParts: string[] = [];
      for (const token of raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)) {
        const idx = Number.parseInt(token, 10) - 1;
        if (/^\d+$/.test(token) && idx >= 0 && idx < q.options.length) {
          selected.push(q.options[idx]!.label);
        } else {
          customParts.push(token);
        }
      }
      answers.push({
        questionIndex: qi,
        header: q.header,
        question: q.question,
        selectedOptions: selected,
        ...(customParts.length > 0 ? { customText: customParts.join(", ") } : {}),
      });
      continue;
    }

    const choices = [
      ...q.options.map((o) => (o.description ? `${o.label} — ${o.description}` : o.label)),
      CUSTOM_OPTION_LABEL,
    ];
    const picked = await ui.select(`${q.header}: ${q.question}`, choices);
    if (picked === undefined) return { cancelled: true, answers: [] };
    if (picked === CUSTOM_OPTION_LABEL) {
      const custom = await ui.input(`${q.header}: ${q.question}`, "Type your answer...");
      if (custom === undefined) return { cancelled: true, answers: [] };
      answers.push({
        questionIndex: qi,
        header: q.header,
        question: q.question,
        selectedOptions: [],
        customText: custom.trim(),
      });
    } else {
      const idx = choices.indexOf(picked);
      const label = idx >= 0 && idx < q.options.length ? q.options[idx]!.label : picked;
      answers.push({
        questionIndex: qi,
        header: q.header,
        question: q.question,
        selectedOptions: [label],
      });
    }
  }
  return { cancelled: false, answers };
}

const COMMAND_NAME = "ask-user-question";
const COMMAND_USAGE =
  "Usage: /ask-user-question [status|config|timeout <seconds|off>|fallback <cancel|first>|help]";

const COMMAND_COMPLETIONS = [
  { value: "status", label: "status", description: "Show current timeout configuration" },
  { value: "config", label: "config", description: "Open interactive configuration overlay" },
  { value: "timeout", label: "timeout", description: "Set timeout seconds or off (0)" },
  {
    value: "fallback",
    label: "fallback",
    description: "Set no-recommended fallback (cancel|first)",
  },
  { value: "help", label: "help", description: "Show command usage" },
];

function formatStatusLine(config: AskUserQuestionConfig, filePath: string): string {
  const timeoutText = config.timeoutSeconds > 0 ? `${config.timeoutSeconds}s` : "off (0s)";
  return `ask_user_question: timeout=${timeoutText}, fallback=${config.fallback} — ${filePath}`;
}

function parseTimeoutArgument(raw: string): number | undefined {
  const normalized = raw.toLowerCase();
  if (normalized === "off" || normalized === "none" || normalized === "disable") return 0;
  if (!/^\d+$/.test(normalized)) return undefined;
  return Number.parseInt(normalized, 10);
}

async function openConfigOverlay(
  ctx: ExtensionCommandContext,
  initial: AskUserQuestionConfig,
  agentDir: string,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/ask-user-question config requires an interactive UI.", "error");
    return;
  }
  await ctx.ui.custom(
    (tui, theme, _keybindings, done) =>
      new AskUserQuestionConfigOverlay({
        theme,
        requestRender: () => tui.requestRender(),
        done: () => done(undefined),
        configPath: askUserQuestionConfigPath(agentDir),
        initial,
        persist: (next) => {
          const checked = parseAskUserQuestionConfig(next);
          if (!checked.ok) return { ok: false as const, error: checked.error };
          const written = writeAskUserQuestionConfig(agentDir, checked.config);
          if (!written.ok) return { ok: false as const, error: written.error };
          return { ok: true as const, config: checked.config };
        },
        onError: (message) => ctx.ui.notify(message, "error"),
      }),
    { overlay: false },
  );
}

export default function mpiAskUserQuestionExtension(pi: ExtensionAPI): void {
  pi.on?.("resources_discover", () => ({
    skillPaths: [path.join(import.meta.dirname, "skills")],
  }));

  pi.registerCommand?.(COMMAND_NAME, {
    description: "Configure ask_user_question timeout auto-answer settings",
    ...({
      argumentHint: "[status|config|timeout <seconds|off>|fallback <cancel|first>|help]",
    } as Record<string, unknown>),
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trimStart();
      if (trimmed.startsWith("fallback ")) {
        const sub = trimmed.slice("fallback ".length).trimStart();
        const opts = [
          {
            value: "fallback cancel",
            label: "cancel",
            description: "Cancel when no (Recommended) option",
          },
          {
            value: "fallback first",
            label: "first",
            description: "Select option 1 when no (Recommended) option",
          },
        ].filter((item) => item.label.startsWith(sub) && item.label !== sub);
        return opts.length > 0 ? opts : null;
      }
      if (trimmed.startsWith("timeout ")) {
        const sub = trimmed.slice("timeout ".length).trimStart();
        const opts = ["off", "30", "60", "120", "300"]
          .map((v) => ({
            value: `timeout ${v}`,
            label: v,
            description: v === "off" ? "Disable timeout (0s)" : `Auto-select after ${v}s idle`,
          }))
          .filter((item) => item.label.startsWith(sub) && item.label !== sub);
        return opts.length > 0 ? opts : null;
      }
      const filtered = COMMAND_COMPLETIONS.filter(
        (item) => item.value.startsWith(trimmed) && item.value !== trimmed,
      );
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const subcommand = (tokens[0] ?? "status").toLowerCase();

      if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
        ctx.ui.notify(COMMAND_USAGE, "info");
        return;
      }

      const agentDir = getAgentDir();
      const loaded = loadAskUserQuestionConfig(agentDir);
      if (!loaded.ok) {
        ctx.ui.notify(loaded.error, "error");
        return;
      }

      if (subcommand === "status" && tokens.length <= 1) {
        ctx.ui.notify(formatStatusLine(loaded.config, loaded.path), "info");
        return;
      }

      if (subcommand === "config" && tokens.length === 1) {
        await openConfigOverlay(ctx, loaded.config, agentDir);
        return;
      }

      if (subcommand === "timeout" && tokens.length === 2) {
        const seconds = parseTimeoutArgument(tokens[1]!);
        if (seconds === undefined) {
          ctx.ui.notify("timeout must be an integer >= 0 or 'off'.", "error");
          return;
        }
        const next: AskUserQuestionConfig = { ...loaded.config, timeoutSeconds: seconds };
        const written = writeAskUserQuestionConfig(agentDir, next);
        if (!written.ok) {
          ctx.ui.notify(written.error, "error");
          return;
        }
        ctx.ui.notify(formatStatusLine(next, written.path), "info");
        return;
      }

      if (subcommand === "fallback" && tokens.length === 2) {
        const raw = tokens[1]!.toLowerCase();
        if (raw !== "cancel" && raw !== "first") {
          ctx.ui.notify('fallback must be "cancel" or "first".', "error");
          return;
        }
        const next: AskUserQuestionConfig = {
          ...loaded.config,
          fallback: raw as TimeoutFallbackMode,
        };
        const written = writeAskUserQuestionConfig(agentDir, next);
        if (!written.ok) {
          ctx.ui.notify(written.error, "error");
          return;
        }
        ctx.ui.notify(formatStatusLine(next, written.path), "info");
        return;
      }

      ctx.ui.notify(COMMAND_USAGE, "error");
    },
  });

  pi.registerTool({
    name: ASK_USER_QUESTION_TOOL_NAME,
    label: "Ask User Question",
    exposure: "model-only",
    description: TOOL_DESCRIPTION,
    promptSnippet: PROMPT_SNIPPET,
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: QuestionParamsSchema,
    prepareArguments: prepareQuestionArguments,
    renderCall: (args, theme) => renderAskCall(args, theme),
    renderResult: (result, { expanded }, theme, context) =>
      renderAskResult(result, theme, { expanded, isError: context?.isError ?? false }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const validated = normalizeAndValidateParams(params);
      if (!validated.ok) {
        return formatQuestionnaireToolResult({
          cancelled: true,
          answers: [],
          error: validated.message,
        });
      }

      if (!ctx.hasUI) {
        return formatQuestionnaireToolResult({
          cancelled: true,
          answers: [],
          error: "Error: UI not available (running in non-interactive mode).",
        });
      }

      const loadedConfig = loadAskUserQuestionConfig(getAgentDir());
      let timeoutSeconds = 0;
      let timeoutFallback: TimeoutFallbackMode = "cancel";
      if (loadedConfig.ok) {
        timeoutSeconds = loadedConfig.config.timeoutSeconds;
        timeoutFallback = loadedConfig.config.fallback;
      } else {
        ctx.ui.notify?.(loadedConfig.error, "error");
      }

      const data = validated.data;
      let dialogRef: QuestionnaireDialogComponent | undefined;
      let result: QuestionnaireResult | undefined;
      try {
        result = await ctx.ui.custom<QuestionnaireResult>(
          (tui, theme, keybindings, done) => {
            dialogRef = new QuestionnaireDialogComponent({
              data,
              theme,
              keybindings,
              requestRender: () => tui.requestRender(),
              done,
              timeoutSeconds,
              timeoutFallback,
            });
            return dialogRef;
          },
          { overlay: false },
        );
      } finally {
        dialogRef?.dispose();
      }

      if (result === undefined) {
        if (typeof ctx.ui.select === "function" && typeof ctx.ui.input === "function") {
          const fallback = await runDialogPrimitiveFallback(ctx.ui, data);
          return formatQuestionnaireToolResult(fallback);
        }
        return formatQuestionnaireToolResult({
          cancelled: true,
          answers: [],
          error:
            "Error: host cannot render the questionnaire UI. Ask the user in plain text instead.",
        });
      }

      return formatQuestionnaireToolResult(result);
    },
  });
}

export {
  type AskUserQuestionConfig,
  askUserQuestionConfigPath,
  DEFAULT_ASK_USER_QUESTION_CONFIG,
  loadAskUserQuestionConfig,
  parseAskUserQuestionConfig,
  type TimeoutFallbackMode,
  writeAskUserQuestionConfig,
} from "./config.js";
export { AskUserQuestionConfigOverlay } from "./config-overlay.js";
export { QuestionnaireDialogComponent } from "./dialog.js";
export { formatQuestionnaireToolResult, QuestionnaireStore } from "./state.js";
export { normalizeAndValidateParams } from "./types.js";
