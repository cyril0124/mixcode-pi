/**
 * Load and validate `<agentDir>/mpi-auto-rename.json`
 * (optional `model` / `thinking` / `onFirstMessage` / `maxContextChars`).
 * Pure Node — no Bun APIs.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const AUTO_RENAME_CONFIG_FILENAME = "mpi-auto-rename.json";
export const AUTO_RENAME_INHERIT = "inherit";
export const DEFAULT_MAX_CONTEXT_CHARS = 4000;
export const AUTO_RENAME_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const VALID_THINKING_LEVELS = new Set<string>([
  AUTO_RENAME_INHERIT,
  ...AUTO_RENAME_THINKING_LEVELS,
]);
const VALID_THINKING_LABEL = [...VALID_THINKING_LEVELS].join(", ");
const ALLOWED_CONFIG_KEYS = new Set<string>([
  "$schema",
  "model",
  "thinking",
  "onFirstMessage",
  "maxContextChars",
]);
const ALLOWED_KEYS_LABEL = [...ALLOWED_CONFIG_KEYS].join(", ");

export type AutoRenameConfig = {
  /** `provider/modelId`; omit or "inherit" = use active session model. */
  model?: string;
  /** Thinking level; omit or "inherit" = use active session thinking. */
  thinking?: string;
  /** If true, generate a title when the session's first user message is sent. */
  onFirstMessage?: boolean;
  /** Conversation excerpt budget in characters; omit = DEFAULT_MAX_CONTEXT_CHARS. */
  maxContextChars?: number;
  /** Editor `$schema` reference; ignored by behavior, preserved on write. */
  schemaRef?: string;
};

export function autoRenameConfigPath(agentDir: string): string {
  return path.join(agentDir, AUTO_RENAME_CONFIG_FILENAME);
}

export type AutoRenameConfigParseResult =
  | { ok: true; config: AutoRenameConfig }
  | { ok: false; error: string };

export type AutoRenameConfigLoad =
  | { ok: true; path: string; config: AutoRenameConfig }
  | { ok: false; path: string; error: string };

/** Strict parser for `mpi-auto-rename.json`: rejects unknown keys and invalid field types/values. */
export function parseAutoRenameConfig(raw: unknown): AutoRenameConfigParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Config root must be a JSON object" };
  }

  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown config key "${key}" (allowed: ${ALLOWED_KEYS_LABEL})`,
      };
    }
  }

  const config: AutoRenameConfig = {};

  if (source.$schema !== undefined) {
    if (typeof source.$schema !== "string" || !source.$schema.trim()) {
      return { ok: false, error: '"$schema" must be a non-empty string' };
    }
    config.schemaRef = source.$schema;
  }

  if (source.model !== undefined) {
    if (typeof source.model !== "string" || !source.model.trim()) {
      return { ok: false, error: '"model" must be "inherit" or "provider/modelId"' };
    }
    const model = source.model.trim();
    if (model !== AUTO_RENAME_INHERIT && !parseAutoRenameModelRef(model)) {
      return {
        ok: false,
        error: `Invalid "model" value "${model}": must be "inherit" or "provider/modelId"`,
      };
    }
    config.model = model;
  }

  if (source.thinking !== undefined) {
    if (typeof source.thinking !== "string" || !source.thinking.trim()) {
      return {
        ok: false,
        error: `"thinking" must be one of: ${VALID_THINKING_LABEL}`,
      };
    }
    const thinking = source.thinking.trim();
    if (!VALID_THINKING_LEVELS.has(thinking)) {
      return {
        ok: false,
        error: `Invalid "thinking" value "${thinking}" (valid: ${VALID_THINKING_LABEL})`,
      };
    }
    config.thinking = thinking;
  }

  if (source.onFirstMessage !== undefined) {
    if (typeof source.onFirstMessage !== "boolean") {
      return { ok: false, error: '"onFirstMessage" must be a boolean' };
    }
    config.onFirstMessage = source.onFirstMessage;
  }

  if (source.maxContextChars !== undefined) {
    if (
      typeof source.maxContextChars !== "number" ||
      !Number.isInteger(source.maxContextChars) ||
      source.maxContextChars <= 0
    ) {
      return { ok: false, error: '"maxContextChars" must be a positive integer' };
    }
    config.maxContextChars = source.maxContextChars;
  }

  return { ok: true, config };
}

export function resolveMaxContextChars(config?: Pick<AutoRenameConfig, "maxContextChars">): number {
  return config?.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
}

export function loadAutoRenameConfig(agentDir: string): AutoRenameConfigLoad {
  const filePath = autoRenameConfigPath(agentDir);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, path: filePath, config: {} };
    }
    return {
      ok: false,
      path: filePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch (error) {
    return {
      ok: false,
      path: filePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const checked = parseAutoRenameConfig(parsedJson);
  if (!checked.ok) {
    return { ok: false, path: filePath, error: checked.error };
  }
  return { ok: true, path: filePath, config: checked.config };
}

function toSerializedConfig(config: AutoRenameConfig): Record<string, unknown> {
  // Serialize explicitly so schemaRef is written under its on-disk `$schema` key.
  const { schemaRef, ...fields } = config;
  return { ...(schemaRef !== undefined ? { $schema: schemaRef } : {}), ...fields };
}

export function formatAutoRenameConfig(config: AutoRenameConfig): string {
  return `${JSON.stringify(toSerializedConfig(config), null, 2)}\n`;
}

export function writeAutoRenameConfig(
  agentDir: string,
  config: AutoRenameConfig,
): { ok: true; path: string } | { ok: false; path: string; error: string } {
  const filePath = autoRenameConfigPath(agentDir);
  const checked = parseAutoRenameConfig(toSerializedConfig(config));
  if (!checked.ok) {
    return { ok: false, path: filePath, error: checked.error };
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, formatAutoRenameConfig(checked.config), "utf8");
    return { ok: true, path: filePath };
  } catch (error) {
    return {
      ok: false,
      path: filePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Parse `provider/modelId`; rejects bare ids, whitespace-only parts, and trailing slashes. */
export function parseAutoRenameModelRef(
  ref: string,
): { provider: string; modelId: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash).trim();
  const modelId = trimmed.slice(slash + 1).trim();
  if (!provider || !modelId) return undefined;
  return { provider, modelId };
}

/**
 * Resolve rename model + thinking. Unset / inherit fields fall back to the session.
 */
export function resolveAutoRenameTarget(
  active: { provider: string; modelId: string; thinkingLevel: string },
  config?: Pick<AutoRenameConfig, "model" | "thinking">,
): { provider: string; modelId: string; thinkingLevel: string } {
  let provider = active.provider;
  let modelId = active.modelId;
  let thinkingLevel = active.thinkingLevel;
  if (config?.model && config.model !== AUTO_RENAME_INHERIT) {
    const parsed = parseAutoRenameModelRef(config.model);
    if (parsed) {
      provider = parsed.provider;
      modelId = parsed.modelId;
    }
  }
  if (config?.thinking && config.thinking !== AUTO_RENAME_INHERIT) {
    thinkingLevel = config.thinking;
  }
  return { provider, modelId, thinkingLevel };
}
