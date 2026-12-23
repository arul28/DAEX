import type { AgentChatFileRef, OpenProjectBinding } from "../../../shared/types";
import type { CloudLaunchAttachment } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import type { CloudApiClient } from "../../../shared/cloudApiClient";
import {
  CLOUD_LAUNCH_CONTENT_TYPES,
  HELD_ATTACHMENT_PATH_PREFIX,
  heldAttachmentGoneMessage,
  type CloudLaneLaunchAttachmentSource,
} from "../../../shared/cloudLaneLaunch";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { base64ToBytes } from "../../lib/base64";

/** Where the files of a message are: in this window, or on the machine they were attached on. */
export type AttachmentSources = Record<string, CloudLaneLaunchAttachmentSource> | null | undefined;
type FilesFrom = { sources: AttachmentSources; /** The project the person attached them in. */ pin: OpenProjectBinding | null };
type FileBytes = { bytes: Uint8Array<ArrayBuffer>; filename: string; contentType: string };

function contentTypeOf(file: AgentChatFileRef, filename: string, given?: string | null): string {
  const dot = filename.lastIndexOf(".");
  return given?.trim() || (dot >= 0 ? CLOUD_LAUNCH_CONTENT_TYPES[filename.slice(dot).toLowerCase()] : undefined)
    || (file.type === "image" ? "image/png" : "application/octet-stream");
}

/** The files of a DAEX Cloud launch in a browser tab: to the account server with the first message, to the computer with a later one. */
export function createLaunchFiles(deps: {
  /** An image a machine holds, by its path there. */
  readImage: (path: string, pin: OpenProjectBinding) => Promise<{ dataUrl: string }>;
  /** Saves a file on the machine of `pin`; the path it has there. */
  stageFile: (file: FileBytes, pin: OpenProjectBinding) => Promise<{ path: string }>;
  cloud: () => CloudApiClient;
}) {
  /** A file's bytes: the ones this window kept, else (an image) read back from the machine that has it. */
  const read = async (file: AgentChatFileRef, from: FilesFrom): Promise<FileBytes> => {
    const source = from.sources && Object.hasOwn(from.sources, file.path) ? from.sources[file.path]! : null;
    if (source?.kind === "bytes") {
      return { bytes: base64ToBytes(source.data), filename: source.filename, contentType: contentTypeOf(file, source.filename, source.mimeType) };
    }
    if (file.path.startsWith(HELD_ATTACHMENT_PATH_PREFIX)) throw new Error(heldAttachmentGoneMessage(file.path));
    const pin: OpenProjectBinding | null = source?.kind === "remote"
      ? { kind: "remote", key: `remote:${source.targetId}:${source.projectId}`, targetId: source.targetId, projectId: source.projectId, rootPath: source.rootPath, runtimeName: "", displayName: "" }
      : from.pin;
    if (!pin) throw new Error("the machine it was attached on is not connected");
    const { dataUrl } = await deps.readImage(file.path, pin);
    const [, mimeType, base64, data] = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(dataUrl) ?? [];
    if (!data) throw new Error("its file couldn't be read");
    const filename = basenameCrossPlatform(file.path) || "file";
    return {
      bytes: base64 ? base64ToBytes(data) : new TextEncoder().encode(decodeURIComponent(data)),
      filename,
      contentType: contentTypeOf(file, filename, mimeType),
    };
  };

  return {
    /** The first message's files, each sent once: `sent` has the ones an earlier try gave the server, by path. */
    upload: async (launchId: string, files: readonly AgentChatFileRef[], from: FilesFrom & { sent: Map<string, CloudLaunchAttachment> }): Promise<CloudLaunchAttachment[]> => {
      const out: CloudLaunchAttachment[] = [];
      for (const [index, file] of files.filter((entry) => entry.type !== "image-url").entries()) {
        let sent = from.sent.get(file.path);
        if (!sent) {
          const name = basenameCrossPlatform(file.path) || "a file";
          try {
            const { bytes, filename, contentType } = await read(file, from);
            const { fileId, sizeBytes } = await deps.cloud().uploadLaunchFile(launchId, `f${index}-${launchId.slice(0, 8)}`, bytes, contentType);
            sent = { fileId, name: filename, contentType, sizeBytes, ...(file.type === "file" && file.intent === "user_prompt" ? { intent: "user_prompt" as const } : {}) };
          } catch (error) {
            throw new Error(`${BRAND.NAME} couldn't send ${name} to ${BRAND.CLOUD_NAME}: ${(error instanceof Error ? error.message : String(error)).replace(/\.$/, "")}. Retry to send it again.`);
          }
          from.sent.set(file.path, sent);
        }
        out.push(sent);
      }
      return out;
    },

    /** Puts a later message's files on the launch's computer; the same files, by their paths there. */
    stage: (files: readonly AgentChatFileRef[], from: FilesFrom, binding: OpenProjectBinding): Promise<AgentChatFileRef[]> =>
      Promise.all(files.map(async (file) => (
        file.type === "image-url" ? file : { ...file, path: (await deps.stageFile(await read(file, from), binding)).path }
      ))),
  };
}
