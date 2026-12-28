import path from "node:path";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import type { WorkspaceChange, WorkspaceEntry, WorkspacePolicy } from "../../../shared/types/workspaceSync";
import { isWorkspacePathAllowed } from "./workspaceIndex";

/** A refusal from the workspace receiver. `code` is stable for the coordinator. */
export class WorkspaceApplyError extends Error {
  readonly code: string;
  constructor(code: string, message: string, cause?: unknown) {
    super(message);
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
    this.name = "WorkspaceApplyError";
    this.code = code;
  }
}

export const WORKSPACE_MAX_PATH_LENGTH = 4096;
export const WORKSPACE_MAX_CHANGES = 100_000;
export const WORKSPACE_SHA256 = /^[0-9a-f]{64}$/i;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const PROTECTED_METADATA_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  ...ADE_DIR_NAMES.map((name) => name.toLowerCase()),
]);

export type ValidatedEntry = {
  path: string;
  kind: "file" | "executable" | "symlink";
  size: number;
  sha256: string;
  textHash?: string;
  target?: string;
};

export type PreparedChange = {
  index: number;
  path: string;
  segments: string[];
  collisionKey: string;
  expected: ValidatedEntry | null;
  next: ValidatedEntry | null;
  /** The wire entry passed to read() so a caller can key its own index by object identity. */
  rawNext: WorkspaceEntry | null;
};

export function invalidPath(message: string): WorkspaceApplyError {
  return new WorkspaceApplyError("invalid_path", message);
}

export function invalidChange(message: string): WorkspaceApplyError {
  return new WorkspaceApplyError("invalid_change", message);
}

/**
 * Whether a path on this host is compared without case (or normalization)
 * distinctions by the OS path lookup. Linux is normally case-sensitive;
 * macOS and Windows are normally case-insensitive.
 */
export function hostFoldsCase(): boolean {
  return process.platform === "win32" || process.platform === "darwin";
}

/** Key for collision checks, independent of the host's filesystem. */
export function workspaceCollisionKey(segments: readonly string[]): string {
  return segments.map((segment) => segment.normalize("NFC").toLowerCase()).join("/");
}

function validatePathSegment(segment: string, relativeShown: string): void {
  if (!segment || segment === "." || segment === "..") {
    throw invalidPath(`${relativeShown} is not a relative workspace path.`);
  }
  if (segment.includes(":") || /[<>"|?*]/.test(segment)) {
    throw invalidPath(`${relativeShown} contains a character that cannot be synced across systems.`);
  }
  if (/[. ]$/.test(segment)) {
    throw invalidPath(`${relativeShown} has a name ending in a dot or a space.`);
  }
  if (WINDOWS_RESERVED_NAME.test(segment)) {
    throw invalidPath(`${relativeShown} uses a name Windows keeps for a device.`);
  }
}

/**
 * Parse and validate a slash-separated workspace path. Refuses absolute
 * paths, drive or UNC roots, backslashes, metadata directories, traversal
 * segments, trailing dots/spaces and Windows device names on every OS so a
 * path names the same workspace file wherever it is applied.
 */
export function parseWorkspacePath(raw: unknown): string[] {
  if (typeof raw !== "string") throw invalidPath("A workspace path must be a string.");
  if (!raw || raw.length > WORKSPACE_MAX_PATH_LENGTH) {
    throw invalidPath("A workspace path is empty or too long.");
  }
  if (raw.includes("\0") || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw invalidPath(`${raw} contains a control character.`);
  }
  if (raw.includes("\\")) {
    throw invalidPath(`${raw} must be a slash-separated relative workspace path.`);
  }
  if (raw.startsWith("/") || raw.endsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw invalidPath(`${raw} is not a relative workspace path.`);
  }
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw invalidPath(`${raw} leaves or is not inside the workspace.`);
  }
  for (const segment of segments) validatePathSegment(segment, raw);
  if (segments.some((segment) => PROTECTED_METADATA_SEGMENTS.has(segment.toLowerCase()))) {
    throw invalidPath(`${raw} reaches workspace metadata.`);
  }
  return segments;
}

/**
 * An internal link target must stay inside the workspace after resolving
 * `..` against the link's own folder. Links are stored, never followed by
 * the receiver.
 */
function validateSymlinkTarget(linkSegments: readonly string[], target: unknown): string {
  if (typeof target !== "string" || !target || target.length > WORKSPACE_MAX_PATH_LENGTH) {
    throw invalidChange("A symlink entry needs a relative internal target.");
  }
  if (target.includes("\0") || /[\u0000-\u001f\u007f]/.test(target)) {
    throw invalidChange("A symlink target contains a control character.");
  }
  if (target.includes("\\")) throw invalidChange("A symlink target must be slash-separated.");
  if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) {
    throw invalidChange("A symlink target must be relative.");
  }
  const rawSegments = target.split("/");
  if (rawSegments.some((segment) => segment === "")) {
    throw invalidChange("A symlink target has an empty segment.");
  }
  const stack = linkSegments.slice(0, -1);
  for (const segment of rawSegments) {
    if (segment === ".") continue;
    if (segment === "..") {
      if (!stack.length) throw invalidChange("A symlink target escapes the workspace.");
      stack.pop();
      continue;
    }
    validatePathSegment(segment, target);
    stack.push(segment);
  }
  if (!stack.length) throw invalidChange("A symlink target must not resolve to the workspace root.");
  if (stack.some((segment) => PROTECTED_METADATA_SEGMENTS.has(segment.toLowerCase()))) {
    throw invalidChange("A symlink target reaches workspace metadata.");
  }
  return target;
}

export function validateWorkspaceEntry(
  entry: unknown,
  expectedPath: string,
  segments: readonly string[],
): ValidatedEntry | null {
  if (entry === null) return null;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw invalidChange(`The change for ${expectedPath} has an invalid entry.`);
  }
  const raw = entry as Partial<WorkspaceEntry> & Record<string, unknown>;
  if (raw.path !== expectedPath) {
    throw invalidChange(`The change for ${expectedPath} carries an entry for another path.`);
  }
  if (raw.kind !== "file" && raw.kind !== "executable" && raw.kind !== "symlink") {
    throw invalidChange(`${expectedPath} has an unsupported entry kind.`);
  }
  if (typeof raw.size !== "number" || !Number.isSafeInteger(raw.size) || raw.size < 0) {
    throw invalidChange(`${expectedPath} has an invalid size.`);
  }
  if (typeof raw.sha256 !== "string" || !WORKSPACE_SHA256.test(raw.sha256)) {
    throw invalidChange(`${expectedPath} has an invalid sha256.`);
  }
  let textHash: string | undefined;
  if (raw.textHash !== undefined) {
    if (typeof raw.textHash !== "string" || !WORKSPACE_SHA256.test(raw.textHash)) {
      throw invalidChange(`${expectedPath} has an invalid textHash.`);
    }
    textHash = raw.textHash.toLowerCase();
  }
  let target: string | undefined;
  if (raw.kind === "symlink") {
    target = validateSymlinkTarget(segments, raw.target);
  }
  return {
    path: expectedPath,
    kind: raw.kind,
    size: raw.size,
    sha256: raw.sha256.toLowerCase(),
    ...(textHash !== undefined ? { textHash } : {}),
    ...(target !== undefined ? { target } : {}),
  };
}

function assertPathAllowed(relative: string, policy: WorkspacePolicy | undefined): void {
  if (!isWorkspacePathAllowed(relative, policy)) {
    throw invalidPath(`${relative} is not allowed by the workspace sync policy.`);
  }
}

/** Prefix of a state directory if it lives inside the workspace, as path segments. */
export function stateDirRelativeSegments(rootReal: string, stateReal: string): string[] | null {
  const relative = path.relative(rootReal, stateReal);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const segments = relative.split(path.sep).filter(Boolean);
  return segments.length ? segments : null;
}

function isPrefixSegments(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i]!.normalize("NFC").toLowerCase() !== full[i]!.normalize("NFC").toLowerCase()) return false;
  }
  return true;
}

/**
 * Validate the entire batch before any filesystem mutation:
 * structural path/entry shape, policy inclusion, metadata/state-directory
 * reach, duplicate and case/Unicode-equivalent collisions, and conflicting
 * file/directory prefixes. A delete+write pair that differs only by case or
 * Unicode normalization is the supported cross-platform case-only rename.
 */
export function prepareWorkspaceChanges(
  changes: readonly WorkspaceChange[],
  policy: WorkspacePolicy | undefined,
  rootReal: string,
  stateReal: string,
): PreparedChange[] {
  if (!Array.isArray(changes)) throw invalidChange("Workspace changes must be an array.");
  if (changes.length > WORKSPACE_MAX_CHANGES) {
    throw invalidChange(`A sync batch may carry at most ${WORKSPACE_MAX_CHANGES} changes.`);
  }
  const stateSegments = stateDirRelativeSegments(rootReal, stateReal);
  const prepared: PreparedChange[] = [];
  const byExactPath = new Map<string, PreparedChange>();
  const byCollisionKey = new Map<string, PreparedChange[]>();

  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    if (!change || typeof change !== "object" || Array.isArray(change)) {
      throw invalidChange(`Change ${index} is not an object.`);
    }
    const segments = parseWorkspacePath(change.path);
    const relative = change.path;
    assertPathAllowed(relative, policy);
    if (stateSegments && (isPrefixSegments(stateSegments, segments) || isPrefixSegments(segments, stateSegments))) {
      throw invalidPath(`${relative} overlaps the receiver's state directory.`);
    }
    if (byExactPath.has(relative)) throw invalidChange(`The batch lists ${relative} more than once.`);
    const fields = change as { expected?: unknown; next?: unknown };
    if (fields.expected === undefined || fields.next === undefined) {
      throw invalidChange(`The change for ${relative} must state both expected and next.`);
    }
    const expected = validateWorkspaceEntry(change.expected, relative, segments);
    const next = validateWorkspaceEntry(change.next, relative, segments);
    if (next && next.kind === "symlink" && next.target === undefined) {
      throw invalidChange(`${relative} is a symlink without a target.`);
    }
    const entry: PreparedChange = {
      index,
      path: relative,
      segments,
      collisionKey: workspaceCollisionKey(segments),
      expected,
      next,
      rawNext: change.next,
    };
    prepared.push(entry);
    byExactPath.set(relative, entry);
    const group = byCollisionKey.get(entry.collisionKey);
    if (group) group.push(entry);
    else byCollisionKey.set(entry.collisionKey, [entry]);
  }

  for (const group of byCollisionKey.values()) {
    if (group.length === 1) continue;
    if (group.length !== 2) {
      throw invalidChange(`The batch has colliding paths: ${group.map((item) => item.path).join(", ")}.`);
    }
    const [a, b] = group as [PreparedChange, PreparedChange];
    const deleteAndWrite = (a.next === null && b.next !== null) || (b.next === null && a.next !== null);
    if (!deleteAndWrite) {
      throw invalidChange(`The batch writes colliding paths: ${a.path}, ${b.path}.`);
    }
  }

  for (const entry of prepared) {
    for (let length = 1; length < entry.segments.length; length += 1) {
      const prefixKey = workspaceCollisionKey(entry.segments.slice(0, length));
      const ancestors = byCollisionKey.get(prefixKey);
      const ancestor = ancestors?.find((candidate) => candidate.next !== null);
      if (ancestor && entry.next !== null) {
        throw invalidChange(`${entry.path} conflicts with the file ${ancestor.path} at a parent path.`);
      }
    }
  }

  return prepared;
}
