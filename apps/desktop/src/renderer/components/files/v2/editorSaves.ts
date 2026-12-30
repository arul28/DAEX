import { isRelayHostOfflineError, isRemoteMachineAwayError } from "../../../../shared/runtimeErrors";
import { isProjectHostTransportDrop } from "../../../../shared/syncHostRecoveryUi";
import { isConnectionTroubleText } from "../../../lib/format";
import { plainErrorText } from "../../../lib/plainError";
import { isReadStillOwned } from "../../../state/accountOwnedCaches";
import { accountReadStamp } from "../../../state/accountScopedStorage";
import { isWebRuntimePinUnroutableError } from "../../../webclient/adapter/runtimePinGuard";
import type { MonacoModelRegistry } from "../monacoModelRegistry";
import type { PinnedFilesApi } from "./pinnedFilesApi";
import { EXTERNAL_FILES_WORKSPACE_ID_PREFIX } from "../../../../shared/types/files";
import { streamFileBytes } from "./streamBytes";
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
  if (isWebRuntimePinUnroutableError(error)) return false;
  if (isProjectHostTransportDrop(error) || isRemoteMachineAwayError(error) || isRelayHostOfflineError(error)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EPIPE") return true;
  const message = error instanceof Error ? error.message : String(error);
  return isConnectionTroubleText(message)
    || /(?:machine|computer|socket|runtime) (?:is )?(?:offline|disconnected)|connection was lost|connection changed before the request completed/i.test(message);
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
  let online = true;
  let active = true;

  function update() {
    publish(Array.from(jobs.values(), (job) => job.notice).filter((notice): notice is SaveNotice => !!notice));
  }

  function createJob(target: SaveTarget, entry: Entry) {
    const { tabId, workspaceId, path } = target;
    const { model } = entry;
    const stamp = accountReadStamp();
    let expected = entry.baseText;
    let sent = entry.pending?.text;
    const id = entry.pending?.order.id ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
    let sequence = entry.pending?.order.sequence ?? 0;
    let running = false;
    let queued: ReturnType<typeof snapshot> | undefined;
    let delay = 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const job = { entry, target, run, cancel, wake, notice: null as SaveNotice | null };
    const disposal = model.onWillDispose(cancel);

    function snapshot() {
      return { version: model.getAlternativeVersionId(), text: model.getValue() };
    }
    function nextRequest() {
      const request = queued;
      queued = undefined;
      return request;
    }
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
      if (online && job.notice?.waiting && !running) void run();
    }
    function notify(message: string, waiting: boolean) {
      if (job.notice?.waiting === waiting && job.notice.message === message) return;
      job.notice = {
        ...target, message, waiting, cancel, retry: () => { if (!running) void run(); },
        copyText: () => current() ? model.getValue() : null,
      };
      update();
    }

    async function run(): Promise<void> {
      if (!current()) return cancel();
      if (running) {
        queued = snapshot();
        return;
      }
      clearTimeout(timer);
      running = true;
      try {
        const previous = sent;
        let streamed = false;
        if (previous !== undefined) {
          // Fence off delayed requests before the read, including when a
          // conflict means no write follows. Never use a cached preview.
          const editorSave = { id, sequence: ++sequence };
          registry.markSaving(tabId, expected, previous, editorSave);
          const disk = await files.readFile({ workspaceId, path, editorSave });
          if (!current()) return cancel();
          let content = disk.content;
          if (disk.isPartial) {
            streamed = true;
            // A successful save may itself have grown past the preview cap.
            // A prefix alone cannot distinguish two same-size drafts.
            const encoder = new TextEncoder();
            const maxBytes = Math.max(encoder.encode(expected).length, encoder.encode(previous).length);
            if (disk.nextOffset == null || disk.totalSize === undefined
              || disk.totalSize > maxBytes || disk.isBinary || disk.contentOmitted) {
              notify("The complete file couldn’t be checked. Your edits are still open.", false);
              return;
            }
            const bytes = await streamFileBytes(files, workspaceId, path, { maxBytes, isCancelled: () => !current() });
            if (!current()) return cancel();
            if (bytes.length !== disk.totalSize) {
              notify("The file changed while it was being checked. Your edits are still open.", false);
              return;
            }
            content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          }
          // Text decoded from another encoding is not the bytes on disk.
          if (disk.encoding !== "utf-8" || disk.isBinary || disk.contentOmitted || disk.textDecoding
            || (content !== expected && content !== previous)) {
            notify("The file changed or couldn’t be checked. Your edits are still open. Review them before saving again.", false);
            return;
          }
          expected = content;
        }
        // Recovery includes edits made while reconnecting. On a healthy
        // connection, a second Save only includes text up to that keystroke.
        queued = undefined;
        let request = snapshot();
        for (;;) {
          const { version, text } = request;
          // Both a retry and a second Save queued behind a slow reply must
          // compare against the last confirmed text. Verify streamed reads
          // even for a no-op, since a writer could have changed an earlier range.
          const checked = sent !== undefined;
          if (!checked || streamed || text !== expected || sent !== text || expected.includes("\uFFFD")) {
            const editorSave = { id, sequence: ++sequence };
            sent = text;
            registry.markSaving(tabId, expected, text, editorSave);
            await files.writeText(checked
              ? { workspaceId, path, editorSave, retry: { expectedText: expected, text } }
              : { workspaceId, path, editorSave, text });
          }
          if (!current()) return cancel();
          expected = text;
          const next = nextRequest();
          const owner = workspaceId.startsWith(EXTERNAL_FILES_WORKSPACE_ID_PREFIX) ? "local" : files.pin.kind;
          registry.markSaved(tabId, next?.text === text ? next.version : version, text, owner);
          updateCachedFileContentText(files, workspaceId, path, text);
          if (!next || next.text === text) break;
          request = next;
        }
        onDirty(tabId, registry.isDirty(tabId));
        cancel();
      } catch (error) {
        if (!current()) return cancel();
        if (!job.notice) onDirty(tabId, registry.isDirty(tabId));
        if (!interrupted(error)) {
          notify(plainErrorText(error, "Couldn’t save. Your edits are still here."), false);
          return;
        }
        notify("Connection lost. Will retry your latest edits when you reconnect.", true);
        if (online) timer = setTimeout(wake, delay);
        delay = Math.min(15_000, delay * 2);
      } finally {
        running = false;
        queued = undefined;
      }
    }
    return job;
  }

  async function save(target: SaveTarget): Promise<void> {
    if (!active) return;
    const { tabId } = target;
    const entry = registry.current(tabId);
    const existing = jobs.get(tabId);
    if (existing && existing.entry === entry
      && existing.target.workspaceId === target.workspaceId && existing.target.path === target.path) return existing.run();
    existing?.cancel();
    if (!entry || !registry.isDirty(tabId)) return;
    const job = createJob(target, entry);
    jobs.set(tabId, job);
    return job.run();
  }
  return {
    save,
    setOnline(connected: boolean) {
      online = connected;
      if (online) jobs.forEach((job) => job.wake());
    },
    wake: () => jobs.forEach((job) => job.wake()),
    activate() { active = true; },
    dispose() {
      active = false;
      jobs.forEach((job) => job.cancel());
    },
  };
}
