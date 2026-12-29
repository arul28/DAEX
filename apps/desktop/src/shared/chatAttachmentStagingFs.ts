/**
 * The one disk-side rule for staging a chat attachment, shared by every process
 * that writes into a project's `.ade/attachments` directory: the desktop main
 * process (`registerIpc`), the ADE action registry the local brain serves, and
 * the CLI sync host's streamed HTTP upload route.
 *
 * There used to be three copies of this rule and only two of them validated the
 * extension, so the same drag-and-drop produced a differently-named file
 * depending on which process happened to answer. The invariants below are the
 * ones every caller now gets:
 *
 * - The destination basename is always a fresh UUID. Nothing about the source
 *   path or the caller-supplied display name reaches it except a
 *   regex-validated extension, so a traversal-shaped filename cannot smuggle a
 *   path fragment through to the write. One exact exception: staged bytes named
 *   `pasted-<epoch ms>.<txt|diff|json|log>` (a big text paste) keep that name,
 *   because the agent reads it in the prompt's `[File #k: name]` label. The
 *   pattern admits no separator or dot segment, and a name already taken falls
 *   back to a UUID.
 * - The resolved destination is re-checked for containment inside the
 *   attachments directory. That cannot fail while the basename is a UUID — it
 *   fails loudly if either invariant is ever loosened.
 * - Size is checked by `stat` before a byte is copied, against the product
 *   ceiling for file-shaped attachments.
 *
 * Node-only: this module touches `node:fs`, so the renderer imports
 * `chatAttachmentLimits` instead.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { MAX_CHAT_ATTACHMENT_BYTES, attachmentTooLargeMessage } from "./chatAttachmentLimits";
import { resolveProjectAdeDir } from "./adeDirNames";
import { sniffImageMimeType } from "./imageSniff";
import { IMAGE_ATTACHMENT_MEDIA_TYPES } from "./types/chat";

/** Extensions are the only client-controlled part of a staged attachment name. */
const SAFE_ATTACHMENT_EXTENSION_PATTERN = /^\.[A-Za-z0-9]{1,16}$/;

/**
 * The single client-chosen basename staging keeps: a pasted-text file, named
 * as `shared/pastedTextAttachment` (and iOS) name it. Anchored, digits only,
 * a fixed extension list — nothing path-shaped can match.
 */
const PASTED_TEXT_STAGED_NAME_PATTERN = /^pasted-\d{1,16}\.(?:txt|diff|json|log)$/;

/** The basename a pasted-text file keeps when staged, or null for every other name. */
export function pastedTextStagedName(filename: string | null | undefined): string | null {
  return typeof filename === "string" && PASTED_TEXT_STAGED_NAME_PATTERN.test(filename) ? filename : null;
}

/**
 * Where a project's staged attachments live.
 *
 * Inside `.ade` so CLI subprocesses and the Files viewer can reach them. Six
 * call sites across three processes used to spell this out by hand, which is
 * one rename away from a host and its own upload route disagreeing about where
 * a file just landed.
 */
export function projectAttachmentsDir(projectRoot: string): string {
  return path.join(resolveProjectAdeDir(projectRoot), "attachments");
}

/** `.PNG` → `.png`; anything with a separator, a dot, or excess length → "". */
export function safeAttachmentExtension(candidate: string | null | undefined): string {
  const raw = path.extname((candidate ?? "").trim()).toLowerCase();
  return SAFE_ATTACHMENT_EXTENSION_PATTERN.test(raw) ? raw : "";
}

/**
 * The extension a staged copy carries: the caller's display name when it has a
 * usable one, else the source path's. `path.extname` is separator-agnostic on
 * both, so a Windows source path is handled the same as a POSIX one.
 */
export function resolveStagedAttachmentExtension(
  filename: string | null | undefined,
  sourcePath: string | null | undefined,
): string {
  return safeAttachmentExtension(filename) || safeAttachmentExtension(sourcePath);
}

/**
 * The composer gives known images a MIME-derived extension. Legacy clipboard
 * uploads can still be unnamed or called "clipboard". A named file without
 * a suffix (README, .gitkeep) is otherwise an ordinary file unless its bytes
 * identify an image.
 */
export function uploadedAttachmentExtension(filename: string | null | undefined): string {
  const name = filename?.trim();
  return !name || name.toLowerCase() === "clipboard" ? ".png" : safeAttachmentExtension(name);
}

/**
 * Extension matching the sniffed image MIME of `head`, keeping `namedExtension`
 * when it already maps to that exact MIME (so `.jpg` and `.jpeg` stay intact).
 * Returns null when `head` is not a supported image format.
 */
export function resolveSniffedImageExtension(
  head: Uint8Array,
  namedExtension: string,
): string | null {
  const mimeType = sniffImageMimeType(head);
  if (!mimeType) return null;
  if (namedExtension && IMAGE_ATTACHMENT_MEDIA_TYPES[namedExtension] === mimeType) {
    return namedExtension;
  }
  return Object.entries(IMAGE_ATTACHMENT_MEDIA_TYPES)
    .find(([, entryMime]) => entryMime === mimeType)?.[0] ?? null;
}

function assertContainedAttachmentPath(baseDir: string, destPath: string): string {
  // `path.relative` rather than `startsWith(baseDir + path.sep)`. The prefix
  // form false-rejects whenever the resolved base already ends in a separator
  // — a filesystem root or a Windows drive root, where it looks for `//` or
  // `C:\\` — and it is raw string comparison where path containment is not a
  // string property. `relative` also gives the cross-drive case a name: with
  // no relative route from one Windows drive to another it returns an absolute
  // path, which the `isAbsolute` arm rejects.
  const relative = path.relative(baseDir, destPath);
  if (
    !relative
    || path.isAbsolute(relative)
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
  ) {
    throw new Error("Invalid attachment destination.");
  }
  return destPath;
}

/**
 * `<attachmentsDir>/<uuid><ext>`, resolved and re-checked for containment.
 *
 * `extension` must already be a validated safe extension (see
 * {@link safeAttachmentExtension}); anything else is dropped rather than
 * trusted. `name` replaces the random part and must never come from a caller's
 * own text.
 */
export function stagedAttachmentDestPath(attachmentsDir: string, extension: string, name: string = randomUUID()): string {
  const baseDir = path.resolve(attachmentsDir);
  const ext = SAFE_ATTACHMENT_EXTENSION_PATTERN.test(extension) ? extension : "";
  const destPath = path.resolve(path.join(baseDir, `${name}${ext}`));
  return assertContainedAttachmentPath(baseDir, destPath);
}

/**
 * `<attachmentsDir>/pasted-<epoch>.<ext>`, resolved and re-checked for
 * containment inside `attachmentsDir`, or null when `filename` is not a valid
 * pasted-text name.
 */
export function stagedPastedAttachmentPath(
  attachmentsDir: string,
  filename: string | null | undefined,
): string | null {
  const pastedName = pastedTextStagedName(filename);
  if (!pastedName) return null;
  const baseDir = path.resolve(attachmentsDir);
  return assertContainedAttachmentPath(baseDir, path.resolve(path.join(baseDir, pastedName)));
}

/**
 * Delete a staging file when it may legitimately not exist.
 *
 * Every staging route has an abort path that runs before a single byte was
 * written, so ENOENT here is the normal case rather than a failure worth
 * surfacing. Shared so the chunked and the streamed registries cannot drift on
 * what "clean up the `.part`" means.
 */
export async function unlinkStagedAttachmentQuietly(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // A torn or aborted upload may never have created the file.
  }
}

/**
 * Windows reports a momentarily-held file as a sharing violation, not as a
 * clean failure.
 *
 * An AV scanner or the search indexer opening a just-closed `.part` makes
 * `rename` fail with EPERM, EACCES or EBUSY for a few tens of milliseconds —
 * the class `windows-quirks.md` §6 documents, and the same code set
 * `isLockContention()` in
 * `apps/ade-cli/src/services/credentials/credentialFileIo.ts` accepts. That
 * helper lives behind a package boundary this shared module must not import,
 * so the predicate is restated here rather than reached for.
 */
function isWindowsSharingViolation(error: unknown): boolean {
  if (process.platform !== "win32") return false;
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Publish a fully-written `.part` file at its final name.
 *
 * The rename is the commit point for every staged attachment: nothing at the
 * destination path is ever half a file. On Windows it is retried a bounded
 * number of times for the sharing-violation class above, because those clear on
 * their own in milliseconds and a hard failure there costs the user the whole
 * upload. Anything else — and an exhausted retry budget — is rethrown.
 */
export async function commitStagedAttachmentPart(
  partPath: string,
  destPath: string,
  options?: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const attempts = Math.max(1, options?.attempts ?? 3);
  const delayMs = Math.max(0, options?.delayMs ?? 100);
  const sleep = options?.sleep
    ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.promises.rename(partPath, destPath);
      return;
    } catch (error) {
      if (attempt >= attempts || !isWindowsSharingViolation(error)) throw error;
      await sleep(delayMs);
    }
  }
}

type StageAttachmentCopyArgs = {
  /** Absolute path to a file that already exists on THIS machine's disk. */
  sourcePath: string;
  /** The caller's display name for the file; only its extension is used. */
  filename?: string | null;
  /** Usually `<projectRoot>/.ade/attachments`. */
  attachmentsDir: string;
};

/**
 * Stage a file that already exists on this machine's disk by copying it, never
 * by round-tripping its bytes through base64 and IPC.
 *
 * Deliberately NOT constrained to the project root: a user drags a file in from
 * Downloads or Desktop, and refusing those would make the feature useless. The
 * source path is only ever READ, and nothing about it reaches the destination.
 * Because the source is unconstrained, this must only ever be reachable from
 * the machine that owns the file — never from a remote peer.
 */
export async function stageAttachmentCopy(
  args: StageAttachmentCopyArgs,
): Promise<{ path: string }> {
  const raw = typeof args.sourcePath === "string" ? args.sourcePath.trim() : "";
  if (!raw || raw.includes("\0")) throw new Error("Missing attachment source path.");
  const absolute = path.resolve(raw);
  const stat = await fs.promises.stat(absolute);
  if (!stat.isFile()) throw new Error("Attachment source is not a file.");
  if (stat.size > MAX_CHAT_ATTACHMENT_BYTES) {
    throw new Error(
      attachmentTooLargeMessage(path.basename(absolute), stat.size, MAX_CHAT_ATTACHMENT_BYTES),
    );
  }
  const extension = resolveStagedAttachmentExtension(args.filename, absolute);
  if (stat.size === 0 && IMAGE_ATTACHMENT_MEDIA_TYPES[extension]) {
    throw new Error("Temporary attachment data is empty.");
  }
  const baseDir = path.resolve(args.attachmentsDir);
  await fs.promises.mkdir(baseDir, { recursive: true });
  const destPath = stagedAttachmentDestPath(baseDir, extension);
  await fs.promises.copyFile(absolute, destPath);
  return { path: destPath };
}

/**
 * Stage bytes the caller already holds (a base64 IPC payload, a clipboard
 * grab) under the same UUID-basename rule as {@link stageAttachmentCopy}.
 *
 * Callers keep their own size ceilings and their own wording for exceeding
 * them: the base64 paths carry a smaller, image-shaped cap than the copy path,
 * and the message a user sees names which one they hit.
 *
 * Keep the legacy PNG fallback for a rejected suffix without copying the
 * caller's unchecked extension to disk.
 */
export async function stageAttachmentBytes(args: {
  content: Buffer;
  filename?: string | null;
  attachmentsDir: string;
}): Promise<{ path: string }> {
  const namedExtension = uploadedAttachmentExtension(args.filename);
  const image = Boolean(IMAGE_ATTACHMENT_MEDIA_TYPES[namedExtension]);
  if (args.content.byteLength === 0 && image) {
    throw new Error("Temporary attachment data is empty.");
  }
  const baseDir = path.resolve(args.attachmentsDir);
  await fs.promises.mkdir(baseDir, { recursive: true });
  const namedPath = stagedPastedAttachmentPath(baseDir, args.filename);
  if (namedPath) {
    // `wx`: never overwrite. Two pastes in the same millisecond, or a stale
    // file from an earlier session, take the UUID name below instead.
    try {
      await fs.promises.writeFile(namedPath, args.content, { flag: "wx" });
      return { path: namedPath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
    }
  }
  const extension = (!namedExtension || image
    ? resolveSniffedImageExtension(args.content, namedExtension)
    : null)
    ?? (namedExtension || (path.extname(args.filename?.trim() ?? "") ? ".png" : ""));
  const destPath = stagedAttachmentDestPath(baseDir, extension);
  await fs.promises.writeFile(destPath, args.content);
  return { path: destPath };
}
