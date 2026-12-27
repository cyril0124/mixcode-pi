import type { Static } from "typebox";
import { Type } from "typebox";

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";
export const MIN_QUESTIONS = 1;
export const MAX_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const CUSTOM_OPTION_LABEL = "Type something.";

const RESERVED_OPTION_LABELS = new Set(["other", "type something", "type something."]);

export const QuestionOptionSchema = Type.Object({
  label: Type.String({ description: "Concise option label (1-5 words)." }),
  description: Type.String({
    description: "Explanation of what this choice means or its trade-offs.",
  }),
  preview: Type.Optional(
    Type.String({
      description:
        "Optional markdown preview (code snippet, layout mockup, diagram, or config) shown side-by-side for single-select questions.",
    }),
  ),
});

export const QuestionItemSchema = Type.Object({
  question: Type.String({ description: "Clear, self-contained question for the user." }),
  header: Type.String({ description: "Short tab/chip label (1-3 words)." }),
  options: Type.Array(QuestionOptionSchema, {
    minItems: MIN_OPTIONS,
    maxItems: MAX_OPTIONS,
    description: "2-4 distinct choices. Do not include Other or Type something.",
  }),
  multiSelect: Type.Optional(
    Type.Boolean({
      description: "Allow selecting multiple options. Cannot be combined with options[].preview.",
    }),
  ),
});

export const QuestionParamsSchema = Type.Object({
  questions: Type.Array(QuestionItemSchema, {
    minItems: MIN_QUESTIONS,
    maxItems: MAX_QUESTIONS,
    description: "1-4 clarifying questions to ask in one questionnaire.",
  }),
});

export type QuestionOption = Static<typeof QuestionOptionSchema>;
export type QuestionItem = Static<typeof QuestionItemSchema>;
export type QuestionParams = Static<typeof QuestionParamsSchema>;

export interface NormalizedQuestionOption {
  readonly label: string;
  readonly description: string;
  readonly preview?: string;
}

export interface NormalizedQuestion {
  readonly question: string;
  readonly header: string;
  readonly multiSelect: boolean;
  readonly options: readonly NormalizedQuestionOption[];
}

export interface NormalizedQuestionnaire {
  readonly questions: readonly NormalizedQuestion[];
}

export const RECOMMENDED_OPTION_RE = /\s*\(Recommended\)\s*$/i;

export function isRecommendedOptionLabel(label: string): boolean {
  return RECOMMENDED_OPTION_RE.test(label);
}

export function splitRecommendedLabel(label: string): {
  readonly text: string;
  readonly recommended: boolean;
} {
  if (!RECOMMENDED_OPTION_RE.test(label)) return { text: label, recommended: false };
  const stripped = label.replace(RECOMMENDED_OPTION_RE, "").trim();
  return { text: stripped || label, recommended: true };
}

export interface QuestionAnswer {
  readonly questionIndex: number;
  readonly header: string;
  readonly question: string;
  readonly selectedOptions: readonly string[];
  readonly customText?: string;
  readonly notes?: string;
}

export interface QuestionnaireResult {
  readonly cancelled: boolean;
  readonly answers: readonly QuestionAnswer[];
  readonly globalNote?: string;
  readonly error?: string;
  readonly autoSubmitted?: boolean;
  readonly timedOut?: boolean;
  readonly timeoutSeconds?: number;
}

export interface SerializedQuestionAnswer {
  readonly questionIndex: number;
  readonly header: string;
  readonly question: string;
  readonly selectedOptions: readonly string[];
  readonly customText?: string;
  readonly notes?: string;
}

export interface AskUserQuestionDetails {
  readonly cancelled: boolean;
  readonly answers: readonly SerializedQuestionAnswer[];
  readonly globalNote?: string;
  readonly error?: string;
  readonly autoSubmitted?: boolean;
  readonly timedOut?: boolean;
  readonly timeoutSeconds?: number;
}

/** Structural Tern Surface Protocol types (duck-typed so the extension needs no MixCode-only runtime import). */
export interface TspNode {
  readonly id: string;
  readonly k: string;
  readonly p?: Record<string, unknown>;
  readonly c?: readonly TspNode[];
}

export interface TspRenderContext {
  readonly cols: number;
  readonly rows: number;
  readonly dark: boolean;
  readonly reduceMotion: boolean;
  readonly hour12: boolean;
  readonly capabilities: {
    readonly kinds: ReadonlySet<string>;
    readonly features: ReadonlySet<string>;
  };
}

export interface TspEvent {
  readonly ev: string;
  readonly sf?: string;
  readonly id?: string;
  readonly act?: string;
  readonly item?: string;
  readonly value?: unknown;
  readonly checked?: boolean;
  readonly from?: number;
  readonly to?: number;
  readonly text?: string;
  readonly cursor?: number;
  readonly len?: number;
  readonly [key: string]: unknown;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "");
}

/** Unwrap double-encoded JSON strings occasionally produced by some providers. */
export function prepareQuestionArguments(raw: unknown): QuestionParams {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw as QuestionParams;
  const record = raw as Record<string, unknown>;
  if (typeof record.questions === "string") {
    try {
      const parsed = JSON.parse(record.questions);
      if (Array.isArray(parsed)) {
        return { ...record, questions: parsed } as QuestionParams;
      }
    } catch {
      return raw as QuestionParams;
    }
  }
  return raw as QuestionParams;
}

export type ValidationOutcome =
  | { readonly ok: true; readonly data: NormalizedQuestionnaire }
  | { readonly ok: false; readonly message: string };

export function normalizeAndValidateParams(raw: unknown): ValidationOutcome {
  const prepared = prepareQuestionArguments(raw);
  if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) {
    return { ok: false, message: "Invalid parameters: expected an object with a questions array." };
  }
  const rawQuestions = (prepared as Record<string, unknown>).questions;
  if (!Array.isArray(rawQuestions)) {
    return { ok: false, message: "Invalid parameters: questions must be an array." };
  }
  if (rawQuestions.length < MIN_QUESTIONS || rawQuestions.length > MAX_QUESTIONS) {
    return {
      ok: false,
      message: `Invalid parameters: expected between ${MIN_QUESTIONS} and ${MAX_QUESTIONS} questions, got ${rawQuestions.length}.`,
    };
  }

  const questions: NormalizedQuestion[] = [];
  for (let qi = 0; qi < rawQuestions.length; qi++) {
    const item = rawQuestions[qi];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: `Question #${qi + 1} must be an object.` };
    }
    const q = item as Record<string, unknown>;
    const questionText =
      typeof q.question === "string" ? normalizeLineEndings(q.question).trim() : "";
    if (!questionText) {
      return { ok: false, message: `Question #${qi + 1} requires a non-empty question string.` };
    }
    const rawHeader = typeof q.header === "string" ? normalizeLineEndings(q.header).trim() : "";
    const header = rawHeader || `Q${qi + 1}`;
    const multiSelect = q.multiSelect === true;

    if (!Array.isArray(q.options)) {
      return { ok: false, message: `Question #${qi + 1} (${header}) requires an options array.` };
    }
    if (q.options.length < MIN_OPTIONS || q.options.length > MAX_OPTIONS) {
      return {
        ok: false,
        message: `Question #${qi + 1} (${header}) must have ${MIN_OPTIONS}-${MAX_OPTIONS} options, got ${q.options.length}.`,
      };
    }

    const seenLabels = new Set<string>();
    const options: NormalizedQuestionOption[] = [];
    for (let oi = 0; oi < q.options.length; oi++) {
      const opt = q.options[oi];
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) {
        return { ok: false, message: `Question #${qi + 1} option #${oi + 1} must be an object.` };
      }
      const o = opt as Record<string, unknown>;
      const label = typeof o.label === "string" ? normalizeLineEndings(o.label).trim() : "";
      const description =
        typeof o.description === "string" ? normalizeLineEndings(o.description).trim() : "";
      if (!label) {
        return {
          ok: false,
          message: `Question #${qi + 1} option #${oi + 1} requires a non-empty label.`,
        };
      }
      const normalizedKey = label.toLowerCase();
      if (RESERVED_OPTION_LABELS.has(normalizedKey)) {
        return {
          ok: false,
          message: `Question #${qi + 1} option "${label}" uses a reserved custom-answer label. Remove it; "${CUSTOM_OPTION_LABEL}" is appended automatically.`,
        };
      }
      if (seenLabels.has(normalizedKey)) {
        return {
          ok: false,
          message: `Question #${qi + 1} has duplicate option label "${label}".`,
        };
      }
      seenLabels.add(normalizedKey);

      const preview =
        typeof o.preview === "string" && normalizeLineEndings(o.preview).trim().length > 0
          ? normalizeLineEndings(o.preview)
          : undefined;
      if (preview && multiSelect) {
        return {
          ok: false,
          message: `Question #${qi + 1} (${header}) cannot combine multiSelect: true with options[].preview.`,
        };
      }
      options.push({
        label,
        description,
        ...(preview ? { preview } : {}),
      });
    }

    questions.push({ question: questionText, header, multiSelect, options });
  }

  return { ok: true, data: { questions } };
}
