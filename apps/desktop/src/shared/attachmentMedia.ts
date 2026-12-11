/**
 * Audio, video and PDF attachments: what kind a file is, its MIME type, and
 * the path hint a provider gets when it cannot take the bytes inline.
 *
 * The composer accepts these files for every provider. A provider whose model
 * takes the bytes natively gets them inline (up to its limit); every other
 * provider gets {@link mediaAttachmentPathHint}, so the agent can still open
 * the file with its own tools. A media file is never silently dropped.
 */

export type AttachmentMediaKind = "audio" | "video" | "pdf";

const MEDIA_TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".weba": "audio/webm",
  ".3gp": "video/3gpp",
  ".avi": "video/x-msvideo",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};

/** Browser and OS spellings that name the same format as the canonical type. */
const MEDIA_TYPE_ALIASES: Readonly<Record<string, string>> = {
  "audio/mp3": "audio/mpeg",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-aiff": "audio/aiff",
  "audio/x-flac": "audio/flac",
  "audio/opus": "audio/ogg",
  "video/x-m4v": "video/mp4",
};

function extensionOf(filePath: string): string | null {
  return filePath.match(/\.[^./\\]+$/)?.[0]?.toLowerCase() ?? null;
}

function canonicalMediaType(mimeType: string | null | undefined): string | null {
  const bare = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (!bare) return null;
  return MEDIA_TYPE_ALIASES[bare] ?? bare;
}

/** The kind of a MIME type, or null when it is not audio, video or PDF. */
function mediaKindOfType(mimeType: string | null | undefined): AttachmentMediaKind | null {
  const type = canonicalMediaType(mimeType);
  if (!type) return null;
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  return null;
}

/**
 * The MIME type of an audio, video or PDF attachment, or null for any other
 * file. A declared audio, video or PDF type wins; otherwise the extension
 * decides. A generic declared type (`application/octet-stream`) does not hide
 * a known extension.
 */
export function attachmentMediaType(filePath: string, mimeType?: string | null): string | null {
  const declared = canonicalMediaType(mimeType);
  if (declared && mediaKindOfType(declared)) return declared;
  const extension = extensionOf(filePath);
  return extension ? MEDIA_TYPES_BY_EXTENSION[extension] ?? null : null;
}

/** An audio, video or PDF attachment's MIME type and kind. */
export type AttachmentMedia = { type: string; kind: AttachmentMediaKind };

/**
 * The media type and kind of a local file attachment, or null for an image, an
 * image URL, or any other file. `agentPath` is the path the agent is told,
 * which names the extension when the attachment itself has no `mimeType`.
 */
export function attachmentMedia(
  attachment: { type: string; mimeType?: string | null },
  agentPath: string,
): AttachmentMedia | null {
  if (attachment.type !== "file") return null;
  const type = attachmentMediaType(agentPath, attachment.mimeType);
  const kind = mediaKindOfType(type);
  return type && kind ? { type, kind } : null;
}

function asciiAt(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** ISO-BMFF `ftyp` brands of still images, which are not video. */
const IMAGE_FTYP_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1", "avif", "avis"]);

/**
 * Whether the leading bytes are a real file of this media kind.
 *
 * A model API rejects bytes that do not decode (Antigravity answers -32602),
 * and that rejection fails the whole turn. So a file goes inline only when its
 * bytes match a known container; anything else, such as a text file named
 * `.mp3`, goes as a path hint instead.
 */
export function mediaBytesMatchKind(bytes: Uint8Array, kind: AttachmentMediaKind): boolean {
  if (kind === "pdf") {
    // The header may sit after a little junk; the spec allows 1024 bytes.
    return asciiAt(bytes, 0, Math.min(bytes.length, 1024)).includes("%PDF-");
  }
  if (bytes.length < 12) return false;
  const head4 = asciiAt(bytes, 0, 4);
  if (bytes.length >= 12 && asciiAt(bytes, 4, 8) === "ftyp") {
    // MP4, M4A, MOV and 3GP share this box. The brand tells audio-only M4A
    // apart, but a video file may hold only audio and the reverse, so both
    // kinds accept any brand that is not a still image.
    return !IMAGE_FTYP_BRANDS.has(asciiAt(bytes, 8, 12));
  }
  // Matroska / WebM (EBML header).
  if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) return true;
  if (head4 === "RIFF") {
    const form = asciiAt(bytes, 8, 12);
    return kind === "audio" ? form === "WAVE" : form === "AVI ";
  }
  // An Ogg container carries audio (`.ogg`, `.opus`) or video (`.ogv`).
  if (head4 === "OggS") return true;
  if (kind === "video") {
    // MPEG program stream or elementary video stream.
    return bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && (bytes[3] === 0xBA || bytes[3] === 0xB3);
  }
  if (head4 === "fLaC") return true;
  if (head4 === "FORM") {
    const form = asciiAt(bytes, 8, 12);
    return form === "AIFF" || form === "AIFC";
  }
  // MP3 with an ID3 tag, or a bare MPEG audio / ADTS AAC frame sync.
  if (asciiAt(bytes, 0, 3) === "ID3") return true;
  return bytes[0] === 0xFF && (bytes[1]! & 0xE0) === 0xE0;
}

/** How copy names each kind. */
export const MEDIA_KIND_LABEL: Readonly<Record<AttachmentMediaKind, string>> = {
  audio: "audio",
  video: "video",
  pdf: "PDF",
};

/** The opening of every media hint: the type and the path the agent opens. */
export function mediaAttachedText(agentPath: string, mimeType: string): string {
  return `[File attached (${mimeType}): ${agentPath}]`;
}

/**
 * The text a provider gets for an audio, video or PDF file whose bytes it does
 * not receive. It names the type and the path, says why, and tells the agent
 * to open the file itself: a bare omission reads as a bug to the model.
 */
export function mediaAttachmentPathHint(agentPath: string, mimeType: string, reason: string): string {
  return `${mediaAttachedText(agentPath, mimeType)} Not sent inline: ${reason}. Open it from that path with your tools if you need it.`;
}

/** The path hint for a media file the model does not take at all. */
export function mediaNotSupportedHint(agentPath: string, media: AttachmentMedia): string {
  return mediaAttachmentPathHint(agentPath, media.type, `this model cannot take ${MEDIA_KIND_LABEL[media.kind]} inline`);
}
