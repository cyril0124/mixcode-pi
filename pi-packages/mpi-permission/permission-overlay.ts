// +---------------------------------------------------------------------------+
// |  permission overlay                                                       |
// |  Settings-style editor for permission rules across three layers.          |
// |                                                                           |
// |  Keys: up/down select, enter/space cycle, n new rule (3-step wizard),     |
// |  d delete, esc close/back. Global/Project edits persist immediately;      |
// |  Session stays in memory.                                                 |
// +---------------------------------------------------------------------------+
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  addRule,
  cycleRuleAction,
  type PermissionAction,
  type PermissionConfig,
  type PermissionLayer,
  removeRule,
} from "./permission-core.js";

/** Minimal structural TSP types so pure Pi stays free of host-only imports. */
export interface TspNode {
  readonly id: string;
  readonly k: string;
  readonly p?: Record<string, unknown>;
  readonly c?: readonly TspNode[];
}

export interface TspEvent {
  readonly ev: string;
  readonly id?: string;
  readonly act?: string;
  readonly item?: string;
  readonly text?: string;
  readonly from?: number;
  readonly to?: number;
  readonly cursor?: number;
}

const TSP_OV_ID = "mpi.perm.ov";
const TSP_HEAD_END_ID = `${TSP_OV_ID}.head-end`;
const TSP_CLOSE_ID = `${TSP_OV_ID}.close`;
const TSP_LAYERS_ID = `${TSP_OV_ID}.layers`;
const TSP_TABLE_ID = `${TSP_OV_ID}.table`;
const TSP_WIZ_INPUT_ID = `${TSP_OV_ID}.wiz-input`;
const TSP_WIZ_KEYS_ID = `${TSP_OV_ID}.wiz-keys`;
const TSP_WIZ_KEY_PREFIX = `${TSP_OV_ID}.wiz-key.`;
const TSP_WIZ_ACT_PREFIX = `${TSP_OV_ID}.wiz-act.`;
const TSP_FOOT_ID = `${TSP_OV_ID}.foot`;

export type ThemeLike = {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
};

export interface PermissionOverlayOptions {
  theme: ThemeLike;
  requestRender: () => void;
  done: () => void;
  trusted: boolean;
  paths: { global: string; project: string };
  initial: { global: PermissionConfig; project: PermissionConfig; session: PermissionConfig };
  /** Rule-key suggestions for the new-rule wizard ("*", guards, tool names). */
  knownKeys: readonly string[];
  persist: (
    config: PermissionConfig,
    layer: PermissionLayer,
  ) => { ok: true } | { ok: false; error: string };
  onError?: (message: string) => void;
  getMaxVisible?: () => number;
}

export type PermissionRow =
  | { kind: "layer" }
  | { kind: "header"; tool: string }
  | { kind: "rule"; tool: string; index: number; pattern: string; action: PermissionAction };

type SelectableRow = Extract<PermissionRow, { kind: "layer" | "rule" }>;

/** Rows for one layer draft: layer selector, then key groups. */
function buildPermissionRows(config: PermissionConfig): PermissionRow[] {
  const rows: PermissionRow[] = [{ kind: "layer" }];
  for (const entry of config.entries) {
    rows.push({ kind: "header", tool: entry.tool });
    entry.rules.forEach((rule, index) => {
      rows.push({
        kind: "rule",
        tool: entry.tool,
        index,
        pattern: rule.pattern,
        action: rule.action,
      });
    });
  }
  return rows;
}

const LAYER_CYCLE: PermissionLayer[] = ["global", "project", "session"];
const ACTION_ORDER: PermissionAction[] = ["allow", "ask", "deny"];
const RESERVED_RULE_KEYS = new Set(["$schema", "doom_loop"]);
const KEY_CANDIDATE_ROWS = 5;

/** New-rule wizard state. Esc steps back; Enter advances. */
type NewRuleInput =
  | { step: "key"; buffer: string; picked: number }
  | { step: "pattern"; key: string; buffer: string }
  | { step: "action"; key: string; pattern: string; action: PermissionAction };

function shiftAction(action: PermissionAction, delta: number): PermissionAction {
  const index = ACTION_ORDER.indexOf(action);
  return ACTION_ORDER[(index + delta + ACTION_ORDER.length) % ACTION_ORDER.length]!;
}

/** Per-key pattern examples shown in wizard step 2. */
function patternExample(key: string): string {
  if (key === "bash") return "* matches everything · e.g. git * · git push* · rm *";
  if (key === "read" || key === "edit" || key === "write" || key === "ls") {
    return "e.g. src/* · *.env · ~/dir/** · /abs/path/*";
  }
  if (key === "external_directory") return "e.g. .. · ../* · ~/notes/** · /srv/data/*";
  return "* matches all input · ? matches one character";
}

export function createPermissionOverlay(options: PermissionOverlayOptions): {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
  renderTsp(context: { readonly cols: number; readonly rows: number }): TspNode;
  handleTspEvent(event: TspEvent): boolean;
  getTspFocusId(): string | null;
} {
  const { theme, requestRender, done } = options;
  let layer: PermissionLayer = "global";
  const drafts: Record<PermissionLayer, PermissionConfig> = {
    global: options.initial.global,
    project: options.initial.project,
    session: options.initial.session,
  };
  let selected = 0;
  let input: NewRuleInput | null = null;
  let wizardCursor = 0;
  let tspActive = false;

  function rows(): PermissionRow[] {
    return buildPermissionRows(drafts[layer]);
  }

  function selectable(list: PermissionRow[]): SelectableRow[] {
    return list.filter((row): row is SelectableRow => row.kind !== "header");
  }

  function clampSelected(): void {
    const count = selectable(rows()).length;
    if (count === 0) {
      selected = 0;
      return;
    }
    const minIndex = tspActive && count > 1 ? 1 : 0;
    selected = Math.min(Math.max(minIndex, selected), count - 1);
  }

  function switchLayer(delta: number): void {
    layer =
      LAYER_CYCLE[(LAYER_CYCLE.indexOf(layer) + delta + LAYER_CYCLE.length) % LAYER_CYCLE.length]!;
    selected = tspActive && selectable(rows()).length > 1 ? 1 : 0;
    clampSelected();
  }

  function keyCandidates(buffer: string): string[] {
    const query = buffer.trim().toLowerCase();
    if (!query) return [...options.knownKeys];
    return options.knownKeys.filter((key) => key.toLowerCase().startsWith(query));
  }

  /** Persist-then-remember; failed writes leave the draft untouched. */
  function apply(next: PermissionConfig): boolean {
    const written = options.persist(next, layer);
    if (!written.ok) {
      options.onError?.(written.error);
      return false;
    }
    drafts[layer] = next;
    return true;
  }

  function commitNewRule(key: string, pattern: string, action: PermissionAction): void {
    if (!apply(addRule(drafts[layer], key, pattern, action))) return;
    // Select the just-added rule (last rule row of that key).
    const picks = selectable(rows());
    for (let i = picks.length - 1; i >= 0; i--) {
      const row = picks[i]!;
      if (row.kind === "rule" && row.tool === key && row.pattern === pattern) {
        selected = i;
        break;
      }
    }
  }

  function handleActivate(): void {
    const current = selectable(rows())[selected];
    if (!current) return;
    if (current.kind === "layer") {
      if (tspActive) return;
      layer = LAYER_CYCLE[(LAYER_CYCLE.indexOf(layer) + 1) % LAYER_CYCLE.length]!;
      clampSelected();
      return;
    }
    apply(cycleRuleAction(drafts[layer], current.tool, current.index));
  }

  function handleDelete(): void {
    const current = selectable(rows())[selected];
    if (!current) return;
    if (current.kind === "rule") {
      apply(removeRule(drafts[layer], current.tool, current.index));
      clampSelected();
      return;
    }
  }

  function setBuffer(next: string, nextCursor = next.length): void {
    if (!input) return;
    wizardCursor = Math.max(0, Math.min(next.length, nextCursor));
    if (input.step === "key") {
      input = { step: "key", buffer: next, picked: next === input.buffer ? input.picked : 0 };
    } else if (input.step === "pattern") {
      input = { step: "pattern", key: input.key, buffer: next };
    }
  }

  function advanceWizard(): void {
    if (!input) return;
    const wizard = input;
    if (wizard.step === "key") {
      const picks = keyCandidates(wizard.buffer);
      const chosen = (
        picks.length > 0 ? (picks[wizard.picked] ?? picks[0]!) : wizard.buffer
      ).trim();
      if (!chosen) return;
      if (RESERVED_RULE_KEYS.has(chosen)) {
        options.onError?.(`${chosen} is a reserved key, not a rule target`);
        return;
      }
      input = { step: "pattern", key: chosen, buffer: "*" };
      wizardCursor = 1;
      requestRender();
      return;
    }
    if (wizard.step === "pattern") {
      const pattern = wizard.buffer.trim();
      if (!pattern) return;
      input = { step: "action", key: wizard.key, pattern, action: "ask" };
      requestRender();
      return;
    }
    input = null;
    commitNewRule(wizard.key, wizard.pattern, wizard.action);
    requestRender();
  }

  function stepWizardBack(): void {
    if (!input) return;
    const wizard = input;
    input =
      wizard.step === "key"
        ? null
        : wizard.step === "pattern"
          ? { step: "key", buffer: wizard.key, picked: 0 }
          : { step: "pattern", key: wizard.key, buffer: wizard.pattern };
    wizardCursor = input ? input.buffer.length : 0;
    requestRender();
  }

  function countRules(config: PermissionConfig): number {
    let total = 0;
    for (const entry of config.entries) total += entry.rules.length;
    return total;
  }

  function ruleRowId(tool: string, index: number): string {
    return `${tool}\u0000${index}`;
  }

  function parseRuleRowId(rowId: string): { tool: string; index: number } | undefined {
    const sep = rowId.lastIndexOf("\u0000");
    if (sep < 0) return undefined;
    const tool = rowId.slice(0, sep);
    const index = Number.parseInt(rowId.slice(sep + 1), 10);
    if (!Number.isInteger(index) || index < 0) return undefined;
    return { tool, index };
  }

  function actionBadgeTone(action: PermissionAction): "success" | "warning" | "error" {
    return action === "allow" ? "success" : action === "ask" ? "warning" : "error";
  }

  function renderTsp(context: { readonly cols: number; readonly rows: number }): TspNode {
    tspActive = true;
    clampSelected();
    const isNarrow = context.cols < 84;
    const layerLabel = layer === "global" ? "Global" : layer === "project" ? "Project" : "Session";
    const totalRules = countRules(drafts[layer]);

    if (input) {
      const wizard = input;
      const stepNum = wizard.step === "key" ? 1 : wizard.step === "pattern" ? 2 : 3;
      const bodyNodes: TspNode[] = [];
      if (wizard.step === "pattern" || wizard.step === "action") {
        bodyNodes.push({
          id: `${TSP_OV_ID}.wiz.kv`,
          k: "kv",
          p: {
            role: "mpi.dlg.kv",
            items: [
              { k: "Layer", v: layerLabel },
              { k: "Tool / Key", v: [{ t: wizard.key, s: "code" }] },
              ...(wizard.step === "action"
                ? [{ k: "Pattern", v: [{ t: wizard.pattern, s: "code" }] }]
                : []),
            ],
          },
        });
      }

      if (wizard.step === "key") {
        const picks = keyCandidates(wizard.buffer);
        const pickedIdx =
          picks.length > 0 ? Math.max(0, Math.min(wizard.picked, picks.length - 1)) : 0;
        bodyNodes.push({
          id: `${TSP_OV_ID}.wiz.label`,
          k: "text",
          p: { role: "mpi.dlg.prompt", text: "Choose a tool or guard key" },
        });
        bodyNodes.push({
          id: TSP_WIZ_INPUT_ID,
          k: "input",
          p: {
            variant: "field",
            icon: "search",
            clear: true,
            mono: true,
            text: wizard.buffer,
            cursor: Math.max(0, Math.min(wizardCursor, wizard.buffer.length)),
            placeholder: "Type or pick a tool name (e.g. bash, edit, external_directory, *)",
            aria: "Rule tool or key",
          },
        });
        if (picks.length > 0) {
          bodyNodes.push({
            id: TSP_WIZ_KEYS_ID,
            k: "list",
            p: {
              selected: `${TSP_WIZ_KEY_PREFIX}${pickedIdx}`,
              ...(wizard.buffer.trim() ? { filter: wizard.buffer.trim() } : {}),
              max: { lines: 6 },
            },
            c: picks.map((keyName, idx) => ({
              id: `${TSP_WIZ_KEY_PREFIX}${idx}`,
              k: "item",
              p: {
                icon: keyName === "*" ? "sliders" : "shield",
                label: keyName,
              },
            })),
          });
        } else {
          bodyNodes.push({
            id: `${TSP_OV_ID}.wiz.custom-key`,
            k: "text",
            p: {
              role: "mpi.dlg.sub",
              text: `No known key matches — Next uses "${wizard.buffer.trim()}" as typed.`,
            },
          });
        }
      } else if (wizard.step === "pattern") {
        bodyNodes.push({
          id: `${TSP_OV_ID}.wiz.label`,
          k: "text",
          p: { role: "mpi.dlg.prompt", text: `Pattern for ${wizard.key}` },
        });
        bodyNodes.push({
          id: TSP_WIZ_INPUT_ID,
          k: "input",
          p: {
            variant: "field",
            clear: true,
            mono: true,
            text: wizard.buffer,
            cursor: Math.max(0, Math.min(wizardCursor, wizard.buffer.length)),
            placeholder: "*",
            aria: `Pattern for ${wizard.key}`,
          },
        });
        bodyNodes.push({
          id: `${TSP_OV_ID}.wiz.ex`,
          k: "text",
          p: { role: "mpi.dlg.sub", text: patternExample(wizard.key) },
        });
      } else {
        const descriptions: Record<PermissionAction, string> = {
          allow: "Allow matching tool calls automatically without prompting.",
          ask: "Pause and ask for interactive confirmation before executing.",
          deny: "Block matching tool calls unconditionally.",
        };
        bodyNodes.push({
          id: `${TSP_OV_ID}.wiz.label`,
          k: "text",
          p: {
            role: "mpi.dlg.prompt",
            text: `Action for ${wizard.key}[${wizard.pattern}]`,
          },
        });
        bodyNodes.push({
          id: `${TSP_OV_ID}.wiz.actions`,
          k: "col",
          p: { role: "mpi.dlg.options", gap: "xs" },
          c: ACTION_ORDER.map((action) => ({
            id: `${TSP_WIZ_ACT_PREFIX}${action}`,
            k: "col",
            p: {
              role: "mpi.dlg.option",
              ...(action === wizard.action ? { mark: "selected" } : {}),
              gap: "xs",
              actions: { click: `wiz-action:${action}` },
            },
            c: [
              {
                id: `${TSP_WIZ_ACT_PREFIX}${action}.head`,
                k: "row",
                p: { gap: "sm", align: "center" },
                c: [
                  {
                    id: `${TSP_WIZ_ACT_PREFIX}${action}.badge`,
                    k: "badge",
                    p: { text: action, tone: actionBadgeTone(action) },
                  },
                  {
                    id: `${TSP_WIZ_ACT_PREFIX}${action}.label`,
                    k: "text",
                    p: {
                      role: "mpi.dlg.option.label",
                      text:
                        action === "allow"
                          ? "Allow"
                          : action === "ask"
                            ? "Ask for approval"
                            : "Deny",
                    },
                  },
                ],
              },
              {
                id: `${TSP_WIZ_ACT_PREFIX}${action}.desc`,
                k: "text",
                p: { role: "mpi.dlg.option.desc", text: descriptions[action] },
              },
            ],
          })),
        });
      }

      return {
        id: TSP_OV_ID,
        k: "overlay",
        p: {
          anchor: "center",
          size: isNarrow ? "full" : "md",
          modal: true,
          role: "mpi.dlg.sheet",
          ...(isNarrow ? { mark: "narrow" } : {}),
          icon: "plus",
          head: "New Permission Rule",
          meta: `${layerLabel} · Step ${stepNum} of 3`,
          end: TSP_CLOSE_ID,
          foot: TSP_FOOT_ID,
          actions: { outside: "wiz-cancel" },
        },
        c: [
          {
            id: TSP_CLOSE_ID,
            k: "button",
            p: {
              icon: "x",
              variant: "quiet",
              size: "sm",
              aria: "Cancel new rule",
              actions: { click: "wiz-cancel" },
            },
          },
          ...bodyNodes,
          {
            id: TSP_FOOT_ID,
            k: "row",
            p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
            c: [
              {
                id: `${TSP_OV_ID}.wiz.back`,
                k: "button",
                p: {
                  text: stepNum > 1 ? "Back" : "Cancel",
                  variant: "quiet",
                  keys: ["esc"],
                  actions: { click: "wiz-back" },
                },
              },
              { id: `${TSP_OV_ID}.wiz-sp`, k: "spacer", p: { size: "xs", grow: 1 } },
              {
                id: `${TSP_OV_ID}.wiz.next`,
                k: "button",
                p: {
                  text: wizard.step === "action" ? "Add Rule" : "Next",
                  icon: wizard.step === "action" ? "check" : undefined,
                  variant: "primary",
                  keys: ["enter"],
                  actions: { click: "wiz-next" },
                },
              },
            ],
          },
        ],
      };
    }

    const list = rows();
    const picks = selectable(list);
    if (picks[selected]?.kind !== "rule" && picks.length > 1) {
      selected = 1;
    }
    const currentPick = picks[selected];
    const selectedRuleId =
      currentPick?.kind === "rule" ? ruleRowId(currentPick.tool, currentPick.index) : undefined;
    const ruleRows = list.filter((row): row is Extract<PermissionRow, { kind: "rule" }> => {
      return row.kind === "rule";
    });

    const bodyNodes: TspNode[] = [
      {
        id: TSP_LAYERS_ID,
        k: "tabs",
        p: {
          variant: "segmented",
          active: layer,
          items: [
            {
              id: "global",
              label: "Global",
              badge: String(countRules(drafts.global)),
            },
            {
              id: "project",
              label: "Project",
              badge: String(countRules(drafts.project)),
              ...(!options.trusted ? { tone: "warning" } : {}),
            },
            {
              id: "session",
              label: "Session",
              badge: String(countRules(drafts.session)),
            },
          ],
        },
      },
    ];

    if (layer === "project" && !options.trusted) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.untrusted`,
        k: "card",
        p: {
          tone: "warning",
          icon: "shield-alert",
          head: "Project is not trusted — project rules are ignored",
        },
        c: [
          {
            id: `${TSP_OV_ID}.untrusted.path`,
            k: "text",
            p: { spans: [{ t: options.paths.project, s: "path" }], truncate: "middle" },
          },
        ],
      });
    } else {
      const location =
        layer === "global"
          ? options.paths.global
          : layer === "project"
            ? options.paths.project
            : "Session rules (in-memory only — cleared on restart)";
      bodyNodes.push({
        id: `${TSP_OV_ID}.loc`,
        k: "row",
        p: { gap: "xs", align: "center" },
        c: [
          {
            id: `${TSP_OV_ID}.loc.ic`,
            k: "icon",
            p: { name: layer === "session" ? "lock" : "folder", tone: "muted" },
          },
          {
            id: `${TSP_OV_ID}.loc.t`,
            k: "text",
            p: {
              spans: [{ t: location, s: layer === "session" ? "muted" : "path" }],
              truncate: "middle",
              grow: 1,
              min: { w: "0ch" },
            },
          },
        ],
      });
    }

    if (ruleRows.length === 0) {
      bodyNodes.push({
        id: `${TSP_OV_ID}.empty`,
        k: "empty",
        p: {
          icon: "shield",
          title: `No rules in ${layerLabel} layer`,
          text: "Add rules to automatically allow, ask before running, or deny matching tool calls.",
        },
        c: [
          {
            id: `${TSP_OV_ID}.empty.add`,
            k: "button",
            p: {
              text: "New Rule",
              icon: "plus",
              variant: "primary",
              keys: ["n"],
              disabled: layer === "project" && !options.trusted,
              actions: { click: "new-rule" },
            },
          },
        ],
      });
    } else {
      bodyNodes.push({
        id: TSP_TABLE_ID,
        k: "table",
        p: {
          selectable: true,
          ...(selectedRuleId ? { selected: selectedRuleId } : {}),
          cols: [
            { id: "tool", head: "Tool / Guard", mono: true, priority: 4 },
            {
              id: "pattern",
              head: "Pattern",
              grow: 1,
              mono: true,
              truncate: "middle",
              priority: 5,
            },
            { id: "action", head: "Action", priority: 5 },
            { id: "cycle", align: "end", priority: 2 },
            { id: "del", align: "end", priority: 1 },
          ],
          rows: ruleRows.map((rule) => ({
            id: ruleRowId(rule.tool, rule.index),
            cells: {
              tool: rule.tool,
              pattern: rule.pattern,
              action: { badge: { text: rule.action, tone: actionBadgeTone(rule.action) } },
              cycle: {
                button: {
                  text: "Cycle",
                  act: "row-cycle",
                  variant: "quiet",
                  disabled: layer === "project" && !options.trusted,
                },
              },
              del: {
                button: {
                  icon: "trash",
                  act: "row-delete",
                  variant: "quiet",
                  disabled: layer === "project" && !options.trusted,
                },
              },
            },
          })),
        },
      });
    }

    const canEditLayer = layer !== "project" || options.trusted;
    const hasSelectedRule = currentPick?.kind === "rule";
    return {
      id: TSP_OV_ID,
      k: "overlay",
      p: {
        anchor: "center",
        size: isNarrow ? "full" : "lg",
        modal: true,
        role: "mpi.dlg.sheet",
        ...(isNarrow ? { mark: "narrow" } : {}),
        icon: "shield",
        head: "Permissions",
        meta: `${layerLabel} · ${totalRules} ${totalRules === 1 ? "rule" : "rules"}`,
        end: TSP_HEAD_END_ID,
        foot: TSP_FOOT_ID,
        actions: { outside: "close" },
      },
      c: [
        {
          id: TSP_HEAD_END_ID,
          k: "row",
          p: { gap: "xs", align: "center" },
          c: [
            {
              id: `${TSP_OV_ID}.head.new`,
              k: "button",
              p: {
                text: "New Rule",
                icon: "plus",
                size: "sm",
                variant: "primary",
                keys: ["n"],
                disabled: !canEditLayer,
                actions: { click: "new-rule" },
              },
            },
            {
              id: TSP_CLOSE_ID,
              k: "button",
              p: {
                icon: "x",
                variant: "quiet",
                size: "sm",
                aria: "Close permissions",
                title: "Close (Esc)",
                actions: { click: "close" },
              },
            },
          ],
        },
        ...bodyNodes,
        {
          id: TSP_FOOT_ID,
          k: "row",
          p: { role: "mpi.dlg.foot", gap: "sm", align: "center" },
          c: [
            ...(!isNarrow
              ? [
                  {
                    id: `${TSP_OV_ID}.hint`,
                    k: "text",
                    p: {
                      role: "mpi.dlg.sub",
                      text: "↑↓ rules · ←→/Tab layer · Enter/Space cycle · n new · d delete · Esc close",
                      truncate: "end",
                      grow: 1,
                      min: { w: "0ch" },
                    },
                  } satisfies TspNode,
                ]
              : [{ id: `${TSP_OV_ID}.foot-sp`, k: "spacer", p: { size: "xs", grow: 1 } }]),
            ...(hasSelectedRule
              ? [
                  {
                    id: `${TSP_OV_ID}.cycle`,
                    k: "button",
                    p: {
                      text: "Cycle",
                      variant: "default",
                      keys: ["enter"],
                      disabled: !canEditLayer,
                      actions: { click: "cycle" },
                    },
                  } satisfies TspNode,
                  {
                    id: `${TSP_OV_ID}.del`,
                    k: "button",
                    p: {
                      text: "Delete",
                      icon: "trash",
                      variant: "danger",
                      keys: ["d"],
                      disabled: !canEditLayer,
                      actions: { click: "delete" },
                    },
                  } satisfies TspNode,
                ]
              : []),
            {
              id: `${TSP_OV_ID}.done`,
              k: "button",
              p: { text: "Close", variant: "quiet", keys: ["esc"], actions: { click: "close" } },
            },
          ],
        },
      ],
    };
  }

  function handleTspEvent(event: TspEvent): boolean {
    const id = typeof event.id === "string" ? event.id : "";
    const canEditLayer = layer !== "project" || options.trusted;

    if (id === TSP_LAYERS_ID && event.ev === "select" && typeof event.item === "string") {
      if (event.item === "global" || event.item === "project" || event.item === "session") {
        layer = event.item;
        const nextPicks = selectable(rows());
        selected = nextPicks.length > 1 ? 1 : 0;
        clampSelected();
        requestRender();
        return true;
      }
      return false;
    }

    if (id === TSP_WIZ_INPUT_ID && input && input.step !== "action") {
      if (event.ev === "edit") {
        const cur = input.buffer;
        const from = Math.max(0, Math.min(cur.length, event.from ?? 0));
        const to = Math.max(from, Math.min(cur.length, event.to ?? from));
        const inserted = typeof event.text === "string" ? event.text : "";
        const next = cur.slice(0, from) + inserted + cur.slice(to);
        const nextCursor =
          typeof event.cursor === "number"
            ? Math.max(0, Math.min(next.length, event.cursor))
            : from + inserted.length;
        setBuffer(next, nextCursor);
        requestRender();
        return true;
      }
      if (event.ev === "action" && event.act === "clear") {
        setBuffer("");
        wizardCursor = 0;
        requestRender();
        return true;
      }
      if (event.ev === "submit") {
        advanceWizard();
        return true;
      }
      return false;
    }

    if (
      id === TSP_WIZ_KEYS_ID &&
      input?.step === "key" &&
      (event.ev === "select" || event.ev === "activate") &&
      typeof event.item === "string" &&
      event.item.startsWith(TSP_WIZ_KEY_PREFIX)
    ) {
      const idx = Number.parseInt(event.item.slice(TSP_WIZ_KEY_PREFIX.length), 10);
      const picks = keyCandidates(input.buffer);
      if (!Number.isInteger(idx) || idx < 0 || idx >= picks.length) return false;
      input = { ...input, picked: idx };
      if (event.ev === "activate") {
        advanceWizard();
      } else {
        requestRender();
      }
      return true;
    }

    if (id === TSP_TABLE_ID && typeof event.item === "string") {
      const parsed = parseRuleRowId(event.item);
      if (!parsed) return false;
      const picks = selectable(rows());
      const pickIndex = picks.findIndex(
        (row) => row.kind === "rule" && row.tool === parsed.tool && row.index === parsed.index,
      );
      if (pickIndex < 0) return false;

      if (event.ev === "select") {
        selected = pickIndex;
        requestRender();
        return true;
      }
      if (event.ev === "activate" || (event.ev === "action" && event.act === "row-cycle")) {
        selected = pickIndex;
        if (canEditLayer) {
          apply(cycleRuleAction(drafts[layer], parsed.tool, parsed.index));
        }
        requestRender();
        return true;
      }
      if (event.ev === "action" && event.act === "row-delete") {
        selected = pickIndex;
        if (canEditLayer) {
          apply(removeRule(drafts[layer], parsed.tool, parsed.index));
          clampSelected();
        }
        requestRender();
        return true;
      }
      return false;
    }

    if (event.ev === "action" && typeof event.act === "string") {
      if (event.act.startsWith("wiz-action:") && input?.step === "action") {
        const chosen = event.act.slice("wiz-action:".length) as PermissionAction;
        if (ACTION_ORDER.includes(chosen)) {
          input = { ...input, action: chosen };
          requestRender();
          return true;
        }
      }
      switch (event.act) {
        case "new-rule": {
          if (!canEditLayer) return true;
          input = { step: "key", buffer: "", picked: 0 };
          wizardCursor = 0;
          requestRender();
          return true;
        }
        case "wiz-back": {
          stepWizardBack();
          return true;
        }
        case "wiz-cancel": {
          input = null;
          requestRender();
          return true;
        }
        case "wiz-next": {
          advanceWizard();
          return true;
        }
        case "cycle": {
          if (!canEditLayer) return true;
          const current = selectable(rows())[selected];
          if (current?.kind === "rule") {
            apply(cycleRuleAction(drafts[layer], current.tool, current.index));
            requestRender();
          }
          return true;
        }
        case "delete": {
          if (!canEditLayer) return true;
          handleDelete();
          requestRender();
          return true;
        }
        case "close": {
          done();
          return true;
        }
      }
    }

    return false;
  }

  function handleWizardInput(data: string): void {
    const wizard = input!;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      stepWizardBack();
      return;
    }
    if (wizard.step === "action") {
      if (matchesKey(data, Key.enter)) {
        advanceWizard();
        return;
      }
      if (
        data === " " ||
        matchesKey(data, Key.space) ||
        matchesKey(data, Key.left) ||
        matchesKey(data, Key.right) ||
        matchesKey(data, Key.up) ||
        matchesKey(data, Key.down)
      ) {
        const delta = matchesKey(data, Key.left) || matchesKey(data, Key.up) ? -1 : 1;
        input = { ...wizard, action: shiftAction(wizard.action, delta) };
        requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      advanceWizard();
      return;
    }
    if (wizard.step === "key" && (matchesKey(data, Key.up) || matchesKey(data, Key.down))) {
      const count = keyCandidates(wizard.buffer).length;
      if (count > 0) {
        const delta = matchesKey(data, Key.up) ? -1 : 1;
        input = { ...wizard, picked: (wizard.picked + delta + count) % count };
        requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.left)) {
      wizardCursor = Math.max(0, wizardCursor - 1);
      requestRender();
      return;
    }
    if (matchesKey(data, Key.right)) {
      wizardCursor = Math.min(wizard.buffer.length, wizardCursor + 1);
      requestRender();
      return;
    }
    if (matchesKey(data, Key.home)) {
      wizardCursor = 0;
      requestRender();
      return;
    }
    if (matchesKey(data, Key.end)) {
      wizardCursor = wizard.buffer.length;
      requestRender();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      const cursor = Math.max(0, Math.min(wizard.buffer.length, wizardCursor));
      if (cursor > 0) {
        const before = [...wizard.buffer.slice(0, cursor)];
        const removed = before.pop() ?? "";
        const next = before.join("") + wizard.buffer.slice(cursor);
        setBuffer(next, cursor - removed.length);
        requestRender();
      }
      return;
    }
    if (data.length > 0 && data.charCodeAt(0) >= 0x20 && data !== "\x7f") {
      const cursor = Math.max(0, Math.min(wizard.buffer.length, wizardCursor));
      const next = wizard.buffer.slice(0, cursor) + data + wizard.buffer.slice(cursor);
      setBuffer(next, cursor + data.length);
      requestRender();
    }
  }

  function handleInput(data: string): void {
    if (input) {
      handleWizardInput(data);
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      done();
      return;
    }
    if (tspActive && (matchesKey(data, Key.left) || matchesKey(data, Key.shift("tab")))) {
      switchLayer(-1);
      requestRender();
      return;
    }
    if (tspActive && (matchesKey(data, Key.right) || matchesKey(data, Key.tab))) {
      switchLayer(1);
      requestRender();
      return;
    }
    if (matchesKey(data, Key.enter) || data === " " || matchesKey(data, Key.space)) {
      handleActivate();
      requestRender();
      return;
    }
    if (matchesKey(data, Key.up)) {
      clampSelected();
      const minIndex = tspActive && selectable(rows()).length > 1 ? 1 : 0;
      selected = Math.max(minIndex, selected - 1);
      requestRender();
      return;
    }
    if (matchesKey(data, Key.down)) {
      clampSelected();
      selected = Math.min(selectable(rows()).length - 1, selected + 1);
      requestRender();
      return;
    }
    if (data === "n" || matchesKey(data, "n")) {
      input = { step: "key", buffer: "", picked: 0 };
      wizardCursor = 0;
      requestRender();
      return;
    }
    if (data === "d" || matchesKey(data, "d")) {
      handleDelete();
      requestRender();
      return;
    }
  }

  /** Wizard footer block: prompt line, then candidates or example, then hint. */
  function wizardLines(inner: number): string[] {
    const wizard = input!;
    const clip = (text: string) => truncateToWidth(text, inner, "…");
    const dim = (text: string) => theme.fg("dim", text);
    const lines: string[] = [];
    if (wizard.step === "key") {
      lines.push(clip(`  ${theme.bold("new rule 1/3 · key:")} ${wizard.buffer}▌`));
      const picks = keyCandidates(wizard.buffer);
      if (picks.length === 0) {
        lines.push(
          clip(dim(`  no known key matches — enter uses "${wizard.buffer.trim()}" as typed`)),
        );
      } else {
        const start = Math.max(
          0,
          Math.min(
            wizard.picked - Math.floor(KEY_CANDIDATE_ROWS / 2),
            picks.length - KEY_CANDIDATE_ROWS,
          ),
        );
        for (let i = start; i < Math.min(start + KEY_CANDIDATE_ROWS, picks.length); i++) {
          const marker = i === wizard.picked ? theme.fg("accent", "› ") : "  ";
          const name = i === wizard.picked ? theme.fg("accent", picks[i]!) : dim(picks[i]!);
          lines.push(clip(`  ${marker}${name}`));
        }
        if (picks.length > start + KEY_CANDIDATE_ROWS) {
          lines.push(clip(dim(`    … ${picks.length - start - KEY_CANDIDATE_ROWS} more`)));
        }
      }
      lines.push(clip(dim("  ↑↓ pick  type to filter  ⏎ next  esc cancel")));
      return lines;
    }
    if (wizard.step === "pattern") {
      lines.push(
        clip(`  ${theme.bold(`new rule 2/3 · pattern for ${wizard.key}:`)} ${wizard.buffer}▌`),
      );
      lines.push(clip(dim(`  ${patternExample(wizard.key)}`)));
      lines.push(clip(dim("  ⏎ next  esc back")));
      return lines;
    }
    const choices = ACTION_ORDER.map((action) =>
      action === wizard.action ? theme.fg("accent", `[${action}]`) : dim(` ${action} `),
    ).join(" ");
    lines.push(
      clip(
        `  ${theme.bold(`new rule 3/3 · action for ${wizard.key}[${wizard.pattern}]:`)} ${choices}`,
      ),
    );
    lines.push(clip(dim("  space/←→ choose  ⏎ add rule  esc back")));
    return lines;
  }

  return {
    invalidate() {},
    handleInput,
    renderTsp,
    handleTspEvent,
    getTspFocusId(): string | null {
      if (input && input.step !== "action") return TSP_WIZ_INPUT_ID;
      return null;
    },
    render(width: number) {
      tspActive = false;
      clampSelected();
      const list = rows();
      const bodyBudget = Math.max(6, options.getMaxVisible?.() ?? 12);
      const inner = Math.max(1, width - 2);
      const clip = (text: string) => truncateToWidth(text, inner, "…");
      const dim = (text: string) => theme.fg("dim", text);

      const location =
        layer === "global"
          ? options.paths.global
          : layer === "project"
            ? `${options.paths.project}${options.trusted ? "" : " (untrusted — ignored)"}`
            : "session (in-memory)";
      const pathLine = clip(dim(`  ${location}`));
      const footer = input
        ? ["", ...wizardLines(inner)]
        : ["", clip(dim("  ↑↓ select  ⏎ cycle allow/ask/deny  n new  d delete  esc"))];
      const chrome = [pathLine, ""];
      const listBudget = Math.max(1, bodyBudget - chrome.length - footer.length);

      const painted = list.map((row, index) =>
        paintRow(row, index === indexOfSelectable(list, selected), theme, inner, layer),
      );
      if (list.length === 1) painted.push(dim("  No rules — press n to add"));
      const windowed = windowLines(painted, indexOfSelectable(list, selected), listBudget, dim);
      const body = fitBody([...chrome, ...windowed], footer, bodyBudget, pathLine);
      return renderPanel(body, width, " Permission ", theme);
    },
  };
}

function paintRow(
  row: PermissionRow,
  selected: boolean,
  theme: ThemeLike,
  innerWidth: number,
  layer: PermissionLayer,
): string {
  if (row.kind === "header") {
    const left = ` ${truncateToWidth(row.tool, Math.max(1, innerWidth - 3), "…")} `;
    const fill = Math.max(0, innerWidth - visibleWidth(left));
    return theme.fg("dim", `${left}${"─".repeat(fill)}`);
  }
  const markerWidth = 2;
  const gap = 2;
  const labelCol = Math.max(12, Math.min(48, Math.floor((innerWidth - markerWidth - gap) * 0.7)));
  const valueCol = Math.max(6, innerWidth - markerWidth - gap - labelCol);
  const marker = selected ? theme.fg("accent", "› ") : "  ";
  const label = row.kind === "layer" ? "Layer" : row.pattern;
  const valuePlain =
    row.kind === "layer"
      ? layer === "global"
        ? "Global"
        : layer === "project"
          ? "Project"
          : "Session"
      : row.action;
  const labelText = truncateToWidth(label, labelCol, "…");
  const valueText = truncateToWidth(valuePlain, valueCol, "…");
  const valueColored =
    row.kind === "layer"
      ? theme.fg("accent", valueText)
      : row.action === "deny"
        ? theme.fg("error", valueText)
        : row.action === "ask"
          ? theme.fg("warning", valueText)
          : theme.fg("dim", valueText);
  const labelPadded = labelText + " ".repeat(Math.max(0, labelCol - visibleWidth(labelText)));
  const line = `${marker}${labelPadded}${" ".repeat(gap)}${valueColored}`;
  if (selected && theme.bg) return theme.bg("selectedBg", padVisible(line, innerWidth));
  return line;
}

function indexOfSelectable(list: readonly PermissionRow[], selectableIndex: number): number {
  let seen = 0;
  for (let i = 0; i < list.length; i++) {
    const kind = list[i]!.kind;
    if (kind === "header") continue;
    if (seen === selectableIndex) return i;
    seen++;
  }
  return 0;
}

function windowLines(
  lines: string[],
  selectedAbs: number,
  budget: number,
  dim: (s: string) => string,
): string[] {
  if (lines.length === 0) return [dim("  No rules")];
  if (lines.length <= budget) return lines;
  let itemBudget = Math.max(1, budget);
  if (itemBudget >= 2) itemBudget -= 1;
  if (itemBudget >= 2 && lines.length > itemBudget + 1) itemBudget -= 1;
  let start = Math.max(
    0,
    Math.min(selectedAbs - Math.floor(itemBudget / 2), lines.length - itemBudget),
  );
  let end = Math.min(start + itemBudget, lines.length);
  if (selectedAbs < start) {
    start = selectedAbs;
    end = Math.min(start + itemBudget, lines.length);
  }
  if (selectedAbs >= end) {
    end = selectedAbs + 1;
    start = Math.max(0, end - itemBudget);
  }
  const out: string[] = [];
  if (start > 0) out.push(dim(`  ... (${start} more above)`));
  out.push(...lines.slice(start, end));
  if (end < lines.length) out.push(dim(`  ... (${lines.length - end} more below)`));
  return out;
}

function fitBody(lines: string[], footer: string[], budget: number, pathLine: string): string[] {
  const body = [...lines];
  while (body.length + footer.length > budget) {
    const blank = body.indexOf("");
    if (blank >= 0) {
      body.splice(blank, 1);
      continue;
    }
    const pathIdx = body.indexOf(pathLine);
    if (pathIdx >= 0) {
      body.splice(pathIdx, 1);
      continue;
    }
    const more = body.findIndex(
      (line) => line.includes("more above") || line.includes("more below"),
    );
    if (more >= 0) {
      body.splice(more, 1);
      continue;
    }
    const dropAt = body.findIndex((line) => !line.includes("›") && !line.includes("─"));
    if (dropAt >= 0) {
      body.splice(dropAt, 1);
      continue;
    }
    break;
  }
  body.push(...footer);
  return body;
}

function padVisible(text: string, width: number): string {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function paintLine(theme: ThemeLike, text: string): string {
  return theme.bg ? theme.bg("customMessageBg", text) : text;
}

function renderPanel(body: string[], width: number, title: string, theme: ThemeLike): string[] {
  const inner = Math.max(0, width - 2);
  const heading = visibleWidth(title) <= inner ? title : truncateToWidth(title, inner, "…");
  const fill = "─".repeat(Math.max(0, inner - visibleWidth(heading)));
  const edge = (text: string) => theme.fg("accent", text);
  return [
    paintLine(theme, `${edge("┌")}${edge(padVisible(`${heading}${fill}`, inner))}${edge("┐")}`),
    ...body.map((line) => paintLine(theme, `${edge("│")}${padVisible(line, inner)}${edge("│")}`)),
    paintLine(theme, `${edge("└")}${edge("─".repeat(inner))}${edge("┘")}`),
  ];
}
