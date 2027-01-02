import { captureError } from "../../../../shared/sentry/capture";
import type { ChatLaunchKind } from "../../../../shared/types/chatLaunch";
import type { DraftLaunchSnapshot } from "../../../lib/draftLaunchJobs";
import { storageErrorCategory } from "../../../lib/storageErrorCategory";
import { isWebClientMode } from "../../../lib/webClientMode";
import { accountReadStamp, accountScope, isAccountReadCurrent, onAccountScope, type AccountScope } from "../../../state/accountScopedStorage";
import type { StartCopyJobInput } from "../../projects/projectCopyJobs";
import {
  consumeChatLaunchDraftRestore,
  matchesChatLaunchProjectScope,
  queueChatLaunchDraftRestore,
  type ChatLaunchProjectScope,
} from "./chatLaunchDraftRestore";

/**
 * The draft of a send that first copies the project to another computer.
 *
 * Only this window knows such a launch until that computer takes it, and the
 * composer is empty meanwhile. The draft is saved here before the composer
 * clears, so closing the window in the middle of the copy does not lose it:
 * the next composer of that project gets the prompt back with the same
 * computer picked. That computer goes on with its copy by itself, and a new
 * send joins it or finds the finished folder.
 *
 * A window holds a lock for each draft it saved. The browser drops the lock
 * when the window closes or crashes, so a copy that still runs in one window
 * is never handed to another.
 *
 * A saved draft belongs to one account and one project. Another account never
 * reads it: a sign-out or a change of account deletes every one, and a draft
 * that names another owner, or none, is deleted and not restored. ADE Web
 * keeps drafts in `sessionStorage` only, because a browser can be shared.
 */

/** Every version of the store. A key that is not `KEY_PREFIX` names no owner. */
const ANY_VERSION_PREFIX = "ade.chatLaunch.copyDraft.";
const KEY_PREFIX = `${ANY_VERSION_PREFIX}v2:`;
/** The owner of a draft that was sent on this computer while signed out. */
const SIGNED_OUT_OWNER = "signed-out";

type KeptCopyDraft = ChatLaunchProjectScope & {
  launchId: string;
  /** The composer it goes back to. An older build saved none, for a chat. */
  kind?: ChatLaunchKind;
  draftSnapshot: DraftLaunchSnapshot;
  /** The copy: which repository goes to which folder on which computer. */
  copy: Pick<StartCopyJobInput, "repoKey" | "machine" | "destination">;
};

type StoredCopyDraft = KeptCopyDraft & { accountUserId: string };

/** Ends the lock of each draft this window saved. */
const heldHere = new Map<string, () => void>();
/** Drafts this window gave back to a composer, which may not have taken them yet. */
const recoveredHere = new Set<string>();

const lockName = (launchId: string): string => `ade.copy-draft:${launchId}`;

/** The owner a draft is saved for. Null while the account is not known, and on ADE Web while signed out. */
function ownerOf(scope: AccountScope): string | null {
  if (scope) return scope;
  return scope === null && !isWebClientMode() ? SIGNED_OUT_OWNER : null;
}

function storage(): Storage {
  return isWebClientMode() ? window.sessionStorage : window.localStorage;
}

/** Says which step failed and why, never the draft or its key. */
function reportStorageFailure(step: "save" | "read" | "delete", error: unknown): void {
  const category = storageErrorCategory(error);
  captureError(new Error(`Copy draft ${step} failed (${category})`), {
    fingerprint: ["copy-draft", step, category],
    tags: { step, category },
    level: "warning",
    handled: true,
  });
}

/** Screenshots are too large for this storage; the draft's own saved copy leaves them out too. */
function withoutScreenshots(snapshot: DraftLaunchSnapshot): DraftLaunchSnapshot {
  return {
    ...snapshot,
    iosContextItems: snapshot.iosContextItems.map((item) => ({ ...item, screenshotDataUrl: undefined })),
    appControlContextItems: snapshot.appControlContextItems.map((item) => ({ ...item, screenshotDataUrl: undefined })),
    builtInBrowserContextItems: snapshot.builtInBrowserContextItems.map((item) => ({ ...item, screenshotDataUrl: null })),
  };
}

function write(kept: StoredCopyDraft): void {
  storage().setItem(`${KEY_PREFIX}${kept.launchId}`, JSON.stringify(kept));
}

/** The stored draft when `owner` saved it for a named project, else null. */
function readFor(key: string, owner: string): StoredCopyDraft | null {
  try {
    const kept = JSON.parse(storage().getItem(key) ?? "null") as StoredCopyDraft | null;
    return kept && kept.accountUserId === owner
      && typeof kept.launchId === "string" && typeof kept.draftSnapshot?.draft === "string"
      && typeof kept.copy?.machine?.machineId === "string"
      && Boolean(kept.bindingKey?.trim() || kept.projectRoot?.trim())
      ? kept
      : null;
  } catch {
    return null;
  }
}

function storedKeys(store: Storage): string[] {
  return Array.from({ length: store.length }, (_, index) => store.key(index) ?? "")
    .filter((key) => key.startsWith(ANY_VERSION_PREFIX));
}

/** Deletes every stored draft that `owner` did not save (all of them for a null owner). */
function deleteOthers(owner: string | null): void {
  // An older build of ADE Web kept drafts in `localStorage`, which outlives a sign-out.
  if (isWebClientMode()) {
    try {
      for (const key of storedKeys(window.localStorage)) window.localStorage.removeItem(key);
    } catch (error) {
      reportStorageFailure("delete", error);
    }
  }
  try {
    const store = storage();
    for (const key of storedKeys(store)) {
      if (!owner || !key.startsWith(KEY_PREFIX) || !readFor(key, owner)) store.removeItem(key);
    }
  } catch (error) {
    reportStorageFailure("delete", error);
  }
}

onAccountScope((next, previous) => {
  // The first answer keeps this account's own drafts. A sign-out or another account keeps none.
  deleteOthers(previous === undefined ? ownerOf(next) : null);
  if (previous === undefined) return;
  for (const release of heldHere.values()) release();
  heldHere.clear();
  for (const launchId of recoveredHere) consumeChatLaunchDraftRestore(launchId);
  recoveredHere.clear();
});

/**
 * Saves the draft of a copy-first send. Call it before the composer clears,
 * and clear the composer only when it answers true: false means that nothing
 * was saved.
 */
export function keepCopyDraft(kept: KeptCopyDraft): boolean {
  const accountUserId = ownerOf(accountScope());
  if (!accountUserId) return false;
  const draftSnapshot = withoutScreenshots(kept.draftSnapshot);
  const stored: StoredCopyDraft = { ...kept, accountUserId, draftSnapshot };
  try {
    write(stored);
  } catch (error) {
    // With no room for everything, the words still count.
    try {
      write({
        ...stored,
        draftSnapshot: {
          ...draftSnapshot,
          attachments: [],
          attachmentDraftIds: [],
          contextAttachments: [],
          iosContextItems: [],
          appControlContextItems: [],
          builtInBrowserContextItems: [],
        },
      });
    } catch {
      reportStorageFailure("save", error);
      return false;
    }
  }
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  heldHere.set(kept.launchId, release);
  void window.navigator.locks?.request(lockName(kept.launchId), () => held).catch(() => undefined);
  return true;
}

/** The computer took the launch, or the prompt went back to the composer: nothing is left to recover. */
export function dropCopyDraft(launchId: string): void {
  const release = heldHere.get(launchId);
  if (!release) return;
  heldHere.delete(launchId);
  try {
    storage().removeItem(`${KEY_PREFIX}${launchId}`);
  } catch (error) {
    // The next window reads the draft again.
    reportStorageFailure("delete", error);
  }
  release();
}

/**
 * Hands the drafts of closed windows back to this project's composer. A draft
 * whose window is still open waits for its lock, and is gone by then when its
 * launch started. Call the result when the composer goes away, and call this
 * again once the account is known: before that it restores nothing.
 */
export function recoverCopyDrafts(
  kind: ChatLaunchKind,
  scope: ChatLaunchProjectScope,
  onRecovered: (copy: KeptCopyDraft["copy"]) => void,
): () => void {
  const stop = new AbortController();
  const owner = ownerOf(accountScope());
  const account = accountReadStamp();
  if (!owner) return () => undefined;
  let keys: string[];
  try {
    keys = storedKeys(storage()).filter((key) => key.startsWith(KEY_PREFIX));
  } catch (error) {
    reportStorageFailure("read", error);
    return () => undefined;
  }
  for (const key of keys) {
    const launchId = key.slice(KEY_PREFIX.length);
    const waiting = readFor(key, owner);
    if (!waiting || (waiting.kind ?? "chat") !== kind || heldHere.has(launchId) || !matchesChatLaunchProjectScope(waiting, scope)) continue;
    const recover = () => {
      // The wait for the lock can outlast the account: the owner is checked again here.
      if (stop.signal.aborted || !isAccountReadCurrent(account) || ownerOf(accountScope()) !== owner) return;
      const kept = readFor(key, owner);
      if (!kept) return;
      try {
        storage().removeItem(key);
      } catch (error) {
        reportStorageFailure("delete", error);
      }
      recoveredHere.add(launchId);
      queueChatLaunchDraftRestore({
        launchId,
        kind,
        bindingKey: kept.bindingKey,
        projectRoot: kept.projectRoot,
        draftSnapshot: kept.draftSnapshot,
        prompt: { text: kept.draftSnapshot.draft, attachments: kept.draftSnapshot.attachments },
      });
      onRecovered(kept.copy);
    };
    const locks = window.navigator.locks;
    if (!locks) recover();
    else void locks.request(lockName(launchId), { signal: stop.signal }, recover).catch(() => undefined);
  }
  return () => stop.abort();
}
