import type { ProcessEndReason, ProcessSignalInfo, ProcessStatus } from "../../../src/types.js";

export const PROCESS_PROTOCOL_ATTENTIONS = ["turn", "context", "ignore"] as const;

export type ProcessProtocolAttention = (typeof PROCESS_PROTOCOL_ATTENTIONS)[number];

export type ProcessProtocolNotificationKind =
  | "success"
  | "failure"
  | "crash"
  | "killed"
  | "log_match"
  | "log_match_suppressed";

export interface ProcessProtocolNotificationLogMatch {
  pattern: string;
  mode: "literal" | "regex";
  stream: "stdout" | "stderr";
  line: string;
  matcherIndex: number;
}

export interface ProcessProtocolNotificationPayload {
  kind: ProcessProtocolNotificationKind;
  processId: string;
  processName: string;
  command: string;
  timestamp: number;
  summary: string;
  status?: ProcessStatus;
  exitCode?: number | null;
  endReason?: ProcessEndReason | null;
  signal?: ProcessSignalInfo | null;
  logMatch?: ProcessProtocolNotificationLogMatch;
  attention: ProcessProtocolAttention;
  sessionIdle?: boolean;
}
