import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DEFAULT_CONFIG } from "./defaults.js";
import { TOOL_EXPOSURES } from "./types.js";

export const PROCESS_CONFIG_SCHEMA_VERSION = "0.15.0";
export const PROCESS_CONFIG_SCHEMA_URL = `https://unpkg.com/@aliou/pi-processes@${PROCESS_CONFIG_SCHEMA_VERSION}/schema.json`;
export const CONFIG_VERSION_V0100 = "0.10.0";

export function isEarlierVersion(version: string | number, target: string): boolean {
  const left = String(version).trim().split(".");
  const right = target.split(".");
  for (let i = 0; i < 3; i++) {
    const difference = Number(left[i] ?? 0) - Number(right[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

export function getShellPathError(value: unknown): string | undefined {
  if (value === "") return;
  const error =
    "Enter an absolute path to an executable file, or leave it empty for the system default.";
  if (typeof value !== "string" || !isAbsolute(value)) return error;
  try {
    if (!statSync(value).isFile()) return error;
    accessSync(value, constants.X_OK);
  } catch {
    return error;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getConfigError(config: unknown): string | undefined {
  if (!isObject(config)) return "Expected a JSON object.";
  const { version, toolExposure } = config;
  if (
    version !== undefined &&
    !(typeof version === "number" && Number.isSafeInteger(version) && version >= 0) &&
    !(typeof version === "string" && /^\d{1,15}(?:\.\d{1,15}){0,2}$/.test(version.trim()))
  ) {
    return "version must be a non-negative integer or a semantic version.";
  }
  if (toolExposure !== undefined && !TOOL_EXPOSURES.some((mode) => mode === toolExposure)) {
    return `toolExposure must be one of: ${TOOL_EXPOSURES.join(", ")}.`;
  }

  for (const [section, defaults] of Object.entries(DEFAULT_CONFIG)) {
    if (section === "toolExposure" || config[section] === undefined) continue;
    const settings = config[section];
    if (!isObject(settings)) return `${section} must be an object.`;
    for (const [field, fallback] of Object.entries(defaults)) {
      const value = settings[field];
      if (value === undefined) continue;
      const key = `${section}.${field}`;
      if (key === "execution.shellPath") {
        const error = getShellPathError(value);
        if (error) return `${key}: ${error}`;
      } else if (key === "widget.dockDefaultState") {
        if (value === "hidden" && isEarlierVersion(version ?? 0, CONFIG_VERSION_V0100)) continue;
        if (value !== "closed" && value !== "collapsed" && value !== "expanded") {
          return `${key} must be closed, collapsed or expanded.`;
        }
      } else if (typeof fallback === "boolean" && typeof value !== "boolean") {
        return `${key} must be a boolean.`;
      } else if (
        typeof fallback === "number" &&
        (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      ) {
        return `${key} must be a positive integer.`;
      }
    }
  }
}

export function getConfigFileError(path: string, config: object | null): string | undefined {
  // ConfigLoader spreads parsed JSON into an object, so [] and false can look like {}.
  if (config && Object.keys(config).some((key) => !/^\d+$/.test(key)))
    return getConfigError(config);
  try {
    return getConfigError(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !config) return;
    return String(error);
  }
}
