import { registerChatCacheCompactor } from "./chatCacheCompaction";
import type { OpenProjectBinding } from "../../shared/types/core";
import { useAppStore } from "../state/appStore";
import { effectiveRuntimeBinding } from "./chatMachineRouting";
import { heldAttachmentImageDataUrl, heldAttachmentMayComeBack, isHeldAttachmentPath } from "../components/chat/heldChatAttachments";
import { draftAttachmentSource } from "../components/chat/draftAttachmentSources";
import { IMAGE_ATTACHMENT_MEDIA_TYPES } from "../../shared/types/chat";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { bytesToBase64 } from "./base64";

/**
 * Read a chat attachment image as a data URL on the machine that owns it.
 *
 * One rule for every surface that shows or copies an attachment image:
 * - A chat that has its own reader (a personal chat, whose files are not under
 *   any project) reads through it, and only through it.
 * - Otherwise read through the runtime of `pin`. No pin means the machine this
 *   window is bound to; with no project bound, that is this computer's own
 *   reader. When the owner is this computer and the runtime cannot answer (it
 *   is down, or the path is outside its folders but in an OS user folder it
 *   cannot know, like a Desktop moved into OneDrive), ask this computer's
 *   reader too. A runtime answer about the file itself ("Path does not
 *   exist", "not an image", too large) is final: asking again only fails again.
 * - Never read a remote-owned path here. That path names a file on the other
 *   machine, and on this computer it is missing or, worse, a different file.
 * - A file kept on this device while its chat's computer rests (an `ade-held:`
 *   stand-in, `heldChatAttachments.ts`) is read from here, never from a machine.
 * - A picture this window attached itself is drawn from the bytes it still has
 *   (`draftAttachmentSources.ts`). The composer comes back after a reconnect
 *   before its machine answers, and the picture must not go blank meanwhile.
 */
function imageDataUrlCacheKey(
  path: string,
  pin: OpenProjectBinding | null | undefined,
  options?: {
    version?: string | null;
    reader?: ((path: string) => Promise<{ dataUrl: string }>) | null;
  },
): string {
  const version = options?.version ? `\u0000${options.version}` : "";
  if (options?.reader) return `chat-reader\u0000${pin?.key ?? "this-computer"}\u0000${path}${version}`;
  const owner = effectiveRuntimeBinding(pin, useAppStore.getState().projectBinding);
  return `${owner?.key ?? "this-computer"}\u0000${path}${version}`;
}

/**
 * Synchronous lookup for a previously resolved attachment image data URL so
 * remounted thumbnails paint on frame 0 without flashing a placeholder icon.
 */
export function peekAttachmentImageDataUrl(
  path: string,
  pin: OpenProjectBinding | null | undefined,
  options?: {
    version?: string | null;
    reader?: ((path: string) => Promise<{ dataUrl: string }>) | null;
  },
): string | null {
  if (!path || isHeldAttachmentPath(path)) return null;
  const key = imageDataUrlCacheKey(path, pin, options);
  const cached = imageDataUrlCache.get(key);
  if (!cached?.dataUrl) return null;
  imageDataUrlCache.delete(key);
  imageDataUrlCache.set(key, cached);
  return cached.dataUrl;
}

export async function readAttachmentImageDataUrl(
  path: string,
  pin: OpenProjectBinding | null | undefined,
  options?: {
    /**
     * Set for a path that can be rewritten in place (an image an agent
     * viewed in its workspace): the read is cached per version, so a new view
     * of the same path reads the file again while a remount of the same view
     * does not. Attachments are written once under a fresh name and need none.
     */
    version?: string | null;
    /**
     * The chat's own image reader, for a chat that does not live in a project
     * runtime (a personal chat's attachment store is not under any project).
     * Used in place of the runtime and local readers; `pin` then only names
     * the machine in the cache key. See `useChatImageReader`.
     */
    reader?: ((path: string) => Promise<{ dataUrl: string }>) | null;
  },
): Promise<{ dataUrl: string }> {
  if (isHeldAttachmentPath(path)) return heldAttachmentImageDataUrl(path);
  const reader = options?.reader;
  const key = imageDataUrlCacheKey(path, pin, options);
  // A path with a version is rewritten in place, so bytes kept from before may be old.
  const ownImage = async () => (options?.version ? null : await draftSourceImageDataUrl(path));
  // The pin names the machine a personal chat lives on: the same path on two
  // machines is two files.
  if (reader) return cachedRead(key, async () => await ownImage() ?? await reader(path));
  const owner = effectiveRuntimeBinding(pin, useAppStore.getState().projectBinding);
  // One read per owner and path serves every chip that shows the attachment.
  // A virtualized transcript remounts a thumbnail each time its row scrolls
  // back into view, and each uncached read is a multi-megabyte base64 reply on
  // the runtime socket that holds up the transcript pages queued behind it.
  return cachedRead(key, async () => await ownImage() ?? await readUncached(path, pin, owner?.kind !== "remote"));
}

/** Formats every client's renderer draws. The rest (TIFF, HEIC) need the host's decoder. */
const DRAWABLE_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp|bmp|svg\+xml)$/i;

/** The picture from the bytes this window attached, or null when it has none it can draw. */
async function draftSourceImageDataUrl(path: string): Promise<{ dataUrl: string } | null> {
  const source = draftAttachmentSource(path);
  if (!source || source.kind === "local") return null;
  const extension = source.filename.match(/\.[^./\\]+$/)?.[0]?.toLowerCase() ?? "";
  const mimeType = (source.kind === "browser" && source.file.type) || IMAGE_ATTACHMENT_MEDIA_TYPES[extension] || "";
  if (!DRAWABLE_IMAGE_MIME.test(mimeType)) return null;
  if (source.kind === "bytes") return { dataUrl: `data:${mimeType};base64,${source.data}` };
  try {
    return { dataUrl: `data:${mimeType};base64,${bytesToBase64(new Uint8Array(await source.file.arrayBuffer()))}` };
  } catch {
    // The file changed or went away on disk since it was picked: the machine has its copy.
    return null;
  }
}

function cachedRead(key: string, read: () => Promise<{ dataUrl: string }>): Promise<{ dataUrl: string }> {
  const cached = imageDataUrlCache.get(key);
  if (cached) {
    imageDataUrlCache.delete(key);
    imageDataUrlCache.set(key, cached);
    return cached.read;
  }
  const entry: ImageDataUrlCacheEntry = { read: read(), chars: null, dataUrl: null };
  imageDataUrlCache.set(key, entry);
  entry.read.then(
    (result) => {
      if (imageDataUrlCache.get(key) !== entry) return;
      entry.dataUrl = result.dataUrl;
      entry.chars = result.dataUrl.length;
      imageDataUrlCacheChars += entry.chars;
      trimImageDataUrlCache();
    },
    () => {
      // A failed read is not an answer: the next caller asks again.
      if (imageDataUrlCache.get(key) === entry) imageDataUrlCache.delete(key);
    },
  );
  return entry.read;
}

/** Most data-URL characters kept across cached images (base64 is one byte per char). */
const IMAGE_DATA_URL_CACHE_MAX_CHARS = 32 * 1024 * 1024;
/** `chars` stays null while the read is in flight. */
type ImageDataUrlCacheEntry = { read: Promise<{ dataUrl: string }>; chars: number | null; dataUrl: string | null };
/** Insertion order is LRU order: a hit re-inserts at the tail. */
const imageDataUrlCache = new Map<string, ImageDataUrlCacheEntry>();
/** Sum of `chars` over the settled entries. */
let imageDataUrlCacheChars = 0;

registerChatCacheCompactor(() => trimImageDataUrlCache(16 * 1024 * 1024));

function trimImageDataUrlCache(limit = IMAGE_DATA_URL_CACHE_MAX_CHARS): void {
  for (const [key, entry] of imageDataUrlCache) {
    // Keep the newest entry even when it alone is over budget.
    if (imageDataUrlCacheChars <= limit || imageDataUrlCache.size <= 1) break;
    // Still in flight: its size is unknown and its reader is waiting on it.
    if (entry.chars === null) continue;
    imageDataUrlCache.delete(key);
    imageDataUrlCacheChars -= entry.chars;
  }
}

async function readUncached(
  path: string,
  pin: OpenProjectBinding | null | undefined,
  ownedHere: boolean,
): Promise<{ dataUrl: string }> {
  const runtimeRead = window.ade?.agentChat?.getImageDataUrl;
  const localRead = window.ade?.app?.getImageDataUrl;
  // The chat's machine reads its own file. With no pin, only this computer's
  // reader can answer, and only for a file it owns.
  if (runtimeRead && pin) {
    try {
      return await runtimeRead(path, pin);
    } catch (error) {
      if (!ownedHere || !localRead || FINAL_FILE_ANSWER.test(errorText(error))) throw error;
      return await localRead(path).catch(() => {
        throw error;
      });
    }
  }
  if (ownedHere && localRead) return await localRead(path);
  throw new Error("No image reader is available for the machine that owns this attachment.");
}

/** A runtime answer about the file itself, which this computer's reader would repeat. */
const FINAL_FILE_ANSWER = /Path does not exist|not an image|not a file|or smaller\./i;

/** Whether a failed image read would only fail again: the answer was about the file, not the way to it. */
export function isFinalImageReadError(path: string, error: unknown): boolean {
  if (isHeldAttachmentPath(path)) return !heldAttachmentMayComeBack();
  return FINAL_FILE_ANSWER.test(errorText(error));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A sign-out or another account: every image goes; this computer's own entries go too (the keys mix folders and pins), which costs one extra read. A read on its way writes only into its own entry, so it cannot refill one. */
registerAccountOwnedCache("attachmentImage", () => {
  imageDataUrlCache.clear();
  imageDataUrlCacheChars = 0;
});
