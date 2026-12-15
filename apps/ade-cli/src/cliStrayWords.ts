import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * `expo preview please`, `apple release --dry-run now`, `apple share --dry-run
 * friend`: a verb that takes one app folder read the stray word as that
 * folder, then failed on another computer's terms ("needs a Mac"). A plain
 * word that names no folder here is refused first (exit 2), before any OS or
 * machine check. A word with a path separator, a dot (an .ipa, a link) or a
 * folder that exists is left to the verb.
 */
export function assertWordNamesFolder(
  command: string,
  word: string,
  options: { projectRoot?: string | null; createUsageError: (message: string) => Error },
): void {
  if (/[\\/.:]/.test(word)) return;
  const bases = [process.cwd(), options.projectRoot ?? null, gitTopLevel(process.cwd())].filter((base): base is string => Boolean(base));
  if (bases.some((base) => isDirectory(path.resolve(base, word)))) return;
  throw options.createUsageError(
    `${command}: "${word}" isn't a folder here, and ${command} takes no other words. Pass the app folder (or --path <folder>), or leave the word out.`,
  );
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function gitTopLevel(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      windowsHide: true,
    }).trim() || null;
  } catch {
    return null;
  }
}
