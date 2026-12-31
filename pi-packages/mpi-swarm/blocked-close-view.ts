import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  type TuiMouseEvent,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  applyInputTspEdit,
  applyInputTspUndo,
  isPhoneViewport,
  readInputSnapshot,
} from "./board-view.js";
import type { CloseReview, CloseTarget } from "./hub.js";
import type { TspEvent, TspNode, TspRenderContext } from "./types.js";

const ID = "mpi.swarm.blocked";
const filterId = `${ID}.filter`;
const tableId = `${ID}.workers`;

function fit(text: string, width: number) {
  const clipped = truncateToWidth(text, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function details(target: CloseTarget) {
  return [
    target.workdir,
    ...(target.branch ? [`Branch: ${target.branch}`] : []),
    ...target.check.reasons,
    ...target.check.changes,
  ];
}

export class BlockedCloseView {
  private readonly blocked: CloseTarget[];
  private readonly summary: string;
  private readonly warning: string;
  private readonly filter = new Input();
  private editing = false;
  private files = false;
  private confirming = false;
  private finished = false;
  private selected = 0;
  private offset = 0;
  private page = 8;
  private narrow = false;
  private lineCount = 0;
  private clickRows = new Map<number, (x: number) => void>();

  constructor(
    private readonly theme: Pick<Theme, "fg" | "bold">,
    private readonly review: CloseReview,
    private readonly height: () => number,
    private readonly repaint: () => void,
    private readonly done: (force: boolean) => void,
  ) {
    this.blocked = review.targets
      .filter((t) => !t.check.safe)
      .sort((a, b) => b.check.dirtyFiles - a.check.dirtyFiles);
    const count = review.targets.length;
    const workspaces = review.targets.filter((t) => t.workspace !== "inherit").length;
    const changes = this.blocked.reduce((n, t) => n + t.check.dirtyFiles, 0);
    const commits = this.blocked.reduce((n, t) => n + t.check.unmergedCommits, 0);
    this.summary = `${this.blocked.length} of ${count} blocked · ${changes} file changes${commits ? ` · ${commits} unmerged commits` : ""}`;
    this.warning = `Close ${count} worker${count === 1 ? "" : "s"} (${review.target}) and remove ${workspaces} isolated workspace${workspaces === 1 ? "" : "s"}? This discards local files and unmerged work. Swarm cannot undo this.`;
  }

  invalidate() {}
  private get title() {
    if (this.confirming) return "Force close?";
    return this.review.target === "all"
      ? "Cannot close swarm"
      : `Cannot close ${this.review.target}`;
  }
  private get visible() {
    const query = this.filter.getValue().toLowerCase().trim();
    return query ? this.blocked.filter((t) => t.name.includes(query)) : this.blocked;
  }
  private get forceLabel() {
    return this.review.target === "all" ? "Force close all…" : `Force close ${this.review.target}…`;
  }
  private finish(force: boolean) {
    if (this.finished || (force && !this.confirming)) return;
    this.finished = true;
    this.done(force);
  }
  private ask() {
    this.editing = false;
    this.clickRows.clear();
    this.confirming = true;
    this.repaint();
  }
  private select(index: number) {
    this.selected = Math.max(0, Math.min(this.visible.length - 1, index));
    this.offset = 0;
    this.repaint();
  }
  private move(delta: number) {
    if (!this.files) return this.select(this.selected + delta);
    this.offset = Math.max(0, Math.min(this.lineCount - this.page, this.offset + delta));
    this.repaint();
  }
  private showFiles(files: boolean) {
    this.files = files && this.visible.length > 0;
    this.editing = false;
    this.repaint();
  }
  private edit() {
    this.editing = true;
    this.files = false;
    this.repaint();
  }

  handleInput(data: string) {
    if (this.finished) return;
    const esc = matchesKey(data, "escape");
    const enter = matchesKey(data, "enter");
    if (this.confirming) {
      if (data === "Y" || matchesKey(data, "shift+y")) this.finish(true);
      else if (esc || enter || data === "q" || data === "n") this.finish(false);
      return;
    }
    if (this.editing) {
      if (esc || enter) {
        this.editing = false;
        if (esc) {
          this.filter.setValue("");
          this.select(0);
        }
        this.repaint();
      } else {
        this.filter.handleInput(data);
        this.select(0);
      }
      return;
    }
    if (esc || data === "q") {
      if (this.files) this.showFiles(false);
      else this.finish(false);
    } else if (data === "F" || matchesKey(data, "shift+f")) this.ask();
    else if (data === "/") this.edit();
    else if (matchesKey(data, "tab")) this.showFiles(!this.files);
    else if (data === "l" || matchesKey(data, "right")) this.showFiles(true);
    else if (data === "h" || matchesKey(data, "left")) this.showFiles(false);
    else if (enter) this.finish(false);
    else if (data === "j" || matchesKey(data, "down")) this.move(1);
    else if (data === "k" || matchesKey(data, "up")) this.move(-1);
    else if (data === "g" || matchesKey(data, "home")) this.move(-Infinity);
    else if (data === "G" || matchesKey(data, "end")) this.move(Infinity);
    else if (matchesKey(data, "ctrl+d")) this.move(Math.ceil(this.page / 2));
    else if (matchesKey(data, "ctrl+u")) this.move(-Math.ceil(this.page / 2));
    else if (matchesKey(data, "ctrl+f") || matchesKey(data, "pageDown")) this.move(this.page);
    else if (matchesKey(data, "ctrl+b") || matchesKey(data, "pageUp")) this.move(-this.page);
  }

  handleMouse(event: TuiMouseEvent) {
    if (this.finished) return;
    if (event.type === "click" && event.button === "left") this.clickRows.get(event.y)?.(event.x);
    else if (!this.confirming && !this.editing && event.type === "wheel" && event.wheelDelta)
      this.move(Math.sign(event.wheelDelta) * 2);
    else return;
    return { handled: true };
  }

  private window(width: number, height: number) {
    const workers = this.visible;
    const member = workers[this.selected];
    const lines = member ? details(member).flatMap((line) => wrapTextWithAnsi(line, width)) : [];
    this.page = Math.max(1, height);
    this.lineCount = lines.length;
    this.offset = Math.max(0, Math.min(this.offset, lines.length - this.page));
    const start = Math.floor(this.selected / this.page) * this.page;
    return {
      workers: workers.slice(start, start + this.page),
      total: workers.length,
      member,
      start,
      lines: lines.slice(this.offset, this.offset + this.page),
    };
  }

  render(width: number): string[] {
    this.clickRows.clear();
    const w = Math.max(1, width - 4);
    const fg = this.theme.fg.bind(this.theme);
    const lines = [fg("accent", `┌${"─".repeat(Math.max(0, width - 2))}┐`)];
    const row = (line: string) => lines.push(`│ ${fit(line, w)} │`);
    const rule = () => row(fg("dim", "─".repeat(w)));
    const wrap = (line: string) => {
      for (const part of wrapTextWithAnsi(line, w)) row(part);
    };
    this.narrow = w < 72;
    row(fg(this.confirming ? "error" : "warning", this.theme.bold(this.title)));
    wrap(this.summary);
    if (this.confirming) {
      wrap(this.warning);
    } else {
      row(fg("success", "No workers were closed."));
      if (this.editing) row("/ " + this.filter.render(Math.max(1, w - 2))[0]);
      else if (this.filter.getValue()) row("Filter: " + this.filter.getValue());
      rule();
      const left = this.narrow ? w : Math.min(32, Math.floor(w * 0.35));
      const right = this.narrow ? w : w - left - 3;
      const {
        workers,
        total,
        member,
        start,
        lines: paths,
      } = this.window(
        right,
        Math.min(Math.max(this.visible.length, 9), this.height() - lines.length - 7),
      );
      const split = (a: string, b: string) =>
        row(this.narrow ? (this.files ? b : a) : fit(a, left) + fg("dim", " │ ") + b);
      split(
        fg(
          this.files ? "dim" : "accent",
          `Workers ${total ? start + 1 : 0}–${start + workers.length}/${total}  Files`,
        ),
        fg(
          this.files ? "accent" : "dim",
          member
            ? `${member.name} · ${this.offset + 1}–${this.offset + paths.length}/${this.lineCount}`
            : "Details",
        ),
      );
      for (let i = 0; i < this.page; i++) {
        const worker = workers[i];
        const label = worker
          ? `${worker === member ? "›" : " "} ${fit(worker.name, Math.max(1, left - 8))} ${String(worker.check.dirtyFiles).padStart(4)}`
          : !i && !total
            ? "No matches"
            : "";
        this.clickRows.set(lines.length, (x) => {
          if (!this.narrow && x > left + 2) return this.showFiles(true);
          if (worker && !(this.narrow && this.files)) {
            this.select(start + i);
            this.showFiles(this.narrow);
          }
        });
        split(worker === member ? fg("accent", this.theme.bold(label)) : label, paths[i] ?? "");
      }
      rule();
      row(
        fg(
          "dim",
          this.narrow
            ? "j/k Move  Tab Pane  / Filter"
            : "↑↓/jk Move   Tab/hl Pane   / Filter   g/G Ends   ^D/^U Scroll   ^F/^B Page",
        ),
      );
    }
    const cancel = "[ Esc Cancel ]";
    const action = this.confirming ? "[ Shift+Y Discard and close ]" : `[ F ${this.forceLabel} ]`;
    const stacked = w < cancel.length + 3 + action.length;
    this.clickRows.set(lines.length, (x) => {
      if (x >= 2 && x < cancel.length + 2) this.finish(false);
      else if (!stacked && x >= cancel.length + 5 && x < cancel.length + 5 + action.length)
        this.confirming ? this.finish(true) : this.ask();
    });
    if (stacked) {
      row(fg("accent", cancel));
      this.clickRows.set(lines.length, (x) => {
        if (x >= 2 && x < action.length + 2) this.confirming ? this.finish(true) : this.ask();
      });
      row(fg("error", action));
    } else row(fg("accent", cancel) + "   " + fg("error", action));
    lines.push(fg("accent", `└${"─".repeat(Math.max(0, width - 2))}┘`));
    return lines.map((line) => truncateToWidth(line, width));
  }

  getTspFocusId() {
    return this.editing ? filterId : null;
  }
  private phoneSheet(): TspNode {
    const button = (act: string, text: string, variant = "quiet", icon?: string): TspNode => ({
      id: ID + "." + act,
      k: "button",
      p: {
        text,
        variant,
        icon,
        size: "lg",
        role: "mpi.dlg.foot",
        actions: { click: act },
      },
    });
    const label = (id: string, text: string, tone?: string): TspNode => ({
      id: ID + "." + id,
      k: "text",
      p: { text, tone },
    });
    const body: TspNode[] = [];
    const workers = this.visible;
    const member = this.files ? workers[this.selected] : undefined;

    const all = this.review.target === "all";
    const head = this.confirming
      ? all
        ? "Force close all?"
        : "Force close?"
      : member
        ? "@" + member.name
        : this.title;
    if (this.confirming) {
      const untracked = this.blocked.reduce(
        (n, t) => n + t.check.changes.filter((c) => c.startsWith("?? ")).length,
        0,
      );
      const count = this.review.targets.length;
      const isolated = this.review.targets.filter((t) => t.workspace !== "inherit").length;
      body.push(
        label(
          "warning",
          `Close ${count} worker${count === 1 ? "" : "s"} and remove ${isolated} isolated workspace${isolated === 1 ? "" : "s"}?`,
        ),
      );
      body.push({
        id: ID + ".risk",
        k: "section",
        p: { mark: "error", head: "Swarm cannot undo this action." },
        c: [
          label(
            "loss",
            untracked
              ? `${untracked} untracked file${untracked === 1 ? "" : "s"} will be deleted. Other local changes and unmerged work will be lost.`
              : "Local changes and unmerged work will be lost.",
            "error",
          ),
        ],
      });
    } else if (member) {
      body.push(button("back", "Workers", "quiet", "chevron-left"));
      const dir = member.workdir;
      const cut = dir.lastIndexOf(".mpi-swarm-workspaces/");
      const workspace =
        cut >= 0
          ? dir.slice(cut).replace(".mpi-swarm-workspaces/", ".mpi-swarm-workspaces/\n")
          : dir;
      const info = [label("path", workspace)];
      if (member.branch) info.push(label("branch", "Branch: " + member.branch, "muted"));
      body.push({
        id: ID + ".workspace",
        k: "section",
        p: { head: "Workspace", meta: member.workspace },
        c: info,
      });
      for (const [i, reason] of member.check.reasons.entries())
        body.push(label("reason." + i, reason, "warning"));
      const changes = member.check.changes;
      this.lineCount = changes.length;
      this.page = 30;
      this.offset = Math.max(0, Math.min(this.offset, this.lineCount - this.page));
      const files = changes
        .slice(this.offset, this.offset + this.page)
        .map((change, i): TspNode => {
          const status = change.slice(0, 2);
          const path = change.slice(3);
          const id = ID + ".file." + i;
          return {
            id,
            k: "row",
            p: { gap: "sm", align: "center" },
            c: [
              { id: id + ".name", k: "text", p: { text: path, grow: 1, min: { w: "0ch" } } },
              {
                id: id + ".status",
                k: "badge",
                p: { tone: "warning", text: status === "??" ? "Untracked" : status },
              },
            ],
          };
        });
      if (this.offset) files.unshift(button("up", "Previous files"));
      if (this.offset + this.page < changes.length) files.push(button("down", "More files"));
      if (files.length)
        body.push({
          id: ID + ".files",
          k: "section",
          p: { head: "Changed files", meta: String(changes.length) },
          c: files,
        });
    } else {
      body.push(
        label("status", this.summary),
        label("preserved", "No workers were closed.", "success"),
      );
      if (this.blocked.length > 6 || this.editing || this.filter.getValue())
        body.push({
          id: filterId,
          k: "input",
          p: {
            text: this.filter.getValue(),
            cursor: readInputSnapshot(this.filter).cursor,
            placeholder: "Filter workers",
            actions: { submit: "filtered" },
          },
        });
      const prefix = ID + ".worker.";
      this.page = 6;
      if (workers.length)
        body.push({
          id: tableId,
          k: "col",
          p: { role: "mpi.dlg.options" },
          c: workers.map((t, i) => {
            const id = prefix + t.name;
            const count = t.check.dirtyFiles;
            return {
              id,
              k: "row",
              p: {
                role: "mpi.dlg.option",
                align: "center",
                mark: i === this.selected ? "focused" : undefined,
                actions: { click: "open-worker" },
              },
              c: [
                { id: id + ".name", k: "text", p: { role: "mpi.dlg.option.label", text: t.name } },
                { id: id + ".space", k: "spacer", p: { grow: 1, size: "xs" } },
                {
                  id: id + ".count",
                  k: "text",
                  p: {
                    tone: "muted",
                    text: count ? count + " file" + (count === 1 ? "" : "s") : "Review Git status",
                  },
                },
                { id: id + ".arrow", k: "text", p: { text: "›", tone: "muted" } },
              ],
            };
          }),
        });
      else body.push(label("empty", "No matches"));
    }
    const close = {
      id: ID + ".dismiss",
      k: "button",
      p: { icon: "x", variant: "quiet", aria: "Cancel", actions: { click: "cancel" } },
    };
    return {
      id: ID,
      k: "overlay",
      p: {
        anchor: "bottom",
        role: "mpi.dlg.sheet",
        mark: "narrow",
        size: "md",
        modal: true,
        head,
        end: close.id,
        foot: ID + ".foot",
        actions: { outside: "cancel" },
      },
      c: [
        close,
        { id: ID + ".body", k: "col", p: { gap: "sm" }, c: body },
        {
          id: ID + ".foot",
          k: "col",
          p: { role: "mpi.dlg.options", gap: "sm" },
          c: [
            button("cancel", "Cancel", "primary"),
            this.confirming
              ? button(
                  "discard",
                  all ? "Discard changes and close all" : "Discard and close",
                  "danger",
                )
              : button("force", this.forceLabel, "danger"),
          ],
        },
      ],
    };
  }

  renderTsp(ctx: TspRenderContext): TspNode {
    this.narrow = isPhoneViewport(ctx);
    if (this.narrow) return this.phoneSheet();
    const text = (id: string, value: string, tone?: string): TspNode => ({
      id: `${ID}.${id}`,
      k: "text",
      p: { text: value, tone },
    });
    const button = (act: string, label: string, variant = "quiet"): TspNode => ({
      id: `${ID}.${act}`,
      k: "button",
      p: { text: label, variant, size: "sm", actions: { click: act } },
    });
    const children: TspNode[] = [];
    if (this.confirming) children.push(text("warning", this.warning, "error"));
    else {
      children.push(
        text("status", "No workers were closed. Review changes before discarding.", "warning"),
      );
      const { workers, total, member, start, lines } = this.window(
        Math.max(22, Math.floor(ctx.cols * 0.45)),
        Math.max(3, Math.min(10, ctx.rows - 14)),
      );
      const panes: TspNode[] = [];

      const list: TspNode[] = [
        {
          id: filterId,
          k: "input",
          p: {
            text: this.filter.getValue(),
            cursor: readInputSnapshot(this.filter).cursor,
            placeholder: "Filter workers",
            actions: { submit: "filtered" },
          },
        },
      ];
      if (workers.length)
        list.push({
          id: tableId,
          k: "table",
          p: {
            selectable: true,
            selected: member?.name,
            cols: [
              { id: "name", head: "Worker", grow: 1, truncate: "end", priority: 3 },
              { id: "files", head: "Files", priority: 2 },
            ],
            rows: workers.map((t) => ({
              id: t.name,
              cells: { name: t.name, files: String(t.check.dirtyFiles) },
            })),
          },
        });
      else list.push(text("empty", "No matches"));
      const nav: TspNode[] = [];
      if (start) nav.push(button("prev", "Previous"));
      if (start + workers.length < total) nav.push(button("next", "Next"));

      if (nav.length) list.push({ id: ID + ".list-nav", k: "row", p: { gap: "xs" }, c: nav });
      panes.push({ id: ID + ".list", k: "col", p: { gap: "xs", grow: 1 }, c: list });
      if (member) {
        const items: TspNode[] = [];

        items.push(
          text(
            "member",
            `@${member.name} · ${this.offset + 1}–${this.offset + lines.length}/${this.lineCount}`,
            "accent",
          ),
        );
        items.push(text("files", lines.join("\n")));
        const nav: TspNode[] = [];
        if (this.offset) nav.push(button("up", "Previous files"));
        if (this.offset + lines.length < this.lineCount) nav.push(button("down", "More files"));
        if (nav.length) items.push({ id: ID + ".file-nav", k: "row", p: { gap: "xs" }, c: nav });
        panes.push({ id: ID + ".details", k: "col", p: { gap: "sm", grow: 2 }, c: items });
      }
      children.push({
        id: ID + ".body",
        k: "row",
        p: { gap: "md" },
        c: panes,
      });
    }
    children.push({
      id: ID + ".foot",
      k: "row",
      p: { gap: "sm" },
      c: [
        button("cancel", "Cancel", "primary"),
        this.confirming
          ? button("discard", "Discard and close", "danger")
          : button("force", this.forceLabel, "danger"),
      ],
    });
    return {
      id: ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: "lg",
        modal: true,
        head: this.title,
        meta: this.summary,
        foot: ID + ".foot",
        actions: { outside: "cancel" },
      },
      c: children,
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (this.finished) return false;
    if (event.ev === "action" && event.act === "cancel") {
      this.finish(false);
      return true;
    }
    if (this.confirming) {
      if (event.ev !== "action" || event.act !== "discard") return false;
      this.finish(true);
      return true;
    }
    if (event.id === filterId) {
      if (event.ev === "focus") this.edit();
      else if (
        event.ev === "edit" &&
        typeof event.from === "number" &&
        typeof event.to === "number"
      ) {
        applyInputTspEdit(this.filter, event.from, event.to, event.text ?? "", event.cursor);
        this.editing = true;
        this.select(0);
      } else if (event.ev === "undo") {
        applyInputTspUndo(this.filter);
        this.select(0);
      } else if (event.ev === "blur" || event.act === "filtered") this.showFiles(false);
      else return false;
      return true;
    }
    const openWorker = event.ev === "action" && event.act === "open-worker";
    if (
      openWorker ||
      (event.id === tableId && (event.ev === "select" || event.ev === "activate"))
    ) {
      const idx = this.visible.findIndex((t) =>
        openWorker ? ID + ".worker." + t.name === event.id : t.name === event.item,
      );
      if (idx < 0) return false;
      this.select(idx);
      this.showFiles(this.narrow || event.ev === "activate");
      return true;
    }
    if (event.ev !== "action") return false;
    switch (event.act) {
      case "force":
        this.ask();
        break;
      case "back":
        this.showFiles(false);
        break;
      case "prev":
      case "next":
        this.showFiles(false);
        this.move(event.act === "prev" ? -this.page : this.page);
        break;
      case "up":
      case "down":
        this.showFiles(true);
        this.move(event.act === "up" ? -this.page : this.page);
        break;
      default:
        return false;
    }
    return true;
  }
}
