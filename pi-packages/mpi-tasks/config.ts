import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

function readConfig(file: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const config = JSON.parse(raw);
    if (config && typeof config === "object" && !Array.isArray(config)) return config;
  } catch {
    throw new Error("Invalid JSON in " + file);
  }
  throw new Error("Expected a JSON object in " + file);
}

export function loadConfig(cwd: string, agentDir: string) {
  const raw = {
    ...readConfig(join(agentDir, "tasks-config.json")),
    ...readConfig(join(cwd, ".pi", "tasks-config.json")),
  };
  const {
    taskScope = "session",
    reminders = true,
    hideAfterSeconds = raw.autoClearCompleted === "never" ? -1 : 60,
  } = raw;
  if (
    taskScope !== "session" &&
    taskScope !== "session-global" &&
    taskScope !== "project" &&
    taskScope !== "memory"
  )
    throw new Error("Invalid taskScope in tasks-config.json");
  if (typeof reminders !== "boolean")
    throw new Error("reminders must be a boolean in tasks-config.json");
  if (
    typeof hideAfterSeconds !== "number" ||
    !Number.isInteger(hideAfterSeconds) ||
    hideAfterSeconds < -1 ||
    hideAfterSeconds > 86400
  )
    throw new Error("hideAfterSeconds must be an integer from -1 to 86400 in tasks-config.json");
  return { taskScope, reminders, hideAfterSeconds } as const;
}

export async function upstreamEnabled(agentDir: string) {
  const cwd = process.cwd();
  const packages = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getPackages();
  for (const entry of packages) {
    const source = typeof entry === "string" ? entry : entry.source;
    if (!/^npm:@tintinweb\/pi-tasks(?:@|$)/.test(source)) continue;
    if (typeof entry === "string") return true;
    if (!Array.isArray(entry.extensions)) {
      if (entry.autoload !== false) return true;
      continue;
    }
    if (!entry.extensions.length) continue;
    const manager = new DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({ packages: [entry] }, { projectTrusted: false }),
    });
    const { extensions } = await manager.resolve(async () => "skip");
    if (extensions.some((item) => item.enabled && item.metadata.source === source)) return true;
  }
  return false;
}
