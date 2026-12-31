import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type CompactionResult,
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
  estimateTokens,
  findCutPoint,
  generateSummaryWithUsage,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export interface Budget {
  window: number;
  used: number | null;
  prepare: number;
  threshold: number;
  keep: number;
  reserve: number;
  enabled: boolean;
  model: string;
}

export function budgetFor(pi: ExtensionAPI, ctx: ExtensionContext): Budget | undefined {
  const usage = ctx.getContextUsage();
  if (!usage || !ctx.model || usage.contextWindow <= 0) return undefined;
  const model = `${ctx.model.provider}/${ctx.model.id}`;
  const config = pi.getSettings().compaction;
  const override = config?.modelOverrides?.[model];
  const reserve =
    override?.reserveTokens ?? config?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  const keep =
    override?.keepRecentTokens ??
    config?.keepRecentTokens ??
    DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
  const threshold = Math.max(0, usage.contextWindow - reserve);
  const lead = Math.min(64_000, Math.floor(usage.contextWindow / 10));
  return {
    window: usage.contextWindow,
    used: usage.tokens,
    prepare: Math.max(0, threshold - lead),
    threshold,
    keep,
    reserve,
    enabled: config?.enabled ?? true,
    model,
  };
}

export interface Snapshot {
  budget: Budget;
  leaf: SessionEntry;
  length: number;
  firstKeptEntryId: string;
}

export function isCurrent(snapshot: Snapshot, budget: Budget, branch: SessionEntry[]): boolean {
  const before = snapshot.budget;
  if (
    !budget.enabled ||
    before.model !== budget.model ||
    before.window !== budget.window ||
    before.keep !== budget.keep ||
    before.reserve !== budget.reserve
  )
    return false;
  // Pi's branch is append-only. Edits can change a projected message without changing its ID.
  return (
    branch[snapshot.length - 1] === snapshot.leaf &&
    !branch
      .slice(snapshot.length)
      .some((entry) => entry.type === "context_edit" || entry.type === "compaction")
  );
}

interface Plan {
  snapshot: Snapshot;
  messages: Parameters<typeof generateSummaryWithUsage>[0];
  previousSummary?: string;
}

export function prepare(ctx: ExtensionContext, budget: Budget): Plan | undefined {
  const branch = ctx.sessionManager.getBranch();
  const leaf = branch.at(-1);
  if (!leaf || leaf.type === "compaction") return;
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const previous = entries[0]?.sourceEntry;
  const start = previous?.type === "compaction" ? 1 : 0;
  const cut = findCutPoint(
    entries.map((e) => e.sourceEntry),
    start,
    entries.length,
    budget.keep,
  );
  const first = entries[cut.firstKeptEntryIndex];
  if (!first || cut.firstKeptEntryIndex <= start) return;
  const messages = entries
    .slice(start, cut.firstKeptEntryIndex)
    .flatMap((e) => e.messages)
    .filter((m) => m.role !== "system");
  if (!messages.length) return;
  const snapshot: Snapshot = {
    budget,
    leaf,
    length: branch.length,
    firstKeptEntryId: first.sourceEntry.id,
  };
  return {
    snapshot,
    messages,
    previousSummary: previous?.type === "compaction" ? previous.summary : undefined,
  };
}

export async function summarize(
  ctx: ExtensionContext,
  plan: Plan,
  model: NonNullable<ExtensionContext["model"]>,
  signal: AbortSignal,
  thinking?: ModelThinkingLevel,
) {
  const registry = ctx.modelRegistry;
  const result = await generateSummaryWithUsage(
    plan.messages,
    model,
    undefined,
    undefined,
    undefined,
    signal,
    undefined,
    plan.previousSummary,
    thinking && thinking !== "off" ? clampThinkingLevel(model, thinking) : undefined,
    registry.streamSimple.bind(registry),
  );
  signal.throwIfAborted();
  if (!result.text.trim()) throw new Error("Empty summary");
  return result;
}

export type Summary = Awaited<ReturnType<typeof summarize>>;

export function reuse(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  budget: Budget,
  snapshot: Snapshot,
  summary: Summary,
): CompactionResult | undefined {
  const { preparation, branchEntries } = event;
  if (
    event.reason !== "threshold" ||
    event.customInstructions ||
    event.signal.aborted ||
    !isCurrent(snapshot, budget, branchEntries)
  )
    return;
  if (
    !preparation.settings.enabled ||
    preparation.settings.reserveTokens !== budget.reserve ||
    preparation.settings.keepRecentTokens !== budget.keep
  )
    return;
  // The cached summary covers only the original prefix, never the newer native cut.
  const retained = branchEntries.findIndex((entry) => entry.id === snapshot.firstKeptEntryId);
  if (
    retained < 0 ||
    retained > branchEntries.findIndex((entry) => entry.id === preparation.firstKeptEntryId)
  )
    return;
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const first = entries.findIndex((entry) => entry.sourceEntry.id === snapshot.firstKeptEntryId);
  if (first < 0) return;
  let after = Math.ceil(summary.text.length / 4);
  for (const entry of entries.slice(first)) {
    for (const message of entry.messages) after += estimateTokens(message);
  }
  if (after >= Math.min(budget.threshold, preparation.tokensBefore)) return;
  return {
    summary: summary.text,
    firstKeptEntryId: snapshot.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: summary.usage,
  };
}
