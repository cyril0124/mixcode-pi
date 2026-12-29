import type { Migration } from "../../../../vendor/dependencies.js";
import {
  CONFIG_VERSION_V0100,
  getConfigFileError,
  isEarlierVersion,
  PROCESS_CONFIG_SCHEMA_URL,
} from "../schema.js";
import type { ProcessConfig, WidgetConfig } from "../types.js";

export type ConfigV094 = Omit<ProcessConfig, "widget"> & {
  $schema?: string;
  widget?: Omit<WidgetConfig, "dockDefaultState"> & {
    dockDefaultState?: WidgetConfig["dockDefaultState"] | "hidden";
  };
  keybindings?: Record<string, unknown>;
};

export type ConfigV0100 = ProcessConfig & { $schema?: string };

export function needsConfigV094ToV0100Migration(
  config: ConfigV094,
  fromVersion: number | string = "0.0.0",
): boolean {
  return (
    config.widget?.dockDefaultState === "hidden" &&
    isEarlierVersion(fromVersion, CONFIG_VERSION_V0100)
  );
}

export function migrateConfigV094ToV0100(config: ConfigV094): ConfigV0100 {
  const { widget, ...rest } = config;
  const next: ConfigV0100 = { ...rest, $schema: PROCESS_CONFIG_SCHEMA_URL };
  if (widget) {
    next.widget = {
      ...widget,
      dockDefaultState: widget.dockDefaultState === "hidden" ? "closed" : widget.dockDefaultState,
    };
  }
  return next;
}

export const configV094ToV0100Migration: Migration<ProcessConfig> = {
  name: "001-v0-9-4-to-v0-10-0-config",
  version: CONFIG_VERSION_V0100,
  shouldRun: (config, ctx) =>
    needsConfigV094ToV0100Migration(config, ctx.fromVersion) &&
    !getConfigFileError(ctx.filePath, config),
  run: (config) => migrateConfigV094ToV0100(config),
  message:
    "Migrated pi-processes settings to the current schema. Mapped the dock hidden state to closed.",
};
