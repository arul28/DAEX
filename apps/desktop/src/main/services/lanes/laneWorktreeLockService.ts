import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { markExpected } from "../../../shared/expectedError";
import { ownProcessStartId, writerProcessIsGone } from "../shared/lockFile";
import { pathKey } from "../shared/pathCompare";
import { processWide } from "../shared/processWide";
import type { AdeDb } from "../state/kvDb";
import type { Logger } from "../logging/logger";
import type {
  LaneWorktreeLockBlocker,
  LaneWorktreeLockInfo,
  LaneWorktreeLockOwnerKind,
} from "../../../shared/types";

const DEFAULT_LEASE_MS = 75 * 60_000;

type LaneWorktreeLockRow = {
  worktree_key: string;
  worktree_path: string;
  lane_id: string;
  owner_kind: string;
  owner_pr_id: string | null;
  owner_session_id: string | null;
  owner_proposal_id: string | null;
  owner_label: string;
  token: string;
  created_at: string;
  heartbeat_at: string;
  expires_at: string;
};

type ExpiringLockRow = Pick<LaneWorktreeLockRow, "owner_kind" | "token" | "created_at" | "heartbeat_at" | "expires_at">;

type AcquireLaneWorktreeLockArgs = {
  laneId: string;
  worktreePath: string;
  ownerKind: LaneWorktreeLockOwnerKind;
  ownerLabel: string;
  ownerPrId?: string | null;
  ownerSessionId?: string | null;
  ownerProposalId?: string | null;
  token?: string | null;
  leaseMs?: number;
};

type ReleaseLaneWorktreeLockArgs = {
  token?: string | null;
  ownerKind?: LaneWorktreeLockOwnerKind;
  ownerPrId?: string | null;
  ownerSessionId?: string | null;
  ownerProposalId?: string | null;
};

export class LaneWorktreeLockedError extends Error {
  readonly code = "LANE_WORKTREE_LOCKED";
  readonly blocker: LaneWorktreeLockBlocker;

  constructor(blocker: LaneWorktreeLockBlocker) {
    super(blocker.message);
    this.name = "LaneWorktreeLockedError";
    this.blocker = blocker;
    // Another task holds the lane (a delete, a PR task); the message says to wait for it.
    markExpected(this, "user");
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function resolveCanonicalPath(targetPath: string): string {
  const absolute = path.resolve(targetPath.trim());
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    // Walk up to the deepest existing ancestor so symlinks like `/var` ->
    // `/private/var` still canonicalize even when the worktree folder does not
    // exist yet or was temporarily moved aside.
    const trailingSegments: string[] = [];
    let current = absolute;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      trailingSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync.native(current);
        return path.join(realAncestor, ...trailingSegments);
      } catch {
        // Keep walking upward.
      }
    }
  }
}

function canonicalWorktreePath(worktreePath: string): { key: string; displayPath: string } {
  const canonical = resolveCanonicalPath(worktreePath);
  // On Windows, fold drive-letter and path casing so fallback keys match even
  // when a path cannot be resolved on disk. On POSIX, `realpathSync.native`
  // already preserves canonical on-disk casing used by persisted lock rows.
  const key = process.platform === "win32" ? pathKey(canonical) : canonical;
  return { key, displayPath: canonical };
}

function rowToLock(row: LaneWorktreeLockRow): LaneWorktreeLockInfo {
  return {
    worktreeKey: row.worktree_key,
    worktreePath: row.worktree_path,
    laneId: row.lane_id,
    ownerKind: row.owner_kind as LaneWorktreeLockOwnerKind,
    ownerPrId: row.owner_pr_id,
    ownerSessionId: row.owner_session_id,
    ownerProposalId: row.owner_proposal_id,
    ownerLabel: row.owner_label,
    createdAt: row.created_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

function describeOwner(lock: LaneWorktreeLockInfo): string {
  const label = lock.ownerLabel.trim();
  if (label) return label;
  if (lock.ownerPrId) return `${lock.ownerKind} for PR ${lock.ownerPrId}`;
  if (lock.ownerProposalId) return `${lock.ownerKind} for proposal ${lock.ownerProposalId}`;
  return lock.ownerKind.replace(/_/g, " ");
}

export function formatLaneWorktreeLockBlocker(lock: LaneWorktreeLockInfo): LaneWorktreeLockBlocker {
  const owner = describeOwner(lock);
  const nextAction = lock.ownerKind === "storage_lifecycle"
    ? "Wait for it to finish before changing or restoring this lane."
    : "Wait for it to finish or stop it before starting another PR task.";
  return {
    lock,
    message: `Blocked by ${owner} on this lane. ${nextAction}`,
  };
}

/** The storage locks this process holds now, by token. */
const heldStorageTokens = processWide("laneWorktreeLock.held", () => new Set<string>());

/** A storage lock's token also names the run of the process that holds it: `<token>|<pid>|<start id>`. */
function markedStorageToken(token: string): string {
  return `${token}|${process.pid}|${ownProcessStartId() ?? ""}`;
}

/** A holder writes its heartbeat every minute, so a gone one's lock ends one to two minutes after it stopped. */
const GONE_HOLDER_WAIT_MS = 2 * 60_000;

/**
 * A storage lock whose process is gone (a brain killed in the middle of a
 * delete) holds its lane only until its last heartbeat is two minutes old: a
 * `git worktree remove` that process started runs on without it, and must end
 * before the lane's folder is used again. A cloud computer gives the next brain
 * the same process id, so under its own id this process goes by the locks it
 * knows; that is a new start of the computer, which left no such child. A lock
 * without the mark (an older build's) goes by its lease. The other kinds can
 * outlive a restart, so they always do.
 */
function storageHolderIsGone(row: ExpiringLockRow, atMs: number): boolean {
  if (row.owner_kind !== "storage_lifecycle") return false;
  const [, pidText, startId] = row.token.split("|");
  const pid = Number(pidText);
  if (startId === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return !heldStorageTokens.has(row.token);
  return atMs - Date.parse(row.heartbeat_at) >= GONE_HOLDER_WAIT_MS
    && writerProcessIsGone({ pid, startId: startId || null, createdAtMs: Date.parse(row.created_at) });
}

/** Whether a lock no longer holds its lane: its lease ran out, or its holder is gone. */
export function isExpiredLaneWorktreeLock(row: ExpiringLockRow, atMs: number): boolean {
  const expiresAt = Date.parse(row.expires_at);
  return !Number.isFinite(expiresAt) || expiresAt <= atMs || storageHolderIsGone(row, atMs);
}

function ownerMatches(row: LaneWorktreeLockRow, args: AcquireLaneWorktreeLockArgs): boolean {
  const token = args.token?.trim();
  if (token && row.token === token) return true;
  if (row.owner_kind !== args.ownerKind) return false;
  const requestedPrId = args.ownerPrId ?? null;
  const requestedProposalId = args.ownerProposalId ?? null;
  const requestedSessionId = args.ownerSessionId ?? null;
  if (requestedPrId !== row.owner_pr_id) return false;
  if (requestedProposalId !== row.owner_proposal_id) return false;
  if (requestedSessionId !== row.owner_session_id) return false;
  // Require at least one concrete owner identifier when re-acquiring without a
  // matching token so two anonymous callers with the same `ownerKind` cannot
  // hijack each other's lock.
  return requestedPrId !== null || requestedProposalId !== null || requestedSessionId !== null;
}

export function createLaneWorktreeLockService({
  db,
  logger,
}: {
  db: AdeDb;
  logger?: Pick<Logger, "debug" | "warn"> | null;
}) {
  function getByKey(worktreeKey: string): LaneWorktreeLockRow | null {
    if (process.platform === "win32") {
      return db.get<LaneWorktreeLockRow>(
        "select * from lane_worktree_locks where worktree_key = ? or lower(worktree_key) = ? limit 1",
        [worktreeKey, worktreeKey.toLowerCase()],
      );
    }
    return db.get<LaneWorktreeLockRow>(
      "select * from lane_worktree_locks where worktree_key = ? limit 1",
      [worktreeKey],
    );
  }

  function getByToken(token: string): LaneWorktreeLockRow | null {
    return db.get<LaneWorktreeLockRow>(
      "select * from lane_worktree_locks where token = ? limit 1",
      [token],
    );
  }

  function upsert(args: AcquireLaneWorktreeLockArgs, worktreeKey: string, displayPath: string, token: string, at: string, expiresAt: string): LaneWorktreeLockInfo {
    db.run(
      `insert into lane_worktree_locks (
         worktree_key, worktree_path, lane_id, owner_kind, owner_pr_id,
         owner_session_id, owner_proposal_id, owner_label, token,
         created_at, heartbeat_at, expires_at
       )
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(worktree_key) do update set
         worktree_path = excluded.worktree_path,
         lane_id = excluded.lane_id,
         owner_kind = excluded.owner_kind,
         owner_pr_id = excluded.owner_pr_id,
         owner_session_id = excluded.owner_session_id,
         owner_proposal_id = excluded.owner_proposal_id,
         owner_label = excluded.owner_label,
         token = excluded.token,
         heartbeat_at = excluded.heartbeat_at,
         expires_at = excluded.expires_at`,
      [
        worktreeKey,
        displayPath,
        args.laneId,
        args.ownerKind,
        args.ownerPrId ?? null,
        args.ownerSessionId ?? null,
        args.ownerProposalId ?? null,
        args.ownerLabel,
        token,
        at,
        at,
        expiresAt,
      ],
    );
    const row = getByKey(worktreeKey);
    if (!row) throw new Error("Failed to persist lane worktree lock.");
    return rowToLock(row);
  }

  function sweepExpired(): number {
    const atMs = Date.now();
    const rows = db.all<LaneWorktreeLockRow>("select * from lane_worktree_locks")
      .filter((row) => isExpiredLaneWorktreeLock(row, atMs));
    if (rows.length === 0) return 0;
    // Only as it was read: another process may have taken the lane, or its holder renewed the lock, since.
    for (const row of rows) {
      db.run(
        "delete from lane_worktree_locks where worktree_key = ? and token = ? and heartbeat_at = ?",
        [row.worktree_key, row.token, row.heartbeat_at],
      );
    }
    logger?.debug?.("lane_worktree_lock.swept_expired", { count: rows.length });
    return rows.length;
  }

  function acquire(args: AcquireLaneWorktreeLockArgs): { token: string; lock: LaneWorktreeLockInfo } {
    const laneId = args.laneId.trim();
    const ownerLabel = args.ownerLabel.trim();
    if (!laneId) throw new Error("laneId is required");
    if (!args.worktreePath.trim()) throw new Error("worktreePath is required");
    if (!ownerLabel) throw new Error("ownerLabel is required");

    const { key, displayPath } = canonicalWorktreePath(args.worktreePath);
    const leaseMs = Math.max(60_000, args.leaseMs ?? DEFAULT_LEASE_MS);
    const atMs = Date.now();
    const at = new Date(atMs).toISOString();
    const expiresAt = new Date(atMs + leaseMs).toISOString();

    db.run("begin immediate");
    try {
      const existing = getByKey(key);
      if (existing && isExpiredLaneWorktreeLock(existing, atMs)) {
        db.run("delete from lane_worktree_locks where worktree_key = ?", [existing.worktree_key]);
      } else if (existing && !ownerMatches(existing, args)) {
        const blocker = formatLaneWorktreeLockBlocker(rowToLock(existing));
        db.run("commit");
        throw new LaneWorktreeLockedError(blocker);
      } else if (existing && existing.worktree_key !== key) {
        // Migrate a legacy mixed-case Windows row to the normalized lowercase key
        // inside the same transaction so only one canonical row exists.
        db.run("delete from lane_worktree_locks where worktree_key = ?", [existing.worktree_key]);
      }

      const token = existing && !isExpiredLaneWorktreeLock(existing, atMs) && ownerMatches(existing, args)
        ? existing.token
        : args.ownerKind === "storage_lifecycle"
          ? markedStorageToken(args.token?.trim() || randomUUID())
          : (args.token?.trim() || randomUUID());
      const lock = upsert(
        { ...args, laneId, ownerLabel },
        key,
        displayPath,
        token,
        existing && ownerMatches(existing, args) ? existing.created_at : at,
        expiresAt,
      );
      db.run("commit");
      if (args.ownerKind === "storage_lifecycle") heldStorageTokens.add(token);
      return { token, lock };
    } catch (error) {
      if (!(error instanceof LaneWorktreeLockedError)) {
        try { db.run("rollback"); } catch { /* noop */ }
      }
      throw error;
    }
  }

  function heartbeat(token: string, leaseMs: number = DEFAULT_LEASE_MS): LaneWorktreeLockInfo | null {
    const normalizedToken = token.trim();
    if (!normalizedToken) return null;
    const row = getByToken(normalizedToken);
    if (!row) return null;
    const atMs = Date.now();
    if (isExpiredLaneWorktreeLock(row, atMs)) {
      db.run("delete from lane_worktree_locks where token = ?", [normalizedToken]);
      return null;
    }
    const at = new Date(atMs).toISOString();
    const expiresAt = new Date(atMs + Math.max(60_000, leaseMs)).toISOString();
    db.run(
      "update lane_worktree_locks set heartbeat_at = ?, expires_at = ? where token = ?",
      [at, expiresAt, normalizedToken],
    );
    const updated = getByToken(normalizedToken);
    return updated ? rowToLock(updated) : null;
  }

  function attachSession(token: string, sessionId: string): LaneWorktreeLockInfo | null {
    const normalizedToken = token.trim();
    const normalizedSessionId = sessionId.trim();
    if (!normalizedToken || !normalizedSessionId) return null;
    db.run(
      "update lane_worktree_locks set owner_session_id = ?, heartbeat_at = ? where token = ?",
      [normalizedSessionId, nowIso(), normalizedToken],
    );
    const row = getByToken(normalizedToken);
    return row ? rowToLock(row) : null;
  }

  function release(args: ReleaseLaneWorktreeLockArgs): number {
    const token = args.token?.trim();
    if (token) {
      heldStorageTokens.delete(token);
      const count = db.get<{ count: number }>(
        "select count(1) as count from lane_worktree_locks where token = ?",
        [token],
      )?.count ?? 0;
      db.run("delete from lane_worktree_locks where token = ?", [token]);
      return count;
    }
    const clauses: string[] = [];
    const params: Array<string | null> = [];
    if (args.ownerKind) {
      clauses.push("owner_kind = ?");
      params.push(args.ownerKind);
    }
    if (args.ownerPrId !== undefined) {
      clauses.push("owner_pr_id is ?");
      params.push(args.ownerPrId ?? null);
    }
    if (args.ownerSessionId !== undefined) {
      clauses.push("owner_session_id is ?");
      params.push(args.ownerSessionId ?? null);
    }
    if (args.ownerProposalId !== undefined) {
      clauses.push("owner_proposal_id is ?");
      params.push(args.ownerProposalId ?? null);
    }
    if (clauses.length === 0) return 0;
    const count = db.get<{ count: number }>(
      `select count(1) as count from lane_worktree_locks where ${clauses.join(" and ")}`,
      params,
    )?.count ?? 0;
    db.run(`delete from lane_worktree_locks where ${clauses.join(" and ")}`, params);
    return count;
  }

  function getActiveForLane(laneId: string): LaneWorktreeLockInfo[] {
    sweepExpired();
    return db.all<LaneWorktreeLockRow>(
      "select * from lane_worktree_locks where lane_id = ? order by heartbeat_at desc",
      [laneId.trim()],
    ).map(rowToLock);
  }

  return {
    acquire,
    heartbeat,
    attachSession,
    release,
    sweepExpired,
    getActiveForLane,
  };
}

export type LaneWorktreeLockService = ReturnType<typeof createLaneWorktreeLockService>;
