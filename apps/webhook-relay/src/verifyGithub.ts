import { deliveryFailed } from "./deliveryIssues";
import { createGitHubAppJwt, GITHUB_REST_API_VERSION } from "./githubAppAuth";
import { isRecord, json, readNested, readString, type RelayEnv } from "./shared";
import { constantTimeEqual } from "../../worker-common/src/crypto";
import { GITHUB_APP_SLUGS } from "../../desktop/src/shared/github/githubAppIdentity";
import { VERIFY_CHECK_NAME, parseVerifyMarkerFromComment, planVerifyGithubPublish, verifyCommentableLines, type VerifyPriorSummary, type VerifyPriorThread } from "../../desktop/src/shared/verify/verifyGithubFormat";
import { verifyRepoRefOf } from "../../desktop/src/shared/verify/verifyRoutes";
import type { VerifyIngressEvent, VerifyIngressResult, VerifyPublishRequest, VerifyPublishResult } from "../../desktop/src/shared/verify/verifyTypes";

/**
 * DAEX Verify's two ways through this relay, which alone holds the GitHub App's key.
 *
 * In: a pull request's delivery goes to each account directory
 * (`POST /cloud/internal/verify-event`), which says whether it starts a review.
 * Out: a directory asks for a finished review to be posted (`POST /github/verify/publish`).
 * The secret both share is the proof, as for an event wake (`cloudEventWakes.ts`).
 *
 * A review is posted with an installation token for that one repository, made for the request and
 * never stored or sent on. Asking twice posts once: what Verify wrote before is found again by its
 * hidden markers, and only in comments that the App itself wrote.
 */

const SECRET_HEADER = "x-ade-event-wake-secret";
const GITHUB_TIMEOUT_MS = 10_000;
/**
 * After this nothing more is asked of GitHub. The directory waits 120 seconds and then lets the next review
 * of the pull request be posted (`PUBLISH_TIMEOUT_MS`), which a late write from here would undo.
 */
const PUBLISH_MS = 100_000;
const MAX_BODY_BYTES = 1_000_000;
const COMMENT_PAGES = 30;
/** 3,000 files: all that GitHub lists. */
const FILE_PAGES = 30;
const THREAD_PAGES = 30;

type Api = <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => Promise<{ status: number; body: T | null }>;
type Installation = { api: Api; checksWrite: boolean };

/** A GitHub answer the review can't go on without. */
class PublishRefused extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

/** An installation token for one repository, or null where the App is not installed. */
async function installationFor(env: RelayEnv, repo: string): Promise<Installation | null> {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !privateKey) throw new PublishRefused("The DAEX GitHub App is not set up on this server.", 503);
  const row = await env.DB.prepare("select installation_id from github_app_repositories where repository_key = ? and installed = 1 limit 1").bind(repo.toLowerCase()).first<{ installation_id: number | null }>();
  if (!row?.installation_id) return null;
  const base = (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
  const until = Date.now() + PUBLISH_MS;
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    if (Date.now() >= until) throw new PublishRefused("GitHub took too long. Try again.");
    return await fetch(`${base}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "DAEX", "x-github-api-version": GITHUB_REST_API_VERSION,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  };
  const response = await call(await createGitHubAppJwt(appId, privateKey), "POST", `/app/installations/${row.installation_id}/access_tokens`, { repositories: [repo.split("/")[1]] });
  const made = await response.json().catch(() => null) as { token?: unknown; permissions?: { checks?: unknown } } | null;
  if (response.status === 404 || response.status === 422) return null;
  if (!response.ok || typeof made?.token !== "string") throw new PublishRefused(`GitHub refused the App's sign-in (${response.status}).`);
  const { token } = made;
  return {
    checksWrite: made.permissions?.checks === "write",
    api: async <T>(method: string, path: string, body?: unknown) => {
      const answer = await call(token, method, path, body);
      return { status: answer.status, body: await answer.json().catch(() => null) as T | null };
    },
  };
}

const repoPath = (repo: string): string => `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;

/** Every entry of a list GitHub pages, up to `pages`. Throws when a page can't be read: half a list would post something twice. */
async function readAll<T>(api: Api, path: string, pages: number): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= pages; page += 1) {
    const { status, body } = await api<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (status !== 200 || !Array.isArray(body)) throw new PublishRefused(`GitHub did not answer (${status}).`);
    all.push(...body);
    if (body.length < 100) break;
  }
  return all;
}

const isApp = (login: unknown): boolean => typeof login === "string" && GITHUB_APP_SLUGS.includes(login.toLowerCase().replace(/\[bot\]$/, ""));

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){
  pageInfo{hasNextPage endCursor} nodes{id isResolved resolvedBy{login} comments(first:1){nodes{body author{__typename login}}}}}}}}`;
type ThreadNode = { id: string; isResolved: boolean; resolvedBy: { login: string } | null; comments: { nodes: Array<{ body: string; author: { __typename: string; login: string } | null }> } };
type ThreadsBody = { data?: { repository?: { pullRequest?: { reviewThreads?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ThreadNode[] } } } } };

/** The review threads Verify started. A person can write a marker, so the author is checked first. */
async function verifyThreads(api: Api, repo: string, prNumber: number): Promise<VerifyPriorThread[]> {
  const [owner, name] = repo.split("/");
  const threads: VerifyPriorThread[] = [];
  let after: string | null = null;
  for (let page = 0; page < THREAD_PAGES; page += 1) {
    const variables: Record<string, unknown> = { owner, name, number: prNumber, after };
    const { status, body }: { status: number; body: ThreadsBody | null } = await api<ThreadsBody>("POST", "/graphql", { query: THREADS_QUERY, variables });
    const found: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ThreadNode[] } | undefined = body?.data?.repository?.pullRequest?.reviewThreads;
    if (status !== 200 || !found) throw new PublishRefused(`GitHub did not list the review threads (${status}).`);
    for (const node of found.nodes) {
      const first = node.comments.nodes[0];
      const marker = first?.author?.__typename === "Bot" && isApp(first.author.login) ? parseVerifyMarkerFromComment(first.body) : null;
      if (marker?.kind === "finding") threads.push({ threadId: node.id, findingId: marker.findingId, runId: marker.runId, isResolved: node.isResolved, resolvedByVerify: node.isResolved && isApp(node.resolvedBy?.login) });
    }
    if (!found.pageInfo.hasNextPage) break;
    after = found.pageInfo.endCursor;
  }
  return threads;
}

type IssueComment = { id: number; body?: string | null; user?: { login?: string; type?: string } | null };
async function summaryComment(api: Api, repo: string, prNumber: number, runId: string): Promise<VerifyPriorSummary | null> {
  const comments = await readAll<IssueComment>(api, `${repoPath(repo)}/issues/${prNumber}/comments`, COMMENT_PAGES);
  const summaries = comments.flatMap(({ id, body, user }): VerifyPriorSummary[] => {
    const marker = user?.type === "Bot" && isApp(user.login) ? parseVerifyMarkerFromComment(body) : null;
    return marker?.kind === "summary" ? [{ commentId: id, runId: marker.runId }] : [];
  });
  return summaries.filter((entry) => entry.runId === runId).at(-1) ?? summaries.at(-1) ?? null;
}

/** Writes the check over an earlier one of this commit. Null when GitHub says the App may not. */
async function writeCheck(api: Api, repo: string, sha: string, runId: string, link: string, check: { conclusion: string; title: string; summary: string }): Promise<number | null> {
  const listed = await api<{ check_runs?: Array<{ id: number; app?: { slug?: string } | null }> }>("GET", `${repoPath(repo)}/commits/${sha}/check-runs?check_name=${encodeURIComponent(VERIFY_CHECK_NAME)}&per_page=100`);
  if (listed.status === 403 || listed.status === 404) return null;
  if (listed.status !== 200) throw new PublishRefused(`GitHub did not list the checks (${listed.status}).`);
  const earlier = listed.body?.check_runs?.find((entry) => isApp(entry.app?.slug))?.id;
  const body = { name: VERIFY_CHECK_NAME, status: "completed", conclusion: check.conclusion, external_id: runId, details_url: link, output: { title: check.title, summary: check.summary.slice(0, 65_000) } };
  const written = earlier
    ? await api<{ id?: number }>("PATCH", `${repoPath(repo)}/check-runs/${earlier}`, body)
    : await api<{ id?: number }>("POST", `${repoPath(repo)}/check-runs`, { ...body, head_sha: sha });
  if (written.status === 403 || written.status === 404) return null;
  if (written.status >= 300 || !written.body?.id) throw new PublishRefused(`GitHub did not take the check (${written.status}).`);
  return written.body.id;
}

async function publish(env: RelayEnv, { run, findings, fixedEarlier, config, runLink }: VerifyPublishRequest): Promise<VerifyPublishResult> {
  const installation = await installationFor(env, run.repo);
  if (!installation) throw new PublishRefused("DAEX for GitHub is not installed on this repository.", 409);
  const { api, checksWrite } = installation;
  const path = repoPath(run.repo);
  const pull = await api<{ state?: string; head?: { sha?: string } }>("GET", `${path}/pulls/${run.prNumber}`);
  if (pull.status !== 200) throw new PublishRefused(`GitHub did not answer about the pull request (${pull.status}).`);
  const nothing = { publishedAt: Date.now(), checkRunId: null, checksPermissionMissing: !checksWrite, summaryCommentId: null, inlineCount: 0, resolvedThreadCount: 0 };
  // The review is of an older commit, or of a pull request that is done: posting it would say something untrue about it now.
  if (pull.body?.state !== "open" || pull.body.head?.sha !== run.headSha) return { outcome: { ...nothing, stale: true }, threads: [] };
  const [files, threads, priorSummary] = await Promise.all([
    findings.some((finding) => finding.inDiff) ? readAll<{ filename: string; patch?: string }>(api, `${path}/pulls/${run.prNumber}/files`, FILE_PAGES) : [],
    verifyThreads(api, run.repo, run.prNumber),
    summaryComment(api, run.repo, run.prNumber, run.id),
  ]);
  // GitHub refuses a whole review when one line is not in the diff, so its own diff decides what is.
  const lines = new Map(files.map((file) => [file.filename, verifyCommentableLines(file.patch)]));
  const placed = findings.map((finding) => {
    const shown = lines.get(finding.file);
    if (!finding.inDiff || !shown?.has(finding.line)) return { ...finding, inDiff: false };
    const { endLine, ...oneLine } = finding;
    const whole = endLine !== undefined && Array.from({ length: Math.min(endLine - finding.line, 1_000) + 1 }, (_, at) => finding.line + at).every((line) => shown.has(line));
    return whole ? finding : oneLine;
  });
  const plan = (maxInline?: number) => planVerifyGithubPublish(run, placed, threads, config, checksWrite, { runLink, priorSummary, fixedEarlier, maxInline });
  let planned = plan();
  if (planned.inlineComments.length) {
    const count = planned.inlineComments.length;
    const review = await api("POST", `${path}/pulls/${run.prNumber}/reviews`, {
      commit_id: run.headSha, event: "COMMENT", body: `DAEX Verify left ${count} ${count === 1 ? "comment" : "comments"}.`,
      comments: planned.inlineComments.map(({ path: file, line, startLine, body }) => ({ path: file, line, side: "RIGHT", body, ...(startLine ? { start_line: startLine, start_side: "RIGHT" } : {}) })),
    });
    if (review.status === 403) throw new PublishRefused("DAEX for GitHub may not write on pull requests of this repository.", 409);
    // Everything goes in the summary when GitHub does not take the lines after all.
    if (review.status === 422) planned = plan(0);
    else if (review.status >= 300) throw new PublishRefused(`GitHub did not take the review (${review.status}).`);
  }
  let summaryCommentId: number | null = null;
  if (planned.summary) {
    const { body, updateCommentId } = planned.summary;
    const post = () => api<{ id?: number }>("POST", `${path}/issues/${run.prNumber}/comments`, { body });
    const edited = updateCommentId === null ? null : await api<{ id?: number }>("PATCH", `${path}/issues/comments/${updateCommentId}`, { body });
    // Somebody deleted the comment in the meantime.
    const written = !edited || edited.status === 404 ? await post() : edited;
    if (written.status >= 300) throw new PublishRefused(`GitHub did not take the summary (${written.status}).`);
    summaryCommentId = written.body?.id ?? updateCommentId;
  }
  let resolved = 0;
  for (const threadId of planned.resolveThreadIds) {
    const done = await api<{ data?: { resolveReviewThread?: unknown }; errors?: unknown }>("POST", "/graphql", { query: "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}", variables: { id: threadId } });
    if (done.status === 200 && done.body?.data?.resolveReviewThread && !done.body.errors) resolved += 1;
  }
  // GitHub lets an App resolve a thread only with "Contents: write". The review is posted all the same.
  if (resolved < planned.resolveThreadIds.length) console.warn(JSON.stringify({ kind: "verify_threads_not_resolved", count: planned.resolveThreadIds.length - resolved }));
  const checkRunId = planned.checkRun ? await writeCheck(api, run.repo, run.headSha, run.id, runLink, planned.checkRun) : null;
  const open = planned.inlineComments.length ? await verifyThreads(api, run.repo, run.prNumber).catch((error: unknown) => {
    // The comments are up. The next review finds their threads by the markers.
    console.warn(JSON.stringify({ kind: "verify_threads_not_read", error: error instanceof Error ? error.message : "unknown" }));
    return threads;
  }) : threads;
  return {
    outcome: {
      publishedAt: Date.now(), checkRunId, checksPermissionMissing: checkRunId === null, summaryCommentId,
      inlineCount: planned.inlineComments.length, resolvedThreadCount: resolved,
    },
    threads: open.map(({ findingId, threadId }) => ({ findingId, threadId })),
  };
}

/** `POST /github/verify/publish`, for the account directories only. */
export async function handleVerifyPublish(request: Request, env: RelayEnv): Promise<Response> {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!secret) return json({ ok: false, error: "Verify is not set up on the relay." }, { status: 503 });
  if (request.method !== "POST" || !constantTimeEqual(request.headers.get(SECRET_HEADER)?.trim() ?? "", secret)) return json({ ok: false, error: "not found" }, { status: 404 });
  const text = await request.text();
  let ask: VerifyPublishRequest;
  try {
    ask = JSON.parse(text.length > MAX_BODY_BYTES ? "" : text) as VerifyPublishRequest;
    if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(ask.run.repo) || !Number.isSafeInteger(ask.run.prNumber) || !Array.isArray(ask.findings) || !Array.isArray(ask.fixedEarlier) || !ask.config || !ask.runLink.startsWith("https://")) throw new TypeError();
  } catch {
    return json({ ok: false, error: "That review could not be read." }, { status: 400 });
  }
  try {
    return json(await publish(env, ask));
  } catch (error) {
    if (error instanceof PublishRefused) {
      console.warn(JSON.stringify({ kind: "verify_publish_refused", status: error.status }));
      return json({ ok: false, error: error.message }, { status: error.status });
    }
    console.warn(JSON.stringify({ kind: "verify_publish_failed", error: error instanceof Error ? error.name : "unknown" }));
    deliveryFailed("github", "deliver", "transport", "none", true);
    return json({ ok: false, error: "GitHub did not answer. Try again." }, { status: 502 });
  }
}

const READ_TOKEN_BODY_BYTES = 4_096;
/** Only `contents: read` (and GitHub's implicit `metadata: read`) may ever be on a Verify fetch token. */
function hasOnlyReadContentsPermissions(permissions: unknown): boolean {
  if (!isRecord(permissions)) return false;
  if (permissions.contents !== "read") return false;
  return Object.entries(permissions).every(([key, value]) => (key === "contents" || key === "metadata") && value === "read");
}

async function revokeGithubInstallationToken(base: string, token: string): Promise<{ ok: boolean; status: number }> {
  const response = await fetch(`${base}/installation/token`, {
    method: "DELETE",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "DAEX",
      "x-github-api-version": GITHUB_REST_API_VERSION,
    },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  await response.body?.cancel().catch(() => {});
  // 204 revoked now, 401 already expired/revoked.
  return { ok: response.status === 204 || response.status === 401, status: response.status };
}

/**
 * `POST /github/verify/read-token`, for the account directories only.
 * Mints a short-lived GitHub App installation token scoped strictly to `contents: read`
 * for ONE repository so a disposable zero-token Verify box can fetch `BASE` and `HEAD`
 * without ever holding a personal GitHub token. Revoked immediately after fetch via
 * `POST /github/verify/revoke-token`.
 */
export async function handleVerifyReadToken(request: Request, env: RelayEnv): Promise<Response> {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!secret) return json({ ok: false, error: "Verify is not set up on the relay." }, { status: 503 });
  if (request.method !== "POST" || !constantTimeEqual(request.headers.get(SECRET_HEADER)?.trim() ?? "", secret)) {
    return json({ ok: false, error: "not found" }, { status: 404 });
  }
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !privateKey) return json({ ok: false, error: "The DAEX GitHub App is not set up on this server." }, { status: 503 });

  const raw = await request.text();
  let repo: string;
  try {
    const parsed = JSON.parse(raw.length > READ_TOKEN_BODY_BYTES ? "" : raw) as { repo?: unknown };
    const ref = typeof parsed.repo === "string" ? verifyRepoRefOf(parsed.repo) : null;
    if (!ref) throw new TypeError();
    repo = `${ref.owner}/${ref.repo}`;
  } catch {
    return json({ ok: false, error: "Name a repository as owner/name." }, { status: 400 });
  }

  const row = await env.DB.prepare("select installation_id from github_app_repositories where repository_key = ? and installed = 1 limit 1")
    .bind(repo.toLowerCase()).first<{ installation_id: number | null }>();
  if (!row?.installation_id) {
    return json({ ok: false, error: "DAEX for GitHub is not installed on this repository." }, { status: 409 });
  }

  const base = (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
  try {
    const jwt = await createGitHubAppJwt(appId, privateKey);
    const response = await fetch(`${base}/app/installations/${row.installation_id}/access_tokens`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "user-agent": "DAEX",
        "x-github-api-version": GITHUB_REST_API_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repositories: [repo.split("/")[1]],
        permissions: { contents: "read" },
      }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    const made = await response.json().catch(() => null) as { token?: unknown; expires_at?: unknown; permissions?: unknown } | null;
    if (response.status === 404 || response.status === 422) {
      return json({ ok: false, error: "DAEX for GitHub is not installed on this repository." }, { status: 409 });
    }
    if (!response.ok || typeof made?.token !== "string" || !made.token) {
      console.warn(JSON.stringify({ kind: "verify_read_token_refused", status: response.status }));
      return json({ ok: false, error: `GitHub refused the App's read token (${response.status}).` }, { status: 502 });
    }
    if (!hasOnlyReadContentsPermissions(made.permissions)) {
      await revokeGithubInstallationToken(base, made.token).catch(() => undefined);
      console.warn(JSON.stringify({ kind: "verify_read_token_scope_violation" }));
      return json({ ok: false, error: "GitHub returned unexpected permissions for Verify read token." }, { status: 502 });
    }
    return json(
      {
        token: made.token,
        expiresAt: typeof made.expires_at === "string" ? made.expires_at : null,
        permissions: { contents: "read" as const },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    console.warn(JSON.stringify({ kind: "verify_read_token_failed", error: error instanceof Error ? error.name : "unknown" }));
    return json({ ok: false, error: "GitHub did not answer. Try again." }, { status: 502 });
  }
}

/**
 * `POST /github/verify/revoke-token`, for the account directories only.
 * Explicitly revokes a short-lived Verify installation token via `DELETE /installation/token`
 * right after fetching `BASE`/`HEAD`, before any untrusted PR script executes.
 */
export async function handleVerifyRevokeToken(request: Request, env: RelayEnv): Promise<Response> {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!secret) return json({ ok: false, error: "Verify is not set up on the relay." }, { status: 503 });
  if (request.method !== "POST" || !constantTimeEqual(request.headers.get(SECRET_HEADER)?.trim() ?? "", secret)) {
    return json({ ok: false, error: "not found" }, { status: 404 });
  }
  const raw = await request.text();
  let token: string;
  try {
    const parsed = JSON.parse(raw.length > READ_TOKEN_BODY_BYTES ? "" : raw) as { token?: unknown };
    if (typeof parsed.token !== "string" || parsed.token.length < 10 || parsed.token.length > 512 || /\s/.test(parsed.token)) {
      throw new TypeError();
    }
    token = parsed.token;
  } catch {
    return json({ ok: false, error: "Invalid token payload." }, { status: 400 });
  }
  const base = (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
  try {
    const revoked = await revokeGithubInstallationToken(base, token);
    if (!revoked.ok) {
      console.warn(JSON.stringify({ kind: "verify_revoke_token_refused", status: revoked.status }));
      return json({ ok: false, revoked: false }, { status: 502 });
    }
    return json({ ok: true, revoked: true }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.warn(JSON.stringify({ kind: "verify_revoke_token_failed", error: error instanceof Error ? error.name : "unknown" }));
    return json({ ok: false, revoked: false }, { status: 502 });
  }
}

/* ---- In ---- */

const DIRECTORIES = ["ACCOUNT_DIRECTORY_PRODUCTION", "ACCOUNT_DIRECTORY"] as const;
const EVENT_URL = "https://account-directory.internal/cloud/internal/verify-event";
/** A repository nobody reviews is asked about once in this time, except when somebody asks by name. */
const QUIET_MS = 60_000;
const QUIET_MAX = 5_000;
const quiet = new Map<string, number>();

const KIND_BY_ACTION: Record<string, VerifyIngressEvent["kind"]> = { opened: "opened", reopened: "opened", synchronize: "push", ready_for_review: "ready_for_review", closed: "closed" };
/** On a line of its own start, so a quoted reply does not ask again. */
const ASKS_FOR_REVIEW = /^[ \t]*@daex[ \t]+verify\b/im;
const MAY_ASK = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

type PullFacts = Pick<VerifyIngressEvent, "title" | "author" | "authorIsBot" | "draft" | "isFork" | "headSha" | "baseSha" | "headRef" | "baseRef" | "labels" | "pullUpdatedAt">;
function pullFacts(pull: Record<string, unknown>): PullFacts {
  const [head, base, user] = [readNested(pull, "head"), readNested(pull, "base"), readNested(pull, "user")];
  const repoOf = (side: Record<string, unknown> | null) => readString(readNested(side, "repo"), "full_name").toLowerCase();
  return {
    title: readString(pull, "title"), author: readString(user, "login") || null, authorIsBot: readString(user, "type") === "Bot", draft: pull.draft === true,
    // A head without a repository is a fork that was deleted.
    isFork: !repoOf(base) || repoOf(head) !== repoOf(base),
    headSha: readString(head, "sha"), baseSha: readString(base, "sha"), headRef: readString(head, "ref"), baseRef: readString(base, "ref"),
    labels: Array.isArray(pull.labels) ? pull.labels.flatMap((entry) => (isRecord(entry) && typeof entry.name === "string" ? [entry.name] : [])) : [],
    pullUpdatedAt: Date.parse(readString(pull, "updated_at")) || 0,
  };
}

/** What a delivery says to Verify, or null for one that is not about a review. */
export function verifyEventOf(githubEvent: string, deliveryId: string, payload: Record<string, unknown>): { event: VerifyIngressEvent; asker: string | null } | null {
  const repo = readString(readNested(payload, "repository"), "full_name");
  const action = readString(payload, "action");
  if (!repo) return null;
  if (githubEvent === "pull_request") {
    const pull = readNested(payload, "pull_request");
    const kind = KIND_BY_ACTION[action];
    return pull && kind && typeof pull.number === "number" ? { event: { kind, deliveryId, repo, prNumber: pull.number, ...pullFacts(pull) }, asker: null } : null;
  }
  if (githubEvent !== "issue_comment" || action !== "created") return null;
  const [issue, comment] = [readNested(payload, "issue"), readNested(payload, "comment")];
  const asker = readString(readNested(comment, "user"), "login");
  if (!issue || !readNested(issue, "pull_request") || issue.state !== "open" || typeof issue.number !== "number" || !asker) return null;
  if (readString(readNested(comment, "user"), "type") === "Bot" || !MAY_ASK.has(readString(comment, "author_association")) || !ASKS_FOR_REVIEW.test(typeof comment?.body === "string" ? comment.body : "")) return null;
  // Until the server asks for the pull request, every fact is the careful one.
  const nothing: PullFacts = { title: "", author: null, authorIsBot: false, draft: false, isFork: true, headSha: "", baseSha: "", headRef: "", baseRef: "", labels: [], pullUpdatedAt: 0 };
  return { event: { kind: "comment", deliveryId, repo, prNumber: issue.number, ...nothing }, asker };
}

/** Tells the directories about a pull request. Runs after the response to GitHub, so nothing here fails the delivery. */
export async function forwardVerifyEvent(env: RelayEnv, githubEvent: string, deliveryId: string, payload: Record<string, unknown>, now = Date.now()): Promise<void> {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  const found = secret ? verifyEventOf(githubEvent, deliveryId, payload) : null;
  if (!secret || !found) return;
  const { asker } = found;
  await Promise.all(DIRECTORIES.map(async (name) => {
    const binding = env[name];
    const key = `${name}\n${found.event.repo.toLowerCase()}`;
    if (!binding || (!asker && (quiet.get(key) ?? 0) > now)) return;
    const tell = async (event: VerifyIngressEvent): Promise<VerifyIngressResult | null> => {
      // GitHub does not send a delivery again after our 202, so a directory that fails for a moment is asked once more.
      for (const retry of [true, false]) {
        try {
          const response = await binding.fetch(EVENT_URL, { method: "POST", headers: { "content-type": "application/json", [SECRET_HEADER]: secret }, body: JSON.stringify(event), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
          if (response.ok) return await response.json() as VerifyIngressResult;
          await response.body?.cancel().catch(() => {});
          console.warn(JSON.stringify({ kind: "verify_event_refused", directory: name, status: response.status }));
          if (response.status < 500) return { enabled: false };
        } catch (error) {
          console.warn(JSON.stringify({ kind: "verify_event_failed", directory: name, error: error instanceof Error ? error.name : "unknown" }));
        }
        if (retry) await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
      return null;
    };
    let { event } = found;
    let answer = await tell(event);
    if (answer?.enabled && answer.needsPull) {
      const more = await readPull(env, event, asker);
      if (!more) return;
      event = more;
      answer = await tell(event);
    }
    if (answer?.enabled && answer.needsPaths) {
      const paths = await readPaths(env, event);
      if (!paths) return;
      answer = await tell({ ...event, changedPaths: paths });
    }
    if (answer && !answer.enabled) {
      // Oldest first: a Map keeps insertion order.
      if (quiet.size >= QUIET_MAX) quiet.delete(quiet.keys().next().value!);
      quiet.delete(key);
      quiet.set(key, now + QUIET_MS);
    }
  }));
}

async function withInstallation<T>(env: RelayEnv, repo: string, read: (api: Api) => Promise<T | null>): Promise<T | null> {
  try {
    const installation = await installationFor(env, repo);
    return installation && await read(installation.api);
  } catch (error) {
    console.warn(JSON.stringify({ kind: "verify_read_failed", error: error instanceof PublishRefused ? "refused" : error instanceof Error ? error.name : "unknown" }));
    return null;
  }
}

/** The pull request a comment is on, when its writer can push. A "member" or "collaborator" may only read. */
const readPull = (env: RelayEnv, event: VerifyIngressEvent, asker: string | null): Promise<VerifyIngressEvent | null> => withInstallation(env, event.repo, async (api) => {
  const allowed = asker && await api<{ permission?: string }>("GET", `${repoPath(event.repo)}/collaborators/${encodeURIComponent(asker)}/permission`);
  if (!allowed || (allowed.body?.permission !== "admin" && allowed.body?.permission !== "write")) return null;
  const pull = await api("GET", `${repoPath(event.repo)}/pulls/${event.prNumber}`);
  return pull.status === 200 && pull.body?.state === "open" ? { ...event, ...pullFacts(pull.body) } : null;
});

const readPaths = (env: RelayEnv, event: VerifyIngressEvent): Promise<string[] | null> => withInstallation(env, event.repo, async (api) =>
  (await readAll<{ filename: string }>(api, `${repoPath(event.repo)}/pulls/${event.prNumber}/files`, FILE_PAGES)).map((file) => file.filename));

/** Test seam: what an isolate remembers about quiet repositories. */
export const forgetQuietVerifyReposForTests = (): void => quiet.clear();
