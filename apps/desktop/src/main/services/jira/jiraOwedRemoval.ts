import { createHash } from "node:crypto";
import { createLinearHomeFile, type LinearHomeFileFailure } from "../cto/linearHomeFile";

/** A Jira disconnect that the account has not taken at every address yet. It never holds the connection itself. */
export type JiraOwedRemoval = {
  /** The account that the person disconnected. No other account's copy may go. */
  userId: string;
  /** The repository's proved addresses at the disconnect. */
  scopes: readonly string[];
  /** An item that was saved later than this is a new connection, and stays. */
  askedAt: number;
  /** When the person connected here again, for the same account: that connection replaces the old one. */
  connectedAt?: number;
};

function decode({ userId, scopes, askedAt, connectedAt }: Record<string, unknown>): JiraOwedRemoval | null {
  if (typeof userId !== "string" || !userId || typeof askedAt !== "number" || !Array.isArray(scopes)) return null;
  return {
    userId,
    askedAt,
    scopes: scopes.filter((scope): scope is string => typeof scope === "string"),
    ...(typeof connectedAt === "number" ? { connectedAt } : {}),
  };
}

/**
 * The Jira side of `linearOwedRemoval.ts`: one small file for each account in
 * the project's folder in DAEX's own home, so it survives a restart and the
 * disconnect of one account never replaces that of another.
 */
export function createJiraOwedRemoval(args: { projectRoot: string; onFailure: LinearHomeFileFailure }) {
  const files = new Map<string, ReturnType<typeof createLinearHomeFile<JiraOwedRemoval>>>();
  const fileOf = (userId: string) => {
    let file = files.get(userId);
    if (!file) {
      const name = `jira-owed-removal.${createHash("sha256").update(userId).digest("hex").slice(0, 16)}.json`;
      file = createLinearHomeFile({ ...args, name, decode });
      files.set(userId, file);
    }
    return file;
  };
  const read = (userId: string): JiraOwedRemoval | null => {
    const owed = fileOf(userId).read();
    return owed?.userId === userId ? owed : null;
  };

  return {
    read,
    save: (owed: JiraOwedRemoval): void => fileOf(owed.userId).save(owed),
    /** Only that one: another process can have saved a later one. */
    clear(done: JiraOwedRemoval): void {
      if (read(done.userId)?.askedAt === done.askedAt) fileOf(done.userId).clear();
    },
  };
}
