/** File content is addressed by the SHA-256 of the bytes on the sending peer. */
export type WorkspaceEntry = {
  path: string;
  kind: "file" | "executable" | "symlink";
  size: number;
  sha256: string;
  /** Hash after Git text normalization, if the file has an applicable text policy. */
  textHash?: string;
  /** Internal relative link target. A link never grants traversal through it. */
  target?: string;
};

/** Only relative, explicitly granted paths. These grants belong to the local session. */
export type WorkspacePolicy = {
  privateFiles?: readonly string[];
  artifacts?: readonly string[];
};

export type WorkspaceChange = {
  path: string;
  /** Null requires absence. Never infer a deletion from an incomplete inventory. */
  expected: WorkspaceEntry | null;
  next: WorkspaceEntry | null;
};

/** Read the workspace at one cursor. A reset replaces the whole previous inventory. */
export type WorkspaceDelta = {
  cursor: string;
  reset: boolean;
  entries: WorkspaceEntry[];
  deleted: string[];
  /** Paths omitted from this inventory because they became ignored/excluded rather than deleted on disk. */
  excluded?: string[];
};

export const WORKSPACE_SYNC_VERSION = 1;
export const WORKSPACE_CHUNK_BYTES = 256 * 1024;

export type WorkspaceRead = (entry: WorkspaceEntry, offset: number, length: number) => Promise<Buffer>;

export type WorkspaceScanOptions = {
  /** Re-verify disk metadata instead of trusting an idle watcher (command start/exit barriers). */
  fresh?: boolean;
};

/** Both the local filesystem and the bounded relay adapter implement this interface. */
export interface WorkspacePeer {
  scan(since?: string, options?: WorkspaceScanOptions): Promise<WorkspaceDelta>;
  read: WorkspaceRead;
  /** Optional bounded read-ahead, scoped to the files selected by this reconciliation. */
  readerForChanges?(changes: readonly WorkspaceChange[]): WorkspaceRead;
  apply(changes: readonly WorkspaceChange[], read: WorkspaceRead): Promise<{ applied: string[]; stale: string[] }>;
  close(): void;
}

/** The source brain binds the id to the verified workspace before forwarding. */
export type WorkspaceBinding = {
  /** Identifies one incarnation of the copy, including across a Cloud move. */
  lineage?: string;
  id: string;
  kind: "git" | "folder";
  head?: string;
  branch?: string;
  fetchRef?: string;
  /** Resolved from lane setup history on the source brain. */
  setupKey?: string;
  policy?: WorkspacePolicy;
};

export function sameWorkspaceEntry(left: WorkspaceEntry | null, right: WorkspaceEntry | null): boolean {
  if (!left || !right) return left === right;
  return left.kind === right.kind && (left.sha256 === right.sha256
    || (left.textHash !== undefined && left.textHash === right.textHash));
}
