export function liveChildren(children: string, readStatus: (pid: string) => string): string[] {
  return (children.match(/\d+/g) ?? []).filter((pid) => {
    try {
      return !/^State:\s+Z\b/m.test(readStatus(pid));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}

const switches = new Set([
  "--offline",
  "--no-extensions",
  "-ne",
  "--no-skills",
  "-ns",
  "--no-mcp",
  "--no-themes",
  "--no-prompt-templates",
  "-np",
  "--no-context-files",
  "-nc",
  "--no-approve",
  "-na",
  "--no-tools",
  "-nt",
  "--no-builtin-tools",
  "-nbt",
  "--verbose",
]);
const options = new Set([
  "--extension",
  "-e",
  "--skill",
  "--prompt-template",
  "--theme",
  "--session-dir",
  "--tools",
  "--provider",
  "--model",
  "--models",
  "--thinking",
  "--exclude-tools",
  "-xt",
  "-t",
]);

export function restartArguments(args: string[], sessionFile?: string): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (switches.has(arg)) result.push(arg);
    else if (arg === "--continue" || arg === "-c" || arg === "--resume" || arg === "-r") continue;
    else if (options.has(arg) || arg === "--session" || arg === "--session-id") {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`Missing value for ${arg}.`);
      if (options.has(arg)) result.push(arg, value);
    } else {
      throw new Error(
        "Restart requires ordinary interactive startup without prompts or special flags.",
      );
    }
  }
  if (sessionFile) result.push("--session", sessionFile);
  return result;
}
