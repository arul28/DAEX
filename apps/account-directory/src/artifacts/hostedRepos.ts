import { discardBody } from "../sinkUtils";
import { notifyProjectChanges } from "../accountProjects/changes";
import { tip, upstreamUrl } from "./gitProxy";
import { changeHostedDeletion, createHostedProject, hostedDailyLimitReached, reserveHostedProject, readAccountProjectsCursor, readProject } from "../accountProjects/store";
import { captureArtifactsEvent, type CloudWaitUntil } from "../cloud/analytics";
import { accountBlocked, isCloudBlockedForRequest } from "../cloud/blocks";
import { freePlanGithubOf, settleFreePlanGithub, isUnverifiedFreeAccount } from "../cloud/freePlanGithub";
import { fail, json, tooManyRequests } from "../cloud/http";
import { utcDay } from "../cloud/plans";
import { readCloudSettings } from "../cloud/settings";
import { accountRules, loadAccount, planIdOf, reportCloudFailure, takeRequest, type CloudEnv } from "../cloud/store";
import { unverifiedLimit } from "../cloud/unverifiedBackstop";
import { artifacts, artifactsGitHost, deleteRepository, remoteUrl } from "./binding";
import { CREATION_GRACE_MS, FIRST_COMMIT, GRACE_MS, validHostedRequestId, type HostedAction, type HostedStatus } from "./contract";
import { publishDirect } from "./publishDirect";
import { latestMove, publishMove } from "./publishMove";
import { readHosted } from "./reader";
import { denied, hostedRow, mintToken } from "./tokens";
import { accountCapBytesFor as cap, GB, meter, usedBytes } from "./usage";

const unavailable = () => fail("artifacts_not_configured", "Project storage is unavailable.", 503);
const notFound = () => fail("not_found", "Project not found.", 404);

async function changeCursor(env: CloudEnv & { PROJECT_CHANGES?: DurableObjectNamespace }, userId: string, ctx?: ExecutionContext) {
  const cursor = await readAccountProjectsCursor(env.DB, userId);
  await notifyProjectChanges(env, userId, cursor, ctx && ((promise) => ctx.waitUntil(promise)));
  return cursor;
}

/** How long a retry waits for the creation it repeats: inside the 8 s that released web apps listen. */
const CREATION_WAITS_MS = [500, 1_000, 1_500, 2_000];

async function create(request: Request, env: CloudEnv, userId: string, body: Record<string, unknown>, now: number, ctx?: ExecutionContext) {
  const waitUntil: CloudWaitUntil = ctx ? (promise) => ctx.waitUntil(promise) : undefined;
  const storage = artifacts(env);
  if (!storage || !env.ARTIFACTS_NAMESPACE || (!env.ARTIFACTS_ACCOUNT_ID && env.CLOUD_ENVIRONMENT === "production")) return unavailable();
  const requestId = body.requestId;
  if (requestId !== undefined && !validHostedRequestId(requestId)) return fail("bad_request", "Invalid request id.", 400);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const branch = body.defaultBranch ?? "main";
  if ((body.initialSeed != null && typeof body.initialSeed !== "boolean") || !name || name.length > 100 || /[\p{Cc}\p{Cf}\\/]/u.test(name) || typeof branch !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,239}$/.test(branch) || /\.\.|\/\.|\/\/|[./]$|\.lock(?:\/|$)/.test(branch)) {
    return fail("bad_request", "Choose a valid project and branch name.", 400);
  }
  if (await isCloudBlockedForRequest(env, userId, request)) return accountBlocked();
  // Concurrent retries must not create a second provider repository. One still at work is waited for, not refused.
  const replay = async () => {
    if (!requestId) return null;
    const read = () => env.DB.prepare("select project_id, slug, state from daex_hosted_repos where user_id = ? and create_request_id = ?")
      .bind(userId, requestId).first<{ project_id: string; slug: string; state: string }>();
    let row = await read();
    for (const wait of CREATION_WAITS_MS) {
      if (row?.state !== "creating") break;
      await new Promise((resolve) => setTimeout(resolve, wait));
      row = await read();
    }
    if (!row) return null;
    // Not a 4xx: a released iPhone app reads that as final, forgets this id, and its next try makes a second project.
    if (row.state === "creating") return fail("creation_in_progress", "Project creation is still in progress. Retry shortly.", 503);
    const project = await readProject(env.DB, userId, row.project_id);
    if (row.state !== "active" || !project || project.removedAt != null || project.host !== "daex") return notFound();
    return json({ project, remoteUrl: remoteUrl(env, row.slug), cursor: await readAccountProjectsCursor(env.DB, userId) });
  };
  const previous = await replay();
  if (previous) return previous;
  let account = await loadAccount(env, userId, now);
  if (await settleFreePlanGithub(env, account, { now, waitUntil })) account = await loadAccount(env, userId, now);
  if (accountRules(account) === "free") {
    if (account.free_refused_at != null) {
      return fail("verification_required", "This computer already used another account's free credits. Pick a paid plan or use another computer to create a project.", 403);
    }
    if (account.free_github_hold != null && (account.free_github_hold === "github_used" || await isUnverifiedFreeAccount(env, account))) {
      const hold = await freePlanGithubOf(env, account, "project");
      return fail("verification_required", hold.sentence ?? "Connect GitHub or add a card before creating a project.", 403);
    }
    if (await isUnverifiedFreeAccount(env, account) && (await readCloudSettings(env)).free_github_gate !== "open") {
      return fail("verification_required", "Connect GitHub or add a card before creating a project.", 403);
    }
  }
  const limit = await unverifiedLimit(env, request, account, "hosted_create", now, waitUntil);
  if (limit.refusal) return limit.refusal;
  if (await usedBytes(env, userId) >= cap(planIdOf(account))) {
    captureArtifactsEvent(
      env,
      waitUntil,
      userId,
      { action: "repo_quota_exceeded", httpStatus: 409, reason: "quota_exceeded" },
      userId,
      now,
    );
    return fail("hosted_storage_quota_exceeded", "Publish a project to GitHub to make room.", 409);
  }
  const slug = Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => (x & 31).toString(32)).join("");
  const day = utcDay(now);
  const id = await reserveHostedProject(env.DB, userId, slug, env.ARTIFACTS_NAMESPACE, now, day, requestId ?? null);
  if (!id) {
    const winner = await replay();
    if (winner) return winner;
    if (await env.DB.prepare("select 1 from account_erasures where user_id = ? union all select 1 from cloud_blocks where user_id = ?")
      .bind(userId, userId).first()) return accountBlocked();
    // The try that held this request id failed while this one waited for it: that is no daily limit.
    if (!await hostedDailyLimitReached(env.DB, userId, day)) return fail("creation_failed", "The project wasn't made. Try again.", 503);
    captureArtifactsEvent(
      env,
      waitUntil,
      userId,
      { action: "repo_daily_limit", httpStatus: 429, reason: "daily_limit" },
      userId,
      now,
    );
    return fail("hosted_daily_limit", "Try creating another project tomorrow.", 429);
  }
  const repoKey = "repo:" + artifactsGitHost(env) + "/p/" + slug;
  let created = false;
  try {
    const result = await storage.create(slug, { setDefaultBranch: branch }) as { remote?: string } | undefined;
    created = true;
    if (body.initialSeed) await seedEmptyBranch(env, slug, branch, result?.remote);
    await createHostedProject(env.DB, userId, { host: "daex", stableId: slug, repoKey, name, owner: "p",
      defaultBranch: branch, canonicalRepoKey: null, repoId: null }, id, now);
  } catch (error) {
    // A lost activation acknowledgement must never delete a committed repo.
    // A lost provider acknowledgement can precede creation, so allow it to settle.
    const [abandoned] = await env.DB.batch([
      env.DB.prepare(`update daex_hosted_repos set state = 'pending_delete', create_request_id = null,
        delete_after_at = ?, updated_at = ? where project_id = ? and state = 'creating'`)
        .bind(created ? now : now + CREATION_GRACE_MS, now, id),
      env.DB.prepare(`update daex_hosted_usage_days set repos_created = repos_created - 1
        where day = ? and user_id = ? and changes() = 1`).bind(day, userId),
    ]);
    if (abandoned.meta.changes && created) {
      try {
        await deleteRepository(env, slug);
        await env.DB.prepare(`update daex_hosted_repos set state = 'deleted', deleted_at = ?, updated_at = ?
          where project_id = ? and state = 'pending_delete'`).bind(now, now, id).run();
      } catch {
        reportCloudFailure("artifacts.creation_cleanup_failed", { surface: "worker", component: "hosted-projects" }, "artifacts");
      }
    }
    const winner = await replay();
    if (winner) return winner;
    throw error;
  }
  captureArtifactsEvent(env, waitUntil, userId, { action: "repo_created", storageKind: "daex" }, id, now);
  const usage = meter(env, { project_id: id, user_id: userId, slug }, now, !!body.initialSeed, 0, waitUntil)
    .catch(() => reportCloudFailure(
      "artifacts.meter_failed",
      { projectId: id, surface: "worker", component: "artifacts-proxy" },
      "artifacts",
    ));
  if (ctx) ctx.waitUntil(usage);
  else await usage;
  return json({ project: await readProject(env.DB, userId, id), remoteUrl: remoteUrl(env, slug), cursor: await changeCursor(env, userId, ctx) }, 201);
}

export async function handleHosted(request: Request, env: CloudEnv, userId: string, action: HostedAction | "hosted",
  id: string, body: Record<string, unknown>, now: number, ctx?: ExecutionContext) {
  const waitUntil: CloudWaitUntil = ctx ? (promise) => ctx.waitUntil(promise) : undefined;
  if (await env.DB.prepare("select 1 from account_erasures where user_id = ?").bind(userId).first()) return accountBlocked();
  if (action === "hosted") {
    const task = create(request, env, userId, body, now, ctx);
    // The app can stop listening first. The creation still ends, and a retry gets its project.
    ctx?.waitUntil(task.then(() => {}, () => {}));
    return task;
  }
  const row = await hostedRow(env, userId, id);
  const publishing = action.startsWith("publish/");
  if (publishing && !row) {
    const project = await readProject(env.DB, userId, id);
    if (!project || (project.host !== "local" && !project.aliases.some((key) => key.startsWith("local:")))) return notFound();
    if (await isCloudBlockedForRequest(env, userId, request)) return accountBlocked();
    return publishMove(env, request, userId, id, action, body, now, true, waitUntil);
  }
  if (!row) return notFound();
  const refusal = await denied(env, request, row, action === "git-token" && body.scope === "write", now, action === "git-token" && body.scope === "read");
  if (refusal) return fail(refusal.code, refusal.message, refusal.status);
  if (request.method === "POST" && action !== "git-token" && row.blocked_at != null) return accountBlocked();
  if (publishing) return publishMove(env, request, userId, id, action, body, now, false, waitUntil);
  if (action === "git-token") return mintToken(env, request, row, body, now);
  if (action === "hosted-status") {
    const accountCapBytes = cap(planIdOf(await loadAccount(env, userId, now)));
    const accountUsedBytes = await usedBytes(env, userId);
    const publishMove = await latestMove(env, userId, id);
    return json({ state: row.state, sizeBytes: row.size_bytes, repoCapBytes: GB, accountUsedBytes, accountCapBytes,
      percentUsed: Math.floor(100 * Math.max(row.size_bytes / GB, accountUsedBytes / accountCapBytes)),
      deleteAfterAt: row.delete_after_at, ...(publishMove ? { publishMove } : {}) } satisfies HostedStatus);
  }
  if (action === "delete-hosted" || action === "restore-hosted") {
    const restore = action === "restore-hosted";
    if (!await changeHostedDeletion(env.DB, userId, id, restore, now, now + GRACE_MS)) return fail("state_conflict", "This project changed. Refresh and try again.", 409);
    return json({ project: await readProject(env.DB, userId, id), cursor: await changeCursor(env, userId, ctx) });
  }
  if (!artifacts(env) || env.ARTIFACTS_NAMESPACE !== row.namespace) return unavailable();
  if (action === "publish-direct") {
    if (!await takeRequest(env, userId, "hosted_publish", now)) {
      return tooManyRequests("Too many publish requests from this account in the last hour. Try again later.");
    }
    if (row.state === "pending_delete" || !await env.DB.prepare(`select 1 from account_projects
      where user_id = ? and id = ? and host in ('daex','github.com') and removed_at is null`).bind(userId, id).first()) {
      return fail("publish_conflict", "Only active DAEX projects can be published.", 409);
    }
    const task = publishDirect(env, request, row, body, waitUntil);
    // Keep cleanup alive if the browser leaves while the project is frozen.
    ctx?.waitUntil(task.then(() => {}, () => {}));
    return task;
  }
  const response = await readHosted(env, row, action, new URL(request.url).searchParams);
  const usage = meter(env, row, now, false, 0, waitUntil).catch(() => reportCloudFailure(
    "artifacts.meter_failed",
    { projectId: id, surface: "worker", component: "artifacts-proxy" },
    "artifacts",
  ));
  if (ctx) ctx.waitUntil(usage);
  else await usage;
  return response;
}

// A new project without a computer starts with one empty commit (`FIRST_COMMIT`).
// Git's pack checksum uses SHA-1. Only the commit and its empty tree are in it.
async function seedEmptyBranch(env: CloudEnv, slug: string, branch: string, remote?: string) {
  const repo = await artifacts(env)!.get(slug);
  try {
    const { oid } = FIRST_COMMIT;
    const enc = new TextEncoder();
    const commit = enc.encode(FIRST_COMMIT.text);
    const hash = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-1", data));
    const deflate = async (data: Uint8Array<ArrayBuffer>) => {
      const compressed = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
      return new Uint8Array(await new Response(compressed).arrayBuffer());
    };
    // Pack v2, object count 2. A two-byte size for the commit and a zero-length tree.
    const pack = new Uint8Array([80,65,67,75, 0,0,0,2, 0,0,0,2,
      0x90 | (commit.length & 15), commit.length >> 4, ...await deflate(commit), 0x20, ...await deflate(new Uint8Array())]);
    const cmd = "0".repeat(40) + " " + oid + " refs/heads/" + branch + "\0report-status\n";
    const prefix = (cmd.length + 4).toString(16).padStart(4, "0") + cmd + "0000";
    const url = await upstreamUrl(env, { namespace: env.ARTIFACTS_NAMESPACE!, slug }, repo, remote) + "git-receive-pack";
    const { plaintext } = await repo.createToken("write", 300);
    const res = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { authorization: "Bearer " + plaintext, "content-type": "application/x-git-receive-pack-request" },
      body: new Blob([prefix, pack, await hash(pack)]) });
    discardBody(res);
    if (!res.ok || await tip(repo, branch) !== oid) throw new Error("Initial commit failed");
  } finally { repo[Symbol.dispose]?.(); }
}
