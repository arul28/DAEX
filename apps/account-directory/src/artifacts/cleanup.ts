import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { deletedAccountKey } from "../cloud/deletedAccount";
import { artifacts, DeletionRefusedError, deleteRepository, missing, type ArtifactsEnv } from "./binding";
import { CREATION_GRACE_MS } from "./contract";
import { inventory, isManifest, uniqueSaves, verifyDestination, type Manifest } from "./manifest";

type Candidate = {
  project_id: string; user_id: string; slug: string; namespace: string; state: string;
  published_github_repo_id: number | null; delete_after_at: number; failures: number; claimed_at: number | null;
};

async function verifyBackup(env: CloudEnv, row: Candidate, now: number) {
  if (row.state === "pending_delete" && !row.published_github_repo_id) return "verified";
  if (row.state !== "published_locked" || !row.published_github_repo_id) return "unknown_target";
  const move = await env.DB.prepare(`select m.move_id, target_owner, target_name, source_manifest_json, verified_refs_json, private_save_refs_json,
      has_unique_private_saves, saves_acknowledged_at
    from daex_hosted_repo_publish_moves m join daex_hosted_publish_manifests f on m.move_id = f.move_id
    where user_id = ? and project_id = ? and state = 'switched' and target_github_repo_id = ?`)
    .bind(row.user_id, row.project_id, row.published_github_repo_id).first<{
      move_id: string; private_save_refs_json: string; target_owner: string; target_name: string; source_manifest_json: string; verified_refs_json: string;
      has_unique_private_saves: number; saves_acknowledged_at: number | null;
    }>();
  if (!move) return "missing_manifest";
  if (move.has_unique_private_saves && !move.saves_acknowledged_at) return "private_saves";
  const source = JSON.parse(move.source_manifest_json), refs = JSON.parse(move.verified_refs_json);
  if (!isManifest(source) || !isManifest(refs) || Object.keys(source).some((name) => !refs[name])) return "invalid_manifest";
  return verifyDestination(env, row.user_id, now, row.published_github_repo_id,
    move.target_owner + "/" + move.target_name, source, refs, async () => {
      const current = await inventory(env, row.user_id, row.project_id, move.move_id.startsWith("direct:"), "published_locked");
      if (Object.entries(current.source).some(([name, oid]) => source[name] !== oid && refs[name] !== oid)) return "source_changed";
      const saved: Manifest = JSON.parse(move.private_save_refs_json);
      if (uniqueSaves(source, current.saves).some((name) =>
        !move.saves_acknowledged_at || saved[name] !== current.saves[name])) return "private_saves";
      return null;
    });
}

// Called every minute for the freeze lease. Storage maintenance runs hourly.
export async function runHostedRepoCleanupCron(env: CloudEnv, now: number) {
  const expiry = now - 900_000;
  await env.DB.batch([
    env.DB.prepare(`update daex_hosted_repos set state = 'pending_delete', create_request_id = null, delete_after_at = ?, updated_at = ?
      where state = 'creating' and created_at <= ?`).bind(now, now, now - CREATION_GRACE_MS),
    env.DB.prepare("delete from daex_hosted_pushes where expires_at <= ?").bind(now),
    env.DB.prepare("update daex_hosted_repo_publish_moves set state = 'aborted', updated_at = ? where (state = 'frozen' and frozen_at <= ?) or (state = 'checking' and updated_at <= ?)").bind(now, expiry, expiry),
    env.DB.prepare("update daex_hosted_repos set state = 'active', frozen_at = null, updated_at = ? where state = 'frozen_for_publish' and frozen_at <= ?").bind(now, expiry),
  ]);
  if (new Date(now).getUTCMinutes() !== 19) return;
  await env.DB.prepare("delete from daex_git_tokens where token_hash in (select token_hash from daex_git_tokens where expires_at < ? limit 500)").bind(now - 86_400_000).run();
  const due = await env.DB.prepare(`select r.project_id,user_id,slug,namespace,state,published_github_repo_id,delete_after_at,
      claimed_at, coalesce(failures,0) as failures from daex_hosted_repos r left join daex_hosted_cleanup c on c.project_id = r.project_id
    where state in ('published_locked','pending_delete') and hard_locked_at is null and delete_after_at <= ? and coalesce(next_cleanup_attempt_at,0) <= ?
    order by coalesce(next_cleanup_attempt_at,0), delete_after_at limit 25`).bind(now, now).all<Candidate>();
  for (const row of due.results) {
    const postpone = async (reason: string, confirmedPresent = false) => {
      const next = now + Math.min(168, 2 ** row.failures) * 3_600_000;
      reportCloudFailure("artifacts.cleanup_postponed", { projectId: row.project_id, reason, next });
      await env.DB.prepare(`insert into daex_hosted_cleanup(project_id, failures, next_cleanup_attempt_at)
        select project_id, 1, ? from daex_hosted_repos where project_id = ? and state = ? and delete_after_at = ?
          and hard_locked_at is null
        on conflict(project_id) do update set failures = failures + 1, next_cleanup_attempt_at = excluded.next_cleanup_attempt_at,
          claimed_at = case when ? and claimed_at = ? then null else claimed_at end`)
        .bind(next, row.project_id, row.state, row.delete_after_at, Number(confirmedPresent), now).run();
    };
    try {
      if (row.namespace !== env.ARTIFACTS_NAMESPACE) throw new Error("Repository namespace changed");
      // A 202 or lost response can finish between ticks. An absent backup
      // has no refs left to inventory and needs only the D1 transition.
      let absent = false;
      if (row.claimed_at != null) {
        try {
          const repo = await artifacts(env)!.get(row.slug);
          try { await repo.info(); } finally { repo[Symbol.dispose]?.(); }
        } catch (error) {
          if (!missing(error)) throw error;
          absent = true;
        }
      }
      const check = absent ? "verified" : await verifyBackup(env, row, now);
      if (check !== "verified") {
        await postpone(check);
        continue;
      }
      // The claim and restore guards serialize in D1. Once physical deletion
      // might have begun, an ambiguous response must never allow a revival.
      const claim = await env.DB.prepare(`insert into daex_hosted_cleanup(project_id,claimed_at,next_cleanup_attempt_at)
        select r.project_id, ?, ? from daex_hosted_repos r left join account_projects p on p.id = r.project_id and p.user_id = r.user_id
        where r.project_id = ? and r.user_id = ? and r.slug = ? and r.namespace = ? and r.state = ?
          and r.delete_after_at = ? and r.delete_after_at <= ? and r.published_github_repo_id is ?
          and r.hard_locked_at is null and not exists(select 1 from account_erasures where user_id = r.user_id)
          and not exists(select 1 from daex_hosted_pushes where project_id = r.project_id and expires_at > ?)
          and (
            (r.state = 'pending_delete' and (p.id is null or (p.host = 'daex' and p.removed_at is not null)))
            or (r.state = 'published_locked' and p.host = 'github.com' and p.repo_id = r.published_github_repo_id
              and exists (select 1 from daex_hosted_repo_publish_moves m join daex_hosted_publish_manifests f using(move_id)
                where m.project_id = r.project_id and m.user_id = r.user_id and m.state = 'switched'
                  and m.target_github_repo_id = r.published_github_repo_id
                  and (f.has_unique_private_saves = 0 or f.saves_acknowledged_at is not null))))
        on conflict(project_id) do update set claimed_at = excluded.claimed_at, next_cleanup_attempt_at = excluded.next_cleanup_attempt_at
        where coalesce(next_cleanup_attempt_at,0) <= ?`)
        .bind(now, now + 3_600_000, row.project_id, row.user_id, row.slug, row.namespace, row.state, row.delete_after_at,
          now, row.published_github_repo_id, now, now).run();
      if (!claim.meta.changes) {
        await postpone("lifecycle_changed");
        continue;
      }
      if (!absent) await deleteRepository(env, row.slug);
      await env.DB.batch([
        env.DB.prepare("update daex_git_tokens set revoked_at = ? where project_id = ? and revoked_at is null").bind(now, row.project_id),
        env.DB.prepare("update daex_hosted_repos set state = 'deleted', deleted_at = ?, updated_at = ? where project_id = ? and state = ?")
          .bind(now, now, row.project_id, row.state),
      ]);
    } catch (error) {
      await postpone("verification_or_delete_failed", error instanceof DeletionRefusedError).catch(() => reportCloudFailure("artifacts.cleanup_failed", { projectId: row.project_id }));
    }
  }
}

export async function eraseHosted(env: ArtifactsEnv & { DB: D1Database }, userId: string) {
  const db = env.DB;
  // Purge personal metadata before contacting storage. Keep only the rows
  // needed to retry deletion, even if a later batch times out. The networks
  // of an unverified account stay for their week, under its hash: here, so that
  // a provider that fails later (`cloud/accountDeletion.ts`) never keeps its ID.
  // What its computers and phones were already counted for goes with those
  // (`forgetDeletedAccountComputers`): their last charge still reads it.
  await db.batch([
    db.prepare(`
      insert into cloud_unverified_ip_accounts (ip_prefix_hash, user_id, created_at)
      select ip_prefix_hash, ?, created_at from cloud_unverified_ip_accounts where user_id = ?
      on conflict (ip_prefix_hash, user_id) do update set created_at = max(created_at, excluded.created_at)
    `).bind(await deletedAccountKey(userId), userId),
    db.prepare("delete from daex_hosted_cleanup where project_id in (select project_id from daex_hosted_repos where user_id = ?)").bind(userId),
    db.prepare("delete from daex_hosted_publish_manifests where move_id in (select move_id from daex_hosted_repo_publish_moves where user_id = ?)").bind(userId),
    ...["daex_git_tokens", "daex_hosted_pushes", "daex_hosted_repo_publish_moves", "daex_hosted_usage_days",
      "cloud_unverified_ip_accounts", "cloud_unverified_account_spend"]
      .map((table) => db.prepare("delete from " + table + " where user_id = ?").bind(userId)),
    db.prepare("delete from daex_hosted_repos where user_id = ? and state = 'deleted'").bind(userId),
    db.prepare(`update daex_hosted_repos set hard_locked_at = coalesce(hard_locked_at, ?), hard_lock_reason = null,
      create_request_id = null, last_known_main_oid = null, previous_main_oid = null, published_github_repo_key = null,
      published_github_repo_id = null where user_id = ?`).bind(Date.now(), userId),
  ]);
  const { results } = await db.prepare(`select slug,namespace,
    (state = 'creating' or (state = 'pending_delete' and delete_after_at > ?
      and not exists(select 1 from account_projects p where p.id = r.project_id)))
      and created_at > ? as settling
    from daex_hosted_repos r where user_id = ?`)
    .bind(Date.now(), Date.now() - CREATION_GRACE_MS, userId).all<{ slug: string; namespace: string; settling: number }>();
  let failed = false;
  for (let i = 0; i < results.length; i += 4) {
    const batch = await Promise.allSettled(results.slice(i, i + 4).map(async (row) => {
      if (row.namespace !== env.ARTIFACTS_NAMESPACE) throw new Error("Repository namespace changed");
      // A 404 during an in-flight create is not proof of deletion. Keep the
      // hard-locked intent for the next erasure pass.
      if (row.settling) throw new Error("Creation in progress");
      await deleteRepository(env, row.slug);
      await db.prepare("delete from daex_hosted_repos where user_id = ? and slug = ? and namespace = ?")
        .bind(userId, row.slug, row.namespace).run();
    }));
    if (batch.some((item) => item.status === "rejected")) failed = true;
  }
  if (failed) throw new Error("Hosted repository deletion incomplete");
}
