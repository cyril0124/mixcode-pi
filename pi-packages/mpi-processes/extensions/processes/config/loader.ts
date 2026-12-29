import { ConfigLoader, getNestedValue, type Scope } from "../../../vendor/dependencies.js";
import { DEFAULT_CONFIG } from "./defaults.js";
import { importLegacyProcessConfig, migrations } from "./migrations/index.js";
import { getConfigError, getConfigFileError, PROCESS_CONFIG_SCHEMA_URL } from "./schema.js";
import { type ProcessConfig, type ProcessProtocolConfig, TOOL_EXPOSURES } from "./types.js";

function resolveConfig(
  resolved: ProcessProtocolConfig,
  global: ProcessConfig | null,
  local: ProcessConfig | null,
  memory: ProcessConfig | null,
): ProcessProtocolConfig {
  const validGlobal = global && !getConfigError(global) ? global : null;
  const validLocal = local && !getConfigError(local) ? local : null;
  // ConfigLoader also merges files whose migrations were skipped. Ignore invalid scopes
  // without discarding values inherited from a valid lower-priority scope.
  if (global !== validGlobal || local !== validLocal) {
    resolved = structuredClone(DEFAULT_CONFIG);
    for (const layer of [validGlobal, validLocal, memory]) {
      if (!layer) continue;
      for (const [key, section] of Object.entries(resolved)) {
        if (typeof section === "object") Object.assign(section, getNestedValue(layer, key));
      }
    }
  }
  // A malformed dock setting must not make a globally hidden tool visible.
  const exposure = global?.toolExposure ?? DEFAULT_CONFIG.toolExposure;
  resolved.toolExposure = TOOL_EXPOSURES.includes(exposure)
    ? exposure
    : DEFAULT_CONFIG.toolExposure;
  return resolved;
}

export class ProcessConfigLoader extends ConfigLoader<ProcessConfig, ProcessProtocolConfig> {
  private readonly importMessages: string[] = [];

  constructor() {
    super("processes", DEFAULT_CONFIG, {
      scopes: ["global", "local", "memory"],
      migrations,
      schemaUrl: PROCESS_CONFIG_SCHEMA_URL,
      afterMerge: resolveConfig,
    });
  }

  override async load(): Promise<void> {
    const result = await importLegacyProcessConfig();
    if (result.kind === "imported") {
      this.importMessages.push(`Imported pi-processes settings from ${result.legacyPath}.`);
    } else if (result.kind === "invalid") {
      this.importMessages.push(`Ignored invalid settings in ${result.legacyPath}: ${result.error}`);
    }
    await super.load();
  }

  getScopeError(scope: Scope): string | undefined {
    const path = this.getScopePath(scope);
    if (!path || this.getScopeState(scope) !== "trusted") return;
    const error = getConfigFileError(path, this.getRawConfig(scope));
    if (error) return `Invalid process settings in ${path}: ${error} Fix the file and reload.`;
  }

  override drainMessages(): string[] {
    return [...this.importMessages.splice(0), ...super.drainMessages()];
  }
}
