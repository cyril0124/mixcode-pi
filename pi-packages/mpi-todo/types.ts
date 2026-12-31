export type TaskStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface Task {
  id: string;
  subject: string;
  description: string;
  status: TaskStatus;
  phase?: string;
  activeForm?: string;
  owner?: string;
  metadata: Record<string, unknown>;
  blocks: string[];
  blockedBy: string[];
  createdAt: number;
  updatedAt: number;
}

export interface TaskInput {
  action: "init" | "add" | "update" | "list" | "remove";
  phases?: { name: string; tasks: string[] }[];
  tasks?: string[];
  id?: string;
  subject?: string;
  description?: string;
  status?: TaskStatus;
  phase?: string;
  owner?: string;
  blockedBy?: string[];
}

export interface TaskActions {
  list(): Task[];
  apply(input: TaskInput, expectedSubject?: string): Task[];
}
