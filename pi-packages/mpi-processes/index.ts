import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DefaultPackageManager,
  type ExtensionAPI,
  getAgentDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import processes from "./extensions/processes/index.js";
import { CHANNELS } from "./extensions/shared/protocol/index.js";

// Auto-discovered extensions can load before npm packages, before pi.getSettings() is bound.
async function upstreamEnabled(): Promise<boolean> {
  let packages: unknown;
  try {
    packages = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")).packages;
  } catch {
    return false;
  }
  if (!Array.isArray(packages)) return false;
  const upstream = packages.find((entry) => {
    const source = typeof entry === "string" ? entry : entry?.source;
    return typeof source === "string" && /^npm:@aliou\/pi-processes(?:@|$)/.test(source);
  });
  if (!upstream) return false;
  if (!Array.isArray(upstream.extensions)) return upstream.autoload !== false;
  if (!upstream.extensions.length) return false;

  // Pi applies includes, excludes and exact overrides against the installed manifest.
  const manager = new DefaultPackageManager({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    settingsManager: SettingsManager.inMemory({ packages: [upstream] }, { projectTrusted: false }),
  });
  const { extensions } = await manager.resolve(async () => "skip");
  return extensions.some((item) => item.enabled && item.metadata.source === upstream.source);
}

export default async function mpiProcesses(pi: ExtensionAPI): Promise<void> {
  if (process.platform === "win32") return;
  let registered = false;
  pi.events.emit(CHANNELS.REQUEST_LIST, {
    reply: () => {
      registered = true;
    },
  });
  if (registered || (await upstreamEnabled())) return;

  await processes(pi);
  pi.on("resources_discover", () => ({ skillPaths: [join(import.meta.dirname, "skills")] }));
}
