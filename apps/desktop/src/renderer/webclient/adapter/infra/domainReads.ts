import type { WebDomainCacheDomain, WebDomainCacheHit } from "../../sync/domainCache";
import type { AdapterInfra } from "../types";
import { stableCacheKey } from "./cacheKey";
import { isTransportFailure } from "./commandCaller";

/** One project copy's place in the saved domain cache, for one account. */
export type DomainScope = {
  peek<T>(domain: WebDomainCacheDomain, subKey: string): WebDomainCacheHit<T> | null;
  put<T>(domain: WebDomainCacheDomain, subKey: string, value: T, signature?: string | null): void;
  drop(domain: WebDomainCacheDomain, subKey: string): void;
};

/**
 * The machine, project and account a read is for, taken when the read STARTS.
 * An answer that arrives after a project switch or an account change is then
 * filed under the project it was asked for, or refused, and never under the
 * one in front now. Null when there is nowhere to save.
 */
export function openDomainScope(
  { client, domainCache, state }: Pick<AdapterInfra, "client" | "domainCache" | "state">,
): DomainScope | null {
  const projectId = state.getProjectId();
  if (!domainCache || !projectId) return null;
  const status = client.getStatus();
  const machineKey = status.selectedEnvId?.trim() || status.hostDeviceId?.trim() || "";
  if (!machineKey) return null;
  const token = domainCache.captureWriteToken();
  return {
    peek: (domain, subKey) => domainCache.peek({ machineKey, projectId, domain, subKey }),
    put: (domain, subKey, value, signature = null) => {
      domainCache.put({ machineKey, projectId, domain, subKey, value, signature, token });
    },
    drop: (domain, subKey) => {
      domainCache.deleteMatching({ machineKey, projectId, domain, subKey, token });
    },
  };
}

export function sameJson(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

const HELD_LISTS_MAX_KEYS = 8;
const CONDITIONAL_READ_TTL_MS = 3_000;
const OUTDATED_READ_RETRIES = 3;

/** `verified` false: rows from the saved copy that the host has not confirmed yet. */
type HeldList<T> = { rows: T[]; signature: string | null; verified: boolean };

export type ConditionalListRead<T> = {
  /** The answer when the host cannot serve the read. It may throw; it is never saved. */
  unavailable: () => T[];
  /** The caller reads again when the rows change, so the saved copy may answer first. */
  allowSaved?: boolean;
};

/**
 * A list the host can answer with "not modified" (`conditional` and
 * `ifNoneMatch`), shown from the saved copy on the first read after a load.
 *
 * - The first read answers from the saved copy at once and asks the host
 *   behind it; `onChanged` runs when the host's rows differ.
 * - Later reads send the held signature. An older host ignores it and answers
 *   the bare array.
 * - A dropped connection answers the held rows until an invalidation says that
 *   they are out of date.
 * - Only the host's own answer is held or saved, never an `unavailable` one.
 */
export function createConditionalList<T>(infra: AdapterInfra, options: {
  action: string;
  domain: WebDomainCacheDomain;
  /** The rows' field in a conditional answer. */
  field: string;
  onChanged: (rows: T[]) => void;
}): {
  read(args: Record<string, unknown>, read: ConditionalListRead<T>): Promise<T[]>;
  /** The host's rows changed: replies in flight are out of date. `dropSaved`: do not show the saved copy either. */
  invalidate(change?: { dropSaved?: boolean }): void;
} {
  const { commands, events, state } = infra;
  const held = new Map<string, HeldList<T>>();
  const dirty = new Set<string>();
  /** The lists that a caller may read from the saved copy. No other list is saved. */
  const savedKeys = new Set<string>();
  let epoch = 0;
  let showSaved = true;
  let disposed = false;

  const reset = (): void => {
    epoch += 1;
    held.clear();
    dirty.clear();
    savedKeys.clear();
    showSaved = true;
  };
  infra.addDispose(events.on("projectBoundary", reset));
  infra.addDispose(() => {
    disposed = true;
    reset();
  });

  function hold(key: string, entry: HeldList<T>): void {
    held.delete(key);
    held.set(key, entry);
    while (held.size > HELD_LISTS_MAX_KEYS) {
      const oldest = held.keys().next().value as string;
      held.delete(oldest);
      dirty.delete(oldest);
    }
  }

  /** `changed`: the host's rows differ from `known`, and nothing newer is on its way. */
  async function ask(
    args: Record<string, unknown>,
    key: string,
    subKey: string,
    known: HeldList<T> | null,
    { unavailable, allowSaved = false }: ConditionalListRead<T>,
  ): Promise<{ rows: T[]; changed: boolean; outdated?: true }> {
    const startedEpoch = epoch;
    const scope = openDomainScope(infra);
    // Saved rows that the host has not confirmed answer only a caller that takes them.
    const shown = known && (known.verified || allowSaved) ? known.rows : null;
    // Another read can confirm newer rows while this one waits for the host.
    const withoutHost = (): T[] | null => {
      const newest = held.get(key);
      return newest?.verified && !dirty.has(key) ? newest.rows : shown;
    };
    let hostAnswered = true;
    let answer: unknown;
    try {
      answer = await commands.call<unknown>(options.action, {
        ...args,
        conditional: true,
        ...(known?.signature ? { ifNoneMatch: known.signature } : {}),
      }, {
        fallback: () => {
          hostAnswered = false;
          return unavailable();
        },
        idempotent: true,
        cacheTtlMs: CONDITIONAL_READ_TTL_MS,
        // The held rows are this list's answer for a lost connection. The
        // caller's own copy would come back here as if the host had answered.
        retainLastRead: false,
      });
    } catch (error) {
      const rows = dirty.has(key) ? null : withoutHost();
      if (rows && isTransportFailure(error)) return { rows, changed: false };
      throw error;
    }
    if (!hostAnswered) return { rows: withoutHost() ?? (answer as T[]), changed: false };
    const bare = Array.isArray(answer);
    const signed = (bare ? {} : answer ?? {}) as Record<string, unknown>;
    const notModified = signed.notModified === true && known !== null;
    const rows = notModified ? known.rows : bare ? answer : signed[options.field];
    if (!Array.isArray(rows)) return { rows: withoutHost() ?? unavailable(), changed: false };
    if (disposed || startedEpoch !== epoch) return { rows: rows as T[], changed: false, outdated: true };
    const signature = typeof signed.signature === "string" && signed.signature.trim() ? signed.signature : null;
    const next: HeldList<T> = { rows: rows as T[], signature: signature ?? (notModified ? known.signature : null), verified: true };
    dirty.delete(key);
    hold(key, next);
    if (savedKeys.has(key)) scope?.put(options.domain, subKey, next.rows, next.signature);
    const changed = !notModified && (
      !known
      || known.signature !== next.signature
      || (next.signature === null && !sameJson(known.rows, next.rows))
    );
    return { rows: next.rows, changed };
  }

  return {
    async read(args, read) {
      const subKey = stableCacheKey(args);
      const projectId = state.getProjectId() ?? "";
      const key = `${projectId}\u0000${subKey}`;
      const known = held.get(key) ?? null;
      if (read.allowSaved) savedKeys.add(key);
      if (!known && read.allowSaved && showSaved) {
        const saved = openDomainScope(infra)?.peek<T[]>(options.domain, subKey);
        if (saved && Array.isArray(saved.value) && saved.value.length > 0) {
          const seed: HeldList<T> = { rows: saved.value, signature: saved.signature, verified: false };
          hold(key, seed);
          void ask(args, key, subKey, seed, read).then(
            ({ rows, changed }) => {
              if (changed) options.onChanged(rows);
            },
            // The saved rows stay on screen. The next read asks the host and
            // reports its own error, and a reconnect invalidates every list.
            () => undefined,
          );
          return seed.rows;
        }
      }
      let before = known;
      let answer = await ask(args, key, subKey, before, read);
      // The rows changed while the host answered: ask again, so an older reply
      // never replaces a newer one on screen. A few times only, or steady
      // changes would keep the caller waiting.
      for (let retry = 0; answer.outdated; retry += 1) {
        if (disposed || (state.getProjectId() ?? "") !== projectId) return answer.rows;
        const newest = held.get(key) ?? null;
        if (newest?.verified && newest !== before && !dirty.has(key)) return newest.rows;
        if (retry >= OUTDATED_READ_RETRIES) return answer.rows;
        before = newest;
        answer = await ask(args, key, subKey, before, read);
      }
      return answer.rows;
    },
    invalidate({ dropSaved = false } = {}) {
      epoch += 1;
      if (dropSaved) showSaved = false;
      for (const key of held.keys()) dirty.add(key);
    },
  };
}
