import { ensureDirectory, hasCompleteCheckout } from "./projectScaffoldService";
import { hasLocalBranch } from "../git/branchSafety";
import { runGit } from "../git/git";
import { GIT_ORIGIN_READ_ENV, gitSaysNoOrigin } from "../github/gitConfigOrigin";
import { canonicalGitOriginUrl, resolveCanonicalGitOrigin } from "../github/githubSshAlias";
import { renameRetryingOnWindowsAsync } from "../state/durableFile";
import type { Logger } from "../logging/logger";
import { readProjectSnapshot } from "./accountProjectMetadata";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readCheckoutOrigins } from "./recentProjectSummary";
import { accountProjectAtOlderAddress } from "./repoProjectResolver";
import { readLinkedWorktreeParentRoot } from "./worktreeParent";
import { browseProjectDirectories } from "./projectBrowserService";
import { absoluteFolder, getDefaultFolder, setDefaultFolder } from "./defaultProjectsFolder";
import { isInsideTempFolder, pathKey } from "../shared/pathCompare";
import { accountProjectOriginUrl, type AccountProjectView } from "../../../shared/accountProject";
import { parseCodeHostRemote, canonicalCloneUrl } from "../../../shared/codeHost";
import { isDaexCredentialRefusal } from "../../../shared/codedError";
import { expectedErrorKind } from "../../../shared/expectedError";
import type { CloneProjectInput, CloneProjectResult } from "../../../shared/types";
import { isDaexCloneUrl, type CopyPlan, type CopyRequest, type CopyStatus, type EnsureCopyRequest } from "../../../shared/projectCopyPlan";
import type { ProductAnalyticsSurface, ProjectCopyOutcome } from "../../../shared/types/productAnalytics";
import type { FeatureAnalytics } from "../analytics/featureProductAnalytics";

export interface ProjectCopyRegistry {
  readonly path: string;
  list(options?: { skipOrigins?: boolean }): Array<{ rootPath: string; gitOriginUrl?: string | null }>;
  add(
    rootPath: string,
    options?: { catalogVisibility: "recent"; registrationSource: "desktop" },
  ): { projectId: string; displayName: string };
}

export type ReadAccountProjectsFn = (home: string, accountUserId: string | null) => AccountProjectView[];

type Clone = (input: CloneProjectInput) => Promise<CloneProjectResult>;
type Plan = CopyPlan & {
  owner: string | null;
  request: CopyRequest;
  key: string;
  url: string;
  parent: string;
  aliases: Set<string>;
  /** The account project the plan found by an older address of it (`accountProjectAtOlderAddress`), else null. */
  olderAddressOf: string | null;
};
type Job = {
  owner: string | null;
  state: CopyStatus;
  consumers: Set<string>;
  done: Promise<void>;
  error?: unknown;
};

// A brain serves both machine RPC and paired controllers. Neither the current
// tab nor a project runtime owns a transfer.
const plans = new Map<string, Plan>();
const running = new Map<string, Job>();
const jobs = new Map<string, Job>();
const requests = new Map<string, Job>();

function readCachedAccountProjects(home: string, accountUserId: string | null): AccountProjectView[] {
  const snapshot = readProjectSnapshot(home, accountUserId);
  return Object.values(snapshot?.projects ?? {}).filter(
    (project) => project && project.removedAt === null && project.mergedInto === null,
  );
}

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

/**
 * A finished copy of a project that had no commit then: the branch that Git
 * sets up as a clone's last step is there, and has no commit. The project can
 * have work by now, from another computer, also fetched or in a lane here.
 */
async function isCopyOfEmptyProject(folder: string): Promise<boolean> {
  if (await stat(path.join(folder, ".git", "index.lock"))) return false;
  const read = async (args: string[]) => {
    const result = await runGit(args, { cwd: folder, timeoutMs: 10_000 });
    if (result.timedOut) throw new Error("Git gave no answer.");
    return result;
  };
  const branch = /^refs\/heads\/(.+)$/.exec((await read(["symbolic-ref", "--quiet", "HEAD"])).stdout.trim())?.[1];
  // A damaged branch throws, and is no finished copy.
  if (!branch || await hasLocalBranch(folder, branch).catch(() => true)) return false;
  return (await read(["config", "--local", "--get", `branch.${branch}.merge`])).exitCode === 0;
}

/**
 * Whether `folder` is a finished copy of the project. Throws when Git, or ssh
 * for an alias, gives no answer: a "no" then would make a second copy.
 */
async function matches(folder: string, aliases: Set<string>) {
  const dir = await stat(folder);
  if (!dir?.isDirectory() || (process.getuid && dir.uid !== process.getuid())) return false;
  const git = path.join(folder, ".git");
  if (!(await stat(git))?.isDirectory() || !(await stat(path.join(git, "config")))?.isFile()
    || !(await stat(path.join(git, "HEAD")))?.isFile()) return false;
  // Only Git can answer for an origin in an included file or per-worktree config.
  let url = (await readCheckoutOrigins(folder)).simple;
  if (!url) {
    const read = await runGit(["remote", "get-url", "origin"], { cwd: folder, timeoutMs: 5_000, env: GIT_ORIGIN_READ_ENV });
    if (read.exitCode !== 0 && !read.timedOut && (gitSaysNoOrigin(read, folder) || /not a git repository/i.test(read.stderr))) return false;
    if (read.exitCode !== 0 || read.stdoutTruncated) throw new Error("Git gave no answer.");
    url = read.stdout.trim();
  }
  const { url: address, lookupFailed } = resolveCanonicalGitOrigin(url);
  const origin = parseCodeHostRemote(address);
  if (!origin || !aliases.has(origin.repoKey)) {
    // An ssh alias stands for a host, never for another owner or name: an address with neither of this project's is another project.
    const repo = /([^/:]+\/[^/:]+?)(?:\.git)?\/*$/.exec(url)?.[1]?.toLowerCase();
    if (lookupFailed && (!repo || [...aliases].some((alias) => alias.toLowerCase().endsWith(`/${repo}`)))) throw new Error("ssh gave no answer.");
    return false;
  }
  return await hasCompleteCheckout(folder, undefined, true) || await isCopyOfEmptyProject(folder);
}

async function findNearby(parents: Set<string>, aliases: Set<string>) {
  const found = new Set<string>();
  let incomplete = false;
  /** A folder that gave no answer. */
  let unread: string | null = null;
  const seen = new Set<string>();
  for (const parent of parents) {
    if (isInsideTempFolder(parent) || pathKey(parent) === pathKey(os.homedir()) || path.dirname(parent) === parent) continue;
    try {
      if (!(await stat(parent))?.isDirectory()) continue;
      const real = await fs.realpath(parent);
      if (seen.has(pathKey(real))) continue;
      if (seen.size >= 21) { incomplete = true; break; }
      seen.add(pathKey(real));
      const children: string[] = [];
      for await (const entry of await fs.opendir(real)) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        if (children.length >= 250) { incomplete = true; break; }
        children.push(path.join(real, entry.name));
      }
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (children.length) {
          const dir = children.pop()!;
          if (await matches(dir, aliases).catch(() => { incomplete = true; unread ??= dir; return false; })) found.add(dir);
        }
      }));
    } catch { incomplete = true; }
  }
  return { found: [...found], incomplete, unread };
}

function validName(name: string) {
  if (!name || /^[.]{1,2}$|[\\/\0]/.test(name) || (process.platform === "win32" &&
    /[<>:"|?*]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name))) throw new Error("Choose a valid project folder name.");
  return name;
}

export function createProjectCopyService(deps: {
  registry: ProjectCopyRegistry;
  user: () => string | null;
  clone: Clone;
  /** Brings a folder that is here already up to date, before it is registered. Never one that is a project here: a chat or a person can work in it. */
  refresh?: Clone;
  readAccountProjects?: ReadAccountProjectsFn;
  analytics?: FeatureAnalytics | null;
  analyticsSurface?: ProductAnalyticsSurface;
  logger?: Pick<Logger, "warn">;
}) {
  const { registry, user, clone, refresh, readAccountProjects = readCachedAccountProjects, analytics, analyticsSurface = "api", logger } = deps;
  const captureCopyOutcome = (outcome: ProjectCopyOutcome, durationMs: number): void => {
    analytics?.captureInternal({
      event: "ade_feature_used",
      surface: analyticsSurface,
      dedupeKey: `project_copy:${outcome}:${Math.floor(Date.now() / 60_000)}`,
      minimumIntervalMs: 5_000,
      properties: {
        feature: "projects",
        action: "project_copy",
        outcome,
        duration_ms: Math.max(0, Math.round(durationMs)),
      },
    });
  };
  const home = typeof registry.path === "string" && registry.path.length > 0
    ? path.dirname(registry.path)
    : path.join(os.homedir(), ".ade");
  /**
   * `planned`: a check of a plan made before. It keeps the project that plan
   * found, or none: the account's list, or a lookup, can come in meanwhile.
   */
  function source(request: CopyRequest, planned?: Pick<Plan, "olderAddressOf">) {
    const owner = user();
    const asked = request.source && "accountProjectId" in request.source ? request.source.accountProjectId : request.accountProjectId;
    const explicit = request.source && "explicitCloneUrl" in request.source ? request.source.explicitCloneUrl : null;
    const rows = readAccountProjects(home, owner);
    const given = parseCodeHostRemote(canonicalGitOriginUrl(explicit));
    const current = asked ? undefined : rows.find((p) => p.repoKey === given?.repoKey);
    // Not with `refresh`: it brings a saved copy up to date only at the address that was asked for.
    const olderAddressOf = planned ? planned.olderAddressOf
      : asked || current || refresh ? null : accountProjectAtOlderAddress(rows, given)?.id ?? null;
    const id = asked || olderAddressOf;
    const row = id ? rows.find((p) => p.id === id) : current;
    if (id && !row) throw new Error("Refresh this computer's project list and try again.");
    if (row?.storageKind === "local") throw new Error("Publish to GitHub on the original computer first.");
    const ref = row ? parseCodeHostRemote(accountProjectOriginUrl(row)) : given;
    // A provisioned computer can receive its first launch before its first
    // project heartbeat. The Git token endpoint verifies account ownership.
    const hosted = ref?.kind === "daex" && (row || (owner && isDaexCloneUrl(explicit)));
    if (!ref || !(ref.kind === "github" || hosted)) throw new Error("Choose a project on your account or a GitHub repository.");
    const aliases = new Set([ref.repoKey, ...(row?.aliases ?? [])]);
    // Not the row's id: on a new cloud computer the account's list comes in between the plan and the copy.
    const key = JSON.stringify([home, owner, ref.repoKey]);
    const ssh = explicit?.trim();
    if (ssh && /^(?:git@|ssh:\/\/)/i.test(ssh)
      && !/^(?:git@[a-z0-9_.-]+:|ssh:\/\/(?:git@)?[a-z0-9_.-]+(?::\d+)?\/)[a-z0-9_.-]+\/[a-z0-9_.-]+\/?$/i.test(ssh)) {
      throw new Error("Invalid GitHub SSH repository URL.");
    }
    const sshAddress = ssh && /^(?:git@|ssh:\/\/)/i.test(ssh) && given?.kind === "github" && ref.kind === "github" ? ssh : null;
    const url = sshAddress && given?.repoKey === ref.repoKey ? sshAddress
      // The current address, still over the ssh host that was asked for.
      : sshAddress && olderAddressOf ? sshAddress.replace(/[^/:]+\/[^/]+\/?$/, `${ref.path}.git`)
        : canonicalCloneUrl(ref)!;
    return { owner, key, aliases, olderAddressOf, url, name: validName(request.projectName?.trim() || row?.name || ref.name) };
  }
  async function planCopy(request: CopyRequest): Promise<CopyPlan> {
    const { owner, key, url, name, aliases, olderAddressOf } = source(request);
    if (request.parentOverride && request.exactDestination) throw new Error("Choose one destination.");
    const exact = request.exactDestination ? absoluteFolder(request.exactDestination) : null;
    if (exact) validName(path.basename(exact));
    const fallback = await getDefaultFolder(home);
    const parent = exact ? path.dirname(exact) : request.parentOverride ? absoluteFolder(request.parentOverride) : fallback;
    const canonical = await fs.realpath(parent).catch(async (error) => {
      if (error.code !== "ENOENT" || parent !== path.join(os.homedir(), "Projects")) throw new Error("Folder unavailable. Check the drive or choose another folder.");
      return path.join(await fs.realpath(os.homedir()), "Projects");
    });
    const target = path.join(canonical, exact ? path.basename(exact) : name);
    const finish = (placement: CopyPlan["placement"], displayPath: string, paths: string[] = [], reason: string | null = null) => {
      const plan: CopyPlan = { placement, displayPath, matches: paths, reason, planId: randomUUID(),
        expiresAt: Date.now() + 10 * 60_000, foundMatchPath: placement === "found" ? displayPath : null };
      for (const [id, old] of plans) if (old.expiresAt <= Date.now()) plans.delete(id);
      if (plans.size >= 512) plans.delete(plans.keys().next().value!);
      plans.set(plan.planId, { ...plan, key, owner, request, url, parent: canonical, aliases, olderAddressOf });
      return plan;
    };
    const records = registry.list({ skipOrigins: true });
    const parents = new Set<string>();
    let unavailable = false;
    for (const record of records) {
      const known = aliases.has(parseCodeHostRemote(canonicalGitOriginUrl(record.gitOriginUrl))?.repoKey ?? "");
      if (known && (!exact || pathKey(record.rootPath) === pathKey(target))) {
        if (await matches(record.rootPath, aliases).catch(() => false)) return finish("registered", record.rootPath);
        // A Git worktree is no copy to use, and its main folder may be a project nobody opened: look beside that.
        const main = await readLinkedWorktreeParentRoot(record.rootPath);
        if (!main || !(await stat(main).catch(() => null))?.isDirectory()) unavailable = true;
        else if (parents.size < 21) parents.add(path.dirname(main));
      }
      if (parents.size < 21 && (await stat(record.rootPath).catch(() => {
        logger?.warn("project_copy.registry_stat_failed");
        return null;
      }))?.isDirectory()) parents.add(path.dirname(record.rootPath));
    }
    const atTarget = await matches(target, aliases).catch(() => null);
    if (atTarget) return finish("found", target, [target]);
    if (atTarget === null) return finish("blocked", target, [], "Couldn't read the Git address of the folder that is there. Try again, or choose another folder.");
    if (!exact && !request.parentOverride) {
      parents.add(fallback);
      const scan = await findNearby(parents, aliases);
      if (scan.incomplete) logger?.warn("project_copy.nearby_scan_incomplete");
      if (scan.found.length === 1) return finish("found", scan.found[0]!, scan.found);
      if (scan.found.length > 1) return finish("choose", target, scan.found, "Choose an existing project folder.");
      if (unavailable || scan.incomplete) return finish("blocked", target, [], unavailable
        ? "The existing folder is unavailable. Check the drive or choose a folder."
        : scan.unread
          ? `Couldn't read the Git address of ${scan.unread}, so it may be this project. Repair or move that folder, or choose a folder to continue.`
          : "More folders may exist. Choose a folder to continue.");
    }
    let next = target;
    for (let suffix = 2; await stat(next); suffix++) {
      if (exact || request.parentOverride || suffix > 1000) return finish("blocked", target, [], "That folder already exists. Choose another folder.");
      next = target + "-" + suffix;
    }
    return finish("clone", next);
  }

  function jobFor(jobId: string) {
    const job = jobs.get(jobId);
    if (!job || job.owner !== user()) throw new Error("Copy unavailable. Check this computer again.");
    return job;
  }

  function ensureCopy(input: EnsureCopyRequest, executor = clone) {
    const plan = plans.get(input.planId);
    if (!plan || plan.owner !== user() || source(plan.request, plan).key !== plan.key) throw new Error("Check the project again.");
    const requestId = input.requestId || input.planId;
    const token = JSON.stringify([plan.key, requestId]);
    const existing = requests.get(token);
    if (existing) return existing;
    if (plan.expiresAt <= Date.now()) throw new Error("The folder preview expired. Check again.");
    if (plan.placement === "blocked" || (plan.placement === "choose" && !input.chosenMatch)) throw new Error(plan.reason || "Choose a folder.");
    if (input.chosenMatch && !plan.matches.includes(input.chosenMatch)) throw new Error("Check this folder again.");
    const root = input.chosenMatch || plan.displayPath;
    const joined = running.get(plan.key);
    if (joined) {
      if (pathKey(joined.state.displayPath) !== pathKey(root)) throw new Error("A copy is already in progress in another folder.");
      joined.consumers.add(token);
      requests.set(token, joined);
      return joined;
    }
    const job: Job = { owner: plan.owner, consumers: new Set([token]), done: Promise.resolve(),
      state: { jobId: randomUUID(), stage: "checking", sequence: 0, displayPath: root } };
    const update = (stage: CopyStatus["stage"], patch: Partial<CopyStatus> = {}) => {
      job.state = { ...job.state, ...patch, stage, sequence: job.state.sequence + 1 };
    };
    const check = () => {
      if (job.state.stage === "cancelled" || user() !== plan.owner || source(plan.request, plan).url !== plan.url) throw new Error("Project changed. Check again.");
    };
    running.set(plan.key, job);
    requests.set(token, job);
    jobs.set(job.state.jobId, job);
    const startedAt = Date.now();
    job.done = (async () => {
      let result: CloneProjectResult = { rootPath: root };
      if (plan.placement === "clone") {
        ensureDirectory(plan.parent);
        if (pathKey(await fs.realpath(plan.parent)) !== pathKey(plan.parent) || await stat(root)) throw new Error("The destination changed. Check again.");
        check();
        update("copying");
        const stage = await fs.mkdtemp(path.join(plan.parent, ".daex-copy-"));
        try {
          const copied = await executor({ url: plan.url, parentDir: stage, name: path.basename(root) });
          check();
          if (!(await matches(copied.rootPath, plan.aliases)) || await stat(root) || pathKey(await fs.realpath(plan.parent)) !== pathKey(plan.parent)) {
            throw new Error("Could not verify the copy. Check the destination.");
          }
          check();
          update("setting_up");
          await renameRetryingOnWindowsAsync(copied.rootPath, root, async () => {
            check();
            if (await stat(root) || pathKey(await fs.realpath(plan.parent)) !== pathKey(plan.parent)) {
              throw new Error("The destination changed. Check again.");
            }
            return true;
          });
          result = { ...copied, rootPath: root };
        } finally {
          await fs.rm(stage, { recursive: true, force: true }).catch(() => logger?.warn("project_copy.cleanup_failed"));
        }
      } else if (refresh && plan.placement === "found") {
        update("setting_up");
        await refresh({ url: plan.url, parentDir: path.dirname(root), name: path.basename(root) });
      }
      if (!(await matches(root, plan.aliases))) throw new Error("The existing checkout changed. Check again.");
      check();
      const record = registry.add(root, { catalogVisibility: "recent", registrationSource: "desktop" });
      update("ready", { result: { ...result, projectId: record.projectId, displayName: record.displayName } });
      const outcome: ProjectCopyOutcome = plan.placement === "registered"
        ? "registered"
        : plan.placement === "clone"
          ? "clone"
          : "found";
      captureCopyOutcome(outcome, Date.now() - startedAt);
    })().catch((error) => {
      job.error = error;
      if (job.state.stage !== "cancelled") {
        const refused = isDaexCredentialRefusal(error);
        logger?.warn("project_copy.failed", { placement: plan.placement, kind: refused ? "credential_refused" : expectedErrorKind(error) ?? "other" });
        update("failed", { reason: refused ? error.message : "Couldn't copy the project. Check access, disk space and the destination." });
        captureCopyOutcome("failed", Date.now() - startedAt);
      }
    }).finally(() => {
      running.delete(plan.key);
      setTimeout(() => {
        jobs.delete(job.state.jobId);
        for (const key of job.consumers) requests.delete(key);
      }, 30 * 60_000).unref();
    });
    return job;
  }
  return {
    async command(action: string, args: Record<string, unknown>) {
      switch (action) {
        case "projects.getDefaultFolder": return getDefaultFolder(home);
        case "projects.setDefaultFolder": return setDefaultFolder(args.dir as string | null, home);
        case "projects.browseFolders": return browseProjectDirectories(args);
        case "projects.planCopy": return planCopy(args);
        case "projects.executeCopy":
        case "projects.ensureCopy": return ensureCopy(args as EnsureCopyRequest).state;
        case "projects.copyStatus": return jobFor(String(args.jobId)).state;
        case "projects.cancelCopy": {
          const job = jobFor(String(args.jobId));
          if (job.consumers.size === 1 && ["checking", "copying"].includes(job.state.stage)) {
            job.state = { ...job.state, stage: "cancelled", sequence: job.state.sequence + 1 };
          }
          return job.state;
        }
        default: throw new Error("Unsupported project operation.");
      }
    },
    async legacy(input: CloneProjectInput, executor = clone): Promise<CloneProjectResult> {
      const plan = await planCopy({ source: { explicitCloneUrl: input.url }, projectName: input.name, parentOverride: input.parentDir || null });
      const job = ensureCopy({ planId: plan.planId }, (next) => executor({ ...next, githubAuthHeader: input.githubAuthHeader }));
      await job.done;
      if (!job.state.result) throw job.error ?? new Error("Copy cancelled.");
      const { rootPath, githubSignInMissing } = job.state.result;
      return { rootPath, ...(githubSignInMissing ? { githubSignInMissing } : {}) };
    },
  };
}
