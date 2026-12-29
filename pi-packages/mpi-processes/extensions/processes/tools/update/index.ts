import type { ProcessManager } from "../../../../src/manager/index.js";
import { LIVE_STATUSES } from "../../../../src/types.js";
import type {
  LogMatcherConfig,
  NotificationRegistry,
  WatchRemoveSpec,
  WatchUpdateResult,
} from "../../notifications/registry.js";
import { normalizeLogMatchItems } from "../notify.js";
import type { ProcessesParamsType, UpdateDetails } from "../schema.js";

export function executeUpdate(
  params: ProcessesParamsType,
  manager: ProcessManager,
  notifications: NotificationRegistry,
): UpdateDetails {
  if (!params.id) {
    return {
      action: "update",
      ok: false,
      error: "process update requires id",
      renamed: false,
      previousName: null,
      watches: { mode: null, before: [], applied: [], count: 0, items: [] },
    };
  }

  const before = manager.get(params.id);
  if (!before) {
    return {
      action: "update",
      ok: false,
      error: `process not found: ${params.id}`,
      renamed: false,
      previousName: null,
      watches: { mode: null, before: [], applied: [], count: 0, items: [] },
    };
  }

  if (!LIVE_STATUSES.has(before.status)) {
    return {
      action: "update",
      ok: false,
      error: `process update requires a running process; ${params.id} has status ${before.status}`,
      process: before,
      renamed: false,
      previousName: null,
      watches: { mode: null, before: [], applied: [], count: 0, items: [] },
    };
  }

  const name = params.name?.trim();
  if (name === "" || (name === undefined && !params.watches)) {
    return {
      action: "update",
      ok: false,
      error:
        name === ""
          ? "process update name must be non-empty"
          : "process update requires name or watches",
      process: before,
      renamed: false,
      previousName: null,
      watches: { mode: null, before: [], applied: [], count: 0, items: [] },
    };
  }

  // Watch validation can fail. Rename only after it succeeds, so observers of
  // the rename event also see the new watches.
  const watchesBefore = notifications.getWatchState(params.id)?.logMatches ?? [];
  const watchResult = applyWatchUpdate(params.id, params.watches, notifications);
  if (params.watches && !watchResult) {
    return {
      action: "update",
      ok: false,
      error: `process update could not update watches for ${params.id}`,
      process: before,
      renamed: false,
      previousName: null,
      watches: {
        mode: params.watches.mode,
        before: watchesBefore,
        applied: [],
        count: watchesBefore.length,
        items: watchesBefore,
      },
    };
  }

  const process = name === undefined ? before : manager.rename(params.id, name);
  if (!process) {
    return {
      action: "update",
      ok: false,
      error: `process not found: ${params.id}`,
      renamed: false,
      previousName: null,
      watches: { mode: null, before: [], applied: [], count: 0, items: [] },
    };
  }

  const renamed = before.name !== process.name;
  const currentWatches = watchResult?.logMatches ?? watchesBefore;
  let watchesApplied: LogMatcherConfig[] = [];
  if (params.watches?.mode === "append")
    watchesApplied = currentWatches.slice(watchesBefore.length);
  if (params.watches?.mode === "replace") watchesApplied = currentWatches;

  return {
    action: "update",
    ok: true,
    process,
    renamed,
    previousName: renamed ? before.name : null,
    watches: {
      mode: params.watches?.mode ?? null,
      before: watchesBefore,
      applied: watchesApplied,
      count: currentWatches.length,
      items: currentWatches,
    },
  };
}

function applyWatchUpdate(
  processId: string,
  watches: ProcessesParamsType["watches"],
  notifications: NotificationRegistry,
): WatchUpdateResult | null {
  if (!watches) return null;

  const { mode } = watches;

  if (mode === "clear") {
    return notifications.clearWatches(processId);
  }

  const items = watches.items;
  if (!items || items.length === 0) {
    throw new Error(`process update watches.items is required for mode=${mode}`);
  }

  if (mode === "append" || mode === "replace") {
    const normalized = normalizeLogMatchItems(items, {
      actionLabel: "process update",
      pathPrefix: "watches.items",
    });

    return mode === "append"
      ? notifications.appendWatches(processId, normalized)
      : notifications.replaceWatches(processId, normalized);
  }

  if (mode === "remove") {
    const specs = normalizeWatchRemoveSpecs(items);
    return notifications.removeWatches(processId, specs);
  }

  throw new Error(`unsupported watch update mode: ${String(mode)}`);
}

type WatchUpdateItem = NonNullable<NonNullable<ProcessesParamsType["watches"]>["items"]>[number];

function normalizeWatchRemoveSpecs(items: WatchUpdateItem[]): WatchRemoveSpec[] {
  return items.map((item, index) => {
    if (item.index !== undefined) {
      return { index: item.index };
    }

    if (item.pattern !== undefined) {
      if (item.pattern.trim().length === 0) {
        throw new Error(`process update watches.items[${index}].pattern must not be empty`);
      }

      if (item.mode === "regex") {
        try {
          new RegExp(item.pattern);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `process update watches.items[${index}].pattern is not a valid regular expression: ${message}`,
          );
        }
      }

      return {
        pattern: item.pattern,
        mode: item.mode,
        stream: item.stream,
        repeat: item.repeat,
        on: item.on,
      };
    }

    throw new Error(
      `process update watches.items[${index}] requires either index or pattern for remove mode`,
    );
  });
}

export function formatUpdateDetails(details: UpdateDetails): string {
  if (!details.ok) {
    return details.error ?? "process update failed";
  }

  const parts: string[] = [];

  if (details.renamed && details.previousName && details.process) {
    parts.push(
      `Renamed process from "${details.previousName}" to "${details.process.name}" (${details.process.id}).`,
    );
  } else if (details.process) {
    parts.push(`Updated process ${details.process.name} (${details.process.id}).`);
  }

  const { mode, applied, before, count } = details.watches;

  if (mode === "append") {
    parts.push(
      `Appended ${applied.length} watch${applied.length === 1 ? "" : "es"}; ${count} active.`,
    );
  } else if (mode === "replace") {
    parts.push(
      `Replaced ${before.length} with ${applied.length} watch${applied.length === 1 ? "" : "es"}; ${count} active.`,
    );
  } else if (mode === "remove") {
    const removed = before.length - count;
    parts.push(`Removed ${removed} watch${removed === 1 ? "" : "es"}; ${count} active.`);
  } else if (mode === "clear") {
    parts.push(
      `Cleared ${before.length} watch${before.length === 1 ? "" : "es"}; ${count} active.`,
    );
  }

  return parts.join(" ") || "Updated process.";
}
