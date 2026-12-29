// Shortcut layout follows herdr's keybinds panel.
import { truncateToWidth } from "../../vendor/dependencies.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  matchesKey,
  type OverlayHandle,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";

export interface ShortcutRow {
  /** Key tokens joined with " / ", e.g. "j / k", "ctrl+u / ctrl+d". */
  keys: string;
  description: string;
}

export interface ShortcutGroup {
  /** Lowercase group header, e.g. "scrolling". */
  title: string;
  rows: ShortcutRow[];
}

export interface ShortcutsOverlayOptions {
  theme: Theme;
  groups: ShortcutGroup[];
  onDismiss: () => void;
}

const HELP_ID = "mpi.ps.keys";
const HELP_CLOSE_ID = HELP_ID + ".close";
const OVERLAY_TITLE = "keybinds";
const CLOSE_PILL = " esc close ";
const KEY_COLUMN_GAP = 3;
const PANEL_PADDING = 1;
const MIN_OVERLAY_WIDTH = 36;
const MAX_OVERLAY_WIDTH = 72;

export class ShortcutsOverlayComponent implements Component {
  private readonly contentWidth: number;

  constructor(private readonly opts: ShortcutsOverlayOptions) {
    this.contentWidth = computeKeyColumn(opts.groups);
  }

  getTspFocusId(): null {
    return null;
  }

  renderTsp(context: { cols: number; capabilities?: { viewportPx?: { w: number } } }) {
    const width = context.capabilities?.viewportPx?.w;
    const narrow = context.cols <= 64 || (width !== undefined && width > 0 && width <= 600);
    return {
      id: HELP_ID,
      k: "overlay",
      p: {
        role: "mpi.dlg.sheet",
        head: OVERLAY_TITLE,
        modal: true,
        size: narrow ? "full" : "lg",
        end: HELP_CLOSE_ID,
        actions: { outside: "close" },
      },
      c: [
        { id: HELP_CLOSE_ID, k: "button", p: { text: "Close", actions: { click: "close" } } },
        ...this.opts.groups.flatMap(({ title, rows }, i) => [
          { id: HELP_ID + ".title." + i, k: "text", p: { text: title } },
          {
            id: HELP_ID + ".rows." + i,
            k: "kv",
            p: { items: rows.map(({ keys, description }) => ({ k: keys, v: description })) },
          },
        ]),
      ],
    };
  }

  handleTspEvent({ ev, act, id }: { ev: string; act?: string; id?: string }): boolean {
    if (ev !== "action" || act !== "close") return false;
    if (id !== HELP_ID && id !== HELP_CLOSE_ID) return false;
    this.opts.onDismiss();
    return true;
  }

  render(width: number): string[] {
    const theme = this.opts.theme;
    const inner = Math.max(1, width - 2); // borders
    const pad = Math.max(0, Math.min(PANEL_PADDING, inner));
    const contentWidth = Math.max(1, inner - pad * 2);

    const lines: string[] = [];
    lines.push(borderTop(theme, inner, OVERLAY_TITLE));
    lines.push(contentLine(theme, inner, pad, this.renderTitleRow(contentWidth)));
    let first = true;
    for (const group of this.opts.groups) {
      if (!first) lines.push(blankLine(inner));
      first = false;
      lines.push(contentLine(theme, inner, pad, theme.fg("accent", theme.bold(group.title))));
      const keyColumn = this.contentWidth;
      for (const row of group.rows) {
        const keys = theme.fg("accent", row.keys);
        const gap = " ".repeat(
          Math.max(1, keyColumn - visibleWidth(row.keys) + KEY_COLUMN_GAP - 1),
        );
        const description = row.description;
        lines.push(contentLine(theme, inner, pad, `${keys}${gap}${description}`));
      }
    }
    lines.push(blankLine(inner));
    lines.push(borderBottom(theme, inner));
    return lines;
  }

  private renderTitleRow(width: number): string {
    const theme = this.opts.theme;
    const pill = theme.bg("selectedBg", theme.fg("dim", CLOSE_PILL));
    const gap = Math.max(0, width - visibleWidth(pill));
    return truncateToWidth(`${" ".repeat(gap)}${pill}`, width, "", true);
  }

  handleInput(data: string): void {
    if (
      matchesKey(data, Key.escape) ||
      matchesKey(data, Key.ctrl("c")) ||
      matchesKey(data, Key.enter) ||
      data === "q" ||
      data === "?"
    ) {
      this.opts.onDismiss();
    }
  }

  invalidate(): void {
    return;
  }
}

function blankLine(inner: number): string {
  return `│${" ".repeat(inner)}│`;
}

function borderTop(theme: Theme, inner: number, title: string): string {
  const styled = theme.fg("dim", ` ${theme.bold(title)} `);
  const titleWidth = visibleWidth(styled);
  const left = Math.max(0, Math.floor((inner - titleWidth) / 2));
  const right = Math.max(0, inner - titleWidth - left);
  return (
    theme.fg("dim", `╭${"─".repeat(left)}`) + styled + theme.fg("dim", `${"─".repeat(right)}╮`)
  );
}

function borderBottom(theme: Theme, inner: number): string {
  return theme.fg("dim", `╰${"─".repeat(inner)}╯`);
}

function contentLine(theme: Theme, inner: number, pad: number, content: string): string {
  const line =
    " ".repeat(pad) +
    truncateToWidth(content, Math.max(0, inner - pad * 2), "", true) +
    " ".repeat(pad);
  return theme.fg("dim", "│") + line + theme.fg("dim", "│");
}

function computeKeyColumn(groups: ShortcutGroup[]): number {
  return Math.max(...groups.flatMap((group) => group.rows.map((row) => visibleWidth(row.keys))), 1);
}

export function computeShortcutsOverlayWidth(groups: ShortcutGroup[]): number {
  const keyColumn = computeKeyColumn(groups);
  const longest = Math.max(
    ...groups.flatMap((group) =>
      group.rows.map((row) => keyColumn + KEY_COLUMN_GAP - 1 + visibleWidth(row.description)),
    ),
    1,
  );
  return Math.min(MAX_OVERLAY_WIDTH, Math.max(MIN_OVERLAY_WIDTH, longest + PANEL_PADDING * 2 + 2));
}

/**
 * Push the shortcuts overlay onto the TUI overlay stack. Returns a disposer
 * that hides it; safe to call more than once.
 */
export function showShortcutsOverlay(
  tui: TUI,
  options: Omit<ShortcutsOverlayOptions, "onDismiss">,
): () => void {
  let handle: OverlayHandle | null = null;
  let dismissed = false;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    handle?.hide();
    tui.requestRender();
  };

  const component = new ShortcutsOverlayComponent({
    ...options,
    onDismiss: dismiss,
  });

  handle = tui.showOverlay(component, {
    anchor: "center",
    width: computeShortcutsOverlayWidth(options.groups),
    maxHeight: "80%",
    margin: 2,
  });

  return dismiss;
}
