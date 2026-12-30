/**
 * Where each draft attachment's bytes came from, so a draft can follow the
 * person to another machine.
 *
 * A staged attachment's path names a file on the machine that staged it. When
 * the draft's machine changes, that path means nothing on the new one; the
 * file has to be staged there again. Images can be read back from the old
 * machine, but other files have no reader, so without this the draft drops
 * them: a long paste (staged as a text file) vanished on every machine switch.
 *
 * Three sources, all known only to this window:
 * - `bytes`: the composer read the bytes itself (a paste, a clipboard file, a
 *   file with no path). Kept so they can be saved again on the new machine.
 * - `browser`: the original File, sliced on demand without retaining base64.
 * - `local`: a file on this computer, staged by path. Staged again from the
 *   same path.
 *
 * Bounded: the newest entries are kept up to a total size, which is far more
 * than a draft holds. A forgotten entry only means that attachment cannot move.
 */

import { inferAttachmentType, type OpenProjectBinding } from "../../../shared/types";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

export type DraftAttachmentSource =
  | { kind: "bytes"; data: string; filename: string; pastedLines?: number }
  | { kind: "browser"; file: File; filename: string; pastedLines?: number }
  | { kind: "local"; sourcePath: string; filename: string };

/** Total base64 characters kept for `bytes` entries. */
const MAX_BYTES_CHARS = 64 * 1024 * 1024;
const MAX_ENTRIES = 200;

const sources = new Map<string, { source: DraftAttachmentSource; stagedAt: number }>();
// Every staged path for one paste or File points at the same object. Count
// its bytes once, while still bounding the number of paths independently.
const pathCounts = new Map<DraftAttachmentSource, number>();
let bytesChars = 0;

function sizeOf(source: DraftAttachmentSource): number {
  if (source.kind === "browser") return source.file.size;
  return source.kind === "bytes" ? source.data.length : 0;
}

function dropSource(path: string, source: DraftAttachmentSource): void {
  sources.delete(path);
  const remaining = (pathCounts.get(source) ?? 1) - 1;
  if (remaining) pathCounts.set(source, remaining);
  else {
    pathCounts.delete(source);
    bytesChars -= sizeOf(source);
  }
}

export function rememberDraftAttachmentSource(path: string, source: DraftAttachmentSource): void {
  const previous = sources.get(path);
  if (previous) dropSource(path, previous.source);
  sources.set(path, { source, stagedAt: Date.now() });
  const count = pathCounts.get(source) ?? 0;
  pathCounts.set(source, count + 1);
  if (!count) bytesChars += sizeOf(source);
  for (const [key, entry] of sources) {
    if ((bytesChars <= MAX_BYTES_CHARS && sources.size <= MAX_ENTRIES) || sources.size <= 1) break;
    dropSource(key, entry.source);
  }
}

export function forgetBrowserAttachment(path: string): void {
  const source = draftAttachmentSource(path);
  if (source?.kind === "browser") dropSource(path, source);
}

/** Drop any cached bytes/source and machine tag for a path whose owner is no longer known. */
export function forgetDraftAttachmentSource(path: string): void {
  const source = draftAttachmentSource(path);
  if (source) dropSource(path, source);
  savedOn.delete(path);
}

export function draftAttachmentSource(path: string): DraftAttachmentSource | null {
  return sources.get(path)?.source ?? null;
}

// tempCleanupService can remove staged files after seven days. Leave a day
// of margin and keep the source for a fresh upload even when the path ages out.
export function isRecentDraftAttachmentPath(path: string): boolean {
  const entry = sources.get(path);
  if (!entry) return false;
  const age = Date.now() - entry.stagedAt;
  return age >= 0 && age < 6 * 24 * 60 * 60 * 1000;
}

/** A pasted-text attachment's line count, for its "Pasted · N lines" chip. */
export function draftAttachmentPastedLines(path: string): number | null {
  const source = draftAttachmentSource(path);
  return source && source.kind !== "local" ? source.pastedLines ?? null : null;
}

/**
 * The machine each attachment was saved on, by its path there. A chat's
 * composer saves on the chat's machine, but while that machine is not known
 * yet (a new ADE Cloud lane still being set up, a lane list not read yet) it
 * saves on the tab's machine. The send then copies the file to the chat's
 * machine first (`prepareDeviceHeldForSend`). Only in this window's memory; a
 * path with no entry is sent as it is, as before.
 */
const savedOn = new Map<string, OpenProjectBinding>();

export function rememberAttachmentMachine(path: string, machine: OpenProjectBinding | null | undefined): void {
  if (!machine) return;
  const previous = savedOn.get(path);
  if (previous && previous.key !== machine.key) {
    // A cached source from another computer must never stand in for a same-path file here.
    const source = draftAttachmentSource(path);
    if (source) dropSource(path, source);
  }
  savedOn.delete(path);
  savedOn.set(path, machine);
  for (const key of savedOn.keys()) {
    if (savedOn.size <= MAX_ENTRIES) break;
    savedOn.delete(key);
    // A picture's bytes that no longer name their machine could stand in for another machine's file.
    const source = draftAttachmentSource(key);
    if (!source || inferAttachmentType(source.filename) !== "image") continue;
    dropSource(key, source);
  }
}

export function attachmentMachine(path: string): OpenProjectBinding | null {
  return savedOn.get(path) ?? null;
}

/** Where the files saved on a machine are, to keep over a reload: without the project icons the bindings carry. */
export function attachmentMachinesOf(attachments: readonly { path: string }[]): Record<string, OpenProjectBinding> {
  const machines: Record<string, OpenProjectBinding> = {};
  for (const { path } of attachments) {
    const machine = attachmentMachine(path);
    if (machine) machines[path] = machine.kind === "remote" ? { ...machine, iconDataUrl: null } : machine;
  }
  return machines;
}

/** Puts back what `attachmentMachinesOf` kept. */
export function rememberAttachmentMachines(machines: Record<string, OpenProjectBinding> | null | undefined): void {
  for (const [path, machine] of Object.entries(machines ?? {})) rememberAttachmentMachine(path, machine);
}

/** An image's MIME type from its file name; PNG when the name says nothing. */
export function draftAttachmentImageMimeType(filename: string): string {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  switch (extension) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "svg":
      return "image/svg+xml";
    default:
      return "image/png";
  }
}

/**
 * The picture an attachment had before its first annotation, by the
 * attachment's stable draft id (its path changes with every saved annotation
 * and every machine switch; the id does not). "Revert to original" stages
 * these bytes again, after any number of annotations or a move. Always bytes:
 * the original is read once, when the first annotation is saved, so it
 * survives the file it came from.
 *
 * Bounded by the same budget as the sources. Dropped on a sign-out or a change
 * of account (`registerAccountOwnedCache`), with the attachment's removal, and
 * when its draft is sent.
 */
const originals = new Map<string, Extract<DraftAttachmentSource, { kind: "bytes" }>>();
let originalChars = 0;

export function rememberDraftAttachmentOriginal(
  draftId: string,
  source: Extract<DraftAttachmentSource, { kind: "bytes" }>,
): void {
  // The first original wins: a later annotation never replaces the picture it started from.
  if (originals.has(draftId)) return;
  originals.set(draftId, source);
  originalChars += source.data.length;
  for (const [key, entry] of originals) {
    if ((originalChars <= MAX_BYTES_CHARS && originals.size <= MAX_ENTRIES) || originals.size <= 1) break;
    originals.delete(key);
    originalChars -= entry.data.length;
  }
}

export function draftAttachmentOriginal(draftId: string): Extract<DraftAttachmentSource, { kind: "bytes" }> | null {
  return originals.get(draftId) ?? null;
}

export function clearDraftAttachmentOriginal(draftId: string): void {
  const entry = originals.get(draftId);
  if (!entry) return;
  originals.delete(draftId);
  originalChars -= entry.data.length;
}

/** Drops the originals of every draft id not in `keep` (attachments removed or sent). */
export function pruneDraftAttachmentOriginals(keep: ReadonlySet<string>): void {
  for (const draftId of [...originals.keys()]) {
    if (!keep.has(draftId)) clearDraftAttachmentOriginal(draftId);
  }
}

registerAccountOwnedCache("draftAttachments", () => {
  sources.clear();
  pathCounts.clear();
  bytesChars = 0;
  savedOn.clear();
  originals.clear();
  originalChars = 0;
});
