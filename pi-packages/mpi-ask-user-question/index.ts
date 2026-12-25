import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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

export default function mpiAskUserQuestionExtension(pi: ExtensionAPI): void {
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

      const data = validated.data;
      const result = await ctx.ui.custom<QuestionnaireResult>(
        (tui, theme, keybindings, done) =>
          new QuestionnaireDialogComponent({
            data,
            theme,
            keybindings,
            requestRender: () => tui.requestRender(),
            done,
          }),
        { overlay: false },
      );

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

export { QuestionnaireDialogComponent } from "./dialog.js";
export { formatQuestionnaireToolResult, QuestionnaireStore } from "./state.js";
export { normalizeAndValidateParams } from "./types.js";
