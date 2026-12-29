/**
 * mpi-swarm: workspace isolation helpers (`inherit`, `share` git worktree, `branch` git clone).
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { SwarmWorkspaceMode } from "./types.js";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface PreparedWorkspace {
  readonly workdir: string;
  readonly branch?: string;
}

export interface WorkspaceSafetyCheck {
  readonly safe: boolean;
  readonly reasons: readonly string[];
  readonly dirtyFiles: number;
  readonly unmergedCommits: number;
}

export interface WorkspaceDiffReport {
  readonly mode: SwarmWorkspaceMode;
  readonly workdir: string;
  readonly branch?: string;
  readonly commits: readonly string[];
  readonly stat: string;
  readonly dirtyFiles: readonly string[];
  readonly dirtyStat: string;
  readonly summary: string;
}

export interface WorkspaceMergeResult {
  readonly merged: boolean;
  readonly alreadyUpToDate: boolean;
  readonly commits: number;
  readonly stat: string;
  readonly summary: string;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  return stdout.trim();
}

/** Return true when `dir` is inside a git work tree. */
export async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const out = await runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
    return out === "true";
  } catch {
    return false;
  }
}

/** Directory housing isolated worker workspaces for a swarm. */
export function workspaceRootDir(rootCwd: string, swarmId: string): string {
  return path.join(rootCwd, ".mpi-swarm-workspaces", swarmId);
}

/** Prepare a workspace directory for a worker based on `mode`. */
export async function prepareWorkerWorkspace(options: {
  rootCwd: string;
  swarmId: string;
  workerName: string;
  mode: SwarmWorkspaceMode;
}): Promise<PreparedWorkspace> {
  const { rootCwd, swarmId, workerName, mode } = options;
  if (mode === "inherit") {
    return { workdir: rootCwd };
  }

  const isRepo = await isGitRepository(rootCwd);
  if (!isRepo) {
    throw new Error(
      `Workspace mode "${mode}" requires a git repository at ${rootCwd}; use workspace="inherit" for non-git folders.`,
    );
  }

  const baseDir = workspaceRootDir(rootCwd, swarmId);
  await fs.mkdir(baseDir, { recursive: true });
  const targetDir = path.join(baseDir, workerName);
  const branchName = `swarm/${swarmId}/${workerName}`;

  // Remove any leftover directory and prune stale worktree metadata before creating.
  await fs.rm(targetDir, { recursive: true, force: true });
  if (mode === "share") {
    try {
      await runGit(rootCwd, ["worktree", "prune"]);
    } catch {
      // Best-effort prune.
    }
    try {
      await runGit(rootCwd, ["worktree", "add", "-B", branchName, targetDir, "HEAD"]);
    } catch (error) {
      throw new Error(
        `Failed to create shared worktree for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { workdir: targetDir, branch: branchName };
  }

  // mode === "branch": isolated git clone on its own branch
  try {
    await runGit(rootCwd, ["clone", "--no-hardlinks", rootCwd, targetDir]);
    await runGit(targetDir, ["checkout", "-B", branchName]);
  } catch (error) {
    await fs.rm(targetDir, { recursive: true, force: true });
    throw new Error(
      `Failed to create cloned workspace for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { workdir: targetDir, branch: branchName };
}

/**
 * Inspect an isolated workspace (`share` or `branch`) for uncommitted files or
 * commits not yet merged into the root repo's HEAD. Always returns safe for `inherit`.
 */
export async function inspectWorkerWorkspaceSafety(options: {
  rootCwd: string;
  workdir: string;
  mode: SwarmWorkspaceMode;
  branch?: string;
}): Promise<WorkspaceSafetyCheck> {
  if (options.mode === "inherit") {
    return { safe: true, reasons: [], dirtyFiles: 0, unmergedCommits: 0 };
  }
  if (path.resolve(options.workdir) === path.resolve(options.rootCwd)) {
    return { safe: true, reasons: [], dirtyFiles: 0, unmergedCommits: 0 };
  }
  try {
    await fs.access(options.workdir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { safe: true, reasons: [], dirtyFiles: 0, unmergedCommits: 0 };
  }

  const reasons: string[] = [];
  let dirtyFiles = 0;
  let unmergedCommits = 0;

  try {
    const status = await runGit(options.workdir, ["status", "--porcelain", "--untracked-files=all"]);
    const changes = status.split("\n").filter(Boolean);
    dirtyFiles = changes.length;
    if (dirtyFiles > 0) {
      const preview = changes.slice(0, 3);
      const remaining = dirtyFiles - preview.length;
      const suffix = remaining > 0 ? ` (+${remaining} more)` : "";
      reasons.push(`${dirtyFiles} uncommitted change(s): ${preview.join(", ")}${suffix}`);
    }
  } catch (error) {
    reasons.push(`Unable to verify working tree: ${String(error)}`);
  }

  try {
    if (options.mode === "share") {
      // Check actual worktree HEAD rather than only the initial branch name in case
      // the worker checked out another branch inside the worktree.
      const workerHead = await runGit(options.workdir, ["rev-parse", "HEAD"]);
      const countStr = await runGit(options.rootCwd, [
        "rev-list",
        "--count",
        `HEAD..${workerHead}`,
      ]);
      unmergedCommits = Number.parseInt(countStr, 10) || 0;
    } else if (options.mode === "branch") {
      // Compare worker HEAD against root's current HEAD even when root HEAD advanced
      // after the clone was created (root commits may not exist in the clone's object DB).
      const workerHead = await runGit(options.workdir, ["rev-parse", "HEAD"]);
      const workerInRoot = await runGit(options.rootCwd, [
        "merge-base",
        "--is-ancestor",
        workerHead,
        "HEAD",
      ])
        .then(() => true)
        .catch(() => false);
      if (!workerInRoot) {
        const rootHead = await runGit(options.rootCwd, ["rev-parse", "HEAD"]);
        try {
          const countStr = await runGit(options.workdir, [
            "rev-list",
            "--count",
            `${rootHead}..HEAD`,
          ]);
          unmergedCommits = Math.max(1, Number.parseInt(countStr, 10) || 0);
        } catch {
          try {
            const countStr = await runGit(options.workdir, [
              "rev-list",
              "--count",
              "origin/HEAD..HEAD",
            ]);
            unmergedCommits = Math.max(1, Number.parseInt(countStr, 10) || 0);
          } catch {
            unmergedCommits = 1;
          }
        }
      }
    }
    if (unmergedCommits > 0) {
      reasons.push(`${unmergedCommits} unmerged commit(s)`);
    }
  } catch (error) {
    // Fail closed: never treat an unverifiable isolated workspace as safe to delete.
    reasons.push(
      `unable to verify git merge status (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  return {
    safe: reasons.length === 0,
    reasons,
    dirtyFiles,
    unmergedCommits,
  };
}

/** Inspect commits and file diff produced inside an isolated worker workspace. */
export async function diffWorkerWorkspace(options: {
  rootCwd: string;
  workdir: string;
  mode: SwarmWorkspaceMode;
  branch?: string;
}): Promise<WorkspaceDiffReport> {
  if (
    options.mode === "inherit" ||
    path.resolve(options.workdir) === path.resolve(options.rootCwd)
  ) {
    return {
      mode: options.mode,
      workdir: options.workdir,
      branch: options.branch,
      commits: [],
      stat: "",
      dirtyFiles: [],
      dirtyStat: "",
      summary: "Worker shares the root working directory (no isolated branch diff).",
    };
  }

  let dirtyFiles: string[] = [];
  let dirtyStat = "";
  try {
    const status = await runGit(options.workdir, ["status", "--porcelain"]);
    dirtyFiles = status ? status.split("\n").filter(Boolean) : [];
    if (dirtyFiles.length > 0) {
      dirtyStat = await runGit(options.workdir, ["diff", "--stat"]).catch(() => "");
    }
  } catch {
    // Workdir unavailable; leave dirty list empty.
  }

  let commits: string[] = [];
  let stat = "";
  if (options.mode === "share") {
    const workerHead = await runGit(options.workdir, ["rev-parse", "HEAD"]);
    const logOut = await runGit(options.rootCwd, ["log", "--oneline", `HEAD..${workerHead}`]).catch(
      () => "",
    );
    commits = logOut ? logOut.split("\n").filter(Boolean) : [];
    if (commits.length > 0) {
      stat = await runGit(options.rootCwd, ["diff", "--stat", `HEAD...${workerHead}`]).catch(
        () => "",
      );
    }
  } else {
    const workerHead = await runGit(options.workdir, ["rev-parse", "HEAD"]);
    const mergedIntoRoot = await runGit(options.rootCwd, [
      "merge-base",
      "--is-ancestor",
      workerHead,
      "HEAD",
    ])
      .then(() => true)
      .catch(() => false);
    if (!mergedIntoRoot) {
      const rootHead = await runGit(options.rootCwd, ["rev-parse", "HEAD"]);
      let baseRef = rootHead;
      let logOut = "";
      try {
        logOut = await runGit(options.workdir, ["log", "--oneline", `${rootHead}..HEAD`]);
      } catch {
        baseRef = "origin/HEAD";
        logOut = await runGit(options.workdir, ["log", "--oneline", "origin/HEAD..HEAD"]).catch(
          () => "",
        );
      }
      commits = logOut ? logOut.split("\n").filter(Boolean) : [];
      if (commits.length > 0) {
        stat = await runGit(options.workdir, ["diff", "--stat", `${baseRef}...HEAD`]).catch(
          () => "",
        );
      }
    }
  }

  const parts: string[] = [];
  if (commits.length > 0) parts.push(`${commits.length} unmerged commit(s)`);
  if (dirtyFiles.length > 0) parts.push(`${dirtyFiles.length} uncommitted file(s)`);
  const summary =
    parts.length > 0 ? parts.join(", ") : "Clean and up to date with root HEAD (no pending diff).";

  return {
    mode: options.mode,
    workdir: options.workdir,
    branch: options.branch,
    commits,
    stat,
    dirtyFiles,
    dirtyStat,
    summary,
  };
}

function filterNonSwarmStatusLines(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => {
      if (!line) return false;
      if (line.startsWith("?? ")) {
        const rel = line.slice(3).trim();
        if (
          rel === ".mpi-swarm-workspaces/" ||
          rel.startsWith(".mpi-swarm-workspaces/") ||
          rel === ".pi/" ||
          rel.startsWith(".pi/")
        ) {
          return false;
        }
      }
      return true;
    });
}

/**
 * Safely merge an isolated worker's committed changes into the root repository HEAD.
 * Refuses when either root or worker has uncommitted edits, and aborts cleanly on merge conflicts.
 */
export async function mergeWorkerWorkspace(options: {
  rootCwd: string;
  workdir: string;
  mode: SwarmWorkspaceMode;
  branch?: string;
  workerName: string;
}): Promise<WorkspaceMergeResult> {
  if (
    options.mode === "inherit" ||
    path.resolve(options.workdir) === path.resolve(options.rootCwd)
  ) {
    throw new Error(`Worker "${options.workerName}" uses workspace="inherit"; nothing to merge.`);
  }

  const mergeHeadPath = await runGit(options.rootCwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
  const pendingMerge = await fs
    .stat(path.resolve(options.rootCwd, mergeHeadPath))
    .catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
  if (pendingMerge) throw new Error("Refusing to merge while another merge is in progress.");

  const rootDirty = filterNonSwarmStatusLines(
    await runGit(options.rootCwd, ["status", "--porcelain"]),
  );
  if (rootDirty.length > 0) {
    throw new Error(
      "Refusing to merge while the root repository has uncommitted changes. Commit or stash root changes first.",
    );
  }
  const workerDirty = filterNonSwarmStatusLines(
    await runGit(options.workdir, ["status", "--porcelain"]),
  );
  if (workerDirty.length > 0) {
    throw new Error(
      `Worker "${options.workerName}" has uncommitted changes in ${options.workdir}. Commit them in the worker workspace before merging.`,
    );
  }

  const beforeHead = await runGit(options.rootCwd, ["rev-parse", "HEAD"]);
  let targetCommit: string;

  if (options.mode === "share") {
    targetCommit = await runGit(options.workdir, ["rev-parse", "HEAD"]);
  } else {
    await runGit(options.rootCwd, ["fetch", "--quiet", options.workdir, "HEAD"]);
    targetCommit = await runGit(options.rootCwd, ["rev-parse", "FETCH_HEAD"]);
  }

  const alreadyMerged = await runGit(options.rootCwd, [
    "merge-base",
    "--is-ancestor",
    targetCommit,
    "HEAD",
  ])
    .then(() => true)
    .catch(() => false);
  if (alreadyMerged) {
    return {
      merged: false,
      alreadyUpToDate: true,
      commits: 0,
      stat: "",
      summary: `Worker @${options.workerName} is already merged into root HEAD.`,
    };
  }

  const commitCount =
    Number.parseInt(
      await runGit(options.rootCwd, ["rev-list", "--count", `HEAD..${targetCommit}`]).catch(
        () => "1",
      ),
      10,
    ) || 1;

  try {
    await runGit(options.rootCwd, [
      "merge",
      "--no-edit",
      "-m",
      `Merge swarm worker @${options.workerName}${options.branch ? ` (${options.branch})` : ""}`,
      targetCommit,
    ]);
  } catch (error) {
    const mergeHead = await runGit(options.rootCwd, ["rev-parse", "--verify", "MERGE_HEAD"]).catch(
      () => undefined,
    );
    if (mergeHead !== targetCommit) throw error;
    await runGit(options.rootCwd, ["merge", "--abort"]);
    throw new Error(`Merge conflict while merging @${options.workerName}; merge aborted.`, {
      cause: error,
    });
  }

  const stat = await runGit(options.rootCwd, ["diff", "--stat", `${beforeHead}..HEAD`]).catch(
    () => "",
  );
  return {
    merged: true,
    alreadyUpToDate: false,
    commits: commitCount,
    stat,
    summary: `Merged ${commitCount} commit(s) from @${options.workerName} into root HEAD.`,
  };
}

/** Remove an isolated worker workspace (`share` or `branch`). Never touches `inherit`. */
export async function cleanupWorkerWorkspace(options: {
  rootCwd: string;
  workdir: string;
  mode: SwarmWorkspaceMode;
  branch?: string;
  force?: boolean;
}): Promise<void> {
  if (options.mode === "inherit") return;
  if (path.resolve(options.workdir) === path.resolve(options.rootCwd)) return;
  if (options.mode === "share") {
    try {
      await runGit(options.rootCwd, ["worktree", "remove", "--force", options.workdir]);
    } catch {
      await fs.rm(options.workdir, { recursive: true, force: true });
      try {
        await runGit(options.rootCwd, ["worktree", "prune"]);
      } catch {
        // Best-effort prune.
      }
    }
    if (options.branch?.startsWith("swarm/")) {
      // Delete temporary swarm branch: `-d` only removes merged branches; `-D` when forced.
      await runGit(options.rootCwd, ["branch", options.force ? "-D" : "-d", options.branch]).catch(
        () => {},
      );
    }
  } else {
    await fs.rm(options.workdir, { recursive: true, force: true });
  }

  // Remove empty parent `.mpi-swarm-workspaces/<swarmId>` directory when last worker is cleaned.
  const parentDir = path.dirname(options.workdir);
  if (parentDir.includes(`${path.sep}.mpi-swarm-workspaces${path.sep}`)) {
    await fs.rmdir(parentDir).catch(() => {});
  }
}
