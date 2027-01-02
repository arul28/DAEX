import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  createGithubConditionalRequestCache,
  type GithubConditionalRequestBacking,
  type GithubConditionalRequestCache,
  type GithubConditionalRequestKey,
} from "../../../shared/githubConditionalRequestCache";
import { loadNodeSqlite } from "../projects/readOnlySqlite";
import { assertStorageAnswering } from "../state/unansweringRoots";
import { githubCredentialTokenDigest } from "./githubCredentialHealth";

/**
 * The conditional-request (ETag) cache every GitHub service in this process
 * shares, and the file the brain keeps it in across starts.
 *
 * GitHub does not count a `304 Not Modified` against the hourly quota, so a
 * read that carries the `ETag` of its last answer is free when nothing
 * changed. The cache used to live in each GitHub service's memory, keyed by
 * token: a brain start emptied it (56-66% of reads in the first window after a
 * start were counted, against 14% for the same reads warm), each project's
 * service kept its own copy, and three credentials of one GitHub user (the
 * environment's token, `gh`'s, a pasted one) each re-read the same pages.
 *
 * - One memory cache per process, shared by every project's GitHub service.
 * - A credential with no entry of its own borrows the newest ETag any
 *   credential saved for the same resource (`githubConditionalRequestCache.ts`
 *   says why that is safe: a body is only returned on GitHub's own `304`).
 * - In the brain, backed by its own SQLite file next to its other machine
 *   state (`<ADE home>/cache/github-conditional-requests.db`). It is this
 *   computer's: never part of a project database, so never synced to another
 *   machine or a phone. Keys hold a token's SHA-256 digest, never the token.
 *   The desktop window's process keeps memory only (no disk reads on its main
 *   thread).
 * - Bounded: entries unused for a week go, then the least recently used past
 *   4,000 entries or 64 MB of bodies. A body over 4 MB is never written.
 * - Any SQLite failure turns the file off for the rest of the run; reads go
 *   on from memory as before.
 */

const STORE_FILE_NAME = "github-conditional-requests.db";
const STORE_MAX_ENTRIES = 4_000;
const STORE_MAX_BYTES = 64 * 1024 * 1024;
const STORE_MAX_BODY_BYTES = 4 * 1024 * 1024;
const STORE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** `used_at` moves at most this often per entry, so a hit is a read, not a write. */
const STORE_TOUCH_EVERY_MS = 60 * 60_000;
/** Pruned once per this many writes, */
const STORE_PRUNE_EVERY_WRITES = 64;
/** and after any write of a body this large (64 small writes stay far under the bound). */
const STORE_PRUNE_AT_BODY_BYTES = 256 * 1024;

type Logger = { warn(event: string, meta?: Record<string, unknown>): void };

type ConditionalRequestStore = GithubConditionalRequestBacking & { close(): void };

/** SQLite says the file is not a database it can read (`SQLITE_CORRUPT`, `SQLITE_NOTADB`). */
function isDamagedDatabase(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (errcode === 11 || errcode === 26) return true;
  const message = error instanceof Error ? error.message : "";
  return /malformed|not a database|file is encrypted/i.test(message);
}

function openStore(dir: string, logger: Logger | null): ConditionalRequestStore | null {
  const file = path.join(dir, STORE_FILE_NAME);
  let db: DatabaseSync;
  const open = (): DatabaseSync => {
    assertStorageAnswering(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = loadNodeSqlite();
    const opened = new DatabaseSync(file);
    try {
      opened.exec("pragma busy_timeout = 2000");
      const pageCount = opened.prepare("pragma page_count").get() as { page_count?: number } | undefined;
      if (Number(pageCount?.page_count ?? 0) === 0) {
        opened.exec("pragma auto_vacuum = incremental");
      }
      opened.exec("pragma journal_mode = wal");
      opened.exec("pragma synchronous = normal");
      opened.exec(`
        create table if not exists github_conditional_requests (
          key text primary key,
          resource text not null,
          etag text not null,
          link_header text,
          body text not null,
          bytes integer not null,
          saved_at integer not null,
          used_at integer not null
        ) without rowid;
        create index if not exists idx_github_conditional_requests_used_at
          on github_conditional_requests(used_at);
        create index if not exists idx_github_conditional_requests_resource
          on github_conditional_requests(resource, saved_at);
      `);
    } catch (error) {
      // Closed first: on Windows an open file cannot be deleted and recreated.
      try {
        opened.close();
      } catch {
        // Failing already; the caller reports it.
      }
      throw error;
    }
    return opened;
  };
  const warn = (event: string, error: unknown): void => {
    logger?.warn(event, { error: error instanceof Error ? error.message : String(error) });
  };
  const unavailable = (error: unknown): null => {
    warn("github.conditional_request_store_unavailable", error);
    return null;
  };
  try {
    db = open();
  } catch (error) {
    // Locked, busy, or no permission: leave the file alone and keep memory.
    if (!isDamagedDatabase(error)) return unavailable(error);
    // A damaged file is only a cache: start it again once.
    warn("github.conditional_request_store_recreated", error);
    try {
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
      db = open();
    } catch (retryError) {
      return unavailable(retryError);
    }
  }

  let disabled = false;
  let writes = 0;
  const fail = (operation: string, error: unknown): void => {
    if (disabled) return;
    disabled = true;
    logger?.warn("github.conditional_request_store_failed", {
      operation,
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      db.close();
    } catch {
      // Already failing; memory carries on.
    }
  };

  const select = db.prepare("select etag, link_header, body, used_at from github_conditional_requests where key = ?");
  const touch = db.prepare("update github_conditional_requests set used_at = ? where key = ?");
  const upsert = db.prepare(`
    insert into github_conditional_requests (key, resource, etag, link_header, body, bytes, saved_at, used_at)
    values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(key) do update set
      resource = excluded.resource, etag = excluded.etag, link_header = excluded.link_header,
      body = excluded.body, bytes = excluded.bytes, saved_at = excluded.saved_at, used_at = excluded.used_at
  `);
  const removeKey = db.prepare("delete from github_conditional_requests where key = ?");
  const selectLatest = db.prepare(
    "select key, etag, link_header, body, used_at from github_conditional_requests where resource = ? order by saved_at desc limit 1",
  );

  const prune = (now: number): void => {
    const expired = db.prepare("delete from github_conditional_requests where used_at < ?").run(now - STORE_MAX_AGE_MS);
    let removed = Number(expired.changes ?? 0);
    const totals = db.prepare("select count(*) as count, coalesce(sum(bytes), 0) as bytes from github_conditional_requests")
      .get<{ count: number; bytes: number }>() ?? { count: 0, bytes: 0 };
    let count = Number(totals.count);
    let bytes = Number(totals.bytes);
    if (count > STORE_MAX_ENTRIES || bytes > STORE_MAX_BYTES) {
      const oldest = db.prepare("select key, bytes from github_conditional_requests order by used_at asc").all<{ key: string; bytes: number }>();
      const victims: string[] = [];
      for (const row of oldest) {
        if (count <= STORE_MAX_ENTRIES && bytes <= STORE_MAX_BYTES) break;
        victims.push(row.key);
        count -= 1;
        bytes -= Number(row.bytes);
      }
      for (const key of victims) removeKey.run(key);
      removed += victims.length;
    }
    if (removed > 0) {
      db.exec("pragma incremental_vacuum(64)");
    }
  };

  type SavedRow = { etag: string; link_header: string | null; body: string; used_at: number };
  /** A saved row as the cache takes it; an expired one is dropped instead. */
  const readRow = (row: SavedRow | undefined, key: string): { etag: string; linkHeader: string | null; text: string } | null => {
    if (!row) return null;
    const now = Date.now();
    if (now - Number(row.used_at) > STORE_MAX_AGE_MS) {
      removeKey.run(key);
      return null;
    }
    if (now - Number(row.used_at) > STORE_TOUCH_EVERY_MS) touch.run(now, key);
    return { etag: row.etag, linkHeader: row.link_header ?? null, text: row.body };
  };

  return {
    load(key) {
      if (disabled) return null;
      try {
        return readRow(select.get<SavedRow>(key), key);
      } catch (error) {
        fail("load", error);
        return null;
      }
    },
    loadLatest(resource) {
      if (disabled) return null;
      try {
        const row = selectLatest.get<SavedRow & { key: string }>(resource);
        const saved = row ? readRow(row, row.key) : null;
        return row && saved ? { key: row.key, ...saved } : null;
      } catch (error) {
        fail("load", error);
        return null;
      }
    },
    save(key, resource, entry) {
      if (disabled) return;
      if (entry.text.length > STORE_MAX_BODY_BYTES) {
        // Too large to keep: an older copy must not answer for it either.
        try {
          removeKey.run(key);
        } catch (error) {
          fail("save", error);
        }
        return;
      }
      try {
        const now = Date.now();
        upsert.run(key, resource, entry.etag, entry.linkHeader, entry.text, entry.text.length, now, now);
        writes += 1;
        // A large body is pruned at once, so the size bound holds between passes.
        if (writes % STORE_PRUNE_EVERY_WRITES === 1 || entry.text.length >= STORE_PRUNE_AT_BODY_BYTES) prune(now);
      } catch (error) {
        fail("save", error);
      }
    },
    deleteContaining(fragment) {
      if (disabled) return;
      try {
        db.prepare("delete from github_conditional_requests where instr(resource, ?) > 0").run(fragment);
      } catch (error) {
        fail("delete", error);
      }
    },
    close() {
      if (disabled) return;
      disabled = true;
      try {
        db.close();
      } catch {
        // Closing a cache; nothing to keep.
      }
    },
  };
}

let backing: ConditionalRequestStore | null = null;
/** Where the file goes, until the first read that needs it opens it. */
let pending: { dir: string; logger: Logger | null } | null = null;

/** The file, opened on first use: a brain that never reads GitHub keeps no file open. */
function openBacking(): ConditionalRequestStore | null {
  if (pending) {
    const { dir, logger } = pending;
    pending = null;
    backing = openStore(dir, logger);
  }
  return backing;
}

const shared: GithubConditionalRequestCache = createGithubConditionalRequestCache(200, undefined, openBacking);

/** The one conditional-request cache of this process. */
export function sharedGithubConditionalRequestCache(): GithubConditionalRequestCache {
  return shared;
}

/**
 * Tests and benches only: forget what memory holds, as a new process would,
 * and keep the file. What a brain restart looks like to the cache.
 */
export function forgetGithubConditionalRequestMemory(): void {
  shared.forgetMemory();
}

/**
 * Called once by the brain at start: keep the cache in `dir` across starts.
 * The file opens on the first read that needs it. `null` closes the file.
 */
export function keepGithubConditionalRequestsIn(dir: string | null, logger: Logger | null = null): void {
  backing?.close();
  backing = null;
  pending = dir ? { dir, logger } : null;
}

/**
 * The cache key of a GET: the credential (its token's SHA-256 digest, never
 * the token) and the resource (`Accept` header and URL).
 */
export function githubConditionalRequestKey(
  candidate: { token: string },
  accept: string,
  url: string,
): GithubConditionalRequestKey {
  return { who: githubCredentialTokenDigest(candidate.token), resource: `${accept} ${url}` };
}
