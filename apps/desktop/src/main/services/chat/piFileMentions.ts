import fs from "node:fs";
import path from "node:path";
import { isChatMentionTokenBody } from "../../../shared/chatMentions";
import { parsePathMentions } from "../../../shared/chips";
import { findConfirmedComposerTokens } from "../../../shared/composerTriggers";

/** The token finder tries every longer run of words after an `@`, so a long line would mean thousands of lookups. */
const MAX_PATH_WORDS = 16;
/** Longer lines are pasted data: the finder's cost grows with the square of the line. */
const MAX_FINDER_LINE = 4096;

/**
 * Whether `body`, the text after an `@`, is a file in `cwd`, or a folder with
 * the trailing slash the composer gives it (so `@Test` in pasted code is not
 * the `test` folder on a disk that ignores case). Not when the `@` belongs to
 * the name, as in a real `@types/x.d.ts`.
 */
function isMentionedPath(body: string, cwd: string): boolean {
  // Two leading slashes name a network share on Windows: looking it up would
  // send this account's sign-in to a host a pasted text names.
  if (body.length > 1024 || /^[\\/]{2}/.test(body) || !/[^\\/.]/.test(body)) return false;
  if (body.split(/[ \t]/, MAX_PATH_WORDS + 1).length > MAX_PATH_WORDS) return false;
  try {
    const stat = fs.statSync(path.resolve(cwd, body), { throwIfNoEntry: false });
    if (!(stat?.isFile() || (stat?.isDirectory() && body.endsWith("/")))) return false;
    return !fs.existsSync(path.resolve(cwd, `@${body}`));
  } catch {
    return false;
  }
}

/**
 * `text` with `@path` written as `path` wherever it names something in `cwd`.
 *
 * DAEX's composers insert a picked file as `@path`, and a model copies it into
 * its tool calls. Since 1.11 Pi takes a tool's path as written: `read` fails on
 * `@src/x.ts`, and `write` creates an `@src` folder beside the real one.
 */
export function withoutPiFileMentionMarkers(text: string, cwd: string): string {
  if (!text.includes("@")) return text;
  const isFile = (body: string) => {
    // "See @docs/a b.md." ends the sentence, not the name.
    const unpunctuated = body.replace(/[.,;:!?)\]}]+$/, "");
    return isMentionedPath(body, cwd) || (unpunctuated !== body && isMentionedPath(unpunctuated, cwd));
  };
  // A path in brackets or before punctuation.
  const markers = new Set(parsePathMentions(text).filter((chip) => isFile(chip.token)).map((chip) => chip.start));
  // A path with spaces, or a root file with no extension. Line by line: the
  // finder starts a token after a space and ends it at one, or at an end of its
  // text. A second look with a space for each opening bracket finds `(@README)`.
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
    if (!line.includes("@") || line.length > MAX_FINDER_LINE) continue;
    for (const source of new Set([line, line.replace(/[([{]@/g, " @")])) {
      for (const token of findConfirmedComposerTokens(source, { isFile, isCommand: () => false, isMention: isChatMentionTokenBody })) {
        if (token.kind === "file") markers.add(index + token.start);
      }
    }
  }
  let out = "";
  let from = 0;
  for (const start of [...markers].sort((a, b) => a - b)) {
    out += text.slice(from, start);
    from = start + 1;
  }
  return out + text.slice(from);
}

/** `text` without any mention's `@`: a chat message and the prompt Pi stored for it compare equal. */
export function withoutMentionMarkers(text: string): string {
  return text.replace(/(^|[\s([{,])@+/gu, "$1");
}
