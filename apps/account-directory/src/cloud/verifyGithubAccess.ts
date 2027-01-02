/**
 * What DAEX Verify reads at GitHub for an account, with the person's DAEX GitHub App sign-in
 * (a user token, so GitHub itself says what they may do). Nothing is written with it: the
 * webhook relay posts as the App.
 */
import { githubAppRuntime, serveToken, type GithubAppEnv } from "../githubApp/grants";
import type { VerifyAvailableRepo, VerifyIngressEvent } from "../../../desktop/src/shared/verify/verifyTypes";
import { reportCloudFailure } from "./store";

const TIMEOUT_MS = 8_000;
/** Pages of 100 changed files. GitHub lists at most 3,000. */
const FILE_PAGES = 30;
const MAX_INSTALLATIONS = 20;
/** Pages of 100 repositories for each installation. */
const REPO_PAGES = 10;

type Answer<T> = { state: "ok"; value: T } | { state: "missing" | "not_connected" | "unavailable" };
type Get = (path: string) => Promise<Answer<unknown>>;

/** Reads with the account's sign-in, or why there is none. */
async function reader(env: GithubAppEnv, userId: string): Promise<Answer<Get>> {
  try {
    const rt = await githubAppRuntime(env);
    if (!rt) return { state: "unavailable" };
    const served = await serveToken(rt, userId, { rejectedSha256: null });
    if (served.kind !== "token") return { state: served.kind === "not_connected" || served.kind === "needs_reauth" ? "not_connected" : "unavailable" };
    const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${served.token.accessToken}`, "user-agent": "DAEX" };
    return {
      state: "ok",
      value: async (path) => {
        try {
          const response = await fetch(`${rt.config.apiBase}${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
          if (response.ok) return { state: "ok", value: await response.json() };
          await response.body?.cancel().catch(() => {});
          return { state: response.status === 404 ? "missing" : "unavailable" };
        } catch (error) {
          reportCloudFailure("cloud.verify_github_failed", { error: error instanceof Error ? error.name : "unknown" });
          return { state: "unavailable" };
        }
      },
    };
  } catch (error) {
    reportCloudFailure("cloud.verify_github_failed", { error: error instanceof Error ? error.name : "unknown" });
    return { state: "unavailable" };
  }
}

type RepoBody = { full_name?: unknown; private?: unknown; default_branch?: unknown; permissions?: { push?: unknown } | null };
const repoPath = (repo: string): string => `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;

/** Whether the account can push to the repository, GitHub's spelling of its name, and its authoritative default branch. */
export async function verifyPushAccess(env: GithubAppEnv, userId: string, repo: string): Promise<Answer<{ repo: string; push: boolean; defaultBranch: string | null }>> {
  const get = await reader(env, userId);
  if (get.state !== "ok") return get;
  const answer = await get.value(repoPath(repo));
  if (answer.state !== "ok") return answer;
  const { full_name: name, permissions, default_branch: defaultBranch } = answer.value as RepoBody;
  return typeof name === "string"
    ? { state: "ok", value: { repo: name, push: permissions?.push === true, defaultBranch: typeof defaultBranch === "string" && defaultBranch.trim() ? defaultBranch.trim() : null } }
    : { state: "unavailable" };
}

/** The repositories the DAEX GitHub App reaches and the account can push to. `complete` is false when GitHub did not list some of them. */
export async function verifyAvailableRepos(env: GithubAppEnv, userId: string): Promise<Answer<{ repos: VerifyAvailableRepo[]; complete: boolean }>> {
  const get = await reader(env, userId);
  if (get.state !== "ok") return get;
  const installed = await get.value("/user/installations?per_page=100");
  if (installed.state !== "ok") return { state: "unavailable" };
  const ids = ((installed.value as { installations?: Array<{ id?: unknown; suspended_at?: unknown }> }).installations ?? [])
    .flatMap(({ id, suspended_at: suspended }) => (typeof id === "number" && Number.isSafeInteger(id) && !suspended ? [id] : [])).slice(0, MAX_INSTALLATIONS);
  let complete = true;
  const repos = (await Promise.all(ids.map(async (id) => {
    const all: RepoBody[] = [];
    for (let page = 1; page <= REPO_PAGES; page += 1) {
      const answer = await get.value(`/user/installations/${id}/repositories?per_page=100&page=${page}`);
      if (answer.state !== "ok") {
        complete = false;
        break;
      }
      const found = (answer.value as { repositories?: RepoBody[] }).repositories ?? [];
      all.push(...found);
      if (found.length < 100) break;
    }
    return all;
  }))).flat();
  return {
    state: "ok",
    value: { complete, repos: repos.flatMap((entry) => (typeof entry.full_name === "string" && entry.permissions?.push === true
      ? [{ repo: entry.full_name, private: entry.private === true, defaultBranch: typeof entry.default_branch === "string" ? entry.default_branch : null }] : []))
      .sort((a, b) => a.repo.localeCompare(b.repo)) },
  };
}

type PullSide = { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown } | null } | null;
type PullBody = {
  title?: unknown; updated_at?: unknown; state?: unknown; draft?: unknown; head?: PullSide; base?: PullSide;
  user?: { login?: unknown; type?: unknown } | null; labels?: Array<{ name?: unknown }>;
};
export type VerifyPullFacts = Omit<VerifyIngressEvent, "kind" | "deliveryId" | "changedPaths"> & { open: boolean };
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A pull request as GitHub says it is now. A head whose repository is gone counts as a fork. */
export async function verifyPull(env: GithubAppEnv, userId: string, repo: string, prNumber: number, withPaths: boolean): Promise<Answer<{ pull: VerifyPullFacts; changedPaths: string[] | undefined }>> {
  const get = await reader(env, userId);
  if (get.state !== "ok") return get;
  const answer = await get.value(`${repoPath(repo)}/pulls/${prNumber}`);
  if (answer.state !== "ok") return answer;
  const body = answer.value as PullBody;
  const baseRepo = text(body.base?.repo?.full_name).toLowerCase();
  const changedPaths: string[] = [];
  for (let page = 1; withPaths && page <= FILE_PAGES; page += 1) {
    const files = await get.value(`${repoPath(repo)}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    if (files.state !== "ok" || !Array.isArray(files.value)) return { state: "unavailable" };
    changedPaths.push(...(files.value as Array<{ filename?: unknown }>).flatMap(({ filename }) => (typeof filename === "string" ? [filename] : [])));
    if (files.value.length < 100) break;
  }
  return {
    state: "ok",
    value: {
      pull: {
        repo, prNumber, title: text(body.title), author: text(body.user?.login) || null, authorIsBot: body.user?.type === "Bot", draft: body.draft === true,
        isFork: !baseRepo || text(body.head?.repo?.full_name).toLowerCase() !== baseRepo,
        headSha: text(body.head?.sha), baseSha: text(body.base?.sha), headRef: text(body.head?.ref), baseRef: text(body.base?.ref),
        labels: (body.labels ?? []).map(({ name }) => text(name)).filter(Boolean), pullUpdatedAt: Date.parse(text(body.updated_at)) || 0, open: body.state === "open",
      },
      changedPaths: withPaths ? changedPaths : undefined,
    },
  };
}
