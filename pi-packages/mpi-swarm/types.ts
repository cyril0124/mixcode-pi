/**
 * mpi-swarm: shared types and structural TSP contracts.
 */

export type SwarmWorkspaceMode = "inherit" | "share" | "branch";
export type SwarmMemberStatus = "waiting" | "working" | "stopped" | "killed";
export type SwarmMemberHealth = "ok" | "needs-input" | "stalled" | "error";
export type SwarmRuntimeKind = "multi-tab" | "in-process";
export type SwarmTabColor = "cyan" | "magenta" | "green" | "yellow" | "blue" | "red";

export interface SwarmMember {
  readonly name: string;
  readonly role: "coordinator" | "worker";
  readonly workspace: SwarmWorkspaceMode;
  readonly workdir: string;
  readonly branch?: string;
  readonly model?: string;
  readonly brief?: string;
  readonly parentName?: string;
  readonly forkedFrom?: string;
  readonly sessionId?: string;
  readonly sessionFile?: string;
  readonly tabTitle?: string;
  readonly runtimeKind: SwarmRuntimeKind;
  readonly status: SwarmMemberStatus;
  readonly health?: SwarmMemberHealth;
  readonly healthReason?: string;
  readonly workingSince?: number;
  readonly lastProgressAt?: number;
  readonly lastDispatchedAt?: number;
  readonly pendingReportFor?: number;
  readonly lastWorkingEndedAt?: number;
  readonly lastBoardPostAt?: number;
  readonly waitingForInputSince?: number;
  readonly lastTool?: string;
  readonly tokensTotal?: number;
  readonly cost?: number;
  readonly contextPercent?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SwarmBoardMessage {
  readonly id: number;
  readonly ts: number;
  readonly from: string;
  readonly mentions: readonly string[];
  readonly text: string;
  readonly kind?: "post" | "brief" | "system";
}

export interface SwarmState {
  readonly version: 1;
  readonly id: string;
  readonly title: string;
  readonly badge?: number;
  readonly color?: SwarmTabColor;
  readonly rootCwd: string;
  readonly coordinatorSessionId: string;
  readonly coordinatorSessionFile?: string;
  readonly coordinatorTabTitle?: string;
  readonly hostPid?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly members: SwarmMember[];
  readonly nextMessageId: number;
  readonly closed?: boolean;
}

export interface SwarmModelChoice {
  readonly ref: string;
  readonly provider: string;
  readonly id: string;
  readonly name: string;
}

/** Minimal structural TSP types so pure Pi stays free of host-only imports. */
export interface TspNode {
  readonly id: string;
  readonly k: string;
  readonly p?: Record<string, unknown>;
  readonly c?: readonly TspNode[];
}

export interface TspEvent {
  readonly ev: string;
  readonly id?: string;
  readonly act?: string;
  readonly item?: string;
  readonly text?: string;
  readonly from?: number;
  readonly to?: number;
  readonly cursor?: number;
}

export interface TspRenderContext {
  readonly cols: number;
  readonly rows: number;
  readonly capabilities?: {
    readonly dark?: boolean;
    readonly pointer?: boolean;
    readonly touch?: boolean;
    readonly cellPx?: { readonly w: number; readonly h: number };
    readonly viewportPx?: { readonly w: number; readonly h: number };
  };
}
