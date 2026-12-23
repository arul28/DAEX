import { useSyncExternalStore } from "react";
import { codedError } from "../../../shared/codedError";
import { BRAND } from "../../../shared/brand";
import { classifyGithubDirectResponse } from "../../../shared/github/directClient";
import type { WebCreateGithubRepoResult } from "../../../shared/types";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * What GitHub's answers to a browser's repository create mean, and the
 * creates whose answer never came. A create GitHub did not confirm may have
 * made the repository: it is looked up before the same create is sent again
 * (the iPhone's `github_repo_create_unconfirmed`).
 */

/** GitHub did not confirm the create. The next try looks for the repository first. */
export const GITHUB_REPO_UNCONFIRMED_CODE = "github_repo_create_unconfirmed";
/** The look found nothing: the next try creates the repository. */
export const GITHUB_REPO_NOT_FOUND_CODE = "github_repo_create_not_found";
export const GITHUB_RATE_LIMITED_CODE = "github_rate_limited";

export type PendingGithubRepo = {
  accountUserId: string;
  owner: string;
  name: string;
  isPrivate: boolean;
  /** The create fills a repository the person made: found but still empty means it did not happen. */
  existingEmptyRepo: boolean;
  /** Original GitHub repository id recorded before initializing an existing empty repository. */
  repoId?: number;
  /** Operation-specific marker embedded in our initial README commit trailer so recovery never adopts a foreign commit. */
  initMarker?: string;
  /** `not_found`: a look found no repository, so a create may be sent. */
  state: "unconfirmed" | "not_found";
};

const STORAGE_KEY = "ade.web.pendingGithubRepos.v1";
const pending = new Map<string, PendingGithubRepo>();
const listeners = new Set<() => void>();
let restored = false;

function keyOf(repo: Pick<PendingGithubRepo, "accountUserId" | "owner" | "name">): string {
  return `${repo.accountUserId}\n${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}`;
}

function isPendingRepo(value: unknown): value is PendingGithubRepo {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.accountUserId === "string" && row.accountUserId.length > 0
    && typeof row.owner === "string" && typeof row.name === "string"
    && typeof row.isPrivate === "boolean" && typeof row.existingEmptyRepo === "boolean"
    && (row.repoId === undefined || (typeof row.repoId === "number" && Number.isSafeInteger(row.repoId) && row.repoId > 0))
    && (row.initMarker === undefined || (typeof row.initMarker === "string" && row.initMarker.length > 0))
    && (row.state === "unconfirmed" || row.state === "not_found");
}

/** This tab's own storage: it survives a reload, and never a sign-out (`registerAccountOwnedCache`). */
function restore(): void {
  if (restored) return;
  restored = true;
  try {
    const rows: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "[]");
    for (const row of Array.isArray(rows) ? rows : []) if (isPendingRepo(row)) pending.set(keyOf(row), row);
  } catch {
    // Blocked or unreadable storage: creates made since the page loaded are still known.
  }
}

function save(): void {
  try {
    if (pending.size === 0) window.sessionStorage.removeItem(STORAGE_KEY);
    else window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...pending.values()]));
  } catch {
    // Kept in memory for this page.
  }
  for (const listener of listeners) listener();
}

export function pendingGithubRepo(accountUserId: string, owner: string, name: string): PendingGithubRepo | null {
  restore();
  return pending.get(keyOf({ accountUserId, owner, name })) ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The unanswered create of this repository, as a React value: the form offers a check while there is one. */
export function usePendingGithubRepo(accountUserId: string | null | undefined, owner: string, name: string): PendingGithubRepo | null {
  return useSyncExternalStore(subscribe, () => (accountUserId && owner && name ? pendingGithubRepo(accountUserId, owner, name) : null));
}

export function keepPendingGithubRepo(repo: PendingGithubRepo): void {
  restore();
  pending.set(keyOf(repo), repo);
  save();
}

export function forgetPendingGithubRepo(repo: PendingGithubRepo): void {
  restore();
  if (pending.delete(keyOf(repo))) save();
}

registerAccountOwnedCache("pendingGithubRepos", () => {
  pending.clear();
  restored = true;
  save();
});

/**
 * The rate limit a GitHub answer reports, or null. Asked before a 403 is read
 * as a missing approval: GitHub answers a spent limit with 403 as well.
 */
export function githubRateLimitError(response: Response, body: unknown): Error | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const answer = classifyGithubDirectResponse({ status: response.status, headers: response.headers, body, now: Date.now() });
  const message = body && typeof body === "object" ? (body as { message?: unknown }).message : null;
  if (answer?.kind !== "rate_limited" && !(typeof message === "string" && /rate limit/i.test(message))) return null;
  const retryAt = answer?.kind === "rate_limited" ? answer.retryAt ?? null : null;
  const when = retryAt ? `at ${new Date(retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "in a few minutes";
  return Object.assign(
    codedError(`GitHub limits how many requests you can make. Try again ${when}. What you entered stays here.`, GITHUB_RATE_LIMITED_CODE),
    { retryAt },
  );
}

/** The repository in GitHub's answer, only when it names itself in full and is the one asked for. */
export function confirmedGithubRepo(body: unknown, owner: string, name: string): WebCreateGithubRepoResult | null {
  if (!body || typeof body !== "object") return null;
  const row = body as { id?: unknown; name?: unknown; private?: unknown; default_branch?: unknown; owner?: { login?: unknown } | null };
  const login = row.owner?.login;
  if (!Number.isSafeInteger(row.id) || (row.id as number) <= 0) return null;
  if (typeof login !== "string" || login.toLowerCase() !== owner.toLowerCase()) return null;
  if (typeof row.name !== "string" || row.name.toLowerCase() !== name.toLowerCase()) return null;
  if (typeof row.private !== "boolean") return null;
  const htmlUrl = `https://github.com/${login}/${row.name}`;
  return {
    owner: login,
    name: row.name,
    htmlUrl,
    cloneUrl: `${htmlUrl}.git`,
    isPrivate: row.private,
    defaultBranch: typeof row.default_branch === "string" && row.default_branch.trim() ? row.default_branch.trim() : null,
  };
}

export function repoVisibilityError(repo: WebCreateGithubRepoResult): Error {
  const visibility = repo.isPrivate ? "private" : "public";
  return new Error(`${repo.owner}/${repo.name} is ${visibility} on GitHub. Choose ${visibility} to add it, or use another name.`);
}

export function unconfirmedRepoError(message?: string): Error {
  return codedError(
    message ?? "GitHub did not confirm the new repository. It may exist. Check for it before you create it again.",
    GITHUB_REPO_UNCONFIRMED_CODE,
  );
}

export function repoNotFoundError(owner: string, name: string): Error {
  return codedError(
    `GitHub does not show ${owner}/${name}. ${BRAND.NAME} creates it when you try again.`,
    GITHUB_REPO_NOT_FOUND_CODE,
  );
}
