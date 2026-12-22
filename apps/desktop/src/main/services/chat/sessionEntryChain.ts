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

/**
 * The entries of branches the session left. An entry that hangs off the live
 * chain but is not on it starts such a branch (when `startsBranch` accepts
 * it), and what follows from it belongs to the branch too. An entry whose
 * parent is unknown is kept, so a cut or damaged file shows too much rather
 * than too little.
 */
export function leftBranchEntries<T>(
  entries: readonly T[],
  idOf: (entry: T) => string,
  parentOf: (entry: T) => string | null,
  options: { isLeaf?: (entry: T) => boolean; startsBranch?: (entry: T) => boolean } = {},
): Set<T> {
  const live = new Set(sessionEntryChain(entries, idOf, parentOf, options.isLeaf).map(idOf));
  const leftIds = new Set<string>();
  const left = new Set<T>();
  // Parents are written before their children, so one pass follows each branch.
  for (const entry of entries) {
    const id = idOf(entry);
    const parent = parentOf(entry);
    if (live.has(id) || !parent) continue;
    if (!leftIds.has(parent) && !(live.has(parent) && (options.startsBranch?.(entry) ?? true))) continue;
    leftIds.add(id);
    left.add(entry);
  }
  return left;
}
