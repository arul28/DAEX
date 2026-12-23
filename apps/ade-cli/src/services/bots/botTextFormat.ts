/**
 * A scout's reply as text messages (`botTexting.ts`): Messages shows no
 * Markdown, so marks come off and long replies become a few bubbles.
 */
import { BRAND } from "../../../../desktop/src/shared/brand";

/** Bubbles one reply may take; a longer reply ends with a link to the rest. */
const MAX_BUBBLES = 5;
/** Paragraphs share a bubble up to this length. */
const BUBBLE_CHARS = 900;

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function plainInline(line: string): string {
  // Code keeps its marks from being read as emphasis: `__init__` stays as written.
  return line.split(/(`+[^`]+`+)/).map((part) => {
    if (part.startsWith("`")) return part.replace(/^`+|`+$/g, "").trim();
    return part
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, label: string, url: string) =>
        (!/^(https?|daex|mailto):/i.test(url) || label.trim() === url ? label : `${label} (${url})`))
      .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
      .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, "$1$2")
      .replace(/(^|[^\w])_(?=\S)([^_]+?)(?<=\S)_(?!\w)/g, "$1$2");
  }).join("");
}

/** Markdown as plain text. `hidden`: something in it (a chart or picture) can't be a text. */
export function plainTextOf(markdown: string): { text: string; hidden: boolean } {
  const lines: string[] = [];
  let fence: string | null = null;
  let dropFence = false;
  let hidden = false;
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const opening = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(raw);
    if (fence) {
      if (opening && opening[1]!.startsWith(fence) && !opening[2]) fence = null;
      else if (!dropFence) lines.push(raw);
      continue;
    }
    if (opening) {
      fence = opening[1]!;
      dropFence = opening[2] === "scene" || opening[2] === "mermaid";
      hidden ||= dropFence;
      continue;
    }
    if (TABLE_RULE.test(raw) && raw.includes("-") && (raw.includes("|") || /^\s*-{3,}\s*$/.test(raw))) continue;
    if (/!\[[^\]]*\]\(/.test(raw)) hidden = true;
    let line = raw;
    if (/^\s*\|.*\|\s*$/.test(line)) line = line.trim().slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean).join(" – ");
    line = line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*>\s?/, "")
      .replace(/^(\s*)[-*+]\s+(?:\[[ xX]\]\s+)?/, (_match, indent: string) => `${indent.length >= 2 ? "  " : ""}• `);
    lines.push(plainInline(line).trimEnd());
  }
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), hidden };
}

/** Cuts one long paragraph at a line, then a sentence, then a space. */
function cutLong(paragraph: string): string[] {
  const pieces: string[] = [];
  let rest = paragraph;
  while (rest.length > BUBBLE_CHARS) {
    const head = rest.slice(0, BUBBLE_CHARS);
    const at = [head.lastIndexOf("\n"), Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! ")) + 1, head.lastIndexOf(" ")]
      .find((index) => index > BUBBLE_CHARS / 3) ?? BUBBLE_CHARS;
    pieces.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  return rest ? [...pieces, rest] : pieces;
}

/** One reply as the bubbles to send, in order. `link` opens the scout's chat, for what didn't fit. */
export function textBubbles(markdown: string, link: string): string[] {
  const { text, hidden } = plainTextOf(markdown);
  const bubbles: string[] = [];
  for (const paragraph of text.split(/\n{2,}/).flatMap(cutLong)) {
    const last = bubbles[bubbles.length - 1];
    if (last !== undefined && last.length + paragraph.length + 2 <= BUBBLE_CHARS) bubbles[bubbles.length - 1] = `${last}\n\n${paragraph}`;
    else if (paragraph) bubbles.push(paragraph);
  }
  if (bubbles.length > MAX_BUBBLES) return [...bubbles.slice(0, MAX_BUBBLES - 1), `The rest is in ${BRAND.NAME}: ${link}`];
  if (hidden) return [...bubbles, `There's a picture with this in ${BRAND.NAME}: ${link}`];
  return bubbles;
}
