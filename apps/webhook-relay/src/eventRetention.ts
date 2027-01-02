// How long the relay keeps stored events, and how they leave. Every delivery is
// a row in one D1 database, and D1 refuses every insert once a database holds
// 10 GB. Three rules keep ingest alive:
//
//   * The cron deletes expired rows, so retention never waits for an insert.
//     (Until December 2026 only a stored delivery started it: the database
//     filled up, no insert succeeded, and nothing was ever deleted again.)
//   * Deletes run in small batches. One statement for a large backlog passes
//     D1's 30 s limit, is rolled back, and frees nothing.
//   * A GitHub insert that finds the database full makes room and tries again.

import * as Sentry from "@sentry/cloudflare";
import { claimPeriodicRun, encoder, pageStartSql, type RelayEnv } from "./shared";

type EventTable = "github_events" | "linear_events" | "cursor_events" | "custom_hook_events";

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
/** Room for hundreds of new events, at most once per interval in each isolate, so a burst drops little history. */
const FULL_DATABASE_PRUNE_ROWS = 500;
/** A larger event deletes one more row for each of these bytes, up to one batch. A stored event averages 2,300 bytes, and a trimmed check event is under 1,000. */
const FULL_DATABASE_BYTES_PER_ROW = 512;
const FULL_DATABASE_PRUNE_INTERVAL_MS = 1_000;
/**
 * Tries of one insert, with waits of 400, 800 and 1,200 ms: far inside GitHub's
 * 10 s. The first two together pass the interval, so a large event that a small
 * one's delete did not help makes its own room on its third try.
 */
const FULL_DATABASE_ATTEMPTS = 4;
const FULL_DATABASE_WAIT_MS = 400;

/** Days `table` keeps a row. */
function retentionDays(env: RelayEnv, table: EventTable): number {
  const configured = table === "github_events" ? Number.parseInt(env.EVENT_RETENTION_DAYS ?? "", 10) : Number.NaN;
  return configured >= 1 ? configured : RETENTION_DAYS[table];
}

/** Rows of `table` received before this time have expired. */
export function retentionCutoff(env: RelayEnv, table: EventTable): string {
  return new Date(Date.now() - retentionDays(env, table) * DAY_MS).toISOString();
}

/**
 * How much GitHub history the relay holds, for the repository events answer.
 * ADE repairs what it missed after a longer absence, so when a full database
 * made live events go early, this is the age of the oldest one left, often
 * under a day. Read the page, its fallback cursor and the oldest timestamp
 * in one D1 batch so a delivery or a prune cannot change the answer between reads.
 *
 * `retentionDays` is for ADE from before `retentionMs`, which reads any value
 * under one day as one day.
 */
export type GitHubHistoryBoundsRow = { at: string | null; seq?: number };

export function gitHubHistoryBoundsStatement(env: RelayEnv, sequence: number | null): D1PreparedStatement {
  return sequence === null
    ? env.DB.prepare("select min(received_at) as at from github_events")
    : env.DB.prepare(`select min(received_at) as at, ${pageStartSql("github_events")} as seq from github_events`).bind(sequence, sequence);
}

export function parseGitHubHistoryBounds(env: RelayEnv, history: D1Result<GitHubHistoryBoundsRow>): {
  after: string | null;
  retention: { retentionMs: number; retentionDays: number };
} {
  const configured = retentionDays(env, "github_events") * DAY_MS;
  const oldest = history.results[0]!;
  const age = oldest.at ? Date.now() - Date.parse(oldest.at) : configured;
  const retentionMs = Math.max(0, Math.min(configured, age));
  return {
    after: oldest.seq == null ? null : `seq:${oldest.seq}`,
    retention: { retentionMs, retentionDays: Math.max(1, retentionMs / DAY_MS) },
  };
}

export async function readGitHubPageWithHistory<Row>(env: RelayEnv, page: D1PreparedStatement, sequence: number | null) {
  const bounds = gitHubHistoryBoundsStatement(env, sequence);
  const [events, history] = await env.DB.batch([page, bounds]) as [D1Result<Row>, D1Result<GitHubHistoryBoundsRow>];
  const parsed = parseGitHubHistoryBounds(env, history);
  return {
    rows: events.results,
    after: parsed.after,
    retention: parsed.retention,
  };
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
      console.error(JSON.stringify({ kind: "event_retention_failed", table, error: error instanceof Error ? error.message : String(error) }));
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
 * Stores one GitHub event. When the database is full, deletes the oldest GitHub
 * events (expired ones first, then live ones) and tries again, so ingest
 * recovers without the cron. Deliveries come in bursts that all find it full:
 * one of them per isolate deletes, and the others wait for the room it makes.
 * One insert deletes at most once, also when its delete outlasts the interval.
 *
 * Only GitHub inserts do this. Anyone can post to a custom webhook URL, and one
 * tenant's requests must not delete another's events. Those inserts fail until
 * the next GitHub delivery makes room, seconds later.
 */
export async function insertGitHubEvent(env: RelayEnv, insert: D1PreparedStatement, payloadJson: string): Promise<D1Result> {
  let pruned = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await insert.run();
    } catch (error) {
      if (!isDatabaseFull(error) || attempt >= FULL_DATABASE_ATTEMPTS) throw error;
      if (!pruned && claimPeriodicRun(env.DB, "make-room", FULL_DATABASE_PRUNE_INTERVAL_MS)) {
        pruned = true;
        // Reported first: the delete can fail too.
        console.warn(JSON.stringify({ kind: "relay_database_full" }));
        Sentry.captureMessage("relay_database_full", { level: "error" });
        const rowsForPayload = Math.ceil(encoder.encode(payloadJson).byteLength / FULL_DATABASE_BYTES_PER_ROW);
        const rows = Math.min(PRUNE_BATCH_ROWS, Math.max(FULL_DATABASE_PRUNE_ROWS, rowsForPayload));
        await deleteOldestRows(env.DB, "github_events", new Date().toISOString(), rows);
      } else {
        await new Promise((resolve) => setTimeout(resolve, FULL_DATABASE_WAIT_MS * attempt));
      }
    }
  }
}
