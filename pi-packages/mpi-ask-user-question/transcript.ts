import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { ThemeLike } from "./dialog.js";
import {
  type AskUserQuestionDetails,
  prepareQuestionArguments,
  type TspNode,
  type TspRenderContext,
} from "./types.js";

interface TspCapableComponent extends Component {
  renderTsp(context: TspRenderContext): TspNode | readonly TspNode[] | null;
}

function extractHeaders(args: unknown): string[] {
  const prepared = prepareQuestionArguments(args);
  if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) return [];
  const rawQuestions = (prepared as Record<string, unknown>).questions;
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions
    .map((q) =>
      q && typeof q === "object" && typeof (q as Record<string, unknown>).header === "string"
        ? ((q as Record<string, unknown>).header as string)
        : "",
    )
    .filter(Boolean);
}

function isAskDetails(value: unknown): value is AskUserQuestionDetails {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.cancelled === "boolean" && Array.isArray(obj.answers);
}

/** Dual-skin tool call header renderer (regular TUI + native Tern TSP). */
export function renderAskCall(args: unknown, theme: ThemeLike): TspCapableComponent {
  const headers = extractHeaders(args);
  const titleText = headers.length > 0 ? headers.join(" · ") : "Questions";

  return {
    render(width: number): string[] {
      const label = theme.fg("toolTitle", theme.bold("Ask"));
      const suffix = headers.length > 0 ? ` ${theme.fg("accent", titleText)}` : "";
      return [truncateToWidth(`${label}${suffix}`, Math.max(8, width), "…")];
    },
    invalidate(): void {},
    renderTsp(): TspNode {
      return {
        id: "call",
        k: "row",
        p: { gap: "xs", align: "center", wrap: true },
        c:
          headers.length > 0
            ? headers.map((header, idx) => ({
                id: `h.${idx}`,
                k: "badge",
                p: { text: header, tone: "accent" },
              }))
            : [
                {
                  id: "h.empty",
                  k: "text",
                  p: { text: "Waiting for user answer...", tone: "muted" },
                },
              ],
      };
    },
  };
}

/** Dual-skin tool result receipt renderer (regular TUI + native Tern TSP). */
export function renderAskResult(
  result: {
    readonly content: readonly { readonly type: string; readonly text?: string }[];
    readonly details?: unknown;
  },
  theme: ThemeLike,
  options: { readonly expanded: boolean; readonly isError: boolean },
): TspCapableComponent {
  const details = isAskDetails(result.details) ? result.details : undefined;
  const firstText =
    result.content
      .find((b) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0)
      ?.text?.split("\n")[0] ?? "";

  return {
    render(width: number): string[] {
      const safeWidth = Math.max(10, width);
      if (options.isError || details?.error) {
        return [
          truncateToWidth(theme.fg("error", `✗ ${details?.error ?? firstText}`), safeWidth, "…"),
        ];
      }
      if (!details) {
        return [
          truncateToWidth(theme.fg("success", `✓ ${firstText || "Answered"}`), safeWidth, "…"),
        ];
      }
      if (details.cancelled) {
        if (details.timedOut) {
          const waitLabel =
            typeof details.timeoutSeconds === "number" && details.timeoutSeconds > 0
              ? ` (${details.timeoutSeconds}s)`
              : "";
          return [
            truncateToWidth(
              theme.fg("warning", `✗ Timed out${waitLabel} — cancelled (no recommended option)`),
              safeWidth,
              "…",
            ),
          ];
        }
        return [truncateToWidth(theme.fg("dim", "✗ User declined questionnaire"), safeWidth, "…")];
      }
      const lines: string[] = [];
      if (details.autoSubmitted) {
        const waitLabel =
          typeof details.timeoutSeconds === "number" && details.timeoutSeconds > 0
            ? ` after ${details.timeoutSeconds}s`
            : "";
        lines.push(
          truncateToWidth(
            theme.fg("warning", `! Auto-selected on timeout${waitLabel} (not user-confirmed)`),
            safeWidth,
            "…",
          ),
        );
      }
      for (const ans of details.answers) {
        const parts: string[] = [];
        if (ans.selectedOptions.length > 0) parts.push(ans.selectedOptions.join(", "));
        if (ans.customText) parts.push(ans.customText);
        const prefix = details.answers.length > 1 ? `${theme.bold(ans.header)}: ` : "";
        lines.push(
          truncateToWidth(
            `${theme.fg("success", "✓")} ${prefix}${parts.join(" | ") || "(no answer)"}`,
            safeWidth,
            "…",
          ),
        );
        if (options.expanded && ans.notes) {
          lines.push(
            truncateToWidth(`  ${theme.fg("muted", `Note: ${ans.notes}`)}`, safeWidth, "…"),
          );
        }
      }
      if (details.globalNote) {
        lines.push(
          truncateToWidth(`  ${theme.fg("muted", `Note: ${details.globalNote}`)}`, safeWidth, "…"),
        );
      }
      return lines.length > 0 ? lines : [theme.fg("success", "✓ Answered")];
    },
    invalidate(): void {},
    renderTsp(): TspNode {
      if (options.isError || details?.error) {
        return {
          id: "err",
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            { id: "err.ic", k: "icon", p: { name: "x-circle", tone: "error" } },
            { id: "err.t", k: "text", p: { text: details?.error ?? firstText, tone: "error" } },
          ],
        };
      }
      if (!details) {
        return {
          id: "ok",
          k: "text",
          p: { text: firstText || "Answered", tone: "success" },
        };
      }
      if (details.cancelled) {
        if (details.timedOut) {
          const waitLabel =
            typeof details.timeoutSeconds === "number" && details.timeoutSeconds > 0
              ? ` after ${details.timeoutSeconds}s`
              : "";
          return {
            id: "timeout-cancel",
            k: "row",
            p: { gap: "xs", align: "center", wrap: true },
            c: [
              { id: "timeout-cancel.ic", k: "icon", p: { name: "clock", tone: "warning" } },
              {
                id: "timeout-cancel.b",
                k: "badge",
                p: { text: "Timed out", tone: "warning" },
              },
              {
                id: "timeout-cancel.t",
                k: "text",
                p: {
                  text: `Cancelled${waitLabel} (no recommended option)`,
                  tone: "muted",
                },
              },
            ],
          };
        }
        return {
          id: "cancel",
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            { id: "cancel.ic", k: "icon", p: { name: "x-circle", tone: "muted" } },
            {
              id: "cancel.t",
              k: "text",
              p: { text: "User declined questionnaire", tone: "muted" },
            },
          ],
        };
      }

      const rows: TspNode[] = [];
      if (details.autoSubmitted) {
        const waitLabel =
          typeof details.timeoutSeconds === "number" && details.timeoutSeconds > 0
            ? `Auto-selected (${details.timeoutSeconds}s timeout)`
            : "Auto-selected on timeout";
        rows.push({
          id: "auto-timeout",
          k: "row",
          p: { gap: "xs", align: "center", wrap: true },
          c: [
            { id: "auto-timeout.ic", k: "icon", p: { name: "clock", tone: "warning" } },
            { id: "auto-timeout.b", k: "badge", p: { text: waitLabel, tone: "warning" } },
            {
              id: "auto-timeout.t",
              k: "text",
              p: { text: "Not confirmed by user", tone: "muted" },
            },
          ],
        });
      }

      for (let idx = 0; idx < details.answers.length; idx++) {
        const ans = details.answers[idx]!;
        const parts: string[] = [];
        if (ans.selectedOptions.length > 0) parts.push(ans.selectedOptions.join(", "));
        if (ans.customText) parts.push(ans.customText);
        const answerText = parts.join(" | ") || "(no answer)";
        const rowChildren: TspNode[] = [
          { id: `r.${idx}.h`, k: "badge", p: { text: ans.header, tone: "accent" } },
          { id: `r.${idx}.a`, k: "text", p: { text: answerText } },
        ];
        const colChildren: TspNode[] = [
          {
            id: `r.${idx}.row`,
            k: "row",
            p: { gap: "xs", align: "center", wrap: true },
            c: rowChildren,
          },
        ];
        if (ans.notes) {
          colChildren.push({
            id: `r.${idx}.note`,
            k: "text",
            p: { text: `Note: ${ans.notes}`, tone: "muted" },
          });
        }
        rows.push({ id: `r.${idx}`, k: "col", p: { gap: "xs" }, c: colChildren });
      }

      if (details.globalNote) {
        rows.push({
          id: "global-note",
          k: "text",
          p: { text: `Note: ${details.globalNote}`, tone: "muted" },
        });
      }

      return { id: "summary", k: "col", p: { gap: "xs" }, c: rows };
    },
  };
}
