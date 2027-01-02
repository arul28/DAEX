import { MAX_CHAT_ATTACHMENT_BYTES } from "../../../shared/chatAttachmentLimits";
import { sniffImageMimeType } from "../../../shared/imageSniff";
import { getImageAttachmentMediaType } from "../../../shared/types/chat";
import { withAttachmentRetry } from "../../lib/attachmentRetry";
import { bytesToBase64 } from "../../lib/base64";
import { uuid } from "../sync/ids";
import { CHUNKED_ATTACHMENT_BYTES, uploadChunkedAttachmentParts } from "./chunkedAttachmentUpload";
import type { AdapterInfra } from "./types";
import { assertWebRuntimePinRoutable } from "./runtimePinGuard";

const actions = [
  "chat.beginTempFileAttachment",
  "chat.appendTempFileAttachmentChunk",
  "chat.finishTempFileAttachment",
  "chat.abortTempFileAttachment",
] as const;

/**
 * Listed only by a host that stores the file privately and reports its size.
 * `chat.saveTempAttachment` alone promises neither, so there the file goes in
 * chunks.
 */
const saveImage = "chat.savePrivateTempAttachment";
/** How long a retry waits for a dropped link: a few dials, then the usual manual retry. */
const RECONNECT_WAIT_MS = 15_000;
/** How long after the link is back `canRetry` may still say no: the page learns of it a render later. */
const PAGE_CATCH_UP_MS = 1_000;

/**
 * The file as one `saveImage` payload, or null when it must go
 * in chunks. That command takes only images and names the file after its bytes,
 * so it stores what the chunked route would only when the extension already
 * names the type of the bytes. A name that is only an extension (".png") has
 * none to the host.
 */
async function smallImagePayload(file: File, filename: string) {
  if (file.size > CHUNKED_ATTACHMENT_BYTES) return null;
  const name = filename.trim();
  const mimeType = getImageAttachmentMediaType(name);
  if (!mimeType || /(^|[\\/])\.[^.]*$/.test(name)) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size || sniffImageMimeType(bytes) !== mimeType) return null;
  return { filename, mimeType, base64: bytesToBase64(bytes) };
}

export function supportsChunkedUploads({ commands }: AdapterInfra): boolean {
  return commands.knowsActions() && actions.every((action) => commands.hasAction(action));
}

type StageFile = NonNullable<Window["ade"]["agentChat"]["stageBrowserAttachment"]>;

export function browserAttachmentUploader(infra: AdapterInfra): StageFile {
  return async ({ file, filename, cancelled, canRetry }, pin) => {
    const { client, commands } = infra;
    const projectId = infra.state.getProjectId();
    const environment = client.getStatus().selectedEnvId;
    const linkEpoch = client.getLinkEpoch();
    const check = () => {
      assertWebRuntimePinRoutable("agentChat.stageBrowserAttachment", pin, infra);
      if (environment !== client.getStatus().selectedEnvId || linkEpoch !== client.getLinkEpoch() || !projectId || projectId !== infra.state.getProjectId() || cancelled?.()) {
        throw new Error("Attachment upload cancelled.");
      }
    };
    check();
    if (!supportsChunkedUploads(infra) || !file.size || file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      throw new Error("Unable to upload this file. Choose a nonempty file up to 50 MiB.");
    }
    // A timeout may mean the host already appended the bytes. Only a new begin is safe.
    const write = <T>(action: string, args: Record<string, unknown>, commandId?: string) => {
      check();
      return commands.call<T>(action, args, { idempotent: false, commandId });
    };

    /**
     * Waits for the link to come back by itself; never dials. True once a retry
     * may go out. The page can say no to `canRetry` only because the link is
     * down, so its answer counts when the link is back.
     */
    const linkSettled = async () => {
      let deadline = Date.now() + RECONNECT_WAIT_MS;
      for (let waitMs = 1_000; ; waitMs = 100) {
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        try { check(); } catch { return false; }
        const ready = client.getStatus().readiness === "ready";
        if (ready && canRetry?.()) return true;
        if (!ready && !client.willReconnect()) return false;
        if (ready) deadline = Math.min(deadline, Date.now() + PAGE_CATCH_UP_MS);
        if (Date.now() >= deadline) return false;
      }
    };

    // A small image needs one round trip, not begin + append + finish.
    const image = commands.hasAction(saveImage) ? await smallImagePayload(file, filename) : null;
    if (image) {
      // The retry repeats this id. A host that still has the answer replays it.
      // One that lost it saves to the same file, which `uploadId` names.
      const commandId = uuid();
      return await withAttachmentRetry(async () => {
        const saved = await write<{ path: string; mimeType: string; byteLength: number }>(saveImage, { ...image, uploadId: commandId }, commandId);
        check();
        if (!saved.path || saved.mimeType !== image.mimeType || saved.byteLength !== file.size) {
          throw new Error("Incomplete attachment upload.");
        }
        return { path: saved.path, mimeType: saved.mimeType, byteLength: saved.byteLength };
      }, canRetry, linkSettled);
    }

    const abort = (uploadId: string) => {
      if (environment === client.getStatus().selectedEnvId) {
        void client.sendCommand(actions[3], { uploadId }, { projectId }).catch(() => {});
      }
    };
    // An unacknowledged append needs a fresh upload. Once all chunks were
    // acknowledged, repeat only finish with the same ID to recover its result.
    let readyId: string | undefined;
    try {
      return await withAttachmentRetry(async () => {
        readyId ??= await uploadChunkedAttachmentParts({
          file, filename, check, write, abort,
          actions: { begin: actions[0], append: actions[1] },
        });
        const result = await write<Awaited<ReturnType<StageFile>>>(actions[2], { uploadId: readyId });
        check();
        if (result.byteLength !== file.size || !result.path) throw new Error("Incomplete attachment upload.");
        return result;
      }, canRetry, linkSettled);
    } catch (error) {
      if (readyId) abort(readyId);
      throw error;
    }
  };
}
