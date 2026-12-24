import type { CloudComputerRest } from "../cloudChats/cloudComputerRest";
import type { CloudKeepAwake, cloudRemoteUseKind, isStillWatchingCall } from "./cloudKeepAwake";

/**
 * What a phone or DAEX on the web does here over the sync channel, as use of
 * this computer: the same rule as a desktop's RPC calls (`withRemoteUseNoted`
 * in cli.ts). A keystroke in a chat is typing, counted only within the
 * keep-awake's guard.
 *
 * A launch's sign-in wait is free until someone uses the computer. A chat or a
 * terminal is in the activity report; a live screen a person drives and a file
 * they save are told to the server here, because nothing else reports them:
 * unreported, a wait that ends could delete the computer with the saved file.
 * Only a paired person's client reaches this channel, never an agent, the
 * setup or DAEX itself.
 */
export function createSyncRemoteUse(deps: {
  keepAwake: Pick<CloudKeepAwake, "noteUse" | "noteTyping"> | null;
  rest: Pick<CloudComputerRest, "noteRemoteWork"> | null;
  /** The rules of `cloudKeepAwake.ts`; null on a brain that doesn't serve this machine. */
  rules: { cloudRemoteUseKind: typeof cloudRemoteUseKind; isStillWatchingCall: typeof isStillWatchingCall } | null;
  /** Any genuine use, cloud computer or not. */
  noteInteraction: () => void;
}) {
  const { keepAwake, rest, rules, noteInteraction } = deps;
  return {
    /** A command or terminal typing. */
    onRemoteUse(use: { action: string; args: unknown } | "terminal_input"): void {
      if (use === "terminal_input") {
        noteInteraction();
        void keepAwake?.noteUse();
        return;
      }
      const dot = use.action.indexOf(".");
      if (!rules || dot <= 0) return;
      const [domain, action] = [use.action.slice(0, dot), use.action.slice(dot + 1)];
      const kind = rules.cloudRemoteUseKind(domain, action, use.args);
      if (kind === "work") {
        noteInteraction();
        void keepAwake?.noteUse();
        // `files.writeTextAtomic`: a save that reached the brain while its project has no host of its own.
        if (rules.isStillWatchingCall(domain, action) || use.action === "files.writeTextAtomic") void rest?.noteRemoteWork();
      } else if (kind === "typing") {
        noteInteraction();
        keepAwake?.noteTyping();
      }
    },
    /** A person saved, made, renamed or deleted a file here. */
    onRemoteFileWrite(): void {
      noteInteraction();
      void keepAwake?.noteUse();
      void rest?.noteRemoteWork();
    },
  };
}
