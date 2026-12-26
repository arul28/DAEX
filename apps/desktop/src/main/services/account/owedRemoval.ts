import { createHash } from "node:crypto";
import { isAccountVaultItemUploaded } from "../../../shared/types/accountVault";
import { createLinearHomeFile, type LinearHomeFileFailure } from "../cto/linearHomeFile";
import type { AccountVaultBridge } from "./accountVaultBridge";
import { readAccountVaultItem } from "./accountVaultRead";

/** A disconnect of a project's Linear or Jira that the account has not taken at every address yet. It never holds the connection itself. */
export type OwedRemoval = {
  /** The account that the person disconnected. No other account's copy may go. */
  userId: string;
  /** The repository's proved addresses at the disconnect. Empty when the project folder was away and nobody knew them. */
  scopes: readonly string[];
  /** An item that was saved later than this is a new connection, and stays. */
  askedAt: number;
  /** When the person connected here again, for the same account: that connection replaces the old one. */
  connectedAt?: number;
};

function decode({ userId, scopes, askedAt, connectedAt }: Record<string, unknown>): OwedRemoval | null {
  if (typeof userId !== "string" || !userId || typeof askedAt !== "number" || !Array.isArray(scopes)) return null;
  return {
    userId,
    askedAt,
    scopes: scopes.filter((scope): scope is string => typeof scope === "string"),
    ...(typeof connectedAt === "number" ? { connectedAt } : {}),
  };
}

/**
 * One small file for each account in the project's folder in DAEX's own home,
 * so it survives a restart and the disconnect of one account never replaces
 * that of another.
 */
export function createOwedRemoval({ service, ...args }: { service: "linear" | "jira"; projectRoot: string; onFailure: LinearHomeFileFailure }) {
  const files = new Map<string, ReturnType<typeof createLinearHomeFile<OwedRemoval>>>();
  const fileOf = (userId: string) => {
    let file = files.get(userId);
    if (!file) {
      const name = `${service}-owed-removal.${createHash("sha256").update(userId).digest("hex").slice(0, 16)}.json`;
      file = createLinearHomeFile({ ...args, name, decode });
      files.set(userId, file);
    }
    return file;
  };
  const read = (userId: string): OwedRemoval | null => {
    const owed = fileOf(userId).read();
    return owed?.userId === userId ? owed : null;
  };

  return {
    read,
    save: (owed: OwedRemoval): void => fileOf(owed.userId).save(owed),
    /** Only that one: another process can have saved a later one. */
    clear(done: OwedRemoval): void {
      if (read(done.userId)?.askedAt === done.askedAt) fileOf(done.userId).clear();
    },
  };
}

/**
 * What the account still has of an owed removal: the revision for each
 * address, or that a later connection replaced it. Null when the account
 * can't say. `othersAt`: when the newest one that is not `isOwn` was saved.
 * `isWaiting`: a removal of this computer still waits for its upload.
 */
export async function readOwedRemoval<T>(
  vault: AccountVaultBridge,
  owed: OwedRemoval,
  item: {
    kind: string;
    key: string;
    decode: (raw: string | null) => T | null;
    /** The repository's addresses now. */
    current: readonly string[];
    isOwn: (value: T) => boolean;
    logFailure: (operation: string, detail: unknown) => void;
  },
): Promise<{ revisions: Map<string, string | undefined>; isReplaced: boolean; isWaiting: boolean; othersAt: number } | null> {
  const revisions = new Map<string, string | undefined>();
  let isReplaced = false;
  let isWaiting = false;
  let othersAt = 0;
  // The folder can have another repository now, and nobody disconnected that one.
  const isSameRepository = owed.scopes.length === 0 || item.current.some((address) => owed.scopes.includes(address));
  // Every address, not only that of the newest copy: a computer can read just one of them.
  for (const address of new Set([...owed.scopes, ...(isSameRepository ? item.current : [])])) {
    const read = await readAccountVaultItem(vault, { scope: address, kind: item.kind, key: item.key }, item.decode, item.logFailure);
    if (!read) return null;
    if (read.item?.deleted === true && !isAccountVaultItemUploaded(read.item)) isWaiting = true;
    if (!read.item || read.item.deleted === true) continue;
    const updatedAt = Date.parse(read.item.updatedAt);
    if (!read.value || !item.isOwn(read.value)) othersAt = Math.max(othersAt, updatedAt);
    if (updatedAt > owed.askedAt) isReplaced = true;
    else revisions.set(address, read.item.revision);
  }
  return { revisions, isReplaced, isWaiting, othersAt };
}
