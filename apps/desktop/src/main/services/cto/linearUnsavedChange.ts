import type { LinearAccountCredential } from "./linearAccountSync";
import type { createLinearUnsavedDisconnect } from "./linearHomeFile";

type UnsavedLinearChange = {
  /** The whole connection, or null for a sign-out. */
  credential: LinearAccountCredential | null;
  /** The stored token it replaces. `undefined`: no read has shown one yet, so it is the first token that the store shows. */
  replaces: string | null | undefined;
  /** Makes the whole change in the store, and nothing else, because it can run again much later. */
  write: () => void;
  /** It is the sign-out that the record had at the start. Another process can complete that one. */
  isFromRecord?: boolean;
};

/**
 * The last change of a Linear connection, while the store has not taken all of
 * it. It stays in use, because the stored connection can hold a refresh token
 * that Linear has spent: to send that one again ends the connection.
 *
 * A sign-out also stays over a restart (`disconnect`): the store can still hold
 * the connection when its drive is back.
 */
export function createLinearUnsavedChange(args: {
  readStored: () => LinearAccountCredential | null;
  /** After a read that found nothing: true when the store can still hold a connection. */
  storeIsUnreadable: () => boolean;
  /** The record of a sign-out that the store has not taken, and the write that saves it. */
  disconnect: ReturnType<typeof createLinearUnsavedDisconnect>;
  writeDisconnect: () => void;
}) {
  let change: UnsavedLinearChange | null = args.disconnect.read()
    ? { credential: null, replaces: undefined, write: args.writeDisconnect, isFromRecord: true }
    : null;
  /** What the last good read showed. A change made while the store cannot be read replaces this token, not a later one. */
  let lastStoredToken: string | null | undefined;

  const current = (): Pick<UnsavedLinearChange, "credential"> | null => {
    // Another process completed the sign-out. What the store has now came after it.
    if (change?.isFromRecord && args.disconnect.isGone()) change = null;
    return change;
  };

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
    try {
      write();
    } catch (error) {
      if (!credential) args.disconnect.save({ at: Date.now() });
      throw error;
    }
    lastStoredToken = credential?.token ?? null;
    done();
  };

  /** The store has what is in use. */
  const done = (): void => {
    change = null;
    args.disconnect.clear();
  };

  /**
   * Tries the write again. Returns the change that the store still refuses, or
   * null when the stored connection is the one in use: the store took the
   * change, or another process changed the store after it.
   */
  const settle = (): Pick<UnsavedLinearChange, "credential"> | null => {
    const readable = readStoredToken();
    if (!current() || !change || !readable) return change;
    if (change.replaces === undefined) change.replaces = lastStoredToken;
    // Its own token there is a change that stopped halfway, not another process's.
    if (lastStoredToken !== change.replaces && lastStoredToken !== (change.credential?.token ?? null)) {
      done();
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
    current,
    /** After another change that the store took. The next change here replaces what that one saved. */
    forget(): void {
      done();
      readStoredToken();
    },
    /** For a caller that compares the store with the account: the stored connection is not the one in use. */
    assertSaved(): void {
      if (settle()) throw new Error("The last change of the Linear connection is not saved yet.");
    },
  };
}
