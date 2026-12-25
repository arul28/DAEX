/**
 * The `!` patterns of an ignore file. They show what they match to `rg`, also a
 * hidden folder, so one that matches DAEX's data folder makes `rg` print it.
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
    const shown = fs.readFileSync(file, "utf8").replace(/^\ufeff/, "").split(/\r?\n/).filter((line) => line.startsWith("!"));
    return shown.join("").length > MAX_SHOWN_LENGTH ? null : shown.map((line) => line.slice(1));
  } catch {
    return [];
  }
}

/**
 * Whether a pattern can match a path below the folder of its file, as `rg` reads
 * it. Never says no when it may match: a class (`[a-z]`) is any letter here, and
 * braces are any text. It follows all ways through the path at once, so no
 * pattern is slow.
 */
export function ignorePatternMayMatch(line: string, place: string): boolean {
  if (line.length > MAX_PATTERN_LENGTH) return true;
  const pattern = line.replace(/[\s\u0085]+$/, "").replace(/\\?\/+$/, "");
  // `!\/` stands for every name.
  if (!pattern) return true;
  // With a `/` in it, a pattern starts at the folder of its file. Without one, it is a name at any depth.
  const text = pattern.includes("/") ? place : place.slice(place.lastIndexOf("/") + 1);
  // How much of the text the pattern can have matched so far, lowest first.
  let ends = [0];
  for (const [part, escaped] of pattern.replace(/^(\.?\/)+/, "").matchAll(/\\([^])|\[[!^]?\]?[^\]]*\]|\{[^]*\}|\*\*+\/?|[^]/g)) {
    const next = new Set<number>();
    for (const end of ends) {
      if (/^(\*\*|\{.)/s.test(part)) {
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
}
