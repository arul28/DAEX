export type GithubConditionalRequestCacheEntry = {
  etag: string;
  data: unknown;
  linkHeader: string | null;
};

/**
 * One cached GET: `who` is the credential that read it (its token's digest),
 * `resource` what it read (`Accept` header and URL). Several credentials of
 * one GitHub user (the environment's token, `gh`'s, a pasted one) read the
 * same resources.
 */
export type GithubConditionalRequestKey = { who: string; resource: string };

type StoredEntry = { entry: GithubConditionalRequestCacheEntry; bytes: number; resource: string };

/**
 * Where entries outlive the process (`githubConditionalRequestStore.ts`, the
 * brain's own file). The memory cache stays the fast path; a miss there asks
 * the store, so a brain that just started still sends `If-None-Match` for
 * everything it read before, and GitHub answers a `304` that costs nothing.
 */
export type GithubConditionalRequestBacking = {
  load(key: string): { etag: string; linkHeader: string | null; text: string } | null;
  /** The newest entry any credential saved for `resource`. */
  loadLatest(resource: string): { key: string; etag: string; linkHeader: string | null; text: string } | null;
  save(key: string, resource: string, entry: { etag: string; linkHeader: string | null; text: string }): void;
  deleteContaining(fragment: string): void;
};

/** A body as `apiRequest` parses it: JSON when it is JSON, else the text itself. */
export function parseGithubResponseText(text: string): unknown {
  try {
    return text.trim().length ? JSON.parse(text) : {};
  } catch {
    return text;
  }
}

/**
 * Bodies the cache keeps, counted by the length of their response text. A
 * GitHub page holds at most 100 items, so a PR list is about 1.5 MB of text and
 * this keeps ten of them beside the small entries: the PR tab's lists stay
 * cached, and 200 large pages can no longer pin a few hundred MB.
 */
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Makes equal strings in a parsed body one string. A PR list repeats the same
 * `head.repo`, `base.repo` and owner objects in every item, each with dozens of
 * API URLs, and `JSON.parse` gives every copy its own string: one heap snapshot
 * held 576 copies of one owner's URLs. Each value is swapped for an equal
 * string at the same key, so the data reads the same to every caller.
 */
function shareEqualStrings(value: unknown, pool: Map<string, string>): unknown {
  if (typeof value === "string") {
    const shared = pool.get(value);
    if (shared !== undefined) return shared;
    pool.set(value, value);
    return value;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if ((item !== null && typeof item === "object") || typeof item === "string") {
        value[index] = shareEqualStrings(item, pool);
      }
    }
    return value;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const field = record[key];
      if ((field !== null && typeof field === "object") || typeof field === "string") {
        record[key] = shareEqualStrings(field, pool);
      }
    }
  }
  return value;
}

const fullKey = (key: GithubConditionalRequestKey): string => `${key.who}\n${key.resource}`;

/**
 * ETags of GitHub GETs and the bodies they named.
 *
 * `begin` hands back the entry to send `If-None-Match` with: the requesting
 * credential's own, or, when it has none, the newest one another credential
 * saved for the same resource. A body is only ever returned on GitHub's own
 * `304` to the request that carried its ETag, so GitHub has checked that this
 * credential may read it and that its answer is that same body; when it is
 * not (another user, other permissions, a newer version), GitHub answers
 * `200` and that is stored as the credential's own. Borrowing is never worse
 * than asking without an ETag, and three credentials of one user stop
 * re-reading each other's pages.
 */
export function createGithubConditionalRequestCache(
  maxSize = 200,
  maxBytes = DEFAULT_MAX_BYTES,
  backing: () => GithubConditionalRequestBacking | null = () => null,
) {
  const entries = new Map<string, StoredEntry>();
  /** The newest entry per resource, whoever read it: what a credential with none borrows. */
  const latestByResource = new Map<string, string>();
  const activeConditionalRequests = new Map<string, number>();
  let totalBytes = 0;

  const release = (key: string): void => {
    const count = activeConditionalRequests.get(key) ?? 0;
    if (count <= 1) activeConditionalRequests.delete(key);
    else activeConditionalRequests.set(key, count - 1);
  };

  const remove = (key: string): void => {
    const stored = entries.get(key);
    if (!stored) return;
    entries.delete(key);
    totalBytes -= stored.bytes;
    if (latestByResource.get(stored.resource) === key) latestByResource.delete(stored.resource);
  };

  const touch = (key: string): GithubConditionalRequestCacheEntry | null => {
    const stored = entries.get(key);
    if (!stored) return null;
    entries.delete(key);
    entries.set(key, stored);
    return stored.entry;
  };

  /** The least recently used entry with no request waiting on its etag. */
  const evictable = (): string | null => {
    for (const candidate of entries.keys()) {
      if (!activeConditionalRequests.has(candidate)) return candidate;
    }
    return null;
  };

  function keepInMemory(key: string, resource: string, entry: GithubConditionalRequestCacheEntry, bytes: number): void {
    remove(key);
    // A body larger than the whole budget would evict everything else and
    // still not fit; the request it came from simply runs without an etag.
    if (bytes > maxBytes) return;
    while ((entries.size >= maxSize || totalBytes + bytes > maxBytes) && entries.size > 0) {
      const victim = evictable();
      if (!victim) break;
      remove(victim);
    }
    shareEqualStrings(entry.data, new Map());
    entries.set(key, { entry, bytes, resource });
    totalBytes += bytes;
    latestByResource.set(resource, key);
  }

  /** A memory miss: what this brain kept on disk, back in memory. */
  const loadSaved = (
    key: string,
    resource: string,
    saved: { etag: string; linkHeader: string | null; text: string } | null | undefined,
  ): GithubConditionalRequestCacheEntry | null => {
    if (!saved) return null;
    const entry = { etag: saved.etag, data: parseGithubResponseText(saved.text), linkHeader: saved.linkHeader };
    keepInMemory(key, resource, entry, saved.text.length);
    return entry;
  };

  /** This credential's entry, else the newest any credential has for the resource. */
  const find = (key: GithubConditionalRequestKey): { key: string; entry: GithubConditionalRequestCacheEntry } | null => {
    const own = fullKey(key);
    const mine = touch(own) ?? loadSaved(own, key.resource, backing()?.load(own));
    if (mine) return { key: own, entry: mine };
    const latest = latestByResource.get(key.resource);
    const borrowed = latest ? touch(latest) : null;
    if (latest && borrowed) return { key: latest, entry: borrowed };
    const saved = backing()?.loadLatest(key.resource);
    if (!saved) return null;
    const entry = loadSaved(saved.key, key.resource, saved);
    return entry ? { key: saved.key, entry } : null;
  };

  return {
    /**
     * The entry to send `If-None-Match` with, held from eviction until
     * `release`. On a `304`, answer with `entry`: it is what GitHub compared.
     */
    begin(key: GithubConditionalRequestKey): {
      entry: GithubConditionalRequestCacheEntry;
      release: () => void;
    } | null {
      const found = find(key);
      if (!found) return null;
      activeConditionalRequests.set(found.key, (activeConditionalRequests.get(found.key) ?? 0) + 1);
      let released = false;
      return {
        entry: found.entry,
        release: () => {
          if (released) return;
          released = true;
          release(found.key);
        },
      };
    },
    /** Tests and benches: forget memory, keep the backing store, as a new process would. */
    forgetMemory(): void {
      entries.clear();
      latestByResource.clear();
      totalBytes = 0;
    },
    /** Drops every entry whose resource contains `fragment`, here and in the backing store. */
    deleteContaining(fragment: string): void {
      for (const [key, stored] of [...entries]) {
        if (stored.resource.includes(fragment)) remove(key);
      }
      backing()?.deleteContaining(fragment);
    },
    /**
     * `text` is the response text the entry was parsed from: its length is
     * what the entry weighs here, and it is what the backing store keeps.
     */
    store(key: GithubConditionalRequestKey, entry: GithubConditionalRequestCacheEntry, text: string): void {
      const own = fullKey(key);
      keepInMemory(own, key.resource, entry, text.length);
      backing()?.save(own, key.resource, { etag: entry.etag, linkHeader: entry.linkHeader, text });
    },
  };
}

export type GithubConditionalRequestCache = ReturnType<typeof createGithubConditionalRequestCache>;
