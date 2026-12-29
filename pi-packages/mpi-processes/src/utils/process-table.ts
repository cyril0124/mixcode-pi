import { execFileSync } from "node:child_process";

export type ProcessRow = { pid: number; ppid: number; pgid: number; state?: string };

export function parseProcessTable(output: string): ProcessRow[] {
  return output
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      (fields): fields is [string, string, string] | [string, string, string, string] =>
        (fields.length === 3 || fields.length === 4) &&
        fields.slice(0, 3).every((field) => /^\d+$/.test(field)),
    )
    .map(([pid, ppid, pgid, state]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      ...(state && { state }),
    }));
}

export function listProcesses(): ProcessRow[] {
  try {
    return parseProcessTable(
      execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], {
        encoding: "utf8",
      }),
    );
  } catch {
    return [];
  }
}
