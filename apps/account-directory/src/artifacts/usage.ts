import { captureArtifactsEvent, type CloudWaitUntil } from "../cloud/analytics";
import { utcDay } from "../cloud/plans";
import { loadAccount, planIdOf, reportCloudFailure, type CloudEnv } from "../cloud/store";
import { evaluateUnverifiedSpendBackstop, spendStatements } from "../cloud/unverifiedBackstop";
import { artifacts } from "./binding";
import type { HostedRow } from "./tokens";

export const GB = 1_000_000_000;
export const accountCapBytesFor = (plan: string) => GB * (plan === "max" ? 25 : plan === "pro" ? 10 : plan === "plus" ? 3 : 1);

export async function usedBytes(env: CloudEnv, userId: string) {
  const usage = await env.DB.prepare("select sum(size_bytes) as bytes from daex_hosted_repos where user_id = ? and state <> 'deleted'")
    .bind(userId).first<{ bytes: number | null }>();
  return usage?.bytes ?? 0;
}

// The INSERT sees committed storage and all other live leases in one D1
// statement. Chunked uploads reserve up to the limit and stream within it.
export async function reservePush(env: CloudEnv, row: HostedRow, minimum: number, maximum: number) {
  const account = await loadAccount(env, row.user_id, Date.now());
  const cap = accountCapBytesFor(planIdOf(account));
  const now = Date.now();
  const id = crypto.randomUUID();
  const claim = await env.DB.prepare(`insert into daex_hosted_pushes(lease_id,project_id,user_id,expires_at,reserved_bytes)
    select ?, project_id, user_id, ?, min(?, available) from (
      select r.project_id, r.user_id, min(
        ? - r.size_bytes - (select coalesce(sum(reserved_bytes),0) from daex_hosted_pushes
          where project_id = r.project_id and expires_at > ?),
        ? - (select coalesce(sum(size_bytes),0) from daex_hosted_repos where user_id = r.user_id and state <> 'deleted')
          - (select coalesce(sum(reserved_bytes),0) from daex_hosted_pushes where user_id = r.user_id and expires_at > ?)
      ) as available from daex_hosted_repos r where r.project_id = ? and r.user_id = ? and r.state = 'active'
        and r.hard_locked_at is null and not exists(select 1 from account_erasures where user_id = r.user_id)
        and not exists(select 1 from cloud_blocks where user_id = r.user_id)
    ) where available >= ? returning reserved_bytes`)
    .bind(id, now + 900_000, maximum, GB, now, cap, now, row.project_id, row.user_id, minimum)
    .first<{ reserved_bytes: number }>();
  return claim ? { id, bytes: claim.reserved_bytes } : null;
}

export async function meter(
  env: CloudEnv,
  row: Pick<HostedRow, "project_id" | "user_id" | "slug">,
  now: number,
  pushed = false,
  received = 0,
  waitUntil?: CloudWaitUntil,
  push?: { leaseId: string; ambiguous: boolean },
) {
  const id = row.project_id;
  let repoSizeBytes: number | null = null;
  if (pushed) {
    // Count every pack until Artifacts provides a measurement. Retransmits may overestimate storage.
    // Guard conversion by lease_id + reserved_bytes > 0 so retries are idempotent and a failed
    // batch leaves reserved_bytes intact in daex_hosted_pushes until reconciliation.
    const sizeUpdate = push
      ? env.DB.prepare(`update daex_hosted_repos set size_bytes = max(size_bytes, min(?, size_bytes + ?)), updated_at = ?
          where project_id = ? and exists(select 1 from daex_hosted_pushes where lease_id = ? and reserved_bytes > 0)`)
          .bind(GB, received, now, id, push.leaseId)
      : env.DB.prepare("update daex_hosted_repos set size_bytes = max(size_bytes, min(?, size_bytes + ?)), updated_at = ? where project_id = ?")
          .bind(GB, received, now, id);
    const [claim, , estimate] = await env.DB.batch<{ size_bytes: number }>([
      env.DB.prepare("update daex_hosted_repos set last_push_at = ? where project_id = ? and (last_push_at is null or last_push_at <= ?)").bind(now, id, now - 60_000),
      sizeUpdate,
      env.DB.prepare("select size_bytes from daex_hosted_repos where project_id = ?").bind(id),
      // Convert the reservation to committed usage without counting both.
      ...(push ? [env.DB.prepare("update daex_hosted_pushes set reserved_bytes = 0 where lease_id = ?").bind(push.leaseId)] : []),
    ]);
    repoSizeBytes = Number(estimate.results[0]?.size_bytes ?? 0);
    // On a lost response the provider may still be applying the pack.
    if (claim.meta.changes && !push?.ambiguous) {
      let repo;
      try {
        repo = await artifacts(env)?.get(row.slug);
        const info = await repo?.info();
        const size = info?.sizeBytes ?? info?.size_bytes ?? info?.storageBytes;
        if (size != null && Number.isSafeInteger(size) && size >= 0) {
          const measured = await env.DB.prepare("update daex_hosted_repos set size_bytes = ? where project_id = ? and updated_at = ? and size_bytes = ?")
            .bind(size, id, now, repoSizeBytes).run();
          if (measured.meta.changes) repoSizeBytes = size;
        }
      } catch {
        reportCloudFailure(
          "artifacts.size_lookup_failed",
          { projectId: id, surface: "worker", component: "artifacts-proxy" },
          "artifacts",
        );
      } finally { repo?.[Symbol.dispose]?.(); }
    }
  }
  const bytes = await usedBytes(env, row.user_id);
  const day = utcDay(now);
  const [, charge] = await env.DB.batch([
    env.DB.prepare(`insert into daex_hosted_usage_days(day,user_id,ops_count,push_bytes,peak_bytes,updated_at)
      select ?,?,1,?,?,? where not exists(select 1 from account_erasures where user_id = ?)
      on conflict(day,user_id) do update set ops_count = ops_count + 1, push_bytes = push_bytes + excluded.push_bytes,
        peak_bytes = max(peak_bytes, excluded.peak_bytes), updated_at = excluded.updated_at`)
      .bind(day, row.user_id, pushed ? received : 0, bytes, now, row.user_id),
    ...spendStatements(env, row.user_id, "artifacts", 150, now),
    ...spendStatements(env, row.user_id, "artifacts", Math.ceil(16_667 * bytes / GB), now, day),
  ]);
  if (pushed && env.POSTHOG_PROJECT_TOKEN?.trim()) {
    const accountCap = accountCapBytesFor(planIdOf(await loadAccount(env, row.user_id, now)));
    const repoRatio = repoSizeBytes != null ? repoSizeBytes / GB : 0;
    const percentUsed = Math.floor(100 * Math.max(repoRatio, bytes / accountCap));
    if (percentUsed >= 100) {
      captureArtifactsEvent(
        env,
        waitUntil,
        row.user_id,
        { action: "storage_cap_hit", percentUsed: 100, storageKind: "daex" },
        id,
        now,
      );
    } else if (percentUsed >= 80) {
      captureArtifactsEvent(
        env,
        waitUntil,
        row.user_id,
        { action: "storage_approaching_limit", percentUsed: 80, storageKind: "daex" },
        id,
        now,
      );
    }
  }
  if (charge.meta.changes) await evaluateUnverifiedSpendBackstop(env, now, waitUntil);
}
