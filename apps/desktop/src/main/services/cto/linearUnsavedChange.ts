import type { LinearAccountCredential } from "./linearAccountSync";

type UnsavedLinearChange = {
  /** The whole connection, or null for a sign-out. */
  credential: LinearAccountCredential | null;
  /** The stored token it replaces. `undefined`: no read has shown one yet, so it is the first token that the store shows. */
  replaces: string | null | undefined;
  /** Makes the whole change in the store, and nothing else, because it can run again much later. */
  write: () => void;
};

/**
 * The last change of a Linear connection, while the store has not taken all of
 * it. It stays in use, because the stored connection can hold a refresh token
 * that Linear has spent: to send that one again ends the connection.
 */
export function createLinearUnsavedChange(args: {
  readStored: () => LinearAccountCredential | null;
  /** After a read that found nothing: true when the store can still hold a connection. */
  storeIsUnreadable: () => boolean;
}) {
  let change: UnsavedLinearChange | null = null;
  /** What the last good read showed. A change made while the store cannot be read replaces this token, not a later one. */
  let lastStoredToken: string | null | undefined;

  /** False when the store cannot be read now. */
  const readStoredToken = (): boolean => {
    try {
      const stored = args.readStored();
      if (!stored && args.storeIsUnreadable()) return false;
      lastStoredToken = stored?.token ?? null;
      return true;
    } catch {
      return false;
    }
  };

  /** Throws when the store refuses the change. */
  const save = (credential: LinearAccountCredential | null, write: () => void): void => {
    readStoredToken();
    change = { credential, replaces: lastStoredToken, write };
    write();
    lastStoredToken = credential?.token ?? null;
    change = null;
  };

  /**
   * Tries the write again. Returns the change that the store still refuses, or
   * null when the stored connection is the one in use: the store took the
   * change, or another process changed the store after it.
   */
  const settle = (): Pick<UnsavedLinearChange, "credential"> | null => {
    const readable = readStoredToken();
    if (!change || !readable) return change;
    if (change.replaces === undefined) change.replaces = lastStoredToken;
    // Its own token there is a change that stopped halfway, not another process's.
    if (lastStoredToken !== change.replaces && lastStoredToken !== (change.credential?.token ?? null)) {
      change = null;
      return null;
    }
    try {
      save(change.credential, change.write);
    } catch {
      // The caller of the first write has the error.
    }
    return change;
  };

  return {
    save,
    settle,
    current: (): Pick<UnsavedLinearChange, "credential"> | null => change,
    /** After another change that the store took. The next change here replaces what that one saved. */
    forget(): void {
      change = null;
      readStoredToken();
    },
    /** For a caller that compares the store with the account: the stored connection is not the one in use. */
    assertSaved(): void {
      if (settle()) throw new Error("The last change of the Linear connection is not saved yet.");
    },
  };
}
