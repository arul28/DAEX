/**
 * Two-way sync for a person's named app folder (Expo/Apple folder flows).
 *
 * This is the target-side handler for `work_copy_file` op `folder_state`
 * (with `workspaceSync: 1`) and `folder_workspace`. It uses the existing
 * managed folder copies under `<DAEX home>/remote-work/folders`, never a path
 * named by the peer. Each copy gets a stable random token; two-way workspace
 * state (relay staging, index, base) lives beside its files under `workspace/`,
 * so removing the copy also drops its identity.
 *
 * Folder copies here keep the original folder-flow exclusions: no secrets,
 * dependency/build folders, nested repositories or links travel.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  WorkspaceChange,
  WorkspaceDelta,
  WorkspaceEntry,
  WorkspacePeer,
} from "../../../shared/types/workspaceSync";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { defaultAdeHome } from "./remoteWorkCopyService";
import {
  findRemoteFolderCopy,
  isRemoteFolderId,
  openRemoteFolderCopy,
  remoteFolderKey,
  remoteFolderWorkspaceDir,
  RemoteFolderError,
  withRemoteFolderCopyLock,
  type RemoteFolderCopy,
} from "./remoteWorkFolders";
import { isWorkspacePathAllowed } from "./workspaceIndex";
import { createWorkspaceRelayHost } from "./workspaceRelay";
import { createLocalWorkspacePeer } from "./workspaceSession";

const PEER_DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const COPY_TOKEN = /^[0-9a-f]{64}$/;
const TOKEN_FILE = "token";
const DEFAULT_IDLE_MS = 5 * 60_000;

export type FolderWorkspaceOpen = {
  workspaceSync: 1;
  kind: "folder";
  fresh: boolean;
  token: string;
  /** Alias of `token`, naming the destination copy's stable identity. */
  copyToken: string;
  laneId: string;
  path: string;
  installedDeps: string | null;
  hasFiles: boolean;
};

export type FolderWorkspaceHandlerInput = {
  peerDeviceId: string;
  folderId: unknown;
  sourceName?: unknown;
  machineName?: string | null;
  request: unknown;
  /** Override for tests or an explicit host home; defaults to defaultAdeHome(). */
  adeHome?: string;
  idleMs?: number;
};

type PoolEntry = {
  key: string;
  token: string;
  root: string;
  peer: WorkspacePeer;
  host: ReturnType<typeof createWorkspaceRelayHost>;
  active: number;
  timer: NodeJS.Timeout | null;
  lastUsed: number;
};

const pools = new Map<string, PoolEntry>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `relative` (a slash path in `root`) sits inside a folder of `root` holding its own `.git`. */
function insideNestedRepository(root: string, relative: string, cache?: Map<string, boolean>): boolean {
  const parts = relative.split("/").slice(0, -1);
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    let nested = cache?.get(prefix);
    if (nested === undefined) {
      nested = fs.existsSync(path.join(root, ...prefix.split("/"), ".git"));
      cache?.set(prefix, nested);
    }
    if (nested) return true;
  }
  return false;
}

function allowedFolderPath(root: string | null, relative: unknown, cache?: Map<string, boolean>): relative is string {
  if (typeof relative !== "string" || !isWorkspacePathAllowed(relative)) return false;
  if (root && insideNestedRepository(root, relative, cache)) return false;
  return true;
}

function filterDelta(delta: WorkspaceDelta, root: string | null): WorkspaceDelta {
  const cache = new Map<string, boolean>();
  const entries = delta.entries.filter(
    (entry: WorkspaceEntry) =>
      Boolean(entry)
      && typeof entry.path === "string"
      && entry.kind !== "symlink"
      && allowedFolderPath(root, entry.path, cache),
  );
  const deleted = delta.deleted.filter((name) => allowedFolderPath(root, name, cache));
  return { cursor: delta.cursor, reset: delta.reset, entries, deleted };
}

function guardChanges(changes: readonly WorkspaceChange[], root: string | null): void {
  const cache = new Map<string, boolean>();
  for (const change of changes) {
    if (!isRecord(change) || typeof change.path !== "string") {
      throw new RemoteFolderError("invalid_path", "A folder workspace change has no valid path.");
    }
    if (!allowedFolderPath(root, change.path, cache)) {
      throw new RemoteFolderError("invalid_path", `${change.path} is outside the folder workspace sync policy.`);
    }
    const expected = change.expected as WorkspaceEntry | null;
    const next = change.next as WorkspaceEntry | null;
    if (expected && typeof expected === "object" && expected.kind === "symlink") {
      throw new RemoteFolderError("invalid_path", `${change.path} is a link, which an app folder never carries.`);
    }
    if (next && typeof next === "object" && next.kind === "symlink") {
      throw new RemoteFolderError("invalid_path", `${change.path} is a link, which an app folder never carries.`);
    }
  }
}

/**
 * Wraps a workspace peer with the app-folder exclusions: no symlinks, no
 * nested repositories and no private paths. `root` is the local folder the
 * peer belongs to (or that receives its changes).
 */
export function restrictFolderWorkspacePeer(
  peer: WorkspacePeer,
  options: { root?: string | null } = {},
): WorkspacePeer {
  const root = options.root ? path.resolve(options.root) : null;
  return {
    scan: async (since?: string, scanOptions?: Parameters<WorkspacePeer["scan"]>[1]) => filterDelta(await peer.scan(since, scanOptions), root),
    read: async (entry, offset, length) => {
      if (!entry || typeof entry !== "object" || typeof entry.path !== "string" || entry.kind === "symlink"
        || !allowedFolderPath(root, entry.path)) {
        throw new RemoteFolderError("invalid_path", "A file is outside the folder workspace sync policy.");
      }
      return await peer.read(entry, offset, length);
    },
    apply: async (changes, read) => {
      guardChanges(changes, root);
      return await peer.apply(changes, read);
    },
    close: () => peer.close(),
  };
}

/** A local peer for a managed folder copy or the source app folder, with folder-flow exclusions. */
export function createFolderWorkspacePeer(options: { root: string; stateDir: string }): WorkspacePeer {
  const local = createLocalWorkspacePeer({
    root: options.root,
    stateDir: options.stateDir,
  });
  return restrictFolderWorkspacePeer(local, { root: options.root });
}

function tokenPath(copy: Pick<RemoteFolderCopy, "path">): string {
  return path.join(remoteFolderWorkspaceDir(copy), TOKEN_FILE);
}

function readTokenFile(file: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new RemoteFolderError("workspace_state_unreadable", "Could not read the folder workspace identity.");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new RemoteFolderError("workspace_state_invalid", "The folder workspace identity is not a plain file.");
  }
  let token: string;
  try {
    token = fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new RemoteFolderError("workspace_state_unreadable", "Could not read the folder workspace identity.");
  }
  if (!COPY_TOKEN.test(token)) {
    throw new RemoteFolderError("workspace_state_invalid", "The folder workspace identity is damaged.");
  }
  return token;
}

/** A stable random token per host folder copy, stored in its workspace state folder. */
function ensureCopyToken(copy: Pick<RemoteFolderCopy, "path">): string {
  const dir = remoteFolderWorkspaceDir(copy);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new RemoteFolderError("workspace_state_invalid", "The folder workspace state is not a plain directory.");
  }
  const file = path.join(dir, TOKEN_FILE);
  const existing = readTokenFile(file);
  if (existing) return existing;
  const token = randomBytes(32).toString("hex");
  try {
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      fs.writeSync(fd, `${token}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    const raced = readTokenFile(file);
    if (!raced) throw new RemoteFolderError("workspace_state_invalid", "The folder workspace identity could not be saved.");
    return raced;
  }
}

function copyHasFiles(copy: Pick<RemoteFolderCopy, "path">, root: string): boolean {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: copy.path, rel: "" }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      const relative = current.rel ? `${current.rel}/${dirent.name}` : dirent.name;
      if (!isWorkspacePathAllowed(relative) || insideNestedRepository(root, relative)) continue;
      if (dirent.isSymbolicLink()) continue;
      const absolute = path.join(current.abs, dirent.name);
      if (dirent.isDirectory()) {
        try {
          if (fs.existsSync(path.join(absolute, ".git"))) continue;
        } catch {
          // Missing or unreadable nested metadata is treated as not nested.
        }
        stack.push({ abs: absolute, rel: relative });
      } else if (dirent.isFile()) {
        return true;
      } else {
        try {
          const stat = fs.lstatSync(absolute);
          if (stat.isDirectory()) {
            if (!fs.existsSync(path.join(absolute, ".git"))) stack.push({ abs: absolute, rel: relative });
          } else if (stat.isFile()) {
            return true;
          }
        } catch {
          // A disappearing entry does not make the copy non-empty.
        }
      }
    }
  }
  return false;
}

async function openFolderWorkspace(args: {
  peerDeviceId: string;
  folderId: string;
  sourceName?: unknown;
  machineName?: string | null;
  adeHome: string;
}): Promise<FolderWorkspaceOpen> {
  const { peerDeviceId, folderId, sourceName, machineName, adeHome } = args;
  const key = remoteFolderKey(peerDeviceId, folderId);
  return await withRemoteFolderCopyLock(key, async () => {
    const foldersRoot = path.join(adeHome, "remote-work", "folders");
    const dir = path.join(foldersRoot, key);
    let existedBefore = false;
    try {
      fs.lstatSync(dir);
      existedBefore = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    const copy = openRemoteFolderCopy({
      peerDeviceId,
      folderId,
      sourceName,
      machineName,
      adeHome,
    });
    const copyDir = path.dirname(copy.path);
    if (!isPathInside(copyDir, foldersRoot) || pathsEqual(copyDir, foldersRoot)
      || !pathsEqual(copy.path, path.join(dir, "files"))) {
      throw new RemoteFolderError("workspace_state_invalid", "The folder copy is outside its managed folder.");
    }
    const token = ensureCopyToken(copy);
    const pooled = pools.get(key);
    if (pooled && pooled.token !== token) closePool(key);
    return {
      workspaceSync: 1,
      kind: "folder",
      fresh: !existedBefore,
      token,
      copyToken: token,
      laneId: copy.laneId,
      path: copy.path,
      installedDeps: copy.installedDeps,
      hasFiles: copyHasFiles(copy, copy.path),
    };
  });
}

function closePool(key: string): void {
  const entry = pools.get(key);
  if (!entry) return;
  pools.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  try {
    entry.host.close();
  } catch {
    try { entry.peer.close(); } catch { /* already closed */ }
  }
}

function armIdle(entry: PoolEntry, idleMs: number): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (pools.get(entry.key) !== entry) return;
    if (entry.active > 0) {
      armIdle(entry, idleMs);
      return;
    }
    closePool(entry.key);
  }, Math.max(1, idleMs));
  entry.timer.unref?.();
}

function ensurePool(copy: RemoteFolderCopy, key: string, token: string, idleMs: number): PoolEntry {
  const existing = pools.get(key);
  if (existing && existing.token === token && pathsEqual(existing.root, copy.path)) {
    existing.lastUsed = Date.now();
    return existing;
  }
  if (existing) closePool(key);
  const workspaceDir = remoteFolderWorkspaceDir(copy);
  const peer = createFolderWorkspacePeer({
    root: copy.path,
    stateDir: path.join(workspaceDir, "index"),
  });
  let host: ReturnType<typeof createWorkspaceRelayHost>;
  try {
    host = createWorkspaceRelayHost(peer, path.join(workspaceDir, "relay"), path.dirname(path.dirname(workspaceDir)));
  } catch (error) {
    try { peer.close(); } catch { /* ignore */ }
    throw error;
  }
  const entry: PoolEntry = {
    key,
    token,
    root: copy.path,
    peer,
    host,
    active: 0,
    timer: null,
    lastUsed: Date.now(),
  };
  pools.set(key, entry);
  armIdle(entry, idleMs);
  return entry;
}

async function relayFolderWorkspace(args: {
  peerDeviceId: string;
  folderId: string;
  request: Record<string, unknown>;
  adeHome: string;
  idleMs: number;
}): Promise<unknown> {
  const { peerDeviceId, folderId, request, adeHome, idleMs } = args;
  const copy = findRemoteFolderCopy(peerDeviceId, folderId, adeHome);
  if (!copy) {
    throw new RemoteFolderError(
      "workspace_not_open",
      "Open the folder workspace before sending workspace requests.",
    );
  }
  const key = remoteFolderKey(peerDeviceId, folderId);
  const expectedDir = path.join(adeHome, "remote-work", "folders", key);
  if (path.resolve(path.dirname(copy.path)) !== path.resolve(expectedDir)
    || path.resolve(copy.path) !== path.resolve(path.join(expectedDir, "files"))) {
    throw new RemoteFolderError("workspace_state_invalid", "The folder copy is outside its managed folder.");
  }
  const token = readTokenFile(tokenPath(copy));
  if (!token) {
    throw new RemoteFolderError(
      "workspace_not_open",
      "Open the folder workspace before sending workspace requests.",
    );
  }
  const entry = ensurePool(copy, key, token, idleMs);
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.active += 1;
  try {
    return await entry.host.handle(request);
  } finally {
    entry.active -= 1;
    entry.lastUsed = Date.now();
    if (pools.get(entry.key) === entry) armIdle(entry, idleMs);
  }
}

/** Closes all pooled folder workspace relays (tests and shutdown). */
export function closeFolderWorkspaces(): void {
  for (const key of [...pools.keys()]) closePool(key);
}

/**
 * Handles a folder workspace request for an authenticated foreign owner on
 * the target computer. `open` registers/returns the managed folder copy;
 * every other request is a workspaceRelay request against that copy.
 */
export async function handleFolderWorkspace(input: FolderWorkspaceHandlerInput): Promise<unknown> {
  if (!isRecord(input)) throw new RemoteFolderError("invalid_request", "A folder workspace request is required.");
  const peerDeviceId = typeof input.peerDeviceId === "string" ? input.peerDeviceId.trim() : "";
  if (!PEER_DEVICE_ID.test(peerDeviceId)) {
    throw new RemoteFolderError("invalid_caller", "Only an authenticated command from another computer may use a folder workspace here.");
  }
  if (!isRemoteFolderId(input.folderId)) {
    throw new RemoteFolderError("invalid_folder", "The folder to copy here has no valid id.");
  }
  if (!isRecord(input.request) || typeof input.request.type !== "string") {
    throw new RemoteFolderError("invalid_request", "The folder workspace request has no type.");
  }
  const adeHome = path.resolve(input.adeHome ?? defaultAdeHome());
  const idleMs = typeof input.idleMs === "number" && Number.isFinite(input.idleMs) && input.idleMs > 0
    ? input.idleMs
    : DEFAULT_IDLE_MS;
  if (input.request.type === "open") {
    return await openFolderWorkspace({
      peerDeviceId,
      folderId: input.folderId,
      sourceName: input.sourceName,
      machineName: input.machineName ?? null,
      adeHome,
    });
  }
  return await relayFolderWorkspace({
    peerDeviceId,
    folderId: input.folderId,
    request: input.request,
    adeHome,
    idleMs,
  });
}
