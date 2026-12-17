import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { CLOUD_LAUNCH_MAX_FILE_BYTES } from "../../../../../account-directory/src/cloud/contract";
import { maxBase64EncodedLength } from "../../../shared/chatAttachmentLimits";
import {
  HELD_ATTACHMENT_PATH_PREFIX,
  heldAttachmentGoneMessage,
  type CloudLaneLaunchAttachmentSource,
} from "../../../shared/cloudLaneLaunch";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AgentChatFileRef } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";

const MAX_FILE_MB = Math.round(CLOUD_LAUNCH_MAX_FILE_BYTES / (1024 * 1024));
const MAX_BASE64_CHARS = maxBase64EncodedLength(CLOUD_LAUNCH_MAX_FILE_BYTES);
/** Keep the full copied basename (UUID prefix + stem + ext) well under the 255-byte POSIX/APFS/NTFS limit. */
const MAX_COPY_BASENAME_BYTES = 200;
const COPY_PREFIX_BYTES = 9; // `${randomUUID().slice(0, 8)}-`
const MAX_COPY_EXT_BYTES = 24;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * An ADE Cloud launch runs in this app's main process, while a draft's files
 * can live in any of three places:
 * - Held on this device (`ade-held:` bytes or in-memory paste bytes), or a
 *   local file path on this computer (`attachmentSources` `bytes` / `local`).
 * - Saved on another paired machine (either the tab's remote machine or a
 *   specific machine named by `attachmentSources` `remote`).
 * - Already on this computer's disk at `file.path`.
 *
 * This materializes every file that is not already a plain local file at
 * `file.path` into `dir` before the launch starts, returning a map from
 * `file.path` to the local copy main will upload. Any file that cannot be read
 * (missing on disk, evicted held bytes, or a non-image stranded on another
 * machine) fails fast with a plain sentence before a cloud computer is made.
 */
export async function copyLaunchFilesFromSource(input: {
  attachments: readonly AgentChatFileRef[] | undefined;
  /** Where the copies go: one folder per launch. */
  dir: string;
  /** Per-attachment source overrides resolved by the renderer, keyed by `file.path`. */
  attachmentSources?: Record<string, CloudLaneLaunchAttachmentSource> | null;
  /** The image's data URL, read on the tab's remote machine. Null: tab is local. */
  readSourceImage: ((filePath: string) => Promise<string>) | null;
  /** The image's data URL, read on a specific remote machine named by `attachmentSources`. */
  readRemoteImage?: ((remote: { targetId: string; projectId: string; rootPath: string }, filePath: string) => Promise<string>) | null;
}): Promise<Record<string, string>> {
  const copies = Object.create(null) as Record<string, string>;
  const createdFiles: string[] = [];
  const sources = input.attachmentSources;
  const readRemote = input.readRemoteImage ?? null;
  try {
    for (const file of input.attachments ?? []) {
      if (file.type === "image-url" || Object.hasOwn(copies, file.path)) continue;
      const name = fileNameOf(file.path);
      const hint = sources && Object.hasOwn(sources, file.path) ? sources[file.path] ?? null : null;

      if (hint?.kind === "bytes") {
        const bytes = decodeBase64(hint.data, name);
        assertWithinFileLimit(name, bytes.byteLength);
        const preferredName = fileNameOf(hint.filename || name);
        const copy = await prepareCopyPath(input.dir, preferredName, extForBytes(preferredName, hint.mimeType));
        createdFiles.push(copy);
        await fs.writeFile(copy, bytes);
        copies[file.path] = copy;
        continue;
      }

      if (hint?.kind === "local") {
        const stat = await statLocalFile(hint.sourcePath);
        if (stat) {
          assertWithinFileLimit(name, stat.size);
          const preferredName = fileNameOf(hint.filename || hint.sourcePath || name);
          const copy = await prepareCopyPath(input.dir, preferredName, null);
          createdFiles.push(copy);
          await fs.copyFile(hint.sourcePath, copy);
          copies[file.path] = copy;
          continue;
        }
        // Fall through to remote/local checks only if the original local path moved since staging.
      }

      if (file.path.startsWith(HELD_ATTACHMENT_PATH_PREFIX)) {
        throw new AdeExpectedError(heldAttachmentGoneMessage(file.path), "user");
      }

      const explicitlyRemote = hint?.kind === "remote";
      const remoteReader = explicitlyRemote && readRemote
        ? (filePath: string) => readRemote(hint, filePath)
        : input.readSourceImage;

      if (!remoteReader) {
        if (explicitlyRemote) {
          throw new AdeExpectedError(
            `${name} is on another computer that isn't reachable right now. Remove it, or attach it again from this computer.`,
            "user",
          );
        }
        const stat = await statLocalFile(file.path);
        if (!stat) {
          throw new AdeExpectedError(
            `${name} isn't on this computer, so ${BRAND.CLOUD_NAME} can't send it. Remove it and attach it again from this computer.`,
            "user",
          );
        }
        assertWithinFileLimit(name, stat.size);
        continue;
      }

      if (file.type !== "image") {
        // Only fall back to this disk when no per-attachment remote owner was declared.
        if (!explicitlyRemote) {
          const stat = await statLocalFile(file.path);
          if (stat) {
            assertWithinFileLimit(name, stat.size);
            continue;
          }
        }
        throw new AdeExpectedError(
          `${name} is on the machine this project is open on, and ${BRAND.CLOUD_NAME} starts from this computer. Remove it, or attach it again from this computer.`,
          "user",
        );
      }
      // The source machine first: a file at the same path here can be a different one.
      let image: { bytes: Buffer; ext: string | null };
      try {
        image = decodeDataUrl(await remoteReader(file.path), name);
      } catch (error) {
        // Only treat a missing remote image as local when no per-attachment remote owner was declared;
        // an explicitly remote attachment must never silently upload an unrelated local file at the same path.
        if (!explicitlyRemote) {
          const stat = await statLocalFile(file.path);
          if (stat) {
            assertWithinFileLimit(name, stat.size);
            continue;
          }
        }
        const why = error instanceof Error ? error.message : String(error);
        throw new AdeExpectedError(`${BRAND.NAME} couldn't get ${name} from the machine it was attached on: ${why.replace(/\.$/, "")}. Send again.`, "user");
      }
      assertWithinFileLimit(name, image.bytes.byteLength);
      const copy = await prepareCopyPath(input.dir, name, image.ext);
      createdFiles.push(copy);
      await fs.writeFile(copy, image.bytes);
      copies[file.path] = copy;
    }
    return copies;
  } catch (error) {
    // Roll back only files created by this attempt; `dir` can hold copies for earlier accepted messages.
    await Promise.all(createdFiles.map((filePath) => fs.unlink(filePath).catch(() => undefined)));
    throw error;
  }
}

/**
 * The name a launch file goes up under. The source machine sends HEIC and
 * TIFF as JPEG, so the name takes the copy's extension when it has one.
 */
export function launchFileName(filePath: string, readPath: string): string {
  const name = fileNameOf(filePath);
  return readPath === filePath ? name : withExt(name, path.extname(readPath) || null);
}

/** Ensures `dir` exists and returns a unique Windows-safe destination path inside it. */
async function prepareCopyPath(dir: string, filename: string, ext: string | null): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, `${randomUUID().slice(0, 8)}-${safeFileName(withExt(filename, ext), MAX_COPY_BASENAME_BYTES - COPY_PREFIX_BYTES)}`);
}

/** Split on both separators: the path can come from a machine with the other OS. */
function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || "attachment";
}

/** Truncates `value` to at most `maxBytes` UTF-8 bytes without splitting Unicode code points. */
function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let out = "";
  let used = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

/** Characters Windows doesn't allow in a name (`:` would write an NTFS stream), plus trailing dots/spaces and UTF-8 byte cap. */
function safeFileName(name: string, maxBytes = MAX_COPY_BASENAME_BYTES - COPY_PREFIX_BYTES): string {
  const cleaned = name
    .replace(/[<>:"|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
  const base = cleaned || "attachment";
  const ext = path.extname(base);
  const rawStem = ext ? base.slice(0, base.length - ext.length) : base;
  const clampedExt = truncateUtf8(ext, MAX_COPY_EXT_BYTES).replace(/[. ]+$/, "");
  const safeExt = clampedExt.startsWith(".") && clampedExt.length > 1 ? clampedExt : "";
  const stemBudget = Math.max(1, maxBytes - Buffer.byteLength(safeExt, "utf8"));
  const clampedStem = truncateUtf8(rawStem || "attachment", stemBudget).replace(/[. ]+$/, "") || "attachment";
  return `${clampedStem}${safeExt}`;
}

function withExt(name: string, ext: string | null): string {
  if (!ext) return name;
  const own = path.extname(name);
  return own.toLowerCase() === ext.toLowerCase() ? name : `${name.slice(0, name.length - own.length)}${ext}`;
}

async function statLocalFile(filePath: string): Promise<{ size: number } | null> {
  if (!filePath || !path.isAbsolute(filePath)) return null;
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() ? { size: stat.size } : null;
  } catch {
    return null;
  }
}

function assertWithinFileLimit(name: string, sizeBytes: number): void {
  if (sizeBytes > CLOUD_LAUNCH_MAX_FILE_BYTES) {
    throw new AdeExpectedError(`${name} is too large for ${BRAND.CLOUD_NAME} (each file can be at most ${MAX_FILE_MB} MB).`, "user");
  }
}

function decodeBase64(data: string, name: string): Buffer {
  const cleaned = data.replace(/\s+/g, "");
  if (cleaned.length > MAX_BASE64_CHARS) {
    throw new AdeExpectedError(`${name} is too large for ${BRAND.CLOUD_NAME} (each file can be at most ${MAX_FILE_MB} MB).`, "user");
  }
  const hasPadding = cleaned.includes("=");
  const invalidLength = hasPadding ? cleaned.length < 4 || cleaned.length % 4 !== 0 : cleaned.length % 4 === 1;
  if (invalidLength || !BASE64_PATTERN.test(cleaned)) {
    throw new AdeExpectedError(`${BRAND.NAME} couldn't read ${name}. Remove it and attach it again.`, "user");
  }
  return Buffer.from(cleaned, "base64");
}

function extForBytes(filename: string, mimeType: string | null | undefined): string | null {
  if (path.extname(filename)) return null;
  const mime = mimeType?.trim().toLowerCase() ?? "";
  return IMAGE_EXTS[mime] ?? EXTRA_EXTS[mime] ?? null;
}

const IMAGE_EXTS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
};

const EXTRA_EXTS: Record<string, string> = {
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
  "application/pdf": ".pdf",
};

function decodeDataUrl(dataUrl: string, name: string): { bytes: Buffer; ext: string | null } {
  const comma = dataUrl.indexOf(",");
  const head = comma < 0 ? "" : dataUrl.slice(0, comma);
  if (!head.startsWith("data:") || !head.endsWith(";base64")) {
    throw new Error(`the image came back in a form ${BRAND.NAME} can't read`);
  }
  const mime = head.slice("data:".length, -";base64".length).toLowerCase();
  const payload = dataUrl.slice(comma + 1);
  if (!payload.trim()) throw new Error(`the image came back empty`);
  const bytes = decodeBase64(payload, name);
  return { bytes, ext: IMAGE_EXTS[mime] ?? null };
}
