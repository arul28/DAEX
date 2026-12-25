// Minimal ANSI/control sequence stripping for terminal transcript display + pack generation.
// Avoids new deps; covers CSI/OSC + common single-byte escapes.

// OSC, DCS, SOS, PM and APC have both ESC and C1 forms. Stop at the
// first terminator (BEL, ESC \ or ST), or at a new sequence. Consuming
// through the last terminator would also erase the label of an OSC 8 link.
const STRING_ESCAPE_REGEX = /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0007\u001b\u0090\u0098\u009b-\u009f]*(?:\u0007|\u001b\\|\u009c|(?=[\u001b\u0090\u0098\u009b\u009d-\u009f]))/g;
const CSI_REGEX = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
// ECMA-35: intermediate bytes (0x20-0x2F) and one final byte, as in ESC ( B,
// ESC # 8 or ESC % G. A control or ESC after the intermediates is not a final
// byte, so the sequence ends before it and that byte is still processed.
const INTERMEDIATE_ESC_REGEX = /\u001b[ -/]+[0-~]?/g;
// A second ESC restarts the sequence, so the first one is dropped.
const RESTARTED_ESC_REGEX = /\u001b+(?=\u001b)/g;
const TWO_CHAR_ESC_REGEX = /\u001b(?:[@-Z\\-_]|[0-9=>])/g; // ESC followed by a single byte

function applyBackspaces(text: string): string {
  if (!text.includes("\b")) return text;
  const out: string[] = [];
  for (const ch of text) {
    if (ch === "\b") {
      if (out.length) out.pop();
      continue;
    }
    out.push(ch);
  }
  return out.join("");
}

/** Remove terminal sequences without interpreting backspaces or carriage returns. */
export function stripAnsiSequences(text: string): string {
  if (!/[\u0000\u001b\u0090\u0098\u009b-\u009f]/.test(text)) return text;
  // NUL padding can occur even between the ESC and its command.
  return text
    .replace(/\u0000/g, "")
    .replace(RESTARTED_ESC_REGEX, "")
    .replace(STRING_ESCAPE_REGEX, "")
    .replace(INTERMEDIATE_ESC_REGEX, "")
    .replace(CSI_REGEX, "")
    .replace(TWO_CHAR_ESC_REGEX, "")
    .replace(/[\u0090\u0098\u009b-\u009f]/g, "");
}

/** Marks that reorder the text after them on screen. A ZWJ (U+200D) is not one: it joins an emoji. */
const BIDI_CONTROLS_REGEX = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text from another computer, safe to print: no terminal sequence, no control
 * character (each run becomes one space, line breaks too) and no mark that
 * reorders the line. Spaces stay as they are.
 */
export function printableText(text: string): string {
  return stripAnsiSequences(text).replace(BIDI_CONTROLS_REGEX, "").replace(/\p{Cc}+/gu, " ");
}

/** `printableText` on one line, with each run of spaces as one. */
export function oneLine(text: string): string {
  return printableText(text).replace(/\s+/g, " ").trim();
}

export function stripAnsi(text: string): string {
  return stripAnsiWithOptions(text);
}

export function stripAnsiWithOptions(
  text: string,
  options?: {
    preserveCarriageReturns?: boolean;
  }
): string {
  const input = typeof text === "string" ? text : String(text ?? "");
  if (!input) return "";

  const strippedEscapes = stripAnsiSequences(input);
  const stripped = options?.preserveCarriageReturns ? strippedEscapes : strippedEscapes.replace(/\r/g, "");

  return applyBackspaces(stripped);
}
