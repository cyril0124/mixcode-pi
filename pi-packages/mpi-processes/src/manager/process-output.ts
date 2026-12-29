import type { ManagerEvent } from "../types.js";
import { trimIncompleteUtf8Suffix } from "../utils/buffer.js";
import type { ManagedProcessRecord } from "./internal-types.js";
import {
  MAX_LINE_BYTES,
  MAX_LINES_PER_EMIT,
  MAX_PENDING_LINE_BYTES,
  MAX_TAIL_READ_BYTES,
  TRUNCATION_SUFFIX,
} from "./limits.js";
import type { ProcessLogStore } from "./process-log-store.js";

interface ProcessOutputDeps {
  emit: (event: ManagerEvent) => void;
  logStore: ProcessLogStore;
  throttleMs?: number;
}

type OutputLine = ManagedProcessRecord["appendedLines"][number];

interface PublishedOutput {
  lines: OutputLine[];
  bytes: number;
  sequence: number;
  lastEmitAt: number;
  timer?: NodeJS.Timeout;
}

export class ProcessOutput {
  private emit: (event: ManagerEvent) => void;
  private logStore: ProcessLogStore;
  private throttleMs: number;

  private readonly published = new Map<string, PublishedOutput>();

  constructor(deps: ProcessOutputDeps) {
    this.emit = deps.emit;
    this.logStore = deps.logStore;
    this.throttleMs = deps.throttleMs ?? 100;
  }

  onStdoutChunk(record: ManagedProcessRecord, data: Buffer): void {
    this.extractCompleteLines(record, "stdout", data);
  }

  onStderrChunk(record: ManagedProcessRecord, data: Buffer): void {
    this.extractCompleteLines(record, "stderr", data);
  }

  // Disk writes and UI notifications run independently. A live snapshot must end
  // at the same batch boundary where its subscriber starts receiving updates.
  snapshot(id: string, count: number): { sequence: number; lines: OutputLine[] } {
    const state = this.published.get(id);
    return {
      sequence: state?.sequence ?? 0,
      lines: state && count > 0 ? state.lines.slice(-count) : [],
    };
  }

  flush(record: ManagedProcessRecord): void {
    this.flushPendingLines(record);
    this.publish(record);
  }

  clear(id: string): void {
    const state = this.published.get(id);
    if (state?.timer) clearTimeout(state.timer);
    this.published.delete(id);
  }

  clearAll(): void {
    for (const id of this.published.keys()) this.clear(id);
  }

  private notify(record: ManagedProcessRecord): void {
    if (!record.appendedLines.length) return;
    const state = this.published.get(record.id);
    const elapsed = Date.now() - (state?.lastEmitAt ?? 0);
    if (!state || elapsed >= this.throttleMs) {
      this.publish(record);
    } else if (!state.timer) {
      state.timer = setTimeout(() => this.publish(record), this.throttleMs - elapsed);
    }
  }

  private publish(record: ManagedProcessRecord): void {
    const batch = record.appendedLines;
    if (!batch.length) return;
    record.appendedLines = [];
    const state: PublishedOutput = this.published.get(record.id) ?? {
      lines: [],
      bytes: 0,
      sequence: 0,
      lastEmitAt: 0,
    };
    if (state.timer) clearTimeout(state.timer);
    state.timer = undefined;
    state.lastEmitAt = Date.now();
    state.sequence++;
    state.lines.push(...batch);
    for (const line of batch) state.bytes += Buffer.byteLength(line.text);
    let discard = 0;
    while (state.bytes > MAX_TAIL_READ_BYTES || state.lines.length - discard > MAX_LINES_PER_EMIT) {
      state.bytes -= Buffer.byteLength(state.lines[discard++]!.text);
    }
    if (discard) state.lines.splice(0, discard);
    this.published.set(record.id, state);
    this.emit({
      type: "process_output_changed",
      id: record.id,
      sequence: state.sequence,
      appendedText: batch,
    });
  }

  private flushPendingLines(record: ManagedProcessRecord): void {
    for (const source of ["stdout", "stderr"] as const) {
      const pending = this.getPending(record, source);
      if (pending.length) this.appendLine(record, source, pending.toString("utf-8"));
      this.setPending(record, source, Buffer.alloc(0));
      this.setOverflowed(record, source, false);
    }
  }

  private extractCompleteLines(
    record: ManagedProcessRecord,
    source: "stdout" | "stderr",
    data: Buffer,
  ): void {
    let pending = this.getPending(record, source);
    let overflowed = this.getOverflowed(record, source);
    let cursor = 0;

    if (overflowed) {
      const newline = data.indexOf(0x0a);
      if (newline === -1) return;
      cursor = newline + 1;
      overflowed = false;
      pending = Buffer.alloc(0);
    }

    let newline = data.indexOf(0x0a, cursor);
    while (newline !== -1) {
      const line = this.buildBoundedLine(pending, data.subarray(cursor, newline), true);
      this.appendLine(record, source, line);
      pending = Buffer.alloc(0);
      cursor = newline + 1;
      newline = data.indexOf(0x0a, cursor);
    }

    const tail = data.subarray(cursor);
    const tailLength = tail.length;
    if (pending.length + tailLength > MAX_PENDING_LINE_BYTES) {
      const line = this.buildBoundedLine(pending, tail, false);
      this.appendLine(record, source, line);
      pending = Buffer.alloc(0);
      overflowed = true;
      // The raw stdout/stderr log still has the complete bytes. Dropping the
      // event-stream tail avoids turning one huge logical line into thousands
      // of synthetic lines in UI buffers.
    } else {
      pending =
        pending.length === 0
          ? Buffer.from(tail)
          : Buffer.concat([pending, tail], pending.length + tail.length);
    }

    this.setPending(record, source, pending);
    this.setOverflowed(record, source, overflowed);
    this.notify(record);
  }

  private buildBoundedLine(pending: Buffer, segment: Buffer, stripCarriageReturn: boolean): string {
    let pendingEnd = pending.length;
    let segmentEnd = segment.length;
    if (stripCarriageReturn) {
      if (segmentEnd > 0 && segment[segmentEnd - 1] === 0x0d) segmentEnd--;
      else if (segmentEnd === 0 && pendingEnd > 0 && pending[pendingEnd - 1] === 0x0d) {
        pendingEnd--;
      }
    }

    const totalLength = pendingEnd + segmentEnd;
    if (totalLength <= MAX_PENDING_LINE_BYTES) {
      if (pendingEnd === 0) {
        return segment.subarray(0, segmentEnd).toString("utf-8");
      }
      return Buffer.concat(
        [pending.subarray(0, pendingEnd), segment.subarray(0, segmentEnd)],
        totalLength,
      ).toString("utf-8");
    }

    const prefix = Buffer.allocUnsafe(MAX_PENDING_LINE_BYTES);
    const pendingLength = Math.min(pendingEnd, MAX_PENDING_LINE_BYTES);
    pending.copy(prefix, 0, 0, pendingLength);
    const segmentLength = MAX_PENDING_LINE_BYTES - pendingLength;
    segment.copy(prefix, pendingLength, 0, segmentLength);
    return `${trimIncompleteUtf8Suffix(prefix).toString("utf-8")}${TRUNCATION_SUFFIX}`;
  }

  private appendLine(record: ManagedProcessRecord, type: "stdout" | "stderr", text: string): void {
    this.logStore.appendCombinedLine(record.combinedFile, type, text);
    record.appendedLines.push({ type, text: this.clampLine(text) });
    // Watches must see the start of a burst even if it fills a batch before the throttle expires.
    if (record.appendedLines.length === MAX_LINES_PER_EMIT) this.publish(record);
  }

  private clampLine(text: string): string {
    if (Buffer.byteLength(text) <= MAX_LINE_BYTES) return text;
    const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX);
    const prefix = Buffer.from(text).subarray(0, MAX_LINE_BYTES - suffixBytes);
    return `${trimIncompleteUtf8Suffix(prefix).toString("utf-8")}${TRUNCATION_SUFFIX}`;
  }

  private getPending(record: ManagedProcessRecord, source: "stdout" | "stderr"): Buffer {
    return source === "stdout" ? record.stdoutPendingLine : record.stderrPendingLine;
  }

  private setPending(
    record: ManagedProcessRecord,
    source: "stdout" | "stderr",
    value: Buffer,
  ): void {
    if (source === "stdout") record.stdoutPendingLine = value;
    else record.stderrPendingLine = value;
  }

  private getOverflowed(record: ManagedProcessRecord, source: "stdout" | "stderr"): boolean {
    return source === "stdout" ? record.stdoutLineOverflowed : record.stderrLineOverflowed;
  }

  private setOverflowed(
    record: ManagedProcessRecord,
    source: "stdout" | "stderr",
    value: boolean,
  ): void {
    if (source === "stdout") record.stdoutLineOverflowed = value;
    else record.stderrLineOverflowed = value;
  }

  [Symbol.dispose](): void {
    this.clearAll();
  }
}
