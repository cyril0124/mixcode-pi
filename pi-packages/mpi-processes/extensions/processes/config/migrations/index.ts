import type { Migration } from "../../../../vendor/dependencies.js";

import type { ProcessConfig } from "../types.js";
import { configV094ToV0100Migration } from "./001-v0-9-4-to-v0-10-0-config.js";
import { configVersionStampMigration } from "./002-stamp-config-version.js";

export { importLegacyProcessConfig } from "./000-import-legacy-process-config.js";
export {
  type ConfigV094,
  type ConfigV0100,
  configV094ToV0100Migration,
  migrateConfigV094ToV0100,
  needsConfigV094ToV0100Migration,
} from "./001-v0-9-4-to-v0-10-0-config.js";
export {
  configVersionStampMigration,
  PROCESS_CONFIG_VERSION,
} from "./002-stamp-config-version.js";

export const migrations: Migration<ProcessConfig>[] = [
  configV094ToV0100Migration,
  configVersionStampMigration,
];
