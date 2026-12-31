import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import type { Budget } from "./summary.js";

const title = "Background compaction";
const root = "mpi.bg-compact";
const filterId = `${root}.filter`;
const closeId = `${root}.close`;

interface TspContext {
  cols: number;
  rows: number;
  capabilities?: { touch?: boolean; viewportPx?: { w: number }; features?: ReadonlySet<string> };
}

interface TspEvent {
  ev: string;
  id?: string;
  act?: string;
  focused?: boolean;
  from?: number;
  to?: number;
  text?: string;
  cursor?: number;
  len?: number;
}

interface NativeInput {
  getTspInputSnapshot?(): { cursor: number };
  applyTspRangeEdit?(
    from: number,
    to: number,
    text: string,
    cursor?: number,
    len?: number,
  ): boolean;
  applyTspUndo?(): void;
}

type Meter = Pick<Budget, "used" | "window" | "prepare" | "threshold" | "enabled">;

function fields(line: string) {
  const split = line.indexOf(": ");
  return split < 0
    ? { label: "", value: line }
    : { label: line.slice(0, split), value: line.slice(split + 2) };
}

function highlighted(label: string) {
  return (
    label === "Remaining" ||
    label === "Preparation triggers" ||
    label === "Auto-compaction triggers"
  );
}

function stateTone(value: string) {
  switch (value) {
    case "Ready":
      return "success";
    case "Compact failed":
    case "Summary failed":
    case "Timed out":
      return "error";
    case "Cancelled":
      return "warning";
    case "Off":
      return "muted";
    default:
      return "accent";
  }
}

function detailRow(line: string, index: number, cols: number) {
  const id = `${root}.line.${index}`;
  const { label, value } = fields(line);
  const state = label === "State";
  const tone = stateTone(value);
  if (!label) return { id, k: "text", p: { text: value, tone: "muted", aria: line, wrap: "word" } };
  const stack = visibleWidth(line) > Math.min(50, cols - 7);
  return {
    id,
    k: stack ? "col" : "row",
    p: { aria: line, gap: "xs", ...(stack ? {} : { align: "center" }) },
    c: [
      { id: id + ".label", k: "text", p: { spans: [{ t: label, s: "muted" }] } },
      ...(!stack ? [{ id: id + ".space", k: "spacer", p: { grow: 1, size: "xs" } }] : []),
      state
        ? { id: id + ".state", k: "badge", p: { text: value, tone } }
        : {
            id: id + ".value",
            k: "text",
            p: {
              ...(highlighted(label) || label === "Over threshold"
                ? {
                    spans: [
                      { t: value, s: highlighted(label) ? "accent strong" : "warning strong" },
                    ],
                  }
                : { text: value }),
              selectable: true,
              wrap: "word",
            },
          },
    ],
  };
}

export async function showDetails(
  ctx: ExtensionContext,
  lines: readonly string[],
  budget?: Meter,
): Promise<void> {
  const ratio =
    budget && budget.used !== null
      ? Math.max(0, Math.min(1, budget.used / budget.window))
      : undefined;
  const percent = ratio === undefined ? "?" : `${Math.round(ratio * 100)}%`;
  await ctx.ui.custom<void>(
    (tui, theme, _keys, done) => {
      const filter: Input & NativeInput = new Input();
      let offset = 0;
      let page = 1;
      let last = 0;

      function matches() {
        const query = filter.getValue().trim().toLowerCase();
        const found = lines.filter((line) => line.toLowerCase().includes(query));
        return found.length ? found : ["No matches"];
      }

      function windowOf(rows: string[], height: number) {
        page = Math.max(1, height);
        last = Math.max(0, rows.length - page);
        offset = Math.min(offset, last);
        return rows.slice(offset, offset + page);
      }

      function handleInput(data: string) {
        const before = filter.getValue();
        if (matchesKey(data, "ctrl+c")) return done();
        if (matchesKey(data, "escape") && (filter.focused || before)) {
          filter.focused = false;
          filter.setValue("");
        } else if (matchesKey(data, "ctrl+j")) offset++;
        else if (matchesKey(data, "ctrl+k")) offset--;
        else if (filter.focused) {
          if (matchesKey(data, "enter")) filter.focused = false;
          else filter.handleInput(data);
        } else if (matchesKey(data, "escape") || data === "q") return done();
        else if (data === "/") filter.focused = true;
        else if (data === "j" || matchesKey(data, "down")) offset++;
        else if (data === "k" || matchesKey(data, "up")) offset--;
        else if (data === "g" || matchesKey(data, "home")) offset = 0;
        else if (data === "G" || matchesKey(data, "end")) offset = last;
        else if (matchesKey(data, "ctrl+d")) offset += Math.ceil(page / 2);
        else if (matchesKey(data, "ctrl+u")) offset -= Math.ceil(page / 2);
        else if (matchesKey(data, "ctrl+f") || matchesKey(data, "pageDown")) offset += page;
        else if (matchesKey(data, "ctrl+b") || matchesKey(data, "pageUp")) offset -= page;
        else return;
        offset = before === filter.getValue() ? Math.max(0, Math.min(last, offset)) : 0;
        tui.requestRender();
      }

      function render(width: number) {
        const inner = Math.max(1, width - 4);
        const border = (text: string) => theme.fg("border", text);
        const frame = (line: string) => {
          const text = truncateToWidth(line, inner);
          return border("│ ") + text + " ".repeat(inner - visibleWidth(text)) + border(" │");
        };
        const rows = matches().flatMap((line) => {
          const { label, value } = fields(line);
          if (!label) return wrapTextWithAnsi(theme.fg("dim", value), inner);
          const gap = inner - visibleWidth(label) - visibleWidth(value);
          const key = theme.fg("muted", label);
          const tone =
            label === "State"
              ? stateTone(value)
              : label === "Over threshold"
                ? "warning"
                : highlighted(label)
                  ? "accent"
                  : undefined;
          const shown = tone ? theme.fg(tone, theme.bold(value)) : value;
          const result =
            gap >= 2 ? [key + " ".repeat(gap) + shown] : [key, ...wrapTextWithAnsi(shown, inner)];
          if (label === "Context" && ratio !== undefined && inner >= 18) {
            const width = inner - percent.length - 2;
            const fill = Math.round(ratio * width);
            result.push(
              theme.fg("accent", "━".repeat(fill)) +
                theme.fg("dim", "─".repeat(width - fill)) +
                "  " +
                percent,
            );
          }
          return result;
        });
        const visible = windowOf(rows, tui.terminal.rows - 3);
        const range = last ? `${offset + 1}–${offset + visible.length}/${rows.length} ` : "";
        const hints = inner >= 44 ? "q close · / filter · j/k scroll" : "q close · / filter";
        const footer = filter.getValue() ? `Esc clear · /${filter.getValue()}` : hints;
        const heading = truncateToWidth(title, inner);
        return [
          border("┌ ") +
            theme.bold(heading) +
            border(` ${"─".repeat(inner - visibleWidth(heading))}┐`),
          ...visible.map(frame),
          frame(filter.focused ? (filter.render(inner)[0] ?? "") : theme.fg("dim", range + footer)),
          border(`└${"─".repeat(inner + 2)}┘`),
        ].map((line) => truncateToWidth(line, width));
      }

      function renderTsp({ cols, rows, capabilities }: TspContext) {
        const narrow =
          cols < 64 ||
          capabilities?.touch ||
          capabilities?.features?.has("touch") ||
          (capabilities?.viewportPx?.w ?? Infinity) <= 600;
        const found = matches();
        const availableRows = Math.floor((rows - 9) / (narrow ? 2 : 1));
        const visible = windowOf(found, Math.min(12, availableRows));
        const text = filter.getValue();
        const button = (act: string, label: string) => ({
          id: `${root}.${act}`,
          k: "button",
          p: { text: label, variant: "quiet", actions: { click: act } },
        });
        const pages = [];
        if (offset > 0) pages.push(button("prev", "Previous"));
        if (last)
          pages.push({
            id: `${root}.range`,
            k: "text",
            p: { text: `${offset + 1}–${offset + visible.length} of ${found.length}` },
          });
        if (offset < last) pages.push(button("next", "Next"));
        return {
          id: root,
          k: "overlay",
          p: {
            head: title,
            role: "mpi.dlg.sheet",
            modal: true,
            anchor: "center",
            end: closeId,
            size: narrow ? "full" : "md",
            mark: narrow ? "narrow" : undefined,
            actions: { outside: "close" },
          },
          c: [
            button("close", "Close"),
            {
              id: filterId,
              k: "input",
              p: {
                variant: "field",
                icon: "search",
                clear: true,
                placeholder: "Filter details",
                keys: ["/"],
                text,
                cursor: filter.getTspInputSnapshot?.().cursor ?? text.length,
              },
            },
            ...visible.flatMap((line, i) => {
              const row = detailRow(line, offset + i, cols);
              if (!line.startsWith("Context: ") || !budget || ratio === undefined) return [row];
              const marks = budget.enabled
                ? [
                    { at: budget.prepare / budget.window, title: "Prepare summary" },
                    {
                      at: budget.threshold / budget.window,
                      title: "Auto-compact",
                      tone: "warning",
                    },
                  ]
                : [];
              return [
                row,
                {
                  id: root + ".meterRow",
                  k: "row",
                  p: { align: "center" },
                  c: [
                    {
                      id: root + ".meter",
                      k: "meter",
                      p: {
                        grow: 1,
                        style: "bar",
                        size: "md",
                        value: ratio,
                        total: percent,
                        tone: "accent",
                        marks,
                        aria: line,
                      },
                    },
                  ],
                },
              ];
            }),
            ...(last
              ? [
                  {
                    id: `${root}.pages`,
                    k: "row",
                    p: { gap: "sm", align: "center", wrap: true },
                    c: pages,
                  },
                ]
              : []),
          ],
        };
      }

      function handleTspEvent(event: TspEvent) {
        const { ev, id, act } = event;
        if (id === filterId) {
          const before = filter.getValue();
          if (ev === "focus") filter.focused = event.focused !== false;
          else if (ev === "blur" || ev === "submit") filter.focused = false;
          else if (ev === "action" && act === "clear") filter.setValue("");
          else if (ev === "undo") filter.applyTspUndo?.();
          else if (ev === "edit") {
            const from = event.from ?? 0;
            if (
              !filter.applyTspRangeEdit?.(
                from,
                event.to ?? from,
                event.text ?? "",
                event.cursor,
                event.len,
              )
            )
              return false;
            filter.focused = true;
          } else return false;
          if (before !== filter.getValue()) offset = 0;
        } else if (ev !== "action") return false;
        else if (act === "close" && (id === closeId || id === root)) {
          done();
          return true;
        } else if (act === "next" && id === `${root}.next` && offset < last)
          offset = Math.min(last, offset + page);
        else if (act === "prev" && id === `${root}.prev` && offset > 0)
          offset = Math.max(0, offset - page);
        else return false;
        tui.requestRender();
        return true;
      }

      return {
        invalidate() {},
        render,
        handleInput,
        renderTsp,
        handleTspEvent,
        getTspFocusId: () => (filter.focused ? filterId : null),
      };
    },
    { overlay: true, overlayOptions: { width: 64, anchor: "center" } },
  );
}
