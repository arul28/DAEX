import { daexRepoIdentityFromOrigin, githubRepoIdentityFromOrigin, type AccountProjectView } from "../../../shared/accountProject";
import { codedError } from "../../../shared/codedError";
import { runGit } from "../git/git";
import { invalidateRepoTransportCache, privateSaveDestination, withRepositoryBarrier } from "../git/gitTransportAuth";

export async function migratePublishedOrigin(cwd: string, previous: string | null, projects: readonly AccountProjectView[]) {
  const old = daexRepoIdentityFromOrigin(previous);
  if (!old) return null;
  const project = projects.find((row) => row.host === "github.com" && row.repoId && !row.removedAt && !row.mergedInto
    && row.aliases.includes(old.repoKey));
  if (!project) return null;
  const url = "https://github.com/" + project.owner + "/" + project.name + ".git";
  const identity = githubRepoIdentityFromOrigin(url);
  if (!identity || identity.repoKey !== project.repoKey) return null;

  return withRepositoryBarrier(cwd, async () => {
    await switchHostedOrigin(cwd, old.cloneUrl, url);
    return { url, identity };
  });
}

const BACKUP_REMOTE = "daex-backup";

/**
 * Checks everything {@link switchHostedOrigin} needs and picks the name of the
 * remote that keeps the DAEX address. A person can have a remote with that name
 * already, so the next free one is used. Changes nothing, so a publish calls it
 * before it freezes the project.
 */
export async function prepareHostedOriginSwitch(cwd: string, expected: string): Promise<{ source: string; backup: string; backupExists: boolean }> {
  const git = (args: string[]) => runGit(args, { cwd, timeoutMs: 10_000 });
  const source = await privateSaveDestination(cwd, true);
  if (!source || daexRepoIdentityFromOrigin(source)?.cloneUrl !== expected) {
    throw new Error("DAEX origin changed. Check the project's remotes before switching.");
  }
  // The switch writes the repository's own config file, so an address or push
  // address set elsewhere is refused.
  for (const key of ["remote.origin.url", "remote.origin.pushurl"]) {
    const [used, own] = await Promise.all([git(["config", "--get-all", key]), git(["config", "--local", "--no-includes", "--get-all", key])]);
    if ([used, own].some((result) => result.stdoutTruncated || (result.exitCode !== 0 && result.exitCode !== 1))) {
      throw new Error("Cannot read the project's Git remotes.");
    }
    if (used.stdout !== own.stdout) {
      throw codedError(`DAEX can't switch this project to GitHub: its ${key} is not set in the repository's own .git/config. `
        + `Run "git config --show-origin --get-all ${key}" to see which file sets it, and move it to .git/config.`, "origin_set_elsewhere");
    }
  }
  const listed = await git(["config", "--null", "--get-regexp", "^remote\\..*\\."]);
  if (listed.stdoutTruncated || (listed.exitCode !== 0 && listed.exitCode !== 1)) throw new Error("Cannot read the project's Git remotes.");
  const urls = new Map<string, string[]>();
  for (const item of listed.stdout.split("\0").filter(Boolean)) {
    const [key = "", ...value] = item.split("\n");
    const name = key.slice("remote.".length, key.lastIndexOf("."));
    urls.set(name, [...(urls.get(name) ?? []), ...(key.toLowerCase().endsWith(".url") ? [value.join("\n")] : [])]);
  }
  for (let index = 1; ; index += 1) {
    const backup = index === 1 ? BACKUP_REMOTE : `${BACKUP_REMOTE}-${index}`;
    const existing = urls.get(backup);
    if (!existing) return { source, backup, backupExists: false };
    if (existing.length === 1 && existing[0] === source) return { source, backup, backupExists: true };
  }
}

// Caller holds the shared repository barrier. Keep path-scoped credentials for recovery.
export async function switchHostedOrigin(cwd: string, expected: string, url: string) {
  const git = (args: string[]) => runGit(args, { cwd, timeoutMs: 10_000 });
  const current = await git(["remote", "get-url", "--all", "origin"]);
  if (current.exitCode === 0 && !current.stdoutTruncated && current.stdout.trim() === url) {
    await invalidateRepoTransportCache(cwd);
    return;
  }
  const { source, backup, backupExists } = await prepareHostedOriginSwitch(cwd, expected);
  const checked = async (args: string[]) => {
    const result = await git(args);
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Cannot migrate the published project's Git remotes.");
  };
  if (!backupExists) await checked(["remote", "add", backup, source]);
  await checked(["config", "--local", "--replace-all", `remote.${backup}.pushurl`, "disabled://read-only"]);
  const push = await git(["config", "--local", "--get-all", "remote.origin.pushurl"]);
  const ownPush = push.exitCode === 0 && push.stdout.trim() === source;
  if (!ownPush && push.exitCode !== 1) throw new Error("Cannot verify the push URL.");
  if (await privateSaveDestination(cwd, true) !== source) throw new Error("DAEX origin changed during publication.");
  try {
    if (ownPush) await checked(["config", "--local", "--fixed-value", "--unset-all", "remote.origin.pushurl", source]);
    await checked(["remote", "set-url", "origin", url, "^" + source.replace(/\./g, "\\.") + "$"]);
    await verifySwitched(git, url);
  } catch (error) {
    // Half a switch would push to both places, so the old address comes back whole.
    const back = [await git(["config", "--local", "--replace-all", "remote.origin.url", source])];
    if (ownPush) back.push(await git(["config", "--local", "--replace-all", "remote.origin.pushurl", source]));
    if (back.some(({ exitCode }) => exitCode !== 0)) {
      throw new Error(`DAEX couldn't switch this project to GitHub, and couldn't put its old address back. Run "git remote -v" in the project and set origin to ${url}.`);
    }
    throw error;
  } finally {
    await invalidateRepoTransportCache(cwd);
  }
}

/**
 * Git's own answer after a switch: one address to fetch from and one to push
 * to, and neither is a DAEX address. A person's own `insteadOf` rule for GitHub
 * (SSH in place of HTTPS) can show another spelling than the one written.
 */
async function verifySwitched(git: (args: string[]) => ReturnType<typeof runGit>, url: string): Promise<void> {
  const [written, ...used] = await Promise.all([
    git(["config", "--get-all", "remote.origin.url"]),
    git(["remote", "get-url", "--all", "origin"]),
    git(["remote", "get-url", "--push", "--all", "origin"]),
  ]);
  const one = (result: Awaited<ReturnType<typeof runGit>>): string | null => {
    const lines = result.exitCode === 0 && !result.stdoutTruncated ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
    return lines.length === 1 ? lines[0]! : null;
  };
  if (one(written) !== url || used.some((result) => !one(result) || daexRepoIdentityFromOrigin(one(result)))) {
    throw new Error("Git still uses another address for this project, so DAEX left it as it was. Check \"git remote -v\" and try again.");
  }
}
