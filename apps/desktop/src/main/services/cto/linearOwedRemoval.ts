import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findProjectHome } from "../projects/projectHome";
import { isRecord, isEnoentError } from "../shared/utils";
import { writeFileAtomic } from "../state/durableFile";

/** One file for each account, so the disconnect of one account never replaces that of another. */
const fileName = (userId: string): string =>
  `linear-owed-removal.${createHash("sha256").update(userId).digest("hex").slice(0, 16)}.json`;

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
  /** Those that the disk did not take, by account. */
  const unsaved = new Map<string, LinearOwedRemoval>();
  const filePath = (userId: string): string | null => {
    const home = findProjectHome(args.projectRoot);
    return home && path.join(home, fileName(userId));
  };

  const read = (userId: string): LinearOwedRemoval | null => {
    const kept = unsaved.get(userId);
    const file = kept ? null : filePath(userId);
    if (!file) return kept ?? null;
    try {
      const owed = decode(fs.readFileSync(file, "utf8"));
      return owed?.userId === userId ? owed : null;
    } catch (error) {
      if (!isEnoentError(error)) args.onFailure("owed_removal_read", error);
      return null;
    }
  };

  return {
    read,
    save(owed: LinearOwedRemoval): void {
      unsaved.set(owed.userId, owed);
      const file = filePath(owed.userId);
      if (!file) return;
      try {
        writeFileAtomic(file, `${JSON.stringify({ v: 1, ...owed })}\n`, { mode: 0o600 });
        unsaved.delete(owed.userId);
      } catch (error) {
        args.onFailure("owed_removal_save", error);
      }
    },
    /** With `done`, only that one: another process can have saved a later one. */
    clear(userId: string, done?: LinearOwedRemoval): void {
      if (done && read(userId)?.askedAt !== done.askedAt) return;
      unsaved.delete(userId);
      const file = filePath(userId);
      if (!file) return;
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        args.onFailure("owed_removal_clear", error);
      }
    },
  };
}
