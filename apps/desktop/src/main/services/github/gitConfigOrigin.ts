import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GITHUB_ORIGIN_UNKNOWN_MESSAGE } from "../../../shared/githubRemote";
import type { GitHubRemoteStatus, GitHubRepoRef } from "../../../shared/types/git";
import { resolveGitExecutable, runGit, type GitRunResult } from "../git/git";
import { GIT_ENGLISH_MESSAGES_ENV, GIT_PROJECT_ENV } from "../git/gitReadEnv";
import { GIT_REPO_CACHE_STABLE_TTL_MS } from "../git/gitRepoCache";
import type { Logger } from "../logging/logger";
import { resolveCanonicalGitOrigin, resolveGithubRepoRef } from "./githubSshAlias";

type Origin = Omit<GitHubRemoteStatus, "projectRoot">;

function readSmallFile(file: string): string | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error("Unexpected Git config file");
  return fs.readFileSync(file, "utf8");
}

/** Reuse a status only for a simple, unchanged checkout. Never interpret URLs here. */
function configKey(root: string, git: string, checkIncludes = false): string | null {
  const env = process.env;
  if (!root || env.GIT_CONFIG_PARAMETERS || env.GIT_CONFIG_COUNT) return null;
  try {
    const dotGit = path.join(root, ".git");
    let gitDir = dotGit;
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory()) {
      const match = /^gitdir: (.+)$/.exec(readSmallFile(dotGit)?.trim() ?? "");
      if (!match) return null;
      gitDir = path.resolve(root, match[1]!);
    }
    const common = path.resolve(gitDir, readSmallFile(path.join(gitDir, "commondir"))?.trim() || ".");
    const home = env.HOME || os.homedir();
    const files = [
      path.join(common, "config"),
      path.join(gitDir, "config.worktree"),
      ...(env.GIT_CONFIG_GLOBAL ? [path.resolve(root, env.GIT_CONFIG_GLOBAL)] : [
        path.join(home, ".gitconfig"),
        path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config"),
      ]),
    ];
    if (!/^(1|yes|true|on)$/i.test(env.GIT_CONFIG_NOSYSTEM ?? "")) {
      if (env.GIT_CONFIG_SYSTEM) files.push(path.resolve(root, env.GIT_CONFIG_SYSTEM));
      else {
        if (!path.isAbsolute(git)) return null;
        // Git for Windows can run from Git/cmd or Git/<build>/bin.
        const prefix = path.dirname(path.dirname(git));
        files.push(path.join(prefix, "etc", "gitconfig"));
        if (process.platform === "win32") {
          files.push(path.join(prefix, "..", "etc", "gitconfig"));
          if (env.ProgramData) files.push(path.join(env.ProgramData, "Git", "config"));
        } else files.push("/etc/gitconfig");
      }
    }
    const stamps: string[] = [];
    for (const file of files) {
      const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) {
        if (file === files[0]) return null;
        stamps.push("-");
        continue;
      }
      // Inspect the files once on cache fill. An include can change without
      // touching the parent file, even on a branch switch.
      if (checkIncludes) {
        const text = readSmallFile(file);
        if (text == null || /\[\s*include/i.test(text)) return null;
      }
      stamps.push(`${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    }
    return JSON.stringify([files, stamps]);
  } catch {
    return null;
  }
}

/** Git's own `remote get-url origin`: English messages, and this folder's repository only. */
export const GIT_ORIGIN_READ_ENV = { ...GIT_PROJECT_ENV, ...GIT_ENGLISH_MESSAGES_ENV };

/**
 * Whether a failed `git remote get-url origin` is Git's own "there is no
 * origin": no such remote, or a folder with no repository. Its message says so,
 * never the exit code alone: a launcher in front of Git can exit 2 too. Every
 * other failure (a timeout, a broken config, a Git that cannot start) says
 * nothing. Read with {@link GIT_ENGLISH_MESSAGES_ENV}.
 */
export function gitSaysNoOrigin(
  result: Pick<GitRunResult, "stderr" | "timedOut">,
  projectRoot: string,
): boolean {
  return !result.timedOut && (
    /no such remote/i.test(result.stderr)
    || (/not a git repository/i.test(result.stderr) && !fs.existsSync(path.join(projectRoot, ".git")))
  );
}

// A file can name a valid GitHub URL that Git resets or rewrites. Only Git
// supplies the target. A chat can ask for an already verified owner without
// waiting for Git or starting a synchronous process.
export function createGithubOriginReader(projectRoot: string, logger?: Pick<Logger, "warn">, timeoutMs = 8_000) {
  let git = "";
  let cached: { key: string; origin: Origin; until: number; sessionOnly: boolean } | null = null;
  let pending: { key: string | null; work: Promise<Origin> } | null = null;
  let warned = false;

  const lookup = async (): Promise<Origin> => {
    const result = await runGit(["remote", "get-url", "origin"], {
      cwd: projectRoot, timeoutMs, maxOutputBytes: 64 * 1024, env: GIT_ORIGIN_READ_ENV,
    });
    if (result && !result.timedOut && !result.stdoutTruncated && result.exitCode === 0) {
      const url = result.stdout.trim();
      const repo = url ? await resolveGithubRepoRef(url) : null;
      // Leave failed alias lookups on the SSH resolver's short retry timer.
      if (!repo && url && resolveCanonicalGitOrigin(url, { lookup: "cached" }).lookupFailed) {
        return { repo: null, hasOrigin: true, originUnknown: true };
      }
      warned = false;
      return { repo, hasOrigin: Boolean(url) };
    }
    if (result && gitSaysNoOrigin(result, projectRoot)) {
      warned = false;
      return { repo: null, hasOrigin: false };
    }
    return unknown(result);
  };

  const unknown = (result?: { exitCode: number; timedOut?: boolean }): Origin => {
    if (!warned) {
      warned = true;
      logger?.warn("github.origin_read_failed", { exitCode: result?.exitCode, timedOut: result?.timedOut === true });
    }
    return { repo: null, hasOrigin: false, originUnknown: true };
  };

  const read = async (fresh = false): Promise<Origin> => {
    if (!git) git = await resolveGitExecutable().catch(() => "");
    const key = configKey(projectRoot, git);
    if (!fresh && cached && !cached.sessionOnly && cached.key === key && cached.until > Date.now()) return cached.origin;
    if (!fresh && pending?.key === key) return pending.work;
    cached = null;
    const current = { key, work: lookup().catch(() => unknown()) };
    pending = current;
    try {
      const origin = await current.work;
      if (pending === current && key && !origin.originUnknown) {
        const checked = configKey(projectRoot, git, true);
        if (checked === key) {
          cached = { key, origin, until: Date.now() + GIT_REPO_CACHE_STABLE_TTL_MS, sessionOnly: false };
        } else if (!checked && origin.repo && configKey(projectRoot, git) === key) {
          // Includes can change independently. Keep only a brief hint for
          // synchronous chats without a live shim. All Git reads still refresh.
          cached = { key, origin, until: Date.now() + 30_000, sessionOnly: true };
        }
      }
      return origin;
    } finally {
      if (pending === current) pending = null;
    }
  };

  return {
    read,
    peekOwner: (allowSessionHint = false) => cached && (!cached.sessionOnly || allowSessionHint)
      && cached.until > Date.now() && configKey(projectRoot, git) === cached.key
      ? cached.origin.repo?.owner ?? null : null,
    // A write with an inferred target always asks Git again, even during a poll.
    async getRepoOrThrow(): Promise<GitHubRepoRef> {
      const origin = await read(true);
      if (origin.originUnknown) throw new Error(GITHUB_ORIGIN_UNKNOWN_MESSAGE);
      if (!origin.repo) throw new Error("Unable to detect GitHub repo from git remote 'origin'.");
      return origin.repo;
    },
  };
}
