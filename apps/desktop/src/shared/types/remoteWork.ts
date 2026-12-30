/**
 * A work copy stands in for a lane where a service keys its state by lane,
 * as the Apple device registry does: `remote-work-<12 hex>`, the same hash as
 * the copy's folder. No real lane id has this prefix (they are UUIDs).
 */
export const REMOTE_WORK_LANE_PREFIX = "remote-work-";

export function isRemoteWorkLaneId(laneId: string | null | undefined): boolean {
  return typeof laneId === "string" && laneId.startsWith(REMOTE_WORK_LANE_PREFIX);
}

/**
 * Shared combined raw cap for one remote work sync (unpushed git bundle +
 * uncommitted patch). Safely under the 25 MiB sync envelope and 64 MiB RPC
 * buffer after base64 overhead (~21.3 MiB). Bigger changes go through git.
 */
export const REMOTE_WORK_MAX_SYNC_BYTES = 16 * 1024 * 1024;

/** Largest uncommitted patch a chat sends with a command on another machine. Bigger changes go through git. */
export const REMOTE_WORK_MAX_PATCH_BYTES = REMOTE_WORK_MAX_SYNC_BYTES;

/** Maximum prerequisite commits accepted in one remote-work git bundle header. */
export const REMOTE_WORK_MAX_BUNDLE_PREREQUISITES = 200;

/** Strict base64 character check (no whitespace) run before decoding remote-work payloads. */
export const REMOTE_WORK_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Exact decoded byte length of a strict base64 string, computed without
 * allocating a Buffer. Returns null if the string is not valid base64.
 */
export function decodedBase64ByteLength(encoded: string): number | null {
  if (encoded.length === 0) return 0;
  if (encoded.length % 4 !== 0 || !REMOTE_WORK_BASE64_PATTERN.test(encoded)) return null;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return (encoded.length / 4) * 3 - padding;
}

/** The largest file `ade files push|pull --machine` moves either way. A bigger one belongs in git, or a release asset. */
export const REMOTE_WORK_FILE_MAX_BYTES = 256 * 1024 * 1024;
/**
 * One file chunk, before base64. A reply is capped at 12 MiB
 * (SYNC_REMOTE_COMMAND_RESULT_MAX_BYTES) and a request carries a work copy's
 * 16 MiB patch already, so 4 MiB (5.4 MiB as base64) fits both ways.
 */
export const REMOTE_WORK_FILE_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * The steps of the `work_copy_file` tool: a push is begin, chunks, commit (or abort); a pull is stat, then chunks.
 * A person's own folder (no git) is synced with `folder_state` (what the copy there holds), a push of the
 * changed files' archive (`push_begin` with `folder`, and `folder` on every later push step), then
 * `folder_apply`; `folder_installed` records the package lists an install there used.
 */
export const REMOTE_WORK_FILE_OPS = [
  "workspace", "folder_workspace",
  "push_begin", "push_chunk", "push_commit", "push_abort", "pull_stat", "pull_chunk", "folder_state", "folder_apply", "folder_installed",
] as const;
export type RemoteWorkFileOp = (typeof REMOTE_WORK_FILE_OPS)[number];

export function isRemoteWorkFileOp(value: unknown): value is RemoteWorkFileOp {
  return typeof value === "string" && (REMOTE_WORK_FILE_OPS as readonly string[]).includes(value);
}

/** Why a file is refused for being too big; the same words on both machines. */
export function remoteWorkFileTooLargeMessage(bytes: number, name = "The file"): string {
  return `${name} is ${bytes} bytes, over the ${REMOTE_WORK_FILE_MAX_BYTES / (1024 * 1024)} MiB limit for ade files push and pull. `
    + "Commit it (or put it where both machines can download it) instead.";
}

/**
 * `remote_work.list` answers for the whole machine: every project's copies.
 *
 * A work copy on this machine for a chat on another machine
 * (`ade shell start --machine`), as Settings › Machines lists it.
 */
export type RemoteWorkCopyListing = {
  /** Foreign owner id (`remote:<device>:<chat>`); pass it to `remote_work.delete`. */
  owner: string;
  /** The chat's id on its own machine, when the owner is a chat. */
  chatSessionId: string | null;
  /** The project here that holds the copy; pin delete to it. */
  projectId: string;
  projectRoot: string;
  /** The machine the chat runs on. */
  machineName: string | null;
  branch: string | null;
  head: string;
  path: string;
  createdAt: string;
  lastUsedAt: string;
  /** A command runs in the copy, or one is starting; delete is refused until it ends. */
  running: boolean;
  /** Bytes on disk with installed deps and build output; null when too large to count quickly. */
  sizeBytes: number | null;
  /**
   * This machine's `remote_work.delete` honours `keepUnsynced` (keeps a copy
   * holding work nobody pushed). Absent from an older ADE, which would delete
   * it anyway, so the tools pane's Clean up leaves such a machine alone.
   */
  keepsUnsynced?: boolean;
};

/**
 * A commit and the state of the files on it: the copy's (`workCopy.copyHead`
 * on a `--code as-is` answer) or the caller's own checkout. `uncommitted`:
 * tracked or untracked (not ignored) files differ from the commit, or null
 * when git could not say.
 */
export type RemoteWorkCopyHead = { head: string; subject: string | null; uncommitted: boolean | null };

/** The git arguments whose output {@link parseRemoteWorkHead} reads: the commit and its subject. */
export const REMOTE_WORK_HEAD_GIT_ARGS = ["log", "-1", "--no-color", "--format=%H%n%s", "HEAD"] as const;
/** The git arguments whose output says whether files differ from the commit (empty: they don't). */
export const REMOTE_WORK_STATUS_GIT_ARGS = ["status", "--porcelain"] as const;

/** The commit and subject from {@link REMOTE_WORK_HEAD_GIT_ARGS}'s output, or null when it names no commit. */
export function parseRemoteWorkHead(stdout: string): { head: string; subject: string | null } | null {
  const [sha = "", subject = ""] = stdout.split("\n");
  const head = sha.trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(head) ? { head, subject: subject.trim() || null } : null;
}
