import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanGitConfigValue, globalGitConfigFiles, resolveGitConfigDirectory } from "../projects/recentProjectSummary";
import { resolveGitMetadataDirectory } from "../projects/worktreeParent";

/** More config files than a person has, so files that include each other end. */
const MAX_CONFIG_FILES = 50;

/**
 * The files that `blame.ignoreRevsFile` names for a checkout. Read from git's
 * config files, because a check that cannot wait must start no program: the
 * checkout's own files, the person's, and each file that they include. The
 * condition of an `includeIf` is not judged. The system's file is not read.
 */
export function readIgnoredRevisionFiles(top: string): string[] {
  const gitDir = resolveGitMetadataDirectory(top);
  const configs = new Set([
    ...(gitDir ? [path.join(resolveGitConfigDirectory(gitDir), "config"), path.join(gitDir, "config.worktree")] : []),
    ...globalGitConfigFiles(),
  ]);
  const found: string[] = [];
  // The set grows while the loop runs.
  for (const config of configs) {
    let text: string;
    try {
      // A read of a pipe would never end.
      if (!fs.statSync(config).isFile()) continue;
      text = fs.readFileSync(config, "utf8");
    } catch {
      continue;
    }
    for (const [, name, raw] of text.matchAll(/(?:^|[\]\s])(path|ignoreRevsFile)[ \t]*=(.*)$/gim)) {
      const value = cleanGitConfigValue(raw!)?.replace(/^:\(optional\)/, "").replace(/^~(?=[\\/])/, () => os.homedir());
      if (!value) continue;
      if (name!.toLowerCase() !== "path") found.push(path.resolve(top, value));
      else if (/\[\s*include/i.test(text) && configs.size < MAX_CONFIG_FILES) configs.add(path.resolve(path.dirname(config), value));
    }
  }
  return found;
}
