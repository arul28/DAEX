import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { globalGitConfigFiles, resolveGitConfigDirectory } from "../projects/recentProjectSummary";
import { resolveGitMetadataDirectory } from "../projects/worktreeParent";

/** More config files than a person has, so files that include each other end. */
const MAX_CONFIG_FILES = 50;
/** More than an included file has. The `path` of a merge tool names a program, and not such a file. */
const MAX_INCLUDED_BYTES = 1_000_000;

/**
 * The text without its comments, and with each value on one line. Outside quotes
 * a `#` or `;` starts a comment, and a `\` at the end of a line goes on with the
 * next one, but not in a comment or after another `\`.
 */
function plainLines(text: string): string {
  // Two quotes stand for nothing, and keep the spaces before them.
  const joined = (part: string): string => part.replace(/\\(\r\n|[^])/g, (pair, next: string) => (next.endsWith("\n") ? '""' : pair));
  return text.replace(/"(?:[^"\\\n]|\\(?:\r\n|[^]))*"|\\(?:\r\n|[^])|[#;][^\n]*/g, (part) => (/^[#;]/.test(part) ? "" : joined(part)));
}

/** A value as git reads it: a part of it can be in quotes, and a `\` gives the next letter another meaning. */
function decodeValue(raw: string): string {
  const letters: Record<string, string> = { b: "\b", n: "\n", t: "\t" };
  return raw.replace(/^(?:\s|"")+/, "").trimEnd().replace(/\\(.)|"/g, (_part, letter?: string) => (letter ? letters[letter] ?? letter : ""));
}

/**
 * The files that `blame.ignoreRevsFile` names for a checkout. Read from git's
 * config files, because a check that cannot wait must start no program: the
 * checkout's own files, the person's, and each file that they include. The
 * condition of an `includeIf` is not judged. The system's file is not read.
 */
export function readIgnoredRevisionFiles(top: string): string[] {
  const gitDir = resolveGitMetadataDirectory(top);
  const own = [
    ...(gitDir ? [path.join(resolveGitConfigDirectory(gitDir), "config"), path.join(gitDir, "config.worktree")] : []),
    ...globalGitConfigFiles(),
  ];
  const configs = new Set(own);
  const found: string[] = [];
  // The set grows while the loop runs.
  for (const config of configs) {
    let text: string;
    try {
      const stat = fs.statSync(config);
      // A read of a pipe would never end.
      if (!stat.isFile() || (stat.size > MAX_INCLUDED_BYTES && !own.includes(config))) continue;
      text = plainLines(fs.readFileSync(config, "utf8"));
    } catch {
      continue;
    }
    const includes = /\[\s*include/i.test(text);
    for (const [, name, raw] of text.matchAll(/(?:^|[\]\s])(path|ignoreRevsFile)[ \t]*=([^\n]*)/gim)) {
      const value = decodeValue(raw!).replace(/^:\(optional\)/, "").replace(/^~(?=[\\/])/, () => os.homedir());
      if (!value) continue;
      if (name!.toLowerCase() !== "path") found.push(path.resolve(top, value));
      else if (includes && configs.size < MAX_CONFIG_FILES) configs.add(path.resolve(path.dirname(config), value));
    }
  }
  return found;
}
