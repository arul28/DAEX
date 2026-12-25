import fs from "node:fs";
import path from "node:path";
import { findProjectHome } from "../projects/projectHome";
import { isRecord, isEnoentError } from "../shared/utils";
import { writeFileAtomic } from "../state/durableFile";

const FILE = "linear-owed-removal.json";

/** A disconnect that the account has not taken yet. It never holds the connection itself. */
export type LinearOwedRemoval = {
  /** The account that the person disconnected. No other account's copy may go. */
  userId: string;
  /** The repository's addresses at the disconnect. Empty when the project folder was away and nobody knew them. */
  scopes: readonly string[];
  /** A connection that was saved later than this is a new one, and stays. */
  askedAt: number;
};

function decode(raw: string): LinearOwedRemoval | null {
  const value = JSON.parse(raw) as unknown;
  if (!isRecord(value) || value.v !== 1) return null;
  const { userId, scopes, askedAt } = value;
  if (typeof userId !== "string" || !userId || typeof askedAt !== "number" || !Array.isArray(scopes)) return null;
  return { userId, askedAt, scopes: scopes.filter((scope): scope is string => typeof scope === "string") };
}

/**
 * Keeps the owed removal over a restart, in the project's folder in DAEX's own
 * home: that one is there while the project's drive is away. The desktop app
 * and the brain share it. Without that folder it is only in memory.
 */
export function createLinearOwedRemoval(args: { projectRoot: string; onFailure: (operation: string, detail: unknown) => void }) {
  /** The one that the disk did not take. */
  let unsaved: LinearOwedRemoval | null = null;
  const filePath = (): string | null => {
    const home = findProjectHome(args.projectRoot);
    return home && path.join(home, FILE);
  };

  const read = (): LinearOwedRemoval | null => {
    const file = unsaved ? null : filePath();
    if (!file) return unsaved;
    try {
      return decode(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (!isEnoentError(error)) args.onFailure("owed_removal_read", error);
      return null;
    }
  };

  return {
    read,
    save(owed: LinearOwedRemoval): void {
      unsaved = owed;
      const file = filePath();
      if (!file) return;
      try {
        writeFileAtomic(file, `${JSON.stringify({ v: 1, ...owed })}\n`, { mode: 0o600 });
        unsaved = null;
      } catch (error) {
        args.onFailure("owed_removal_save", error);
      }
    },
    /** With `done`, only that one: another process can have saved a later one. */
    clear(done?: LinearOwedRemoval): void {
      if (done && read()?.askedAt !== done.askedAt) return;
      unsaved = null;
      const file = filePath();
      if (!file) return;
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        args.onFailure("owed_removal_clear", error);
      }
    },
  };
}
