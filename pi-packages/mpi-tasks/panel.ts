import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Input,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Task } from "./types.js";
import { type Node, node, plain, styledTask, taskLabel, taskText } from "./widget.js";

interface TspContext {
  cols: number;
  rows: number;
  capabilities?: { touch?: boolean; viewportPx?: { w: number }; features?: ReadonlySet<string> };
}
interface TspEvent {
  id?: string;
  ev: string;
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
export type Choice =
  | { action: "close" | "new" }
  | { action: "edit" | "complete" | "delete"; task: Task };
export interface PanelState {
  search: Input;
  id?: string;
  folds?: Map<string, boolean>;
  error?: string;
}

function button(act: string, text: string, task?: Task) {
  return node(task ? `${act}.${task.id}` : act, "button", {
    text,
    variant: act === "new" ? "primary" : "quiet",
    actions: { click: act },
  });
}

function taskButtons(task: Task) {
  const buttons = [button("edit", "Edit", task)];
  if (task.status !== "completed") buttons.push(button("complete", "Complete", task));
  buttons.push(button("delete", "Delete", task));
  return buttons;
}

type Row =
  | { id: string; task: Task; phase?: never }
  | { id: string; phase: string; count: string; open: boolean; task?: never };

export class TaskPanel {
  private filtered: Row[] = [];
  private readonly groups = new Map<string, Task[]>();
  private readonly folds: Map<string, boolean>;
  private readonly title: string;
  private hitRows: Row[] = [];
  private offset = 0;
  private page = 1;
  private finished = false;
  private readonly search: Input & NativeInput;
  constructor(
    private tui: TUI,
    private theme: Theme,
    private tasks: Task[],
    private state: PanelState,
    private done: (choice: Choice) => void,
  ) {
    this.search = state.search;
    this.folds = state.folds ??= new Map();
    const active =
      tasks.find((task) => task.status === "in_progress") ??
      tasks.find((task) => task.status === "pending") ??
      tasks[0];
    state.id ??= active?.id;
    for (const task of tasks) {
      const phase = task.phase ?? "";
      if (!this.groups.has(phase)) this.groups.set(phase, []);
      this.groups.get(phase)?.push(task);
      if (!this.folds.has(phase)) this.folds.set(phase, phase !== (active?.phase ?? ""));
      if (task.id === state.id && !this.search.getValue()) this.folds.set(phase, false);
    }
    this.title = `Tasks ${this.count(tasks)}`;
    this.filter();
  }
  private count(tasks: Task[]) {
    return `${tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length}/${tasks.length}`;
  }
  private get grouped() {
    return this.groups.size > 1 || !this.groups.has("");
  }
  invalidate() {
    this.search.invalidate();
  }
  private get index() {
    return this.filtered.findIndex((t) => t.id === this.state.id);
  }
  private get selected() {
    return this.filtered[this.index]?.task;
  }
  private filter() {
    const query = this.search.getValue().trim().toLowerCase();
    this.filtered = [];
    for (const [phase, tasks] of this.groups) {
      const matches = query
        ? tasks.filter((t) =>
            `${taskLabel(t)} ${phase} ${t.description}`.toLowerCase().includes(query),
          )
        : tasks;
      if (!matches.length) continue;
      const open = !this.grouped || !!query || !this.folds.get(phase);
      if (this.grouped && !query)
        this.filtered.push({ id: `phase.${tasks[0]!.id}`, phase, count: this.count(tasks), open });
      if (open) for (const task of matches) this.filtered.push({ id: task.id, task });
    }
    this.move(Math.max(0, this.index));
  }
  private toggle(row: Row, open?: boolean) {
    if (!this.grouped || this.search.getValue().trim()) return;
    const phase = row.phase ?? row.task?.phase ?? "";
    const group = this.groups.get(phase);
    if (!group?.length) return;
    const expand = open ?? this.folds.get(phase);
    this.folds.set(phase, !expand);
    this.state.id = expand ? group[0]!.id : `phase.${group[0]!.id}`;
    this.filter();
  }
  private move(index: number) {
    const next = Math.max(0, Math.min(index, this.filtered.length - 1));
    this.state.id = this.filtered[next]?.id;
    this.offset = Math.max(
      0,
      Math.min(this.offset, next, this.filtered.length - this.page),
      next - this.page + 1,
    );
  }
  private visible(rows: number) {
    this.page = Math.max(1, rows);
    this.move(this.index);
    return this.filtered.slice(this.offset, this.offset + this.page);
  }
  private choose(choice: Choice) {
    this.finished = true;
    this.search.focused = false;
    this.done(choice);
  }
  private get empty() {
    return this.tasks.length ? "No matching tasks" : "No tasks yet";
  }
  private get range() {
    return `${this.offset + 1}–${Math.min(this.offset + this.page, this.filtered.length)} of ${this.filtered.length}`;
  }
  render(width: number) {
    width = Math.min(width, 88);
    const theme = this.theme;
    const search = this.search;
    const visible = this.visible(Math.min(16, this.tui.terminal.rows - 8));
    const lines = [
      theme.bold(theme.fg("accent", this.title)) +
        theme.fg("dim", " ─" + "─".repeat(Math.max(0, width - this.title.length - 2))),
    ];
    if (this.state.error) lines.push(theme.fg("error", plain(this.state.error)));
    if (search.focused) lines.push(...search.render(width));
    else if (search.getValue()) lines.push(`Filter: ${search.getValue()}`);
    this.hitRows = [];
    for (const row of visible) {
      const selected = row.id === this.state.id;
      const prefix = selected ? theme.fg("accent", "› ") : "  ";
      let label: string;
      if (row.task) label = prefix + (this.grouped ? "  " : "") + styledTask(theme, row.task);
      else {
        const heading = truncateToWidth(
          `${prefix}${row.open ? "▾" : "▸"} ${plain(row.phase) || "Other"}`,
          Math.max(1, width - row.count.length - 1),
        );
        label =
          theme.bold(heading) +
          " ".repeat(Math.max(1, width - visibleWidth(heading) - row.count.length)) +
          theme.fg("muted", row.count);
      }
      this.hitRows[lines.length] = row;
      label = truncateToWidth(label, width);
      if (selected && theme.bg)
        label = theme.bg(
          "selectedBg",
          label + " ".repeat(Math.max(0, width - visibleWidth(label))),
        );
      lines.push(label);
    }
    if (!visible.length) lines.push(theme.fg("muted", this.empty));
    if (visible.length < this.filtered.length) lines.push(theme.fg("dim", this.range));
    if (this.selected?.description) lines.push(theme.fg("muted", plain(this.selected.description)));
    if (search.focused) lines.push("Enter apply · Esc cancel");
    else {
      const hints = this.grouped ? "h/l fold · / search · q close" : "/ search · q close";
      const edit = "n new · e edit · x done · d delete";
      const keys =
        width >= edit.length + hints.length + 3
          ? [edit + " · " + hints]
          : [width < 34 ? "n new  e edit  x done  d del" : edit, hints];
      lines.push(...keys.map((text) => theme.fg("muted", text)));
    }
    return lines.map((line) => truncateToWidth(line, width));
  }
  handleMouse(event: { type: string; button: string; y: number; x: number; width: number }) {
    const row = this.hitRows[event.y];
    if (this.finished || !row || event.button !== "left" || event.x < 0 || event.x >= event.width)
      return undefined;
    if (event.type === "press") return { handled: true, render: false };
    if (event.type !== "click") return undefined;
    this.search.focused = false;
    if (row.task) this.move(this.filtered.indexOf(row));
    else this.toggle(row);
    this.tui.requestRender();
    return { handled: true };
  }
  handleInput(data: string) {
    if (this.finished) return;
    const isEscape = matchesKey(data, "escape");
    const enter = matchesKey(data, "enter");
    const task = this.selected;
    const row = this.filtered[this.index];
    if (this.search.focused) {
      if (isEscape || enter) {
        if (isEscape) this.search.setValue("");
        this.search.focused = false;
      } else if (matchesKey(data, "ctrl+j")) this.move(this.index + 1);
      else if (matchesKey(data, "ctrl+k")) this.move(this.index - 1);
      else this.search.handleInput(data);
      this.filter();
    } else if (isEscape && this.search.getValue()) {
      this.search.setValue("");
      this.filter();
    } else if (isEscape || data === "q") return this.choose({ action: "close" });
    else if (data === "/") this.search.focused = true;
    else if (row && (data === "h" || matchesKey(data, "left"))) this.toggle(row, false);
    else if (row && (data === "l" || matchesKey(data, "right"))) this.toggle(row, true);
    else if (row && !task && (enter || data === " ")) this.toggle(row);
    else if (data === "n") return this.choose({ action: "new" });
    else if (task && (data === "e" || enter)) return this.choose({ action: "edit", task });
    else if (task && data === "d") return this.choose({ action: "delete", task });
    else if (task && data === "x" && task.status !== "completed")
      return this.choose({ action: "complete", task });
    else if (data === "g" || matchesKey(data, "home")) this.move(0);
    else if (data === "G" || matchesKey(data, "end")) this.move(this.filtered.length - 1);
    else if (data === "j" || matchesKey(data, "down")) this.move(this.index + 1);
    else if (data === "k" || matchesKey(data, "up")) this.move(this.index - 1);
    else if (matchesKey(data, "ctrl+d")) this.move(this.index + Math.ceil(this.page / 2));
    else if (matchesKey(data, "ctrl+u")) this.move(this.index - Math.ceil(this.page / 2));
    else if (matchesKey(data, "ctrl+f") || matchesKey(data, "pageDown"))
      this.move(this.index + this.page);
    else if (matchesKey(data, "ctrl+b") || matchesKey(data, "pageUp"))
      this.move(this.index - this.page);
    this.tui.requestRender();
  }
  getTspFocusId() {
    return this.search.focused ? "tasks.search" : null;
  }
  renderTsp({ cols, rows, capabilities }: TspContext): Node {
    const narrow =
      cols < 64 ||
      !!capabilities?.touch ||
      !!capabilities?.features?.has("touch") ||
      (capabilities?.viewportPx?.w ?? Infinity) <= 600;
    const visible = this.visible(Math.min(16, Math.floor((rows - 9) / (narrow ? 2 : 1))));
    const value = this.search.getValue();
    const body = [
      node("toolbar", "row", { align: "center", gap: "sm" }, [
        node("search", "input", {
          variant: "field",
          icon: "search",
          clear: true,
          placeholder: narrow ? "Search" : "Search tasks",
          aria: "Search tasks",
          text: value,
          grow: 1,
          min: { w: "0ch" },
          cursor: this.search.getTspInputSnapshot?.().cursor ?? value.length,
        }),
        button("new", "New task"),
        button("close", "Close"),
      ]),
    ];
    if (this.state.error)
      body.push(
        node("error", "text", { tone: "error", text: plain(this.state.error), wrap: "word" }),
      );
    if (!visible.length) body.push(node("empty", "empty", { title: this.empty }));
    const selected = this.selected;
    const items = visible.map((row) => {
      const active = this.state.id === row.id;
      const style = {
        role: active ? "mpi.agents.row.selected" : "mpi.agents.row",
        grow: 1,
        min: { w: "0ch" },
        mark: active ? "selected" : undefined,
        align: "center",
        gap: "sm",
      };
      if (!row.task) {
        const label = plain(row.phase) || "Other";
        return node(
          row.id,
          "row",
          {
            ...style,
            actions: { click: "phase" },
            aria: (row.open ? "Collapse " : "Expand ") + label,
          },
          [
            node(row.id + ".name", "text", {
              spans: [{ t: (row.open ? "▾  " : "▸  ") + label, s: "strong" }],
              grow: 1,
              min: { w: "0ch" },
              truncate: "end",
            }),
            node(row.id + ".count", "text", { text: row.count, role: "mpi.dlg.sub" }),
          ],
        );
      }
      const task = row.task;
      const children = [
        node("label." + task.id, "text", {
          ...taskText(task),
          grow: 1,
          min: { w: "0ch" },
          wrap: "word",
        }),
      ];
      if (this.grouped)
        children.unshift(node("indent." + task.id, "spacer", { min: { w: "1ch" } }));
      if (active && !narrow) children.push(...taskButtons(task));
      return node(
        "pick." + task.id,
        "row",
        { ...style, actions: { click: "pick" }, aria: taskLabel(task) },
        children,
      );
    });
    if (items.length) {
      const lines = items.map((item, i) => node("slot." + i, "row", { gap: "none" }, [item]));
      body.push(node("list", "col", { gap: "none" }, lines));
    }
    if (visible.length < this.filtered.length) {
      const pages = [node("range", "text", { text: this.range, role: "mpi.dlg.sub" })];
      if (this.offset > 0) pages.unshift(button("prev", "Previous"));
      if (this.offset + this.page < this.filtered.length) pages.push(button("next", "Next"));
      body.push(node("pages", "row", { gap: "sm", align: "center", wrap: true }, pages));
    }
    if (selected) {
      if (selected.description)
        body.push(
          node("details", "text", {
            text: plain(selected.description),
            wrap: "word",
            role: "mpi.dlg.sub",
          }),
        );
      if (narrow) {
        body.push(
          node(
            "foot",
            "row",
            { role: "mpi.dlg.foot", gap: "sm", wrap: true },
            taskButtons(selected),
          ),
        );
      }
    }
    return node(
      "panel",
      "overlay",
      {
        role: "mpi.dlg.sheet",
        anchor: "center",
        modal: true,
        head: this.title,
        size: narrow ? "full" : "lg",
        mark: narrow ? "narrow" : undefined,
        foot: narrow && selected ? "tasks.foot" : undefined,
        actions: { outside: "close" },
      },
      body,
    );
  }
  handleTspEvent(event: TspEvent) {
    if (this.finished) return false;
    const { id, ev, act } = event;
    if (id === "tasks.search") {
      if (ev === "blur" || ev === "submit" || event.focused === false) this.search.focused = false;
      else if (ev === "focus") this.search.focused = true;
      else if (ev === "action" && act === "clear") this.search.setValue("");
      else if (ev === "undo") {
        this.search.applyTspUndo?.();
        this.search.focused = true;
      } else if (ev === "edit") {
        const start = event.from ?? 0;
        if (
          !this.search.applyTspRangeEdit?.(
            start,
            event.to ?? start,
            event.text ?? "",
            event.cursor,
            event.len,
          )
        )
          return false;
        this.search.focused = true;
      } else return false;
      this.filter();
    } else if (ev !== "action") return false;
    else if (act === "pick" || act === "phase") {
      const index = this.filtered.findIndex((row) =>
        row.task
          ? act === "pick" && id === `tasks.pick.${row.id}`
          : act === "phase" && id === `tasks.${row.id}`,
      );
      if (index < this.offset || index >= this.offset + this.page) return false;
      this.search.focused = false;
      if (act === "phase") this.toggle(this.filtered[index]!);
      else this.move(index);
    } else if (act === "close" && (id === "tasks.close" || id === "tasks.panel"))
      this.choose({ action: "close" });
    else if (act === "new" && id === "tasks.new") this.choose({ action: "new" });
    else if (
      act === "next" &&
      id === "tasks.next" &&
      this.offset + this.page < this.filtered.length
    ) {
      this.offset += this.page;
      this.move(this.offset);
    } else if (act === "prev" && id === "tasks.prev" && this.offset > 0) {
      this.offset = Math.max(0, this.offset - this.page);
      this.move(this.offset);
    } else {
      const task = this.selected;
      if (
        !task ||
        id !== `tasks.${act}.${task.id}` ||
        !(act === "edit" || act === "complete" || act === "delete")
      )
        return false;
      if (act === "complete" && task.status === "completed") return false;
      this.choose({ action: act, task });
    }
    if (!this.finished) this.tui.requestRender();
    return true;
  }
}
