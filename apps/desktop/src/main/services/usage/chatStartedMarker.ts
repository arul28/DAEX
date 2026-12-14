/**
 * "An agent ran on this install", for the account directory.
 *
 * Desktop chats and CLI sessions never reach the account server, so without
 * this it cannot tell a person who never sent a prompt from one who sent
 * fifty. The brain's account publisher sends it as `chatStarted` on every
 * machine heartbeat, and the day-1 emails and the welcome email skip an
 * account whose computer says yes
 * (`apps/account-directory/src/lifecycleEmail/campaigns.ts`).
 *
 * One yes or no, never what ran: no count, no time, no provider, no content.
 * It is not analytics and does not wait on the analytics opt-in: a person who
 * opted out of analytics and chats must not be told to send a first prompt
 * either. It belongs to the install, not the account, so a second account
 * signed in on the same computer also reads yes; the cost of that is one
 * getting-started email that account does not get.
 *
 * A small file in the DAEX home, so it survives restarts and every process on
 * the install (the brain, and the desktop's in-process runtime) agrees. Once
 * true it stays true in memory; a false read looks at the file again (at most
 * once a heartbeat), so a turn another process ran is picked up. Only fs and
 * path here, like `cloudAccessMemory.ts`.
 */

import fs from "node:fs";
import path from "node:path";

/** The usage actions that mean a person asked an agent for something. */
const AGENT_WORK_ACTIONS: ReadonlySet<string> = new Set([
  "chat.send",
  "chat.steer",
  "chat.launch",
  "chat.typeIntoCli",
  "work.startCliSession",
  "work.resumeCliSession",
  "work.importExternalSession",
  "work.sendToSession",
]);

let markerFile: string | null = null;
let started = false;
const listeners = new Set<() => void>();

/**
 * Where this process keeps the marker: the brain and the desktop app set it to
 * the same file in the DAEX home. Unset, nothing is written and the answer is
 * unknown.
 */
export function setChatStartedMarkerFile(file: string | null): void {
  markerFile = file;
  started = false;
}

/** The marker's file in a DAEX home. */
export function chatStartedMarkerFile(adeDir: string): string {
  return path.join(adeDir, "account-chat-started.json");
}

/**
 * Runs `listener` once this process first records the marker, so the brain
 * can publish now rather than at its next heartbeat (a laptop closed right
 * after a first prompt must not leave the directory saying "no").
 */
export function onChatStarted(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Records that an agent ran here. Free after the first call; never throws. */
export function noteChatStarted(): void {
  if (started || !markerFile) return;
  started = true;
  try {
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    // `wx`: the first writer wins and a second process finds it there.
    fs.writeFileSync(markerFile, `${JSON.stringify({ chatStarted: true })}\n`, { flag: "wx" });
  } catch {
    // Already there (another process), or an unwritable home: this process
    // still answers yes until it restarts.
  }
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A listener must never break the turn or the action that wrote the marker.
    }
  }
}

/** Records the marker when a usage action is a request to an agent. */
export function noteChatStartedForUsageAction(action: string): void {
  if (AGENT_WORK_ACTIONS.has(action)) noteChatStarted();
}

/** Whether an agent has run on this install; null when this process keeps no marker. */
export function readChatStarted(): boolean | null {
  if (!markerFile) return null;
  if (started) return true;
  try {
    started = fs.existsSync(markerFile);
  } catch {
    started = false;
  }
  return started;
}
