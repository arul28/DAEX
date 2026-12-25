import { createHash } from "node:crypto";
import { createLinearHomeFile, type LinearHomeFileFailure } from "./linearHomeFile";

/** A disconnect that the account has not taken yet. It never holds the connection itself. */
export type LinearOwedRemoval = {
  /** The account that the person disconnected. No other account's copy may go. */
  userId: string;
  /** The repository's addresses at the disconnect. Empty when the project folder was away and nobody knew them. */
  scopes: readonly string[];
  /** A connection that was saved later than this is a new one, and stays. */
  askedAt: number;
};

function decode({ userId, scopes, askedAt }: Record<string, unknown>): LinearOwedRemoval | null {
  if (typeof userId !== "string" || !userId || typeof askedAt !== "number" || !Array.isArray(scopes)) return null;
  return { userId, askedAt, scopes: scopes.filter((scope): scope is string => typeof scope === "string") };
}

/** One record for each account, so the disconnect of one account never replaces that of another. */
export function createLinearOwedRemoval(args: { projectRoot: string; onFailure: LinearHomeFileFailure }) {
  const files = new Map<string, ReturnType<typeof createLinearHomeFile<LinearOwedRemoval>>>();
  const fileOf = (userId: string) => {
    let file = files.get(userId);
    if (!file) {
      const name = `linear-owed-removal.${createHash("sha256").update(userId).digest("hex").slice(0, 16)}.json`;
      file = createLinearHomeFile({ ...args, name, decode });
      files.set(userId, file);
    }
    return file;
  };
  const read = (userId: string): LinearOwedRemoval | null => {
    const owed = fileOf(userId).read();
    return owed?.userId === userId ? owed : null;
  };

  return {
    read,
    save: (owed: LinearOwedRemoval): void => fileOf(owed.userId).save(owed),
    /** With `done`, only that one: another process can have saved a later one. */
    clear(userId: string, done?: LinearOwedRemoval): void {
      if (!done || read(userId)?.askedAt === done.askedAt) fileOf(userId).clear();
    },
  };
}
