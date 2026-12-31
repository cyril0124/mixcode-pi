import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

export function configPath() {
  return join(getAgentDir(), "mpi-bg-compact.json");
}

interface Config {
  enabled: boolean;
  model?: string;
}

export function readConfig(path: string): Config {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { enabled: false };
    throw error;
  }
  const config = JSON.parse(source);
  if (!config || typeof config.enabled !== "boolean")
    throw new Error('Expected "enabled" (boolean).');
  if (Object.keys(config).some((key) => key !== "enabled" && key !== "model"))
    throw new Error('Only "enabled" and "model" are supported.');
  if (
    config.model !== undefined &&
    (typeof config.model !== "string" || !/^[^/\s]+\/\S+$/.test(config.model))
  )
    throw new Error('Expected "model" in provider/model format.');
  return config;
}

function saveConfig(path: string, config: Config) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

const follow = "Follow session";
const search = "Search models…";

async function chooseModel(ctx: ExtensionContext, current?: string) {
  if (!ctx.modelRegistry.getAvailable().length)
    await ctx.modelRegistry.refresh({ allowNetwork: false });
  const models = ctx.modelRegistry
    .getAvailable()
    .map((m) => `${m.provider}/${m.id}`)
    .sort();
  let query = "";
  for (;;) {
    const matches = models.filter((ref) => ref.toLowerCase().includes(query));
    const choice = await ctx.ui.select(
      query
        ? `Summary model\n${matches.length} matches for "${query}"`
        : `Summary model\nCurrent: ${current ?? follow}`,
      [follow, search, ...matches],
    );
    if (choice === search) {
      const input = await ctx.ui.input("Filter by provider or model");
      if (input !== undefined) query = input.trim().toLowerCase();
      continue;
    }
    if (choice === follow || !choice) return choice;
    if (!matches.includes(choice)) return;
    if (choice !== current && choice.split("/")[0] !== ctx.model?.provider) {
      const confirmed = await ctx.ui.confirm(
        "Change summary provider?",
        `Send conversation history to ${choice} for background summaries in this and future sessions?`,
      );
      if (!confirmed) continue;
    }
    return choice;
  }
}

export async function configure(
  ctx: ExtensionContext,
  path: string,
  apply: (config: Config, field: keyof Config) => void,
) {
  let saved = readConfig(path);
  if (!ctx.hasUI) {
    ctx.ui.notify(
      `Default: ${saved.enabled ? "On" : "Off"} · Summary model: ${saved.model ?? follow} · ${path}`,
      "info",
    );
    return;
  }
  let changed = false;
  for (;;) {
    const toggle = `Enabled by default: ${saved.enabled ? "On" : "Off"}`;
    const model = `Summary model: ${saved.model ?? follow}`;
    const field = await ctx.ui.select(
      `BG compact\n${changed ? "Saved. " : ""}Changes apply now and to future sessions. Requests may incur charges.`,
      [toggle, model, "Close"],
    );
    if (field !== toggle && field !== model) return;
    if (field === toggle) {
      const choice = await ctx.ui.select(
        "Enabled by default",
        saved.enabled ? ["On", "Off"] : ["Off", "On"],
      );
      if (!choice) continue;
      const latest = readConfig(path);
      if (latest.model !== saved.model)
        throw new Error("Summary model changed in another session. Reopen config to review it.");
      saved = { ...latest, enabled: choice === "On" };
    } else {
      const choice = await chooseModel(ctx, saved.model);
      if (!choice) continue;
      saved = readConfig(path);
      if (choice === follow) delete saved.model;
      else saved.model = choice;
    }
    saveConfig(path, saved);
    apply(saved, field === toggle ? "enabled" : "model");
    changed = true;
  }
}
