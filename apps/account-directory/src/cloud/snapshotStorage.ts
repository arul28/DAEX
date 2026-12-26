import { CloudProviderError, type CloudProvider } from "./provider";
import { reportCloudFailure, type CloudEnv } from "./store";

/**
 * What the provider stores for each repository's snapshots
 * (`cloud_repo_snapshots`), for the daily cost report. A refresh publishes
 * another revision under the same template, and every revision bills until the
 * template is deleted: a refresh that failed keeps its earlier ones, and one
 * being deleted keeps them all until it is gone. So the size is read from the
 * template, never from the row's own state or its latest `size_bytes`.
 */

/** Templates one daily run reads: past this many, the ones read longest ago wait for the next day. */
const READS_PER_RUN = 300;
/** Read at once: the connections a Worker opens at the same time. */
const READS_AT_ONCE = 6;

/**
 * From the daily run, before the cost report. A read that fails keeps the last
 * answer, and enough of them end the run: a provider that is down must not hold the report up.
 */
export async function refreshSnapshotStorage(env: CloudEnv, provider: CloudProvider, now: number): Promise<void> {
  // Never read first, then the ones changed since their read, then the oldest read.
  const rows = (await env.DB.prepare(`
    select id, snapshot_name from cloud_repo_snapshots
    order by stored_read_at is not null, stored_read_at > updated_at, stored_read_at limit ?
  `).bind(READS_PER_RUN).all<{ id: string; snapshot_name: string }>()).results ?? [];
  let failed = 0;
  let code: string | null = null;
  for (let from = 0; from < rows.length && failed < READS_AT_ONCE; from += READS_AT_ONCE) {
    const writes = await Promise.all(rows.slice(from, from + READS_AT_ONCE).map(async (row) => {
      try {
        // No template: a first build not taken yet, or one already deleted. Nothing is stored.
        const stored = (await provider.getTemplate(row.snapshot_name))?.stored ?? { bytes: 0, unsized: 0 };
        return [env.DB.prepare("update cloud_repo_snapshots set stored_bytes = ?, stored_unsized = ?, stored_read_at = ? where id = ?")
          .bind(stored.bytes, stored.unsized, now, row.id)];
      } catch (error) {
        failed += 1;
        code = error instanceof CloudProviderError ? error.code : "unknown";
        return [];
      }
    }));
    if (writes.flat().length) await env.DB.batch(writes.flat());
  }
  if (failed) reportCloudFailure("cloud.snapshot_storage_read_failed", { count: failed, code });
}

/**
 * SQL over `cloud_repo_snapshots`: each account's stored bytes and the
 * revisions whose size nobody knows, for rows made before `?`. A row not read
 * yet counts its latest size, and one that may hold something with no size as unknown.
 */
export const ACCOUNT_SNAPSHOTS_SQL = `
  select user_id, sum(coalesce(stored_bytes, size_bytes, 0)) as bytes, sum(coalesce(stored_bytes, size_bytes, 0) > 0) as known,
    sum(coalesce(stored_unsized, size_bytes is null and status in ('ready', 'saving'))) as unknown
  from cloud_repo_snapshots where created_at < ? group by user_id having bytes > 0 or unknown > 0`;
