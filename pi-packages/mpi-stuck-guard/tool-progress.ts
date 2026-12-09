import {
  isEditToolResult,
  isFindToolResult,
  isGrepToolResult,
  isLsToolResult,
  isReadToolResult,
  isWriteToolResult,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { normalizeReadPath, ReadProgress } from "./read-progress.js";

const TARGET_HISTORY_LIMIT = 64;
const OUTPUT_HISTORY_LIMIT = 16;
const OUTPUT_SAMPLE_EDGE_CHARS = 2048;
const OUTPUT_SIMILARITY_THRESHOLD = 0.85;

export type SimilarityWindowAction = "clear" | "reseed" | "accumulate";

interface OutputSample {
  readonly text: string;
  readonly bigrams: ReadonlyMap<string, number>;
}

/** Count adjacent character pairs, including multiplicity. */
export function bigramCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index < text.length - 1; index++) {
    const pair = text.slice(index, index + 2);
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return counts;
}

/** Dice coefficient over character bigrams; strings shorter than 2 chars match only by equality. */
export function textSimilarity(
  previous: string,
  current: string,
  previousBigrams: ReadonlyMap<string, number>,
  currentBigrams: ReadonlyMap<string, number>,
): number {
  if (previous === current) return 1;
  if (previous.length < 2 || current.length < 2) return 0;

  let sharedBigramCount = 0;
  for (const [pair, count] of previousBigrams) {
    sharedBigramCount += Math.min(count, currentBigrams.get(pair) ?? 0);
  }

  const combinedBigramCount = previous.length + current.length - 2;
  return (2 * sharedBigramCount) / combinedBigramCount;
}

function extractTargetPath(event: ToolResultEvent, cwd: string): string | undefined {
  if (isReadToolResult(event) || isEditToolResult(event) || isWriteToolResult(event)) {
    return normalizeReadPath(event.input.path, cwd);
  }
  if (isGrepToolResult(event) || isFindToolResult(event) || isLsToolResult(event)) {
    return normalizeReadPath(event.input.path ?? ".", cwd);
  }
  return undefined;
}

function extractOutputSample(event: ToolResultEvent): string {
  const parts: string[] = [];
  for (const block of event.content) {
    if (block.type === "text" && block.text.length > 0) {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image:${block.mimeType}:${block.data.length}]`);
    }
  }

  let text = parts.join("\n").trim();
  if (text.length === 0 && event.structuredContent !== undefined) {
    text = JSON.stringify(event.structuredContent) ?? "";
  }

  if (text.length > OUTPUT_SAMPLE_EDGE_CHARS * 2) {
    return `${text.slice(0, OUTPUT_SAMPLE_EDGE_CHARS)}\u0000${text.slice(-OUTPUT_SAMPLE_EDGE_CHARS)}`;
  }
  return text;
}

/** Track per-session tool progress from completed results to suppress non-stuck similarity alerts. */
export class ToolProgress {
  private readonly readProgress = new ReadProgress();
  private readonly seenTargets = new Set<string>();
  private recentOutputs: OutputSample[] = [];

  resetTool(): void {
    this.recentOutputs = [];
  }

  reset(): void {
    this.readProgress.reset();
    this.seenTargets.clear();
    this.recentOutputs = [];
  }

  record(event: ToolResultEvent, cwd: string, trackOutput = true): SimilarityWindowAction {
    if (event.isError) return "accumulate";

    if (isEditToolResult(event) || isWriteToolResult(event)) {
      return "clear";
    }

    if (isReadToolResult(event)) {
      const target = extractTargetPath(event, cwd);
      const hasNewLines = this.readProgress.record(event, cwd);
      const isNewTarget = target !== undefined && this.recordTarget("read", target);
      if (hasNewLines) return "clear";
      return isNewTarget ? "reseed" : "accumulate";
    }

    const target = extractTargetPath(event, cwd);
    const isNewTarget = target !== undefined && this.recordTarget(event.toolName, target);
    // Always record output even on a new target so a follow-up call with the same output cannot look novel.
    const isNewOutput = trackOutput && this.recordOutput(extractOutputSample(event));
    return isNewTarget || isNewOutput ? "reseed" : "accumulate";
  }

  private recordTarget(tool: string, target: string): boolean {
    const key = `${tool}\u0000${target}`;
    if (this.seenTargets.has(key)) return false;

    this.seenTargets.add(key);
    if (this.seenTargets.size > TARGET_HISTORY_LIMIT) {
      this.seenTargets.delete(this.seenTargets.values().next().value!);
    }
    return true;
  }

  private recordOutput(sample: string): boolean {
    if (sample.length === 0) return false;

    for (const previous of this.recentOutputs) {
      if (previous.text === sample) return false;
    }

    const bigrams = bigramCounts(sample);
    for (const previous of this.recentOutputs) {
      const similarity = textSimilarity(previous.text, sample, previous.bigrams, bigrams);
      if (similarity >= OUTPUT_SIMILARITY_THRESHOLD) return false;
    }

    this.recentOutputs.push({ text: sample, bigrams });
    if (this.recentOutputs.length > OUTPUT_HISTORY_LIMIT) {
      this.recentOutputs.shift();
    }
    return true;
  }
}
