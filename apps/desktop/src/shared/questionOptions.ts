import type { PendingInputOption, PendingInputQuestion } from "./types/chat";

/**
 * What the answers on a question card show besides their words. It is all read
 * from what the agent sent: providers differ in what they can say (Claude sends
 * a picture with a choice, Codex only a line of text), and a card that waits
 * for a field one of them has looks empty for the rest.
 *
 * iOS mirrors this file in `WorkQuestionOptions.swift`.
 */

/** Claude, Codex and Antigravity mark their own pick inside the label. */
const PICK_MARK = /^\s*[([]recommended[)\]]\s*|\s*[([]recommended[)\]]\s*$/i;
/** `#4F46E5`, or a short `#fff`. Three digits alone are an issue number. */
const HEX_COLOR = /#(?:[0-9a-f]{6}|(?=[0-9a-f]{0,2}[a-f])[0-9a-f]{3})(?![0-9a-z])/gi;
const MAX_COLORS = 5;

/** The same choices with each label's own "(Recommended)" read into the flag. */
export function withPickMarksRead(options: readonly PendingInputOption[]): readonly PendingInputOption[] {
  if (!options.some((option) => PICK_MARK.test(option.label))) return options;
  return options.map((option) => {
    const label = option.label.replace(PICK_MARK, "").trim();
    return label && label !== option.label.trim() ? { ...option, label, recommended: true } : option;
  });
}

export type OptionFace = {
  /** The words, without a color's code. */
  label: string;
  /** The colors it names, for a swatch. */
  colors: string[];
  /** The codes taken out of the label, as written. */
  colorCode: string | null;
};

/** How a choice reads on the card. Its `value`, which the agent gets back, is never touched. */
export function optionFace(option: PendingInputOption): OptionFace {
  const words = option.label.trim();
  const inLabel = words.match(HEX_COLOR) ?? [];
  const name = inLabel.length
    ? words.replace(HEX_COLOR, "").replace(/[([][\s,/]*[)\]]/g, "").replace(/[\s,:/–-]+$/, "").replace(/\s{2,}/g, " ").trim()
    : words;
  return {
    label: name || words,
    colors: [...new Set(inLabel.length ? inLabel : option.description?.match(HEX_COLOR) ?? [])].slice(0, MAX_COLORS),
    colorCode: name && inLabel.length ? inLabel.join(" ") : null,
  };
}

/** A real tool's logo (`toolLogos.json`). A name that starts with "=" counts only when it is the whole answer. */
export type ToolLogo = { id: string; names: string[]; color: string; path: string };

const isWordChar = (char: string | undefined): boolean => char !== undefined && /[A-Za-z0-9]/.test(char);

/** The first tool an answer names, or null. Case matters: "React" is one, "react to it" is not. */
export function toolLogoFor(label: string, logos: readonly ToolLogo[]): ToolLogo | null {
  const whole = label.replace(/\s+v?\d[\d.]*$/, "");
  let found: { logo: ToolLogo; at: number; length: number } | null = null;
  for (const logo of logos) {
    for (const name of logo.names) {
      if (name.startsWith("=")) {
        if (whole === name.slice(1)) return logo;
        continue;
      }
      const at = label.indexOf(name);
      if (at < 0 || isWordChar(label[at - 1]) || isWordChar(label[at + name.length])) continue;
      if (!found || at < found.at || (at === found.at && name.length > found.length)) found = { logo, at, length: name.length };
    }
  }
  return found?.logo ?? null;
}

/** An answer that starts with a model or its maker wears that provider's logo. */
export function providerNamedBy(label: string): string | null {
  if (/^(Claude|Opus|Sonnet|Haiku|Fable)\b/.test(label)) return "claude";
  if (/^(Codex\b|GPT-\d)/.test(label)) return "codex";
  return /^(Gemini|Grok|Kimi|Qwen|DeepSeek)\b/.exec(label)?.[1]?.toLowerCase() ?? null;
}

/**
 * How the answers are laid out, by what they carry:
 *
 *   pictures  a choice has a picture: each is its picture, with its words under it
 *   list      more pictures than fit side by side: one line each, and one picture at a time
 *   tiles     a choice has a line about it
 *   bubbles   short words only: replies, on one line with the text field
 *   rows      long words only
 */
export type AnswerLayout = "pictures" | "list" | "tiles" | "bubbles" | "rows";
const BUBBLE_MAX_CHARS = 42;

export function answerLayout(options: readonly PendingInputOption[], narrow = false): AnswerLayout {
  if (options.some((option) => option.preview?.trim())) return options.length > (narrow ? 2 : 3) ? "list" : "pictures";
  if (options.some((option) => option.description?.trim())) return "tiles";
  return options.every((option) => optionFace(option).label.length <= BUBBLE_MAX_CHARS) ? "bubbles" : "rows";
}

/** What DAEX's own question tools tell a model about a choice's `preview`. */
export const OPTION_PREVIEW_TOOL_DESCRIPTION =
  "What this choice looks like, when people would rather compare than read: a mockup as self-contained HTML "
  + "(one <div>, inline styles, about 360px wide, no scripts or network), a fenced code block, or an ASCII sketch. "
  + "Leave it out for a plain preference.";

/** A choice's picture, by how it has to be drawn. */
export type OptionPicture =
  | { kind: "html"; html: string }
  | { kind: "drawing"; text: string }
  | { kind: "code"; code: string; language: string }
  | { kind: "markdown"; text: string };

const BOX_LINES = /[│┌┐└┘├┤┬┴┼─━┃┏┓┗┛┣┫┳┻╋╭╮╰╯║╔╗╚╝╠╣╦╩╬]|^\s*\+--/m;
const DRAWING_MARKS = /[▸▹◂◃▪▫■□●○◦◆◇]/;
const FENCED = /^(```|~~~)[\s\S]*?^\1.*$/gm;
/** A heading, a quote, the rule under a table's head, or bold words. One "#" may be a comment, unless a blank line follows. */
const MARKDOWN_BLOCK = /^#{2,6} \S|^# \S.*\n\s*\n|^> \S|^\s*\|?\s*:?-{3,}:?\s*\||\*\*[^\s*][^*\n]*\*\*/m;

/** Two top-level list items. Lines that also start with "+" are a diff. */
function isMarkdownList(text: string): boolean {
  return (text.match(/^ ?(?:[-*]|\d+[.)]) +\S/gm) ?? []).length >= 2 && !/^\+/m.test(text);
}

/** Text whose columns only line up as written. Markdown that indents its own lists is not. */
function looksDrawn(text: string): boolean {
  const words = text.replace(FENCED, "");
  if (BOX_LINES.test(words)) return true;
  if (words !== text || MARKDOWN_BLOCK.test(words) || isMarkdownList(words)) return false;
  return DRAWING_MARKS.test(words) || words.split("\n").filter((line) => /^\s{2,}\S/.test(line)).length >= 2;
}

/** Claude sends its HTML with no format named beside it, and an older host calls it Markdown. */
export function isHtmlPicture(text: string): boolean {
  return /^\s*<[a-z][\w-]*[\s/>]/i.test(text) && text.trimEnd().endsWith(">");
}

export function readOptionPicture(preview: string, format?: "markdown" | "html"): OptionPicture {
  const text = preview.replace(/\r/g, "").replace(/^\s*\n|\s+$/g, "");
  if (format === "html" || isHtmlPicture(text)) return { kind: "html", html: text };
  const fence = /^```([\w+#.-]*)[^\n]*\n([\s\S]*?)\n?```$/.exec(text);
  if (fence && !fence[2]!.includes("\n```")) {
    const language = fence[1]!.toLowerCase();
    const body = fence[2]!;
    if (!language || /^(text|txt|plain|ascii|plaintext)$/.test(language)) return { kind: "drawing", text: body };
    return { kind: "code", code: body, language };
  }
  return looksDrawn(text) ? { kind: "drawing", text } : { kind: "markdown", text };
}

/** "Question", "Question 2": a header the host made up because the agent sent none. */
export function ownHeader(question: Pick<PendingInputQuestion, "header"> | null | undefined): string | null {
  const header = question?.header?.trim();
  return header && !/^question( \d+)?$/i.test(header) ? header : null;
}

/** A question's tab: its header, else what was answered, else its number. */
export function questionTabName(
  question: PendingInputQuestion,
  index: number,
  options: readonly PendingInputOption[],
  picks: readonly string[],
  note: string,
): string {
  const header = ownHeader(question);
  if (header) return header;
  const picked = options.filter((option) => picks.includes(option.value)).map((option) => optionFace(option).label);
  return picked.join(", ") || note.trim().split("\n")[0] || `Question ${index + 1}`;
}
