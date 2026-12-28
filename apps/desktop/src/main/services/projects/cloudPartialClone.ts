/**
 * A DAEX Cloud lane's partial clone, from clone to history: its `git clone`
 * arguments, the lean main folder after it (`finishLeanClone`), the files a
 * lane setup reads from that folder (`materializePrimaryPaths`), a branch the
 * clone didn't bring (`fetchCloneBranch`), and the background history fill
 * (`startPartialCloneBackfill`). The clone itself is the scaffold service's
 * (`projectScaffoldService.ts`).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLOUD_SNAPSHOT_ENV, SNAPSHOT_LOCKFILE_NAMES } from "../../../../../account-directory/src/cloud/contract";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { supportsPartialClone } from "../../../shared/codeHost";
import type { LaneEnvInitConfig } from "../../../shared/types/config";
import { resolveSetupScriptConfig } from "../lanes/setupScriptConfig";
import { gitCommandError, resolveGitExecutable, runGit } from "../git/git";
import { GIT_HEADLESS_PROMPT_ENV, GIT_NO_LAZY_FETCH_ENV } from "../git/gitReadEnv";
import { runGitWithGithubAuthFallback } from "../git/gitTransportAuth";
import { pathKey, pathsEqual } from "../shared/pathCompare";
import { terminateProcessTree } from "../shared/processExecution";
import type { Logger } from "../logging/logger";
import { redactGitOutput } from "../../utils/redaction";
import { resolveGitMetadataDirectory } from "./worktreeParent";
import { cloneEntryPreservingSymlinks } from "../lanes/hotSpareFs";

/** A cloud lane's clone: blobless; `cloneArgsFor` output holding it means the clone is partial. */
export const PARTIAL_CLONE_FILTER = "--filter=blob:none";
const PARTIAL_CLONE_FLAGS = [PARTIAL_CLONE_FILTER, "--single-branch", "--no-tags", "--no-checkout"] as const;

/**
 * `git clone`'s arguments. A partial clone is a DAEX Cloud lane's first
 * setup: commits and trees of the default branch only (`--filter=blob:none
 * --single-branch --no-tags`), and no checkout (`--no-checkout`). A cloud
 * computer has one lane, so the lane's worktree is the one checkout; the main
 * folder gets a lean index after the clone (`finishLeanClone`). Any file
 * version comes from GitHub when something reads it. It is used only on a
 * DAEX Cloud computer that asked for it and can record `daex git credential`
 * (`credentialLauncher`), so those later fetches sign in, a plain `git` in a
 * terminal too. A person's own computer clones in full.
 *
 * Not `--filter=tree:0`: measured on DAEX's own repository, a treeless copy
 * saves under a second here, but `git backfill` then fetches trees one at a
 * time (still incomplete after 300 s, against 35 s for a blobless copy), and
 * so would every diff and merge-tree DAEX runs before the history fill ends.
 */
export function cloneArgsFor(args: {
  url: string;
  rootPath: string;
  partialClone: boolean;
  credentialLauncher: string | null;
  platform?: NodeJS.Platform;
}): string[] {
  const partial = args.partialClone
    && args.credentialLauncher !== null
    && supportsPartialClone(args.url);
  const winLongPaths = (args.platform ?? process.platform) === "win32"
    ? ["-c", "core.longpaths=true"]
    : [];
  // `--` so a URL that starts with "-" cannot be read as a git option.
  return ["clone", ...winLongPaths, ...(partial ? [...PARTIAL_CLONE_FLAGS] : []), "--", args.url, args.rootPath];
}

/**
 * Marks a main folder whose index came from `finishLeanClone`: every tracked
 * file outside `isLeanPrimaryPath` is skip-worktree there (in the index, not
 * on disk). `materializePrimaryPaths` reads it.
 */
const LEAN_PRIMARY_KEY = "daex.leanPrimary";
/** A lean index while it is built, in the git folder. Left behind only when the computer stopped in the middle. */
const LEAN_INDEX_FILE = "index.daex-lean";

/**
 * The tracked files a lean main folder keeps on disk: the repository's
 * top-level files (README, package.json, lockfiles, .gitignore…) and DAEX's
 * own project folders (`.daex/`, `.ade/`), which project setup reads from the
 * project root. Everything else is in the lane's worktree.
 */
function isLeanPrimaryPath(file: string): boolean {
  return !file.includes("/") || /^\.(?:daex|ade)\//.test(file);
}

type LeanGit = (args: string[], options?: { env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number }) => Promise<{ exitCode: number; stdout: string; stderr: string; stdoutTruncated?: boolean; timedOut?: boolean }>;

/** Room for `ls-files` of a very large repository (about 60 bytes and a path per file). */
const LEAN_GIT_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

/** A git runner for one folder; a spawn failure reads as a failed command. */
function leanGitIn(rootPath: string, baseEnv: NodeJS.ProcessEnv = {}): LeanGit {
  return async (args, options = {}) => await runGit(args, {
    cwd: rootPath,
    timeoutMs: options.timeoutMs ?? 60_000,
    maxOutputBytes: LEAN_GIT_MAX_OUTPUT_BYTES,
    env: { ...baseEnv, ...(options.env ?? {}) },
    ...(options.stdin != null ? { stdin: options.stdin } : {}),
  }).catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }));
}

/** One entry of `git ls-files -z -s [-v]`; `blob` is null for a submodule (its commit is not a blob here). */
type IndexEntry = { file: string; blob: string | null; skipWorktree: boolean };

/** `[<tag> ]<mode> <oid> <stage>\t<path>` entries; `tagged` when `-v` put a tag first (`S` is skip-worktree). */
function parseIndexEntries(stdout: string, tagged: boolean): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const entry of stdout.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const fields = entry.slice(0, tab).split(" ");
    const [mode, oid] = tagged ? fields.slice(1) : fields;
    entries.push({ file: entry.slice(tab + 1), blob: mode !== "160000" && oid ? oid : null, skipWorktree: tagged && fields[0] === "S" });
  }
  return entries;
}

/**
 * Brings the blobs of `oids` that this partial copy lacks in one fetch (a
 * checkout of a few files would otherwise ask GitHub once per file). Best
 * effort: whatever is still missing is fetched lazily by the checkout.
 */
async function prefetchMissingBlobs(git: LeanGit, oids: readonly string[], logger: Pick<Logger, "warn">): Promise<void> {
  const unique = [...new Set(oids)];
  if (!unique.length) return;
  const check = await git(["cat-file", "--batch-check=%(objectname)"], { env: GIT_NO_LAZY_FETCH_ENV, stdin: `${unique.join("\n")}\n` });
  const missing = check.stdout.split("\n").map((line) => line.trim()).filter((line) => / missing$/.test(line)).map((line) => line.split(" ")[0]!);
  for (let index = 0; index < missing.length; index += 500) {
    const fetched = await git(
      ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "origin", ...missing.slice(index, index + 500)],
      { timeoutMs: 120_000 },
    );
    if (fetched.exitCode !== 0) {
      logger.warn("project_scaffold.lean_primary_prefetch_failed", { blobs: missing.length, error: redactGitOutput(fetched.stderr.trim()).slice(-200) });
      // A stalled remote would hold every later batch the same: the checkout fetches what is left.
      if (fetched.timedOut) return;
    }
  }
}

/** Whether this folder is a lean main folder (`finishLeanClone` marked it). */
async function isLeanPrimary(git: LeanGit): Promise<boolean> {
  const marker = await git(["config", "--local", "--get", LEAN_PRIMARY_KEY], { timeoutMs: 10_000 });
  return marker.exitCode === 0 && marker.stdout.trim() === "true";
}

/** One `git config --local` write, tried twice (a moment's `.git/config.lock`); true when it landed. */
async function writeLocalConfig(git: LeanGit, args: string[]): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500));
    if ((await git(["config", "--local", ...args])).exitCode === 0) return true;
  }
  return false;
}

/**
 * After a partial clone (`cloneArgsFor`): the default refspec and tag
 * following come back, so a later `git fetch` (an agent's, a PR checkout)
 * sees every branch as in any clone, and the main folder gets its lean index:
 * HEAD's tree in the index, the files `isLeanPrimaryPath` names on disk,
 * every other file skip-worktree, so `git status` is clean and nothing is
 * checked out twice. No sparse-checkout: `git worktree add` copies a
 * sparse-checkout to the new worktree, and skip-worktree bits stay in this
 * folder's index. The index is built, checked out and marked aside, and
 * renamed in last: a folder with an index is a finished one
 * (`isCompleteCheckoutOf`). Any failure falls back to a full checkout (the
 * old way). An empty repository has nothing to check out.
 */
/**
 * Builds a fresh lean primary index for `commit` aside at `LEAN_INDEX_FILE`, marks
 * non-`isLeanPrimaryPath` entries skip-worktree, prefetches and checks out the kept
 * entries, refreshes stats, runs optional `beforeRename` (e.g. writing `daex.leanPrimary`),
 * and atomically renames the index into place.
 */
async function rebuildLeanPrimaryIndex(
  git: LeanGit,
  gitDir: string,
  logger: Pick<Logger, "warn">,
  options: { commit?: string; checkoutTimeoutMs: number; beforeRename?: (kept: IndexEntry[]) => Promise<void> },
): Promise<{ kept: IndexEntry[]; skipped: string[] }> {
  const leanIndex = path.join(gitDir, LEAN_INDEX_FILE);
  const indexEnv = { GIT_INDEX_FILE: leanIndex };
  fs.rmSync(leanIndex, { force: true });
  try {
    const read = await git(["read-tree", options.commit ?? "HEAD"], { env: indexEnv });
    if (read.exitCode !== 0) throw new Error(`read-tree: ${read.stderr.trim()}`);
    const listed = await git(["ls-files", "-z", "-s"], { env: indexEnv });
    if (listed.exitCode !== 0) throw new Error(`ls-files: ${listed.stderr.trim()}`);
    const entries = parseIndexEntries(listed.stdout, false);
    const kept = entries.filter((entry) => isLeanPrimaryPath(entry.file));
    const skipped = entries.filter((entry) => !isLeanPrimaryPath(entry.file)).map((entry) => entry.file);
    if (skipped.length) {
      const marked = await git(["update-index", "-z", "--skip-worktree", "--stdin"], { env: indexEnv, stdin: `${skipped.join("\0")}\0` });
      if (marked.exitCode !== 0) throw new Error(`update-index: ${marked.stderr.trim()}`);
    }
    await prefetchMissingBlobs(git, kept.flatMap((entry) => (entry.blob ? [entry.blob] : [])), logger);
    // Skip-worktree entries are left alone: only the kept files are written.
    const written = await git(["checkout-index", "--all", "--force"], { env: indexEnv, timeoutMs: options.checkoutTimeoutMs });
    if (written.exitCode !== 0) throw new Error(`checkout-index: ${written.stderr.trim()}`);
    await git(["update-index", "-q", "--refresh"], { env: indexEnv });
    await options.beforeRename?.(kept);
    fs.renameSync(leanIndex, path.join(gitDir, "index"));
    return { kept, skipped };
  } catch (error) {
    fs.rmSync(leanIndex, { force: true });
    throw error;
  }
}

export async function finishLeanClone(rootPath: string, authEnv: NodeJS.ProcessEnv, logger: Pick<Logger, "info" | "warn">): Promise<void> {
  const git = leanGitIn(rootPath, authEnv);
  // `--unset-all` of a key that isn't there exits 5: only a refspec that stayed single-branch matters.
  await git(["config", "--local", "--unset-all", "remote.origin.tagOpt"]);
  if (!await writeLocalConfig(git, ["--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"])) {
    logger.warn("project_scaffold.lean_primary_refspec_failed", { note: "later fetches bring the default branch only" });
  }
  const gitDir = resolveGitMetadataDirectory(rootPath);
  const startedAt = Date.now();
  try {
    const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    // An empty repository (no commit yet) has nothing to check out; any other failure is a real one.
    if (head.exitCode === 1 && !head.stderr.trim()) return;
    if (head.exitCode !== 0) throw new Error(`rev-parse HEAD: ${head.stderr.trim()}`);
    if (!gitDir) throw new Error("no git folder");
    const { kept, skipped } = await rebuildLeanPrimaryIndex(git, gitDir, logger, {
      checkoutTimeoutMs: 5 * 60_000,
      beforeRename: async () => {
        if (!await writeLocalConfig(git, [LEAN_PRIMARY_KEY, "true"])) throw new Error("the lean folder's mark wasn't written");
      },
    });
    logger.info("project_scaffold.lean_primary", { outcome: "done", kept: kept.length, skipped: skipped.length, ms: Date.now() - startedAt });
  } catch (error) {
    logger.warn("project_scaffold.lean_primary", { outcome: "full_checkout", error: redactGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 300) });
    if (gitDir) {
      fs.rmSync(path.join(gitDir, LEAN_INDEX_FILE), { force: true });
      // A skip-worktree index left in place would keep its files off disk through the reset.
      fs.rmSync(path.join(gitDir, "index"), { force: true });
    }
    await git(["config", "--local", "--unset-all", LEAN_PRIMARY_KEY]);
    // The old way: every file checked out here too.
    const full = await git(["reset", "--hard", "--quiet", "HEAD"], { timeoutMs: 5 * 60_000 });
    if (full.exitCode !== 0) throw gitCommandError(full.stderr.trim(), `git checkout failed: ${redactGitOutput(full.stderr.trim()) || `exit ${full.exitCode}`}`);
  }
}

/**
 * Work done in a lean main folder on a path it keeps off disk (a file put
 * there by hand, a terminal or an agent) is invisible to git while its entry
 * is skip-worktree: no status, no commit, and a computer's delete would not
 * warn. So `readUnsavedWork` (a computer's dashboard, its delete) and the
 * backup call this first: every such entry whose file is on disk goes back to
 * an ordinary one, and git sees it. A linked worktree (a lane) is never lean,
 * so nothing is read there; a main folder without the lean mark costs one
 * config read. Throws when it can't tell (a busy index, tried twice): its
 * callers then count the folder as unsaved, never as clean. Answers how many
 * entries came back.
 */
export async function revealLeanPrimaryWork(rootPath: string, logger?: Pick<Logger, "info" | "warn">): Promise<number> {
  // A project in a subfolder of its repository has no `.git` of its own; the config read answers for it.
  if ((await fs.promises.stat(path.join(rootPath, ".git")).catch(() => null))?.isFile()) return 0;
  const git = leanGitIn(rootPath);
  if (!await isLeanPrimary(git)) return 0;
  let failure = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500));
    const listed = await git(["ls-files", "-z", "-s", "-v"]);
    if (listed.exitCode !== 0) {
      failure = listed.stderr.trim();
      continue;
    }
    // Most hidden entries sit under a top-level folder the lean folder never has: one look per folder.
    const topExists = new Map<string, boolean>();
    const present = parseIndexEntries(listed.stdout, true).filter((entry) => {
      if (!entry.skipWorktree) return false;
      const top = entry.file.split("/")[0]!;
      let exists = topExists.get(top);
      if (exists === undefined) {
        exists = fs.existsSync(path.join(rootPath, top));
        topExists.set(top, exists);
      }
      return exists && fs.existsSync(path.join(rootPath, entry.file));
    }).map((entry) => entry.file);
    if (!present.length) return 0;
    const cleared = await git(["update-index", "-z", "--no-skip-worktree", "--stdin"], { stdin: `${present.join("\0")}\0` });
    if (cleared.exitCode !== 0) {
      failure = cleared.stderr.trim();
      continue;
    }
    logger?.info("project_scaffold.lean_primary_revealed", { files: present.length });
    return present.length;
  }
  const error = redactGitOutput(failure).slice(-200);
  logger?.warn("project_scaffold.lean_primary_reveal_failed", { error });
  throw new Error(`Couldn't check the main folder's hidden files: ${error || "git failed"}`);
}

/**
 * Fetches one branch into `origin/<branch>`: a partial clone has its default
 * branch only, and a lane on an existing branch needs it before the lane is
 * made. True when the branch is here after it. A branch GitHub doesn't have
 * is false, never an error (the lane's backup may make it); any other failure
 * (the network, a sign-in) is tried once more.
 */
export async function fetchCloneBranch(rootPath: string, branch: string, logger: Pick<Logger, "info" | "warn">): Promise<"fetched" | "missing" | "failed"> {
  const name = branch.trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  const valid = name.length > 0 && !name.startsWith("-")
    && (await runGit(["check-ref-format", `refs/heads/${name}`], { cwd: rootPath, timeoutMs: 10_000 }).catch(() => null))?.exitCode === 0;
  if (!valid) {
    logger.warn("project_scaffold.branch_fetch", { outcome: "invalid_name" });
    return "missing";
  }
  let error = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const fetched = await runGitWithGithubAuthFallback(
      ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`],
      { cwd: rootPath, timeoutMs: 120_000 },
    ).catch((caught: unknown) => ({ exitCode: 1, stderr: caught instanceof Error ? caught.message : String(caught) }));
    if (fetched.exitCode === 0) return "fetched";
    const stderr = redactGitOutput(String(fetched.stderr ?? ""));
    if (/couldn't find remote ref/i.test(stderr)) {
      logger.info("project_scaffold.branch_fetch", { outcome: "missing" });
      return "missing";
    }
    error = stderr.slice(-200);
    // A fetch that used its whole time isn't tried again: the lane would wait twice as long.
    if ("timedOut" in fetched && fetched.timedOut) break;
  }
  logger.warn("project_scaffold.branch_fetch", { outcome: "failed", error });
  return "failed";
}

/**
 * Dependency/cache directories that are normally untracked. Literal paths under
 * `$PRIMARY_WORKTREE_PATH` targeting these (including `Pods`) are passed through
 * to `materializePrimaryPaths`, which checks the Git index so untracked folders
 * materialize 0 files while committed ones (e.g. a committed `Pods/` tree) are
 * still restored on disk.
 */
const DYNAMIC_UNTRACKED_DEP_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  ".gradle",
  ".pnpm-store",
  ".turbo",
  ".next",
  "DerivedData",
]);

const LITERAL_DEP_DIRS = new Set([...DYNAMIC_UNTRACKED_DEP_DIRS, "Pods"]);

const SHELL_PATH_META_RE = /[$`*?[\]{}]/;

/**
 * Strips a leading Darwin-only shell guard when running on a non-macOS host so
 * a cross-platform `unixCommands` entry (e.g. `if [ "$(uname -s)" = "Darwin" ]; then cp -cR "$PRIMARY_WORKTREE_PATH/..." .; fi`)
 * does not trigger full primary materialization on Linux. Returns null if the
 * entire command is Darwin-only, or the remaining unguarded portion to inspect.
 */
function stripNonDarwinGuardedPrefix(command: string, platform: NodeJS.Platform): string | null {
  if (platform === "darwin") return command;
  const trimmed = command.trim();
  const ifGuard = /^if\s+\[\s*(?:\[\s*)?["']?\$\(\s*uname(?:\s+-s)?\s*\)["']?\s*==?\s*["']?Darwin["']?\s*\](?:\s*\])?\s*(?:;\s*|\r?\n\s*)then\b([\s\S]*?)\bfi\b([\s\S]*)$/.exec(trimmed);
  if (ifGuard) {
    const body = ifGuard[1]!;
    if (!/\b(?:else|elif|if)\b/.test(body)) {
      const rest = ifGuard[2]!.trim();
      return rest.length > 0 ? rest : null;
    }
  }
  const andGuard = /^\[\s*(?:\[\s*)?["']?\$\(\s*uname(?:\s+-s)?\s*\)["']?\s*==?\s*["']?Darwin["']?\s*\](?:\s*\])?\s*&&([\s\S]+)$/.exec(trimmed);
  if (andGuard) {
    const body = andGuard[1]!;
    const sepIndex = body.search(/;|\r?\n|\|\|/);
    if (sepIndex < 0) return null;
    return body.slice(sepIndex).trim() || null;
  }
  return command;
}

/**
 * Primary-checkout paths a setup command on `platform` may read via
 * `$PRIMARY_WORKTREE_PATH`. Returns `"all"` (materialize `.`) whenever a
 * reference is bare, traverses `..`, or points outside a known dependency
 * folder; returns specific literal dep paths (verified against the Git index
 * by `materializePrimaryPaths`) so untracked caches cost 0 checkouts while
 * committed dependency trees (such as a committed `Pods/` folder) are still
 * restored.
 */
function commandPrimaryPaths(command: string, platform: NodeJS.Platform): "all" | string[] {
  const effective = stripNonDarwinGuardedPrefix(command, platform);
  if (!effective) return [];
  const literalPaths: string[] = [];
  for (const match of effective.matchAll(/\bPRIMARY_WORKTREE_PATH\b/g)) {
    const start = match.index ?? 0;
    let end = start + match[0].length;
    const before = effective.slice(0, start);
    if (/\$\{(?:env:)?$/.test(before) && effective[end] === "}") {
      end += 1;
    } else if (before.endsWith("%") && effective[end] === "%") {
      end += 1;
    }
    // Allow `"$PRIMARY_WORKTREE_PATH"/node_modules` (and PowerShell/cmd quoted forms) where the variable itself was double-quoted.
    if (/(?:"\$(?:\{(?:env:)?|env:)?|"%)$/.test(before) && effective[end] === '"') {
      end += 1;
    }
    const after = effective.slice(end);
    const pathMatch = /^[/\\]([^\s"'`;|&<>)\r\n]+)/.exec(after);
    if (!pathMatch) return "all";
    const rel = pathMatch[1]!.replace(/\\/g, "/").replace(/\/+$/, "");
    const segments = rel.split("/").filter(Boolean);
    if (segments.length === 0 || segments.includes("..")) return "all";
    if (!segments.some((segment) => LITERAL_DEP_DIRS.has(segment))) return "all";
    if (SHELL_PATH_META_RE.test(rel)) {
      if (!segments.some((segment) => DYNAMIC_UNTRACKED_DEP_DIRS.has(segment))) return "all";
    } else {
      literalPaths.push(rel);
    }
  }
  return literalPaths;
}

/**
 * The project-root paths a lane setup reads (`laneEnvironmentService`): env
 * file sources and copied paths, for `materializePrimaryPaths`, from every
 * config that may run on `platform`. Some setups read files no config names,
 * so a config with one asks for the whole repository (`.`): a compose file
 * (its build contexts and env files sit beside it), a setup script file
 * resolved for `platform` (it can source the scripts beside it), and setup
 * commands on `platform` that actually read tracked files via
 * `PRIMARY_WORKTREE_PATH` (`injectPrimaryPath: true`).
 */
export function laneSetupPrimaryPaths(
  configs: ReadonlyArray<LaneEnvInitConfig | null | undefined>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const paths: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) paths.push(value.trim());
  };
  for (const config of configs) {
    if (!config) continue;
    for (const file of config.envFiles ?? []) add(file?.source);
    for (const entry of config.copyPaths ?? []) add(entry?.source);
    if (typeof config.docker?.composePath === "string" && config.docker.composePath.trim()) return ["."];
    const resolved = resolveSetupScriptConfig(config.setupScript, platform);
    if (!resolved) continue;
    if (resolved.scriptPath) return ["."];
    if (resolved.injectPrimaryPath) {
      for (const step of resolved.steps) {
        for (const command of step.commands) {
          const needed = commandPrimaryPaths(command, platform);
          if (needed === "all") return ["."];
          for (const rel of needed) add(rel);
        }
      }
    }
  }
  return [...new Set(paths)];
}

/**
 * Puts tracked files under `relativePaths` (files or folders, relative to the
 * root) back on disk in a lean main folder (`finishLeanClone`), for a lane
 * setup that reads them from the project root: a template's env file
 * sources, copied paths, setup scripts and compose file. Anywhere else, or
 * for paths already there or untracked, it does nothing. The caller decides
 * whether setup may continue if a checkout fails.
 */
export async function materializePrimaryPaths(rootPath: string, relativePaths: readonly string[], logger: Pick<Logger, "info" | "warn">): Promise<number> {
  const git = leanGitIn(rootPath);
  if (!await isLeanPrimary(git)) return 0;
  const specs = [...new Set(relativePaths
    .map((entry) => entry.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, ""))
    .filter((entry) => entry.length > 0 && !path.posix.isAbsolute(entry) && !/^[A-Za-z]:/.test(entry) && !entry.split("/").includes("..")))];
  if (!specs.length) return 0;
  try {
    const listed = await git(["ls-files", "-z", "-s", "-v", "--", ...specs.map((spec) => `:(literal)${spec}`)]);
    if (listed.exitCode !== 0 || listed.stdoutTruncated) throw new Error(`ls-files: ${listed.stderr.trim()}`);
    // A file already on disk at a hidden path is someone's work: it is never overwritten, only shown to git.
    const skipped = parseIndexEntries(listed.stdout, true).filter((entry) => entry.skipWorktree);
    const onDisk = new Set(skipped.filter((entry) => fs.existsSync(path.join(rootPath, entry.file))).map((entry) => entry.file));
    if (onDisk.size) {
      const shown = await git(["update-index", "-z", "--no-skip-worktree", "--stdin"], { stdin: `${[...onDisk].join("\0")}\0` });
      if (shown.exitCode !== 0) throw new Error(`update-index: ${shown.stderr.trim()}`);
    }
    const hidden = skipped.filter((entry) => !onDisk.has(entry.file));
    if (!hidden.length) return 0;
    const files = hidden.map((entry) => entry.file);
    await prefetchMissingBlobs(git, hidden.flatMap((entry) => (entry.blob ? [entry.blob] : [])), logger);
    const stdin = `${files.join("\0")}\0`;
    // The files first, then the bits: a checkout that fails leaves them skip-worktree (hidden, retried next
    // time), never ordinary entries with no file, which would read as deleted.
    const written = await git(["checkout-index", "-z", "--force", "--ignore-skip-worktree-bits", "--stdin"], { stdin, timeoutMs: 5 * 60_000 });
    if (written.exitCode !== 0) throw new Error(`checkout-index: ${written.stderr.trim()}`);
    const cleared = await git(["update-index", "-z", "--no-skip-worktree", "--stdin"], { stdin });
    if (cleared.exitCode !== 0) throw new Error(`update-index: ${cleared.stderr.trim()}`);
    logger.info("project_scaffold.lean_primary_paths", { files: files.length });
    return files.length;
  } catch (error) {
    logger.warn("project_scaffold.lean_primary_paths_failed", { error: redactGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 300) });
    throw new Error("Could not check out the primary project files.");
  }
}

/** How long a partial clone's history fill may run, all its steps together, before it is stopped. */
const HISTORY_FILL_LIMIT_MS = 20 * 60_000;

/**
 * The filter of the fill's fetch on a git without `backfill`: one no file
 * reaches, so it takes every file. A filtered fetch's pack is marked as the
 * partial clone's own; an unfiltered one's is not, and git 2.39's gc then
 * drops every file in it again. The copy's saved filter stays blob:none.
 */
const HISTORY_FILL_FILTER = "blob:limit=4g";

type BackgroundGitRun = { exitCode: number | null; stderr: string; timedOut: boolean; missing: number };

/**
 * One git command for the history fill: lowest CPU priority, its own process
 * group off Windows (backfill and a lazy fetch run child gits that a kill of
 * the parent alone leaves running), stopped at `deadline` or when this process
 * exits. `missing` counts the stdout lines that start with "?" (rev-list's
 * `--missing=print`).
 */
function runBackgroundGit(git: string, args: string[], cwd: string, deadline: number, env: NodeJS.ProcessEnv = {}): Promise<BackgroundGitRun> {
  return new Promise((resolve) => {
    const ownGroup = process.platform !== "win32";
    let child: ChildProcess;
    try {
      child = spawn(git, args, {
        cwd,
        env: { ...process.env, ...GIT_HEADLESS_PROMPT_ENV, ...env },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: ownGroup,
      });
    } catch (error) {
      resolve({ exitCode: null, stderr: error instanceof Error ? error.message : String(error), timedOut: false, missing: 0 });
      return;
    }
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      // Runs at normal priority: still in the background.
    }
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_096) stderr += chunk.toString("utf8");
    });
    let missing = 0;
    let atLineStart = true;
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const byte of chunk) {
        if (atLineStart && byte === 0x3f) missing += 1;
        atLineStart = byte === 0x0a;
      }
    });
    const stop = (): void => {
      if (ownGroup && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGTERM");
          return;
        } catch {
          // The group is gone already, or never formed: stop the child itself.
        }
      }
      terminateProcessTree(child, "SIGTERM");
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(0, deadline - Date.now()));
    timer.unref?.();
    // Detached, the group outlives this process; it must not outlive its limit.
    process.once("exit", stop);
    const settle = (exitCode: number | null, error?: string): void => {
      clearTimeout(timer);
      process.removeListener("exit", stop);
      resolve({ exitCode, stderr: error ?? stderr, timedOut, missing });
    };
    child.on("error", (error) => settle(null, error.message));
    child.on("close", (exitCode) => settle(exitCode));
  });
}

/**
 * Marks the copy's `maintenance.auto = false` as the history fill's own,
 * written with it and removed with it, so a later brain can take back a value
 * a killed fill left and never one the person set.
 */
const HISTORY_FILL_MARKER_KEY = "daex.historyFill";
const HISTORY_FILL_MARKER_VALUE = "running";

/** Folders whose history fill runs in this process now. */
const fillsRunning = new Set<string>();

/**
 * At a DAEX Cloud brain's start, for each of its projects: a history fill
 * that died with an earlier brain left automatic maintenance off. When the
 * marker says this fill set it and no fill runs, both keys go. The fill is
 * not started again.
 */
export async function clearStaleHistoryFillPause(rootPath: string, logger: Pick<Logger, "info" | "warn">): Promise<void> {
  if (fillsRunning.has(rootPath)) return;
  const configure = (args: string[]) => runGit(["config", "--local", ...args], { cwd: rootPath, timeoutMs: 10_000 })
    .catch(() => ({ exitCode: 1, stdout: "" }));
  const marker = await configure(["--get", HISTORY_FILL_MARKER_KEY]);
  if (marker.exitCode !== 0 || marker.stdout.trim() !== HISTORY_FILL_MARKER_VALUE) return;
  const maintenance = await configure(["--get", "maintenance.auto"]);
  if (maintenance.exitCode === 0 && maintenance.stdout.trim() === "false") await configure(["--unset", "maintenance.auto"]);
  await configure(["--unset", HISTORY_FILL_MARKER_KEY]);
  logger.info("project_scaffold.history_fill_pause_cleared", { rootPath });
}

/**
 * Fills a partial clone's history in the background, so `log -p`, blame and
 * diffs of old commits stop fetching one file at a time (on git 2.39 a blame
 * of a file with 221 revisions took 76 s that way). Called once per DAEX Cloud
 * lane setup, after its launch is set up and its chat started.
 *
 * `git backfill` (git 2.49 and newer) where git has it; otherwise one fetch
 * of the default branch's whole history with every file (`--refetch`). Either
 * way the history of HEAD is then checked for missing objects. Lowest CPU
 * priority, its own process group, stopped at its time limit or when this
 * process exits, never retried, not on the computer's busy list (it keeps
 * nothing awake), and one log line with the outcome. The copy stays a partial
 * clone: other branches' files still come as they are read.
 *
 * While it runs, git's automatic maintenance is off in the copy: each lazy
 * fetch an agent's command makes would otherwise start a background repack.
 * The default comes back when the fill ends, whatever its outcome, or when
 * this process exits; after a crash, at the next brain start
 * (`clearStaleHistoryFillPause`). The marker key says the setting is ours.
 */
export function startPartialCloneBackfill(rootPath: string, logger: Pick<Logger, "info" | "warn">): void {
  void (async () => {
    const startedAt = Date.now();
    const deadline = startedAt + HISTORY_FILL_LIMIT_MS;
    const configure = (args: string[]) => runGit(["config", "--local", ...args], { cwd: rootPath, timeoutMs: 10_000 })
      .catch(() => ({ exitCode: 1, stdout: "" }));
    // A full clone (the fallback when its sign-in helper could not be recorded) has nothing to fill.
    if ((await configure(["--get", "remote.origin.partialclonefilter"])).exitCode !== 0) return;
    let git: string;
    try {
      git = await resolveGitExecutable();
    } catch (error) {
      logger.warn("project_scaffold.history_fill", { rootPath, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
      return;
    }
    // Only a value this fill set is taken back; a person's own stays. The
    // marker goes first, so a crash between the two writes leaves nothing
    // that is not recognizably ours.
    const pausedMaintenance = (await configure(["--get", "maintenance.auto"])).exitCode === 1
      && (await configure([HISTORY_FILL_MARKER_KEY, HISTORY_FILL_MARKER_VALUE])).exitCode === 0
      && (await configure(["maintenance.auto", "false"])).exitCode === 0;
    // At this process's exit there is no time for an async git: the same two unsets, synchronously.
    const restoreAtExit = (): void => {
      for (const key of ["maintenance.auto", HISTORY_FILL_MARKER_KEY]) {
        spawnSync(git, ["config", "--local", "--unset", key], { cwd: rootPath, stdio: "ignore", timeout: 5_000, windowsHide: true });
      }
    };
    fillsRunning.add(rootPath);
    if (pausedMaintenance) process.once("exit", restoreAtExit);
    let method: "backfill" | "refetch" = "backfill";
    let missing: number | null = null;
    let run: BackgroundGitRun;
    try {
      run = await runBackgroundGit(git, ["backfill"], rootPath, deadline);
      if (run.exitCode !== 0 && !run.timedOut && /is not a git command/i.test(run.stderr)) {
        method = "refetch";
        run = await runBackgroundGit(
          git,
          ["fetch", "--quiet", "--refetch", "--no-tags", "--no-write-fetch-head", `--filter=${HISTORY_FILL_FILTER}`, "origin", "HEAD"],
          rootPath,
          deadline,
        );
      }
      if (run.exitCode === 0) {
        // A check of what is here, never a download of what is not.
        const check = await runBackgroundGit(git, ["rev-list", "--objects", "--missing=print", "HEAD"], rootPath, deadline, GIT_NO_LAZY_FETCH_ENV);
        if (check.exitCode === 0) missing = check.missing;
        else run = check;
      }
    } finally {
      process.removeListener("exit", restoreAtExit);
      if (pausedMaintenance) await configure(["--unset", "maintenance.auto"]);
      // Also when it was written alone (the second write failed).
      await configure(["--unset", HISTORY_FILL_MARKER_KEY]);
      fillsRunning.delete(rootPath);
    }
    const outcome = run.timedOut ? "timed_out" : run.exitCode !== 0 ? "failed" : missing === 0 ? "done" : "incomplete";
    const fields = {
      rootPath,
      method,
      outcome,
      ms: Date.now() - startedAt,
      ...(missing !== null ? { missing } : {}),
      ...(outcome === "failed" || outcome === "timed_out" ? { exitCode: run.exitCode, error: redactGitOutput(run.stderr.trim()).slice(-300) } : {}),
    };
    if (outcome === "done") logger.info("project_scaffold.history_fill", fields);
    else logger.warn("project_scaffold.history_fill", fields);
  })();
}

/* ---- Snapshot-Born Delta Catch-Up & node_modules Seeding ---- */

export type SnapshotSyncInput = {
  commitSha?: string | null;
  lockfileFingerprint?: string | null;
};

/** Reads snapshot-born metadata injected by the server via `CLOUD_SNAPSHOT_ENV`, or null on non-snapshot boots. */
export function readCloudSnapshotEnv(env: NodeJS.ProcessEnv = process.env): SnapshotSyncInput | null {
  if (env[CLOUD_SNAPSHOT_ENV.used] !== "1") return null;
  return {
    commitSha: env[CLOUD_SNAPSHOT_ENV.commitSha]?.trim() || null,
    lockfileFingerprint: env[CLOUD_SNAPSHOT_ENV.lockfileFingerprint]?.trim() || null,
  };
}

/**
 * Computes the exact SHA-256 lockfile fingerprint used by `repoSnapshotScrub.ts`.
 * Returns `null` when none of the tracked lockfiles exist at the repository root.
 */
export function computeRepoLockfileFingerprint(rootPath: string): string | null {
  let combined = "";
  for (const name of SNAPSHOT_LOCKFILE_NAMES) {
    const filePath = path.join(rootPath, name);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      const hash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
      combined += `${name}:${hash};`;
    } catch {
      continue;
    }
  }
  if (!combined) return null;
  return crypto.createHash("sha256").update(combined, "utf8").digest("hex");
}

export type SnapshotDeltaSyncResult = {
  ok: boolean;
  defaultBranch: string | null;
  commitSha: string | null;
  lockfileFingerprint: string | null;
  commitsBehind: number;
  lockfileChanged: boolean;
  leanPrimary: boolean;
  error?: string;
};

/** A saved copy that stays as it was saved: the folder may be older than the origin. */
export function snapshotNotUpdated(error: string, commitsBehind = 0): SnapshotDeltaSyncResult {
  return {
    ok: false,
    defaultBranch: null,
    commitSha: null,
    lockfileFingerprint: null,
    commitsBehind,
    lockfileChanged: false,
    leanPrimary: false,
    error,
  };
}

/**
 * Brings the main folder of a computer that started from a saved copy to the
 * newest code of the origin's default branch. `node_modules/` stays. Both
 * layouts: a lean primary (`daex.leanPrimary = true`) and a full checkout.
 *
 * It runs before the folder is a project on this computer
 * (`projectCopyService.ts`), so no person and no agent works in it yet. A
 * folder with commits, changes or a branch of its own stays as it is all the
 * same, and `ok: false` says that it may be older than the origin.
 */
export async function syncSnapshotCheckout(
  rootPath: string,
  options: {
    snapshotCommit?: string | null;
    snapshotLockfileHash?: string | null;
    authEnv?: NodeJS.ProcessEnv;
    logger: Pick<Logger, "info" | "warn">;
  },
): Promise<SnapshotDeltaSyncResult> {
  const { logger, authEnv, snapshotLockfileHash } = options;
  const git = leanGitIn(rootPath, authEnv);
  const startedAt = Date.now();
  let commitsBehind = 0;
  const fail = (error: string): SnapshotDeltaSyncResult => {
    logger.warn("project_scaffold.snapshot_delta_failed", { rootPath, commitsBehind, error });
    return snapshotNotUpdated(error, commitsBehind);
  };

  const gitDir = resolveGitMetadataDirectory(rootPath);
  if (!gitDir) return fail("missing git metadata directory");
  // The copy's own note (`repoSnapshotScrub.ts`), unless the repository has a file of that name by now.
  const note = ".daex/snapshot-provenance.json";
  if (!(await git(["ls-files", "--", note])).stdout.trim()) fs.rmSync(path.join(rootPath, note), { force: true });

  const branch = (await git(["branch", "--show-current"])).stdout.trim();
  const savedHead = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { timeoutMs: 10_000 });
  const savedDefault = (savedHead.exitCode === 0 ? savedHead.stdout.trim().replace(/^origin\//, "") : "") || branch || "main";

  // Asks the origin, once more when it fails. A call that used its whole time isn't tried again.
  const ask = async (args: string[]) => {
    const run = async () => (authEnv && Object.keys(authEnv).length > 0
      ? await git(args, { timeoutMs: 120_000 })
      : await runGitWithGithubAuthFallback(args, { cwd: rootPath, timeoutMs: 120_000 })
        .catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) })));
    const first = await run();
    return first.exitCode === 0 || ("timedOut" in first && first.timedOut) || /couldn't find remote ref/i.test(first.stderr) ? first : await run();
  };
  const fetchBranch = (name: string) =>
    ask(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`]);
  // The default branch can be another one by now. The origin says so beside the fetch.
  const [head, first] = await Promise.all([ask(["ls-remote", "--symref", "origin", "HEAD"]), fetchBranch(savedDefault)]);
  const defaultBranch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(head.stdout)?.[1] ?? savedDefault;
  const fetched = defaultBranch === savedDefault ? first : await fetchBranch(defaultBranch);
  // No word on the default branch: the saved one can be an old one by now, so its newest code isn't enough.
  const failed = [fetched, head].find((res) => res.exitCode !== 0);
  if (failed) {
    return fail(`${failed === head ? "ls-remote" : "fetch"} failed: ${redactGitOutput(String(failed.stderr ?? "")).slice(-240) || `exit ${failed.exitCode}`}`);
  }
  const targetRef = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${defaultBranch}^{commit}`], { timeoutMs: 10_000 });
  if (targetRef.exitCode !== 0) return fail(`origin/${defaultBranch} missing after fetch`);
  const targetSha = targetRef.stdout.trim();

  // How far the saved copy itself was behind: what asks for a new one.
  const baseSha = options.snapshotCommit?.trim().toLowerCase() || "";
  if (/^[0-9a-f]{40}$/.test(baseSha) && baseSha !== targetSha) {
    const count = await git(["rev-list", "--count", `${baseSha}..${targetSha}`], { timeoutMs: 10_000 });
    const parsed = count.exitCode === 0 ? Number.parseInt(count.stdout.trim(), 10) : NaN;
    // Snapshot commit no longer in history (force push / shallow mismatch): treat as drifted.
    commitsBehind = Number.isFinite(parsed) ? parsed : 999;
  }

  const lean = await isLeanPrimary(git);
  const isAncestor = async (older: string, newer: string) => (await git(["merge-base", "--is-ancestor", older, newer])).exitCode === 0;
  const headSha = (await git(["rev-parse", "--verify", "HEAD"])).stdout.trim();
  // The computer stopped inside the last update: what it left is DAEX's own, and the update is done again.
  const cutOff = lean && fs.existsSync(path.join(gitDir, LEAN_INDEX_FILE));
  // The saved commit itself also moves back, when the origin took commits away.
  const isOld = headSha !== targetSha && (headSha === baseSha || !await isAncestor(targetSha, headSha));
  if (cutOff || isOld || branch !== defaultBranch) {
    if (branch !== savedDefault && branch !== defaultBranch) return fail("the folder is on another branch");
    if (headSha !== baseSha && !await isAncestor(headSha, targetSha)) return fail("the folder has commits of its own");
    const localDefault = `refs/heads/${defaultBranch}`;
    if (!cutOff && branch !== defaultBranch && (await git(["show-ref", "--verify", "--quiet", localDefault])).exitCode === 0) {
      return fail("another branch here has the new default branch's name");
    }
    const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=none"]);
    if (!cutOff && (status.exitCode !== 0 || status.stdout)) return fail("the folder has changes of its own");
    if (lean) {
      // The rebuild below writes the kept files itself, so nothing there may be changed or new.
      const [index, untracked, modules] = await Promise.all([
        git(["ls-files", "-z", "-s", "-v"]),
        git(["ls-files", "--others", "-z", "--", ".", ":(exclude)node_modules/**", ":(exclude)**/node_modules/**"]),
        git(["ls-tree", targetSha, "--", "node_modules"]),
      ]);
      if ([index, untracked, modules].some((res) => res.exitCode !== 0 || res.stdoutTruncated)) return fail("the folder can't be read");
      if (modules.stdout) return fail("node_modules is kept in Git");
      const entries = parseIndexEntries(index.stdout, true);
      if (!cutOff && (untracked.stdout || /(?:^|\0)[a-z]/.test(index.stdout)
        || entries.some((entry) => entry.skipWorktree && fs.existsSync(path.join(rootPath, entry.file))))) return fail("the folder has changes of its own");
      try {
        await rebuildLeanPrimaryIndex(git, gitDir, logger, {
          commit: targetSha,
          checkoutTimeoutMs: 2 * 60_000,
          // The new index comes last, so the next start sees a stop anywhere before it.
          beforeRename: async (kept) => {
            const moved = await git(["update-ref", localDefault, targetSha, ...(cutOff ? [] : [branch === defaultBranch ? headSha : ""])]);
            if (moved.exitCode !== 0) throw new Error(`update-ref: ${moved.stderr.trim()}`);
            const switched = await git(["symbolic-ref", "HEAD", localDefault]);
            if (switched.exitCode !== 0) throw new Error(`symbolic-ref: ${switched.stderr.trim()}`);
            // Top-level files (and submodule folders) that are gone upstream.
            const keptFiles = new Set(kept.map((entry) => entry.file));
            for (const { file, skipWorktree } of entries) {
              if (!skipWorktree && !keptFiles.has(file)) await fs.promises.rm(path.join(rootPath, file), { force: true, recursive: true }).catch(() => undefined);
            }
          },
        });
      } catch (error) {
        // The files that were written already go back to the saved ones.
        await git(["checkout-index", "--all", "--force"], { timeoutMs: 2 * 60_000 });
        return fail(redactGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 240));
      }
    } else {
      // Git itself refuses to write over a new file, and then moves nothing.
      const moved = await git(["checkout", "--quiet", "--no-overwrite-ignore", "-B", defaultBranch, targetSha], { timeoutMs: 2 * 60_000 });
      if (moved.exitCode !== 0) {
        // A checkout that broke off half way (a file of Git LFS that didn't come) goes back too.
        await git(["reset", "--hard", "--quiet", headSha], { timeoutMs: 2 * 60_000 });
        return fail(`checkout failed: ${redactGitOutput(moved.stderr.trim()).slice(-200)}`);
      }
    }
  }
  if (branch !== defaultBranch) await git(["branch", "-d", "--", branch]);
  if (defaultBranch !== savedDefault) await git(["remote", "set-head", "origin", defaultBranch]);
  const follows = await git(["config", "--local", "--get", `branch.${defaultBranch}.merge`]);
  if (follows.stdout.trim() !== `refs/heads/${defaultBranch}`) await git(["branch", `--set-upstream-to=origin/${defaultBranch}`, defaultBranch]);

  const lockfileFingerprint = computeRepoLockfileFingerprint(rootPath);
  const baseLock = snapshotLockfileHash?.trim() || null;
  const lockfileChanged = Boolean(baseLock ? lockfileFingerprint !== baseLock : lockfileFingerprint !== null);

  logger.info("project_scaffold.snapshot_delta_synced", {
    rootPath,
    defaultBranch,
    lean,
    commitsBehind,
    lockfileChanged,
    ...(cutOff ? { cutOff } : {}),
    ms: Date.now() - startedAt,
  });

  return {
    ok: true,
    defaultBranch,
    commitSha: targetSha,
    lockfileFingerprint,
    commitsBehind,
    lockfileChanged,
    leanPrimary: lean,
  };
}

/**
 * Worktrees whose warm `node_modules` came from the computer's snapshot, and
 * the setup input fingerprint that was active when it was seeded (null for the
 * normal lane path, which checks the snapshot's lockfile fingerprint instead).
 */
const seededSnapshotWorktrees = new Map<string, string | null>();

/** True if `seedWorktreeNodeModulesFromSnapshot` / `cloneWorktreeNodeModulesFromSnapshot` seeded `worktreePath` (for this input fingerprint, when one is given). */
export function wasWorktreeSeededFromSnapshot(worktreePath: string, fingerprint?: string): boolean {
  const key = pathKey(path.resolve(worktreePath));
  if (!seededSnapshotWorktrees.has(key)) return false;
  return fingerprint === undefined || seededSnapshotWorktrees.get(key) === fingerprint;
}

/**
 * Moves a warm snapshot's harvested `<primaryRoot>/node_modules` into the lane
 * worktree in O(1) when the worktree doesn't have its own `node_modules` yet.
 * Returns true if `node_modules` was seeded into `worktreePath`.
 */
export function seedWorktreeNodeModulesFromSnapshot(
  primaryRoot: string,
  worktreePath: string,
  logger?: Pick<Logger, "info" | "warn">,
  options: { fingerprint?: string } = {},
): boolean {
  const source = path.join(primaryRoot, "node_modules");
  const dest = path.join(worktreePath, "node_modules");
  if (pathsEqual(source, dest)) return false;
  try {
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) return false;
    if (fs.existsSync(dest)) return false;
    fs.renameSync(source, dest);
    seededSnapshotWorktrees.set(pathKey(path.resolve(worktreePath)), options.fingerprint ?? null);
    logger?.info("lane_env_init.snapshot_node_modules_seeded", { primaryRoot, worktreePath });
    return true;
  } catch (error) {
    logger?.warn("lane_env_init.snapshot_node_modules_seed_failed", {
      primaryRoot,
      worktreePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Whether `rootPath/node_modules` exists as a non-empty real directory (never a link out of the worktree). */
export function worktreeNodeModulesPresent(rootPath: string): boolean {
  const dir = path.join(rootPath, "node_modules");
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export type WarmDependencyCloneResult =
  | "seeded"
  | "exists"
  | "no-snapshot"
  | "missing-source"
  | "lockfile-mismatch"
  | "clone-unsupported"
  | "failed";

/**
 * A file with bytes that can be used to probe whether this destination
 * filesystem can reflink-clone from the source tree. Never writes to the
 * source; only the copy in the destination is temporary and removed at once.
 */
function cowProbeSourceFile(rootPath: string): string | null {
  const candidates = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "package.json"];
  for (const name of candidates) {
    const file = path.join(rootPath, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.size > 0) return file;
    } catch {
      continue;
    }
  }
  try {
    const root = path.join(rootPath, "node_modules");
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith(".")) continue;
      const entry = path.join(root, name);
      const stat = fs.lstatSync(entry);
      if (stat.isFile() && stat.size > 0) return entry;
      if (stat.isDirectory()) {
        for (const child of fs.readdirSync(entry)) {
          const nested = path.join(entry, child);
          const inner = fs.lstatSync(nested);
          if (inner.isFile() && inner.size > 0) return nested;
        }
      }
    }
  } catch {
    // No file to probe with: caller treats as unsupported.
  }
  return null;
}

/**
 * Whether a copy-on-write clone of a file from `sourceRoot` into `destRoot`
 * can be made here. A disk without reflink support (ext4 without reflink,
 * NTFS, cross-volume copies) answers false instead of silently falling back to
 * a full tree copy: the caller then runs the normal install from warm package
 * caches.
 */
function copyOnWriteAvailable(sourceRoot: string, destRoot: string): boolean {
  const probeSource = cowProbeSourceFile(sourceRoot);
  if (!probeSource) return false;
  const probeDest = path.join(destRoot, `.ade-cow-probe-${crypto.randomUUID()}`);
  try {
    fs.mkdirSync(destRoot, { recursive: true });
    fs.copyFileSync(probeSource, probeDest, fs.constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDest, { force: true });
  }
}

/**
 * Seeds a managed copy's `node_modules` from the cloud snapshot's harvested
 * primary `node_modules` using isolated copy-on-write clones. The source tree
 * is never moved and no mutable directory is shared: a file edited in the
 * copy only changes the copy. Only runs when the snapshot's lockfile
 * fingerprint and both checkouts' lockfiles agree; when the disk cannot clone
 * or the fingerprint differs, nothing is copied and the normal dependency
 * install runs from package caches.
 */
export async function cloneWorktreeNodeModulesFromSnapshot(
  primaryRoot: string,
  worktreePath: string,
  options: {
    logger?: Pick<Logger, "info" | "warn">;
    fingerprint?: string;
    snapshotLockfileFingerprint?: string | null;
  } = {},
): Promise<WarmDependencyCloneResult> {
  const source = path.join(primaryRoot, "node_modules");
  const dest = path.join(worktreePath, "node_modules");
  if (pathsEqual(source, dest)) return "exists";
  const snapshotLock = options.snapshotLockfileFingerprint !== undefined
    ? options.snapshotLockfileFingerprint
    : readCloudSnapshotEnv()?.lockfileFingerprint ?? null;
  if (!snapshotLock) return "no-snapshot";
  try {
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) return "missing-source";
  } catch {
    return "missing-source";
  }
  if (fs.existsSync(dest)) return "exists";
  const sourceLock = computeRepoLockfileFingerprint(primaryRoot);
  const destLock = computeRepoLockfileFingerprint(worktreePath);
  if (!sourceLock || !destLock || sourceLock !== snapshotLock || destLock !== snapshotLock) {
    options.logger?.info("lane_env_init.snapshot_node_modules_lockfile_mismatch", {
      primaryRoot,
      worktreePath,
      expected: Boolean(snapshotLock),
    });
    return "lockfile-mismatch";
  }
  if (!copyOnWriteAvailable(source, worktreePath)) {
    options.logger?.info("lane_env_init.snapshot_node_modules_clone_unsupported", { primaryRoot, worktreePath });
    return "clone-unsupported";
  }
  const staging = path.join(worktreePath, `.ade-node_modules-${crypto.randomUUID()}`);
  const removeStaging = (): void => {
    if (isAtOwnPlace(worktreePath, staging)) fs.rmSync(staging, { recursive: true, force: true });
  };
  try {
    await cloneEntryPreservingSymlinks(source, staging, { concurrency: 8 });
    if (fs.existsSync(dest)) {
      removeStaging();
      return "exists";
    }
    fs.renameSync(staging, dest);
    seededSnapshotWorktrees.set(pathKey(path.resolve(worktreePath)), options.fingerprint ?? null);
    options.logger?.info("lane_env_init.snapshot_node_modules_cloned", { primaryRoot, worktreePath });
    return "seeded";
  } catch (error) {
    removeStaging();
    options.logger?.warn("lane_env_init.snapshot_node_modules_clone_failed", {
      primaryRoot,
      worktreePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}

/**
 * Whether it is safe to skip a root JS package-manager install when root `node_modules`
 * was seeded from a warm snapshot with a byte-identical lockfile.
 *
 * Returns `false` for workspace monorepos (`pnpm-workspace.yaml` or `package.json#workspaces`)
 * and repos declaring root `postinstall`/`prepare` lifecycle scripts, because the snapshot
 * harvests only root `node_modules` (not nested workspace `packages/*\/node_modules` or
 * generated lifecycle artifacts). Those repos still benefit from seeded root `node_modules`
 * and warm `/home/node/.npm/_cacache`.
 */
export function canSkipJsInstallForWarmSnapshot(worktreePath: string): boolean {
  if (fs.existsSync(path.join(worktreePath, "pnpm-workspace.yaml"))) return false;
  try {
    const pkgPath = path.join(worktreePath, "package.json");
    if (!fs.existsSync(pkgPath)) return true;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      workspaces?: unknown;
      scripts?: Record<string, unknown>;
    };
    if (pkg.workspaces != null) return false;
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : null;
    if (scripts) {
      for (const key of ["preinstall", "install", "postinstall", "prepare"] as const) {
        const val = scripts[key];
        if (typeof val === "string" && val.trim().length > 0) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

const PURE_JS_INSTALL_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PURE_JS_INSTALL_SUBCOMMANDS = new Set(["install", "i", "ci"]);
const SAFE_JS_INSTALL_FLAGS = new Set([
  "--prefer-offline",
  "--offline",
  "--frozen-lockfile",
  "--no-audit",
  "--no-fund",
  "--ignore-scripts",
  "--silent",
  "--quiet",
  "-s",
  "-q",
]);

/**
 * True when `command` is a plain JS package-manager install (`npm ci`, `npm install`,
 * `pnpm install`, `yarn`, `yarn install`, `bun install`, with optional safe flags)
 * that can be skipped when `node_modules` was just seeded from a warm snapshot whose
 * lockfile fingerprint still matches byte-for-byte.
 */
export function isPureJsInstallCommand(command: readonly string[]): boolean {
  if (command.length === 0) return false;
  const bin = path.basename(command[0]!.trim()).toLowerCase().replace(/\.(?:cmd|exe|bat)$/, "");
  if (!PURE_JS_INSTALL_MANAGERS.has(bin)) return false;
  const rest = command.slice(1).map((arg) => arg.trim()).filter(Boolean);
  if (rest.length === 0) return bin === "yarn";
  const first = rest[0]!;
  if (first.startsWith("-")) {
    return bin === "yarn" && rest.every((arg) => SAFE_JS_INSTALL_FLAGS.has(arg));
  }
  if (!PURE_JS_INSTALL_SUBCOMMANDS.has(first)) return false;
  return rest.slice(1).every((arg) => SAFE_JS_INSTALL_FLAGS.has(arg));
}
