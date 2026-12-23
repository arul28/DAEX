/**
 * The spare place for a refreshed account sign-in until the shared credential
 * file has it (another program can hold the file, or another process its lock).
 *
 * A refresh spends the stored token, so from then on the only usable sign-in
 * is the new one, and a process that ends with it in memory alone signs the
 * computer out. This second encrypted file has its own lock, and the next
 * process that needs the sign-in takes it from here.
 */

import { createHash } from "node:crypto";
import { updateCredentialKeySync } from "../../../../desktop/src/shared/updateCredentialKey";
import type { SyncCredentialStore } from "../credentials/credentialStore";

const UNSAVED_SESSION_KEY = "account.unsaved-session.v1";

export type UnsavedSessionSpare = {
  /** Keeps `sessionRaw` as what replaces the stored `replacesRaw`. Throws when it cannot be written. */
  keep: (sessionRaw: string, replacesRaw: string) => void;
  /** The sign-in that replaces exactly `storedRaw`, or null. Never throws. */
  read: (storedRaw: string) => string | null;
  /**
   * Forgets the one that replaces `replacedRaw`, because it was saved. Another
   * process may keep a newer one here meanwhile, and that one stays. Without
   * an argument (a new sign-in, or a sign-out) it forgets any. Never throws.
   */
  drop: (replacedRaw?: string) => void;
};

export function createUnsavedSessionSpare(
  store: SyncCredentialStore,
  /** Told when the spare cannot be read or removed; the caller goes on without it. */
  onError: (op: "read" | "drop", error: unknown) => void = () => {},
): UnsavedSessionSpare {
  // The stored sign-in it belongs to is named by hash, so its token is not in two files.
  const nameOf = (storedRaw: string): string => createHash("sha256").update(storedRaw, "utf8").digest("hex");
  const parse = (raw: string | null): { replaces?: unknown; session?: unknown } | null =>
    JSON.parse(raw ?? "null") as { replaces?: unknown; session?: unknown } | null;
  return {
    keep: (sessionRaw, replacesRaw) => {
      store.setSync(UNSAVED_SESSION_KEY, JSON.stringify({ replaces: nameOf(replacesRaw), session: sessionRaw }));
    },
    read: (storedRaw) => {
      try {
        const spare = parse(store.getSync(UNSAVED_SESSION_KEY));
        if (store.getLastReadState?.() === "unreadable") onError("read", store.getLastReadFailureReason?.() ?? "unreadable");
        return spare?.replaces === nameOf(storedRaw) && typeof spare.session === "string" ? spare.session : null;
      } catch (error) {
        onError("read", error);
        return null;
      }
    },
    drop: (replacedRaw) => {
      try {
        if (store.getSync(UNSAVED_SESSION_KEY) == null) return;
        updateCredentialKeySync(store, UNSAVED_SESSION_KEY, (current) =>
          replacedRaw !== undefined && parse(current)?.replaces !== nameOf(replacedRaw) ? undefined : null);
      } catch (error) {
        // It names the sign-in it replaces, so a later one never takes it by mistake.
        onError("drop", error);
      }
    },
  };
}
