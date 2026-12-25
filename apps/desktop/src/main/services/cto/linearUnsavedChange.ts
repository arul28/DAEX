import type { LinearAccountCredential } from "./linearAccountSync";

type UnsavedLinearChange = {
  /** The whole connection, or null for a sign-out. */
  credential: LinearAccountCredential | null;
  /** The stored token it replaces. `undefined`: the store could not be read then, so it is the first token that the store shows again. */
  replaces: string | null | undefined;
  /** Makes the whole change, so that a second run completes one that stopped halfway. */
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

  /** Throws when the store refuses the change. */
  const save = (credential: LinearAccountCredential | null, write: () => void): void => {
    const stored = args.readStored();
    change = { credential, replaces: stored ? stored.token : args.storeIsUnreadable() ? undefined : null, write };
    write();
    change = null;
  };

  /**
   * Tries the write again. Returns the change that the store still refuses, or
   * null when the stored connection is the one in use: the store took the
   * change, or another process changed the store after it.
   */
  const settle = (): Pick<UnsavedLinearChange, "credential"> | null => {
    if (!change) return null;
    const stored = args.readStored();
    if (!stored && args.storeIsUnreadable()) return change;
    const storedToken = stored?.token ?? null;
    if (change.replaces === undefined) change.replaces = storedToken;
    // Its own token there is a change that stopped halfway, not another process's.
    if (storedToken !== change.replaces && storedToken !== (change.credential?.token ?? null)) {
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
    /** For a caller that compares the store with the account: the stored connection is not the one in use. */
    assertSaved(): void {
      if (settle()) throw new Error("The last change of the Linear connection is not saved yet.");
    },
  };
}
