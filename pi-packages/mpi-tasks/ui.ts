import { stripVTControlCharacters } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Input } from "@earendil-works/pi-tui";
import { type Choice, type PanelState, TaskPanel } from "./panel.js";
import type { Task, TaskActions } from "./types.js";
import { displayTasks, plain } from "./widget.js";

export { createWidget } from "./widget.js";

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function openTasks(
  { ui }: ExtensionCommandContext,
  actions: TaskActions,
): Promise<void> {
  const state: PanelState = { search: new Input() };
  while (true) {
    let tasks: Task[];
    try {
      tasks = displayTasks(actions.list());
    } catch (error) {
      ui.notify(message(error), "error");
      return;
    }
    const choice = await ui.custom<Choice>(
      (tui, theme, _keys, done) => new TaskPanel(tui, theme, tasks, state, done),
    );
    if (!choice || choice.action === "close") return;
    state.error = undefined;
    try {
      if (choice.action === "delete") {
        const { id, subject } = choice.task;
        if (await ui.confirm(`Delete task #${plain(id)}?`, plain(subject)))
          actions.apply({ action: "remove", id });
      } else if (choice.action === "complete") {
        actions.apply({ action: "update", id: choice.task.id, status: "completed" });
      } else {
        const task = choice.action === "edit" ? choice.task : undefined;
        const title = task ? `Edit task #${plain(task.id)}` : "New task";
        const descriptionText = stripVTControlCharacters(task?.description ?? "").replace(
          /[^\P{Cc}\n\r\t]/gu,
          "",
        );
        const draft = await ui.editor(
          `${title} · Title first, then description`,
          task ? `${plain(task.subject)}\n${descriptionText}` : "",
        );
        if (draft === undefined) continue;
        const [first, ...details] = draft.split(/\r?\n/);
        const subject = first?.trim();
        if (!subject) {
          state.error = "Enter a title on the first line.";
          continue;
        }
        const description = details.join("\n").trim();
        if (task) actions.apply({ action: "update", id: task.id, subject, description });
        else {
          const updated = actions.apply({ action: "add", subject, description });
          state.search.setValue("");
          state.id = updated.at(-1)?.id;
        }
      }
    } catch (error) {
      state.error = message(error);
    }
  }
}
