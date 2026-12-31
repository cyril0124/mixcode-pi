import { unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { loadConfig, upstreamEnabled } from "./config.js";
import { registerReminders } from "./reminders.js";
import { TaskStore, taskPath } from "./store.js";
import { registerTodoTool } from "./tool.js";
import type { Task, TaskActions } from "./types.js";
import { createWidget, openTasks } from "./ui.js";

const commands = [
  ["expand", "Show task details above the editor"],
  ["collapse", "Switch to the one-line task bar"],
  ["config", "Show task settings and storage location"],
  ["help", "Show this help"],
] as const;
const help = [
  "/todo — Manage the task list",
  ...commands.map(([name, description]) => `/todo ${name} — ${description}`),
].join("\n");
const open = (task: Task) => task.status === "pending" || task.status === "in_progress";

function startSession(ctx: ExtensionContext, agentDir: string) {
  const config = loadConfig(ctx.cwd, agentDir);
  const id = ctx.sessionManager.getSessionFile() ? ctx.sessionManager.getSessionId() : undefined;
  const path = taskPath(ctx.cwd, id, agentDir, config.taskScope);
  const store = new TaskStore(path);
  let expanded = false;
  let visible = false;
  let panelOpen = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function hide() {
    if (!panelOpen) expanded = false;
    if (visible) ctx.ui.setWidget("todo", undefined);
    visible = false;
  }

  function render(tasks: Task[]) {
    if (!ctx.hasUI || closed) return;
    clearTimeout(timer);
    if (panelOpen || !tasks.length) return hide();
    if (!tasks.some(open) && config.hideAfterSeconds !== -1) {
      const latest = tasks.reduce((time, task) => Math.max(time, task.updatedAt), 0);
      const remaining = config.hideAfterSeconds * 1000 - Math.max(0, Date.now() - latest);
      if (remaining <= 0) return hide();
      timer = setTimeout(hide, remaining);
      timer.unref();
    }
    visible = true;
    ctx.ui.setWidget(
      "todo",
      (tui, theme) => {
        const widget = createWidget(
          tasks,
          theme,
          expanded,
          () => {
            expanded = !expanded;
            render(tasks);
          },
          () => tui.terminal.rows,
        );
        // Only a single interactive text row joins the host's standard status strip.
        if (!expanded && (ctx.ui as { isTsp?: boolean }).isTsp === true) {
          return {
            render: widget.renderStrip,
            handleMouse: widget.handleMouse,
            invalidate: widget.invalidate,
          };
        }
        return widget;
      },
      { placement: "aboveEditor" },
    );
  }

  function refresh() {
    if (closed) return;
    try {
      render(store.list());
    } catch (error) {
      hide();
      ctx.ui.notify(String(error), "error");
    }
  }

  const actions: TaskActions = {
    list: () => store.list(),
    apply(input, expectedSubject) {
      if (closed) throw new Error("Task session has closed");
      const tasks = store.apply(input, expectedSubject);
      render(tasks);
      return tasks;
    },
  };
  const shared = path && (process.env.PI_TASKS || config.taskScope === "project");
  if (ctx.hasUI) {
    render(store.list());
    if (path && shared) watchFile(path, { persistent: false, interval: 1000 }, refresh);
  }
  return {
    actions,
    config,
    path,
    async showPanel(command: ExtensionCommandContext) {
      if (panelOpen) return;
      panelOpen = true;
      try {
        hide();
        await openTasks(command, actions);
      } finally {
        panelOpen = false;
        refresh();
      }
    },
    setExpanded(value: boolean) {
      expanded = value;
      render(actions.list());
    },
    dispose() {
      closed = true;
      clearTimeout(timer);
      if (ctx.hasUI && path && shared) unwatchFile(path, refresh);
      hide();
    },
  };
}

export default async function mpiTodo(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  if (await upstreamEnabled(agentDir)) return;
  let active: ReturnType<typeof startSession> | undefined;
  function session(ctx: ExtensionContext) {
    active ??= startSession(ctx, agentDir);
    return active;
  }
  function dispose() {
    active?.dispose();
    active = undefined;
  }
  pi.on("session_start", (_event, ctx) => {
    dispose();
    session(ctx);
  });
  pi.on("session_shutdown", dispose);
  pi.on("resources_discover", () => ({ skillPaths: [join(import.meta.dirname, "skills")] }));
  registerTodoTool(pi, (ctx) => session(ctx).actions);
  registerReminders(pi, (ctx) => {
    const { config, actions } = session(ctx);
    return config.reminders ? actions.list().filter(open) : [];
  });
  pi.registerCommand("todo", {
    description: "View and edit the task list",
    ...({ argumentHint: "[expand|collapse|config|help]" } as Record<string, unknown>),
    getArgumentCompletions(prefix) {
      const query = prefix.trimStart();
      if (query.startsWith("-")) {
        const flags = ["-h", "--help"]
          .filter((flag) => flag.startsWith(query) && flag !== query)
          .map((value) => ({ value, label: value, description: "Show this help" }));
        return flags.length ? flags : null;
      }
      if (commands.some(([name]) => name === query)) return null;
      const items = commands
        .filter(([name]) => name.startsWith(query))
        .map(([name, description]) => ({ value: name, label: name, description }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const arg = args.trim();
      const report = (text: string, level: "info" | "warning" | "error" = "info") => {
        if (ctx.hasUI) ctx.ui.notify(text, level);
        else console.log(text);
      };
      if (["help", "--help", "-h"].includes(arg)) return report(help);
      try {
        const current = session(ctx);
        const { config, path, actions } = current;
        if (arg === "config") {
          return report(
            [
              `Storage: ${path ?? "memory"}`,
              `Reminders: ${config.reminders ? "on" : "off"}`,
              `Hide after: ${config.hideAfterSeconds < 0 ? "never" : config.hideAfterSeconds + "s"}`,
              join(agentDir, "tasks-config.json"),
              join(ctx.cwd, ".pi", "tasks-config.json"),
            ].join("\n"),
          );
        }
        if (arg && arg !== "expand" && arg !== "collapse") return report(help, "warning");
        if (!ctx.hasUI || ctx.mode !== "tui")
          return report("The task panel requires an interactive terminal.", "warning");
        if (!arg) return await current.showPanel(ctx);
        if (!actions.list().length) return report("No tasks.");
        current.setExpanded(arg === "expand");
      } catch (error) {
        report(String(error), "error");
      }
    },
  });
}
