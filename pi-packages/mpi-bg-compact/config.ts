import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

export function configPath() {
  return join(getAgentDir(), "mpi-bg-compact.json");
}

const levels: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface Config {
  enabled: boolean;
  model?: string;
  thinking?: ModelThinkingLevel;
}

export function summaryModel(ctx: ExtensionContext, ref?: string) {
  if (!ref) return ctx.model;
  const slash = ref.indexOf("/");
  return ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1));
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
  if (Object.keys(config).some((key) => !["enabled", "model", "thinking"].includes(key)))
    throw new Error('Only "enabled", "model" and "thinking" are supported.');
  if (config.thinking !== undefined && !levels.includes(config.thinking))
    throw new Error(`Expected "thinking" to be one of: ${levels.join(", ")}.`);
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

async function chooseThinking(ctx: ExtensionContext, config: Config) {
  const model = summaryModel(ctx, config.model);
  const supported = model ? getSupportedThinkingLevels(model) : levels;
  const choices = [...new Set<ModelThinkingLevel>(["off", ...supported])];
  const selected = await ctx.ui.select("Thinking for background summaries", choices);
  return choices.find((level) => level === selected);
}

export async function configure(
  ctx: ExtensionContext,
  path: string,
  apply: (config: Config, field: keyof Config) => void,
) {
  let saved = readConfig(path);
  if (!ctx.hasUI) {
    ctx.ui.notify(
      `Default: ${saved.enabled ? "On" : "Off"} · Summary model: ${saved.model ?? follow} · Thinking: ${saved.thinking ?? "off"} · ${path}`,
      "info",
    );
    return;
  }
  let changed = false;
  for (;;) {
    const toggle = `Enabled by default: ${saved.enabled ? "On" : "Off"}`;
    const model = `Summary model: ${saved.model ?? follow}`;
    const thinking = `Thinking: ${saved.thinking ?? "off"}`;
    const field = await ctx.ui.select(
      `BG compact\n${changed ? "Saved. " : ""}Changes apply now and to future sessions. Requests may incur charges.`,
      [toggle, model, thinking, "Close"],
    );
    let key: keyof Config;
    const previousModel = saved.model;
    if (field === toggle) {
      key = "enabled";
      const choice = await ctx.ui.select(
        "Enabled by default",
        saved.enabled ? ["On", "Off"] : ["Off", "On"],
      );
      if (!choice) continue;
      saved = { ...readConfig(path), enabled: choice === "On" };
    } else if (field === thinking) {
      key = "thinking";
      const choice = await chooseThinking(ctx, saved);
      if (!choice) continue;
      saved = readConfig(path);
      if (choice === "off") delete saved.thinking;
      else saved.thinking = choice;
    } else if (field === model) {
      key = "model";
      const choice = await chooseModel(ctx, saved.model);
      if (!choice) continue;
      saved = readConfig(path);
      if (choice === follow) delete saved.model;
      else saved.model = choice;
    } else return;
    if (key !== "model" && saved.model !== previousModel)
      throw new Error("Summary model changed in another session. Reopen config to review it.");
    saveConfig(path, saved);
    apply(saved, key);
    changed = true;
  }
}
