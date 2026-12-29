import type {
  BashToolCallEvent,
  ExtensionAPI,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type { Program, SimpleCommand, Statement, Word } from "../../../vendor/dependencies.js";
import { parse } from "../../../vendor/dependencies.js";

import { t } from "../i18n/index.js";

const BACKGROUND_KEYWORDS = new Set(["nohup", "disown", "setsid"]);

function getCommandName(word: Word): string | undefined {
  const firstPart = word.parts?.[0];
  if (firstPart?.type === "Literal") {
    return firstPart.value;
  }
  return undefined;
}

function isBackgroundSimpleCommand(cmd: SimpleCommand): boolean {
  const firstName = cmd.words?.[0] ? getCommandName(cmd.words[0]) : undefined;
  return firstName !== undefined && BACKGROUND_KEYWORDS.has(firstName);
}

function isStatement(node: object): node is Statement {
  return "type" in node && node.type === "Statement";
}

function containsBackgroundCommand(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsBackgroundCommand);

  if (isStatement(node)) {
    if (node.background) return true;
    if (node.command.type === "SimpleCommand" && isBackgroundSimpleCommand(node.command))
      return true;
  }

  // Statements can occur inside word expansions as well as compound commands.
  return Object.values(node).some(containsBackgroundCommand);
}

/** Only a trailing ampersand is checked if @aliou/sh cannot parse the command. */
export function isBackgroundCommand(command: string): boolean {
  let program: Program;

  try {
    const result = parse(command);
    program = result.ast;
  } catch {
    return /\s*&\s*$/.test(command);
  }

  return containsBackgroundCommand(program);
}

// Read the setting on each call so `/ps config` takes effect without a reload.
export function registerBackgroundBlocker(pi: ExtensionAPI, isEnabled: () => boolean): void {
  pi.on("tool_call", (event) => {
    if (!isEnabled()) return;

    if (event.toolName !== "bash") return;

    const bashEvent = event as BashToolCallEvent;
    const command = bashEvent.input.command;

    if (isBackgroundCommand(command)) {
      return {
        block: true,
        reason: t("process.blocker.background_command"),
      } satisfies ToolCallEventResult;
    }
  });
}
