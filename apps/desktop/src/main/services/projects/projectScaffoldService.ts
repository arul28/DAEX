import {
  ADE_GIT_CREDENTIAL_HELPER_KEY,
  adeGitCredentialHelperValue,
  cloudAdeLauncherPath,
} from "../../../../../ade-cli/src/services/github/gitCredentialHelper";
import { resolveMachineAdeDir } from "../../../../../ade-cli/src/services/projects/machineLayout";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CloneProjectInput,
  CloneProjectResult,
  CreateProjectInput,
  CreateProjectResult,
  ListMyGitHubReposInput,
  ListMyGitHubReposResult,
  MyGitHubRepoSummary,
} from "../../../shared/types/core";
import { codedError } from "../../../shared/codedError";
import { readProjectStarterTemplate } from "../../../shared/projectStarterTemplate";
import { scaffoldProjectTemplate } from "./templates/scaffoldProjectTemplate";
import { AdeExpectedError, expectedErrorKind, markExpected } from "../../../shared/expectedError";
import { isFsAccessRefusal } from "../../../shared/fsAccessRefusal";
import { GitTimeoutError, gitCommandError, isGitRemoteSignInFailure, runGit } from "../git/git";
import { githubAuthHeaderGitEnv, githubHttpsRemoteOwner } from "../git/gitTransportAuth";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import type { Logger } from "../logging/logger";
import type { createGithubService } from "../github/githubService";
import { canonicalGitOriginUrl, resolveGithubRemoteRepo } from "../github/githubSshAlias";
import { githubRepoSlugsEqual, parseGithubRemoteUrl, type GithubRepoSlug } from "../../../shared/githubRemote";
import { pathKey } from "../shared/pathCompare";
import { readGitConfigOriginUrl } from "./recentProjectSummary";
import { resolveGitMetadataDirectory } from "./worktreeParent";
import { initializeOrRepairAdeProject } from "./adeProjectService";
import { ensureProjectLocalDatabase } from "./projectLocalDatabase";
import { redactGitOutput } from "../../utils/redaction";
import { BRAND } from "../../../shared/brand";
import { cloneArgsFor, finishLeanClone, PARTIAL_CLONE_FILTER, syncSnapshotCheckout, type SnapshotDeltaSyncResult, type SnapshotSyncInput } from "./cloudPartialClone";

type GithubService = ReturnType<typeof createGithubService>;

const GITIGNORE_CONTENT = [
  "node_modules/",
  "dist/",
  "build/",
  ".DS_Store",
  ".env",
  ".env.*",
  "*.log",
  "",
].join("\n");

const REPO_LIST_CACHE_TTL_MS = 60_000;

const CLONE_TIMEOUT_MESSAGE =
  "The clone took longer than 5 minutes and was stopped. Try again on a faster connection, or clone it in a terminal and open the folder.";

/** Why a clone failed, in the closed set its analytics carry. */
export type ProjectCloneFailureKind = "timeout" | "auth" | "network" | "exists" | "other";

/** The kind of each failed `git clone`, set where git's own output is still at hand. */
const cloneFailureKinds = new WeakMap<Error, ProjectCloneFailureKind>();

/** The closed kind of a clone failure thrown by {@link createProjectScaffoldService}'s `cloneRepository`. */
export function projectCloneFailureKind(error: unknown): ProjectCloneFailureKind {
  if (!(error instanceof Error)) return "other";
  if ((error as Error & { code?: unknown }).code === "target_exists") return "exists";
  return cloneFailureKinds.get(error) ?? "other";
}

function validateProjectName(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed.length) {
    throw new Error("Project name is required.");
  }
  if (trimmed.length > 100) {
    throw new Error("Project name must be 100 characters or fewer.");
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error("Project name cannot contain path separators.");
  }
  if (trimmed.startsWith(".")) {
    throw new Error("Project name cannot start with a dot.");
  }
  if (trimmed.includes("\0")) {
    throw new Error("Project name contains an invalid character.");
  }
  return trimmed;
}

function isDirectoryNonEmpty(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath);
    return entries.length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    if (isFsAccessRefusal(error)) {
      throw new AdeExpectedError(`${BRAND.NAME} can't read the folder ${dirPath}. Choose a folder you can open.`, "user", { cause: error });
    }
    throw error;
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Make sure `dirPath` is a folder, creating it and its parents when it is not.
 * On Windows, Node's recursive mkdir of a drive root that is there (`D:\`)
 * fails with EPERM, so a folder that exists is never made again; a folder this
 * account may not create is a plain answer naming it.
 */
function ensureDirectory(dirPath: string): void {
  if (isExistingDirectory(dirPath)) return;
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch (error) {
    // Made meanwhile by someone else, or a root Node refused to make: it is there.
    if (isExistingDirectory(dirPath)) return;
    if (isFsAccessRefusal(error)) throw new AdeExpectedError(folderRefusalMessage(dirPath, error), "user", { cause: error });
    throw error;
  }
}

/**
 * Name the folder the refusal was about: the deepest one that is there, where
 * the new folder would have gone. A drive that is not there (`D:\projects` with
 * no `D:`) is named as missing.
 */
function folderRefusalMessage(dirPath: string, error: unknown): string {
  let existing = path.resolve((error as NodeJS.ErrnoException | null)?.path || dirPath);
  while (!isExistingDirectory(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return `${BRAND.NAME} can't find ${existing} on this computer. Pick another location.`;
    existing = parent;
  }
  return `${BRAND.NAME} can't create a folder in ${existing}. Pick another location.`;
}

type CloneTarget = {
  url: string;
  repo: GithubRepoSlug;
  parentDir: string;
  rootPath: string;
};

/** Where a clone of `input` lands, with the same checks and coded errors as the clone itself. */
async function resolveCloneTarget(input: CloneProjectInput): Promise<CloneTarget> {
  const url = (input.url ?? "").trim();
  if (!url) {
    throw codedError("Enter a GitHub repository URL.", "invalid_github_url");
  }
  const repo = await resolveGithubRemoteRepo(url);
  if (!repo) {
    throw codedError("Only GitHub repository URLs are supported.", "invalid_github_url");
  }
  const parentDir = (input.parentDir ?? "").trim();
  if (!parentDir.length) {
    throw new Error("Parent directory is required.");
  }
  const explicitName = (input.name ?? "").trim();
  const name = validateProjectName(explicitName.length > 0 ? explicitName : repo.repo);
  return { url, repo, parentDir, rootPath: path.join(parentDir, name) };
}

export type CloneRepositoryOptions = {
  /**
   * A folder that already holds a complete checkout of this repository is
   * the answer, with no clone. Without it, any folder there is `target_exists`.
   */
  reuseExistingCheckout?: boolean;
  /** Runs before a real clone only (not before a reuse or a join): a storage preflight. */
  beforeClone?: () => Promise<void>;
  /** Wraps a real clone only: a keep-awake hold. */
  wrapClone?: <T>(run: () => Promise<T>) => Promise<T>;
  /**
   * A DAEX Cloud computer's first setup: clone without file contents
   * (`cloneArgsFor`). Anywhere else, or where lazy fetches could not sign in,
   * the clone is a full one.
   */
  partialClone?: boolean;
  /**
   * Snapshot-born cloud computer metadata. When reusing a pre-warmed checkout
   * on a cloud computer, re-records the cloud git credential helper, fast-forwards
   * onto `origin/<default>`, re-initializes `.ade/`, and falls back to a fresh
   * clone if anything looks inconsistent.
   */
  snapshotSync?: SnapshotSyncInput | null;
  /** Called with delta sync metrics when a pre-warmed snapshot checkout was reused. */
  onSnapshotSync?: (result: SnapshotDeltaSyncResult) => void;
};

/** The wait before a partial clone's second try at recording its sign-in helper. */
const PARTIAL_CLONE_HELPER_RETRY_MS = 1_000;

/**
 * Clones running in this process, by target folder. Module-wide because every
 * caller (desktop IPC, phone, CLI, brain RPC) makes its own service, and two
 * clones into one folder would race: the loser's rollback deletes the
 * winner's folder mid-clone.
 */
const clonesInFlight = new Map<string, { repo: GithubRepoSlug; result: Promise<CloneProjectResult> }>();

/**
 * True when `rootPath` is itself a complete checkout whose `origin` is `repo`
 * (https, ssh or an alias, any case). A clone killed part-way is not one.
 */
async function isCompleteCheckoutOf(rootPath: string, repo: GithubRepoSlug, logger: Logger): Promise<boolean> {
  // Reads `rootPath/.git` only, so a plain folder inside another checkout never
  // answers with that checkout's origin.
  const origin = readGitConfigOriginUrl(rootPath);
  if (!githubRepoSlugsEqual(parseGithubRemoteUrl(canonicalGitOriginUrl(origin)), repo)) return false;
  // `git clone` writes HEAD before it checks files out; the index appears only
  // when the checkout finishes, and `index.lock` is there while it runs.
  const gitDir = resolveGitMetadataDirectory(rootPath);
  if (!gitDir || !fs.existsSync(path.join(gitDir, "index")) || fs.existsSync(path.join(gitDir, "index.lock"))) return false;
  try {
    const head = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: rootPath, timeoutMs: 10_000 });
    return head.exitCode === 0;
  } catch (error) {
    // A real checkout then answers target_exists; say why.
    logger.warn("project_scaffold.clone_reuse_check_failed", {
      rootPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function createProjectScaffoldService({
  logger,
  githubService,
}: {
  logger: Logger;
  githubService: GithubService;
}) {
  let cachedRepos: { tokenHash: string; expiresAt: number; repos: MyGitHubRepoSummary[] } | null = null;

  const LOCAL_DB_WARM_TIMEOUT_MS = 15_000;

  const throwGitInitTimeout = (stalled: boolean | undefined): never => {
    throw markExpected(
      new GitTimeoutError(
        "Creating the Git repository timed out. Check disk availability or Git setup and try again.",
        stalled === true,
      ),
      "environment",
    );
  };

  const warmLocalDatabase = async (rootPath: string, eventName: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const warmPromise = ensureProjectLocalDatabase(rootPath, logger);
    // Prevent an unhandled rejection if the timeout wins and warm-up rejects later.
    warmPromise.catch(() => undefined);
    try {
      await Promise.race([
        warmPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Local database warm-up timed out after ${LOCAL_DB_WARM_TIMEOUT_MS}ms.`)),
            LOCAL_DB_WARM_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } catch (dbErr) {
      logger.warn(eventName, {
        rootPath,
        error: dbErr instanceof Error ? dbErr.message : String(dbErr),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const createLocalProject = async (input: CreateProjectInput): Promise<CreateProjectResult> => {
    // Every path (IPC, RPC, phone sync) lands here, so the wire value is checked here.
    const template = readProjectStarterTemplate(input.template);
    if (template === null) throw codedError("Unknown project starter.", "invalid_template");
    const name = validateProjectName(input.name);
    const parentDir = (input.parentDir ?? "").trim();
    if (!parentDir.length) {
      throw new Error("Parent directory is required.");
    }

    const rootPath = path.join(parentDir, name);

    if (fs.existsSync(rootPath) && isDirectoryNonEmpty(rootPath)) {
      throw codedError("A folder already exists at that path.", "target_exists");
    }

    // Track whether WE created the dir so failures only roll back our own work.
    // Without this, a partial scaffold (git init or README write) leaves a
    // non-empty dir that the `target_exists` guard rejects on retry.
    const preexisted = fs.existsSync(rootPath);
    ensureDirectory(rootPath);

    try {
      const initRes = await runGit(["init", "--initial-branch=main"], { cwd: rootPath, timeoutMs: 15_000 });
      if (initRes.timedOut) throwGitInitTimeout(initRes.stalled);
      if (initRes.exitCode !== 0) {
        const fallbackInit = await runGit(["init"], { cwd: rootPath, timeoutMs: 15_000 });
        if (fallbackInit.timedOut) throwGitInitTimeout(fallbackInit.stalled);
        if (fallbackInit.exitCode !== 0) {
          const raw = fallbackInit.stderr.trim();
          throw gitCommandError(raw, `git init failed: ${redactGitOutput(raw) || `exit ${fallbackInit.exitCode}`}`);
        }
        const symbolicRef = await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], {
          cwd: rootPath,
          timeoutMs: 5_000,
        });
        if (symbolicRef.exitCode !== 0) {
          logger.warn("project_scaffold.symbolic_ref_failed", {
            rootPath,
            stderr: symbolicRef.stderr.trim(),
          });
        }
      }

      if (template === "blank") {
        fs.writeFileSync(path.join(rootPath, "README.md"), `# ${name}\n`, "utf8");
        fs.writeFileSync(path.join(rootPath, ".gitignore"), GITIGNORE_CONTENT, "utf8");
      } else {
        // Programmatic callers only (CLI, RPC); New Project in the app is always blank.
        await scaffoldProjectTemplate({ targetDir: rootPath, projectName: name, template });
      }
      initializeOrRepairAdeProject(rootPath, { logger, mode: "shared" });
      await warmLocalDatabase(rootPath, "project_scaffold.local_db_warm_failed");

      return { rootPath };
    } catch (err) {
      if (!preexisted) {
        try {
          fs.rmSync(rootPath, { recursive: true, force: true });
        } catch (cleanupErr) {
          logger.warn("project_scaffold.create_rollback_failed", {
            rootPath,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        }
      }
      throw err;
    }
  };

  /**
   * Clone `input` into its folder. A second clone into a folder whose clone
   * is still running waits for that one and gets the same folder (another
   * repository there is `target_exists`). `options` say what a real clone
   * needs; a join uses the running clone's.
   */
  const cloneRepository = async (
    input: CloneProjectInput,
    options: CloneRepositoryOptions = {},
  ): Promise<CloneProjectResult> => {
    const target = await resolveCloneTarget(input);
    return await joinOrClone(input, target, options, true);
  };

  const joinOrClone = async (
    input: CloneProjectInput,
    target: CloneTarget,
    options: CloneRepositoryOptions,
    retryAfterFailedJoin: boolean,
  ): Promise<CloneProjectResult> => {
    const key = pathKey(path.resolve(target.rootPath));
    const running = clonesInFlight.get(key);
    if (running) {
      if (!githubRepoSlugsEqual(running.repo, target.repo)) {
        throw codedError("A folder already exists at that path.", "target_exists");
      }
      if (!retryAfterFailedJoin) return await running.result;
      try {
        return await running.result;
      } catch (error) {
        // The joined clone failed with its own settings (another GitHub
        // sign-in, say). This request runs once with its own, and never again.
        logger.info("project_scaffold.clone_join_failed_retrying", {
          rootPath: target.rootPath,
          error: error instanceof Error ? error.message : String(error),
        });
        if (clonesInFlight.get(key) === running) clonesInFlight.delete(key);
        return await joinOrClone(input, target, options, false);
      }
    }
    const wrapClone = options.wrapClone ?? (<T,>(run: () => Promise<T>) => run());
    // No await between the lookup above and the set below, so two clones can't both start.
    const entry = {
      repo: target.repo,
      result: (async (): Promise<CloneProjectResult> => {
        if (options.reuseExistingCheckout) {
          if (await isCompleteCheckoutOf(target.rootPath, target.repo, logger)) {
            if (options.snapshotSync && isAdeCloudComputer()) {
              const credentialLauncher = cloudAdeLauncherPath(resolveMachineAdeDir());
              await recordCloudCredentialHelper(target.rootPath, credentialLauncher);
              const delta = await syncSnapshotCheckout(target.rootPath, {
                snapshotCommit: options.snapshotSync.commitSha ?? null,
                snapshotLockfileHash: options.snapshotSync.lockfileFingerprint ?? null,
                logger,
              });
              if (delta.ok) {
                initializeOrRepairAdeProject(target.rootPath, { logger, mode: "shared" });
                await warmLocalDatabase(target.rootPath, "project_scaffold.snapshot_local_db_warm_failed");
                options.onSnapshotSync?.(delta);
                return { rootPath: target.rootPath };
              }
              logger.warn("project_scaffold.snapshot_reuse_fallback_to_clone", {
                rootPath: target.rootPath,
                error: delta.error ?? "unknown",
              });
              fs.rmSync(target.rootPath, { recursive: true, force: true });
            } else {
              return { rootPath: target.rootPath };
            }
          } else if (options.snapshotSync && isAdeCloudComputer() && fs.existsSync(target.rootPath)) {
            logger.warn("project_scaffold.snapshot_incomplete_fallback_to_clone", { rootPath: target.rootPath });
            fs.rmSync(target.rootPath, { recursive: true, force: true });
          }
        }
        return await wrapClone(async () => {
          await options.beforeClone?.();
          return await cloneIntoTarget(input, target, options.partialClone === true);
        });
      })(),
    };
    clonesInFlight.set(key, entry);
    try {
      return await entry.result;
    } finally {
      // A failure is shared with whoever joined, then forgotten, so a retry clones again.
      if (clonesInFlight.get(key) === entry) clonesInFlight.delete(key);
    }
  };

  /**
   * Whether this computer has a GitHub sign-in git can use for this owner's
   * repository: environment, gh, the saved token, or the account's sign-ins
   * (the App sign-in only where the owner's installation lets it write).
   */
  const hasOwnGithubSignIn = async (owner: string | null): Promise<boolean> => {
    try {
      await githubService.getGitTransportTokenOrThrowAsync({ owner });
      return true;
    } catch (error) {
      logger.info("project_scaffold.clone_no_own_github_sign_in", { error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  };

  /**
   * On an ADE Cloud computer only: the clone's local config gets an empty
   * `credential.https://github.com.helper` (no system or global helper runs,
   * or stores ADE's token, for this clone), then `ade git credential` by its
   * launcher's absolute path, so a plain `git push` in a terminal there signs
   * in (`gitCredentialHelper.ts`). On a person's own computer nothing is
   * recorded: ADE's own git passes the token per command, and the person's
   * git setup works as in any repository. Best effort: a failure is logged.
   * True when the helper is recorded.
   */
  const recordCloudCredentialHelper = async (rootPath: string, launcher: string | null): Promise<boolean> => {
    if (!isAdeCloudComputer()) return false;
    if (!launcher) {
      logger.warn("project_scaffold.clone_credential_helper_skipped", { reason: "no_launcher" });
      return false;
    }
    const configure = (args: string[]) => runGit(["config", "--local", ...args], { cwd: rootPath, timeoutMs: 10_000 })
      .catch((error: unknown) => ({ exitCode: 1, stderr: error instanceof Error ? error.message : String(error) }));
    for (const [index, value] of ["", adeGitCredentialHelperValue(launcher)].entries()) {
      const result = await configure(["--add", ADE_GIT_CREDENTIAL_HELPER_KEY, value]);
      if (result.exitCode === 0) continue;
      logger.warn("project_scaffold.clone_credential_helper_failed", { step: index === 0 ? "reset" : "helper", error: redactGitOutput(String(result.stderr ?? "")).slice(0, 200) });
      // A reset with no helper after it would leave this clone with none at
      // all, not even the person's own: undo it (the clone is fresh, so these
      // entries are only ours).
      if (index > 0) {
        const undo = await configure(["--unset-all", ADE_GIT_CREDENTIAL_HELPER_KEY]);
        if (undo.exitCode !== 0) {
          logger.warn("project_scaffold.clone_credential_helper_undo_failed", { error: redactGitOutput(String(undo.stderr ?? "")).slice(0, 200) });
        }
      }
      return false;
    }
    return true;
  };

  const cloneIntoTarget = async (input: CloneProjectInput, target: CloneTarget, partialClone: boolean): Promise<CloneProjectResult> => {
    const { url, parentDir, rootPath } = target;

    if (fs.existsSync(rootPath) && isDirectoryNonEmpty(rootPath)) {
      throw codedError("A folder already exists at that path.", "target_exists");
    }

    ensureDirectory(parentDir);

    // `git clone` may create rootPath and partially populate it before failing
    // (auth prompt aborted, network drop, signature check). Without rollback,
    // the partial dir trips `target_exists` on retry. Only clean up dirs we
    // created ourselves.
    const preexistedRoot = fs.existsSync(rootPath);

    // Inject the available GitHub token via http.extraheader so private-repo
    // clones work in environments without a system credential helper. Using
    // the basic-auth shape (x-access-token:<token>) is the GitHub-recommended
    // form and avoids leaking the token via the URL in process listings.
    // A header from another computer (`input.githubAuthHeader`, a one-shot
    // clone sent here) is used for this clone only and never stored here.
    let authHeader = (input.githubAuthHeader ?? "").trim();
    const borrowedHeader = authHeader.length > 0;
    if (!authHeader) {
      try {
        const storedToken = await githubService.getGitTransportTokenOrThrowAsync({ owner: githubHttpsRemoteOwner(url) });
        const basic = Buffer.from(`x-access-token:${storedToken}`, "utf8").toString("base64");
        authHeader = `basic ${basic}`;
      } catch {
        authHeader = "";
      }
    }

    // The header goes to this one command through Git's config environment
    // (Git 2.31+, the same on every platform), never as `git clone -c …`:
    // that form saves it in the new repository's .git/config, where any
    // process, agent or copy of the folder can read the token. It also stays
    // out of the command line that process listings show. The empty entry
    // first resets a global header, so GitHub never sees two. Later, ADE's
    // own fetch and push pass this computer's token the same way
    // (`runGitWithGithubAuthFallback`); a computer with none of its own has
    // nothing to pass, which the result says (`githubSignInMissing`).
    const cloneEnv: NodeJS.ProcessEnv = authHeader ? githubAuthHeaderGitEnv(authHeader) : {};
    const credentialLauncher = isAdeCloudComputer() ? cloudAdeLauncherPath(resolveMachineAdeDir()) : null;
    const cloneArgs = cloneArgsFor({ url, rootPath, partialClone, credentialLauncher });
    const partial = cloneArgs.includes(PARTIAL_CLONE_FILTER);
    if (partialClone) logger.info("project_scaffold.clone_mode", { partial, ...(partial ? {} : { reason: "no_credential_helper" }) });

    /** Runs one `git clone`; a failure throws with its closed kind recorded. */
    const runClone = async (args: string[]): Promise<void> => {
      const cloneRes = await runGit(args, {
        cwd: parentDir,
        timeoutMs: 5 * 60_000,
        env: cloneEnv,
      });
      if (cloneRes.timedOut) {
        // Git's output then is only "Cloning into '…'…", which says nothing.
        const error = markExpected(new GitTimeoutError(CLONE_TIMEOUT_MESSAGE, cloneRes.stalled === true), "network");
        cloneFailureKinds.set(error, "timeout");
        throw error;
      }
      if (cloneRes.exitCode !== 0) {
        // `gitCommandError` scrubs git's text (it repeats the clone URL, query
        // and all), adds the sign-in hint, and marks an unreachable remote expected.
        const raw = cloneRes.stderr.trim() || `git clone failed (exit ${cloneRes.exitCode})`;
        const error = gitCommandError(raw);
        const signIn = isGitRemoteSignInFailure(raw);
        if (signIn && !expectedErrorKind(error)) markExpected(error, "user");
        cloneFailureKinds.set(error, signIn ? "auth" : expectedErrorKind(error) === "network" ? "network" : "other");
        throw error;
      }
    };

    try {
      await runClone(cloneArgs);

      let helperRecorded = await recordCloudCredentialHelper(rootPath, credentialLauncher);
      if (partial && !helperRecorded) {
        // Usually a moment's `.git/config.lock`: one more try.
        await new Promise((resolve) => setTimeout(resolve, PARTIAL_CLONE_HELPER_RETRY_MS));
        helperRecorded = await recordCloudCredentialHelper(rootPath, credentialLauncher);
      }
      if (partial && !helperRecorded) {
        // A partial copy fetches the file contents it lacks later, as they are
        // read, and the clone's sign-in lasted one command: with no helper a
        // private repository's would fail. Clone it whole instead.
        logger.warn("project_scaffold.partial_clone_without_credential_helper", { rootPath, fallback: "full_clone" });
        fs.rmSync(rootPath, { recursive: true, force: true });
        await runClone(cloneArgsFor({ url, rootPath, partialClone: false, credentialLauncher }));
        await recordCloudCredentialHelper(rootPath, credentialLauncher);
      } else if (partial) {
        // Cloned with no checkout: the lane's worktree will be the one checkout.
        await finishLeanClone(rootPath, cloneEnv, logger);
      }

      initializeOrRepairAdeProject(rootPath, { logger, mode: "shared" });
      await warmLocalDatabase(rootPath, "project_scaffold.clone_local_db_warm_failed");

      // Cloned with another computer's header: without a sign-in of its own,
      // this computer's fetch and push won't sign in. The caller says so.
      if (borrowedHeader && !await hasOwnGithubSignIn(githubHttpsRemoteOwner(url))) return { rootPath, githubSignInMissing: true };
      return { rootPath };
    } catch (err) {
      if (!preexistedRoot) {
        try {
          fs.rmSync(rootPath, { recursive: true, force: true });
        } catch (cleanupErr) {
          logger.warn("project_scaffold.clone_rollback_failed", {
            rootPath,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        }
      }
      throw err;
    }
  };

  const listMyGitHubRepos = async (input: ListMyGitHubReposInput): Promise<ListMyGitHubReposResult> => {
    let token: string;
    try {
      token = await githubService.getReadTokenOrThrowAsync();
    } catch (err) {
      const wrapped = new Error("GitHub is not connected. Run gh auth login or add a PAT in Settings.") as Error & { code?: string };
      wrapped.code = "github_not_connected";
      (wrapped as any).cause = err;
      throw wrapped;
    }

    const tokenHash = hashToken(token);
    const now = Date.now();
    let repos: MyGitHubRepoSummary[];
    if (cachedRepos && cachedRepos.tokenHash === tokenHash && cachedRepos.expiresAt > now) {
      repos = cachedRepos.repos;
    } else {
      const collected: MyGitHubRepoSummary[] = [];
      const perPage = 100;
      const maxPages = 5;
      for (let page = 1; page <= maxPages; page += 1) {
        const { data } = await githubService.apiRequest<Array<Record<string, unknown>>>({
          method: "GET",
          path: "/user/repos",
          query: {
            per_page: perPage,
            sort: "pushed",
            affiliation: "owner,collaborator,organization_member",
            page,
          },
        });
        const items = Array.isArray(data) ? data : [];
        for (const item of items) {
          const owner = (item.owner as Record<string, unknown> | undefined)?.login;
          const fullName = item.full_name;
          const repoName = item.name;
          if (typeof owner !== "string" || typeof fullName !== "string" || typeof repoName !== "string") {
            continue;
          }
          collected.push({
            owner,
            name: repoName,
            fullName,
            isPrivate: Boolean(item.private),
            pushedAt: typeof item.pushed_at === "string" ? item.pushed_at : null,
            defaultBranch: typeof item.default_branch === "string" ? item.default_branch : "main",
            htmlUrl: typeof item.html_url === "string" ? item.html_url : "",
            cloneUrl: typeof item.clone_url === "string" ? item.clone_url : "",
            sshUrl: typeof item.ssh_url === "string" ? item.ssh_url : "",
          });
        }
        if (items.length < perPage) break;
      }
      repos = collected;
      cachedRepos = { tokenHash, expiresAt: now + REPO_LIST_CACHE_TTL_MS, repos };
    }

    const search = (input.search ?? "").trim().toLowerCase();
    const filtered = search.length > 0
      ? repos.filter((r) => r.fullName.toLowerCase().includes(search))
      : repos;

    return { repos: filtered };
  };

  const getDefaultParentDir = (recentProjects: { rootPath: string }[]): string => {
    const first = recentProjects?.[0]?.rootPath;
    if (typeof first === "string" && first.length > 0) {
      return path.dirname(first);
    }
    return path.join(os.homedir(), "Projects");
  };

  return {
    createLocalProject,
    cloneRepository,
    listMyGitHubRepos,
    getDefaultParentDir,
  };
}

export type ProjectScaffoldService = ReturnType<typeof createProjectScaffoldService>;
