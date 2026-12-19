import fs from "node:fs";
import path from "node:path";
import { githubRepoRefFromRemoteUrl } from "../../../shared/githubRemote";

/**
 * The project's `origin` URL read straight from its git config files, with no
 * process started. For synchronous paths (a chat's environment is built
 * synchronously) that cannot wait for `git remote get-url`. Handles a linked
 * worktree (`.git` file, `commondir`) and `config.worktree`.
 */

/** A git config value: a quoted one without its quotes, an unquoted one up to a comment. */
function gitConfigValue(raw: string): string {
  const quoted = raw.match(/^"((?:[^"\\]|\\.)*)"/);
  if (quoted) return quoted[1]!.replace(/\\(.)/g, "$1").trim();
  return raw.replace(/\s*[#;].*$/, "").trim();
}

type OriginConfig = { url: string | null; worktreeConfig: boolean };

/** An include can change the origin without changing either checkout config. */
export function gitConfigHasIncludes(contents: string): boolean {
  return /^[^\S\r\n]*\[\s*include(?:if)?\b/im.test(contents);
}

/** Collect Git's first origin URL across the common and per-worktree configs.
 * Return false when the shortcut cannot safely answer without asking Git. */
function readOriginConfig(configPath: string, config: OriginConfig): boolean {
  try {
    // Reading a FIFO here would freeze the whole process.
    const stat = fs.statSync(configPath, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isFile()) return false;
    let origin = false;
    let extensions = false;
    const contents = fs.readFileSync(configPath, "utf8");
    if (gitConfigHasIncludes(contents)) return false;
    for (const line of contents.split(/\r?\n/)) {
      const section = line.match(/^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/);
      if (section) {
        const name = section[1]?.trim() ?? "";
        // Section names ignore case, but the remote name does not.
        origin = name.match(/^remote\s+"([^"]+)"$/i)?.[1] === "origin";
        extensions = name.toLowerCase() === "extensions";
      } else if (origin) {
        const match = line.match(/^\s*url\s*=\s*(.*)$/i);
        if (!match) continue;
        const url = gitConfigValue(match[1] ?? "");
        // Older Git keeps the first URL across an empty entry. Newer
        // versions clear the list. Defer either case to remote get-url.
        if (!url) return false;
        config.url ??= url;
      } else if (extensions) {
        const match = line.match(/^\s*worktreeConfig\s*(?:=\s*(.*))?$/i);
        if (match) config.worktreeConfig = match[1] === undefined || /^(true|yes|on|1)$/i.test(gitConfigValue(match[1]));
      }
    }
    return true;
  } catch {
    return false;
  }
}

function resolveGitDir(projectRoot: string): string | null {
  try {
    const gitPath = path.join(projectRoot, ".git");
    const stat = fs.statSync(gitPath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isDirectory()) return gitPath;
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(gitPath, "utf8");
    const match = raw.match(/^gitdir:\s*(.+)\s*$/im);
    if (!match?.[1]) return null;
    return path.resolve(projectRoot, match[1].trim());
  } catch {
    return null;
  }
}

function resolveCommonGitDir(gitDir: string): string {
  try {
    const commonDirPath = path.join(gitDir, "commondir");
    if (!fs.statSync(commonDirPath, { throwIfNoEntry: false })?.isFile()) return gitDir;
    const raw = fs.readFileSync(commonDirPath, "utf8").trim();
    if (!raw) return gitDir;
    return path.resolve(gitDir, raw);
  } catch {
    return gitDir;
  }
}

export function readOriginUrlFromGitConfig(projectRoot: string): string | null {
  const gitDir = resolveGitDir(projectRoot);
  if (!gitDir) return null;
  const commonGitDir = resolveCommonGitDir(gitDir);
  const config: OriginConfig = { url: null, worktreeConfig: false };
  if (!readOriginConfig(path.join(commonGitDir, "config"), config)) return null;
  if (config.worktreeConfig && !readOriginConfig(path.join(gitDir, "config.worktree"), config)) return null;
  return config.url;
}

/** The GitHub owner of the project's `origin`, from its git config alone; null when it does not say. */
export function peekGithubRepoOwnerFromGitConfig(projectRoot: string): string | null {
  const originUrl = readOriginUrlFromGitConfig(projectRoot);
  return originUrl ? githubRepoRefFromRemoteUrl(originUrl)?.owner ?? null : null;
}
