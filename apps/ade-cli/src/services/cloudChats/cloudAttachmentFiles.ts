/**
 * The files a person attached to a launch or a queued chat message, saved on
 * the ADE Cloud computer so the chat or CLI can read them by path. A launch
 * (`cloudBootLaunch.ts`) and the message queue (`cloudChatMessageQueue.ts`)
 * both save them here.
 */

import fs from "node:fs";
import path from "node:path";

/** The file ids the server accepts (`launches.ts`): each file lives in its own `<fileId>/` subdirectory. */
const FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type SavedCloudFile = { path: string; type: "image" | "file"; intent?: "user_prompt" };

const WINDOWS_RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ .]|$)/i;

const safeFileName = (name: string): string => {
  const sanitized = name
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "_")
    .replace(/[. ]+$/, "")
    .slice(0, 120)
    .replace(/[. ]+$/, "");
  if (!sanitized) return "file";
  if (WINDOWS_RESERVED_DEVICE_NAME.test(sanitized)) {
    return `_${sanitized}`.slice(0, 120).replace(/[. ]+$/, "");
  }
  return sanitized;
};

/**
 * Saves each file in `folder` as `f-<fileId>/<name>`, preserving the clean
 * basename so `[File #k: <name>]` chips match `path.basename(target)` while
 * avoiding collisions between same-named files and Windows reserved device
 * directory names (`CON`, `NUL`, `COM1`, etc.). A file already there is kept
 * (a retry reads nothing again). `owner` names what carried the files in the
 * refusal ("launch", "message").
 */
export async function saveCloudFiles<F extends { fileId: string; name: string; contentType: string; intent?: "user_prompt" }>(
  folder: string,
  files: readonly F[],
  read: (file: F) => Promise<ArrayBuffer>,
  owner: string,
): Promise<SavedCloudFile[]> {
  const out: SavedCloudFile[] = [];
  for (const file of files) {
    if (!FILE_ID.test(file.fileId)) throw new Error(`The ${owner} names a file this computer can't keep ("${safeFileName(file.name)}").`);
    const fileName = safeFileName(file.name);
    const fileDir = path.join(folder, `f-${file.fileId}`);
    fs.mkdirSync(fileDir, { recursive: true });
    const target = path.join(fileDir, fileName);
    if (!fs.existsSync(target)) {
      // Written beside it, then renamed: a file that is there is always whole, so a retry never keeps half of one.
      const partial = `${target}.part`;
      fs.writeFileSync(partial, Buffer.from(await read(file)));
      fs.renameSync(partial, target);
    }
    const type = file.contentType.startsWith("image/") ? "image" : "file";
    out.push({
      path: target,
      type,
      ...(type === "file" && file.intent === "user_prompt" ? { intent: "user_prompt" as const } : {}),
    });
  }
  return out;
}

/** A CLI reads files by path: the message names its saved files after its text. */
export function withAttachmentPaths(text: string, attachments: ReadonlyArray<{ path: string }>): string {
  if (!attachments.length) return text;
  return [text, "", "Attached files:", ...attachments.map((file) => `- ${file.path}`)].join("\n");
}
