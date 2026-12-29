import type { ToolExposure } from "@earendil-works/pi-coding-agent";

import type { ProcessProtocolConfig } from "../../shared/protocol/index.js";

export const TOOL_EXPOSURES = [
  "direct",
  "model-only",
  "codemode",
  "deferred",
  "hidden",
] as const satisfies readonly ToolExposure[];

export interface ExecutionConfig {
  /** Absolute shell executable used to run process commands. */
  shellPath?: string;
}

export interface InterceptionConfig {
  /** Block shell background patterns and redirect the agent to the process tool. */
  blockBackgroundCommands?: boolean;
}

export interface ProcessListConfig {
  /** Maximum log rows displayed in the overview preview and logs overlay. */
  maxPreviewLines?: number;
  /** Maximum process rows displayed in the overview before scrolling. */
  maxVisibleProcesses?: number;
}

export interface OutputConfig {
  /** Number of recent lines to load when opening the log view. */
  defaultTailLines?: number;
  /** Maximum lines retained by process log interfaces. */
  maxOutputLines?: number;
  /** Maximum bytes retained by each process log interface. */
  maxOutputBytes?: number;
}

export interface FollowConfig {
  /** Open process log interfaces in follow mode by default. */
  enabledByDefault?: boolean;
  /** Hide process log interfaces when all managed processes finish. */
  autoHideOnFinish?: boolean;
}

export interface WidgetConfig {
  /** Show a one-line process summary below the editor. */
  showStatusWidget?: boolean;
  /** Initial visibility of the process dock. */
  dockDefaultState?: "closed" | "collapsed" | "expanded";
  /** Number of log rows displayed in the expanded process dock. */
  dockHeight?: number;
}

/** ConfigLoader owns the reserved `$schema` and `version` keys on disk. */
export interface ProcessConfig {
  execution?: ExecutionConfig;
  interception?: InterceptionConfig;
  processList?: ProcessListConfig;
  output?: OutputConfig;
  follow?: FollowConfig;
  widget?: WidgetConfig;
  toolExposure?: ToolExposure;
}

export type { ProcessProtocolConfig };
