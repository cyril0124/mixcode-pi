import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export function configPath() {
  return join(getAgentDir(), "mpi-bg-compact.json");
}

export function readDefault(path: string): boolean {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const config = JSON.parse(source);
  if (!config || typeof config.enabled !== "boolean" || Object.keys(config).length !== 1)
    throw new Error('Expected only "enabled" (boolean).');
  return config.enabled;
}

export function saveDefault(path: string, enabled: boolean) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify({ enabled }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
