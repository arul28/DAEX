/**
 * DAEX Scouts (`bot` in code): asks kept on this brain until a scout's DAEX
 * Cloud home can take them (`botHostRouter.ts`).
 *
 * A cloud home with no computer or chat yet (a new one, or one the idle
 * cleanup deleted and the router launched again), or an account queue that
 * failed for a moment: the ask waits here, on disk (`deferred-asks.json` in
 * the router's state folder), and goes on the next registry change. An entry
 * leaves only once a chat or the account's queue took it, or once it can
 * never go (its scout deleted, a refusal). A person's message that was refused,
 * or that waited a day, stops waiting but stays (`refused`, with why) until
 * the person takes its words back or drops it. A keep that can't be written is
 * reported, so nobody is told an ask is queued when nothing holds it.
 */
import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { isBotId, type BotAskArgs } from "../../../../desktop/src/shared/types/bots";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";

/** One kept ask, or (`personStart`) the person's first message to a new cloud scout, sent as their queued message. */
export type DeferredAsk = { ask: BotAskArgs; at: number; personStart?: true; clientSendId?: string | null; /** Why it will not be sent: it waits no more, and blocks no other. */ refused?: string };

/** One try at a kept entry: a chat or the queue has it, it can never go, it waits, or the account refused it (why). */
export type DeferredAttempt = "taken" | "dropped" | "kept" | { refused: string };

const DEFERRED_FILE = "deferred-asks.json";
const DEFERRED_MAX_AGE_MS = 24 * 60 * 60_000;
/** So many may wait at once; one more is not taken, and its sender is told. None that is here is dropped for another. */
const DEFERRED_MAX = 200;
const WAITED_A_DAY = `${BRAND.NAME} tried for a day and couldn't deliver this message.`;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sameRequest = (left: DeferredAsk, right: DeferredAsk): boolean =>
  left.ask.botId === right.ask.botId && left.ask.requestId === right.ask.requestId;
const sameEntry = (left: DeferredAsk, right: DeferredAsk): boolean => sameRequest(left, right) && left.at === right.at;

export type BotDeferredQueue = {
  /** The entries that wait now (younger than a day). */
  read(): DeferredAsk[];
  /** One scout's messages from the person that will not be sent, each with why (`refused`), oldest first. */
  refused(botId: string): DeferredAsk[];
  /** Keeps one entry, in place of any for the same scout and request. False when it could not be written, or too many wait. */
  keep(entry: DeferredAsk): boolean;
  /** True while this very entry (same request, same time) is kept: false once the person took it back. */
  holds(entry: DeferredAsk): boolean;
  /** Removes one entry (e.g. a first-start launch that failed immediately and reported back to the user). */
  remove(botId: string, requestId: string): boolean;
  /** Removes one or all queued person-start entries for one scout, returning how many were removed and how many remain for that scout. */
  removePersonStarts(botId: string, clientSendId?: string | null): { ok: boolean; removed: number; left: number };
  /**
   * Tries every kept entry once; an entry leaves only when taken or dropped.
   * One flush at a time: a second call waits for the one that runs. A person's
   * message never passes an earlier one that still waits for the same scout.
   */
  flush(): Promise<void>;
};

export function createBotDeferredQueue(args: {
  stateDir: string;
  now: () => number;
  logger: { warn: (event: string, meta?: Record<string, unknown>) => void };
  /** One try at one entry. A throw counts as `kept`. */
  attempt: (entry: DeferredAsk) => Promise<DeferredAttempt>;
  isDisposed: () => boolean;
  /** The scout is not this account's any more: its refused messages go too, as its waiting ones do. */
  isGone: (botId: string) => boolean;
  /** Messages of the person stopped waiting (`refused`): windows read them again. */
  onRefused?: () => void;
}): BotDeferredQueue {
  const { now, logger } = args;
  const file = path.join(args.stateDir, DEFERRED_FILE);

  /** Every entry on disk: those that wait, and the person's refused ones. */
  const readAll = (): DeferredAsk[] => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    let entries: DeferredAsk[];
    let ended = false;
    try {
      const raw = JSON.parse(text) as unknown;
      if (!Array.isArray(raw)) throw new Error("not a list");
      entries = raw
        .filter((entry): entry is DeferredAsk => isRecord(entry) && isRecord(entry.ask) && typeof entry.at === "number"
          && isBotId((entry.ask as BotAskArgs).botId) && (entry.personStart === true || now() - entry.at < DEFERRED_MAX_AGE_MS))
        .map((entry) => {
          if (entry.refused || now() - entry.at < DEFERRED_MAX_AGE_MS) return entry;
          ended = true;
          return { ...entry, refused: WAITED_A_DAY };
        });
    } catch (error) {
      // Kept aside rather than written over with the next keep.
      let movedTo: string | null = `${file}.corrupt-${now()}`;
      try {
        fs.renameSync(file, movedTo);
      } catch {
        // Nothing more to do (Windows refuses a rename of a file another process holds); the next write replaces it.
        movedTo = null;
      }
      logger.warn("bots.deferred_asks_unreadable", { error: errorText(error), movedTo });
      return [];
    }
    // Saved first, so windows hear of it once.
    if (ended && write(entries)) args.onRefused?.();
    return entries;
  };

  const read = (): DeferredAsk[] => readAll().filter((entry) => !entry.refused);
  const refused = (botId: string): DeferredAsk[] => readAll().filter((entry) => entry.refused && entry.ask.botId === botId);

  const write = (entries: DeferredAsk[]): boolean => {
    try {
      fs.mkdirSync(args.stateDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(file, JSON.stringify(entries), { mode: 0o600 });
      return true;
    } catch (error) {
      logger.warn("bots.deferred_asks_write_failed", { error: errorText(error) });
      return false;
    }
  };

  const keep = (entry: DeferredAsk): boolean => {
    // A refused message sent again is a new wait: it goes to the end.
    const entries = readAll().filter((existing) => !(existing.refused && sameRequest(existing, entry)));
    const existingIndex = entries.findIndex((existing) => sameRequest(existing, entry));
    if (existingIndex !== -1) {
      // Preserve order and original timestamp when a retry updates an already-held entry.
      entries[existingIndex] = { ...entry, at: entries[existingIndex]!.at };
    } else {
      if (entries.filter((existing) => !existing.refused).length >= DEFERRED_MAX) return false;
      entries.push(entry);
    }
    return write(entries);
  };

  const remove = (botId: string, requestId: string): boolean => {
    const entries = readAll();
    const next = entries.filter((existing) => !(existing.ask.botId === botId && existing.ask.requestId === requestId));
    if (next.length === entries.length) return true;
    return write(next);
  };

  const removePersonStarts = (botId: string, clientSendId?: string | null): { ok: boolean; removed: number; left: number } => {
    const entries = readAll();
    const targetSendId = typeof clientSendId === "string" && clientSendId.trim() ? clientSendId.trim() : null;
    const matchesTarget = (existing: DeferredAsk): boolean => {
      if (existing.ask.botId !== botId || !existing.personStart) return false;
      // Taking back all that wait leaves the refused ones: their words are still the person's to keep or drop.
      if (!targetSendId) return !existing.refused;
      return existing.clientSendId === targetSendId || existing.ask.requestId === targetSendId || existing.ask.requestId === `personstart-${botId}-${targetSendId}`;
    };
    const next = entries.filter((existing) => !matchesTarget(existing));
    const removed = entries.length - next.length;
    if (removed > 0 && !write(next)) {
      const left = entries.filter((existing) => existing.ask.botId === botId && existing.personStart && !existing.refused).length;
      return { ok: false, removed: 0, left };
    }
    const left = next.filter((existing) => existing.ask.botId === botId && existing.personStart && !existing.refused).length;
    return { ok: true, removed, left };
  };

  const holds = (entry: DeferredAsk): boolean => read().some((existing) => sameEntry(existing, entry));

  const flushOnce = async (): Promise<void> => {
    const all = readAll();
    const entries = all.filter((entry) => !entry.refused);
    const gone = all.filter((entry) => entry.refused && args.isGone(entry.ask.botId));
    const refusals = new Map<DeferredAsk, string>();
    const startWaits = new Set<string>();
    for (const entry of entries) {
      if (entry.personStart && startWaits.has(entry.ask.botId)) continue;
      // Taken back while an earlier one was out.
      if (!holds(entry)) continue;
      const outcome = await args.attempt(entry).catch((): DeferredAttempt => "kept");
      if (typeof outcome === "object") refusals.set(entry, outcome.refused);
      else if (outcome !== "kept") gone.push(entry);
      else if (entry.personStart) startWaits.add(entry.ask.botId);
    }
    if (!gone.length && !refusals.size) return;
    // Read again: asks kept meanwhile stay. Only the very entries tried
    // leave (same request and same time), never a newer keep of the request.
    const left = readAll().filter((entry) => !gone.some((done) => sameEntry(done, entry))).map((entry) => {
      const why = [...refusals].find(([tried]) => sameEntry(tried, entry))?.[1];
      return why ? { ...entry, refused: why } : entry;
    });
    if (write(left) && refusals.size) args.onRefused?.();
  };

  let flushing: Promise<void> | null = null;
  const flush = (): Promise<void> => {
    if (args.isDisposed()) return Promise.resolve();
    flushing ??= Promise.resolve().then(flushOnce).finally(() => { flushing = null; });
    return flushing;
  };

  return { read, refused, keep, holds, remove, removePersonStarts, flush };
}
