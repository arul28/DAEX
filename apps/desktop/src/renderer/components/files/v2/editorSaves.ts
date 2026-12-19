import { isConnectionTroubleText } from "../../../lib/format";
import { plainErrorText } from "../../../lib/plainError";
import { isReadStillOwned } from "../../../state/accountOwnedCaches";
import { accountReadStamp } from "../../../state/accountScopedStorage";
import type { MonacoModelRegistry } from "../monacoModelRegistry";
import type { PinnedFilesApi } from "./pinnedFilesApi";
import { updateCachedFileContentText } from "./useFileContent";

type Entry = NonNullable<ReturnType<MonacoModelRegistry["current"]>>;
export type SaveTarget = { tabId: string; workspaceId: string; path: string };
export type SaveNotice = SaveTarget & {
  message: string;
  waiting: boolean;
  cancel: () => void;
  retry: () => void;
  copyText: () => string | null;
};

function interrupted(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^(?:disconnected|not_connected|timeout|ECONNRESET|ETIMEDOUT|EPIPE)$/.test(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return isConnectionTroubleText(message)
    || /(?:machine|computer|socket|runtime) (?:is )?(?:not connected|offline|disconnected)|connection (?:lost|was lost)|reconnecting to this computer/i.test(message);
}

/**
 * One queue per pinned workbench. A tab can be parked, but disposal, a new
 * model under the same name or a change of machine invalidates its request.
 * Only an explicit save can start a retry. No edit itself starts a write.
 */
export function createEditorSaves(
  files: PinnedFilesApi,
  registry: MonacoModelRegistry,
  onDirty: (id: string, dirty: boolean) => void,
  publish: (notices: SaveNotice[]) => void,
) {
  const jobs = new Map<string, ReturnType<typeof createJob>>();

  function update() {
    publish(Array.from(jobs.values(), (job) => job.notice).filter((notice): notice is SaveNotice => !!notice));
  }

  function createJob(target: SaveTarget, entry: Entry) {
    const { tabId, workspaceId, path } = target;
    const { model } = entry;
    const stamp = accountReadStamp();
    let expected = entry.baseText;
    let sent: string | undefined;
    let running = false;
    let requestedAgain = false;
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const job = { entry, run, cancel, wake, notice: null as SaveNotice | null };
    const disposal = model.onWillDispose(cancel);

    function current() {
      return jobs.get(tabId) === job && registry.current(tabId) === entry
        && isReadStillOwned(files.pin.key, stamp);
    }
    function cancel() {
      clearTimeout(timer);
      disposal.dispose();
      if (jobs.get(tabId) !== job) return;
      jobs.delete(tabId);
      if (job.notice) update();
    }
    function wake() {
      if (job.notice?.waiting && !running) void run();
    }
    function notify(message: string, waiting: boolean) {
      job.notice = {
        ...target, message, waiting, cancel, retry: () => void run(),
        copyText: () => current() ? model.getValue() : null,
      };
      update();
    }

    async function run(): Promise<void> {
      if (!current()) return cancel();
      if (running) {
        requestedAgain = true;
        return;
      }
      clearTimeout(timer);
      running = true;
      try {
        const recovering = sent !== undefined;
        if (recovering) {
          // Never use the preview cache. A write may have landed even when
          // its acknowledgement was lost, or a different writer got here.
          const disk = await files.readFile({ workspaceId, path });
          if (!current()) return cancel();
          if (disk.encoding !== "utf-8" || disk.isBinary || disk.contentOmitted || disk.isPartial
            || (disk.content !== expected && disk.content !== sent)) {
            notify("The file changed or couldn’t be checked. Your edits are still open. Review them before saving again.", false);
            return;
          }
          expected = disk.content;
        }
        // A Save requested during the read is included in this snapshot.
        requestedAgain = false;
        const version = model.getAlternativeVersionId();
        const text = model.getValue();
        sent = text;
        if (recovering) {
          if (text !== expected) {
            await files.writeText({ workspaceId, path, retry: { expectedText: expected, text } });
          }
        } else {
          await files.writeText({ workspaceId, path, text });
        }
        if (!current()) return cancel();
        registry.markSaved(tabId, version, text);
        updateCachedFileContentText(files, workspaceId, path, text);
        const dirty = registry.isDirty(tabId);
        onDirty(tabId, dirty);
        if (requestedAgain && dirty) {
          // Keep the same ownership and file preconditions even for a
          // second Save requested while the first write was in flight.
          expected = text;
          running = false;
          await run();
          return;
        }
        cancel();
      } catch (error) {
        if (!current()) return cancel();
        onDirty(tabId, registry.isDirty(tabId));
        if (!interrupted(error)) {
          notify(plainErrorText(error, "Couldn’t save. Your edits are still here."), false);
          return;
        }
        notify("Connection interrupted. Will retry your latest edits when connected.", true);
        timer = setTimeout(wake, delay);
        delay = Math.min(15_000, delay * 2);
      } finally {
        running = false;
        requestedAgain = false;
      }
    }
    return job;
  }

  async function save(target: SaveTarget): Promise<void> {
    const { tabId } = target;
    const entry = registry.current(tabId);
    const existing = jobs.get(tabId);
    if (existing && existing.entry === entry) return existing.run();
    existing?.cancel();
    if (!entry || !registry.isDirty(tabId)) return;
    const job = createJob(target, entry);
    jobs.set(tabId, job);
    return job.run();
  }
  return {
    save,
    wake: () => jobs.forEach((job) => job.wake()),
    dispose: () => jobs.forEach((job) => job.cancel()),
  };
}
