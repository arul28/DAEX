import { MAX_CHAT_ATTACHMENT_BYTES } from "../../../shared/chatAttachmentLimits";
import { withAttachmentRetry } from "../../lib/attachmentRetry";
import { bytesToBase64 } from "../../lib/base64";
import type { AdapterInfra } from "./types";
import { assertWebRuntimePinRoutable } from "./runtimePinGuard";

const actions = [
  "chat.beginTempFileAttachment",
  "chat.appendTempFileAttachmentChunk",
  "chat.finishTempFileAttachment",
  "chat.abortTempFileAttachment",
] as const;

export function supportsChunkedUploads({ commands }: AdapterInfra): boolean {
  return commands.knowsActions() && actions.every((action) => commands.hasAction(action));
}

type StageFile = NonNullable<Window["ade"]["agentChat"]["stageBrowserAttachment"]>;

export function browserAttachmentUploader(infra: AdapterInfra): StageFile {
  return async ({ file, filename, cancelled, canRetry }, pin) => {
    const { client, commands } = infra;
    const projectId = infra.state.getProjectId();
    const environment = client.getStatus().selectedEnvId;
    const check = () => {
      assertWebRuntimePinRoutable("agentChat.stageBrowserAttachment", pin, infra);
      if (environment !== client.getStatus().selectedEnvId || !projectId || projectId !== infra.state.getProjectId() || cancelled?.()) {
        throw new Error("Attachment upload cancelled.");
      }
    };
    check();
    if (!supportsChunkedUploads(infra) || !file.size || file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      throw new Error("Unable to upload this file. Choose a nonempty file up to 50 MiB.");
    }
    // A timeout may mean the host already appended the bytes. Only a new begin is safe.
    const write = <T>(action: string, args: Record<string, unknown>) => {
      check();
      return commands.call<T>(action, args, { idempotent: false });
    };
    const abort = (uploadId: string) => {
      if (environment === client.getStatus().selectedEnvId) {
        void client.sendCommand(actions[3], { uploadId }, { projectId }).catch(() => {});
      }
    };
    const uploadParts = async () => {
      const { uploadId, chunkBytes, maxBytes } = await write<{
        uploadId: string; chunkBytes: number; maxBytes: number;
      }>(actions[0], { filename, totalBytes: file.size });
      if (!uploadId) throw new Error("Missing attachment upload id.");
      try {
        if (file.size > maxBytes || chunkBytes < 524_288) throw new Error("Incompatible attachment limits.");
        let received = 0;
        while (received < file.size) {
          check();
          const end = Math.min(file.size, received + 524_288);
          const base64 = bytesToBase64(new Uint8Array(await file.slice(received, end).arrayBuffer()));
          const ack = await write<{ uploadId: string; receivedBytes: number }>(actions[1], { uploadId, base64 });
          if (ack.uploadId !== uploadId || ack.receivedBytes !== end) throw new Error("Incomplete attachment chunk.");
          received = end;
        }
        return uploadId;
      } catch (error) {
        abort(uploadId);
        throw error;
      }
    };

    // An unacknowledged append needs a fresh upload. Once all chunks were
    // acknowledged, repeat only finish with the same ID to recover its result.
    let readyId: string | undefined;
    try {
      return await withAttachmentRetry(async () => {
        readyId ??= await uploadParts();
        const result = await write<Awaited<ReturnType<StageFile>>>(actions[2], { uploadId: readyId });
        check();
        if (result.byteLength !== file.size || !result.path) throw new Error("Incomplete attachment upload.");
        return result;
      }, canRetry);
    } catch (error) {
      if (readyId) abort(readyId);
      throw error;
    }
  };
}
