/**
 * DAEX Verify's decisions, as pure functions: whether a pull request is reviewed, where,
 * what that computer may hold, and when the shared snapshot may be made again. The server
 * decides with them and the engine checks again with them before it runs anything.
 */
import { cloudSizeIdOf, type CloudSizeId } from "../cloudTiers";
import type { VerifyCloudShape, VerifyIngressEvent, VerifyMachineTarget, VerifyRepoConfig, VerifySandboxPolicy, VerifySnapshotPiggyback, VerifySnapshotRefreshPolicy } from "./verifyTypes";

/**
 * Whether `value` matches a glob: `*` is anything but `/`, `**` anything, `**` + `/` any folders or none.
 * Walks the value once per piece of the pattern, so no pattern can make it slow the way a RegExp can be.
 */
export function verifyGlobMatches(pattern: string, value: string): boolean {
  let row: boolean[] = [true, ...new Array<boolean>(value.length).fill(false)];
  for (const piece of pattern.match(/\*\*\/|\*\*|\*|[^*]/g) ?? []) {
    let open = false;
    row = row.map((reached, at) => {
      if (piece.length === 1 && piece !== "*") return at > 0 && row[at - 1]! && value[at - 1] === piece;
      if (piece === "*" && at > 0 && value[at - 1] === "/") open = false;
      const before = open;
      open ||= reached;
      return piece === "**/" ? reached || (before && value[at - 1] === "/") : open;
    });
  }
  return row[value.length]!;
}

/** A pattern without a `/` names a file in any folder (`*.md`), as in `.gitignore`. */
const pathMatches = (pattern: string, path: string): boolean =>
  verifyGlobMatches(pattern, path) || (!pattern.includes("/") && verifyGlobMatches(pattern, path.slice(path.lastIndexOf("/") + 1)));
const anyOf = (patterns: readonly string[], value: string, matches = verifyGlobMatches): boolean => patterns.some((pattern) => matches(pattern, value));
const named = (names: readonly string[], value: string | null): boolean => value !== null && names.some((name) => name.toLowerCase() === value.toLowerCase());

/** Whether the repository's rules name files, so the pull request's file list is needed to decide. */
export const verifyNeedsPaths = ({ filters, computeConfig }: VerifyRepoConfig): boolean =>
  Boolean(filters.pathInclude.length || filters.pathExclude.length || computeConfig.pathBasedMachines.length);

export const verifyReviewedPaths = (paths: readonly string[], { pathInclude, pathExclude }: VerifyRepoConfig["filters"]): string[] =>
  paths.filter((path) => (!pathInclude.length || anyOf(pathInclude, path, pathMatches)) && !anyOf(pathExclude, path, pathMatches));

/**
 * DAEX Cloud Verify runs on ephemeral, single-run, zero-token disposable sandboxes
 * (`apps/account-directory/src/cloud/verifyCloudRunner.ts`) that are never hydrated with
 * the account's personal GitHub token or password vault and are destroyed immediately on
 * completion, cancellation, error, or timeout.
 */
export const VERIFY_CLOUD_COMPUTERS = true;

/** Offered DAEX Cloud Linux sizes eligible for disposable Verify runners (never retired legacy shapes). */
const VERIFY_OFFERED_CLOUD_SIZES: ReadonlySet<CloudSizeId> = new Set([
  "small", "medium", "large", "xlarge",
  "c-4x16", "c-4x32", "vm-2x8", "vm-8x32",
]);

/** Whether a Cloud Verify shape is offered and supported. */
export function isSupportedVerifyCloudShape(shape: VerifyCloudShape): boolean {
  if (shape.kind === "full_vm" || shape.kind === "mac") return true;
  const canonical = cloudSizeIdOf(shape.size);
  return canonical !== null && VERIFY_OFFERED_CLOUD_SIZES.has(canonical);
}

/** Why this repository can't be turned on with its computers, or null. */
export function verifyComputeRefusal({ computeConfig }: VerifyRepoConfig): string | null {
  const targets = [computeConfig.target, ...computeConfig.pathBasedMachines.map((entry) => entry.target)];
  for (const target of targets) {
    const shape = target.kind === "cloud" ? target.shape : target.cloudFallback ?? null;
    if (!shape) continue;
    if (!VERIFY_CLOUD_COMPUTERS) return "Verify can't run on DAEX Cloud yet. Pick one of your own computers.";
    if (!isSupportedVerifyCloudShape(shape)) return "That DAEX Cloud size is not available for Verify. Pick another size.";
  }
  return null;
}

/** Where a run goes: the first computer named for a changed file, else the repository's. */
export function verifyTargetFor({ computeConfig }: VerifyRepoConfig, changedPaths: readonly string[] | undefined): VerifyMachineTarget {
  return computeConfig.pathBasedMachines.find((entry) => changedPaths?.some((path) => anyOf(entry.paths, path, pathMatches)))?.target ?? computeConfig.target;
}

export type VerifyDecision = { run: true } | { run: false; reason: string };
const no = (reason: string): VerifyDecision => ({ run: false, reason });

/**
 * Whether an event on a pull request starts a review. `comment` (`@daex verify` by someone
 * with write access) and `manual` (the owner, in DAEX) are a person asking: the trigger and the
 * filters are for what starts by itself, so only the fork policy applies to them.
 */
export function verifyRunDecision(
  config: VerifyRepoConfig,
  event: Pick<VerifyIngressEvent, "author" | "authorIsBot" | "draft" | "isFork" | "headRef" | "baseRef" | "labels" | "changedPaths"> & { kind: VerifyIngressEvent["kind"] | "manual" },
): VerifyDecision {
  const { filters } = config;
  if (!config.enabled) return no("Verify is off for this repository.");
  if (event.isFork && filters.forkPolicy === "skip") return no("Verify does not review pull requests from forks of this repository.");
  if (event.kind === "comment" || event.kind === "manual") return { run: true };
  if (event.kind === "closed") return no("The pull request is closed.");
  if (event.isFork && filters.forkPolicy === "maintainer_trigger") return no("A pull request from a fork waits for a maintainer to comment “@daex verify”.");
  if (config.trigger === "manual_only") return no("Verify runs only when someone asks.");
  if (event.draft && (config.trigger === "ready_for_review" || filters.ignoreDrafts)) return no("The pull request is a draft.");
  if (event.authorIsBot && filters.ignoreBots) return no("A bot opened this pull request.");
  if (filters.authors.length && !named(filters.authors, event.author)) return no("Its author is not on this repository's list.");
  if (filters.branches.length && !anyOf(filters.branches, event.headRef)) return no("Its branch is not on this repository's list.");
  if (filters.targetBranches.length && !anyOf(filters.targetBranches, event.baseRef)) return no("Its target branch is not on this repository's list.");
  if (filters.labels.length && !event.labels.some((label) => named(filters.labels, label))) return no("It has none of this repository's labels.");
  if (event.changedPaths && !verifyReviewedPaths(event.changedPaths, filters).length) return no("It changes no file that Verify reviews here.");
  return { run: true };
}

/**
 * What the computer of a run may hold. It never gets a personal GitHub token or anything from the
 * personal vault: the server posts the review. The app's own secrets reach only code from the
 * repository itself. Nothing in a fork is run, only read: anyone can open one.
 */
export function verifySandboxPolicy(config: VerifyRepoConfig, { isFork }: { isFork: boolean }): VerifySandboxPolicy {
  return {
    personalGithubToken: false,
    personalVault: false,
    secretNames: isFork ? [] : [...config.environmentConfig.verifySecretNames],
    runsCode: !isFork,
  };
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether a Verify computer may make the repository's shared snapshot again. Every later cloud
 * computer of the account starts from that disk, so it is only ever taken from a clean checkout of
 * the default branch on a computer that never checked out a pull request.
 */
export function verifyMayRefreshSnapshot(
  policy: VerifySnapshotRefreshPolicy,
  at: VerifySnapshotPiggyback,
  { commitDrift, lastRefreshAt, now }: { commitDrift: number; lastRefreshAt: number | null; now: number },
): VerifyDecision {
  if (at.untrustedCodeSeen) return no("This computer has checked out a pull request.");
  if (!at.defaultBranch || at.branch !== at.defaultBranch || !at.clean) return no("The checkout is not a clean default branch.");
  if (policy === "manual") return no("The snapshot is refreshed by hand.");
  if (!at.lockfileChanged && at.commitsBehind < commitDrift) return no("The snapshot is recent enough.");
  if (policy === "weekly" && lastRefreshAt !== null && now - lastRefreshAt < WEEK_MS) return no("The snapshot was refreshed this week.");
  return { run: true };
}
