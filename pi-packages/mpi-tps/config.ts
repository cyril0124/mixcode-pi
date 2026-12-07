import * as fs from "node:fs";
import * as path from "node:path";

export const TPS_CONFIG_FILENAME = "mpi-tps.json";

export const TPS_METRICS = ["tps", "ttft", "stall", "duration", "tokens", "cost"] as const;

export type TpsMetric = (typeof TPS_METRICS)[number];

export const DEFAULT_TPS_METRICS: readonly TpsMetric[] = ["tps", "ttft"];

export const TPS_METRIC_DESCRIPTIONS: Readonly<Record<TpsMetric, string>> = {
  tps: "Generation speed (tok/s)",
  ttft: "Time to first token (TTFT)",
  stall: "Inference pauses >=500ms (shown when >0)",
  duration: "Total turn wall-clock duration",
  tokens: "Input and output token counts",
  cost: "Blended $/M-tokens rate (shown when priced)",
};

const VALID_METRICS = new Set<string>(TPS_METRICS);
const ALLOWED_KEYS = new Set<string>(["$schema", "metrics"]);

export interface TpsConfig {
  metrics: TpsMetric[];
  /** Optional editor `$schema` reference, preserved across writes. */
  schemaRef?: string;
}

export type TpsConfigLoadResult =
  | { ok: true; path: string; config: TpsConfig; missing: boolean }
  | { ok: false; path: string; error: string };

export type TpsConfigWriteResult =
  | { ok: true; path: string; config: TpsConfig; removed: boolean }
  | { ok: false; path: string; error: string };

export function tpsConfigPath(agentDir: string): string {
  return path.join(agentDir, TPS_CONFIG_FILENAME);
}

export function isTpsMetric(value: string): value is TpsMetric {
  return VALID_METRICS.has(value);
}

export function sameMetricList(a: readonly TpsMetric[], b: readonly TpsMetric[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function parseTpsConfig(
  raw: unknown,
): { ok: true; config: TpsConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Config root must be a JSON object" };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown config key "${key}" (allowed: $schema, metrics)`,
      };
    }
  }

  let schemaRef: string | undefined;
  if ("$schema" in obj) {
    if (typeof obj.$schema !== "string" || obj.$schema.trim().length === 0) {
      return { ok: false, error: '"$schema" must be a non-empty string' };
    }
    schemaRef = obj.$schema;
  }

  if (!("metrics" in obj)) {
    return {
      ok: true,
      config: {
        metrics: [...DEFAULT_TPS_METRICS],
        ...(schemaRef !== undefined ? { schemaRef } : {}),
      },
    };
  }

  if (!Array.isArray(obj.metrics)) {
    return {
      ok: false,
      error: `"metrics" must be an array of metric names (${TPS_METRICS.join(", ")})`,
    };
  }

  const seen = new Set<string>();
  const metrics: TpsMetric[] = [];
  for (const entry of obj.metrics) {
    if (typeof entry !== "string") {
      return { ok: false, error: 'Every entry in "metrics" must be a string' };
    }
    if (!isTpsMetric(entry)) {
      return {
        ok: false,
        error: `Unknown metric "${entry}" (valid: ${TPS_METRICS.join(", ")})`,
      };
    }
    if (seen.has(entry)) {
      return { ok: false, error: `Duplicate metric "${entry}" in "metrics"` };
    }
    seen.add(entry);
    metrics.push(entry);
  }

  return {
    ok: true,
    config: {
      metrics,
      ...(schemaRef !== undefined ? { schemaRef } : {}),
    },
  };
}

export function parseMetricsArgument(
  input: string,
): { ok: true; metrics: TpsMetric[] } | { ok: false; error: string } {
  const tokens = input
    .trim()
    .split(/[\s,]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return {
      ok: false,
      error: `Missing metrics. Specify comma/space-separated names (${TPS_METRICS.join(", ")}) or "none".`,
    };
  }

  if (tokens.length === 1 && tokens[0] === "none") {
    return { ok: true, metrics: [] };
  }

  const seen = new Set<string>();
  const metrics: TpsMetric[] = [];
  for (const token of tokens) {
    if (token === "none") {
      return { ok: false, error: '"none" cannot be combined with other metrics' };
    }
    if (!isTpsMetric(token)) {
      return {
        ok: false,
        error: `Unknown metric "${token}" (valid: ${TPS_METRICS.join(", ")}, or "none")`,
      };
    }
    if (seen.has(token)) {
      return { ok: false, error: `Duplicate metric "${token}"` };
    }
    seen.add(token);
    metrics.push(token);
  }

  return { ok: true, metrics };
}

export function loadTpsConfig(agentDir: string): TpsConfigLoadResult {
  const filePath = tpsConfigPath(agentDir);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        ok: true,
        path: filePath,
        config: { metrics: [...DEFAULT_TPS_METRICS] },
        missing: true,
      };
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

  const validated = parseTpsConfig(parsedJson);
  if (!validated.ok) {
    return { ok: false, path: filePath, error: validated.error };
  }
  return { ok: true, path: filePath, config: validated.config, missing: false };
}

export function formatTpsConfig(config: TpsConfig): string {
  const out: Record<string, unknown> = {};
  if (config.schemaRef !== undefined) {
    out.$schema = config.schemaRef;
  }
  out.metrics = config.metrics;
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function writeTpsConfig(agentDir: string, config: TpsConfig): TpsConfigWriteResult {
  const validated = parseTpsConfig({
    ...(config.schemaRef !== undefined ? { $schema: config.schemaRef } : {}),
    metrics: config.metrics,
  });
  const filePath = tpsConfigPath(agentDir);
  if (!validated.ok) {
    return { ok: false, path: filePath, error: validated.error };
  }

  try {
    // Keep the agent directory tidy when resetting to defaults with no $schema header.
    if (
      validated.config.schemaRef === undefined &&
      sameMetricList(validated.config.metrics, DEFAULT_TPS_METRICS)
    ) {
      fs.rmSync(filePath, { force: true });
      return { ok: true, path: filePath, config: validated.config, removed: true };
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, formatTpsConfig(validated.config), "utf8");
    return { ok: true, path: filePath, config: validated.config, removed: false };
  } catch (error) {
    return {
      ok: false,
      path: filePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
