/**
 * The `!` patterns of an ignore file. They show what they match to `rg`, also a
 * hidden folder, and to `ugrep`, also with an `--exclude-dir` for it. So one that
 * matches DAEX's data folder makes a search print it. Claude's `grep` is `ugrep`.
 */

import fs from "node:fs";

/** Far more than an ignore file has. */
const MAX_BYTES = 1_000_000;
const MAX_SHOWN_LENGTH = 10_000;
const MAX_PATTERN_LENGTH = 500;

/** The `!` patterns of a file, without the `!`. Empty when there is no such file, and null when it has too much to judge. */
export function readShownPatterns(file: string): string[] | null {
  try {
    const stat = fs.statSync(file);
    // A read of a pipe would never end.
    if (!stat.isFile()) return [];
    if (stat.size > MAX_BYTES) return null;
    const text = fs.readFileSync(file, "utf8");
    // `ugrep` also reads UTF-16, and ends a line at a NUL.
    if (/[\0\ufffd]/.test(text)) return null;
    const shown = text.replace(/^\ufeff/, "").split(/\r?\n/).map((line) => line.trimStart()).filter((line) => line.startsWith("!"));
    return shown.join("").length > MAX_SHOWN_LENGTH ? null : shown.map((line) => line.slice(1));
  } catch {
    return [];
  }
}

/**
 * Whether a pattern can match a path below the folder of its file, as `rg`
 * reads it. Never says no when it may match: a class (`[a-z]`) is any
 * letter here, also a `/`, braces are any text, and a pattern can start at each
 * folder of the path. It follows all ways through the path at once, so no
 * pattern is slow.
 */
export function ignorePatternMayMatch(line: string, place: string): boolean {
  if (line.length > MAX_PATTERN_LENGTH) return true;
  const pattern = line.replace(/[\s\u0085]+$/, "").replace(/\\?\/+$/, "").replace(/^(\.?\/)+/, "");
  // `!\/` stands for every name.
  if (!pattern) return true;
  const parts = [...pattern.matchAll(/\\([^])|\[[!^]?\]?[^\]]*\\[^]*|\[[!^]?\]?[^\]]*\]|\{[^]*\}|\*\*+\/?|[^]/g)];
  // A class can match the `/` before the first folder: `rg x ./` and `rg x .//` have one there.
  return ["./", "//"].some((before) => {
    const text = before + place;
    // How much of the text the pattern can have matched so far, lowest first.
    let ends = Array.from(text, (_letter, at) => at).filter((at) => at === 0 || text[at] === "/" || text[at - 1] === "/");
    for (const [part, escaped] of parts) {
      const next = new Set<number>();
      for (const end of ends) {
        // What follows a `\` in a class is any text too.
        if (/^(\*\*|\{.|\[.*\\)/s.test(part)) {
          // The lowest end reaches every later one, also with the `/` of a `**/`, which can stand for nothing.
          for (let at = end; at <= text.length; at += 1) next.add(at);
          break;
        }
        if (part === "*") {
          for (let at = end; at <= text.length && !next.has(at); at += 1) {
            next.add(at);
            if (text[at] === "/") break;
          }
        } else if (part === "?" || /^\[./s.test(part) || text[end]?.toLowerCase() === (escaped ?? part).toLowerCase()) next.add(end + 1);
      }
      ends = [...next].filter((end) => end <= text.length).sort((a, b) => a - b);
      if (ends.length === 0) return false;
    }
    return ends.includes(text.length);
  });
}

/**
 * The same for `ugrep` and the name of a folder. It compares a pattern with the
 * path as the command line writes it, so only the last part of a pattern counts.
 * It also takes `[^]` and a `[` with no end for a class, so only a plain class
 * (`[Pp]`) is judged.
 */
export function ugrepPatternMayMatch(line: string, name: string): boolean {
  const plain = line.replace(/\[[\w.-]+\]/g, "?").replace(/[\s\\/\u0085]+$/, "");
  // A `**` after a letter can stand for a path (`!**/pro**`) or for nothing (`!.**/ade`).
  if (/[[{]|[^/]\*\*/.test(plain)) return true;
  return ignorePatternMayMatch(plain.split("/").at(-1)!, name);
}
