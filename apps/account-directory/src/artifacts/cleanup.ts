import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { githubAppRuntime, serveToken, type GithubAppEnv } from "../githubApp/grants";
import { deleteRepository, type ArtifactsEnv } from "./binding";

async function githubMissing(env: CloudEnv, userId: string, repoId: number, now: number) {
  const grant = await env.DB.prepare("select 1 from github_app_grants where user_id = ? and state = 'active'").bind(userId).first();
  if (!grant) return false;
  const runtime = await githubAppRuntime(env as GithubAppEnv);
  if (!runtime) return false;
  const auth = await serveToken(runtime, userId, { rejectedSha256: null }, now);
  if (auth.kind !== "token") return false;
  const result = await fetch(runtime.config.apiBase + "/repositories/" + repoId, { redirect: "manual", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + auth.token.accessToken, "user-agent": "DAEX" } });
  void result.body?.cancel();
  if (result.status === 404) return true;
  if (!result.ok) throw new Error("GitHub check unavailable");
  return false;
}

// Called every minute for the freeze lease. Storage maintenance runs hourly.
export async function runHostedRepoCleanupCron(env: CloudEnv, now: number) {
  const expiry = now - 900_000;
  await env.DB.batch([
    env.DB.prepare("delete from daex_hosted_pushes where expires_at <= ?").bind(now),
    env.DB.prepare("update daex_hosted_repo_publish_moves set state = 'aborted', updated_at = ? where (state = 'frozen' and frozen_at <= ?) or (state = 'checking' and updated_at <= ?)").bind(now, expiry, expiry),
    env.DB.prepare("update daex_hosted_repos set state = 'active', frozen_at = null, updated_at = ? where state = 'frozen_for_publish' and frozen_at <= ?").bind(now, expiry),
  ]);
  if (new Date(now).getUTCMinutes() !== 19) return;
  await env.DB.prepare("delete from daex_git_tokens where token_hash in (select token_hash from daex_git_tokens where expires_at < ? limit 500)").bind(now - 86_400_000).run();
  const due = await env.DB.prepare(`select project_id,user_id,slug,namespace,published_github_repo_id from daex_hosted_repos
    where state in ('published_locked','pending_delete') and delete_after_at <= ? order by updated_at limit 10`)
    .bind(now).all<{ project_id: string; user_id: string; slug: string; namespace: string; published_github_repo_id: number | null }>();
  for (const row of due.results) {
    try {
      if (row.namespace !== env.ARTIFACTS_NAMESPACE) throw new Error("Repository namespace changed");
      if (row.published_github_repo_id && await githubMissing(env, row.user_id, row.published_github_repo_id, now)) {
        reportCloudFailure("artifacts.cleanup_skipped_github_missing", { projectId: row.project_id });
        await env.DB.prepare("update daex_hosted_repos set updated_at = ? where project_id = ?").bind(now, row.project_id).run();
        continue;
      }
      await deleteRepository(env, row.slug);
      await env.DB.batch([
        env.DB.prepare("update daex_git_tokens set revoked_at = ? where project_id = ? and revoked_at is null").bind(now, row.project_id),
        env.DB.prepare("update daex_hosted_repos set state = 'deleted', deleted_at = ?, updated_at = ? where project_id = ?").bind(now, now, row.project_id),
      ]);
    } catch { reportCloudFailure("artifacts.cleanup_failed", { projectId: row.project_id }); }
  }
}

export async function eraseHosted(env: ArtifactsEnv & { DB: D1Database }, userId: string) {
  const db = env.DB;
  await db.prepare("update daex_git_tokens set revoked_at = ? where user_id = ? and revoked_at is null").bind(Date.now(), userId).run();
  const { results } = await db.prepare("select slug,namespace from daex_hosted_repos where user_id = ? and state <> 'deleted'")
    .bind(userId).all<{ slug: string; namespace: string }>();
  for (let i = 0; i < results.length; i += 4) {
    await Promise.all(results.slice(i, i + 4).map(async (row) => {
      if (row.namespace !== env.ARTIFACTS_NAMESPACE) throw new Error("Repository namespace changed");
      await deleteRepository(env, row.slug);
    }));
  }
  await db.batch(["daex_git_tokens", "daex_hosted_pushes", "daex_hosted_repo_publish_moves", "daex_hosted_usage_days", "daex_hosted_repos",
    "cloud_unverified_ip_accounts", "cloud_unverified_account_spend", "cloud_unverified_meters"]
    .map((table) => db.prepare("delete from " + table + " where user_id = ?").bind(userId)));
}
