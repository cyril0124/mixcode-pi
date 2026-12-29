const ESC = String.fromCodePoint(0x001b);
const BEL = String.fromCodePoint(0x0007);

const ANSI_REPLACEMENTS: RegExp[] = [
  // CSI sequences: SGR, cursor movement, erase, scroll, etc.
  new RegExp(`${ESC}\\[[\\x30-\\x3f]*[\\x20-\\x2f]*[\\x40-\\x7e]`, "gu"),
  // OSC sequences: ESC]...<BEL> or ESC]...<ESC>\\.
  new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "gu"),
  // APC sequences: ESC_...<BEL> or ESC_...<ESC>\\.
  new RegExp(`${ESC}_[^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "gu"),
];

// Strip C0 terminal control characters that can corrupt TUI layout when
// rendered back into pi, such as carriage return and backspace. Keep tabs and
// newlines because logs use them as printable whitespace/line breaks.
// C1 controls are stripped too: a raw \u009b is an alias for CSI on some
// terminals, so leaving it in would reopen the escape-sequence hole.
const TERMINAL_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;

export function hasAnsi(str: string): boolean {
  return str.includes(ESC);
}

export function stripAnsi(str: string): string {
  let clean = str;

  if (str.includes(ESC)) {
    for (const pattern of ANSI_REPLACEMENTS) {
      clean = clean.replace(pattern, "");
    }
  }

  return clean.replace(TERMINAL_CONTROL_CHARS, "");
}
