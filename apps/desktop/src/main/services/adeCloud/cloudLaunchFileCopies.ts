import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { CLOUD_LAUNCH_MAX_FILE_BYTES } from "../../../../../account-directory/src/cloud/contract";
import type { CloudLaneLaunchAttachmentSource } from "../../../shared/cloudLaneLaunch";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AgentChatFileRef } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";

const HELD_PATH_PREFIX = "ade-held:";
const MAX_FILE_MB = Math.round(CLOUD_LAUNCH_MAX_FILE_BYTES / (1024 * 1024));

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
  const copies: Record<string, string> = {};
  for (const file of input.attachments ?? []) {
    if (file.type === "image-url" || copies[file.path]) continue;
    const name = fileNameOf(file.path);
    const hint = input.attachmentSources?.[file.path] ?? null;

    if (hint?.kind === "bytes") {
      const bytes = decodeBase64(hint.data, name);
      assertWithinFileLimit(name, bytes.byteLength);
      const preferredName = fileNameOf(hint.filename || name);
      const ext = extForBytes(preferredName, hint.mimeType);
      await fs.mkdir(input.dir, { recursive: true });
      const copy = path.join(input.dir, `${randomUUID().slice(0, 8)}-${withExt(safeFileName(preferredName), ext)}`);
      await fs.writeFile(copy, bytes);
      copies[file.path] = copy;
      continue;
    }

    if (hint?.kind === "local") {
      const stat = await statLocalFile(hint.sourcePath);
      if (stat) {
        assertWithinFileLimit(name, stat.size);
        const preferredName = fileNameOf(hint.filename || hint.sourcePath || name);
        await fs.mkdir(input.dir, { recursive: true });
        const copy = path.join(input.dir, `${randomUUID().slice(0, 8)}-${safeFileName(preferredName)}`);
        await fs.copyFile(hint.sourcePath, copy);
        copies[file.path] = copy;
        continue;
      }
      // Fall through to remote/local checks only if the original local path moved since staging.
    }

    if (file.path.startsWith(HELD_PATH_PREFIX)) {
      throw new AdeExpectedError(
        `"${name}" was kept on this device until you sent, and its file isn't here anymore. Remove it and attach it again.`,
        "user",
      );
    }

    const remoteReader = hint?.kind === "remote" && input.readRemoteImage
      ? (filePath: string) => input.readRemoteImage!(hint, filePath)
      : input.readSourceImage;

    if (!remoteReader) {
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
      const stat = await statLocalFile(file.path);
      if (stat) {
        assertWithinFileLimit(name, stat.size);
        continue;
      }
      throw new AdeExpectedError(
        `${name} is on the machine this project is open on, and ${BRAND.CLOUD_NAME} starts from this computer. Remove it, or attach it again from this computer.`,
        "user",
      );
    }
    // The source machine first: a file at the same path here can be a different one.
    let image: { bytes: Buffer; ext: string | null };
    try {
      image = decodeDataUrl(await remoteReader(file.path));
    } catch (error) {
      // An image attached from this computer: the source machine doesn't have it.
      const stat = await statLocalFile(file.path);
      if (stat) {
        assertWithinFileLimit(name, stat.size);
        continue;
      }
      const why = error instanceof Error ? error.message : String(error);
      throw new AdeExpectedError(`${BRAND.NAME} couldn't get ${name} from the machine it was attached on: ${why.replace(/\.$/, "")}. Send again.`, "user");
    }
    assertWithinFileLimit(name, image.bytes.byteLength);
    await fs.mkdir(input.dir, { recursive: true });
    // A unique prefix: two files, or two messages of one launch, can share a name.
    const copy = path.join(input.dir, `${randomUUID().slice(0, 8)}-${withExt(safeFileName(name), image.ext)}`);
    await fs.writeFile(copy, image.bytes);
    copies[file.path] = copy;
  }
  return copies;
}

/**
 * The name a launch file goes up under. The source machine sends HEIC and
 * TIFF as JPEG, so the name takes the copy's extension when it has one.
 */
export function launchFileName(filePath: string, readPath: string): string {
  const name = fileNameOf(filePath);
  return readPath === filePath ? name : withExt(name, path.extname(readPath) || null);
}

/** Split on both separators: the path can come from a machine with the other OS. */
function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || "attachment";
}

/** Characters Windows doesn't allow in a name (`:` would write an NTFS stream). */
function safeFileName(name: string): string {
  return name.replace(/[<>:"|?*\u0000-\u001f]/g, "_");
}

function withExt(name: string, ext: string | null): string {
  if (!ext) return name;
  const own = path.extname(name);
  return own.toLowerCase() === ext.toLowerCase() ? name : `${name.slice(0, name.length - own.length)}${ext}`;
}

async function statLocalFile(filePath: string): Promise<{ size: number } | null> {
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
  if (typeof data !== "string") {
    throw new AdeExpectedError(`${BRAND.NAME} couldn't read ${name}. Remove it and attach it again.`, "user");
  }
  return Buffer.from(data, "base64");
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

function decodeDataUrl(dataUrl: string): { bytes: Buffer; ext: string | null } {
  const comma = dataUrl.indexOf(",");
  const head = comma < 0 ? "" : dataUrl.slice(0, comma);
  if (!head.startsWith("data:") || !head.endsWith(";base64")) {
    throw new Error(`the image came back in a form ${BRAND.NAME} can't read`);
  }
  const mime = head.slice("data:".length, -";base64".length).toLowerCase();
  return { bytes: Buffer.from(dataUrl.slice(comma + 1), "base64"), ext: IMAGE_EXTS[mime] ?? null };
}
