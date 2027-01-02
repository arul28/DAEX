import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sameWorkspaceEntry,
  type WorkspaceChange,
  type WorkspaceDelta,
  type WorkspaceEntry,
  type WorkspacePeer,
  type WorkspacePolicy,
} from "../../../shared/types/workspaceSync";
import { resolveGitMetadataDirectoryAsync } from "../projects/worktreeParent";
import { writeTextAtomic } from "../shared/utils";
import { applyWorkspaceChanges, readWorkspaceChunk } from "./workspaceApply";
import { parseWorkspacePath, validateWorkspaceEntry } from "./workspaceApplyPath";
import { createWorkspaceIndex, isPrivateFilePath, isWorkspacePathAllowed } from "./workspaceIndex";

type Files = Map<string, WorkspaceEntry>;
type LocalOptions = { root: string; stateDir: string; policy?: WorkspacePolicy; onDirty?: () => void; machineLabel?: string };

// A linked worktree has its own index and operation markers. Reading those
// directly avoids spawning Git for every watcher wake or healthy no-op scan.
// Active rebases always create `rebase-merge` or `rebase-apply`; a leftover
// `REBASE_HEAD` alone without either directory is stale and must not pause sync.
const gitOperations = ["index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function checkGitState(root: string, machineLabel?: string): Promise<void> {
  const dir = await resolveGitMetadataDirectoryAsync(root);
  if (!dir) return;
  let marker: string | undefined;
  for (const name of gitOperations) {
    if (await pathExistsAsync(path.join(dir, name))) {
      marker = name;
      break;
    }
  }
  if (marker) {
    const machine = (machineLabel ?? "").trim() || os.hostname() || "this machine";
    throw Object.assign(
      new Error(`Workspace sync is paused until the Git operation finishes (${marker} on ${machine}).`),
      { code: "workspace_git_busy", gitMarker: marker, machineLabel: machine },
    );
  }
}

export function createLocalWorkspacePeer(options: LocalOptions): WorkspacePeer {
  const index = createWorkspaceIndex(options);
  return {
    async scan(since, scanOptions) {
      await checkGitState(options.root, options.machineLabel);
      const delta = await index.scan(since, scanOptions);
      await checkGitState(options.root, options.machineLabel);
      return delta;
    },
    close: index.close,
    read: async (entry, offset, length) => {
      if (!isWorkspacePathAllowed(entry.path, options.policy)) throw new Error("File outside the workspace sync policy.");
      return readWorkspaceChunk(options.root, entry, offset, length);
    },
    apply: async (changes, read) => {
      let result: { applied: string[]; stale: string[] } | undefined;
      try {
        await checkGitState(options.root, options.machineLabel);
        result = await applyWorkspaceChanges({ ...options, changes, read });
        return result;
      } finally {
        if (result && result.applied.length > 0) {
          const appliedSet = new Set(result.applied);
          await index.recordApplied(changes.filter((change) => appliedSet.has(change.path)));
          const untouched = changes.filter((change) => !appliedSet.has(change.path)).map(({ path }) => path);
          if (untouched.length > 0) index.invalidate(untouched, { notify: false });
        } else {
          // Even an interrupted batch can have landed some writes.
          index.invalidate(changes.map(({ path }) => path), { notify: false });
        }
      }
    },
  };
}

function checkedEntry(entry: WorkspaceEntry, policy?: WorkspacePolicy): WorkspaceEntry {
  const segments = parseWorkspacePath(entry.path);
  const checked = validateWorkspaceEntry(entry, entry.path, segments);
  if (!checked || !isWorkspacePathAllowed(entry.path, policy)) throw new Error("Unexpected workspace entry.");
  return checked;
}

function mergeDelta(
  files: Files,
  delta: WorkspaceDelta,
  touched: Set<string>,
  excluded: Set<string>,
  policy?: WorkspacePolicy,
): void {
  if (delta.reset) {
    for (const name of files.keys()) touched.add(name);
    files.clear();
  }
  for (const name of delta.deleted) {
    parseWorkspacePath(name);
    files.delete(name);
    touched.add(name);
  }
  for (const name of delta.excluded ?? []) {
    parseWorkspacePath(name);
    files.delete(name);
    excluded.add(name);
    touched.add(name);
  }
  for (const raw of delta.entries) {
    const entry = checkedEntry(raw, policy);
    files.set(entry.path, entry);
    touched.add(entry.path);
  }
}

function loadBase(file: string, conflicts: Map<string, string>, policy?: WorkspacePolicy): Files | null {
  if (!fs.existsSync(file)) return null;
  const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!data || typeof data !== "object" || !("entries" in data) || !Array.isArray(data.entries)
    || !("conflicts" in data) || !Array.isArray(data.conflicts)) {
    throw new Error("Unreadable workspace sync history. Both copies have been kept.");
  }
  for (const [name, digest] of data.conflicts) {
    if (isWorkspacePathAllowed(name, policy)) conflicts.set(name, digest);
  }
  const files: Files = new Map();
  for (const raw of data.entries) {
    // A narrower grant must not turn a formerly included path into a
    // deletion, or prevent all remaining paths from reconnecting.
    if (typeof raw?.path === "string" && !isWorkspacePathAllowed(raw.path, policy)) continue;
    const entry = checkedEntry(raw, policy);
    files.set(entry.path, entry);
  }
  return files;
}

export type WorkspaceSyncResult = {
  sent: number;
  received: number;
  conflicts: string[];
  conflictDir?: string;
};

/**
 * One source-side session per workspace and destination. The durable base contains
 * only entries both ends have acknowledged. A crash before saving it is safe:
 * equal results converge, unequal concurrent edits are preserved for review.
 */
export function createWorkspaceSession(options: {
  local: WorkspacePeer;
  remote: WorkspacePeer;
  stateDir: string;
  policy?: WorkspacePolicy;
  /** A newly-created, untouched Git seed (or empty folder) on the destination. */
  fresh: boolean;
}) {
  const { local, remote, stateDir, policy } = options;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, "base.json");
  const conflictDir = path.join(stateDir, "conflicts");
  const conflicts = new Map<string, string>();
  const saved = options.fresh ? null : loadBase(file, conflicts, policy);
  const base: Files = saved ?? new Map();
  const here: Files = new Map();
  const there: Files = new Map();
  const pending = new Set<string>([...base.keys(), ...conflicts.keys()]);
  let first = true;
  let seedRequired = options.fresh;
  let sourceCursor: string | undefined;
  let targetCursor: string | undefined;
  let flight: Promise<WorkspaceSyncResult> | undefined;
  let queuedFresh: Promise<WorkspaceSyncResult> | undefined;

  // Each decision applies to exactly the two versions that were shown. A
  // concurrent edit on either side creates a different conflict record.
  async function conflictChoice(name: string, source: WorkspaceEntry | null, runner: WorkspaceEntry | null) {
    const key = createHash("sha256").update(JSON.stringify([name, source, runner])).digest("hex");
    const record = path.join(conflictDir, key + ".json");
    if (conflicts.get(name) === key && fs.existsSync(record)) {
      try {
        const info = fs.lstatSync(record);
        if (!info.isFile() || info.size > 64 * 1024) return null;
        const { resolve } = JSON.parse(fs.readFileSync(record, "utf8"));
        return resolve === "local" || resolve === "runner" ? resolve as "local" | "runner" : null;
      } catch {
        return null; // Someone may be editing the decision right now.
      }
    }
    fs.mkdirSync(conflictDir, { recursive: true, mode: 0o700 });
    // Keep both versions before accepting a choice. Link targets and
    // deletions stay as data and nothing in this directory is executable.
    for (const [entry, peer, suffix] of [[runner, remote, ".bin"], [source, local, ".local.bin"]] as const) {
      if (!entry || entry.kind === "symlink") continue;
      const bytes = { ...entry, path: key + suffix, kind: "file" as const };
      const result = await applyWorkspaceChanges({
        root: conflictDir,
        stateDir: path.join(stateDir, "conflict-apply"),
        changes: [{ path: bytes.path, expected: null, next: bytes }],
        read: (_, offset, length) => peer.read(entry, offset, length),
      });
      if (result.stale.length) throw new Error("Couldn't verify the preserved workspace file.");
    }
    writeTextAtomic(record, JSON.stringify({ path: name, local: source, runner, resolve: null }, null, 2), { mode: 0o600 });
    conflicts.set(name, key);
    return null;
  }

  const persist = () => writeTextAtomic(file, JSON.stringify({ entries: [...base.values()], conflicts: [...conflicts] }), { mode: 0o600 });
  const set = (files: Files, name: string, value: WorkspaceEntry | null) => {
    if (value) files.set(name, value);
    else files.delete(name);
  };

  async function reconcile(fresh: boolean): Promise<WorkspaceSyncResult> {
    let sent = 0;
    let received = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const scanOptions = fresh || attempt > 0 ? { fresh: true } : undefined;
      const [source, target] = await Promise.all([
        local.scan(sourceCursor, scanOptions),
        remote.scan(targetCursor, scanOptions),
      ]);
      if ((!sourceCursor && !source.reset) || (!targetCursor && !target.reset)) throw new Error("Incomplete initial workspace inventory.");
      const excluded = new Set<string>();
      mergeDelta(here, source, pending, excluded, policy);
      mergeDelta(there, target, pending, excluded, policy);
      if (seedRequired) {
        for (const [name, entry] of there) base.set(name, entry);
        // Save the seed before mutating either end, including for an empty folder.
        persist();
        seedRequired = false;
      }
      sourceCursor = source.cursor;
      targetCursor = target.cursor;
      const push: WorkspaceChange[] = [];
      const pull: WorkspaceChange[] = [];
      let changed = first && !saved;
      for (const name of conflicts.keys()) pending.add(name);
      for (const name of pending) {
        if (excluded.has(name)) {
          if (base.delete(name) || conflicts.delete(name)) changed = true;
          continue;
        }
        const a = here.get(name) ?? null;
        const b = there.get(name) ?? null;
        const previous = base.get(name) ?? null;
        if (sameWorkspaceEntry(a, b)) {
          if (!sameWorkspaceEntry(a, previous) || conflicts.has(name)) changed = true;
          set(base, name, a);
          conflicts.delete(name);
        } else if (isPrivateFilePath(name, policy)) {
          // Grants are one-way. A runner must never replace a local credential.
          push.push({ path: name, expected: b, next: a });
        } else if (sameWorkspaceEntry(b, previous)) {
          push.push({ path: name, expected: b, next: a });
        } else if (sameWorkspaceEntry(a, previous) && !conflicts.has(name) && !(first && !saved && !options.fresh)) {
          pull.push({ path: name, expected: a, next: b });
        } else {
          const oldKey = conflicts.get(name);
          const resolution = await conflictChoice(name, a, b);
          if (resolution === "local") push.push({ path: name, expected: b, next: a });
          else if (resolution === "runner") pull.push({ path: name, expected: a, next: b });
          if (oldKey !== conflicts.get(name)) changed = true;
        }
      }
      const stale = new Set<string>();
      const commit = async (changes: WorkspaceChange[], to: WorkspacePeer, from: WorkspacePeer, files: Files) => {
        if (changes.length === 0) return 0;
        const result = await to.apply(changes, from.readerForChanges?.(changes) ?? from.read);
        const applied = new Set(result.applied);
        for (const change of changes) {
          if (!applied.has(change.path)) {
            stale.add(change.path);
            continue;
          }
          changed = true;
          set(files, change.path, change.next);
          set(base, change.path, change.next);
          conflicts.delete(change.path);
        }
        return applied.size;
      };
      sent += await commit(push, remote, local, there);
      received += await commit(pull, local, remote, here);
      if (changed) persist();
      first = false;
      pending.clear();
      if (!stale.size) return { sent, received, conflicts: [...conflicts.keys()], ...(conflicts.size ? { conflictDir } : {}) };
      for (const name of stale) pending.add(name);
    }
    throw new Error("The workspace changed during sync. Retry after the edits settle.");
  }

  return {
    // A watcher can fire well after a pull. Skip its network round trip only
    // when every observed byte and mode still matches the acknowledged copy.
    // Keep the cursor on a mismatch so sync() sees that edit in its own scan.
    async consumeLocalEcho(): Promise<boolean> {
      if (!sourceCursor || flight || pending.size || conflicts.size) return false;
      const cursor = sourceCursor;
      const delta = await local.scan(cursor);
      if (flight || cursor !== sourceCursor || delta.reset || delta.deleted.some((name) => here.has(name))) return false;
      for (const entry of delta.entries) {
        const current = here.get(entry.path);
        if (!current || entry.kind !== current.kind || entry.sha256 !== current.sha256 || entry.textHash !== current.textHash) return false;
      }
      sourceCursor = delta.cursor;
      return true;
    },
    sync(syncOptions?: { fresh?: boolean }): Promise<WorkspaceSyncResult> {
      const fresh = syncOptions?.fresh === true;
      if (!fresh && flight) return flight;
      if (fresh && queuedFresh) return queuedFresh;
      const start = (): Promise<WorkspaceSyncResult> => {
        const run = reconcile(fresh).catch((error) => {
          // Lost replies, interrupted scans and partial commits require both inventories.
          sourceCursor = targetCursor = undefined;
          throw error;
        }).finally(() => {
          if (flight === run) flight = undefined;
        });
        flight = run;
        return run;
      };
      if (flight) {
        const previous = flight;
        const chained = previous.catch(() => undefined).then(() => {
          if (queuedFresh === chained) queuedFresh = undefined;
          return start();
        });
        queuedFresh = chained;
        return chained;
      }
      return start();
    },
    close() {
      local.close();
      remote.close();
    },
  };
}
