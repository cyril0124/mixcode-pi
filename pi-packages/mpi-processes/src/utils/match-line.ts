export const LINE_MATCH_MODES = ["literal", "regex"] as const;

export type LineMatchMode = (typeof LINE_MATCH_MODES)[number];

/** Literal matching is case-sensitive. An invalid regular expression throws. */
export function compileLineMatcher(
  pattern: string,
  mode: LineMatchMode,
): (line: string) => boolean {
  // Empty literals and regular expressions would otherwise match every line.
  if (pattern.length === 0) {
    return () => false;
  }

  if (mode === "literal") {
    return (line) => line.includes(pattern);
  }

  const regex = new RegExp(pattern);
  return (line) => regex.test(line);
}
