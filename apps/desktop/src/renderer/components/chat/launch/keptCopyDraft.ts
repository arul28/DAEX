import type { DraftLaunchSnapshot } from "../../../lib/draftLaunchJobs";
import type { StartCopyJobInput } from "../../projects/projectCopyJobs";
import {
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
 */

const KEY_PREFIX = "ade.chatLaunch.copyDraft.v1:";

type KeptCopyDraft = ChatLaunchProjectScope & {
  launchId: string;
  draftSnapshot: DraftLaunchSnapshot;
  /** The copy: which repository goes to which folder on which computer. */
  copy: Pick<StartCopyJobInput, "repoKey" | "machine" | "destination">;
};

/** Ends the lock of each draft this window saved. */
const heldHere = new Map<string, () => void>();

const lockName = (launchId: string): string => `ade.copy-draft:${launchId}`;

/** Screenshots are too large for this storage; the draft's own saved copy leaves them out too. */
function withoutScreenshots(snapshot: DraftLaunchSnapshot): DraftLaunchSnapshot {
  return {
    ...snapshot,
    iosContextItems: snapshot.iosContextItems.map((item) => ({ ...item, screenshotDataUrl: undefined })),
    appControlContextItems: snapshot.appControlContextItems.map((item) => ({ ...item, screenshotDataUrl: undefined })),
    builtInBrowserContextItems: snapshot.builtInBrowserContextItems.map((item) => ({ ...item, screenshotDataUrl: null })),
  };
}

function write(kept: KeptCopyDraft): boolean {
  try {
    window.localStorage.setItem(`${KEY_PREFIX}${kept.launchId}`, JSON.stringify(kept));
    return true;
  } catch {
    return false;
  }
}

function read(key: string): KeptCopyDraft | null {
  try {
    const kept = JSON.parse(window.localStorage.getItem(key) ?? "null") as KeptCopyDraft | null;
    return kept && typeof kept.launchId === "string" && typeof kept.draftSnapshot?.draft === "string"
      && typeof kept.copy?.machine?.machineId === "string"
      ? kept
      : null;
  } catch {
    return null;
  }
}

/** Saves the draft of a copy-first send. Call it before the composer clears. */
export function keepCopyDraft(kept: KeptCopyDraft): void {
  const draftSnapshot = withoutScreenshots(kept.draftSnapshot);
  // With no room for everything, the words still count.
  if (!write({ ...kept, draftSnapshot })) {
    write({
      ...kept,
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
  }
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  heldHere.set(kept.launchId, release);
  void window.navigator.locks?.request(lockName(kept.launchId), () => held).catch(() => undefined);
}

/** The computer took the launch, or the prompt went back to the composer: nothing is left to recover. */
export function dropCopyDraft(launchId: string): void {
  const release = heldHere.get(launchId);
  if (!release) return;
  heldHere.delete(launchId);
  try {
    window.localStorage.removeItem(`${KEY_PREFIX}${launchId}`);
  } catch {
    // The storage is away; the next window reads the draft again.
  }
  release();
}

/**
 * Hands the drafts of closed windows back to this project's composer. A draft
 * whose window is still open waits for its lock, and is gone by then when its
 * launch started. Call the result when the composer goes away.
 */
export function recoverCopyDrafts(
  scope: ChatLaunchProjectScope,
  onRecovered: (copy: KeptCopyDraft["copy"]) => void,
): () => void {
  const stop = new AbortController();
  let keys: string[];
  try {
    const storage = window.localStorage;
    keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "")
      .filter((key) => key.startsWith(KEY_PREFIX));
  } catch {
    return () => undefined;
  }
  for (const key of keys) {
    const launchId = key.slice(KEY_PREFIX.length);
    const waiting = read(key);
    if (!waiting || heldHere.has(launchId) || !matchesChatLaunchProjectScope(waiting, scope)) continue;
    const recover = () => {
      const kept = stop.signal.aborted ? null : read(key);
      if (!kept) return;
      window.localStorage.removeItem(key);
      queueChatLaunchDraftRestore({
        launchId,
        kind: "chat",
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
