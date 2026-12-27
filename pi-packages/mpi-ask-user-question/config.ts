import * as fs from "node:fs";
import * as path from "node:path";

export const ASK_USER_QUESTION_CONFIG_FILENAME = "mpi-ask-user-question.json";

export type TimeoutFallbackMode = "cancel" | "first";

export interface AskUserQuestionConfig {
  /** Seconds before auto-answering when the user has not interacted. 0 disables timeout. */
  timeoutSeconds: number;
  /** Strategy when a question has no `(Recommended)` option on timeout. */
  fallback: TimeoutFallbackMode;
  $schema?: string;
}

export const DEFAULT_ASK_USER_QUESTION_CONFIG: AskUserQuestionConfig = {
  timeoutSeconds: 0,
  fallback: "cancel",
};

export type AskUserQuestionConfigLoad =
  | { readonly ok: true; readonly config: AskUserQuestionConfig; readonly path: string }
  | { readonly ok: false; readonly path: string; readonly error: string };

const ALLOWED_ROOT_KEYS = new Set<string>(["timeoutSeconds", "fallback", "$schema"]);

export function askUserQuestionConfigPath(agentDir: string): string {
  return path.join(agentDir, ASK_USER_QUESTION_CONFIG_FILENAME);
}

/** Parse and validate raw config JSON. Unknown keys or invalid values fail explicitly. */
export function parseAskUserQuestionConfig(
  raw: unknown,
):
  | { readonly ok: true; readonly config: AskUserQuestionConfig }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "config root must be an object" };
  }
  const root = raw as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      return { ok: false, error: `unknown key: ${key}` };
    }
  }

  const config: AskUserQuestionConfig = { ...DEFAULT_ASK_USER_QUESTION_CONFIG };

  if (root.timeoutSeconds !== undefined) {
    if (
      typeof root.timeoutSeconds !== "number" ||
      !Number.isInteger(root.timeoutSeconds) ||
      root.timeoutSeconds < 0
    ) {
      return { ok: false, error: "timeoutSeconds must be an integer >= 0" };
    }
    config.timeoutSeconds = root.timeoutSeconds;
  }

  if (root.fallback !== undefined) {
    if (root.fallback !== "cancel" && root.fallback !== "first") {
      return { ok: false, error: 'fallback must be "cancel" | "first"' };
    }
    config.fallback = root.fallback;
  }

  if (root.$schema !== undefined) {
    if (typeof root.$schema !== "string") {
      return { ok: false, error: "$schema must be a string" };
    }
    config.$schema = root.$schema;
  }

  return { ok: true, config };
}

/** Read `<agentDir>/mpi-ask-user-question.json`. Missing file uses defaults; invalid files fail explicitly. */
export function loadAskUserQuestionConfig(agentDir: string): AskUserQuestionConfigLoad {
  const filePath = askUserQuestionConfigPath(agentDir);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, config: { ...DEFAULT_ASK_USER_QUESTION_CONFIG }, path: filePath };
    }
    return {
      ok: false,
      path: filePath,
      error: `cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      path: filePath,
      error: `invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const checked = parseAskUserQuestionConfig(parsed);
  if (!checked.ok) {
    return { ok: false, path: filePath, error: `${filePath}: ${checked.error}` };
  }
  return { ok: true, config: checked.config, path: filePath };
}

export function writeAskUserQuestionConfig(
  agentDir: string,
  config: AskUserQuestionConfig,
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly path: string; readonly error: string } {
  const filePath = askUserQuestionConfigPath(agentDir);
  const checked = parseAskUserQuestionConfig(config);
  if (!checked.ok) {
    return { ok: false, path: filePath, error: checked.error };
  }
  const serialized: Record<string, unknown> = {
    ...(checked.config.$schema ? { $schema: checked.config.$schema } : {}),
    timeoutSeconds: checked.config.timeoutSeconds,
    fallback: checked.config.fallback,
  };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(serialized, null, 2)}\n`, "utf8");
    return { ok: true, path: filePath };
  } catch (err) {
    return {
      ok: false,
      path: filePath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
