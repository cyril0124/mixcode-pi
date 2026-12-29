/** How a job's next run time is computed. */
export type JobSchedule =
  | { kind: "cron"; expr: string; source: string }
  | { kind: "interval"; intervalMs: number; source: string }
  | { kind: "once"; atMs: number; source: string }
  | { kind: "relative"; delayMs: number; source: string };

/** Condition checked against a lightweight shell probe before waking the agent. */
export type GateWhen = "exit_zero" | "exit_nonzero" | "changed";

/** Pre-flight shell gate: runs at fire time and skips prompt delivery when unmet. */
export type JobGate = {
  /** Shell command executed in the job's working directory before delivering the prompt. */
  cmd: string;
  /** When the gate opens and wakes the agent (default: "exit_zero"). */
  when?: GateWhen;
  /** Probe timeout in milliseconds (default: 10_000, max: 60_000). */
  timeoutMs?: number;
  /** Append truncated probe output to the delivered prompt (default: true). */
  injectOutput?: boolean;
};

/** Terminal state of the most recent run. */
export type RunStatus = "ok" | "error" | "running" | "skipped";

/** Maximum number of recent runs retained per job in jobs.json. */
export const MAX_RUN_HISTORY = 10;

/** Maximum length of persisted error/detail text per run. */
export const MAX_ERROR_LENGTH = 500;

/** One persisted execution record kept in a job's bounded run history. */
export type CronRunRecord = {
  /** Epoch ms when the run finished. */
  at: number;
  status: Exclude<RunStatus, "running">;
  /** Failure reason or short run detail, when present. */
  detail?: string;
};

export type BusyPolicy = "followUp" | "skip" | "defer";
export type IntervalAnchor = "relative" | "aligned";

type SchedulingOptions = {
  ephemeral?: boolean;
  whenBusy?: BusyPolicy;
  intervalAnchor?: IntervalAnchor;
};

export type CronJob = SchedulingOptions & {
  displayId?: string;
  displayName?: string;
  cleanupEligible?: boolean;
  minIntervalMs?: number;
  loopId?: string;
  pending?: boolean;
  id: string;
  name: string;
  description?: string;
  prompt: string;
  schedule: JobSchedule;
  enabled: boolean;
  runCount: number;
  /** Epoch ms of the last completed or started run. */
  lastRun?: number;
  lastStatus?: RunStatus;
  /** Error message from the most recent run when `lastStatus === "error"`. */
  lastError?: string;
  /** Bounded recent execution history, newest first. */
  runHistory?: CronRunRecord[];
  /** Absolute epoch ms of the next planned run; absent for disabled jobs. */
  nextRun?: number;
  /** Token of the run currently in flight; absent when the job is not claimed. */
  claim?: string;
  createdAt: number;
  createdBy?: string;
  /** Absolute epoch ms after which the job stops without being explicitly disabled. */
  expiresAt?: number;
  /** Maximum number of deliveries before the job stops automatically. */
  maxRuns?: number;
  /** Optional pre-flight shell probe that gates prompt delivery. */
  gate?: JobGate;
  /** SHA-256 hex digest of the last probe output (used by `when: "changed"`). */
  lastGateHash?: string;
  /** Number of scheduled ticks skipped silently because the gate stayed closed. */
  gateSkippedCount?: number;
};

/** Patch accepted by store/hub updates; null clears optional fields explicitly. */
export type CronJobPatch = Partial<
  Omit<CronJob, "nextRun" | "expiresAt" | "maxRuns" | "gate" | "lastGateHash" | "lastError">
> & {
  nextRun?: number | null;
  expiresAt?: number | null;
  maxRuns?: number | null;
  gate?: JobGate | null;
  lastGateHash?: string | null;
  lastError?: string | null;
};

/** Fields a caller may set when creating a job; the store fills the rest. */
export interface CronJobInput extends SchedulingOptions {
  runImmediately?: boolean;
  name?: string;
  description?: string;
  prompt: string;
  schedule: JobSchedule;
  createdBy?: string;
  expiresAt?: number;
  maxRuns?: number;
  gate?: JobGate;
}

/** One tab/session that can receive a fired prompt and render the widget. */
export interface CronInstance {
  /** Stable id for this tab's session, used as the registry key. */
  sessionId: string;
  sessionFile?: string;
  /** Session that spawned this one, when the runtime reports one. */
  parentSession?: string;
  /** True when this instance runs inside a pi-subagents child session. */
  isSubagent: boolean;
  cwd: string;
  /** Inject a prompt, preferring the follow-up queue while the agent is busy. */
  deliver: (prompt: string) => boolean;
  /** True when the session is idle and a fired prompt can start a turn. */
  isIdle: () => boolean;
  /** Ask the tab to re-render its cron widget. */
  refresh: (inPlace?: boolean) => void;
  notify?: (message: string) => void;
  /** Name reported by the session runtime, when any. */
  sessionName?: string;
}
