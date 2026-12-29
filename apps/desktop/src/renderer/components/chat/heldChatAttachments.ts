import type { AgentChatEventEnvelope, AgentChatFileRef } from "../../../shared/types";
import { HELD_ATTACHMENT_PATH_PREFIX, heldAttachmentGoneMessage } from "../../../shared/cloudLaneLaunch";
import { captureError } from "../../../shared/sentry/capture";
import { isWebClientMode } from "../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountScope, onAccountScope, whenAccountScopeKnown, type AccountScope } from "../../state/accountScopedStorage";

/**
 * Files attached to a chat while its ADE Cloud computer rests, kept on this
 * device until the send that carries them.
 *
 * Copying a file to the chat's computer is a write, and a write wakes a
 * resting computer (`callAction`), while a computer should wake only when its
 * agent works. So a paste, drop or pick into such a chat keeps the bytes here
 * and the composer holds a stand-in path, `ade-held:<id>/<name>`. Previews read
 * the bytes here (`readAttachmentImageDataUrl`). The send that carries the
 * files copies each one to the chat's computer right before the message (the
 * send wakes the computer anyway) and sends the real paths
 * (`stageHeldAttachments`). The desktop and DAEX Web share this: the bytes are
 * the ones the composer read, the same it would have copied at once.
 *
 * In this window's memory, and only while something needs the bytes: a file
 * taken out of the box gives them up at once, and so does a sent one once its
 * bubble stops showing it (the message and its put-back name the copy). A copy
 * also goes to IndexedDB (best effort, the same budget), so a saved draft's
 * held files survive a reload: a preview or a send that finds no bytes in
 * memory reads them back (`hydrateHeldAttachment`). DAEX Web needs it most: the
 * browser discards an idle tab, and a deploy reloads one. There each stored
 * file names its account, and only that account reads it back; another
 * account's files go at the first open. When the stored copy was evicted, the
 * preview and the send say to attach the file again. The bytes belong to the
 * account: a sign-out or a change of account drops both copies. Bounded: when
 * the files held fill `MAX_HELD_CHARS`, the next one is copied to the computer
 * at once, as before.
 */

/** Base64 characters kept for all held files: the same budget the draft sources keep. */
const MAX_HELD_CHARS = 64 * 1024 * 1024;

type HeldAttachment = {
  /** Base64, already converted (a HEIC is JPEG by now). */
  data: string;
  filename: string;
  mimeType: string | null;
  /**
   * The copy made on each machine, by the chat pin's key, while the send
   * that carries it runs or after it. A send that fails after some files went
   * reuses those copies when it goes again, so no file is copied twice.
   */
  staged: Map<string, Promise<string>>;
};

const held = new Map<string, HeldAttachment>();
let heldChars = 0;

// ── The stored copy (IndexedDB) ──
//
// Two stores: `bytes` holds each file's base64, `meta` its size and save time,
// so keeping the budget reads the small records only. Every call is best
// effort: a failure leaves the memory copy as the only one, as before.

const DB_NAME = "daex-held-chat-attachments";
const DB_VERSION = 1;
const BYTES_STORE = "bytes";
const META_STORE = "meta";
/**
 * When this page loaded, not this module: the page's account is from then. A
 * file stored after it came from a tab that may know a newer account, so this
 * page never drops it as another account's.
 */
const LOADED_AT = performance.timeOrigin;
/** A stored file nobody sent or removed in this long is dropped at the next open. */
const STORED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** `owner`: the account the file belongs to. Set on DAEX Web only. */
type StoredHeldBytes = { path: string; data: string; filename: string; mimeType: string | null; owner?: string };
type StoredHeldMeta = { path: string; size: number; savedAt: number; owner?: string };

let dbPromise: Promise<IDBDatabase | null> | null = null;

/** The last time each kind of stored-copy failure was logged, so a broken store warns once a minute, not per file. */
const lastStoredCopyWarnAt = new Map<string, number>();
const STORED_COPY_WARN_INTERVAL_MS = 60_000;

function warnStoredCopy(what: string, error: unknown): void {
  const now = Date.now();
  const last = lastStoredCopyWarnAt.get(what);
  if (last != null && now - last < STORED_COPY_WARN_INTERVAL_MS) return;
  lastStoredCopyWarnAt.set(what, now);
  console.warn(`[chat] held-attachments stored copy: ${what} failed`, error instanceof Error ? error.message : String(error));
  // Throttled with the warning above, so a broken store reports once a minute per kind.
  captureError(error, { level: "warning", handled: true, fingerprint: ["held-attachments", what] });
}

/**
 * Reads of the stored copy still running, by path. A release (or a change of
 * account) marks them, so a read that lands after it never puts the bytes back
 * in memory.
 */
const hydrating = new Map<string, Set<{ released: boolean }>>();

function storedCopyAvailable(): boolean {
  return typeof indexedDB !== "undefined" && typeof window !== "undefined";
}

/**
 * The last account any tab of this browser saw sign in (null after a sign-out),
 * and when that tab learned it. Every tab shares the stored files, and each
 * learns the account when it loads, so a tab left open under the last account
 * still names that one after another tab changed it. DAEX Web only.
 */
const BROWSER_ACCOUNT_KEY = "ade.heldChatAttachments.account.v1";
type BrowserAccount = { account: string | null; at: number };

function readBrowserAccount(): BrowserAccount | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(BROWSER_ACCOUNT_KEY) ?? "null") as BrowserAccount | null;
    return typeof parsed?.at === "number" ? parsed : null;
  } catch (error) {
    warnStoredCopy("read of the browser's account", error);
    return null;
  }
}

function noteBrowserAccount(next: AccountScope, previous: AccountScope): void {
  if (next === undefined) return;
  const known = readBrowserAccount();
  // A sign-out this tab learns late must not sign the next account out for the other tabs.
  if (next === null && previous && known?.account !== previous) return;
  // The first account a page knows is as old as the page, however late this module loads.
  const at = previous === undefined ? LOADED_AT : Date.now();
  if (known && known.at > at) return;
  try {
    window.localStorage.setItem(BROWSER_ACCOUNT_KEY, JSON.stringify({ account: next, at } satisfies BrowserAccount));
  } catch (error) {
    // Storage blocked: the stored copy is left alone, and memory holds the only one.
    warnStoredCopy("write of the browser's account", error);
  }
}

/**
 * Whose stored files this window may use. The desktop's are this computer's
 * own (`owner` undefined). A browser can be shared, and an account can change
 * while no tab is open to drop the copy, so DAEX Web uses only the files of
 * the account signed in. `known` false: no account to name, or another tab has
 * changed the browser's account since this one loaded, so no file is stored,
 * read or dropped.
 */
async function storedCopyAccess(): Promise<{ known: boolean; signedOut: boolean; owner: string | undefined }> {
  if (!isWebClientMode()) return { known: true, signedOut: false, owner: undefined };
  const scope = await whenAccountScopeKnown();
  if (scope !== undefined && readBrowserAccount()?.account !== scope) return { known: false, signedOut: false, owner: undefined };
  return { known: typeof scope === "string", signedOut: scope === null, owner: scope ?? undefined };
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function invalidateStoredCopy(opening: Promise<IDBDatabase | null>, db: IDBDatabase): void {
  if (dbPromise === opening) dbPromise = null;
  try {
    db.close();
  } catch {
    // Already closed.
  }
}

function isClosingDatabase(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "InvalidStateError";
}

function openStoredCopy(): Promise<IDBDatabase | null> {
  if (!storedCopyAvailable()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  let abandoned = false;
  const opening = new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      warnStoredCopy("open", error);
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BYTES_STORE)) db.createObjectStore(BYTES_STORE, { keyPath: "path" });
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "path" });
    };
    request.onsuccess = () => {
      const db = request.result;
      if (abandoned || dbPromise !== opening) {
        try { db.close(); } catch { /* Already closed. */ }
        resolve(null);
        return;
      }
      // Another window upgrading the database, or the browser closing it, retires this connection.
      const invalidate = () => invalidateStoredCopy(opening, db);
      db.onclose = invalidate;
      db.onversionchange = invalidate;
      resolve(db);
      void pruneStoredCopy(null);
    };
    request.onerror = () => {
      abandoned = true;
      warnStoredCopy("open", request.error ?? new Error("IndexedDB open failed"));
      resolve(null);
    };
    request.onblocked = () => {
      abandoned = true;
      warnStoredCopy("open", new Error("IndexedDB open blocked by another window"));
      resolve(null);
    };
  });
  dbPromise = opening;
  void opening.then((db) => {
    if (!db && dbPromise === opening) dbPromise = null;
  });
  return opening;
}

/** A close may land while an async caller is between opening the store and starting its transaction. Retry once with a fresh connection; never replay requests already issued. */
async function withStoredCopyTransaction<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => Promise<T>,
): Promise<T | null> {
  let closedError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const opening = openStoredCopy();
    const db = await opening;
    if (!db) {
      if (closedError) throw closedError;
      return null;
    }
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(stores, mode);
    } catch (error) {
      if (!isClosingDatabase(error)) throw error;
      invalidateStoredCopy(opening, db);
      closedError = error;
      continue;
    }
    return await run(transaction);
  }
  throw closedError;
}

/** Deletes old entries and (DAEX Web) other accounts', then the oldest ones until the stored files fit the budget. */
async function pruneStoredCopy(keepPath: string | null): Promise<void> {
  try {
    const access = await storedCopyAccess();
    const metas = await withStoredCopyTransaction(META_STORE, "readonly", (transaction) => (
      requestResult(transaction.objectStore(META_STORE).getAll())
    )) as StoredHeldMeta[] | null;
    if (!metas) return;
    const now = Date.now();
    metas.sort((a, b) => a.savedAt - b.savedAt);
    let total = metas.reduce((sum, meta) => sum + meta.size, 0);
    const doomed: string[] = [];
    for (const meta of metas) {
      if (meta.path === keepPath) continue;
      const tooOld = now - meta.savedAt > STORED_MAX_AGE_MS;
      const foreign = meta.savedAt <= LOADED_AT
        && (access.signedOut || (access.owner !== undefined && meta.owner !== access.owner));
      if (!tooOld && !foreign && total <= MAX_HELD_CHARS) continue;
      doomed.push(meta.path);
      total -= meta.size;
    }
    if (doomed.length) await deleteStored(doomed);
  } catch (error) {
    warnStoredCopy("prune", error);
  }
}

async function deleteStored(paths: readonly string[]): Promise<void> {
  await withStoredCopyTransaction([BYTES_STORE, META_STORE], "readwrite", async (transaction) => {
    const bytes = transaction.objectStore(BYTES_STORE);
    const meta = transaction.objectStore(META_STORE);
    for (const path of paths) {
      bytes.delete(path);
      meta.delete(path);
    }
    await transactionDone(transaction);
  });
}

function storeHeldCopy(path: string, entry: HeldAttachment): void {
  // No account to name yet: stored when it is known (`onAccountScope` below).
  if (isWebClientMode() && accountScope() === undefined) return;
  void (async () => {
    const access = await storedCopyAccess();
    if (!access.known) {
      // Open the store so its prune still drops a signed-out account's stored files.
      void openStoredCopy();
      return;
    }
    // `entry`, not just its path: an account change drops it, and its owner with it.
    if (held.get(path) !== entry) return;
    const owner = access.owner === undefined ? {} : { owner: access.owner };
    const stored = await withStoredCopyTransaction([BYTES_STORE, META_STORE], "readwrite", async (transaction) => {
      transaction.objectStore(BYTES_STORE).put({
        path,
        data: entry.data,
        filename: entry.filename,
        mimeType: entry.mimeType,
        ...owner,
      } satisfies StoredHeldBytes);
      transaction.objectStore(META_STORE).put({ path, size: entry.data.length, savedAt: Date.now(), ...owner } satisfies StoredHeldMeta);
      await transactionDone(transaction);
      return true;
    });
    if (!stored) return;
    // Released (or the account changed) while the write ran: the copy goes too.
    if (!held.has(path)) await deleteStored([path]);
    else await pruneStoredCopy(path);
  })().catch((error) => {
    // Best effort: the memory copy stays the only one.
    warnStoredCopy("write", error);
  });
}

function dropStoredCopies(paths: readonly string[]): void {
  if (!paths.length || !storedCopyAvailable()) return;
  void deleteStored(paths).catch((error) => warnStoredCopy("delete", error));
}

/** Deletes one account's stored files: it signed out, or another account took its place. */
function dropStoredCopiesOf(owner: string): void {
  if (!storedCopyAvailable()) return;
  void (async () => {
    const metas = await withStoredCopyTransaction(META_STORE, "readonly", (transaction) => (
      requestResult(transaction.objectStore(META_STORE).getAll())
    )) as StoredHeldMeta[] | null;
    if (!metas) return;
    const paths = metas.filter((meta) => meta.owner === owner).map((meta) => meta.path);
    if (paths.length) await deleteStored(paths);
  })().catch((error) => warnStoredCopy("clear on account change", error));
}

/**
 * A held file's bytes: from memory, else from the stored copy (a reload),
 * which then fills memory again. Null when neither has them.
 */
export async function hydrateHeldAttachment(path: string): Promise<HeldAttachment | null> {
  const inMemory = held.get(path);
  if (inMemory) return inMemory;
  if (!isHeldAttachmentPath(path)) return null;
  const read = { released: false };
  let reads = hydrating.get(path);
  if (!reads) {
    reads = new Set();
    hydrating.set(path, reads);
  }
  reads.add(read);
  let stored: StoredHeldBytes | undefined;
  try {
    const access = await storedCopyAccess();
    if (!access.known) {
      // Opening the store runs its prune, which drops a signed-out account's stored files.
      void openStoredCopy();
      return null;
    }
    stored = await withStoredCopyTransaction(BYTES_STORE, "readonly", (transaction) => (
      requestResult(transaction.objectStore(BYTES_STORE).get(path))
    )) as StoredHeldBytes | undefined | null ?? undefined;
    if (access.owner !== undefined && stored?.owner !== access.owner) stored = undefined;
  } catch (error) {
    warnStoredCopy("read", error);
    return null;
  } finally {
    reads.delete(read);
    if (!reads.size && hydrating.get(path) === reads) hydrating.delete(path);
  }
  // Released (or the account changed) while the read ran: the bytes stay gone.
  if (read.released) return null;
  if (!stored || typeof stored.data !== "string") return null;
  // Read while another read of the same file ran: keep the first.
  const raced = held.get(path);
  if (raced) return raced;
  const entry: HeldAttachment = {
    data: stored.data,
    filename: stored.filename || path.split("/").pop() || "attachment",
    mimeType: stored.mimeType ?? null,
    staged: new Map(),
  };
  if (heldChars + entry.data.length <= MAX_HELD_CHARS) {
    held.set(path, entry);
    heldChars += entry.data.length;
  }
  return entry;
}

/** Reads the held files among `attachments` back into memory, so a check that can't wait sees what is really here. */
export async function hydrateHeldAttachments(attachments: readonly AgentChatFileRef[]): Promise<void> {
  await Promise.all(attachments.map((attachment) => (
    attachment.type === "image-url" ? null : hydrateHeldAttachment(attachment.path)
  )));
}

function markReadsReleased(path: string): void {
  for (const read of hydrating.get(path) ?? []) read.released = true;
}

registerAccountOwnedCache("heldChatAttachments", () => {
  held.clear();
  heldChars = 0;
  for (const path of hydrating.keys()) markReadsReleased(path);
  // DAEX Web: other tabs share the store, so only the last account's files go (`onAccountScope` below).
  if (!storedCopyAvailable() || isWebClientMode()) return;
  void withStoredCopyTransaction([BYTES_STORE, META_STORE], "readwrite", async (transaction) => {
    transaction.objectStore(BYTES_STORE).clear();
    transaction.objectStore(META_STORE).clear();
    await transactionDone(transaction);
  }).catch((error) => warnStoredCopy("clear on account change", error));
});

// The first account DAEX Web knows. Files held before it are stored now. A
// browser whose last account signed out with no tab open still has its files:
// opening the store drops them (`pruneStoredCopy`).
if (isWebClientMode()) noteBrowserAccount(accountScope(), undefined);
onAccountScope((next, previous) => {
  if (!isWebClientMode()) return;
  noteBrowserAccount(next, previous);
  if (previous) {
    dropStoredCopiesOf(previous);
    return;
  }
  void openStoredCopy();
  for (const [path, entry] of held) storeHeldCopy(path, entry);
});

/** Whether a held file with no bytes here may still be read later: the account that owns it is not known yet. */
export function heldAttachmentMayComeBack(): boolean {
  return isWebClientMode() && storedCopyAvailable() && accountScope() === undefined;
}

function newId(): string {
  const random = globalThis.crypto?.randomUUID?.();
  return random ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** True for the stand-in path of a file kept on this device. */
export function isHeldAttachmentPath(path: string): boolean {
  return path.startsWith(HELD_ATTACHMENT_PATH_PREFIX);
}

/** Whether a held file's bytes are in this window's memory. After a reload, ask `hydrateHeldAttachments` first. */
export function hasHeldAttachmentBytesInMemory(path: string): boolean {
  return isHeldAttachmentPath(path) && held.has(path);
}

/** Whether any of these attachments is kept on this device. Cheap: every send asks. */
export function hasHeldAttachments(attachments: readonly AgentChatFileRef[]): boolean {
  return attachments.some((attachment) => attachment.type !== "image-url" && isHeldAttachmentPath(attachment.path));
}

/**
 * Keeps a file's bytes on this device and returns its stand-in path, or null
 * when the files held leave no room (the caller copies it to the computer,
 * as before). The stand-in ends in the file's name, so its type and chip
 * read as the file's.
 */
export function holdAttachmentBytes(args: { data: string; filename: string; mimeType: string | null }): string | null {
  if (heldChars + args.data.length > MAX_HELD_CHARS) return null;
  const name = args.filename.split(/[\\/]/).pop()?.trim() || "attachment";
  const path = `${HELD_ATTACHMENT_PATH_PREFIX}${newId()}/${name}`;
  const entry: HeldAttachment = { data: args.data, filename: name, mimeType: args.mimeType, staged: new Map() };
  held.set(path, entry);
  heldChars += args.data.length;
  storeHeldCopy(path, entry);
  return path;
}

/**
 * A held image as a data URL for its preview, read back from the stored copy
 * after a reload; rejects, saying what to do, once its bytes are gone.
 */
export async function heldAttachmentImageDataUrl(path: string): Promise<{ dataUrl: string }> {
  const entry = await hydrateHeldAttachment(path);
  if (!entry) throw new Error(heldAttachmentGoneMessage(path));
  return { dataUrl: `data:${entry.mimeType || "image/png"};base64,${entry.data}` };
}

/** A held file's bytes, carried across a same-tab redirect in case the stored copy is not available. */
export type CarriedHeldAttachment = { path: string; data: string; filename: string; mimeType: string | null };

/** The held files among `paths` with bytes in memory, up to `maxChars` in all; the rest are left out. */
export function heldAttachmentsToCarry(paths: readonly string[], maxChars: number): CarriedHeldAttachment[] {
  const carried: CarriedHeldAttachment[] = [];
  let chars = 0;
  for (const path of paths) {
    const entry = isHeldAttachmentPath(path) ? held.get(path) : undefined;
    if (!entry || chars + entry.data.length > maxChars) continue;
    chars += entry.data.length;
    carried.push({ path, data: entry.data, filename: entry.filename, mimeType: entry.mimeType });
  }
  return carried;
}

/**
 * Puts carried bytes back under their stand-in paths, within the budget. A
 * file that doesn't come back says to attach it again, as any held file whose
 * bytes are gone.
 */
export function restoreCarriedHeldAttachments(carried: readonly CarriedHeldAttachment[]): void {
  for (const item of carried) {
    if (typeof item?.path !== "string" || !isHeldAttachmentPath(item.path) || typeof item.data !== "string") continue;
    if (held.has(item.path) || heldChars + item.data.length > MAX_HELD_CHARS) continue;
    held.set(item.path, {
      data: item.data,
      filename: typeof item.filename === "string" && item.filename ? item.filename : "attachment",
      mimeType: typeof item.mimeType === "string" ? item.mimeType : null,
      staged: new Map(),
    });
    heldChars += item.data.length;
  }
}

/**
 * Nothing needs these files' bytes anymore: each left the box (removed, or
 * not attached after all), or a send copied it to the chat's machine and its
 * bubble no longer shows it. They go now, the stored copy too; a path not
 * held here is skipped.
 */
export function releaseHeldAttachments(paths: readonly string[]): void {
  const released: string[] = [];
  for (const path of paths) {
    if (!isHeldAttachmentPath(path)) continue;
    released.push(path);
    markReadsReleased(path);
    const entry = held.get(path);
    if (!entry) continue;
    held.delete(path);
    heldChars -= entry.data.length;
  }
  dropStoredCopies(released);
}

/**
 * Frees the bytes of files kept on this device that a send copied to the
 * chat's machine (`stagedHeldPaths` of `prepareDeviceHeldForSend`, collected
 * in `sent`), once neither the sent bubble nor the box shows them: the
 * message and its put-back name the copies.
 */
export function releaseSentHeldAttachments(
  sent: Set<string>,
  bubble: { envelope: AgentChatEventEnvelope } | null,
  box: readonly AgentChatFileRef[],
): void {
  if (!sent.size) return;
  const event = bubble?.envelope.event;
  const shown = new Set([...(event?.type === "user_message" ? event.attachments ?? [] : []), ...box].map((attachment) => attachment.path));
  const done = [...sent].filter((path) => !shown.has(path));
  for (const path of done) sent.delete(path);
  releaseHeldAttachments(done);
}

/**
 * The attachments as the send carries them: each file kept on this device is
 * copied to the chat's machine first, in order, and named by its path there;
 * `stagedHeldPaths` are the stand-in paths copied. `machineKey` is the chat
 * pin's key; a file already copied there for an earlier try of this send is
 * not copied again. `save` is the pane's copy (its chat API, reaching a
 * resting computer the way a send does). Throws when one can't be copied: the
 * send must not go without it, and every file stays held for the next try.
 */
export async function stageHeldAttachments(
  attachments: readonly AgentChatFileRef[],
  args: {
    machineKey: string;
    save: (file: { data: string; filename: string }) => Promise<{ path: string }>;
  },
): Promise<{ attachments: AgentChatFileRef[]; stagedHeldPaths: string[] }> {
  const staged: AgentChatFileRef[] = [];
  const stagedHeldPaths: string[] = [];
  for (const attachment of attachments) {
    if (attachment.type === "image-url" || !isHeldAttachmentPath(attachment.path)) {
      staged.push(attachment);
      continue;
    }
    const entry = held.get(attachment.path) ?? await hydrateHeldAttachment(attachment.path);
    if (!entry) throw new Error(heldAttachmentGoneMessage(attachment.path));
    let copy = entry.staged.get(args.machineKey);
    if (!copy) {
      copy = args.save({ data: entry.data, filename: entry.filename }).then(({ path }) => {
        if (typeof path !== "string" || !path.trim()) throw new Error("The chat's machine did not return a path for the file.");
        return path;
      });
      entry.staged.set(args.machineKey, copy);
      // A failed copy is not a copy: the next try makes one.
      copy.catch(() => {
        if (entry.staged.get(args.machineKey) === copy) entry.staged.delete(args.machineKey);
      });
    }
    staged.push({ ...attachment, path: await copy });
    stagedHeldPaths.push(attachment.path);
  }
  return { attachments: staged, stagedHeldPaths };
}
