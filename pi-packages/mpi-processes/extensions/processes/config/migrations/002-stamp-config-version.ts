import type { Migration } from "../../../../vendor/dependencies.js";

import { getConfigFileError, isEarlierVersion } from "../schema.js";
import type { ProcessConfig } from "../types.js";

// The persisted config version is independent of the package's schema URL version.
export const PROCESS_CONFIG_VERSION = "0.10.6";

// ConfigLoader writes the version after a successful migration. Skip malformed files.
export const configVersionStampMigration: Migration<ProcessConfig> = {
  name: "002-stamp-config-version",
  version: PROCESS_CONFIG_VERSION,
  shouldRun: (config, ctx) =>
    isEarlierVersion(ctx.fromVersion, PROCESS_CONFIG_VERSION) &&
    !getConfigFileError(ctx.filePath, config),
  run: (config) => config,
};
