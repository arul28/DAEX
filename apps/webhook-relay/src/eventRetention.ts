// How long the relay keeps stored events, and how they leave. Every delivery is
// a row in one D1 database, and D1 refuses every insert once a database holds
// 10 GB. Three rules keep ingest alive:
//
//   * The cron deletes expired rows, so retention never waits for an insert.
//     (Until December 2026 only a stored delivery started it: the database
//     filled up, no insert succeeded, and nothing was ever deleted again.)
//   * Deletes run in small batches. One statement for a large backlog passes
//     D1's 30 s limit, is rolled back, and frees nothing.
//   * An insert that finds the database full makes room and tries once more.

import * as Sentry from "@sentry/cloudflare";
import { claimPeriodicRun, type RelayEnv } from "./shared";

export type EventTable = "github_events" | "linear_events" | "cursor_events" | "custom_hook_events";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Days each table keeps a row. GitHub events are nearly the whole database, so
 * they go first (`EVENT_RETENTION_DAYS` overrides that one). The others are a
 * few MB in all and keep longer: their readers are not told that an event
 * expired unread, so a computer that was off for a weekend must still find it.
 */
const RETENTION_DAYS: Record<EventTable, number> = {
  github_events: 2,
  linear_events: 7,
  cursor_events: 7,
  custom_hook_events: 3,
};

const PRUNE_BATCH_ROWS = 1_000;
/** 25,000 rows a run and 48 runs a day: seven times the 170,000 rows a day of December 2026. */
const PRUNE_BATCHES_PER_CRON = 25;
/** After a delivery the Worker lives about 30 s, and the cron does the bulk. */
const PRUNE_BATCHES_PER_DELIVERY = 2;
const PRUNE_AFTER_DELIVERY_INTERVAL_MS = 10 * 60 * 1000;
/** Room for hundreds of new events, yet a burst of failed inserts that each free this much drops little history. */
const FULL_DATABASE_PRUNE_ROWS = 500;

/** Days `table` keeps a row. The repository events answer tells ADE this number. */
export function retentionDays(env: RelayEnv, table: EventTable): number {
  const configured = table === "github_events" ? Number(env.EVENT_RETENTION_DAYS ?? Number.NaN) : Number.NaN;
  return Number.isFinite(configured) ? Math.max(1, Math.trunc(configured)) : RETENTION_DAYS[table];
}

/** Rows of `table` received before this time have expired. */
export function retentionCutoff(env: RelayEnv, table: EventTable): string {
  return new Date(Date.now() - retentionDays(env, table) * DAY_MS).toISOString();
}

/** One bounded delete of the oldest rows received before `cutoff`; answers how many went. */
async function deleteOldestRows(db: D1Database, table: EventTable, cutoff: string, limit: number): Promise<number> {
  // Clients page by `seq:<rowid>`, and SQLite gives a table without
  // AUTOINCREMENT the rowid after its highest one. A quiet table that lost its
  // newest row would number the next event behind every client's cursor.
  // `custom_hook_events.seq` is AUTOINCREMENT, so an expired request always goes.
  const keepNewest = table === "custom_hook_events" ? "" : `and rowid <> (select max(rowid) from ${table})`;
  const result = await db
    .prepare(`
      delete from ${table}
       where rowid in (
         select rowid from ${table}
          where received_at < ? ${keepNewest}
          order by received_at
          limit ?
       )
    `)
    .bind(cutoff, limit)
    .run();
  return result.meta?.changes ?? 0;
}

async function pruneExpiredEvents(env: RelayEnv, table: EventTable, maxBatches: number): Promise<number> {
  const cutoff = retentionCutoff(env, table);
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const changes = await deleteOldestRows(env.DB, table, cutoff, PRUNE_BATCH_ROWS);
    deleted += changes;
    if (changes < PRUNE_BATCH_ROWS) break;
  }
  return deleted;
}

/**
 * After a stored delivery: a short sweep of its table, at most once per ten
 * minutes per isolate. False when it was not due.
 */
export async function pruneEventsAfterDelivery(env: RelayEnv, table: EventTable): Promise<boolean> {
  if (!claimPeriodicRun(env.DB, `prune-${table}`, PRUNE_AFTER_DELIVERY_INTERVAL_MS)) return false;
  await pruneExpiredEvents(env, table, PRUNE_BATCHES_PER_DELIVERY);
  return true;
}

/** From the cron: every table's expired rows. A table that fails does not stop the others; its error is thrown at the end. */
export async function pruneAllExpiredEvents(env: RelayEnv): Promise<void> {
  const deleted: Partial<Record<EventTable, number>> = {};
  let failure: unknown = null;
  for (const table of Object.keys(RETENTION_DAYS) as EventTable[]) {
    try {
      const count = await pruneExpiredEvents(env, table, PRUNE_BATCHES_PER_CRON);
      if (count > 0) deleted[table] = count;
    } catch (error) {
      failure ??= error;
    }
  }
  if (Object.keys(deleted).length > 0) console.log(JSON.stringify({ kind: "event_retention_ran", deleted }));
  if (failure) throw failure;
}

function isDatabaseFull(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (/Exceeded maximum DB size/i.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Stores one event. When the database is full, deletes the oldest GitHub events
 * (expired ones first, then live ones) and tries once more, so ingest recovers
 * without the cron. Only GitHub events give way, whichever table the insert is
 * for: they are nearly all of the size, and ADE can read a repository's state
 * from GitHub again. A lost Linear or custom webhook delivery is gone.
 */
export async function insertEvent(env: RelayEnv, insert: D1PreparedStatement): Promise<D1Result> {
  try {
    return await insert.run();
  } catch (error) {
    if (!isDatabaseFull(error)) throw error;
    const deleted = await deleteOldestRows(env.DB, "github_events", new Date().toISOString(), FULL_DATABASE_PRUNE_ROWS);
    const fields = { kind: "relay_database_full", deleted };
    console.warn(JSON.stringify(fields));
    Sentry.captureMessage("relay_database_full", { level: "error", extra: fields });
    return await insert.run();
  }
}
