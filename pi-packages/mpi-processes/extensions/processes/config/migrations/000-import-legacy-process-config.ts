import { existsSync } from "node:fs";
import { constants, copyFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getConfigError } from "../schema.js";

const { COPYFILE_EXCL } = constants;

// Before 0.10.0 the global settings file was named after the `process` extension.
const LEGACY_EXTENSION_NAME = "process";
const EXTENSION_NAME = "processes";

export type LegacyImportResult =
  | { kind: "imported"; legacyPath: string }
  | { kind: "skipped" }
  | { kind: "invalid"; legacyPath: string; error: string };

/**
 * Import the global 0.9.4 settings before loading processes.json. ConfigLoader only
 * runs migrations on existing files. Leave process.json intact as a backup.
 */
export async function importLegacyProcessConfig(): Promise<LegacyImportResult> {
  const agentDir = getAgentDir();
  const legacyPath = resolve(agentDir, `extensions/${LEGACY_EXTENSION_NAME}.json`);
  const currentPath = resolve(agentDir, `extensions/${EXTENSION_NAME}.json`);

  if (!existsSync(legacyPath)) return { kind: "skipped" };
  if (existsSync(currentPath)) return { kind: "skipped" };

  try {
    const raw = await readFile(legacyPath, "utf-8");
    const error = getConfigError(JSON.parse(raw));
    if (error) return { kind: "invalid", legacyPath, error };
  } catch (error) {
    return {
      kind: "invalid",
      legacyPath,
      error: (error as Error).message,
    };
  }

  // A second instance may have created processes.json since the existence check.
  try {
    await copyFile(legacyPath, currentPath, COPYFILE_EXCL);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "EEXIST") return { kind: "skipped" };
    throw error;
  }

  return { kind: "imported", legacyPath };
}
