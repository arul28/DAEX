import { utcDay } from "../cloud/plans";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { evaluateUnverifiedSpendBackstop, spendStatements } from "../cloud/unverifiedBackstop";
import { artifacts } from "./binding";
import type { HostedRow } from "./tokens";

export const GB = 1_000_000_000;
export async function usedBytes(env: CloudEnv, userId: string) {
  const usage = await env.DB.prepare("select sum(size_bytes) as bytes from daex_hosted_repos where user_id = ? and state <> 'deleted'")
    .bind(userId).first<{ bytes: number | null }>();
  return usage?.bytes ?? 0;
}

export async function meter(env: CloudEnv, row: Pick<HostedRow, "project_id" | "user_id" | "slug">, now: number, pushed = false, received = 0) {
  const id = row.project_id;
  if (pushed) {
    // Some capability versions omit storage usage. Keep an estimate until a measured size is available.
    const [claim] = await env.DB.batch([
      env.DB.prepare("update daex_hosted_repos set last_push_at = ? where project_id = ? and (last_push_at is null or last_push_at <= ?)").bind(now, id, now - 60_000),
      env.DB.prepare("update daex_hosted_repos set size_bytes = size_bytes + ?, updated_at = ? where project_id = ?").bind(received, now, id),
    ]);
    if (claim.meta.changes) {
      let repo;
      try {
        repo = await artifacts(env)?.get(row.slug);
        const info = await repo?.info();
        const size = info?.sizeBytes ?? info?.size_bytes ?? info?.storageBytes;
        if (size != null && Number.isSafeInteger(size) && size >= 0) {
          await env.DB.prepare("update daex_hosted_repos set size_bytes = ? where project_id = ? and updated_at = ?").bind(size, id, now).run();
        }
      } catch {
        reportCloudFailure("artifacts.size_lookup_failed", { projectId: id });
      } finally { repo?.[Symbol.dispose]?.(); }
    }
  }
  const bytes = await usedBytes(env, row.user_id);
  const day = utcDay(now);
  const [, charge] = await env.DB.batch([
    env.DB.prepare(`insert into daex_hosted_usage_days(day,user_id,ops_count,peak_bytes,updated_at)
      select ?,?,1,?,? where not exists(select 1 from account_erasures where user_id = ?)
      on conflict(day,user_id) do update set ops_count = ops_count + 1, peak_bytes = max(peak_bytes, excluded.peak_bytes), updated_at = excluded.updated_at`)
      .bind(day, row.user_id, bytes, now, row.user_id),
    ...spendStatements(env, row.user_id, "artifacts", 150, now),
    ...spendStatements(env, row.user_id, "artifacts", Math.ceil(16_667 * bytes / GB), now, day),
  ]);
  if (charge.meta.changes) await evaluateUnverifiedSpendBackstop(env, now);
}
