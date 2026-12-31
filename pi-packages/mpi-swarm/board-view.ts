/**
 * mpi-swarm: interactive Swarm Board & Roster Overlay.
 *
 * Supports classic TUI (with vim keybindings) and native TSP (desktop wide &
 * mobile phone viewports, full touch controls, live input sync, and focus tracking).
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type {
  SwarmBoardMessage,
  SwarmMember,
  SwarmModelChoice,
  SwarmState,
  TspEvent,
  TspNode,
  TspRenderContext,
} from "./types.js";
import {
  formatAlertSummary,
  formatMemberUsage,
  formatSwarmHeading,
  memberStatusGlyph,
  sortSwarmMembers,
} from "./widget.js";

type SwarmTheme = Pick<Theme, "fg" | "bg" | "bold">;

const TSP_OV_ID = "mpi.swarm.ov";
const TSP_CLOSE_ID = `${TSP_OV_ID}.close`;
const TSP_TABS_ID = `${TSP_OV_ID}.tabs`;
const TSP_TABLE_ID = `${TSP_OV_ID}.roster`;
const TSP_FILTER_ID = `${TSP_OV_ID}.filter`;
const TSP_POST_INPUT_ID = `${TSP_OV_ID}.post-input`;
const TSP_MODEL_INPUT_ID = `${TSP_OV_ID}.model-input`;
const TSP_MODEL_LIST_ID = `${TSP_OV_ID}.model-list`;
const TSP_FOOT_ID = `${TSP_OV_ID}.foot`;
const MAX_TUI_MODEL_PICKER_ROWS = 5;

interface TspAwareInput {
  getValue(): string;
  setValue(value: string): void;
  getTspInputSnapshot?(): { readonly value: string; readonly cursor: number };
  applyTspRangeEdit?(from: number, to: number, text: string, cursor?: number): boolean;
  applyTspUndo?(): void;
}

export function readInputSnapshot(input: Input): {
  readonly value: string;
  readonly cursor: number;
} {
  const aware = input as unknown as TspAwareInput;
  if (typeof aware.getTspInputSnapshot === "function") {
    return aware.getTspInputSnapshot();
  }
  const value = input.getValue();
  return { value, cursor: value.length };
}

export function applyInputTspEdit(
  input: Input,
  from: number,
  to: number,
  inserted: string,
  cursor?: number,
): void {
  const aware = input as unknown as TspAwareInput;
  if (typeof aware.applyTspRangeEdit === "function") {
    aware.applyTspRangeEdit(from, to, inserted, cursor);
    return;
  }
  const cur = input.getValue();
  const s = Math.max(0, Math.min(cur.length, from));
  const e = Math.max(s, Math.min(cur.length, to));
  input.setValue(cur.slice(0, s) + inserted + cur.slice(e));
}

export function applyInputTspUndo(input: Input): void {
  const aware = input as unknown as TspAwareInput;
  aware.applyTspUndo?.();
}

export interface SwarmBoardViewData {
  readonly swarm: SwarmState;
  readonly messages: readonly SwarmBoardMessage[];
  readonly selfName: string;
  readonly hasMultiTab: boolean;
  readonly models: readonly SwarmModelChoice[];
}

export interface SwarmBoardViewActions {
  getData(): SwarmBoardViewData;
  postMessage(text: string): Promise<void>;
  focusTab(memberName: string): Promise<boolean>;
  switchModel(memberName: string, model: string): Promise<void>;
  interruptWorker?(memberName: string): Promise<void>;
  killWorker(memberName: string, options?: { force?: boolean }): Promise<void>;
  refresh(): void;
}

type ActivePane = "board" | "roster";
type ActiveEditor =
  | { readonly kind: "post"; readonly input: Input }
  | {
      readonly kind: "model";
      readonly memberName: string;
      readonly input: Input;
      selectedIndex: number;
    }
  | { readonly kind: "filter"; readonly input: Input };

interface KillConfirmation {
  readonly memberName: string;
  readonly force: boolean;
  readonly reason?: string;
}

function filterModelChoices(
  query: string,
  models: readonly SwarmModelChoice[],
): SwarmModelChoice[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...models];
  return models.filter(
    (m) =>
      m.ref.toLowerCase().includes(needle) ||
      m.id.toLowerCase().includes(needle) ||
      m.name.toLowerCase().includes(needle),
  );
}

function summarizeOverlayAlerts(members: readonly SwarmMember[]): string {
  const live = members.filter((m) => m.status !== "killed");
  return formatAlertSummary({
    errored: live.filter((m) => m.health === "error").length,
    stalled: live.filter((m) => m.health === "stalled").length,
    needsInput: live.filter((m) => m.health === "needs-input").length,
    stopped: live.filter((m) => m.status === "stopped").length,
  });
}

export function isPhoneViewport(ctx: TspRenderContext): boolean {
  const px = ctx.capabilities?.viewportPx?.w;
  if (typeof px === "number" && px > 0) return px <= 600;
  return ctx.cols <= 64;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export class SwarmBoardView implements Component {
  private pane: ActivePane = "board";
  private selectedMemberIndex = 0;
  private rosterScrollOffset = 0;
  private boardScrollOffset = Number.MAX_SAFE_INTEGER;
  private filterQuery = "";
  private editor: ActiveEditor | null = null;
  private confirmKill: KillConfirmation | null = null;
  private notice: { tone: "info" | "error"; text: string } | null = null;
  private lastBoardLinesCount = 0;
  private lastBoardViewportRows = 8;

  constructor(
    private readonly theme: SwarmTheme,
    private readonly requestRender: () => void,
    private readonly done: () => void,
    private readonly getMaxHeight: () => number,
    private readonly actions: SwarmBoardViewActions,
    initialMember?: string,
  ) {
    if (initialMember) {
      const members = this.visibleMembers();
      const idx = members.findIndex((m) => m.name === initialMember);
      if (idx >= 0) {
        this.selectedMemberIndex = idx;
        this.pane = "roster";
      }
    }
  }

  invalidate(): void {}

  private visibleMembers(): SwarmMember[] {
    const data = this.actions.getData();
    const sorted = sortSwarmMembers(data.swarm.members);
    const q = this.filterQuery.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.status.toLowerCase().includes(q) ||
        m.workspace.toLowerCase().includes(q) ||
        (m.model ?? "").toLowerCase().includes(q),
    );
  }

  private visibleMessages(): SwarmBoardMessage[] {
    const data = this.actions.getData();
    const q = this.filterQuery.trim().toLowerCase();
    if (!q) return [...data.messages];
    return data.messages.filter(
      (m) => m.from.toLowerCase().includes(q) || m.text.toLowerCase().includes(q),
    );
  }

  private selectedMember(): SwarmMember | undefined {
    const members = this.visibleMembers();
    if (members.length === 0) return undefined;
    const clamped = Math.max(0, Math.min(this.selectedMemberIndex, members.length - 1));
    this.selectedMemberIndex = clamped;
    return members[clamped];
  }

  private setNotice(tone: "info" | "error", text: string): void {
    this.notice = { tone, text };
    this.requestRender();
  }

  private openPostEditor(prefill = ""): void {
    const input = new Input();
    if (prefill) input.setValue(prefill);
    this.editor = { kind: "post", input };
    this.confirmKill = null;
    this.notice = null;
    this.requestRender();
  }

  private openModelEditor(member: SwarmMember): void {
    if (member.status === "killed") {
      this.setNotice("error", `Worker "${member.name}" is already killed.`);
      return;
    }
    const input = new Input();
    input.setValue(member.model ?? "");
    const models = this.actions.getData().models;
    const filtered = filterModelChoices(member.model ?? "", models);
    const exactIdx = filtered.findIndex((m) => m.ref === member.model);
    this.editor = {
      kind: "model",
      memberName: member.name,
      input,
      selectedIndex: exactIdx >= 0 ? exactIdx : 0,
    };
    this.confirmKill = null;
    this.notice = null;
    this.requestRender();
  }

  private openFilterEditor(): void {
    const input = new Input();
    input.setValue(this.filterQuery);
    this.editor = { kind: "filter", input };
    this.confirmKill = null;
    this.requestRender();
  }

  private async submitEditor(explicitModelRef?: string): Promise<void> {
    const active = this.editor;
    if (!active) return;
    const typed = active.input.getValue().trim();
    if (active.kind === "filter") {
      this.filterQuery = typed;
      this.selectedMemberIndex = 0;
      this.rosterScrollOffset = 0;
      this.boardScrollOffset = Number.MAX_SAFE_INTEGER;
      this.editor = null;
      this.requestRender();
      return;
    }
    let value = typed;
    if (active.kind === "model") {
      if (explicitModelRef) {
        value = explicitModelRef;
      } else {
        const matches = filterModelChoices(typed, this.actions.getData().models);
        if (matches.length > 0) {
          const clamped = Math.max(0, Math.min(active.selectedIndex, matches.length - 1));
          const picked = matches[clamped];
          if (picked && (!typed || matches.some((m) => m.ref === picked.ref))) {
            value = picked.ref;
          }
        }
      }
    }
    if (!value) {
      this.setNotice(
        "error",
        active.kind === "post" ? "Message cannot be empty." : "Model id cannot be empty.",
      );
      return;
    }
    this.editor = null;
    try {
      if (active.kind === "post") {
        await this.actions.postMessage(value);
        this.boardScrollOffset = Number.MAX_SAFE_INTEGER;
        this.setNotice("info", "Posted to board.");
      } else {
        await this.actions.switchModel(active.memberName, value);
        this.setNotice("info", `Switched @${active.memberName} model to ${value}.`);
      }
    } catch (error) {
      this.setNotice("error", error instanceof Error ? error.message : String(error));
    }
  }

  private async runKill(memberName: string, force = false): Promise<void> {
    this.confirmKill = null;
    try {
      await this.actions.killWorker(memberName, force ? { force: true } : undefined);
      this.setNotice("info", force ? `Force-killed @${memberName}.` : `Killed @${memberName}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!force && /unlanded git changes|uncommitted|unmerged/i.test(message)) {
        const firstLine = message
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 2)
          .join(" ");
        this.confirmKill = { memberName, force: true, reason: firstLine };
        this.notice = null;
        this.requestRender();
        return;
      }
      this.setNotice("error", message);
    }
  }

  private async runInterrupt(memberName: string): Promise<void> {
    if (!this.actions.interruptWorker) {
      this.setNotice("error", "Interrupt is unavailable in this host.");
      return;
    }
    try {
      await this.actions.interruptWorker(memberName);
      this.setNotice("info", `Interrupted @${memberName}.`);
    } catch (error) {
      this.setNotice("error", error instanceof Error ? error.message : String(error));
    }
  }

  private async runFocus(memberName: string): Promise<void> {
    try {
      const ok = await this.actions.focusTab(memberName);
      if (ok) {
        this.done();
      } else {
        this.setNotice("info", `No native tab for @${memberName} (running in-process).`);
      }
    } catch (error) {
      this.setNotice("error", error instanceof Error ? error.message : String(error));
    }
  }

  private scrollBoard(delta: number): void {
    const maxOffset = Math.max(0, this.lastBoardLinesCount - this.lastBoardViewportRows);
    this.boardScrollOffset = Math.max(0, Math.min(maxOffset, this.boardScrollOffset + delta));
    this.requestRender();
  }

  private moveMember(delta: number): void {
    const count = this.visibleMembers().length;
    if (count === 0) return;
    this.selectedMemberIndex = (this.selectedMemberIndex + delta + count) % count;
    this.requestRender();
  }

  handleInput(data: string): void {
    if (this.confirmKill) {
      const confirmed = this.confirmKill.force
        ? data === "f" || data === "F"
        : data === "y" || data === "Y" || matchesKey(data, "enter");
      if (confirmed) {
        void this.runKill(this.confirmKill.memberName, this.confirmKill.force);
        return;
      }
      if (data === "n" || data === "N" || matchesKey(data, "escape")) {
        this.confirmKill = null;
        this.requestRender();
      }
      return;
    }

    if (this.editor) {
      if (matchesKey(data, "escape")) {
        this.editor = null;
        this.requestRender();
        return;
      }
      if (matchesKey(data, "enter")) {
        void this.submitEditor();
        return;
      }
      if (this.editor.kind === "model") {
        const matches = filterModelChoices(
          this.editor.input.getValue(),
          this.actions.getData().models,
        );
        if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
          if (matches.length > 0) {
            this.editor.selectedIndex = (this.editor.selectedIndex + 1) % matches.length;
            this.requestRender();
          }
          return;
        }
        if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
          if (matches.length > 0) {
            this.editor.selectedIndex =
              (this.editor.selectedIndex - 1 + matches.length) % matches.length;
            this.requestRender();
          }
          return;
        }
      }
      this.editor.input.handleInput(data);
      if (this.editor.kind === "filter") {
        this.filterQuery = this.editor.input.getValue();
        this.selectedMemberIndex = 0;
        this.rosterScrollOffset = 0;
      } else if (this.editor.kind === "model") {
        this.editor.selectedIndex = 0;
      }
      this.requestRender();
      return;
    }

    if (matchesKey(data, "escape") || data === "q") {
      this.done();
      return;
    }
    if (matchesKey(data, "tab") || data === "h" || data === "l") {
      this.pane = this.pane === "board" ? "roster" : "board";
      this.requestRender();
      return;
    }
    if (data === "/") {
      this.openFilterEditor();
      return;
    }
    if (data === "p") {
      const sel = this.pane === "roster" ? this.selectedMember() : undefined;
      this.openPostEditor(sel && sel.status !== "killed" ? `@${sel.name} ` : "");
      return;
    }
    if (data === "r") {
      this.actions.refresh();
      this.setNotice("info", "Refreshed swarm state.");
      return;
    }
    if (data === "c") {
      const viewData = this.actions.getData();
      if (viewData.selfName !== "coordinator" && viewData.hasMultiTab) {
        void this.runFocus("coordinator");
        return;
      }
    }

    if (this.pane === "roster") {
      if (matchesKey(data, "down") || data === "j") {
        this.moveMember(1);
        return;
      }
      if (matchesKey(data, "up") || data === "k") {
        this.moveMember(-1);
        return;
      }
      if (data === "g") {
        this.selectedMemberIndex = 0;
        this.requestRender();
        return;
      }
      if (data === "G") {
        this.selectedMemberIndex = Math.max(0, this.visibleMembers().length - 1);
        this.requestRender();
        return;
      }
      const member = this.selectedMember();
      if (!member) return;
      if (matchesKey(data, "enter") || data === "f") {
        void this.runFocus(member.name);
        return;
      }
      if (data === "m") {
        this.openModelEditor(member);
        return;
      }
      if (data === "i") {
        if (member.status === "killed") {
          this.setNotice("error", `@${member.name} is already killed.`);
        } else {
          void this.runInterrupt(member.name);
        }
        return;
      }
      if (data === "x") {
        if (member.status === "killed") {
          this.setNotice("error", `@${member.name} is already killed.`);
        } else {
          this.confirmKill = { memberName: member.name, force: false };
          this.requestRender();
        }
      }
      return;
    }

    // Board pane navigation (vim + standard scroll keys)
    if (matchesKey(data, "down") || data === "j") {
      this.scrollBoard(1);
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      this.scrollBoard(-1);
      return;
    }
    if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown") || matchesKey(data, "ctrl+f")) {
      this.scrollBoard(Math.max(3, Math.floor(this.lastBoardViewportRows / 2)));
      return;
    }
    if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp") || matchesKey(data, "ctrl+b")) {
      this.scrollBoard(-Math.max(3, Math.floor(this.lastBoardViewportRows / 2)));
      return;
    }
    if (data === "g") {
      this.boardScrollOffset = 0;
      this.requestRender();
      return;
    }
    if (data === "G") {
      this.boardScrollOffset = Math.max(0, this.lastBoardLinesCount - this.lastBoardViewportRows);
      this.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.editor || this.confirmKill) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      if (this.pane === "board") {
        this.scrollBoard(event.wheelDelta > 0 ? 2 : -2);
      } else {
        this.moveMember(event.wheelDelta > 0 ? 1 : -1);
      }
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    const data = this.actions.getData();
    const innerWidth = Math.max(28, width - 4);
    const maxHeight = Math.max(12, this.getMaxHeight());
    const members = this.visibleMembers();
    const messages = this.visibleMessages();
    const working = data.swarm.members.filter((m) => m.status === "working").length;
    const waiting = data.swarm.members.filter((m) => m.status === "waiting").length;

    const lines: string[] = [];
    const rule = "─".repeat(Math.max(8, innerWidth));
    lines.push(this.theme.fg("accent", `┌${rule}┐`));

    const alertMeta = summarizeOverlayAlerts(data.swarm.members);
    const ownerTag =
      data.selfName !== "coordinator"
        ? ` · you: @${data.selfName} · coord: ${data.swarm.coordinatorTabTitle ?? "coordinator"}`
        : "";
    const titleLine = `${this.theme.bold(formatSwarmHeading(data.swarm, ":"))}  ${this.theme.fg("dim", `${working} working · ${waiting} waiting${alertMeta} · ${data.messages.length} msgs${ownerTag}`)}`;
    lines.push(`│ ${padPlain(titleLine, innerWidth - 2)} │`);

    const modelPickerRows =
      this.editor?.kind === "model"
        ? Math.min(
            MAX_TUI_MODEL_PICKER_ROWS,
            filterModelChoices(this.editor.input.getValue(), data.models).length,
          )
        : 0;
    const bodyBudget = Math.max(4, maxHeight - 8 - modelPickerRows);

    const rosterRangeTag =
      this.pane === "roster" && members.length > bodyBudget
        ? ` ${Math.min(this.rosterScrollOffset + 1, members.length)}-${Math.min(this.rosterScrollOffset + bodyBudget, members.length)}/${members.length}`
        : "";
    const boardTab =
      this.pane === "board" ? this.theme.fg("accent", "[Board]") : this.theme.fg("dim", " Board ");
    const rosterTab =
      this.pane === "roster"
        ? this.theme.fg("accent", `[Roster${rosterRangeTag}]`)
        : this.theme.fg("dim", " Roster ");
    const filterTag = this.filterQuery ? this.theme.fg("warning", ` /${this.filterQuery}`) : "";
    lines.push(`│ ${padPlain(`${boardTab}  ${rosterTab}${filterTag}`, innerWidth - 2)} │`);
    lines.push(this.theme.fg("dim", `├${rule}┤`));

    if (this.pane === "board") {
      const wrapped: string[] = [];
      if (messages.length === 0) {
        wrapped.push(this.theme.fg("dim", "No board messages yet. Press [p] to post."));
      } else {
        for (const msg of messages) {
          const head = `${this.theme.fg("accent", `#${msg.id}`)} ${this.theme.bold(`@${msg.from}`)} ${this.theme.fg("dim", formatTime(msg.ts))}`;
          wrapped.push(truncateToWidth(head, innerWidth - 2, "…"));
          for (const textLine of wrapTextWithAnsi(msg.text, Math.max(16, innerWidth - 4))) {
            wrapped.push(`  ${textLine}`);
          }
          wrapped.push("");
        }
      }
      this.lastBoardLinesCount = wrapped.length;
      this.lastBoardViewportRows = bodyBudget;
      const maxOffset = Math.max(0, wrapped.length - bodyBudget);
      this.boardScrollOffset = Math.max(0, Math.min(maxOffset, this.boardScrollOffset));
      const slice = wrapped.slice(this.boardScrollOffset, this.boardScrollOffset + bodyBudget);
      for (const row of slice) {
        lines.push(`│ ${padPlain(row, innerWidth - 2)} │`);
      }
      for (let i = slice.length; i < bodyBudget; i++) {
        lines.push(`│ ${" ".repeat(Math.max(0, innerWidth - 2))} │`);
      }
    } else {
      if (members.length === 0) {
        lines.push(
          `│ ${padPlain(this.theme.fg("dim", "No swarm workers match."), innerWidth - 2)} │`,
        );
        for (let i = 1; i < bodyBudget; i++) {
          lines.push(`│ ${" ".repeat(Math.max(0, innerWidth - 2))} │`);
        }
      } else {
        const clampedSel = Math.max(0, Math.min(this.selectedMemberIndex, members.length - 1));
        this.selectedMemberIndex = clampedSel;
        if (clampedSel < this.rosterScrollOffset) {
          this.rosterScrollOffset = clampedSel;
        } else if (clampedSel >= this.rosterScrollOffset + bodyBudget) {
          this.rosterScrollOffset = clampedSel - bodyBudget + 1;
        }
        const maxRosterOffset = Math.max(0, members.length - bodyBudget);
        this.rosterScrollOffset = Math.max(0, Math.min(maxRosterOffset, this.rosterScrollOffset));
        const shown = members.slice(this.rosterScrollOffset, this.rosterScrollOffset + bodyBudget);
        for (let i = 0; i < shown.length; i++) {
          const m = shown[i]!;
          const absIdx = this.rosterScrollOffset + i;
          const selected = absIdx === this.selectedMemberIndex;
          const { glyph, label: stateLabel, tone } = memberStatusGlyph(m.status, m.health);
          const stateText = m.healthReason ? `${stateLabel} · ${m.healthReason}` : stateLabel;
          const prefix = selected ? this.theme.fg("accent", ">") : " ";
          const usage = formatMemberUsage(m);
          const extra = [m.lastTool, usage].filter(Boolean).join(" · ");
          const row = `${prefix} ${this.theme.fg(tone, glyph)} ${m.name}  [${stateText}]  ${m.workspace}  ${m.model ?? "inherit"}${extra ? `  ${extra}` : ""}${m.tabTitle ? `  (${m.tabTitle})` : ""}`;
          lines.push(`│ ${padPlain(truncateToWidth(row, innerWidth - 2, "…"), innerWidth - 2)} │`);
        }
        for (let i = shown.length; i < bodyBudget; i++) {
          lines.push(`│ ${" ".repeat(Math.max(0, innerWidth - 2))} │`);
        }
      }
    }

    if (this.editor?.kind === "model") {
      const matches = filterModelChoices(this.editor.input.getValue(), data.models);
      if (matches.length > 0) {
        const clamped = Math.max(0, Math.min(this.editor.selectedIndex, matches.length - 1));
        this.editor.selectedIndex = clamped;
        const start = Math.max(0, clamped - MAX_TUI_MODEL_PICKER_ROWS + 1);
        const visible = matches.slice(start, start + MAX_TUI_MODEL_PICKER_ROWS);
        for (let i = 0; i < visible.length; i++) {
          const choice = visible[i]!;
          const isCur = start + i === clamped;
          const marker = isCur ? this.theme.fg("accent", "▸") : " ";
          const line = `${marker} ${choice.ref}  ${this.theme.fg("dim", choice.name)}`;
          lines.push(`│ ${padPlain(truncateToWidth(line, innerWidth - 2, "…"), innerWidth - 2)} │`);
        }
      }
    }

    if (this.confirmKill) {
      const targetMember = data.swarm.members.find((m) => m.name === this.confirmKill?.memberName);
      const isIsolated = targetMember && targetMember.workspace !== "inherit";
      const confirmPrompt = this.confirmKill.force
        ? `Force kill @${this.confirmKill.memberName} and discard unlanded git changes? [f/n]`
        : isIsolated
          ? `Kill @${this.confirmKill.memberName} and remove isolated workspace? [y/n]`
          : `Kill @${this.confirmKill.memberName} and close its tab? [y/n]`;
      lines.push(
        `│ ${padPlain(
          this.theme.fg("error", truncateToWidth(confirmPrompt, innerWidth - 2, "…")),
          innerWidth - 2,
        )} │`,
      );
    } else if (this.editor) {
      const label =
        this.editor.kind === "post"
          ? "Post (@name msg): "
          : this.editor.kind === "model"
            ? `Model (@${this.editor.memberName}, ↑↓/Enter): `
            : "Filter: ";
      const renderedInput =
        this.editor.input.render(Math.max(12, innerWidth - label.length - 4))[0] ?? "";
      lines.push(
        `│ ${padPlain(`${this.theme.fg("accent", label)}${renderedInput}`, innerWidth - 2)} │`,
      );
    } else if (this.notice) {
      lines.push(
        `│ ${padPlain(
          this.theme.fg(this.notice.tone === "error" ? "error" : "accent", this.notice.text),
          innerWidth - 2,
        )} │`,
      );
    } else {
      const coordHint = data.selfName !== "coordinator" && data.hasMultiTab ? " · c coord" : "";
      const hint =
        this.pane === "roster"
          ? `Tab/h/l switch · j/k move · Enter focus · i interrupt · p post · m model · x kill${coordHint} · q close`
          : `Tab/h/l switch · j/k/Ctrl-d/u/g/G scroll · p post · / filter · r refresh${coordHint} · q close`;
      lines.push(
        `│ ${padPlain(this.theme.fg("dim", truncateToWidth(hint, innerWidth - 2, "…")), innerWidth - 2)} │`,
      );
    }

    lines.push(this.theme.fg("accent", `└${rule}┘`));
    return lines;
  }

  getTspFocusId(): string | null {
    if (!this.editor) return null;
    if (this.editor.kind === "post") return TSP_POST_INPUT_ID;
    if (this.editor.kind === "model") return TSP_MODEL_INPUT_ID;
    return TSP_FILTER_ID;
  }

  renderTsp(context: TspRenderContext): TspNode {
    const data = this.actions.getData();
    const phone = isPhoneViewport(context);
    const members = this.visibleMembers();
    const messages = this.visibleMessages();
    const working = data.swarm.members.filter((m) => m.status === "working").length;
    const waiting = data.swarm.members.filter((m) => m.status === "waiting").length;
    const selected = this.selectedMember();

    const children: TspNode[] = [
      {
        id: TSP_CLOSE_ID,
        k: "button",
        p: {
          icon: "x",
          text: phone ? "Done" : undefined,
          size: "sm",
          variant: "quiet",
          aria: "Close swarm board",
          actions: { click: "close" },
        },
      },
      {
        id: TSP_TABS_ID,
        k: "row",
        p: { gap: "sm", align: "center" },
        c: [
          {
            id: `${TSP_OV_ID}.tab.board`,
            k: "button",
            p: {
              text: `Board (${messages.length})`,
              variant: this.pane === "board" ? "primary" : "quiet",
              size: "sm",
              actions: { click: "pane-board" },
            },
          },
          {
            id: `${TSP_OV_ID}.tab.roster`,
            k: "button",
            p: {
              text: `Roster (${members.length})`,
              variant: this.pane === "roster" ? "primary" : "quiet",
              size: "sm",
              actions: { click: "pane-roster" },
            },
          },
          { id: `${TSP_OV_ID}.tab.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
          {
            id: `${TSP_OV_ID}.btn.refresh`,
            k: "button",
            p: {
              text: "Refresh",
              variant: "quiet",
              size: "sm",
              actions: { click: "refresh" },
            },
          },
        ],
      },
    ];

    if (this.editor?.kind === "filter" || this.filterQuery) {
      const snap =
        this.editor?.kind === "filter"
          ? readInputSnapshot(this.editor.input)
          : { value: this.filterQuery, cursor: this.filterQuery.length };
      children.push({
        id: TSP_FILTER_ID,
        k: "input",
        p: {
          text: snap.value,
          cursor: snap.cursor,
          placeholder: "Filter board or workers…",
          actions: { submit: "editor-submit" },
        },
      });
    }

    if (this.notice) {
      children.push({
        id: `${TSP_OV_ID}.notice`,
        k: "text",
        p: {
          text: this.notice.text,
          tone: this.notice.tone === "error" ? "error" : "accent",
        },
      });
    }

    if (this.confirmKill) {
      const targetMember = data.swarm.members.find((m) => m.name === this.confirmKill?.memberName);
      const isIsolated = targetMember && targetMember.workspace !== "inherit";
      const confirmHead = this.confirmKill.force
        ? `Force kill @${this.confirmKill.memberName}?`
        : `Kill @${this.confirmKill.memberName}?`;
      const confirmMeta = this.confirmKill.force
        ? (this.confirmKill.reason ?? "Discards uncommitted/unmerged git changes permanently.")
        : isIsolated
          ? "Closes its tab and removes its isolated workspace permanently."
          : "Closes its tab permanently (shared workspace files stay untouched).";
      children.push({
        id: `${TSP_OV_ID}.confirm`,
        k: "section",
        p: {
          head: confirmHead,
          meta: confirmMeta,
          mark: "error",
        },
        c: [
          {
            id: `${TSP_OV_ID}.confirm.row`,
            k: "row",
            p: { gap: "sm" },
            c: [
              {
                id: `${TSP_OV_ID}.confirm.yes`,
                k: "button",
                p: {
                  text: this.confirmKill.force
                    ? `Force kill @${this.confirmKill.memberName}`
                    : "Confirm kill",
                  variant: "danger",
                  size: "sm",
                  actions: {
                    click: this.confirmKill.force ? "confirm-force-kill" : "confirm-kill",
                  },
                },
              },
              {
                id: `${TSP_OV_ID}.confirm.no`,
                k: "button",
                p: {
                  text: "Cancel",
                  variant: "quiet",
                  size: "sm",
                  actions: { click: "cancel-kill" },
                },
              },
            ],
          },
        ],
      });
    }

    if (this.pane === "board") {
      if (messages.length === 0) {
        children.push({
          id: `${TSP_OV_ID}.board.empty`,
          k: "empty",
          p: {
            title: "No board messages yet",
            detail: "Post a message with @worker to wake members.",
          },
        });
      } else {
        const msgNodes: TspNode[] = messages.map((msg) => ({
          id: `${TSP_OV_ID}.msg.${msg.id}`,
          k: "section",
          p: {
            head: `#${msg.id} @${msg.from}`,
            meta: `${formatTime(msg.ts)}${msg.mentions.length > 0 ? ` · -> ${msg.mentions.map((m) => `@${m}`).join(" ")}` : ""}`,
            mark: msg.kind === "system" ? "idle" : "live",
          },
          c: [
            {
              id: `${TSP_OV_ID}.msg.${msg.id}.body`,
              k: "text",
              p: { text: msg.text },
            },
          ],
        }));
        children.push({
          id: `${TSP_OV_ID}.board.scroll`,
          k: "scroll",
          p: { max: { h: phone ? "22lines" : "18lines" }, gap: "sm" },
          c: msgNodes,
        });
      }
    } else {
      if (members.length === 0) {
        children.push({
          id: `${TSP_OV_ID}.roster.empty`,
          k: "empty",
          p: {
            title: "No swarm workers",
            detail: 'Use the swarm tool with action="add" to spawn workers.',
          },
        });
      } else {
        children.push({
          id: TSP_TABLE_ID,
          k: "table",
          p: {
            selectable: true,
            selected: selected?.name,
            cols: [
              { id: "name", head: "Worker", grow: 1, truncate: "end", priority: 5 },
              { id: "status", head: "State", mono: true, priority: 4 },
              { id: "activity", head: "Activity", mono: true, truncate: "end", priority: 3 },
              { id: "usage", head: "Usage", mono: true, priority: 2 },
              { id: "model", head: "Model", mono: true, truncate: "end", priority: 1 },
            ],
            rows: members.map((m) => {
              const st = memberStatusGlyph(m.status, m.health);
              return {
                id: m.name,
                cells: {
                  name: {
                    text: m.tabTitle ? `${m.name} (${m.tabTitle})` : m.name,
                    dot: st.dot,
                  },
                  status: m.healthReason ? `${st.label} · ${m.healthReason}` : st.label,
                  activity: m.lastTool ?? m.workspace,
                  usage: formatMemberUsage(m) || "-",
                  model: m.model ?? "inherit",
                },
              };
            }),
          },
        });
        if (selected) {
          children.push({
            id: `${TSP_OV_ID}.member.actions`,
            k: "row",
            p: { gap: "sm", align: "center" },
            c: [
              ...(data.hasMultiTab && selected.status !== "killed"
                ? [
                    {
                      id: `${TSP_OV_ID}.btn.focus`,
                      k: "button",
                      p: {
                        text: `Focus ${selected.tabTitle ?? selected.name}`,
                        variant: "primary",
                        size: "sm",
                        actions: { click: "focus-member" },
                      },
                    } satisfies TspNode,
                  ]
                : []),
              ...(selected.status === "working" ||
              selected.health === "needs-input" ||
              selected.health === "stalled"
                ? [
                    {
                      id: `${TSP_OV_ID}.btn.interrupt`,
                      k: "button",
                      p: {
                        text: "Interrupt",
                        variant: "quiet",
                        size: "sm",
                        actions: { click: "interrupt-member" },
                      },
                    } satisfies TspNode,
                  ]
                : []),
              {
                id: `${TSP_OV_ID}.btn.mention`,
                k: "button",
                p: {
                  text: `Post @${selected.name}`,
                  variant: "quiet",
                  size: "sm",
                  actions: { click: "post-to-member" },
                },
              },
              {
                id: `${TSP_OV_ID}.btn.model`,
                k: "button",
                p: {
                  text: "Switch model",
                  variant: "quiet",
                  size: "sm",
                  actions: { click: "edit-model" },
                },
              },
              ...(selected.status !== "killed"
                ? [
                    {
                      id: `${TSP_OV_ID}.btn.kill`,
                      k: "button",
                      p: {
                        text: "Kill",
                        variant: "danger",
                        size: "sm",
                        actions: { click: "ask-kill" },
                      },
                    } satisfies TspNode,
                  ]
                : []),
            ],
          });
        }
      }
    }

    if (this.editor?.kind === "post" || this.editor?.kind === "model") {
      const editor = this.editor;
      const snap = readInputSnapshot(editor.input);
      const isPost = editor.kind === "post";
      const editorChildren: TspNode[] = [
        {
          id: isPost ? TSP_POST_INPUT_ID : TSP_MODEL_INPUT_ID,
          k: "input",
          p: {
            text: snap.value,
            cursor: snap.cursor,
            placeholder: isPost
              ? "@worker-1 check auth tests…"
              : "Filter or type provider/model-id",
            actions: { submit: "editor-submit" },
          },
        },
      ];
      if (editor.kind === "model") {
        const matches = filterModelChoices(snap.value, data.models).slice(0, 8);
        if (matches.length > 0) {
          const clamped = Math.max(0, Math.min(editor.selectedIndex, matches.length - 1));
          editor.selectedIndex = clamped;
          editorChildren.push({
            id: TSP_MODEL_LIST_ID,
            k: "table",
            p: {
              selectable: true,
              selected: matches[clamped]?.ref,
              cols: [
                { id: "ref", head: "Model Ref", mono: true, grow: 1, truncate: "end", priority: 3 },
                { id: "name", head: "Name", truncate: "end", priority: 2 },
              ],
              rows: matches.map((choice) => ({
                id: choice.ref,
                cells: {
                  ref: choice.ref,
                  name: choice.name,
                },
              })),
            },
          });
        }
      }
      editorChildren.push({
        id: `${TSP_OV_ID}.editor.btns`,
        k: "row",
        p: { gap: "sm" },
        c: [
          {
            id: `${TSP_OV_ID}.editor.save`,
            k: "button",
            p: {
              text: isPost ? "Send" : "Apply",
              variant: "primary",
              size: "sm",
              actions: { click: "editor-submit" },
            },
          },
          {
            id: `${TSP_OV_ID}.editor.cancel`,
            k: "button",
            p: {
              text: "Cancel",
              variant: "quiet",
              size: "sm",
              actions: { click: "editor-cancel" },
            },
          },
        ],
      });
      children.push({
        id: `${TSP_OV_ID}.editor.section`,
        k: "section",
        p: {
          head: isPost ? "Post to Shared Board" : `Switch Model for @${editor.memberName}`,
          meta: isPost
            ? "Include @name to wake specific members"
            : "Select a model or filter by name (preserves context)",
        },
        c: editorChildren,
      });
    }

    children.push({
      id: TSP_FOOT_ID,
      k: "row",
      p: { gap: "sm", align: "center" },
      c: [
        {
          id: `${TSP_OV_ID}.foot.post`,
          k: "button",
          p: { text: "New post", variant: "primary", size: "sm", actions: { click: "open-post" } },
        },
        {
          id: `${TSP_OV_ID}.foot.filter`,
          k: "button",
          p: { text: "Filter", variant: "quiet", size: "sm", actions: { click: "open-filter" } },
        },
        ...(data.selfName !== "coordinator" && data.hasMultiTab
          ? [
              {
                id: `${TSP_OV_ID}.foot.coord`,
                k: "button",
                p: {
                  text: `Coord (${data.swarm.coordinatorTabTitle ?? "coordinator"})`,
                  variant: "quiet",
                  size: "sm",
                  actions: { click: "focus-coordinator" },
                },
              } satisfies TspNode,
            ]
          : []),
        { id: `${TSP_FOOT_ID}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
        {
          id: `${TSP_OV_ID}.foot.close`,
          k: "button",
          p: { text: "Close", variant: "quiet", size: "sm", actions: { click: "close" } },
        },
      ],
    });

    const alertMeta = summarizeOverlayAlerts(data.swarm.members);
    const ownerMeta =
      data.selfName !== "coordinator"
        ? ` · you: @${data.selfName} · coord: ${data.swarm.coordinatorTabTitle ?? "coordinator"}`
        : "";
    return {
      id: TSP_OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: phone ? "full" : "lg",
        modal: true,
        head: formatSwarmHeading(data.swarm, "·"),
        meta: `${working} working · ${waiting} waiting${alertMeta} · ${data.messages.length} msgs${ownerMeta}`,
        end: TSP_CLOSE_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "close" },
      },
      c: children,
    };
  }

  handleTspEvent(event: TspEvent): boolean {
    if (event.ev === "edit" && this.editor) {
      const expectedId = this.getTspFocusId();
      if (
        event.id === expectedId &&
        typeof event.from === "number" &&
        typeof event.to === "number"
      ) {
        applyInputTspEdit(this.editor.input, event.from, event.to, event.text ?? "", event.cursor);
        if (this.editor.kind === "filter") {
          this.filterQuery = this.editor.input.getValue();
          this.selectedMemberIndex = 0;
          this.rosterScrollOffset = 0;
        } else if (this.editor.kind === "model") {
          this.editor.selectedIndex = 0;
        }
        this.requestRender();
        return true;
      }
    }

    if (event.ev === "undo" && this.editor) {
      applyInputTspUndo(this.editor.input);
      if (this.editor.kind === "filter") {
        this.filterQuery = this.editor.input.getValue();
        this.selectedMemberIndex = 0;
        this.rosterScrollOffset = 0;
      }
      this.requestRender();
      return true;
    }

    if (event.ev === "focus") {
      if (event.id === TSP_FILTER_ID && this.editor?.kind !== "filter") {
        this.openFilterEditor();
        return true;
      }
      if (event.id === TSP_POST_INPUT_ID && this.editor?.kind !== "post") {
        this.openPostEditor();
        return true;
      }
      if (event.id === TSP_MODEL_INPUT_ID && this.editor?.kind !== "model") {
        const sel = this.selectedMember();
        if (sel) this.openModelEditor(sel);
        return true;
      }
    }

    if (
      event.id === TSP_MODEL_LIST_ID &&
      typeof event.item === "string" &&
      this.editor?.kind === "model"
    ) {
      const matches = filterModelChoices(
        this.editor.input.getValue(),
        this.actions.getData().models,
      );
      const idx = matches.findIndex((m) => m.ref === event.item);
      if (idx >= 0) {
        this.editor.selectedIndex = idx;
        this.editor.input.setValue(matches[idx]!.ref);
        if (event.ev === "activate") {
          void this.submitEditor(matches[idx]!.ref);
        } else {
          this.requestRender();
        }
        return true;
      }
    }

    if (event.id === TSP_TABLE_ID && typeof event.item === "string") {
      const members = this.visibleMembers();
      const idx = members.findIndex((m) => m.name === event.item);
      if (idx >= 0) {
        this.selectedMemberIndex = idx;
        if (event.ev === "activate") {
          void this.runFocus(members[idx]!.name);
        } else {
          this.requestRender();
        }
        return true;
      }
    }

    if (event.ev === "action") {
      switch (event.act) {
        case "close":
          this.done();
          return true;
        case "pane-board":
          this.pane = "board";
          this.requestRender();
          return true;
        case "pane-roster":
          this.pane = "roster";
          this.requestRender();
          return true;
        case "refresh":
          this.actions.refresh();
          this.setNotice("info", "Refreshed swarm state.");
          return true;
        case "open-post":
          this.openPostEditor();
          return true;
        case "open-filter":
          this.openFilterEditor();
          return true;
        case "post-to-member": {
          const sel = this.selectedMember();
          this.openPostEditor(sel ? `@${sel.name} ` : "");
          return true;
        }
        case "focus-member": {
          const sel = this.selectedMember();
          if (sel) void this.runFocus(sel.name);
          return true;
        }
        case "focus-coordinator": {
          void this.runFocus("coordinator");
          return true;
        }
        case "interrupt-member": {
          const sel = this.selectedMember();
          if (sel) void this.runInterrupt(sel.name);
          return true;
        }
        case "edit-model": {
          const sel = this.selectedMember();
          if (sel) this.openModelEditor(sel);
          return true;
        }
        case "ask-kill": {
          const sel = this.selectedMember();
          if (sel && sel.status !== "killed") {
            this.confirmKill = { memberName: sel.name, force: false };
            this.requestRender();
          }
          return true;
        }
        case "confirm-kill":
        case "confirm-force-kill":
          if (this.confirmKill && this.confirmKill.force === (event.act === "confirm-force-kill")) {
            void this.runKill(this.confirmKill.memberName, this.confirmKill.force);
          }
          return true;
        case "cancel-kill":
          this.confirmKill = null;
          this.requestRender();
          return true;
        case "editor-submit":
          void this.submitEditor();
          return true;
        case "editor-cancel":
          this.editor = null;
          this.requestRender();
          return true;
      }
    }

    return false;
  }
}

function padPlain(text: string, width: number): string {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}
