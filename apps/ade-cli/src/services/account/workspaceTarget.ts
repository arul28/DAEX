/**
 * Target side of two-way workspace sync (`work_copy_file` op `workspace`).
 *
 * A command from another computer names a workspace the source brain bound to
 * its verified lane/folder. This side keeps one managed copy per
 * `peerDeviceId + binding.id`, validates the binding strictly, and exposes
 * open / relay / setup steps:
 *
 *  - `open` creates a Git work copy (or an empty managed folder when the
 *    origin/commit is unavailable) or a managed folder copy, once. Repeat
 *    opens preserve changes. Only a clean, unused seed may be reported as
 *    fresh again when its first reply was lost.
 *  - data requests go to the workspace relay host over a pooled local peer
 *    that is disposed after an idle period.
 *  - `setup` runs the trusted lane environment pipeline with the source's
 *    setup key (a template id resolved from its lane history), never with
 *    caller-supplied scripts or overrides.
 *
 * The source brain never names paths here: the binding id is 64 lowercase hex
 * and every root is derived from this computer's DAEX paths.
 */
import { registerWorkspaceDisposal } from "./workspaceLifetime";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ADE_DIR_NAMES } from "../../../../desktop/src/shared/adeDirNames";
import type { WorkspaceBinding, WorkspacePolicy } from "../../../../desktop/src/shared/types/workspaceSync";
import type { AdeRuntime } from "../../bootstrap";
import {
  createRemoteWorkCopyService,
  defaultAdeHome,
  remoteWorkLaneIdFor,
  RemoteWorkError,
} from "../../../../desktop/src/main/services/remoteWork/remoteWorkCopyService";
import {
  findRemoteFolderCopy,
  openRemoteFolderCopy,
  remoteFolderKey,
  RemoteFolderError,
} from "../../../../desktop/src/main/services/remoteWork/remoteWorkFolders";
import { parseWorkspacePath } from "../../../../desktop/src/main/services/remoteWork/workspaceApplyPath";
import { createWorkspaceRelayHost } from "../../../../desktop/src/main/services/remoteWork/workspaceRelay";
import { createLocalWorkspacePeer } from "../../../../desktop/src/main/services/remoteWork/workspaceSession";
import { createWorkspaceSetupService } from "../../../../desktop/src/main/services/remoteWork/workspaceSetup";
import { pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { writeTextAtomic } from "../../../../desktop/src/main/services/shared/utils";

const WORKSPACE_ID = /^[0-9a-f]{64}$/;
const PEER_DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const LANE_ID = /^remote-work-[0-9a-f]{12}$/;
const WORKSPACE_HEAD = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const WORKSPACE_FETCH_REF = /^[A-Za-z0-9._/-]{1,255}$/;
const MAX_POLICY_ENTRIES = 2_000;
const MAX_POLICY_CHARS = 256 * 1024;
const MAX_BRANCH_CHARS = 512;
const MAX_SETUP_KEY_CHARS = 120;
const RECORD_FILE = "workspace.json";
const RECORD_VERSION = 1;
const PROTECTED_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  ...ADE_DIR_NAMES.map((name) => name.toLowerCase()),
]);
const DEFAULT_IDLE_MS = 5 * 60_000;
/** How long an idle workspace relay pool stays open before its watchers and relay state are disposed. */
export const WORKSPACE_TARGET_IDLE_MS = DEFAULT_IDLE_MS;

export class WorkspaceTargetError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message);
    this.name = "WorkspaceTargetError";
    this.code = code;
    this.retryable = options.retryable === true;
    if (options.cause !== undefined) (this as Error & { cause?: unknown }).cause = options.cause;
  }
}

export type WorkspaceOpenResult = {
  lineage: string;
  fresh: boolean;
  path: string;
  laneId: string;
  kind: "git" | "folder";
};

export type ResolvedWorkspace = {
  id: string;
  peerDeviceId: string;
  kind: "git" | "folder";
  storage: "git" | "folder";
  path: string;
  root: string;
  laneId: string;
};

type ParsedBinding = WorkspaceBinding & { policy?: WorkspacePolicy };

type StoredWorkspace = {
  pendingSeed?: boolean;
  lineage: string;
  version: 1;
  id: string;
  peerDeviceId: string;
  kind: "git" | "folder";
  storage: "git" | "folder";
  root: string;
  laneId: string;
  folderId: string | null;
  head: string | null;
  branch: string | null;
  createdAt: string;
  lastUsedAt: string;
};

type WorkspaceRecord = StoredWorkspace & { key: string; dir: string };

type PoolEntry = {
  key: string;
  root: string;
  kind: "git" | "folder";
  policyKey: string;
  peer: ReturnType<typeof createLocalWorkspacePeer>;
  host: ReturnType<typeof createWorkspaceRelayHost>;
  active: number;
  timer: NodeJS.Timeout | null;
};

export type WorkspaceTargetRuntime = {
  projectRoot: string;
  paths: { adeDir: string };
  logger: AdeRuntime["logger"];
  ptyService?: Pick<AdeRuntime["ptyService"], "hasLivePty">;
  laneEnvironmentService?: AdeRuntime["laneEnvironmentService"];
  laneTemplateService?: AdeRuntime["laneTemplateService"];
  projectConfigService?: AdeRuntime["projectConfigService"];
};

export type WorkspaceTargetOptions = {
  adeHome?: string;
  idleMs?: number;
  now?: () => number;
};

export type WorkspaceTarget = {
  handleFileOp(peerDeviceId: string, toolArgs: Record<string, unknown>): Promise<unknown>;
  trackShell(laneId: string, terminalId: string): void;
  resolveForCommand(peerDeviceId: string, binding: unknown): ResolvedWorkspace;
  deviceOnlyIdentity(peerDeviceId: string, owner: string): { laneId: string; root: string };
  close(): void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function invalid(message: string): WorkspaceTargetError {
  return new WorkspaceTargetError("invalid_binding", message);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function workspaceKey(peerDeviceId: string, id: string): string {
  return digest(`${peerDeviceId}\n${id}`);
}

function fallbackFolderId(id: string): string {
  return digest(`workspace-git-empty\n${id}`);
}

/** Synthetic, stable copy owner: never the source's actor/chat id. */
export function syntheticOwner(peerDeviceId: string, id: string): string {
  return `remote:${peerDeviceId}:ws-${id}`;
}

function validateGrantPath(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || value !== value.trim()) throw invalid(`${label} is not a path.`);
  let segments: string[];
  try {
    segments = parseWorkspacePath(value);
  } catch {
    throw invalid(`${label} is not a safe relative workspace path.`);
  }
  if (segments.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) {
    throw invalid(`${label} reaches workspace metadata.`);
  }
  return value;
}

function parsePolicy(raw: unknown): WorkspacePolicy | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw invalid("The workspace policy is not an object.");
  const result: WorkspacePolicy = {};
  let totalChars = 0;
  for (const field of ["privateFiles", "artifacts"] as const) {
    const list = raw[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw invalid(`The workspace policy ${field} is not a list.`);
    if (list.length > MAX_POLICY_ENTRIES) throw invalid(`The workspace policy ${field} lists too many paths.`);
    const paths: string[] = [];
    for (const entry of list) {
      const checked = validateGrantPath(entry, `A workspace policy ${field} entry`);
      totalChars += checked.length + 1;
      if (totalChars > MAX_POLICY_CHARS) throw invalid("The workspace policy is too large.");
      paths.push(checked);
    }
    result[field] = paths;
  }
  return result;
}

function parseBranch(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_BRANCH_CHARS || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid("The workspace branch is not valid.");
  }
  return value;
}

function parseFetchRef(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 255) throw invalid("The workspace fetch ref is not valid.");
  if (!value) return undefined;
  if (!WORKSPACE_FETCH_REF.test(value) || value.startsWith("-") || value.startsWith("/") || value.includes("..") || value.includes("@{")) {
    throw invalid("The workspace fetch ref is not valid.");
  }
  return value;
}

function parseSetupKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_SETUP_KEY_CHARS || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid("The workspace setup key is not valid.");
  }
  return value;
}

export function parseWorkspaceBinding(raw: unknown): ParsedBinding {
  if (!isRecord(raw)) throw invalid("A workspace binding is required.");
  if (typeof raw.id !== "string" || !WORKSPACE_ID.test(raw.id)) {
    throw invalid("The workspace id must be 64 lowercase hex characters.");
  }
  if (raw.kind !== "git" && raw.kind !== "folder") {
    throw invalid("The workspace kind must be git or folder.");
  }
  let head: string | undefined;
  if (raw.head !== undefined) {
    if (typeof raw.head !== "string" || !WORKSPACE_HEAD.test(raw.head)) {
      throw invalid("The workspace commit is not valid.");
    }
    head = raw.head.toLowerCase();
  }
  const branch = parseBranch(raw.branch);
  const fetchRef = parseFetchRef(raw.fetchRef);
  const setupKey = parseSetupKey(raw.setupKey);
  if (raw.lineage !== undefined && (typeof raw.lineage !== "string" || !WORKSPACE_ID.test(raw.lineage))) {
    throw invalid("Invalid workspace revision.");
  }
  const policy = parsePolicy(raw.policy);
  return {
    id: raw.id,
    ...(typeof raw.lineage === "string" ? { lineage: raw.lineage } : {}),
    kind: raw.kind,
    ...(head !== undefined ? { head } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(fetchRef !== undefined ? { fetchRef } : {}),
    ...(setupKey !== undefined ? { setupKey } : {}),
    ...(policy !== undefined ? { policy } : {}),
  };
}

function validatePeerDeviceId(peerDeviceId: string): void {
  if (typeof peerDeviceId !== "string" || !PEER_DEVICE_ID.test(peerDeviceId)) {
    throw new WorkspaceTargetError("invalid_caller", "Only an authenticated command from another computer may use a workspace here.");
  }
}

function policyKeyOf(policy: WorkspacePolicy | undefined): string {
  return JSON.stringify({ privateFiles: policy?.privateFiles ?? [], artifacts: policy?.artifacts ?? [] });
}

function wrapError(error: unknown): WorkspaceTargetError {
  if (error instanceof WorkspaceTargetError) return error;
  if (error instanceof RemoteWorkError || error instanceof RemoteFolderError) {
    return new WorkspaceTargetError(error.code, error.message, { cause: error });
  }
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "workspace_failed";
  const message = error instanceof Error ? error.message : String(error);
  return new WorkspaceTargetError(code, message, { cause: error });
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** `ok`, `missing` (safe to create), or an error when a path is a link/file where a workspace root belongs. */
function rootState(root: string): "ok" | "missing" {
  const stat = lstatOrNull(root);
  if (!stat) return "missing";
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace folder is not a plain directory.");
  }
  return "ok";
}

function isEmptyDirectory(root: string): boolean {
  try {
    return fs.readdirSync(root).length === 0;
  } catch {
    return false;
  }
}

function folderFilesPath(adeHome: string, peerDeviceId: string, folderId: string): string {
  return path.join(adeHome, "remote-work", "folders", remoteFolderKey(peerDeviceId, folderId), "files");
}

function readRecord(dir: string, key: string, peerDeviceId: string, id: string): WorkspaceRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, RECORD_FILE), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return null;
    throw new WorkspaceTargetError("workspace_state_unreadable", "Could not read the workspace record.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record is damaged; nothing was reset.");
  }
  if (!isRecord(parsed) || parsed.version !== RECORD_VERSION || parsed.id !== id || parsed.peerDeviceId !== peerDeviceId) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record does not match this workspace.");
  }
  const kind = parsed.kind;
  const storage = parsed.storage;
  if ((kind !== "git" && kind !== "folder") || (storage !== "git" && storage !== "folder")) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record has an invalid kind.");
  }
  if (typeof parsed.root !== "string" || !path.isAbsolute(parsed.root) || path.resolve(parsed.root) !== parsed.root) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record has an invalid root.");
  }
  if (typeof parsed.laneId !== "string" || !LANE_ID.test(parsed.laneId)) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record has an invalid lane id.");
  }
  const folderId = parsed.folderId ?? null;
  if (storage === "folder" && (typeof folderId !== "string" || !WORKSPACE_ID.test(folderId))) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record has an invalid folder id.");
  }
  if (storage === "git" && folderId !== null) {
    throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record has an unexpected folder id.");
  }
  return {
    version: 1,
    lineage: typeof parsed.lineage === "string" && WORKSPACE_ID.test(parsed.lineage)
      ? parsed.lineage : digest(JSON.stringify([key, parsed.createdAt])),
    id,
    peerDeviceId,
    kind,
    storage,
    root: parsed.root,
    laneId: parsed.laneId,
    folderId: typeof folderId === "string" ? folderId : null,
    pendingSeed: parsed.pendingSeed === true && storage === "git",
    head: typeof parsed.head === "string" ? parsed.head : null,
    branch: typeof parsed.branch === "string" ? parsed.branch : null,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString(),
    lastUsedAt: typeof parsed.lastUsedAt === "string" ? parsed.lastUsedAt : new Date(0).toISOString(),
    key,
    dir,
  };
}

function writeRecord(record: StoredWorkspace & { key: string; dir: string }): void {
  fs.mkdirSync(record.dir, { recursive: true, mode: 0o700 });
  const stored: StoredWorkspace = {
    version: RECORD_VERSION,
    id: record.id,
    lineage: record.lineage,
    peerDeviceId: record.peerDeviceId,
    kind: record.kind,
    storage: record.storage,
    root: record.root,
    laneId: record.laneId,
    folderId: record.folderId,
    pendingSeed: record.pendingSeed,
    head: record.head,
    branch: record.branch,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
  writeTextAtomic(path.join(record.dir, RECORD_FILE), `${JSON.stringify(stored)}\n`, { mode: 0o600 });
}

export function createWorkspaceTarget(runtime: WorkspaceTargetRuntime, options: WorkspaceTargetOptions = {}): WorkspaceTarget {
  const adeHome = path.resolve(options.adeHome ?? defaultAdeHome());
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const now = options.now ?? (() => Date.now());
  const copies = createRemoteWorkCopyService({ projectRoot: runtime.projectRoot, adeHome, logger: runtime.logger });
  const shells = new Map<string, Set<string>>();
  const pools = new Map<string, PoolEntry>();
  const setups = new Map<string, ReturnType<typeof createWorkspaceSetupService>>();
  const openings = new Map<string, Promise<WorkspaceOpenResult>>();
  let closed = false;

  const dirFor = (key: string): string => path.join(adeHome, "remote-work", "targets", key);

  function closeSetup(key: string): void {
    const setup = setups.get(key);
    if (!setup) return;
    setups.delete(key);
    try { setup.dispose(); } catch { /* already disposed */ }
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

  function armIdle(entry: PoolEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (pools.get(entry.key) !== entry) return;
      if (entry.active > 0) {
        armIdle(entry);
        return;
      }
      closePool(entry.key);
    }, Math.max(1, idleMs));
    entry.timer.unref?.();
  }

  function verifyRecord(record: WorkspaceRecord): "ok" | "missing" {
    if (record.storage === "git") {
      const expected = copies.locate(syntheticOwner(record.peerDeviceId, record.id));
      if (!pathsEqual(expected, record.root)) {
        throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record points outside its managed copy.");
      }
      return rootState(record.root);
    }
    const folderId = record.folderId;
    if (!folderId) throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record has no folder.");
    const expected = folderFilesPath(adeHome, record.peerDeviceId, folderId);
    if (!pathsEqual(expected, record.root)) {
      throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record points outside its managed folder.");
    }
    const copy = findRemoteFolderCopy(record.peerDeviceId, folderId, adeHome);
    if (copy) {
      if (!pathsEqual(copy.path, record.root)) {
        throw new WorkspaceTargetError("workspace_state_invalid", "The workspace record does not match its managed folder.");
      }
      const state = rootState(record.root);
      if (state === "ok") {
        const lastUsed = Date.parse(copy.lastUsedAt);
        if (!Number.isFinite(lastUsed) || now() - lastUsed > 60_000) {
          openRemoteFolderCopy({
            peerDeviceId: record.peerDeviceId,
            workspaceOwner: syntheticOwner(record.peerDeviceId, record.id),
            folderId,
            sourceName: "Workspace",
            machineName: null,
            adeHome,
            now: () => new Date(now()),
          });
        }
      }
      return state;
    }
    if (rootState(record.root) === "missing") return "missing";
    // The folder's own record was lost while its files stayed: put the record
    // back without touching the files, so lane lookups still find the copy.
    openRemoteFolderCopy({
      peerDeviceId: record.peerDeviceId,
      workspaceOwner: syntheticOwner(record.peerDeviceId, record.id),
      folderId,
      sourceName: "Workspace",
      machineName: null,
      adeHome,
    });
    return "ok";
  }

  function newRecord(args: {
    pendingSeed?: boolean;
    peerDeviceId: string;
    binding: ParsedBinding;
    kind: "git" | "folder";
    storage: "git" | "folder";
    root: string;
    laneId: string;
    folderId: string | null;
  }): WorkspaceRecord {
    const key = workspaceKey(args.peerDeviceId, args.binding.id);
    const stamp = new Date(now()).toISOString();
    const record: WorkspaceRecord = {
      version: RECORD_VERSION,
      id: args.binding.id,
      lineage: randomBytes(32).toString("hex"),
      peerDeviceId: args.peerDeviceId,
      kind: args.kind,
      storage: args.storage,
      root: path.resolve(args.root),
      laneId: remoteWorkLaneIdFor(syntheticOwner(args.peerDeviceId, args.binding.id)),
      folderId: args.folderId,
      pendingSeed: args.pendingSeed,
      head: args.binding.head ?? null,
      branch: args.binding.branch ?? null,
      createdAt: stamp,
      lastUsedAt: stamp,
      key,
      dir: dirFor(key),
    };
    writeRecord(record);
    return record;
  }

  function openResult(record: WorkspaceRecord, fresh: boolean): WorkspaceOpenResult {
    // The record travels with a whole-computer move. It identifies the same
    // destination even when the replacement gets a new machine and project id.
    const { lineage } = record;
    return { lineage, fresh, path: record.root, laneId: record.laneId, kind: record.kind };
  }

  function adoptExisting(peerDeviceId: string, binding: ParsedBinding): WorkspaceRecord | null {
    if (binding.kind === "folder") {
      const copy = findRemoteFolderCopy(peerDeviceId, fallbackFolderId(binding.id), adeHome);
      if (!copy) return null;
      if (rootState(copy.path) === "missing") return null;
      return newRecord({
        peerDeviceId,
        binding,
        kind: "folder",
        storage: "folder",
        root: copy.path,
        laneId: copy.laneId,
        folderId: fallbackFolderId(binding.id),
      });
    }
    const owner = syntheticOwner(peerDeviceId, binding.id);
    const copy = copies.get(owner);
    if (copy && rootState(copy.path) === "ok") {
      return newRecord({
        peerDeviceId,
        binding,
        kind: "git",
        storage: "git",
        root: copy.path,
        laneId: remoteWorkLaneIdFor(owner),
        folderId: null,
      });
    }
    const emptyFolderId = fallbackFolderId(binding.id);
    const folder = findRemoteFolderCopy(peerDeviceId, emptyFolderId, adeHome);
    if (folder && folder.sourceName !== "Device" && rootState(folder.path) === "ok") {
      return newRecord({
        peerDeviceId,
        binding,
        kind: "folder",
        storage: "folder",
        root: folder.path,
        laneId: folder.laneId,
        folderId: emptyFolderId,
      });
    }
    return null;
  }

  async function createEmptyFolder(peerDeviceId: string, binding: ParsedBinding, folderId: string): Promise<{ record: WorkspaceRecord; fresh: boolean }> {
    const existedBefore = lstatOrNull(folderFilesPath(adeHome, peerDeviceId, folderId)) !== null;
    const copy = openRemoteFolderCopy({
      peerDeviceId,
      folderId,
      workspaceOwner: syntheticOwner(peerDeviceId, binding.id),
      sourceName: "Workspace",
      machineName: null,
      adeHome,
    });
    const fresh = !existedBefore && isEmptyDirectory(copy.path);
    const record = newRecord({
      peerDeviceId,
      binding,
      kind: "folder",
      storage: "folder",
      root: copy.path,
      laneId: copy.laneId,
      folderId,
    });
    return { record, fresh };
  }

  async function createGitWorkspace(peerDeviceId: string, binding: ParsedBinding): Promise<WorkspaceOpenResult> {
    if (!binding.head) {
      throw new WorkspaceTargetError("invalid_binding", "A Git workspace needs a commit.");
    }
    if (binding.head.length !== 40) {
      // Git SHA-256 commits are not handled by the local work-copy service:
      // use the same empty managed folder fallback as an unavailable origin.
      const fallback = await createEmptyFolder(peerDeviceId, binding, fallbackFolderId(binding.id));
      return openResult(fallback.record, fallback.fresh);
    }
    const owner = syntheticOwner(peerDeviceId, binding.id);
    let prepared: Awaited<ReturnType<typeof copies.prepare>>;
    try {
      prepared = await copies.prepare(
        owner,
        {
          head: binding.head,
          fetchRef: binding.fetchRef ?? null,
          branch: binding.branch ?? null,
          machineName: null,
        },
        "none",
      );
    } catch (error) {
      const errorCode = error instanceof RemoteWorkError
        ? error.code
        : isRecord(error) && typeof error.code === "string" ? error.code : null;
      if (errorCode === "commit_not_on_origin") {
        (runtime.logger as { info?: (event: string, meta?: Record<string, unknown>) => void }).info?.(
          "workspace_target.git_bootstrap_fallback",
          { reason: errorCode },
        );
        const fallback = await createEmptyFolder(peerDeviceId, binding, fallbackFolderId(binding.id));
        return openResult(fallback.record, fallback.fresh);
      }
      throw error;
    }
    try {
      const record = newRecord({
        peerDeviceId,
        binding,
        kind: "git",
        storage: "git",
        root: prepared.path,
        pendingSeed: prepared.created,
        laneId: remoteWorkLaneIdFor(owner),
        folderId: null,
      });
      // A newly created work copy (mode "none", no patch) is a clean seed at
      // the source commit. An adopted existing copy keeps its files.
      return openResult(record, prepared.created === true);
    } finally {
      prepared.done();
    }
  }

  async function openWorkspace(peerDeviceId: string, binding: ParsedBinding): Promise<WorkspaceOpenResult> {
    const key = workspaceKey(peerDeviceId, binding.id);
    const existingFlight = openings.get(key);
    if (existingFlight) return await existingFlight;
    const run = (async (): Promise<WorkspaceOpenResult> => {
      const dir = dirFor(key);
      const record = readRecord(dir, key, peerDeviceId, binding.id);
      if (record) {
        const state = verifyRecord(record);
        if (state === "ok") {
          // A slow checkout can finish after the RPC deadline. Never infer
          // freshness from an existing worktree unless we created it, it is
          // still pristine and no command or write has claimed it since.
          if (record.pendingSeed) {
            const git = await copies.describeCopyHead(record.root);
            const latest = readRecord(dir, key, peerDeviceId, binding.id);
            if (git && git.head === record.head && git.uncommitted === false
              && latest?.lineage === record.lineage && latest.pendingSeed) {
              return openResult(record, true);
            }
          }
          return openResult(record, false);
        }
        closePool(key);
      } else {
        const adopted = adoptExisting(peerDeviceId, binding);
        if (adopted) return openResult(adopted, false);
      }
      if (binding.kind === "folder") {
        const created = await createEmptyFolder(peerDeviceId, binding, fallbackFolderId(binding.id));
        return openResult(created.record, created.fresh);
      }
      return await createGitWorkspace(peerDeviceId, binding);
    })().catch((error) => {
      throw wrapError(error);
    });
    openings.set(key, run);
    try {
      return await run;
    } finally {
      if (openings.get(key) === run) openings.delete(key);
    }
  }

  // Keep both Git creation and workspace registration in one shared flight.
  // Timing out only the Git call can leave an unregistered worktree that
  // looks like an edited copy to the next caller.
  async function openWithinBudget(peerDeviceId: string, binding: ParsedBinding): Promise<WorkspaceOpenResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        openWorkspace(peerDeviceId, binding),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WorkspaceTargetError(
            "work_copy_preparing", "The workspace is still being prepared.", { retryable: true },
          )), 20_000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function requireOpenRecord(peerDeviceId: string, binding: ParsedBinding, claim = true): WorkspaceRecord {
    const key = workspaceKey(peerDeviceId, binding.id);
    const dir = dirFor(key);
    const record = readRecord(dir, key, peerDeviceId, binding.id);
    if (!record) {
      throw new WorkspaceTargetError("workspace_not_open", "Open the workspace before sending workspace requests.", { retryable: true });
    }
    if (binding.lineage && binding.lineage !== record.lineage) {
      throw new WorkspaceTargetError("workspace_not_open", "This copy was replaced. Reopen it before syncing.", { retryable: true });
    }
    if (verifyRecord(record) === "missing") {
      closePool(key);
      throw new WorkspaceTargetError("workspace_not_open", "The workspace copy is gone. Open the workspace again.", { retryable: true });
    }
    if (claim && record.pendingSeed) {
      record.pendingSeed = false;
      writeRecord(record);
    }
    return record;
  }

  function ensurePool(record: WorkspaceRecord, policy: WorkspacePolicy | undefined): PoolEntry {
    const policyKey = policyKeyOf(policy);
    const existing = pools.get(record.key);
    if (existing && pathsEqual(existing.root, record.root) && existing.kind === record.kind && existing.policyKey === policyKey) {
      return existing;
    }
    if (existing) {
      if (existing.active > 0) {
        throw new WorkspaceTargetError(
          "workspace_policy_busy",
          "Workspace permissions changed while another transfer is running. Retry in a moment.",
          { retryable: true },
        );
      }
      closePool(record.key);
    }
    const stateDir = path.join(record.dir, "state");
    const peer = createLocalWorkspacePeer({
      root: record.root,
      stateDir,
      policy,
    });
    const host = createWorkspaceRelayHost(peer, stateDir, adeHome);
    const entry: PoolEntry = {
      key: record.key,
      root: record.root,
      kind: record.kind,
      policyKey,
      peer,
      host,
      active: 0,
      timer: null,
    };
    pools.set(record.key, entry);
    armIdle(entry);
    return entry;
  }

  async function relayWorkspace(peerDeviceId: string, binding: ParsedBinding, request: Record<string, unknown>): Promise<unknown> {
    const record = requireOpenRecord(peerDeviceId, binding, request.type === "apply");
    const entry = ensurePool(record, binding.policy);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.active += 1;
    try {
      const answer = await entry.host.handle(request);
      if (request.type !== "scan" || !isRecord(answer)) return answer;
      const tracked = shells.get(record.laneId);
      if (!tracked) return answer;
      for (const id of tracked) if (!runtime.ptyService?.hasLivePty(id)) tracked.delete(id);
      if (!tracked.size) shells.delete(record.laneId);
      return { ...answer, activeShell: tracked.size > 0 };
    } catch (error) {
      throw wrapError(error);
    } finally {
      entry.active -= 1;
      if (pools.get(entry.key) === entry) armIdle(entry);
    }
  }

  function setupServiceFor(record: WorkspaceRecord) {
    const existing = setups.get(record.key);
    if (existing) return existing;
    const laneEnvironmentService = runtime.laneEnvironmentService;
    if (!laneEnvironmentService) {
      throw new WorkspaceTargetError("setup_unavailable", "Lane environment setup is not available on this computer.");
    }
    const service = createWorkspaceSetupService({
      projectRoot: runtime.projectRoot,
      adeDir: runtime.paths.adeDir,
      logger: runtime.logger,
      laneEnvironmentService,
      laneTemplateService: runtime.laneTemplateService ?? null,
      projectConfigService: runtime.projectConfigService ?? null,
      stateDir: path.join(record.dir, "setup"),
    });
    setups.set(record.key, service);
    return service;
  }

  async function setupWorkspace(
    peerDeviceId: string,
    binding: ParsedBinding,
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (request.background !== undefined && request.background !== "await" && request.background !== "detach") {
      throw new WorkspaceTargetError("invalid_request", "The workspace setup background mode is not valid.");
    }
    if (request.force !== undefined && typeof request.force !== "boolean") {
      throw new WorkspaceTargetError("invalid_request", "The workspace setup force flag is not valid.");
    }
    const record = requireOpenRecord(peerDeviceId, binding);
    if (record.storage !== "git") {
      throw new WorkspaceTargetError("setup_unavailable", "A folder cannot inherit another project's setup.");
    }
    const entry = ensurePool(record, binding.policy);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.active += 1;
    try {
      const service = setupServiceFor(record);
      const progress = runtime.laneEnvironmentService?.getProgress(record.laneId);
      const trustedDefault = (progress ? progress.templateId : runtime.laneTemplateService?.getDefaultTemplateId())?.trim() ?? "";
      const requested = binding.setupKey;
      const available = !requested || requested === "default" || runtime.laneTemplateService?.getTemplate(requested);
      const setupKey = available ? requested ?? trustedDefault : trustedDefault;
      if (!available) {
        runtime.logger.warn("workspace.source_template_unavailable", { laneId: record.laneId });
      }
      try {
        return await service.ensureSetup(
          {
            copyPath: record.root,
            laneId: record.laneId,
            name: "Workspace",
            ...(binding.branch || record.branch ? { branchRef: binding.branch ?? record.branch } : {}),
            setupKey,
          },
          {
            ...(request.background === "detach" ? { background: "detach" as const } : {}),
            ...(request.force === true ? { force: true } : {}),
          },
        );
      } catch (error) {
        if (error instanceof WorkspaceTargetError) throw error;
        throw new WorkspaceTargetError(
          "workspace_setup_failed",
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      }
    } finally {
      entry.active -= 1;
      if (pools.get(entry.key) === entry) armIdle(entry);
    }
  }

  return {
    trackShell(laneId, terminalId) {
      const ids = shells.get(laneId) ?? new Set<string>();
      for (const id of ids) if (!runtime.ptyService?.hasLivePty(id)) ids.delete(id);
      ids.add(terminalId);
      shells.set(laneId, ids);
    },

    async handleFileOp(peerDeviceId, toolArgs) {
      if (closed) throw new WorkspaceTargetError("workspace_closed", "The workspace target is closed.");
      validatePeerDeviceId(peerDeviceId);
      if (!isRecord(toolArgs)) throw new WorkspaceTargetError("invalid_request", "A workspace request is required.");
      try {
        const binding = parseWorkspaceBinding(toolArgs.binding);
        const request = toolArgs.request;
        if (!isRecord(request) || typeof request.type !== "string") {
          throw new WorkspaceTargetError("invalid_request", "The workspace request has no type.");
        }
        if (request.type === "open") {
          return await openWithinBudget(peerDeviceId, binding);
        }
        if (request.type === "setup") {
          return await setupWorkspace(peerDeviceId, binding, request);
        }
        return await relayWorkspace(peerDeviceId, binding, request);
      } catch (error) {
        throw wrapError(error);
      }
    },

    resolveForCommand(peerDeviceId, rawBinding) {
      if (closed) throw new WorkspaceTargetError("workspace_closed", "The workspace target is closed.");
      validatePeerDeviceId(peerDeviceId);
      try {
        // A bare canonical workspace id resolves the open record without a
        // full binding; commands bound to a workspace keep their lineage check.
        const binding = typeof rawBinding === "string"
          ? parseWorkspaceBinding({ id: rawBinding, kind: "git" })
          : parseWorkspaceBinding(rawBinding);
        const record = requireOpenRecord(peerDeviceId, binding, typeof rawBinding !== "string");
        return {
          id: record.id,
          peerDeviceId: record.peerDeviceId,
          kind: record.kind,
          storage: record.storage,
          path: record.root,
          root: record.root,
          laneId: record.laneId,
        };
      } catch (error) {
        throw wrapError(error);
      }
    },

    /**
     * A stable no-Git identity and empty managed folder for a screen/device-only
     * command: device services still get a live `remote-work-…` lane and path,
     * but no checkout, commit or repository access happens. With a canonical
     * workspace id, it uses that open workspace's lane and copy when there is
     * one, so build/launch and its follow-ups act on the same target lane.
     */
    deviceOnlyIdentity(peerDeviceId, owner) {
      if (closed) throw new WorkspaceTargetError("workspace_closed", "The workspace target is closed.");
      validatePeerDeviceId(peerDeviceId);
      if (typeof owner !== "string" || !owner) throw new WorkspaceTargetError("invalid_caller", "A command identity is required.");
      try {
        const workspaceId = WORKSPACE_ID.test(owner) ? owner : null;
        if (workspaceId) {
          const key = workspaceKey(peerDeviceId, workspaceId);
          const record = readRecord(dirFor(key), key, peerDeviceId, workspaceId);
          if (record) {
            const state = verifyRecord(record);
            if (state === "ok") return { laneId: record.laneId, root: record.root };
            closePool(key);
          }
        }
        const folderId = workspaceId ? fallbackFolderId(workspaceId) : digest(`device-only\n${owner}`);
        const laneId = workspaceId ? remoteWorkLaneIdFor(syntheticOwner(peerDeviceId, workspaceId)) : null;
        const existing = findRemoteFolderCopy(peerDeviceId, folderId, adeHome);
        if (existing && rootState(existing.path) === "ok") {
          const lastUsed = Date.parse(existing.lastUsedAt);
          if (!Number.isFinite(lastUsed) || now() - lastUsed > 60_000) {
            openRemoteFolderCopy({
              peerDeviceId,
              folderId,
              sourceName: "Device",
              machineName: null,
              adeHome,
              now: () => new Date(now()),
            });
          }
          return { laneId: laneId ?? existing.laneId, root: existing.path };
        }
        const copy = openRemoteFolderCopy({
          peerDeviceId,
          folderId,
          workspaceOwner: workspaceId ? syntheticOwner(peerDeviceId, workspaceId) : undefined,
          sourceName: "Device",
          machineName: null,
          adeHome,
        });
        return { laneId: laneId ?? copy.laneId, root: copy.path };
      } catch (error) {
        throw wrapError(error);
      }
    },

    close() {
      if (closed) return;
      closed = true;
      shells.clear();
      for (const key of [...pools.keys()]) closePool(key);
      for (const key of [...setups.keys()]) closeSetup(key);
    },
  };
}

const targets = new WeakMap<object, WorkspaceTarget>();

export function workspaceTargetFor(runtime: WorkspaceTargetRuntime): WorkspaceTarget {
  const existing = targets.get(runtime);
  if (existing) return existing;
  const target = createWorkspaceTarget(runtime);
  targets.set(runtime, target);
  registerWorkspaceDisposal(runtime, () => { target.close(); targets.delete(runtime); });
  return target;
}
