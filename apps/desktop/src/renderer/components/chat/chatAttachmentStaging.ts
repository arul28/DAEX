import { bytesToBase64 } from "../../lib/base64";
import {
  LEGACY_MAX_CHAT_ATTACHMENT_BYTES,
  attachmentTooLargeMessage,
} from "../../../shared/chatAttachmentLimits";
import {
  IMAGE_ATTACHMENT_MEDIA_TYPES,
  type ChatAttachmentStagingMode,
  type HeicConversionErrorCode,
} from "../../../shared/types/chat";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { withAttachmentRetry } from "../../lib/attachmentRetry";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { rememberAttachmentMachine, rememberDraftAttachmentSource } from "./draftAttachmentSources";
import { holdAttachmentBytes } from "./heldChatAttachments";
import { withChatPin } from "./chatMachinePin";

export type AttachmentStagingPlan =
  | { transport: "chunked"; maxBytes: number }
  /** Send only the path; the bytes never enter the renderer. */
  | { transport: "path"; sourcePath: string; maxBytes: number }
  /** Read the file and send base64 — the legacy image-only command. */
  | { transport: "bytes"; maxBytes: number };

/**
 * How ONE file is staged, given what the destination machine supports.
 *
 * A native copy or stream needs a disk path. A web host that accepts
 * chunks can stage a File directly. Other cases use the bytes path:
 *
 * - **No source path or chunk support.** Clipboard bytes or a legacy browser upload.
 * - **Conversion.** A HEIC photo is decoded to JPEG in the renderer first, so
 *   what gets staged is a buffer this process produced, not the file the user
 *   picked.
 * - **The host said so.** `mode: "base64"` — a host predating the upload route,
 *   or a relay-routed socket an HTTP POST cannot follow.
 *
 * Whenever the bytes path is taken the cap drops to the legacy ceiling, because
 * that is the contract `chat.saveTempAttachment` actually enforces on the other
 * end. Returning the larger number here would only move the rejection later.
 */
export function planAttachmentStaging(args: {
  mode: ChatAttachmentStagingMode;
  sourcePath: string | null | undefined;
  requiresByteConversion: boolean;
  /** Custom byte cap when bytes are held locally for a destination with its own limit (e.g. DAEX Cloud's 25 MB upload cap). */
  holdMaxBytes?: number;
}): AttachmentStagingPlan {
  if (args.mode.mode === "chunked" && !args.requiresByteConversion) {
    return { transport: "chunked", maxBytes: args.mode.maxBytes };
  }
  const sourcePath = args.sourcePath?.trim() ?? "";
  if (
    args.mode.mode === "base64"
    || args.requiresByteConversion
    || !sourcePath
  ) {
    return {
      transport: "bytes",
      maxBytes: args.holdMaxBytes ?? Math.min(args.mode.maxBytes, LEGACY_MAX_CHAT_ATTACHMENT_BYTES),
    };
  }
  return { transport: "path", sourcePath, maxBytes: args.mode.maxBytes };
}

/** The rejection a file gets when it exceeds the plan's ceiling. */
export function attachmentPlanRejection(
  plan: AttachmentStagingPlan,
  name: string,
  byteLength: number,
): string | null {
  if (byteLength <= plan.maxBytes) return null;
  return attachmentTooLargeMessage(name, byteLength, plan.maxBytes);
}

/** Fallback used before the machine answers, and if the probe itself fails. */
export const CONSERVATIVE_ATTACHMENT_STAGING_MODE: ChatAttachmentStagingMode = {
  mode: "base64",
  maxBytes: LEGACY_MAX_CHAT_ATTACHMENT_BYTES,
};

/**
 * Ask the machine that owns this chat how it stages attachments. Never throws —
 * a machine that cannot answer gets the conservative legacy contract, which
 * every host has supported since attachments existed.
 */
export async function readAttachmentStagingMode(
  pin: OpenProjectBinding | null | undefined,
  api: Pick<Window["ade"]["agentChat"], "getAttachmentStagingMode"> | null | undefined = window.ade?.agentChat,
): Promise<ChatAttachmentStagingMode> {
  const read = api?.getAttachmentStagingMode;
  if (typeof read !== "function") return CONSERVATIVE_ATTACHMENT_STAGING_MODE;
  try {
    const mode = await withChatPin(pin, (chatPin) => read(chatPin));
    if (!mode || typeof mode.maxBytes !== "number" || !Number.isFinite(mode.maxBytes)) {
      return CONSERVATIVE_ATTACHMENT_STAGING_MODE;
    }
    return mode;
  } catch {
    return CONSERVATIVE_ATTACHMENT_STAGING_MODE;
  }
}

/** What either transport hands back, so the composer's tail is written once. */
export type StagedAttachment = {
  path: string;
  mimeType: string | null;
  /** Set only when the renderer produced the bytes, i.e. a converted HEIC. */
  previewDataUrl: string | null;
};

/** Align an image's staged extension with its MIME so stored type inference agrees. */
export function normalizeImageAttachmentFilename(
  filename: string,
  mimeType: string | null | undefined,
): string {
  const normalizedMimeType = mimeType?.trim().toLowerCase() ?? "";
  // Every extension the shared table maps to this MIME, canonical one first.
  const matchingExtensions = Object.keys(IMAGE_ATTACHMENT_MEDIA_TYPES)
    .filter((extension) => IMAGE_ATTACHMENT_MEDIA_TYPES[extension] === normalizedMimeType);
  const extension = matchingExtensions[0];
  if (!extension) return filename;
  const currentExtension = filename.match(/\.[^./\\]+$/)?.[0]?.toLowerCase() ?? "";
  if (matchingExtensions.includes(currentExtension)) return filename;
  const stem = currentExtension ? filename.slice(0, -currentExtension.length) : filename;
  return `${stem || "image"}${extension}`;
}

/**
 * A HEIC the renderer could not hand to the host as JPEG. Distinguished from
 * every other staging failure because the file will fail the same way on every
 * attempt, so the composer offers no retry for it.
 */
export class AttachmentConversionError extends Error {
  constructor(readonly code: HeicConversionErrorCode) {
    super(code);
    this.name = "AttachmentConversionError";
  }
}

export async function uploadChatAttachment<T extends { path: string }>(
  pin: OpenProjectBinding | null | undefined,
  save: (pin: OpenProjectBinding) => Promise<T>,
  canRetry?: () => boolean,
): Promise<T> {
  return withAttachmentRetry(() => withChatPin(pin, save), pin ? canRetry : undefined);
}

/**
 * The bytes leg of {@link planAttachmentStaging}: read the file in the
 * renderer, convert it first when the host cannot read the format, and hand the
 * base64 to the legacy `saveTempAttachment` command.
 *
 * HEIC is converted here rather than on the host because the file may never
 * reach a host that can decode it — a clipboard paste and the hosted web client
 * both arrive as bytes with no path at all.
 *
 * `holdOnDevice`: the chat's ADE Cloud computer rests, so the bytes stay on
 * this device under a stand-in path until the send carries them
 * (`heldChatAttachments.ts`); copying them now would wake it. With no room
 * left to hold them they are copied now, as before.
 */
export async function stageAttachmentBytesFromFile(args: {
  file: File;
  filename: string;
  requiresHeicConversion: boolean;
  pin: OpenProjectBinding | null | undefined;
  /** The pane's chat API; the project chat domain when omitted. */
  api?: Pick<Window["ade"]["agentChat"], "saveTempAttachment">;
  holdOnDevice?: boolean;
  canRetry?: () => boolean;
  cancelled?: () => boolean;
}): Promise<StagedAttachment> {
  const buffer = await args.file.arrayBuffer();
  if (args.cancelled?.()) throw new Error("Attachment cancelled.");
  let filename = normalizeImageAttachmentFilename(args.filename, args.file.type);
  let data = bytesToBase64(new Uint8Array(buffer));
  let mimeType: string | null = args.file.type || null;
  let previewDataUrl: string | null = null;
  if (args.requiresHeicConversion) {
    const convertImageToJpeg = window.ade?.app?.convertImageToJpeg;
    if (!isAdeAvailable(convertImageToJpeg)) {
      throw new AttachmentConversionError("unavailable");
    }
    const converted = await convertImageToJpeg({
      data,
      filename,
      mimeType: args.file.type || null,
    });
    if (!converted) throw new AttachmentConversionError("unavailable");
    if (converted.ok !== true) {
      throw new AttachmentConversionError(
        converted.errorCode === "unavailable" ? "unavailable" : "failed",
      );
    }
    filename = converted.filename;
    data = converted.data;
    mimeType = converted.mimeType;
    previewDataUrl = `data:${converted.mimeType};base64,${converted.data}`;
  }
  if (args.cancelled?.()) throw new Error("Attachment cancelled.");
  if (args.holdOnDevice) {
    const heldPath = holdAttachmentBytes({ data, filename, mimeType });
    if (!heldPath) {
      throw new Error("This file is too large to keep on this device until you send. Attach a smaller file.");
    }
    return { path: heldPath, mimeType, previewDataUrl };
  }
  const { path } = await uploadChatAttachment(args.pin, (chatPin) =>
    (args.api ?? window.ade.agentChat).saveTempAttachment({ data, filename }, chatPin), args.canRetry);
  // Kept so a draft that moves to another machine can save it there again.
  // Establish the target machine binding before recording the fresh source so
  // rebinding a reused path never drops these newly staged bytes.
  if (!args.cancelled?.()) {
    rememberAttachmentMachine(path, args.pin);
    rememberDraftAttachmentSource(path, { kind: "bytes", data, filename });
  }
  return { path, mimeType, previewDataUrl };
}

/** Stage one picked, dropped or pasted file on the composer's machine. */
export async function stageComposerFile({
  api, file, plan, pin, sourceName, requiresHeicConversion, canRetry, cancelled, holdOnDevice,
}: {
  api: Pick<Window["ade"]["agentChat"], "stageFileAttachment" | "stageBrowserAttachment" | "saveTempAttachment">;
  file: File;
  plan: AttachmentStagingPlan;
  pin: OpenProjectBinding | null;
  sourceName: string;
  requiresHeicConversion: boolean;
  canRetry?: () => boolean;
  cancelled: () => boolean;
  holdOnDevice?: boolean;
}): Promise<StagedAttachment> {
  const filename = normalizeImageAttachmentFilename(sourceName, file.type);
  if (plan.transport === "path") {
    const { path } = await uploadChatAttachment(pin, (chatPin) =>
      api.stageFileAttachment({ sourcePath: plan.sourcePath, filename }, chatPin), canRetry);
    if (!cancelled()) {
      rememberAttachmentMachine(path, pin);
      rememberDraftAttachmentSource(path, {
        kind: "local",
        // On this machine the staged copy survives edits to the original.
        sourcePath: pin?.kind === "local" ? path : plan.sourcePath,
        filename,
      });
    }
    return { path, mimeType: file.type || null, previewDataUrl: null };
  }
  if (plan.transport === "chunked") {
    const upload = api.stageBrowserAttachment;
    if (!upload) throw new Error("Browser upload is unavailable.");
    const result = await withChatPin(pin, (chatPin) => upload({
      file, filename, canRetry: pin ? canRetry : undefined, cancelled,
    }, chatPin));
    if (!cancelled()) {
      rememberAttachmentMachine(result.path, pin);
      rememberDraftAttachmentSource(result.path, { kind: "browser", filename, file });
    }
    return { ...result, previewDataUrl: null };
  }
  return stageAttachmentBytesFromFile({ api, file, filename: sourceName, requiresHeicConversion, pin, canRetry, cancelled, holdOnDevice });
}
