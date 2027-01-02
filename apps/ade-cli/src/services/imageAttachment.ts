import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LEGACY_MAX_CHAT_ATTACHMENT_BYTES,
  legacyAttachmentCapMessage,
  maxBase64EncodedLength,
} from "../../../desktop/src/shared/chatAttachmentLimits";
import {
  commitStagedAttachmentPart,
  resolveStagedAttachmentExtension,
  stagedAttachmentDestPath,
  unlinkStagedAttachmentQuietly,
} from "../../../desktop/src/shared/chatAttachmentStagingFs";
import { sniffImageMimeType } from "../../../desktop/src/shared/imageSniff";
import { pathIsWithinRoot } from "../../../desktop/src/shared/pathContainment";
import { IMAGE_ATTACHMENT_MEDIA_TYPES } from "../../../desktop/src/shared/types/chat";
import { readImageFileAsDataUrl, type ImageAttachmentConverterOptions } from "../../../desktop/src/main/services/chat/imageAttachmentConverter";
export { readImageFileAsDataUrl };

function isMissingImageErrno(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Reads an image as a data URL only when `inputPath` resolves inside one of
 * `allowedRoots`. Checks lexical containment (against both unresolved and
 * realpath'd roots so macOS `/var` -> `/private/var` stays accepted) BEFORE
 * calling `realpath(candidate)` so outside-root paths never act as a file
 * existence oracle, then re-checks containment after `realpath` to block
 * symlink escapes, letter for letter: `realpath` gives each folder's name as
 * the disk has it, and a case-sensitive disk can hold both `chat` and `CHAT`.
 * Maps `ENOENT`/`ENOTDIR` to the caller's expected error.
 */
export async function readScopedImageDataUrl(args: {
  baseDir: string;
  inputPath: string;
  allowedRoots: readonly string[];
  onOutsideRoot: () => Error;
  onMissing: () => Error;
  options?: ImageAttachmentConverterOptions;
}): Promise<{ dataUrl: string; mimeType: string }> {
  const candidate = path.resolve(args.baseDir, args.inputPath);
  const resolvedRoots = args.allowedRoots.map((root) => path.resolve(root));
  const realRoots = (await Promise.all(
    resolvedRoots.map((root) => fs.promises.realpath(root).catch(() => null)),
  )).filter((root): root is string => root !== null);
  const lexicalRoots = new Set<string>([...resolvedRoots, ...realRoots]);
  if (![...lexicalRoots].some((root) => pathIsWithinRoot(root, candidate))) {
    throw args.onOutsideRoot();
  }
  let requested: string;
  try {
    requested = await fs.promises.realpath(candidate);
  } catch (cause) {
    if (!isMissingImageErrno(cause)) throw cause;
    // A Mac disk can hold a `CHAT` beside the chat's `chat`: a path that only
    // matches in another letter case learns nothing about that folder.
    const exactCase = process.platform === "win32" ? "win32" : "posix";
    throw [...lexicalRoots].some((root) => pathIsWithinRoot(root, candidate, exactCase))
      ? args.onMissing()
      : args.onOutsideRoot();
  }
  if (!realRoots.some((root) => requested.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`))) {
    throw args.onOutsideRoot();
  }
  try {
    return await readImageFileAsDataUrl(requested, args.options);
  } catch (cause) {
    if (isMissingImageErrno(cause)) throw args.onMissing();
    throw cause;
  }
}

// The base64/in-memory ceiling, single-sourced so the constant and every
// rejection message that renders it stay in step.
const MAX_IMAGE_BYTES = LEGACY_MAX_CHAT_ATTACHMENT_BYTES;

function normalizeImageMime(mime: unknown, filename: string): string {
  const raw = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  const fromExtension = IMAGE_ATTACHMENT_MEDIA_TYPES[path.extname(filename).toLowerCase()];
  const normalized = raw || fromExtension || "";
  if (!Object.values(IMAGE_ATTACHMENT_MEDIA_TYPES).includes(normalized)) {
    throw new Error("Temporary attachment mime must be a supported image type.");
  }
  return normalized;
}

function decodeBase64ImagePayload(value: string): Buffer {
  const compact = value.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new Error("Temporary attachment base64 is invalid.");
  }
  const maxEncodedLength = maxBase64EncodedLength(MAX_IMAGE_BYTES);
  if (compact.length > maxEncodedLength) throw new Error(legacyAttachmentCapMessage("Temporary attachments"));
  const content = Buffer.from(compact, "base64");
  if (content.byteLength > MAX_IMAGE_BYTES) throw new Error(legacyAttachmentCapMessage("Temporary attachments"));
  return content;
}

function parseTempAttachmentPayload(payload: Record<string, unknown>) {
  const dataUrl = typeof payload.dataUrl === "string" ? payload.dataUrl.trim() : "";
  const filename = typeof payload.filename === "string" && payload.filename.trim()
    ? payload.filename.trim()
    : "attachment.png";
  if (dataUrl) {
    const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
    if (!match) throw new Error("Temporary attachment dataUrl is invalid.");
    const mimeType = normalizeImageMime(match[1], filename);
    const content = match[2] === ";base64"
      ? decodeBase64ImagePayload(match[3] ?? "")
      : Buffer.from(decodeURIComponent(match[3] ?? ""), "utf8");
    if (content.byteLength > MAX_IMAGE_BYTES) throw new Error(legacyAttachmentCapMessage("Temporary attachments"));
    if (sniffImageMimeType(content) !== mimeType) throw new Error("Temporary attachment MIME type does not match payload.");
    return { content, filename, mimeType };
  }
  const base64 = typeof payload.base64 === "string"
    ? payload.base64
    : typeof payload.data === "string" ? payload.data : "";
  const content = decodeBase64ImagePayload(base64);
  const declaredMime = payload.mime ?? payload.mimeType;
  const hasExplicitMime = typeof declaredMime === "string" && declaredMime.trim().length > 0;
  const sniffedMime = sniffImageMimeType(content);
  if (hasExplicitMime) {
    const mimeType = normalizeImageMime(declaredMime, filename);
    if (sniffedMime !== mimeType) throw new Error("Temporary attachment MIME type does not match payload.");
    return { content, filename, mimeType };
  }
  if (!sniffedMime || !Object.values(IMAGE_ATTACHMENT_MEDIA_TYPES).includes(sniffedMime)) {
    throw new Error("Temporary attachment mime must be a supported image type.");
  }
  return { content, filename, mimeType: sniffedMime };
}

/** Whether `filePath` is a regular file that already holds exactly `content`. */
async function storesExactly(filePath: string, content: Buffer): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(filePath);
    return stat.isFile() && stat.size === content.byteLength && content.equals(await fs.promises.readFile(filePath));
  } catch {
    // Not there, or not readable: the caller stores its own copy.
    return false;
  }
}

/**
 * `uploadKey` names one upload by one owner. Saving the same bytes under the same
 * key again gives the same file, so a retry never leaves a second copy. A repeat
 * that fails or races never touches a file that is already stored.
 */
export async function saveImageTempAttachment(
  baseDir: string,
  payload: Record<string, unknown>,
  uploadKey?: string,
): Promise<{ path: string; mimeType: string; byteLength: number; previewDataUrl: string | null }> {
  const { content, filename, mimeType } = parseTempAttachmentPayload(payload);
  const attachmentsDir = path.resolve(baseDir);
  await fs.promises.mkdir(attachmentsDir, { recursive: true });
  // The display name is remote-controlled on this path (`chat.saveTempAttachment`
  // over sync), and unlike the generic byte-staging helper this route has
  // already sniffed the bytes and verified them against a declared image MIME.
  // So the bytes name the file, not the caller: a real PNG called `run.cmd`
  // stages as `.png`. The caller's extension is honoured only where the table
  // agrees it names this exact MIME, which is what keeps a `.jpg` from being
  // rewritten to the table's first `image/jpeg` entry.
  const namedExtension = resolveStagedAttachmentExtension(filename, null);
  const ext = namedExtension && IMAGE_ATTACHMENT_MEDIA_TYPES[namedExtension] === mimeType
    ? namedExtension
    : Object.entries(IMAGE_ATTACHMENT_MEDIA_TYPES)
      .find(([, entryMime]) => entryMime === mimeType)?.[0] || ".png";
  // The bytes are part of the name, so a reused key cannot replace another image.
  const destPath = uploadKey === undefined
    ? stagedAttachmentDestPath(attachmentsDir, ext)
    : stagedAttachmentDestPath(attachmentsDir, ext, createHash("sha256").update(JSON.stringify(uploadKey)).update(content).digest("hex").slice(0, 32));
  const saved = { path: destPath, mimeType, byteLength: content.byteLength, previewDataUrl: null };
  const alreadyStored = async () => uploadKey !== undefined && await storesExactly(destPath, content);
  if (await alreadyStored()) return saved;
  // This attempt's own file, published whole by a rename. Only this path is ever
  // written or removed here. A crash leaves it to the sweep of old `.part` files.
  const partPath = path.join(attachmentsDir, `${randomUUID()}.part`);
  try {
    // Private to this user, as the chunked route stores its files. This mode and
    // `byteLength` are what `chat.savePrivateTempAttachment` promises.
    await fs.promises.writeFile(partPath, content, { flag: "wx", mode: 0o600 });
    await commitStagedAttachmentPart(partPath, destPath);
  } catch (error) {
    await unlinkStagedAttachmentQuietly(partPath);
    // Another repeat may have stored the image meanwhile. On Windows that also
    // refuses this rename while someone reads the file.
    if (await alreadyStored()) return saved;
    throw error;
  }
  return saved;
}
