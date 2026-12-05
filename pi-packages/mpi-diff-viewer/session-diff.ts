import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";

interface ToolCallBlock {
  type: "toolCall";
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface SessionMessage {
  role: string;
  content: unknown;
  toolCallId?: string;
  isError?: boolean;
  details?: unknown;
}

export interface SessionEntry {
  type: string;
  message?: SessionMessage;
  customType?: string;
  data?: unknown;
}

type Mod = { kind: "write"; content: string } | { kind: "edit"; patch: string };

export const FILE_MOD_ENTRY_TYPE = "mpi-diff-viewer-file-mod";
export const DIRECT_MOD_ENTRY_TYPE = "mpi-diff-viewer-direct-mod";
export type FileModEntry = { path: string } & Mod;
export type DirectModEntry = { toolCallId: string };

interface FileMods {
  path: string;
  mods: Mod[];
}

interface ReversePatchHunk {
  newStart: number;
  lines: string[];
}

type DiffRowKind = "equal" | "insert" | "delete" | "replace";

export interface DiffRow {
  kind: DiffRowKind;
  oldLineNumber?: number;
  newLineNumber?: number;
  oldText: string;
  newText: string;
  oldNoNewline?: boolean;
  newNoNewline?: boolean;
}

interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  rows: DiffRow[];
}

export interface DiffFile {
  path: string;
  status: "added" | "deleted" | "modified";
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface SessionDiff {
  files: DiffFile[];
  additions: number;
  deletions: number;
  trackedFiles: number;
}

interface FileState {
  initial: string | null;
  final: string | null;
}

interface RawDiffLine {
  kind: "equal" | "insert" | "delete";
  text: string;
  oldLineNumber?: number;
  newLineNumber?: number;
  noNewline?: boolean;
}

interface PendingHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  oldLineNumber: number;
  newLineNumber: number;
  lines: RawDiffLine[];
}

export function parseHunks(patch: string): ReversePatchHunk[] {
  const hunks: ReversePatchHunk[] = [];
  let current: ReversePatchHunk | null = null;
  for (const line of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      current = { newStart: Number(header[1]), lines: [] };
      hunks.push(current);
    } else if (current && (line[0] === " " || line[0] === "-" || line[0] === "+")) {
      current.lines.push(line);
    }
  }
  return hunks;
}

function hunkSides(hunk: ReversePatchHunk): { newSide: string[]; oldSide: string[] } {
  const newSide: string[] = [];
  const oldSide: string[] = [];
  for (const line of hunk.lines) {
    const text = line.slice(1);
    if (line[0] === " ") {
      newSide.push(text);
      oldSide.push(text);
    } else if (line[0] === "+") {
      newSide.push(text);
    } else if (line[0] === "-") {
      oldSide.push(text);
    }
  }
  return { newSide, oldSide };
}

function matchesLinesAt(lines: string[], target: string[], startIndex: number): boolean {
  for (let offset = 0; offset < target.length; offset++) {
    if (lines[startIndex + offset] !== target[offset]) return false;
  }
  return true;
}

function findNearestMatch(lines: string[], target: string[], preferredIndex: number): number {
  const maxStart = lines.length - target.length;
  if (maxStart < 0) return -1;
  const preferred = Math.max(0, Math.min(maxStart, preferredIndex));
  if (matchesLinesAt(lines, target, preferred)) return preferred;

  for (
    let distance = 1;
    preferred - distance >= 0 || preferred + distance <= maxStart;
    distance++
  ) {
    const before = preferred - distance;
    if (before >= 0 && matchesLinesAt(lines, target, before)) return before;
    const after = preferred + distance;
    if (after <= maxStart && matchesLinesAt(lines, target, after)) return after;
  }
  return -1;
}

export function reversePatch(newContent: string, hunks: ReversePatchHunk[]): string {
  let lines = newContent.split("\n");
  for (let hunkIndex = hunks.length - 1; hunkIndex >= 0; hunkIndex--) {
    const hunk = hunks[hunkIndex]!;
    const { newSide, oldSide } = hunkSides(hunk);
    if (newSide.length === 0) {
      if (oldSide.length > 0) {
        const insertAt = Math.max(0, Math.min(lines.length, hunk.newStart));
        lines = [...lines.slice(0, insertAt), ...oldSide, ...lines.slice(insertAt)];
      }
      continue;
    }

    const matchIndex = findNearestMatch(lines, newSide, Math.max(0, hunk.newStart - 1));
    if (matchIndex === -1) continue;
    lines = [
      ...lines.slice(0, matchIndex),
      ...oldSide,
      ...lines.slice(matchIndex + newSide.length),
    ];
  }
  return lines.join("\n");
}

function collectFileMods(entries: SessionEntry[], cwd: string): Map<string, FileMods> {
  const resultById = new Map<string, SessionMessage>();
  let hasNestedFileMods = false;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === FILE_MOD_ENTRY_TYPE) {
      hasNestedFileMods = true;
    }

    const message = entry.message;
    if (entry.type !== "message" || !message) continue;
    if (message.role === "toolResult" && message.toolCallId) {
      resultById.set(message.toolCallId, message);
    }
  }

  // Direct-only scopes cannot interleave with nested file changes, so they do not need ordering markers.
  const markedDirectCallIds = new Set<string>();
  if (hasNestedFileMods) {
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== DIRECT_MOD_ENTRY_TYPE) continue;
      const marker = entry.data as DirectModEntry | undefined;
      if (typeof marker?.toolCallId === "string") markedDirectCallIds.add(marker.toolCallId);
    }
  }

  const files = new Map<string, FileMods>();
  const normalizedPath = (filePath: string): string => {
    const absolute = path.resolve(cwd, filePath);
    const local = path.relative(cwd, absolute);
    return local.startsWith("..") ? absolute : local;
  };
  const ensureFile = (path: string): FileMods => {
    let file = files.get(path);
    if (!file) {
      file = { path, mods: [] };
      files.set(path, file);
    }
    return file;
  };
  const recordCall = (call: ToolCallBlock): void => {
    if (call.name !== "write" && call.name !== "edit") return;
    if (call.id && resultById.get(call.id)?.isError) return;

    const filePath = call.arguments?.path as string | undefined;
    if (!filePath) return;
    const file = ensureFile(normalizedPath(filePath));

    if (call.name === "write") {
      const content = call.arguments?.content as string | undefined;
      if (content !== undefined) file.mods.push({ kind: "write", content });
      return;
    }

    const details = call.id
      ? (resultById.get(call.id)?.details as { patch?: string } | undefined)
      : undefined;
    if (details?.patch) file.mods.push({ kind: "edit", patch: details.patch });
  };

  const callById = new Map<string, ToolCallBlock>();
  for (const entry of entries) {
    if (entry.type === "custom") {
      if (entry.customType === FILE_MOD_ENTRY_TYPE) {
        const data = entry.data;
        if (typeof data !== "object" || data === null || Array.isArray(data)) continue;
        const mod = data as Record<string, unknown>;
        if (typeof mod.path !== "string" || !mod.path) continue;
        const filePath = normalizedPath(mod.path);
        if (mod.kind === "write" && typeof mod.content === "string") {
          ensureFile(filePath).mods.push({ kind: "write", content: mod.content });
        } else if (mod.kind === "edit" && typeof mod.patch === "string" && mod.patch) {
          ensureFile(filePath).mods.push({ kind: "edit", patch: mod.patch });
        }
      } else if (hasNestedFileMods && entry.customType === DIRECT_MOD_ENTRY_TYPE) {
        const marker = entry.data as DirectModEntry | undefined;
        const call = typeof marker?.toolCallId === "string"
          ? callById.get(marker.toolCallId)
          : undefined;
        if (call) recordCall(call);
      }
      continue;
    }

    const message = entry.message;
    if (
      entry.type !== "message" ||
      message?.role !== "assistant" ||
      !Array.isArray(message.content)
    ) {
      continue;
    }

    for (const block of message.content) {
      const candidate = block as Record<string, unknown>;
      if (candidate.type !== "toolCall") continue;
      const call = candidate as unknown as ToolCallBlock;
      if (call.name !== "write" && call.name !== "edit") continue;
      if (hasNestedFileMods && call.id && markedDirectCallIds.has(call.id)) {
        callById.set(call.id, call);
        continue;
      }
      recordCall(call);
    }
  }

  return files;
}

function readCurrentFile(filePath: string): string | null {
  // Sync reconstruct path; Bun.file().text() is async-only.
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function lastWriteContent(file: FileMods): string | undefined {
  for (let index = file.mods.length - 1; index >= 0; index--) {
    const mod = file.mods[index]!;
    if (mod.kind === "write") return mod.content;
  }
  return undefined;
}

function reconstructFile(file: FileMods, cwd: string): FileState {
  const diskContent = readCurrentFile(path.resolve(cwd, file.path));
  const lastMod = file.mods[file.mods.length - 1];
  const final = lastMod?.kind === "write" ? lastMod.content : diskContent;
  const firstMod = file.mods[0];

  if (firstMod?.kind === "write") return { initial: null, final };
  if (final === null) return { initial: null, final };

  let initial = final;
  for (let index = file.mods.length - 1; index >= 0; index--) {
    const mod = file.mods[index]!;
    if (mod.kind === "write") {
      initial = mod.content;
      break;
    }
    if (mod.patch) initial = reversePatch(initial, parseHunks(mod.patch));
  }
  return { initial, final };
}

function alignHunkLines(lines: RawDiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let deletions: RawDiffLine[] = [];
  let insertions: RawDiffLine[] = [];

  const flushChanges = () => {
    const count = Math.max(deletions.length, insertions.length);
    for (let index = 0; index < count; index++) {
      const deleted = deletions[index];
      const inserted = insertions[index];
      if (deleted && inserted) {
        rows.push({
          kind: "replace",
          oldLineNumber: deleted.oldLineNumber,
          newLineNumber: inserted.newLineNumber,
          oldText: deleted.text,
          newText: inserted.text,
          oldNoNewline: deleted.noNewline,
          newNoNewline: inserted.noNewline,
        });
      } else if (deleted) {
        rows.push({
          kind: "delete",
          oldLineNumber: deleted.oldLineNumber,
          oldText: deleted.text,
          newText: "",
          oldNoNewline: deleted.noNewline,
        });
      } else if (inserted) {
        rows.push({
          kind: "insert",
          newLineNumber: inserted.newLineNumber,
          oldText: "",
          newText: inserted.text,
          newNoNewline: inserted.noNewline,
        });
      }
    }
    deletions = [];
    insertions = [];
  };

  for (const line of lines) {
    if (line.kind === "delete") {
      deletions.push(line);
    } else if (line.kind === "insert") {
      insertions.push(line);
    } else {
      flushChanges();
      rows.push({
        kind: "equal",
        oldLineNumber: line.oldLineNumber,
        newLineNumber: line.newLineNumber,
        oldText: line.text,
        newText: line.text,
        oldNoNewline: line.noNewline,
        newNoNewline: line.noNewline,
      });
    }
  }
  flushChanges();
  return rows;
}

export function parseUnifiedPatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: PendingHunk | null = null;

  const finishHunk = () => {
    if (!current) return;
    hunks.push({
      header: current.header,
      oldStart: current.oldStart,
      oldCount: current.oldCount,
      newStart: current.newStart,
      newCount: current.newCount,
      rows: alignHunkLines(current.lines),
    });
    current = null;
  };

  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      finishHunk();
      const oldStart = Number(header[1]);
      const newStart = Number(header[3]);
      current = {
        header: line,
        oldStart,
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart,
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        oldLineNumber: oldStart,
        newLineNumber: newStart,
        lines: [],
      };
      continue;
    }
    if (!current) continue;

    if (line === "\\ No newline at end of file") {
      const previous = current.lines[current.lines.length - 1];
      if (previous) previous.noNewline = true;
      continue;
    }

    const text = line.slice(1).replace(/\r$/, "").replace(/\t/g, "    ");
    if (line[0] === " ") {
      current.lines.push({
        kind: "equal",
        text,
        oldLineNumber: current.oldLineNumber++,
        newLineNumber: current.newLineNumber++,
      });
    } else if (line[0] === "-") {
      current.lines.push({
        kind: "delete",
        text,
        oldLineNumber: current.oldLineNumber++,
      });
    } else if (line[0] === "+") {
      current.lines.push({
        kind: "insert",
        text,
        newLineNumber: current.newLineNumber++,
      });
    }
  }
  finishHunk();
  return hunks;
}

export function buildSessionDiff(
  entries: SessionEntry[],
  cwd: string,
  /** Prior session entries used as pre-range baseline (e.g. turns before /dl scope). */
  baselineEntries: SessionEntry[] = [],
): SessionDiff {
  const tracked = collectFileMods(entries, cwd);
  const baselineMods = baselineEntries.length > 0 ? collectFileMods(baselineEntries, cwd) : null;
  const files: DiffFile[] = [];

  for (const file of tracked.values()) {
    let { initial, final } = reconstructFile(file, cwd);
    // write-first scope has no pre-image; recover it from the last write before the range.
    if (initial === null && baselineMods) {
      const prior = baselineMods.get(file.path);
      const priorContent = prior ? lastWriteContent(prior) : undefined;
      if (priorContent !== undefined) initial = priorContent;
    }
    if ((initial === null && final === null) || initial === final) continue;

    const oldContent = initial ?? "";
    const newContent = final ?? "";
    const hunks = parseUnifiedPatch(generateUnifiedPatch(file.path, oldContent, newContent, 3));
    const { additions, deletions } = countRowDeltas(hunks);

    files.push({
      path: file.path,
      status: initial === null ? "added" : final === null ? "deleted" : "modified",
      additions,
      deletions,
      hunks,
    });
  }

  return {
    files,
    additions: files.reduce((count, file) => count + file.additions, 0),
    deletions: files.reduce((count, file) => count + file.deletions, 0),
    trackedFiles: tracked.size,
  };
}

function countRowDeltas(hunks: DiffHunk[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const row of hunk.rows) {
      if (row.kind === "insert" || row.kind === "replace") additions += 1;
      if (row.kind === "delete" || row.kind === "replace") deletions += 1;
    }
  }
  return { additions, deletions };
}

function gitDiffChunks(patch: string): string[] {
  return patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
}

const GIT_PATH_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

function decodeGitPath(raw: string): string {
  // Git C-quotes path bytes; decode octal escapes before interpreting UTF-8.
  if (!raw.startsWith('"')) return raw;
  if (!raw.endsWith('"')) throw new Error(`Invalid Git path: ${raw}`);

  const bytes: number[] = [];
  for (let index = 1; index < raw.length - 1; index++) {
    const char = raw[index]!;
    if (char !== "\\") {
      const codePoint = raw.codePointAt(index)!;
      bytes.push(...Buffer.from(String.fromCodePoint(codePoint), "utf8"));
      if (codePoint > 0xffff) index += 1;
      continue;
    }

    const escaped = raw[++index];
    if (escaped === undefined || index >= raw.length - 1) {
      throw new Error(`Invalid Git path escape: ${raw}`);
    }
    if (/^[0-7]$/.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && index + 1 < raw.length - 1 && /^[0-7]$/.test(raw[index + 1]!)) {
        octal += raw[++index]!;
      }
      bytes.push(Number.parseInt(octal, 8));
      continue;
    }
    const byte = GIT_PATH_ESCAPES[escaped];
    if (byte === undefined) throw new Error(`Invalid Git path escape: \\${escaped}`);
    bytes.push(byte);
  }
  return Buffer.from(bytes).toString("utf8");
}

function gitHeaderPath(raw: string, prefix: "a" | "b"): string {
  const decoded = decodeGitPath(raw);
  return decoded.startsWith(`${prefix}/`) ? decoded.slice(2) : decoded;
}

function gitDiffPath(chunk: string): { path: string; status: DiffFile["status"] } | undefined {
  if (/^Binary files /m.test(chunk)) return undefined;
  const plus = /^\+\+\+ (.+)$/m.exec(chunk);
  const minus = /^--- (.+)$/m.exec(chunk);
  const plusPath = plus ? gitHeaderPath(plus[1]!, "b") : undefined;
  const minusPath = minus ? gitHeaderPath(minus[1]!, "a") : undefined;
  const added = /^new file mode /m.test(chunk) || minusPath === "/dev/null";
  const deleted = /^deleted file mode /m.test(chunk) || plusPath === "/dev/null";
  const path = deleted ? minusPath : plusPath;
  if (!path || path === "/dev/null") return undefined;
  return { path, status: added ? "added" : deleted ? "deleted" : "modified" };
}

function parseGitUnifiedDiffChunks(chunks: string[]): DiffFile[] {
  const files: DiffFile[] = [];
  for (const chunk of chunks) {
    const meta = gitDiffPath(chunk);
    if (!meta) continue;
    const hunks = parseUnifiedPatch(chunk);
    if (hunks.length === 0) continue;
    const { additions, deletions } = countRowDeltas(hunks);
    files.push({ ...meta, additions, deletions, hunks });
  }
  return files;
}

export function parseGitUnifiedDiff(patch: string): DiffFile[] {
  return parseGitUnifiedDiffChunks(gitDiffChunks(patch));
}

const GIT_DIFF_TIMEOUT_MS = 30_000;

function gitDiffErrorMessage(output: { stdout: string; stderr: string }, ref: string): string {
  const text = `${output.stderr}
${output.stdout}`;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const fatal = lines.find((line) => /^fatal:/i.test(line));
  if (fatal) return fatal;
  const notRepo = lines.find((line) => /not a git repository/i.test(line));
  if (notRepo) return notRepo;
  return lines[0] ?? `git diff ${ref} failed`;
}

function gitDiffArgs(cwd: string, ref: string): string[] {
  if (ref === "" || ref.startsWith("-")) {
    throw new Error(`Invalid git ref: ${ref}`);
  }
  return ["-C", cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-color", ref, "--"];
}

function buildGitDiffFromOutput(stdout: string): SessionDiff {
  const chunks = gitDiffChunks(stdout);
  const files = parseGitUnifiedDiffChunks(chunks);
  return {
    files,
    additions: files.reduce((count, file) => count + file.additions, 0),
    deletions: files.reduce((count, file) => count + file.deletions, 0),
    trackedFiles: chunks.length,
  };
}

export function buildGitDiff(cwd: string, ref: string): SessionDiff {
  const args = gitDiffArgs(cwd, ref);
  const result = childProcess.spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: Infinity,
    // Keep sync callers bounded so a stalled git surfaces a one-line error.
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_DIFF_TIMEOUT_MS,
  });
  if (result.error) {
    // ETIMEDOUT's spawnSync message is opaque; keep the one-line fatal style.
    const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    throw new Error(timedOut ? `git diff ${ref} timed out` : result.error.message);
  }
  if (result.status !== 0) {
    throw new Error(gitDiffErrorMessage(result, ref));
  }
  return buildGitDiffFromOutput(result.stdout);
}

export async function buildGitDiffAsync(cwd: string, ref: string): Promise<SessionDiff> {
  const args = gitDiffArgs(cwd, ref);
  return await new Promise<SessionDiff>((resolve, reject) => {
    const child = childProcess.spawn("git", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const timeoutTimer = setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 3_000);
      killTimer.unref?.();
      fail(new Error(`git diff ${ref} timed out`));
    }, GIT_DIFF_TIMEOUT_MS);
    timeoutTimer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error) => fail(error));
    child.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        reject(new Error(gitDiffErrorMessage({ stdout, stderr }, ref)));
        return;
      }
      resolve(buildGitDiffFromOutput(stdout));
    });
  });
}
