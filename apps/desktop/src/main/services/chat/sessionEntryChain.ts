/**
 * The conversation a session file resumes: the chain from its leaf back to
 * the root, root first. Claude and Pi both keep a session as a tree of entries
 * linked by parent id, where a rewind or a branch leaves other branches in
 * the file; only the leaf's chain is the conversation.
 *
 * The leaf is the last entry `isLeaf` accepts (by default, the last entry). A
 * cycle stops the walk rather than looping.
 */
export function sessionEntryChain<T>(
  entries: readonly T[],
  idOf: (entry: T) => string,
  parentOf: (entry: T) => string | null,
  isLeaf: (entry: T) => boolean = () => true,
): T[] {
  const byId = new Map(entries.map((entry) => [idOf(entry), entry]));
  let leaf: T | null = null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isLeaf(entries[index]!)) {
      leaf = entries[index]!;
      break;
    }
  }
  const chain: T[] = [];
  const seen = new Set<string>();
  for (let cursor = leaf; cursor && !seen.has(idOf(cursor)); ) {
    seen.add(idOf(cursor));
    chain.push(cursor);
    const parent = parentOf(cursor);
    cursor = parent ? byId.get(parent) ?? null : null;
  }
  return chain.reverse();
}

type JsonRecord = Record<string, unknown>;

/** How the records of a provider's session file link into a tree. */
export type SessionRecordTree = {
  /** Null for a record outside the tree; such a record is kept. */
  idOf: (record: JsonRecord) => string | null;
  parentOf: (record: JsonRecord) => string | null;
  isLeaf?: (record: JsonRecord) => boolean;
  /** Whether a record that hangs off the live chain starts a branch the session left (default: always). */
  startsBranch?: (record: JsonRecord) => boolean;
  /** Whether the file can lack the parent that a record names (default: never). */
  canLoseParent?: (record: JsonRecord) => boolean;
};

/**
 * `records` with null for each record of a branch the session left. A record
 * that hangs off the live chain but is not on it starts such a branch, and
 * what follows from it belongs to the branch too. A record whose parent is
 * unknown is kept, so a cut or damaged file shows too much rather than too
 * little.
 *
 * `records` can be one window of a longer file. `leafId` then names the live
 * record of this window, which only the newer window knows: pass its
 * `olderLeafId`. It is undefined when no newer window named one, so the last
 * leaf counts, and null when the live chain starts in a newer window.
 *
 * `olderRecords` says that the file has records before this window. When the
 * live chain goes on into them, a branch can come from there too: a record that
 * can start one and is not on the chain is then left, even with its parent
 * unknown. Only the end of a turn that the window cuts stays.
 */
export function dropLeftBranches(
  records: readonly unknown[],
  tree: SessionRecordTree,
  leafId?: string | null,
  olderRecords = false,
): { records: unknown[]; olderLeafId: string | null | undefined } {
  const entries = records.flatMap((value) => {
    const record = value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
    const id = record && tree.idOf(record);
    return record && id ? [{ record, id, parent: tree.parentOf(record) }] : [];
  });
  const chain = sessionEntryChain(
    entries,
    (entry) => entry.id,
    (entry) => entry.parent,
    leafId === undefined ? (entry) => tree.isLeaf?.(entry.record) ?? true : (entry) => entry.id === leafId,
  );
  const live = new Set(chain.map((entry) => entry.id));
  const first = chain[0];
  const olderLeafId = !first ? leafId : tree.canLoseParent?.(first.record) ? undefined : first.parent;
  const chainGoesOn = olderRecords && olderLeafId != null;
  const leftIds = new Set<string>();
  const left = new Set<unknown>();
  // Parents are written before their children, so one pass follows each branch.
  for (const { record, id, parent } of entries) {
    if (live.has(id) || !parent) continue;
    const startsBranch = (chainGoesOn || live.has(parent)) && (tree.startsBranch?.(record) ?? true);
    if (!leftIds.has(parent) && !startsBranch) continue;
    leftIds.add(id);
    left.add(record);
  }
  return {
    records: records.map((record) => (left.has(record) ? null : record)),
    olderLeafId,
  };
}
