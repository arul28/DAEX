/**
 * Which machine a personal chat's file is on.
 *
 * Every personal chat API is bound to its machine and ignores the pin of a
 * call, so one constant pin serves them all (`PERSONAL_CHAT_ADAPTER_PIN`). A
 * file is different: its path names a file on one machine only. A draft that
 * goes to another machine must copy it there, so each machine's files get a
 * name of their own.
 *
 * It names no project. Compare it, keep it with the file, and read the file
 * back with `personalAttachmentReader`; never route a project call by it.
 */

import type { OpenProjectBinding } from "../../../shared/types";
import { personalCallResult } from "./personalAgentChatApi";

const KEY_PREFIX = "personal-chat-files:";

export function personalAttachmentMachineId(binding: OpenProjectBinding | null | undefined): string | null {
  return binding?.key.startsWith(KEY_PREFIX) ? binding.key.slice(KEY_PREFIX.length) : null;
}

export function personalAttachmentBinding(machineId: string): OpenProjectBinding {
  return {
    kind: "local",
    key: `${KEY_PREFIX}${machineId}`,
    // A saved draft keeps only an owner whose fields all say something.
    rootPath: "personal-chat-files",
    displayName: "Personal chat",
  };
}

/** Reads an image back from the machine `owner` names; null when it is not a personal chat's. */
export function personalAttachmentReader(
  owner: OpenProjectBinding | null | undefined,
): ((path: string) => Promise<{ dataUrl: string }>) | null {
  const machineId = personalAttachmentMachineId(owner);
  if (!machineId) return null;
  return async (path) => personalCallResult<{ dataUrl: string }>(
    await window.ade.personalChats.call({ action: "getImageDataUrl", args: { path } }, { machineId }),
  );
}
