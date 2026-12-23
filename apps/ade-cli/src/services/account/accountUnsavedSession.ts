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
  /**
   * Keeps `sessionRaw`. `replaces` names (`accountTokenGeneration`) the refresh
   * tokens that were used up to get it. Throws when it cannot be written.
   */
  keep: (sessionRaw: string, replaces: readonly string[]) => void;
  /**
   * The sign-in that replaces the one with this refresh token, or null. Never
   * throws. `storedRaw` is that one's text in the shared file, when it is there:
   * v1.2.153-beta.5 named the sign-in by the sha256 of that text.
   */
  read: (tokenGeneration: string | null, storedRaw?: string | null) => { sessionRaw: string; replaces: string[] } | null;
  /**
   * Forgets the sign-in with this refresh token, because it was saved or is no
   * use. Another process may keep a newer one here meanwhile, and that one
   * stays. Without an argument (a new sign-in, or a sign-out) it forgets any.
   * Never throws.
   */
  drop: (refreshToken?: string | null) => void;
};

export function createUnsavedSessionSpare(
  store: SyncCredentialStore,
  /** Told when the spare cannot be read or removed; the caller goes on without it. */
  onError: (op: "read" | "drop", error: unknown) => void = () => {},
): UnsavedSessionSpare {
  const parse = (raw: string | null): { replaces?: unknown; session?: unknown } | null =>
    JSON.parse(raw ?? "null") as { replaces?: unknown; session?: unknown } | null;
  return {
    keep: (sessionRaw, replaces) => {
      store.setSync(UNSAVED_SESSION_KEY, JSON.stringify({ replaces, session: sessionRaw }));
    },
    read: (tokenGeneration, storedRaw) => {
      if (!tokenGeneration) return null;
      try {
        const { replaces, session } = parse(store.getSync(UNSAVED_SESSION_KEY)) ?? {};
        if (store.getLastReadState?.() === "unreadable") onError("read", store.getLastReadFailureReason?.() ?? "unreadable");
        if (typeof session !== "string") return null;
        if (storedRaw && replaces === createHash("sha256").update(storedRaw, "utf8").digest("hex")) {
          return { sessionRaw: session, replaces: [tokenGeneration] };
        }
        return Array.isArray(replaces) && replaces.includes(tokenGeneration) ? { sessionRaw: session, replaces } : null;
      } catch (error) {
        onError("read", error);
        return null;
      }
    },
    drop: (refreshToken) => {
      try {
        if (store.getSync(UNSAVED_SESSION_KEY) == null) return;
        updateCredentialKeySync(store, UNSAVED_SESSION_KEY, (current) => {
          if (refreshToken === undefined) return null;
          const kept = JSON.parse(String(parse(current)?.session ?? null)) as { refreshToken?: unknown } | null;
          return kept?.refreshToken === refreshToken ? null : undefined;
        });
      } catch (error) {
        // It names the tokens it replaces, so a later sign-in never takes it by mistake.
        onError("drop", error);
      }
    },
  };
}
