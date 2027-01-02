import { createHash } from "node:crypto";
import type {
  GitHubAuthFailure,
  GitHubCredentialCapability,
  GitHubCredentialSource,
  GitHubCredentialState,
  GitHubRateLimitState,
  GitHubRepoRef,
  GitHubRequestBudget,
} from "../../../shared/types";
import {
  githubRateLimitResetAtMs,
  githubRateLimitRetryAtMs,
  isGithubPrimaryRateLimit,
  readGitHubRateLimitState,
} from "./githubRateLimit";
import { noteGithubCredentialAnswered, noteGithubCredentialRefused } from "./githubReadWatch";
import {
  GITHUB_OPERATION_CREDENTIAL_PRECEDENCE,
  githubOperationCredentialCapabilities,
  type GithubOperationCredentialCapability,
} from "../../../shared/githubOperationCredential";

const FALLBACK_COOLDOWN_MS = 5 * 60_000;
const SECONDARY_RATE_LIMIT_COOLDOWN_MS = 60_000;
// A GitHub 5xx deliberately gets NO cooldown. Cooldowns here are consulted by
// every operation path (githubRawRequest, githubRequest, readAuthToken), not
// just background probes, so parking a credential after one transient 502 would
// fail the user's next merge or PR read locally, without a request, for the
// whole window. The credential is not the problem, so it must stay usable the
// instant GitHub recovers.
const REPOSITORY_ACCESS_TTL_MS = 2 * 60_000;
export const GITHUB_BACKGROUND_RATE_LIMIT_RESERVE = 500;
/**
 * How recent a recorded failure must be for {@link githubRequestBudget} to
 * report its kind.
 *
 * A failure is otherwise cleared only by a success on the SAME credential and
 * resource, so a permanently-bad one (a stale `GITHUB_TOKEN`, a revoked PAT, a
 * fork the App cannot see) keeps its kind for the life of the process while
 * ADE happily serves every request from the next credential in the chain. The
 * budget is read unscoped, so that stale kind would become the process-wide
 * answer and push every project's poll ladder onto the longer base on a
 * perfectly healthy GitHub. Callers read the budget immediately after a failure
 * they just observed, so a window a little wider than their refresh cadence is
 * all the kind needs to be useful.
 */
const REQUEST_BUDGET_FAILURE_FRESHNESS_MS = 90_000;

export type GithubCredentialCandidate = {
  source: GitHubCredentialSource;
  token: string;
  capabilities: readonly GithubOperationCredentialCapability[];
  userLogin?: string | null;
};

type CredentialResourceHealth = {
  failure: GitHubAuthFailure | null;
  rateLimit: GitHubRateLimitState | null;
  cooldownUntilMs: number;
  /** When {@link failure} was recorded. Zero when there is no failure. */
  failureAtMs: number;
};

// Success can clear a rejection on the same resource, but cannot erase an
// independent quota refusal or the shared REST/GraphQL wait.
type HealthKey = `bucket:${string}` | `invalid:${string}` | "secondary";

type CredentialHealth = {
  resources: Map<HealthKey, CredentialResourceHealth>;
  userLogin: string | null;
  /**
   * The GitHub user id the credential acts as, when GitHub has named it (a
   * spent quota says "rate limit exceeded for user ID <n>"). Two tokens with
   * no known login are still known to share a quota once both have said so.
   */
  userId?: string | null;
};

const healthByTokenDigest = new Map<string, CredentialHealth>();
const repositoryAccessByTokenAndRepo = new Map<string, {
  accessible: boolean;
  expiresAtMs: number;
}>();

export function githubCredentialTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function githubCredentialInventoryKey(
  candidates: readonly GithubCredentialCandidate[],
): string {
  return candidates
    .map((candidate) => `${candidate.source}:${githubCredentialTokenDigest(candidate.token)}`)
    .join("|");
}

function repositoryAccessKey(
  candidate: GithubCredentialCandidate,
  repo: GitHubRepoRef,
): string {
  return `${githubCredentialTokenDigest(candidate.token)}:${repo.owner.trim().toLowerCase()}/${repo.name.trim().toLowerCase()}`;
}

export function githubCredentialRepositoryAccess(
  candidate: GithubCredentialCandidate,
  repo: GitHubRepoRef,
  nowMs = Date.now(),
): boolean | null {
  const key = repositoryAccessKey(candidate, repo);
  const entry = repositoryAccessByTokenAndRepo.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    repositoryAccessByTokenAndRepo.delete(key);
    return null;
  }
  return entry.accessible;
}

export function recordGithubCredentialRepositoryAccess(
  candidate: GithubCredentialCandidate,
  repo: GitHubRepoRef,
  accessible: boolean,
  nowMs = Date.now(),
): void {
  repositoryAccessByTokenAndRepo.set(repositoryAccessKey(candidate, repo), {
    accessible,
    expiresAtMs: nowMs + REPOSITORY_ACCESS_TTL_MS,
  });
}

/** The user id GitHub names in a refusal ("... for user ID 31745423."), or null. */
export function githubUserIdFromMessage(message: string | null | undefined): string | null {
  return /\buser ID (\d+)/i.exec(message ?? "")?.[1] ?? null;
}

/**
 * Who a credential acts as on GitHub, as far as ADE knows: `token:<digest>`
 * always, `login:<login>` and `id:<user id>` once GitHub has named them.
 * Compare two only with `knownSameGithubUser` / `knownDifferentGithubUsers`.
 */
export type GithubCredentialKeys = readonly string[];

export function githubCredentialKeys(candidate: GithubCredentialCandidate): GithubCredentialKeys {
  const health = healthFor(candidate);
  const login = normalizedLogin(candidate.userLogin ?? health?.userLogin);
  const userId = health?.userId ?? null;
  return [
    `token:${githubCredentialTokenDigest(candidate.token)}`,
    ...(login ? [`login:${login}`] : []),
    ...(userId ? [`id:${userId}`] : []),
  ];
}

const keyOf = (keys: GithubCredentialKeys, kind: "token" | "login" | "id"): string | null =>
  keys.find((key) => key.startsWith(`${kind}:`)) ?? null;

/*
 * The two questions below each answer true only when ADE is sure, so with
 * too little known both answer false. The user id decides when both carry
 * one, else the login.
 */

/**
 * Known to be the same GitHub user: the same token, or the same user id or
 * login. A saved answer is replayed only to the same user, so an unknown one
 * is never the same.
 */
export function knownSameGithubUser(left: GithubCredentialKeys, right: GithubCredentialKeys): boolean {
  const token = keyOf(left, "token");
  if (token && token === keyOf(right, "token")) return true;
  const [leftId, rightId] = [keyOf(left, "id"), keyOf(right, "id")];
  if (leftId && rightId) return leftId === rightId;
  const [leftLogin, rightLogin] = [keyOf(left, "login"), keyOf(right, "login")];
  return Boolean(leftLogin && rightLogin && leftLogin === rightLogin);
}

/**
 * Known to be different GitHub users. A spent quota belongs to the user, so
 * another credential is worth trying only when it is known to be someone
 * else: an unknown one on the same machine is, in practice, the same person
 * (gh, a pasted token, the environment).
 */
export function knownDifferentGithubUsers(left: GithubCredentialKeys, right: GithubCredentialKeys): boolean {
  const [leftId, rightId] = [keyOf(left, "id"), keyOf(right, "id")];
  if (leftId && rightId) return leftId !== rightId;
  const [leftLogin, rightLogin] = [keyOf(left, "login"), keyOf(right, "login")];
  return Boolean(leftLogin && rightLogin && leftLogin !== rightLogin);
}

function normalizedLogin(login: string | null | undefined): string | null {
  const value = login?.trim().toLowerCase() ?? "";
  return value || null;
}

function healthFor(candidate: GithubCredentialCandidate): CredentialHealth | null {
  return healthByTokenDigest.get(githubCredentialTokenDigest(candidate.token)) ?? null;
}

function rateLimitResource(rateLimit: GitHubRateLimitState | null): string {
  return rateLimit?.resource?.trim().toLowerCase() || "unknown";
}

export function registerGithubCredentialIdentity(
  candidate: GithubCredentialCandidate,
  userLogin: string | null,
): void {
  const digest = githubCredentialTokenDigest(candidate.token);
  const existing = healthByTokenDigest.get(digest);
  healthByTokenDigest.set(digest, {
    resources: new Map(existing?.resources ?? []),
    userLogin: normalizedLogin(userLogin ?? candidate.userLogin),
    userId: existing?.userId ?? null,
  });
}

export function recordGithubCredentialSuccess(
  candidate: GithubCredentialCandidate,
  headers: Pick<Headers, "get">,
  userLogin?: string | null,
): GitHubRateLimitState | null {
  const rateLimit = readGitHubRateLimitState(headers);
  recordGithubCredentialProbeSuccess(candidate, rateLimit, userLogin ?? null);
  noteGithubCredentialAnswered(githubCredentialKeys(candidate));
  return rateLimit;
}

export function recordGithubCredentialProbeSuccess(
  candidate: GithubCredentialCandidate,
  rateLimit: GitHubRateLimitState | null,
  userLogin: string | null,
): void {
  const digest = githubCredentialTokenDigest(candidate.token);
  const existing = healthByTokenDigest.get(digest);
  const resources = new Map(existing?.resources);
  const resource = rateLimitResource(rateLimit);
  const key = `bucket:${resource}` as const;
  const current = resources.get(key);
  const nowMs = Date.now();
  const resolvedLogin = normalizedLogin(userLogin ?? candidate.userLogin ?? existing?.userLogin);
  const resolvedUserId = existing?.userId ?? null;
  resources.delete(`invalid:${resource}`);
  const quota = reconcileQuota(current?.rateLimit, rateLimit, nowMs);
  // A request already in flight can answer after a newer quota refusal.
  if (current?.failure?.kind === "rate_limited" && current.cooldownUntilMs > nowMs) {
    resources.set(key, { ...current, rateLimit: quota });
    healthByTokenDigest.set(digest, { resources, userLogin: resolvedLogin, userId: resolvedUserId });
    return;
  }
  const secondaryActive = (resources.get("secondary")?.cooldownUntilMs ?? 0) > nowMs;
  const resetAtMs = githubRateLimitResetAtMs(quota);
  if (secondaryActive && quota?.remaining === 0 && resetAtMs != null && resetAtMs > nowMs) {
    // An in-flight success spent the last request after a secondary refusal
    // had already arrived: park the spent bucket like the reverse arrival order.
    const cooldownUntilMs = Math.max(nowMs + SECONDARY_RATE_LIMIT_COOLDOWN_MS, resetAtMs);
    const failure: GitHubAuthFailure = {
      kind: "rate_limited",
      message: "API rate limit exceeded",
      retryAt: new Date(cooldownUntilMs).toISOString(),
    };
    resources.set(key, { failure, rateLimit: quota, cooldownUntilMs, failureAtMs: nowMs });
    healthByTokenDigest.set(digest, { resources, userLogin: resolvedLogin, userId: resolvedUserId });
    propagateSpentUserQuota({
      digest,
      userLogin: resolvedLogin,
      userId: resolvedUserId,
      key,
      failure,
      cooldownUntilMs,
      nowMs,
      rateLimit: quota,
    });
    return;
  }
  resources.set(key, {
    failure: null,
    rateLimit: quota,
    cooldownUntilMs: 0,
    failureAtMs: 0,
  });
  healthByTokenDigest.set(digest, {
    resources,
    userLogin: resolvedLogin,
    userId: resolvedUserId,
  });
}

/** Preserve a stronger active refusal as a unit. In particular, a later
 * transport error must neither lift a cooldown nor make its original reason
 * look recent again to the request budget. */
function reconcileCooldown(
  current: CredentialResourceHealth | undefined,
  failure: GitHubAuthFailure,
  cooldownUntilMs: number,
  nowMs: number,
  rateLimit: GitHubRateLimitState | null,
): CredentialResourceHealth {
  const reconciledQuota = reconcileQuota(current?.rateLimit, rateLimit, nowMs);
  if (current?.failure && current.cooldownUntilMs > nowMs && current.cooldownUntilMs > cooldownUntilMs) {
    return { ...current, rateLimit: reconciledQuota };
  }
  return {
    failure,
    rateLimit: reconciledQuota,
    cooldownUntilMs,
    failureAtMs: nowMs,
  };
}

/** Concurrent replies can arrive out of order. Only a new quota window
 * can replenish remaining requests. Partial headers cannot undo a reserve. */
function reconcileQuota(
  previous: GitHubRateLimitState | null | undefined,
  reported: GitHubRateLimitState | null,
  nowMs: number,
): GitHubRateLimitState | null {
  if (!reported) return previous ?? null;
  if (!previous) return reported;
  const previousReset = githubRateLimitResetAtMs(previous) ?? 0;
  if (previousReset <= nowMs) return reported;
  const reset = githubRateLimitResetAtMs(reported);
  if (reset != null && reset !== previousReset) return reset > previousReset ? reported : previous;
  if (reported.remaining == null
    || (previous.remaining != null && previous.remaining < reported.remaining)) return previous;
  return {
    ...reported,
    limit: reported.limit ?? previous.limit,
    resetAt: reported.resetAt ?? previous.resetAt,
  };
}

/**
 * GitHub App user tokens, OAuth tokens, and PATs used on behalf of the same
 * account share the user's primary quota. Once GitHub reports that quota as
 * exhausted, stop every credential already known to represent that account.
 * A refusal that names the user ("for user ID <n>") is the primary quota
 * too, even when the response carried no `x-ratelimit-remaining: 0`.
 */
function propagateSpentUserQuota(args: {
  digest: string;
  userLogin: string | null;
  userId: string | null;
  key: HealthKey;
  failure: GitHubAuthFailure;
  cooldownUntilMs: number;
  nowMs: number;
  rateLimit: GitHubRateLimitState | null;
}): void {
  const spentUserQuota = args.rateLimit?.remaining === 0
    || githubUserIdFromMessage(args.failure.message) != null;
  if ((!args.userLogin && !args.userId) || !spentUserQuota) return;
  for (const [candidateDigest, candidateHealth] of healthByTokenDigest) {
    if (candidateDigest === args.digest) continue;
    const sameLogin = Boolean(args.userLogin) && candidateHealth.userLogin === args.userLogin;
    const sameId = Boolean(args.userId) && candidateHealth.userId === args.userId;
    if (!sameLogin && !sameId) continue;
    const other = candidateHealth.resources;
    const otherCurrent = other.get(args.key);
    if (
      otherCurrent?.failure?.kind === "rate_limited"
      && otherCurrent.cooldownUntilMs > args.nowMs
      && otherCurrent.cooldownUntilMs >= args.cooldownUntilMs
    ) {
      other.set(args.key, {
        ...otherCurrent,
        rateLimit: reconcileQuota(otherCurrent.rateLimit, args.rateLimit, args.nowMs),
      });
    } else {
      other.set(
        args.key,
        reconcileCooldown(otherCurrent, args.failure, args.cooldownUntilMs, args.nowMs, args.rateLimit),
      );
    }
  }
}

function recordGithubFailure(
  candidate: GithubCredentialCandidate,
  failure: GitHubAuthFailure,
  rateLimit: GitHubRateLimitState | null,
  fallbackMs: number,
): void {
  const nowMs = Date.now();
  const digest = githubCredentialTokenDigest(candidate.token);
  const existing = healthByTokenDigest.get(digest);
  const userLogin = normalizedLogin(candidate.userLogin ?? existing?.userLogin);
  const userId = githubUserIdFromMessage(failure.message) ?? existing?.userId ?? null;
  const resources = new Map(existing?.resources);
  const resource = rateLimitResource(rateLimit);
  const key = `bucket:${resource}` as const;
  const current = resources.get(key);
  healthByTokenDigest.set(digest, { resources, userLogin, userId });

  if (failure.kind !== "rate_limited") {
    const cooldownUntilMs = fallbackMs ? nowMs + fallbackMs : 0;
    // A token rejection also gates Git transport. Its lifetime must not
    // depend on which resource reported it or who spent the user's quota.
    const rejectionKey = `invalid:${resource}` as const;
    const rejected = resources.get(rejectionKey);
    if (failure.kind === "invalid_token") {
      resources.set(rejectionKey, reconcileCooldown(rejected, failure, cooldownUntilMs, nowMs, rateLimit));
    } else if (!rejected || rejected.cooldownUntilMs <= nowMs) {
      resources.set(key, reconcileCooldown(current, failure, cooldownUntilMs, nowMs, rateLimit));
    }
    return;
  }
  noteGithubCredentialRefused(githubCredentialKeys(candidate));
  const floor = nowMs + SECONDARY_RATE_LIMIT_COOLDOWN_MS;
  const retryAt = githubRateLimitRetryAtMs(failure, rateLimit);
  const secondary = !isGithubPrimaryRateLimit(failure.message, rateLimit);
  let existingPrimary: { entry: CredentialResourceHealth; failure: GitHubAuthFailure } | null = null;
  if (secondary) {
    // REST and GraphQL wait together. Only the bucket that answered owns
    // its remaining quota and hourly reset, even during the shared wait.
    const until = Math.max(floor, retryAt ?? 0);
    const shared = { ...failure, retryAt: new Date(until).toISOString() };
    resources.set("secondary", reconcileCooldown(resources.get("secondary"), shared, until, nowMs, null));
    if (!rateLimit) return;
    const quota = reconcileQuota(current?.rateLimit, rateLimit, nowMs);
    if (quota?.remaining !== 0) {
      resources.set(key, {
        failure: current?.failure ?? null,
        failureAtMs: current?.failureAtMs ?? 0,
        cooldownUntilMs: current?.cooldownUntilMs ?? 0,
        rateLimit: quota,
      });
      return;
    }
    // After the shared wait, callers may fall back to the other API.
    rateLimit = quota;
    if (
      current?.failure?.kind === "rate_limited"
      && current.cooldownUntilMs > nowMs
      && (githubRateLimitResetAtMs(quota) ?? 0) <= current.cooldownUntilMs
    ) {
      existingPrimary = { entry: current, failure: current.failure };
    } else {
      failure = { ...failure, message: "API rate limit exceeded" };
    }
  } else if (rateLimit?.remaining === 0 && !rateLimit.resetAt) {
    rateLimit = reconcileQuota(current?.rateLimit, rateLimit, nowMs);
  }
  const cooldownUntilMs = existingPrimary
    ? existingPrimary.entry.cooldownUntilMs
    : Math.max(floor, githubRateLimitResetAtMs(rateLimit) ?? 0, secondary ? 0 : retryAt ?? 0);
  if (existingPrimary) {
    // Do not restamp an existing primary refusal when only the shared wait
    // changed, but still update its reconciled quota and propagate to peers.
    failure = existingPrimary.failure;
    resources.set(key, { ...existingPrimary.entry, rateLimit });
  } else {
    failure = { ...failure, retryAt: new Date(cooldownUntilMs).toISOString() };
    resources.set(key, reconcileCooldown(current, failure, cooldownUntilMs, nowMs, rateLimit));
  }

  propagateSpentUserQuota({
    digest,
    userLogin,
    userId,
    key,
    failure,
    cooldownUntilMs,
    nowMs,
    rateLimit,
  });
}

export function recordGithubCredentialFailure(
  candidate: GithubCredentialCandidate,
  failure: GitHubAuthFailure,
  rateLimit: GitHubRateLimitState | null,
): void {
  const park = failure.kind === "invalid_token" || failure.kind === "permission_denied";
  recordGithubFailure(candidate, failure, rateLimit, park ? FALLBACK_COOLDOWN_MS : 0);
}

export function recordGithubOperationFailure(
  candidate: GithubCredentialCandidate,
  failure: GitHubAuthFailure,
  rateLimit: GitHubRateLimitState | null,
): void {
  recordGithubFailure(candidate, failure, rateLimit, failure.kind === "invalid_token" ? FALLBACK_COOLDOWN_MS : 0);
}

/** Why a credential is not being sent right now, and the quota GitHub reported with it. */
export type GithubCooldown = { failure: GitHubAuthFailure; rateLimit: GitHubRateLimitState | null };

/** A queued request whose credential started cooling down while it waited for a slot. */
export class GithubCooledWhileQueuedError extends Error {
  constructor(readonly cooldown: GithubCooldown) {
    super(cooldown.failure.message);
  }
}

export function checkGithubCooldownBeforeSend(
  candidate: GithubCredentialCandidate,
  resource: string,
  options?: { rateLimitOnly?: boolean },
): void {
  const cooldown = options?.rateLimitOnly
    ? githubCredentialRateLimitCooldown(candidate, Date.now(), { resource })
    : githubCredentialCooldown(candidate, Date.now(), { resource });
  if (cooldown) throw new GithubCooledWhileQueuedError(cooldown);
}

function githubCredentialCooldownMatching(
  candidate: GithubCredentialCandidate,
  nowMs = Date.now(),
  options: { resource?: string | null } = {},
  matches: (failure: GitHubAuthFailure) => boolean,
): GithubCooldown | null {
  const health = healthFor(candidate);
  if (!health) return null;
  const requestedResource = options.resource?.trim().toLowerCase() || null;
  const entries = requestedResource
    ? [...health.resources.entries()]
        .filter(([resource, entry]) => (
          resource === `bucket:${requestedResource}`
          || resource === "secondary"
          || resource === "bucket:unknown"
          // A rejected token is unusable for every GitHub resource, while
          // rate-limit buckets remain scoped to the resource GitHub reported.
          || entry.failure?.kind === "invalid_token"
        ))
        .map(([, entry]) => entry)
    : [...health.resources.values()];
  const cooling = entries
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(
      entry?.failure
      && entry.cooldownUntilMs > nowMs
      && matches(entry.failure),
    ))
    .sort((left, right) => right.cooldownUntilMs - left.cooldownUntilMs)[0];
  if (!cooling?.failure) return null;
  // Skipped for a spent quota: the read was refused for this credential.
  if (cooling.failure.kind === "rate_limited") noteGithubCredentialRefused(githubCredentialKeys(candidate));
  return { failure: cooling.failure, rateLimit: cooling.rateLimit };
}

export function githubCredentialCooldown(
  candidate: GithubCredentialCandidate,
  nowMs = Date.now(),
  options: { resource?: string | null } = {},
): GithubCooldown | null {
  return githubCredentialCooldownMatching(candidate, nowMs, options, () => true);
}

export function githubCredentialRateLimitCooldown(
  candidate: GithubCredentialCandidate,
  nowMs = Date.now(),
  options: { resource?: string | null } = {},
): GithubCooldown | null {
  return githubCredentialCooldownMatching(
    candidate,
    nowMs,
    options,
    (failure) => failure.kind === "rate_limited",
  );
}

export function githubCredentialNonRateLimitCooldown(
  candidate: GithubCredentialCandidate,
  nowMs = Date.now(),
  options: { resource?: string | null } = {},
): GithubCooldown | null {
  return githubCredentialCooldownMatching(
    candidate,
    nowMs,
    options,
    (failure) => failure.kind !== "rate_limited",
  );
}

export function clearGithubCredentialHealth(token?: string): void {
  if (token) {
    const digest = githubCredentialTokenDigest(token);
    healthByTokenDigest.delete(digest);
    for (const key of repositoryAccessByTokenAndRepo.keys()) {
      if (key.startsWith(`${digest}:`)) repositoryAccessByTokenAndRepo.delete(key);
    }
    return;
  }
  healthByTokenDigest.clear();
  repositoryAccessByTokenAndRepo.clear();
}

export function githubCredentialStates(args: {
  candidates: readonly GithubCredentialCandidate[];
  availableSources: ReadonlySet<GitHubCredentialSource>;
  sourceFailures: ReadonlyMap<GitHubCredentialSource, {
    authFailure: GitHubAuthFailure;
    rateLimit: GitHubRateLimitState | null;
  }>;
  activeReadSource: GitHubCredentialSource | null;
  activeWriteSource: Exclude<GitHubCredentialSource, "app"> | null;
}): GitHubCredentialState[] {
  const bySource = new Map(args.candidates.map((candidate) => [candidate.source, candidate]));
  const sources: readonly GitHubCredentialSource[] = GITHUB_OPERATION_CREDENTIAL_PRECEDENCE;
  return sources.map((source) => {
    const candidate = bySource.get(source) ?? null;
    const health = candidate ? healthFor(candidate) : null;
    const cooling = candidate ? githubCredentialCooldown(candidate) : null;
    const sourceFailure = args.sourceFailures.get(source) ?? null;
    // Settings shows read/write; `issue-write` is an operation detail.
    const capabilities = githubOperationCredentialCapabilities(source)
      .filter((capability): capability is GitHubCredentialCapability => capability !== "issue-write");
    const activeFor: GitHubCredentialCapability[] = [];
    if (args.activeReadSource === source) activeFor.push("read");
    if (args.activeWriteSource === source) activeFor.push("write");
    let state: GitHubCredentialState["state"] = "unavailable";
    if (args.availableSources.has(source)) state = "ready";
    if (cooling || sourceFailure) state = "cooldown";
    if (activeFor.length > 0) state = "active";
    return {
      source,
      available: args.availableSources.has(source),
      capabilities,
      activeFor,
      state,
      failure: cooling?.failure ?? sourceFailure?.authFailure ?? null,
      rateLimit: cooling?.rateLimit
        ?? [...(health?.resources.values() ?? [])].find((entry) => entry.rateLimit)?.rateLimit
        ?? sourceFailure?.rateLimit
        ?? null,
    };
  });
}

/**
 * Whether a quota bucket is one PR reads actually spend from. Search has its
 * own small independent bucket and must never pause PR refresh; `unknown` only
 * counts when the reported limit is large enough to be a primary bucket.
 */
function protectsPullRequestReads(
  resource: HealthKey,
  rateLimit: GitHubRateLimitState | null,
): boolean {
  return resource === "bucket:core"
    || resource === "bucket:graphql"
    || (resource === "bucket:unknown" && (rateLimit?.limit ?? 0) >= 1_000);
}

function healthEntriesFor(
  candidates?: readonly GithubCredentialCandidate[],
): CredentialHealth[] {
  return candidates
    ? candidates
        .map((candidate) => healthFor(candidate))
        .filter((health): health is CredentialHealth => health != null)
    : [...healthByTokenDigest.values()];
}

export function githubBackgroundRequestPauseUntilMs(
  nowMs = Date.now(),
  candidates?: readonly GithubCredentialCandidate[],
): number | null {
  let pauseUntilMs: number | null = null;
  for (const health of healthEntriesFor(candidates)) {
    for (const [resource, resourceHealth] of health.resources) {
      const rateLimit = resourceHealth.rateLimit;
      if (!protectsPullRequestReads(resource, rateLimit)) continue;
      const remaining = rateLimit?.remaining;
      const resetAt = rateLimit?.resetAt ? Date.parse(rateLimit.resetAt) : NaN;
      if (remaining == null || remaining > GITHUB_BACKGROUND_RATE_LIMIT_RESERVE) continue;
      if (!Number.isFinite(resetAt) || resetAt <= nowMs) continue;
      pauseUntilMs = Math.max(pauseUntilMs ?? 0, resetAt);
    }
  }
  return pauseUntilMs;
}

/**
 * Rank of a failure kind by how long a stand-down it justifies.
 *
 * Contract with `ladderBaseMs` in
 * `renderer/components/prs/state/githubPollGovernor.ts`: the budget reports the
 * worst kind currently recorded, and "worst" has to mean the same thing in both
 * modules or a multi-credential chain reports the kind that asks for the
 * *shorter* wait. Change one, change both.
 */
const REQUEST_BUDGET_FAILURE_SEVERITY: Record<GitHubAuthFailure["kind"], number> = {
  rate_limited: 6,
  service_unavailable: 5,
  invalid_token: 4,
  permission_denied: 3,
  network: 2,
  unknown: 1,
  // Last: ADE renewing its own credential is the one "failure" here that GitHub
  // never refused, and it clears in seconds. Any real refusal outranks it.
  renewing: 0,
};

/**
 * The reserve and the worst recorded failure kind, for automatic GitHub readers
 * deciding their cadence before spending a request.
 *
 * Takes no credential inventory, and that is load-bearing rather than a
 * shortcut: resolving one can shell out to `gh auth token`, decrypt the
 * credential store (a PowerShell subprocess under DPAPI on Windows), or refresh
 * an expired App user token *over the network* — and this runs on a timer and
 * again on every failed poll group, during exactly the outage it exists to
 * survive. Reading every credential this process knows rather than one
 * project's is also the safe direction: the primary quota is per-account, so
 * over-throttling is conservative and under-throttling is the bug. It matches
 * `prPollingService`, which calls `githubBackgroundRequestPauseUntilMs()`
 * unscoped for the same reason.
 */
export function githubRequestBudget(
  nowMs = Date.now(),
  candidates?: readonly GithubCredentialCandidate[],
): GitHubRequestBudget {
  const pauseUntilMs = githubBackgroundRequestPauseUntilMs(nowMs, candidates);
  let failure: GitHubAuthFailure | null = null;
  let retryUntilMs = 0;
  for (const health of healthEntriesFor(candidates)) {
    for (const [resource, resourceHealth] of health.resources) {
      // Deliberately NOT `protectsPullRequestReads`. That filter exists to stop
      // the tiny `search` bucket from pausing PR refresh, and its `limit >= 1000`
      // clause makes it a statement about a quota bucket. A failure kind is a
      // statement about GitHub, and the failures that matter most here — a hung
      // request, a DNS failure, an edge 5xx — carry no `x-ratelimit-*` headers
      // at all, so they land under `unknown` with no limit and were being
      // dropped. That left the classified ladder inert for exactly the outage
      // shape it was written for: the governor saw `failureKind: null` and held
      // a flat 30-second rung instead of climbing to the five-minute ceiling.
      if (resource === "bucket:search" || resource === "invalid:search") continue;
      if (resourceHealth.failure?.kind === "rate_limited" && resourceHealth.cooldownUntilMs <= nowMs) continue;
      const current = nowMs - resourceHealth.failureAtMs <= REQUEST_BUDGET_FAILURE_FRESHNESS_MS
        ? resourceHealth.failure
        : null;
      if (
        current
        && (
          !failure
          || REQUEST_BUDGET_FAILURE_SEVERITY[current.kind]
            > REQUEST_BUDGET_FAILURE_SEVERITY[failure.kind]
          || (current.kind === "rate_limited" && failure.kind === "rate_limited"
            && resourceHealth.cooldownUntilMs > retryUntilMs)
        )
      ) {
        failure = current;
        retryUntilMs = resourceHealth.cooldownUntilMs;
      }
    }
  }
  return {
    pausedUntil: pauseUntilMs == null ? null : new Date(pauseUntilMs).toISOString(),
    failureKind: failure?.kind ?? null,
    retryAt: failure?.retryAt ?? null,
  };
}
