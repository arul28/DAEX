/**
 * The spare place for a refreshed account sign-in that the shared credential
 * file refused.
 *
 * A refresh spends the stored token, so from then on the only usable sign-in
 * is the new one. When it cannot be saved (another program holds the file, or
 * another process its lock), it used to live in memory alone: a brain that
 * ended before a later save worked left a spent token behind, and the computer
 * was signed out for good. It is now also written to a second encrypted file,
 * which has its own lock, and the next process that needs the sign-in takes it
 * from there.
 */

import { createHash } from "node:crypto";
import type { SyncCredentialStore } from "../credentials/credentialStore";

const UNSAVED_SESSION_KEY = "account.unsaved-session.v1";

export type UnsavedSessionSpare = {
  /** Keeps `sessionRaw` as what replaces the stored `replacesRaw`. Throws when it cannot be written. */
  keep: (sessionRaw: string, replacesRaw: string) => void;
  /** The sign-in that replaces exactly `storedRaw`, or null. Never throws. */
  read: (storedRaw: string) => string | null;
  /** Forgets it: it was saved, or the account signed in again or out. Never throws. */
  drop: () => void;
};

export function createUnsavedSessionSpare(store: SyncCredentialStore): UnsavedSessionSpare {
  // The stored sign-in it belongs to is named by hash, so its token is not in two files.
  const nameOf = (storedRaw: string): string => createHash("sha256").update(storedRaw, "utf8").digest("hex");
  return {
    keep: (sessionRaw, replacesRaw) => {
      store.setSync(UNSAVED_SESSION_KEY, JSON.stringify({ replaces: nameOf(replacesRaw), session: sessionRaw }));
    },
    read: (storedRaw) => {
      try {
        const spare = JSON.parse(store.getSync(UNSAVED_SESSION_KEY) ?? "null") as { replaces?: unknown; session?: unknown } | null;
        return spare?.replaces === nameOf(storedRaw) && typeof spare.session === "string" ? spare.session : null;
      } catch {
        return null;
      }
    },
    drop: () => {
      try {
        if (store.getSync(UNSAVED_SESSION_KEY) != null) store.deleteSync(UNSAVED_SESSION_KEY);
      } catch {
        // It names the sign-in it replaces, so a later one never takes it by mistake.
      }
    },
  };
}
