// ---------------------------------------------------------------------------
// Files workspace types
// ---------------------------------------------------------------------------

export type FilesWorkspace = {
  id: string;
  kind: "primary" | "worktree" | "attached" | "external";
  laneId: string | null;
  name: string;
  /** Stored branch ref for this lane workspace (e.g. refs/heads/foo). */
  branchRef?: string;
  rootPath: string;
  isReadOnlyByDefault: boolean;
  mobileReadOnly?: boolean;
};

export const EXTERNAL_FILES_WORKSPACE_ID_PREFIX = "external-local:";

export type FilesListWorkspacesArgs = {
  includeArchived?: boolean;
};

export type FileTreeChangeStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored"
  | "unknown"
  // Legacy short codes are accepted while older callers/tests migrate.
  | "M"
  | "A"
  | "D"
  | null;

export type FileTreeNode = {
  name: string;
  path: string; // relative to workspace root
  type: "file" | "directory";
  hasChildren?: boolean;
  children?: FileTreeNode[];
  changeStatus?: FileTreeChangeStatus;
  size?: number;
  // Set on a directory node when its children list was truncated at MAX_TREE_CHILDREN_PER_DIRECTORY.
  childrenTruncated?: boolean;
  // Offset to request the next page of children via listTreeChildren, or null/undefined
  // when all children are loaded. Replaces the old silent truncation behaviour.
  loadMoreOffset?: number | null;
};

export type FilesListTreeArgs = {
  workspaceId: string;
  parentPath?: string;
  depth?: number;
  includeIgnored?: boolean;
  /** Prefer cached/background Git decorations unless the caller explicitly needs fresh status. */
  forceFreshStatus?: boolean;
};

export type FilesRefreshGitDecorationsArgs = {
  workspaceId: string;
  /** Block on a fresh `git status` instead of returning the cached snapshot. */
  forceFresh?: boolean;
};

export type FilesListTreeChildrenArgs = {
  workspaceId: string;
  parentPath: string;
  /** Page offset into the directory's sorted, filtered children. Defaults to 0. */
  offset?: number;
  /** Page size, clamped to [1, 2000]. Defaults to 500. */
  limit?: number;
  includeIgnored?: boolean;
};

export type FilesListTreeChildrenResult = {
  parentPath: string;
  children: FileTreeNode[];
  offset: number;
  limit: number;
  /** Total visible children in the directory after filtering. */
  total: number;
  /** Offset for the next page, or null when this page is the last. */
  nextOffset: number | null;
};

export type FileTreeStatusEntry = {
  path: string;
  changeStatus: FileTreeChangeStatus;
};

/**
 * Resolved Git decorations for a workspace, sent independently of the tree
 * structure so `listTree` never blocks on `git status`. `directories` already
 * includes every ancestor of a changed file, so callers can apply it flat
 * without recomputing roll-ups.
 */
export type FilesGitStatusEvent = {
  workspaceId: string;
  files: FileTreeStatusEntry[];
  directories: FileTreeStatusEntry[];
  /**
   * Set when a dirty tree was large enough that the entry lists were capped
   * (shallowest paths kept). Deep files then render undecorated instead of the
   * response growing past the sync transport's byte budget.
   */
  truncated?: boolean;
};

export type FilePreviewKind = "text" | "image" | "binary";

/**
 * How `FileContent.content` was decoded when the file is not UTF-8: UTF-16 by
 * its byte-order mark, legacy single-byte text as Windows-1252, or mostly-UTF-8
 * bytes with a few damaged ones. Writing such content back as UTF-8 would
 * change bytes nobody edited, so editors keep it read-only.
 */
export type FileTextDecoding = "utf-16le" | "utf-16be" | "windows-1252" | "utf-8-lossy";

export type FileContent = {
  content: string;
  encoding: "utf-8" | "base64";
  size: number;
  languageId: string;
  isBinary: boolean;
  previewKind?: FilePreviewKind;
  mimeType?: string | null;
  dataUrl?: string;
  contentOmitted?: boolean;
  omittedReason?: "too_large" | "unsupported_binary";
  // Streaming fields: when a text file exceeds the inline editor limit, `content`
  // holds the first chunk, `isPartial` is true, and the rest is fetched via
  // readFileRange starting at `nextOffset`. `totalSize` is the file's full byte size.
  totalSize?: number;
  isPartial?: boolean;
  rangeStart?: number;
  rangeEnd?: number;
  nextOffset?: number | null;
  /** Set when the file is not UTF-8 text; see `FileTextDecoding`. */
  textDecoding?: FileTextDecoding;
  /**
   * When the file was last written (ms since epoch), so a re-read can tell an
   * unchanged file from one rewritten at the same size even when `content`
   * does not hold the whole file.
   */
  modifiedAtMs?: number;
  /**
   * Answers `compressPngForInline`. Set: `content` is a JPEG copy of this PNG,
   * at its pixel size, and `size` is still the file's own. Null: a copy would
   * not help, so `content` is the file.
   */
  jpegCopyOf?: { mimeType: string; width: number; height: number } | null;
};

export type FilesReadFileRangeArgs = {
  workspaceId: string;
  path: string;
  /**
   * Refuse a file git ignores, a file under `.ade/`, or a link to one. The
   * lane-sharing host sets it for every guest read.
   */
  refuseIgnored?: boolean;
  /** Byte offset to start reading from. */
  offset: number;
  /** Bytes to read, clamped to [1, 512KB]. Defaults to 256KB. */
  length?: number;
  /** Return exact raw bytes as base64 even for text extensions (lossless transfers). */
  raw?: boolean;
};

export type FilesReadFileRangeResult = {
  path: string;
  encoding: "utf-8" | "base64";
  /** UTF-8 text slice (encoding "utf-8") or base64 bytes (encoding "base64"). */
  content: string;
  rangeStart: number;
  /** Exclusive end byte offset actually returned (may trim a partial UTF-8 char). */
  rangeEnd: number;
  totalSize: number;
  /** Next byte offset to request, or null at EOF. */
  nextOffset: number | null;
  eof: boolean;
};

export type FilesGitBlameArgs = {
  workspaceId: string;
  path: string;
  /** Optional 1-based inclusive line range; omitted = whole file. */
  startLine?: number;
  endLine?: number;
};

export type FilesGitBlameLine = {
  line: number;
  sha: string;
  author: string;
  /** Commit time as epoch seconds. */
  authorTime: number;
  summary: string;
};

export type FilesGitBlameResult = {
  path: string;
  lines: FilesGitBlameLine[];
};

export type FilesReadFileArgs = {
  /** Supersede an interrupted save before inspecting its outcome. */
  editorSave?: EditorSaveOrder;
  workspaceId: string;
  path: string; // relative to workspace root
  /**
   * Refuse a file git ignores, a file under `.ade/`, or a link to one. The
   * lane-sharing host sets it for every guest read.
   */
  refuseIgnored?: boolean;
  /**
   * Send a picture inline up to this many bytes instead of the editor's 1 MB
   * (DAEX MCP's `files_read` asks for 2.5 MB). Capped at 2.5 MB
   * (`MAX_INLINE_PICTURE_BYTES`); a lane-sharing guest's read keeps 1 MB.
   */
  maxImageBytes?: number;
  /**
   * Send a PNG of 200 KB to 16 MB as a JPEG copy at its own pixel size when
   * that is clearly smaller, or the only way under `maxImageBytes`. Off for a
   * lane-sharing guest's read.
   */
  compressPngForInline?: boolean;
};

export type FilesOpenExternalPathArgs = {
  /** Absolute local path from Finder, Electron open-file, or OS drag/drop. */
  path: string;
};

export type FilesOpenExternalPathResult = {
  workspace: FilesWorkspace;
  /** Relative file path to open, or null when the external path is a directory. */
  openPath: string | null;
  pathType: "file" | "directory";
};

export type FilesBeginLocalSaveArgs = {
  defaultFileName: string;
  title?: string;
  /**
   * Copy the file instead of saving it: no dialog opens, the bytes go to a
   * private temporary file, and finishing puts that file on this computer's
   * clipboard. Finishing rejects when it could not, or when a newer copy
   * already did.
   */
  clipboard?: boolean;
};

export type FilesBeginLocalSaveResult =
  | { canceled: true }
  | { canceled: false; saveId: string; filePath: string };

export type FilesWriteLocalSaveChunkArgs = {
  saveId: string;
  /** Base64-encoded bytes to append to the staged local save. */
  chunkBase64: string;
};

export type FilesFinishLocalSaveArgs = {
  saveId: string;
  /** A copy can start before its name is known. Ignored for a native Save As. */
  clipboardFileName?: string;
};

export type FilesFinishLocalSaveResult = {
  path: string;
  bytesWritten: number;
};

export type FilesAbortLocalSaveArgs = {
  saveId: string;
};

export type FilesRevealLocalPathArgs = {
  path: string;
};

export type EditorSaveOrder = { id: string; sequence: number };

export type FilesWriteTextArgs = {
  /** Same id across one interrupted save and its retries. */
  editorSave?: EditorSaveOrder;
  workspaceId: string;
  path: string; // relative to workspace root
} & ({
  text: string;
  retry?: never;
  /** `base64`: `text` holds the file's bytes. Default utf8. */
  encoding?: "utf8" | "base64";
  /** Write this chunk at this byte. It must equal the file's current size, so a chunk sent twice can't corrupt it. Default 0: replace the file. */
  offset?: number;
} | {
  /** A reconnect must fail closed on an older host. No top-level text for
   * it to accidentally interpret as an unconditional save. */
  retry: { expectedText: string; text: string };
  text?: never;
  offset?: never;
  encoding?: never;
});

export type FilesWriteReceipt = { path: string; bytes: number; sha256: string };

export type FilesCreateFileArgs = {
  workspaceId: string;
  path: string; // relative path
  content?: string;
};

export type FilesCreateDirectoryArgs = {
  workspaceId: string;
  path: string; // relative path
};

export type FilesRenameArgs = {
  workspaceId: string;
  oldPath: string;
  newPath: string;
};

export type FilesDeleteArgs = {
  workspaceId: string;
  path: string;
};

export type FilesWatchArgs = {
  workspaceId: string;
  includeIgnored?: boolean;
};

export type FileChangeEvent = {
  workspaceId: string;
  type: "created" | "modified" | "deleted" | "renamed";
  path: string;
  oldPath?: string;
  ts: string;
  /**
   * Set when this client caused the change. The web adapter tags its own
   * writes so the Files workbench can skip reloading bytes it just sent — the
   * relay transport has no host-side watcher, so an untagged `modified` event
   * is a genuine remote change.
   */
  origin?: "self";
};

export type FilesQuickOpenArgs = {
  workspaceId: string;
  query: string;
  limit?: number;
  includeIgnored?: boolean;
  /** Re-walk the workspace first: one click on a name the index did not know. */
  refreshIndex?: boolean;
  /** Allow the composer-only path-prefix match for trailing prose. */
  allowComposerPrefixFallback?: boolean;
  /**
   * Include directories in the results. Off by default because most callers
   * open what they receive: the Files panel renders every hit under a "Files"
   * header and hands it to the editor, and ⌘K mints a file deeplink for it.
   * Only the composer's `@` menu wants folders, and it inserts a pointer chip
   * rather than opening anything.
   */
  includeDirectories?: boolean;
  /** Lane-sharing guest read: drop `.ade/` and any file git ignores (fail closed). */
  refuseIgnored?: boolean;
};

export type FilesQuickOpenItem = {
  path: string;
  score: number;
  /**
   * True for a directory. The index used to hold files only, so a composer
   * `@` menu could never offer a folder even though "work on @src/main" is a
   * perfectly ordinary instruction. Optional so older payloads still parse as
   * files.
   */
  isDirectory?: boolean;
};

export type FilesSearchTextArgs = {
  workspaceId: string;
  query: string;
  limit?: number;
  includeIgnored?: boolean;
  /** Lane-sharing guest read: drop `.ade/` and any file git ignores (fail closed). */
  refuseIgnored?: boolean;
};

export type FilesSearchTextMatch = {
  path: string;
  line: number;
  column: number;
  preview: string;
};
