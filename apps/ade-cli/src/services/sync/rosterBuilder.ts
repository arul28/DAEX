import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { runWithConcurrency } from "../../../../desktop/src/shared/concurrency";
import { ADE_DIR_NAMES } from "../../../../desktop/src/shared/adeDirNames";
import { resolveAdeLayout, type AdeLayoutPaths } from "../../../../desktop/src/shared/adeLayout";
import { folderIsNotAnswering, folderReadGuard } from "../projects/projectFolderPresence";
import { withScopeSnapshot } from "../projects/scopeSnapshot";
import { publicAccountProjectFields } from "../projects/publicProjectRecord";
import { normalizeGitRemoteIdentity } from "../../../../desktop/src/shared/crossMachineHandoff";
import { pathKey, pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { normalizeSessionStatusNote } from "../../../../desktop/src/shared/sessionStatusNote";
import { parseSessionWorkGroupJson } from "../../../../desktop/src/shared/workGroups";
import { parseSessionLeadConfigJson } from "../../../../desktop/src/shared/lead";
import { normalizeSessionActivityReport } from "../../../../desktop/src/shared/sessionActivity";
import {
  backgroundWorkFromSummary,
  isPersistedTurnFailureCurrent,
  isSessionSnoozed,
  lanePrWaitingReason,
} from "../../../../desktop/src/shared/sessionCanonicalState";
import type {
  AgentChatLogState,
  SyncRosterChat,
  SyncRosterChatStatus,
  SyncRosterLane,
  SyncRosterProject,
} from "../../../../desktop/src/shared/types";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AgentChatSpawnKind } from "../../../../desktop/src/shared/types/chat";
import type { SessionActivePrWatch } from "../../../../desktop/src/shared/prWatch";
import type { SessionToolUse } from "../../../../desktop/src/shared/sessionToolUse";
import { NOT_A_VERIFY_LANE_SQL } from "../../../../desktop/src/shared/laneCreator";
import { spawnTakeoverMark } from "../../../../desktop/src/shared/sessionSpawnNesting";
import {
  SESSIONS_INVALIDATED_SESSION_ID,
  isTrackedAgentCliToolType,
  type TerminalRuntimeState,
  type TerminalSessionStatus,
  type TerminalToolType,
} from "../../../../desktop/src/shared/types/sessions";
import { resolveReadableHistoryPath } from "../../../../desktop/src/main/services/storage/historyCompression";
import {
  hasTable,
  openReadOnlyDatabase,
} from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { cloudComputerIsForMainCheckout } from "../../../../desktop/src/main/services/adeCloud/cloudComputerLaneHold";
import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { assertStorageAnswering, unansweringRootOf } from "../../../../desktop/src/main/services/state/unansweringRoots";
import { readRosterDbOffThread } from "./rosterDiskReaderWorker";
import type { EventBuffer } from "../../eventBuffer";
import type { SyncForeignChatTranscriptResolver } from "./syncHostService";

// The roster opens each project's `.ade/ade.db` read-only with `node:sqlite`
// (`openReadOnlyDatabase`) — NO cr-sqlite, NO runtime boot — so an
// all-projects feed never has to activate every project.

const PREVIEW_MAX_CHARS = 120;

// getIfBooted may return a promise that is still pending for a mid-boot scope
// (its JSDoc allows "currently-booting"). The roster runs on the brain event
// loop (~1Hz) and fans out across every project with Promise.all, so an
// unbounded await on one slow/stuck boot would stall the whole snapshot for
// every subscribed phone. Cap the overlay wait and degrade to disk-only
// fidelity for that project this cycle.
const ROSTER_BOOT_OVERLAY_TIMEOUT_MS = 250;

// --- Narrow structural inputs (the concrete ProjectRegistry / ----------------
// ProjectScopeRegistry satisfy these; keeping them structural lets the unit
// tests seed a project dir + a stub scope registry without a runtime). --------

export type RosterProjectRecord = {
  projectId: string;
  rootPath: string;
  displayName: string;
  /**
   * Raw `origin` URL the project registry captured when the project was
   * registered (it re-reads only while unset), so the roster never spawns git.
   */
  gitOriginUrl?: string | null;
  lastOpenedAt: number;
  catalogVisibility: "recent" | "system";
  /** The account project link (`publicProjectRecord` decides who sees it). */
  accountProjectId?: string;
  accountProjectUserId?: string;
  githubRepoId?: number;
};

export type RosterProjectRegistry = {
  list(): RosterProjectRecord[];
  /** The Brain probes folders before reading their Git metadata. */
  listForRpc?(): Promise<RosterProjectRecord[]>;
};

export type RosterLiveSession = {
  sessionId: string;
  status: "active" | "idle" | "ended";
  /** Set on a side chat so the roster skips it without a redundant sidecar read. */
  sideChatParentSessionId?: string | null;
  /** Set on a DAEX Verify reviewer, which the roster skips too. */
  verifyRunId?: string | null;
  /** The main chat's side chat (`shared/sideChat.ts`); the side chat itself is never a roster row. */
  sideChatSessionId?: string | null;
  /** How far that side chat is behind the main chat. */
  sideChatTurnsBehind?: number;
  /** That side chat is answering now. */
  sideChatAnswering?: boolean;
  awaitingInput?: boolean;
  openCodeRecovery?: SyncRosterChat["openCodeRecovery"];
  inheritedUnattended?: true;
  provider?: string | null;
  model?: string | null;
  lastActivityAt?: string | null;
  startedAt?: string | null;
  /**
   * Provider-reported background tasks still running after the foreground turn
   * ended. `AgentChatSessionSummary` already carries this; the roster reads it
   * so a chat whose subagents are still working is not reported as idle.
   */
  activeBackgroundTaskCount?: number | null;
  backgroundWork?: SyncRosterChat["backgroundWork"];
  backgroundWorkSince?: string | null;
  /** The chat's next scheduled wake, if one is parked. */
  nextWakeAt?: string | null;
  /** Human-readable purpose of that next scheduled wake, if known. */
  nextWakePurpose?: string | null;
  /** Live Jev coordinator verdict when waiting on own launched work. */
  awaitingOwnWorkAt?: string | null;
  /** The tools the chat uses now (`AgentChatSessionSummary.toolUse`) and its running turn's start. */
  toolUse?: SessionToolUse[] | null;
  currentTurnStartedAt?: string | null;
  /** Live foreground turn open-work count (`0` enables 5m silent-turn stall detection). */
  turnOpenWorkCount?: number | null;
  /** The chat's live PR watches: it reads running between wakes, like the Work row. */
  activePrWatch?: SessionActivePrWatch | null;
  usageLimitResume?: SyncRosterChat["usageLimitResume"] | null;
  /**
   * Set on CTO/identity chats. Identity sessions are deliberately omitted from
   * the normal project roster, but this marker remains available as a
   * defensive signal for older or alternate roster producers.
   */
  identityKey?: string | null;
  /** Spawn lineage, so a client can file a child chat under its parent. */
  spawnKind?: AgentChatSpawnKind | null;
  orchestrationParentSessionId?: string | null;
  launchedBySessionId?: string | null;
  reportingTakenOver?: boolean;
  /** Inline chatLogV2 freshness so the roster skips per-row `getChatLogState` calls. */
  chatLogState?: AgentChatLogState | null;
  /** True when the live service already resolved every sidecar field for this row. */
  sidecarResolved?: true;
};

/** A roster chat with the optional identity marker retained for compatibility. */
export type RosterChat = SyncRosterChat;

export type RosterAgentChatService = {
  listSessions(
    laneId?: string,
    options?: { includeArchived?: boolean; includeIdentity?: boolean },
  ): Promise<RosterLiveSession[]>;
  /** Lightweight roster-specific live projection; skips full summary hydration & sidecar re-reads. */
  listRosterLiveSessions?(): Promise<RosterLiveSession[]>;
  getRosterWorkInMemory?(sessionId: string): { laneId: string; awaitingInput: boolean; lastActivityAt: string } | null;
  /** chatLogV2 freshness for a chat; live counter for loaded sessions. */
  getChatLogState?(sessionId: string): AgentChatLogState | null;
};

export type RosterPtyService = {
  getSignInNeed?(sessionId: string): { since: string } | null;
  hasLivePty(sessionId: string): boolean;
  /**
   * The live turn of a tracked agent CLI. With an exact source (the CLI's own
   * hooks or OSC reports) its phase is the row's status; a heuristic one is
   * not trusted over "a live terminal is running".
   */
  getTrackedCliTurn?(sessionId: string): {
    phase: "working" | "idle" | "needs-input";
    source: string;
    /** Agents the CLI reported still running after its turn ended (Claude hooks). */
    backgroundAgentCount?: number;
  } | null;
  /**
   * The terminal's runtime state, the one this machine's own Work list reads.
   * A plain shell publishes it, so it reads the same on every computer.
   */
  getRuntimeState?(sessionId: string, fallbackStatus: TerminalSessionStatus): TerminalRuntimeState;
};

/** A terminal with no agent in it: a shell the user types into. */
function isRosterPlainShellToolType(toolType: string | null | undefined): boolean {
  const raw = normalizedToolType(toolType);
  return raw === "" || raw === "shell" || raw === "terminal";
}

export type RosterBootedScope = {
  runtime: {
    agentChatService?: RosterAgentChatService | null;
    eventBuffer?: Pick<EventBuffer, "subscribe">;
    ptyService?: RosterPtyService | null;
    /** The booted project's own open database (statements are kept prepared). */
    db?: RosterLiveDb | null;
  };
};

/** The read half of the project database a booted scope already holds open. */
export type RosterLiveDb = {
  all<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: Array<string | number | null>): T[];
};

export type RosterScopeRegistry = {
  /** Non-booting lookup; null when the project is not currently booted. */
  getIfBooted(projectId: string, until?: AbortSignal): Promise<RosterBootedScope> | null;
  /** A project refused as too slow to open: its folder is not read here. */
  isOpenBlocked(projectId: string): boolean;
};

export type BuildRosterSnapshotArgs = {
  projectRegistry: RosterProjectRegistry;
  scopeRegistry: RosterScopeRegistry;
  /** The host's own project is always booted — included with live fidelity. */
  hostProjectId?: string | null;
  /**
   * The account signed in on this machine. A project's account project id
   * goes on its roster row only for that account (`publicProjectRecord`).
   * Absent: no row carries one.
   */
  accountUserId?: () => string | null;
  logger?: Pick<Logger, "warn"> | null;
};

// --- Raw DB row shapes -------------------------------------------------------

type LaneRow = {
  id: string;
  name: string;
  color: string | null;
  icon: string | null;
  lane_type: string | null;
  branch_ref: string | null;
  worktree_path: string | null;
  attached_root_path: string | null;
  status: string | null;
  archived_at: string | null;
  created_at: string | null;
};

type TerminalSessionRow = {
  id: string;
  lane_id: string;
  chat_session_id: string | null;
  tool_type: string | null;
  title: string | null;
  status: string | null;
  ended_at: string | null;
  last_output_preview: string | null;
  last_output_at: string | null;
  pinned: number | null;
  exit_code: number | null;
  started_at: string | null;
  settled_at: string | null;
  status_note: string | null;
  work_group_json: string | null;
  lead_json: string | null;
  activity_status_json: string | null;
  activity_status_changed_at: string | null;
  attention_requested_at: string | null;
  attention_message: string | null;
  last_turn_failed_at: string | null;
  snoozed_until: string | null;
  snoozed_at: string | null;
  /** Tracked CLI rows keep their spawn lineage here; chats keep it in their sidecar. */
  resume_metadata_json: string | null;
};

type PullRequestRow = {
  lane_id: string;
  state: string;
  checks_status: string | null;
  review_status: string | null;
};

type DiskProjectData = {
  lanes: LaneRow[];
  chats: TerminalSessionRow[];
  /** Lane id → why a running session there waits on its PR. */
  prWaitingReasonByLaneId: Map<string, "ci" | "review">;
};

// --- Helpers -----------------------------------------------------------------

function normalizePath(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? path.resolve(trimmed) : null;
}

// TTL-cached lane worktree existence check so 1 Hz / frequent roster rebuilds
// on booted projects don't run synchronous `fs.existsSync` for every lane on
// every pass. Keyed via `pathKey()` for Windows/macOS case-insensitive parity,
// stamped with monotonic `performance.now()`, and invalidated explicitly on
// lane mutations.
const LANE_EXISTS_CACHE_TTL_MS = 12_000;
const LANE_EXISTS_CACHE_MAX = 2_000;
const laneExistsCache = new Map<string, { exists: boolean; at: number }>();

export function invalidateLaneExistsCache(): void {
  laneExistsCache.clear();
}

function pathExistsCached(candidate: string): boolean {
  const key = pathKey(candidate);
  const nowMono = performance.now();
  const cached = laneExistsCache.get(key);
  if (cached && nowMono - cached.at < LANE_EXISTS_CACHE_TTL_MS) return cached.exists;
  const exists = fs.existsSync(candidate);
  laneExistsCache.delete(key);
  laneExistsCache.set(key, { exists, at: nowMono });
  if (laneExistsCache.size > LANE_EXISTS_CACHE_MAX) {
    const oldest = laneExistsCache.keys().next().value;
    if (oldest !== undefined) laneExistsCache.delete(oldest);
  }
  return exists;
}

// A lane is renderable only if its worktree still exists on disk — mirrors the
// desktop's recentProjectSummary.ts (its `countedLane` + `laneExistsOnDisk`
// pair) so the roster never advertises lanes whose worktree was deleted out
// from under ADE.
function laneExistsOnDisk(row: LaneRow, projectRoot: string): boolean {
  if ((row.lane_type ?? "").trim() === "primary") {
    const normalizedRoot = normalizePath(projectRoot);
    return normalizedRoot ? pathExistsCached(normalizedRoot) : false;
  }
  const candidate = normalizePath(row.worktree_path) ?? normalizePath(row.attached_root_path);
  return candidate ? pathExistsCached(candidate) : false;
}

/**
 * The tool type of one session, read from a project's database on disk, or
 * null when the project has no such session (or no readable database).
 *
 * Answers "does this project own that chat" for a project whose runtime is not
 * loaded, so an unknown chat id is checked against each project's database
 * without booting a runtime per project.
 */
export function readSessionToolTypeFromDisk(projectRoot: string, sessionId: string): string | null {
  const dbPath = resolveAdeLayout(projectRoot).dbPath;
  if (!fs.existsSync(dbPath)) return null;
  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(dbPath);
    db.exec("PRAGMA busy_timeout = 250");
    if (!hasTable(db, "terminal_sessions")) return null;
    const row = db
      .prepare("select tool_type from terminal_sessions where id = ? limit 1")
      .get<{ tool_type?: string | null }>(sessionId);
    return typeof row?.tool_type === "string" ? row.tool_type : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function truncatePreview(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > PREVIEW_MAX_CHARS
    ? `${trimmed.slice(0, PREVIEW_MAX_CHARS - 1)}…`
    : trimmed;
}

function latestActivityTimestamp(...values: Array<string | null | undefined>): string | null {
  let latest: { value: string; timestamp: number } | null = null;
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) continue;
    const timestamp = Date.parse(trimmed);
    if (!Number.isFinite(timestamp)) {
      if (!latest) latest = { value: trimmed, timestamp: Number.NEGATIVE_INFINITY };
      continue;
    }
    if (!latest || timestamp > latest.timestamp) {
      latest = { value: trimmed, timestamp };
    }
  }
  return latest?.value ?? null;
}

function normalizedToolType(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isRosterTopLevelToolType(toolType: string | null | undefined): boolean {
  const raw = normalizedToolType(toolType);
  if (!raw) return false;
  if (raw === "codex-chat" || raw === "claude-chat" || raw === "opencode-chat" || raw === "cursor") {
    return true;
  }
  return raw.endsWith("-chat");
}

function normalizedParentSessionId(row: TerminalSessionRow): string | null {
  const parentId = row.chat_session_id?.trim() ?? "";
  if (!parentId || parentId === row.id) return null;
  return parentId;
}

function desktopVisibleRosterRows(rows: TerminalSessionRow[], visibleLaneIds: Set<string>): TerminalSessionRow[] {
  const scopedRows = rows.filter((row) => visibleLaneIds.has(row.lane_id));
  const topLevelIds = new Set(
    scopedRows
      .filter((row) => isRosterTopLevelToolType(row.tool_type))
      .map((row) => row.id),
  );

  return scopedRows.filter((row) => {
    if (isRosterTopLevelToolType(row.tool_type)) return true;
    const parentId = normalizedParentSessionId(row);
    if (parentId != null) return topLevelIds.has(parentId);
    // Standalone CLI session (tracked terminal with no chat parent): a real
    // roster entry whether it is live or ended — the hub must list every CLI
    // session, not just agent chats.
    return true;
  }).map((row) => (
    // A Lead is never settled or snoozed. Its own computer clears an older row
    // at startup (`reopenSettledLeads`); one it has not opened yet still says so.
    row.lead_json && (row.settled_at || row.snoozed_until) && parseSessionLeadConfigJson(row.lead_json)
      ? { ...row, settled_at: null, snoozed_until: null, snoozed_at: null }
      : row
  ));
}

/** A project with nothing to show; a fresh object each call. */
const emptyDiskProject = (): DiskProjectData => ({ lanes: [], chats: [], prWaitingReasonByLaneId: new Map() });

// Checkpointing a WAL can change rows without changing the database header
// or size. Two checkpoints within a filesystem tick can even share a stamp.
// Keep a recent read only for SQLITE_BUSY fallback until a settled scan succeeds.
const DISK_DB_SETTLE_MS = 2_000;
const diskProjectCache = new Map<string, { available: () => boolean; signature: string | null; at: number; expiresAt: number; data: DiskProjectData }>();
/**
 * Upper bound on trusting a freshness signature alone (5 minutes), plus up to
 * 60 s of deterministic per-project jitter so N unbooted projects never expire
 * simultaneously in a thundering herd (ADE-BRAIN-A0).
 */
const DISK_PROJECT_CACHE_MAX_AGE_MS = 5 * 60_000;
const DISK_PROJECT_CACHE_JITTER_MS = 60_000;

function diskProjectCacheTtlMs(dbPath: string): number {
  let hash = 2166136261;
  for (let i = 0; i < dbPath.length; i += 1) {
    hash ^= dbPath.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return DISK_PROJECT_CACHE_MAX_AGE_MS + ((hash >>> 0) % DISK_PROJECT_CACHE_JITTER_MS);
}

// Sample before the read so a concurrent write cannot label older rows with
// a newer signature. A null signature never becomes reusable just by aging.
async function readSqliteFreshnessSignature(
  dbPath: string,
  scanStartedAt: number,
): Promise<{ dbInode: string; signature: string | null } | null> {
  let dbStat: fs.BigIntStats;
  try {
    dbStat = await fsp.stat(dbPath, { bigint: true });
  } catch {
    return null;
  }
  const dbInode = String(dbStat.ino);
  const settledBefore = scanStartedAt - DISK_DB_SETTLE_MS;
  if (!statHasInode(dbStat.ino) || Number(dbStat.mtimeMs) > settledBefore) return { dbInode, signature: null };
  const dbIdentity = `${dbInode}:${dbStat.size}:${dbStat.mtimeNs}:${dbStat.ctimeNs}`;
  let dbHeaderSig = "0:0";
  if (dbStat.size >= 44n) {
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(dbPath, "r");
      const header = Buffer.allocUnsafe(44);
      const { bytesRead } = await fh.read(header, 0, 44, 0);
      if (bytesRead >= 44) {
        dbHeaderSig = `${header.readUInt32BE(24)}:${header.readUInt32BE(40)}`;
      }
    } catch {
      // Unreadable header: fall back to stat identity alone.
    } finally {
      await fh?.close().catch(() => undefined);
    }
  }

  const walPath = `${dbPath}-wal`;
  let walSig = "-";
  try {
    const walStat = await fsp.stat(walPath, { bigint: true });
    // A 0-byte WAL carries no frames and can be created by a read-only open of
    // a cleanly-checkpointed WAL database; treat it identically to absent WAL
    // so the very next scan hits the freshness cache.
    if (walStat.size > 0n) {
      if (!statHasInode(walStat.ino) || Number(walStat.mtimeMs) > settledBefore || walStat.size < 32n) {
        return { dbInode, signature: null };
      }
      const walIdentity = `${walStat.ino}:${walStat.size}:${walStat.mtimeNs}:${walStat.ctimeNs}`;
      let walBytesSig = "";
      let walFh: fsp.FileHandle | null = null;
      try {
        walFh = await fsp.open(walPath, "r");
        const walHeader = Buffer.allocUnsafe(32);
        const { bytesRead } = await walFh.read(walHeader, 0, 32, 0);
        if (bytesRead >= 32) {
          // Bytes 16..31 contain salt-1, salt-2, and header checksum.
          walBytesSig = walHeader.subarray(16, 32).toString("hex");
        }
        if (walStat.size > 32n) {
          const tail = Buffer.allocUnsafe(8);
          const tailRead = await walFh.read(tail, 0, 8, Number(walStat.size - 8n));
          if (tailRead.bytesRead > 0) {
            walBytesSig += `:${tail.subarray(0, tailRead.bytesRead).toString("hex")}`;
          }
        }
      } catch {
        // Best-effort WAL header/tail read.
      } finally {
        await walFh?.close().catch(() => undefined);
      }
      walSig = walBytesSig ? `${walIdentity}:${walBytesSig}` : walIdentity;
    }
  } catch {
    // No WAL file present.
  }

  return { dbInode, signature: `${dbIdentity}:${dbHeaderSig}|${walSig}` };
}

function isTransientSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown; errcode?: unknown }).code;
  const errstr = (error as { errstr?: unknown }).errstr;
  const message = error instanceof Error ? error.message : String(error);
  return code === "SQLITE_BUSY"
    || code === "SQLITE_LOCKED"
    || errstr === "database is locked"
    || errstr === "database table is locked"
    || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

type DiskProjectReadResult =
  | { kind: "ok"; data: DiskProjectData }
  | { kind: "busy" }
  | { kind: "error" };

// A signature probe or worker read can outlive the entry. Another scan can
// also replace or evict it while we wait, so look it up at the point of use.
function unexpiredDiskProject(dbPath: string) {
  const cached = diskProjectCache.get(dbPath);
  const now = Date.now();
  return cached && cached.available() && now >= cached.at && now < cached.expiresAt ? cached : undefined;
}

/**
 * Read a project's lanes + chat sessions straight off disk (read-only). Never
 * throws: a missing, locked, or schema-shifted DB yields empty lanes/chats so
 * the project still appears in the roster (just without rows).
 */
async function readProjectFromDisk(
  { projectRoot, dbPath }: AdeLayoutPaths,
  current: () => boolean,
  logger?: Pick<Logger, "warn"> | null,
): Promise<DiskProjectData> {
  // Check unanswering storage roots BEFORE any async `fsp.stat`/`fsp.open`
  // (which bypass the Brain's `statSync` wrapper) so a hung drive never stalls
  // the roster.
  try {
    assertStorageAnswering(dbPath);
  } catch (error) {
    if (current()) {
      diskProjectCache.delete(dbPath);
      diskDbSchemaCache.delete(dbPath);
    }
    logger?.warn?.("sync_host.roster_project_read_failed", {
      projectRoot,
      error: error instanceof Error ? error.message : String(error),
    });
    return emptyDiskProject();
  }
  const available = folderReadGuard(projectRoot);
  const scanStartedAt = Date.now();
  const freshness = await readSqliteFreshnessSignature(dbPath, scanStartedAt);
  if (!available()) return emptyDiskProject();
  if (freshness === null) {
    if (current()) {
      diskProjectCache.delete(dbPath);
      diskDbSchemaCache.delete(dbPath);
    }
    return emptyDiskProject();
  }
  const { dbInode, signature } = freshness;
  const cached = unexpiredDiskProject(dbPath);
  if (signature !== null && cached?.signature === signature) return cached.data;
  const readResult = await readProjectFromDiskUncached(dbPath, dbInode, projectRoot, current, logger);
  if (!available()) return emptyDiskProject();
  if (readResult.kind === "ok") {
    if (!current()) return readResult.data;
    diskProjectCache.set(dbPath, {
      available,
      signature,
      at: scanStartedAt,
      expiresAt: scanStartedAt + diskProjectCacheTtlMs(dbPath),
      data: readResult.data,
    });
    return readResult.data;
  }
  // Only preserve a non-expired cached snapshot on transient SQLITE_BUSY /
  // SQLITE_LOCKED contention; corrupt or unreadable DBs must evict stale rows.
  if (readResult.kind === "busy") {
    const fallback = unexpiredDiskProject(dbPath);
    if (fallback) return fallback.data;
  }
  if (current()) {
    diskProjectCache.delete(dbPath);
    if (readResult.kind === "error") diskDbSchemaCache.delete(dbPath);
  }
  return emptyDiskProject();
}

/** How {@link readProjectRows} reads: a read-only file connection, or a booted scope's own database. */
type ProjectRowSource = {
  all<T>(sql: string): T[];
};

/** Cached table presence + projection SQL per project database schema. */
type CachedDbSchema = {
  hasLanes: boolean;
  /** `lanes` records who made each lane (`created_by_json`), so Verify's can be left out. */
  hasLaneCreator: boolean;
  hasTerminalSessions: boolean;
  hasPullRequests: boolean;
  terminalSessionSelectSql: string | null;
};
const liveDbSchemaCache = new WeakMap<RosterLiveDb, CachedDbSchema>();

/**
 * Cached table presence + projection SQL per on-disk project DB path, keyed by
 * the file's inode and SQLite's `PRAGMA schema_version` (which increments on
 * every DDL change). Avoids repeating 3x `sqlite_master` scans + `pragma
 * table_info` on every disk cache miss in the 1 Hz roster loop
 * (ADE-BRAIN-A0 / ADE-BRAIN-9R).
 */
const DISK_DB_SCHEMA_CACHE_MAX_ENTRIES = 256;
const diskDbSchemaCache = new Map<string, { available: () => boolean; inode: string; schemaVersion: number; schema: CachedDbSchema }>();

/** Cap how long a read-only roster probe may block the brain loop on SQLITE_BUSY. */
const ROSTER_DISK_READ_BUSY_TIMEOUT_MS = 250;

function readDbSchema(source: ProjectRowSource): CachedDbSchema {
  const present = new Set(
    source
      .all<{ name?: string }>(
        "select name from sqlite_master where type = 'table' and name in ('lanes', 'terminal_sessions', 'pull_requests')",
      )
      .map((row) => row.name),
  );
  const hasLanes = present.has("lanes");
  const hasLaneCreator = hasLanes
    && source.all<{ name?: string }>("pragma table_info(lanes)").some((row) => row.name === "created_by_json");
  const hasTerminalSessions = present.has("terminal_sessions");
  const hasPullRequests = present.has("pull_requests");
  const terminalSessionSelectSql = hasTerminalSessions
    ? buildTerminalSessionSelectSql(
        new Set(source.all<{ name?: string }>("pragma table_info(terminal_sessions)").map((row) => row.name)),
      )
    : null;
  return { hasLanes, hasLaneCreator, hasTerminalSessions, hasPullRequests, terminalSessionSelectSql };
}

function rememberDiskDbSchema(
  projectRoot: string,
  dbPath: string,
  inode: string,
  schemaVersion: number,
  schema: CachedDbSchema,
): void {
  diskDbSchemaCache.delete(dbPath);
  diskDbSchemaCache.set(dbPath, { available: folderReadGuard(projectRoot), inode, schemaVersion, schema });
  if (diskDbSchemaCache.size > DISK_DB_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldest = diskDbSchemaCache.keys().next().value;
    if (oldest !== undefined) diskDbSchemaCache.delete(oldest);
  }
}

function buildTerminalSessionSelectSql(sessionColumns: ReadonlySet<string | undefined>): string {
  const col = (name: string) => (sessionColumns.has(name) ? name : `null as ${name}`);
  return `
    select id, lane_id, ${col("chat_session_id")}, tool_type, title, status, ended_at, last_output_preview,
           last_output_at, pinned, exit_code, started_at,
           ${col("settled_at")}, ${col("status_note")}, ${col("work_group_json")}, ${col("lead_json")}, ${col("activity_status_json")}, ${col("activity_status_changed_at")}, ${col("attention_requested_at")},
           ${col("attention_message")}, ${col("last_turn_failed_at")},
           ${col("snoozed_until")}, ${col("snoozed_at")}, ${col("resume_metadata_json")}
    from terminal_sessions
    where archived_at is null
  `;
}

/** The roster's rows of one project database; throws what the source throws. */
function readProjectRows(source: ProjectRowSource, schema: CachedDbSchema): DiskProjectData {
  if (!schema.hasLanes) return emptyDiskProject();

  const lanes = source
    .all<LaneRow>(
      `
        select id, name, color, icon, lane_type, branch_ref,
               worktree_path, attached_root_path, status, archived_at, created_at
        from lanes
        where coalesce(status, 'active') != 'archived'
          and archived_at is null
          ${schema.hasLaneCreator ? `and ${NOT_A_VERIFY_LANE_SQL}` : ""}
      `,
    );

  const chats = schema.hasTerminalSessions && schema.terminalSessionSelectSql
    ? source.all<TerminalSessionRow>(schema.terminalSessionSelectSql)
    : [];

  const prWaitingReasonByLaneId = new Map<string, "ci" | "review">();
  if (schema.hasPullRequests) {
    const prsByLaneId = new Map<string, Array<{
      state: string;
      checksStatus: string | null;
      reviewStatus: string | null;
    }>>();
    const rows = source
      .all<PullRequestRow>(
        `
          select lane_id, state, checks_status, review_status
          from pull_requests
          where state in ('open', 'draft')
        `,
      );
    for (const row of rows) {
      const list = prsByLaneId.get(row.lane_id) ?? [];
      list.push({
        state: row.state,
        checksStatus: row.checks_status,
        reviewStatus: row.review_status,
      });
      prsByLaneId.set(row.lane_id, list);
    }
    for (const [laneId, prs] of prsByLaneId) {
      const reason = lanePrWaitingReason(prs);
      if (reason) prWaitingReasonByLaneId.set(laneId, reason);
    }
  }

  return { lanes, chats, prWaitingReasonByLaneId };
}

/**
 * The same rows from a booted project's own open database. The file read
 * opens a new connection and parses the whole schema (about 450 tables) each
 * time its cache misses, and an open project writes often enough (device
 * stamps, activity) that it misses on most 30 s attention beats. The scope's
 * connection is already open and keeps its statements prepared, so this costs
 * the queries alone. Null on any failure, so the caller reads the file.
 */
function readProjectFromLiveDb(db: RosterLiveDb, logger?: Pick<Logger, "warn"> | null): DiskProjectData | null {
  try {
    const source: ProjectRowSource = {
      all: <T>(sql: string) => db.all(sql) as T[],
    };
    let schema = liveDbSchemaCache.get(db);
    if (!schema) {
      schema = readDbSchema(source);
      if (schema.hasLanes && schema.hasTerminalSessions && schema.hasPullRequests) {
        liveDbSchemaCache.set(db, schema);
      }
    }
    return readProjectRows(source, schema);
  } catch (error) {
    liveDbSchemaCache.delete(db);
    logger?.warn?.("sync_host.roster_live_project_read_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function buildPrWaitingReasonMap(rows: readonly PullRequestRow[]): Map<string, "ci" | "review"> {
  const prWaitingReasonByLaneId = new Map<string, "ci" | "review">();
  const prsByLaneId = new Map<string, Array<{
    state: string;
    checksStatus: string | null;
    reviewStatus: string | null;
  }>>();
  for (const row of rows) {
    const list = prsByLaneId.get(row.lane_id) ?? [];
    list.push({
      state: row.state,
      checksStatus: row.checks_status,
      reviewStatus: row.review_status,
    });
    prsByLaneId.set(row.lane_id, list);
  }
  for (const [laneId, prs] of prsByLaneId) {
    const reason = lanePrWaitingReason(prs);
    if (reason) prWaitingReasonByLaneId.set(laneId, reason);
  }
  return prWaitingReasonByLaneId;
}

/** Reads project rows off disk; offloads SQLite open + ~450-table schema parse to a worker thread when available. */
async function readProjectFromDiskUncached(
  dbPath: string,
  dbInode: string,
  projectRoot: string,
  current: () => boolean,
  logger?: Pick<Logger, "warn"> | null,
): Promise<DiskProjectReadResult> {
  try {
    assertStorageAnswering(dbPath);
  } catch (error) {
    if (current()) diskDbSchemaCache.delete(dbPath);
    logger?.warn?.("sync_host.roster_project_read_failed", {
      projectRoot,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: isTransientSqliteBusyError(error) ? "busy" : "error" };
  }

  const cachedEntry = diskDbSchemaCache.get(dbPath);
  const workerSchemaHint = cachedEntry?.available() && cachedEntry.inode === dbInode
    ? { schemaVersion: cachedEntry.schemaVersion, schema: cachedEntry.schema }
    : null;
  const available = folderReadGuard(projectRoot);
  const workerResult = await readRosterDbOffThread({
    dbPath,
    busyTimeoutMs: ROSTER_DISK_READ_BUSY_TIMEOUT_MS,
    cachedSchema: workerSchemaHint,
  });
  if (workerResult) {
    if (workerResult.ok) {
      if (workerResult.schemaVersion !== null && current()) {
        rememberDiskDbSchema(projectRoot, dbPath, dbInode, workerResult.schemaVersion, workerResult.schema);
      }
      const lanes = workerResult.lanes as LaneRow[];
      const chats = workerResult.chats as TerminalSessionRow[];
      const prWaitingReasonByLaneId = buildPrWaitingReasonMap(workerResult.pullRequests as PullRequestRow[]);
      return { kind: "ok", data: { lanes, chats, prWaitingReasonByLaneId } };
    }
    if (current()) diskDbSchemaCache.delete(dbPath);
    logger?.warn?.("sync_host.roster_project_read_failed", {
      projectRoot,
      error: workerResult.error.message,
    });
    return { kind: isTransientSqliteBusyError(workerResult.error) ? "busy" : "error" };
  }

  if (!available()) return { kind: "error" };
  return readProjectFromDiskUncachedSync(dbPath, dbInode, projectRoot, current, logger);
}

/** Synchronous fallback when worker threads are unavailable. */
function readProjectFromDiskUncachedSync(
  dbPath: string,
  dbInode: string,
  projectRoot: string,
  current: () => boolean,
  logger?: Pick<Logger, "warn"> | null,
): DiskProjectReadResult {
  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(dbPath);
    db.exec(`PRAGMA busy_timeout = ${ROSTER_DISK_READ_BUSY_TIMEOUT_MS}`);
    const activeDb = db;
    const source: ProjectRowSource = {
      all: <T>(sql: string) => activeDb.prepare(sql).all() as T[],
    };
    const versionRow = activeDb.prepare("pragma schema_version").get() as { schema_version?: unknown } | undefined;
    const schemaVersion = typeof versionRow?.schema_version === "number" ? versionRow.schema_version : null;
    const cachedEntry = schemaVersion !== null ? diskDbSchemaCache.get(dbPath) : undefined;
    let schema: CachedDbSchema;
    if (cachedEntry?.available() && cachedEntry.inode === dbInode && cachedEntry.schemaVersion === schemaVersion) {
      schema = cachedEntry.schema;
    } else {
      schema = readDbSchema(source);
      if (schemaVersion !== null && current()) rememberDiskDbSchema(projectRoot, dbPath, dbInode, schemaVersion, schema);
    }
    return { kind: "ok", data: readProjectRows(source, schema) };
  } catch (error) {
    if (current()) diskDbSchemaCache.delete(dbPath);
    logger?.warn?.("sync_host.roster_project_read_failed", {
      projectRoot,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: isTransientSqliteBusyError(error) ? "busy" : "error" };
  } finally {
    db?.close();
  }
}

type Sidecar = {
  provider?: string | null;
  model?: string | null;
  awaitingInput?: boolean;
  /** Persisted CTO/identity marker; see `RosterLiveSession.identityKey`. */
  identityKey?: string | null;
  /** Set on a side chat: its main chat. Side chats are never roster rows. */
  sideChatParentSessionId?: string | null;
  /** Set on a DAEX Verify reviewer: its run. Never a roster row. */
  verifyRunId?: string | null;
  /** Set on a main chat that has a side chat. */
  sideChatSessionId?: string | null;
  sideChatTurnsBehind?: number | null;
  /** Persisted chat log freshness (chatLogV2): sequence high-water + generation. */
  eventSequence?: number | null;
  historyGeneration?: number | null;
  spawnKind?: AgentChatSpawnKind | null;
  orchestrationParentSessionId?: string | null;
  launchedBySessionId?: string | null;
  reportingTakenOver?: boolean;
};

function rosterSpawnKind(value: unknown): AgentChatSpawnKind | null {
  return value === "subagent" || value === "peer" ? value : null;
}

function trimmedNonEmptyString(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function rosterParentId(value: unknown): string | null {
  return trimmedNonEmptyString(value);
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

/**
 * Spawn lineage of a tracked CLI row (`ade new chat --mode cli --type
 * subagent`), which keeps it in `resume_metadata_json` the way
 * `sessionService` reads it. Never throws.
 */
/** Rows already reported unreadable; the roster is rebuilt often. */
const unreadableResumeMetadataWarned = new Set<string>();

function resumeMetadataLineage(
  raw: string | null,
  sessionId: string,
  logger?: Pick<Logger, "warn"> | null,
): {
  spawnKind: AgentChatSpawnKind | null;
  orchestrationParentSessionId: string | null;
  launchedBySessionId: string | null;
} {
  const none = { spawnKind: null, orchestrationParentSessionId: null, launchedBySessionId: null };
  if (!raw) return none;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (!unreadableResumeMetadataWarned.has(sessionId)) {
      unreadableResumeMetadataWarned.add(sessionId);
      logger?.warn?.("sync_host.roster_resume_metadata_unreadable", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return none;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return none;
  const record = parsed as Record<string, unknown>;
  return {
    spawnKind: rosterSpawnKind(record.spawnKind),
    orchestrationParentSessionId: rosterParentId(record.orchestrationParentSessionId),
    launchedBySessionId: rosterParentId(record.launchedBySessionId),
  };
}

const positiveInteger = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;

/**
 * Sidecars read before, kept while the file is unchanged: a roster build reads
 * every visible chat's sidecar, and on a reconnect almost none have changed.
 * The rule is createStampedJsonCache's (durableFile.ts): a hit needs the same
 * inode, size, mtime and ctime, and only a file unchanged for SIDECAR_SETTLE_MS
 * before the read is kept, so two writes in one timestamp tick cannot share a
 * stamp. A wall clock stepped back drops every entry.
 */
const SIDECAR_READ_CONCURRENCY = 8;
const SIDECAR_SETTLE_MS = 2_000;
const SIDECAR_DIR_SETTLE_MS = 500;
const SIDECAR_CACHE_MAX = 5_000;
const SIDECAR_DIR_CACHE_MAX_AGE_MS = 15_000;
const SIDECAR_DIR_CACHE_MAX = 256;
const sidecarCache = new Map<string, { stamp: string; sidecar: Sidecar }>();
/**
 * Per-project sidecar map keyed by `chatSessionsDir` stat identity
 * (`ino:size:mtimeMs:ctimeMs`). When the directory has settled and its stat
 * identity is unchanged, a booted project rebuild pays one stat on the
 * folder instead of 500–1,000 per-session stats.
 */
const sidecarDirCache = new Map<string, {
  identity: string;
  at: number;
  bySessionId: Map<string, Sidecar | null>;
}>();
let sidecarClockLead: number | null = null;

// Registry reads can finish out of order. Each snapshot still answers its
// caller, but only the newest successful listing can update or prune caches.
let nextRosterScan = 0;
let latestRosterScan = 0;

function acceptRosterScan(scan: number): void {
  if (scan < latestRosterScan) return;
  latestRosterScan = scan;
  const clockLead = Date.now() - performance.now();
  if (sidecarClockLead !== null && clockLead < sidecarClockLead - 500) {
    diskProjectCache.clear();
    sidecarCache.clear();
    sidecarDirCache.clear();
    unbootedProjectMemo.clear();
  }
  sidecarClockLead = clockLead;
}

type SidecarFolderStat = {
  identity: string;
  settled: boolean;
};

function statHasInode(ino: number | bigint): boolean {
  return typeof ino === "bigint" ? ino !== 0n : ino !== 0;
}

function statTimingParts(stat: fs.Stats | fs.BigIntStats): {
  mtimeKey: string;
  ctimeKey: string;
  mtimeMs: number;
  ctimeMs: number;
} {
  const mtimeKey = "mtimeNs" in stat && stat.mtimeNs !== undefined ? String(stat.mtimeNs) : String(stat.mtimeMs);
  const ctimeKey = "ctimeNs" in stat && stat.ctimeNs !== undefined ? String(stat.ctimeNs) : String(stat.ctimeMs);
  return {
    mtimeKey,
    ctimeKey,
    mtimeMs: Number(stat.mtimeMs),
    ctimeMs: Number(stat.ctimeMs),
  };
}

async function readSidecarFolderStat(chatSessionsDir: string): Promise<SidecarFolderStat | null> {
  try {
    // `{ bigint: true }` preserves full 64-bit NTFS file index values on Windows
    // instead of losing precision above MAX_SAFE_INTEGER or returning 0.
    assertStorageAnswering(chatSessionsDir);
    const stat = await fsp.stat(chatSessionsDir, { bigint: true });
    const { mtimeKey, ctimeKey, mtimeMs, ctimeMs } = statTimingParts(stat);
    const identity = `${stat.ino}:${stat.size}:${mtimeKey}:${ctimeKey}`;
    const settled = statHasInode(stat.ino) && Math.max(mtimeMs, ctimeMs) <= Date.now() - SIDECAR_DIR_SETTLE_MS;
    return { identity, settled };
  } catch {
    return null;
  }
}

async function sidecarStamp(filePath: string): Promise<string | null> {
  assertStorageAnswering(filePath);
  const stat = await fsp.stat(filePath, { bigint: true });
  const { mtimeKey, ctimeKey, mtimeMs, ctimeMs } = statTimingParts(stat);
  if (!statHasInode(stat.ino) || Math.max(mtimeMs, ctimeMs) > Date.now() - SIDECAR_SETTLE_MS) return null;
  return `${stat.ino}:${stat.size}:${mtimeKey}:${ctimeKey}`;
}

// Missing or unreadable metadata leaves the optional fields empty.
async function readChatSidecar(filePath: string, current: () => boolean): Promise<Sidecar | null> {
  try {
    const stamp = await sidecarStamp(filePath);
    const cached = sidecarCache.get(filePath);
    if (stamp !== null && cached?.stamp === stamp) return { ...cached.sidecar };
    if (current()) sidecarCache.delete(filePath);
    assertStorageAnswering(filePath);
    const sidecar = parseChatSidecar(await fsp.readFile(filePath, "utf8"));
    // An atomic replacement can land between stat and read. Cache only a
    // stable result, without dropping a successful read if the file moved.
    if (!sidecar || !stamp || !current()) return sidecar;
    const after = await sidecarStamp(filePath).catch(() => null);
    if (after === stamp && current()) {
      sidecarCache.set(filePath, { stamp, sidecar: { ...sidecar } });
      if (sidecarCache.size > SIDECAR_CACHE_MAX) {
        const oldest = sidecarCache.keys().next().value;
        if (oldest !== undefined) sidecarCache.delete(oldest);
      }
    }
    return sidecar;
  } catch {
    if (current()) sidecarCache.delete(filePath);
    return null;
  }
}

async function readProjectSidecars(
  chatSessionsDir: string,
  folderStat: SidecarFolderStat | null,
  rows: readonly TerminalSessionRow[],
  current: () => boolean,
): Promise<Map<string, Sidecar | null>> {
  if (!folderStat) {
    if (current()) sidecarDirCache.delete(chatSessionsDir);
    return new Map();
  }
  const now = Date.now();
  const cached = sidecarDirCache.get(chatSessionsDir);
  const reuse = cached && cached.identity === folderStat.identity
    && now >= cached.at && now - cached.at < SIDECAR_DIR_CACHE_MAX_AGE_MS;
  const previous = reuse ? cached.bySessionId : undefined;
  const missing = new Set<string>();
  for (const row of rows) {
    if (!previous?.has(row.id)) missing.add(row.id);
  }
  if (previous && !missing.size) return previous;

  // Never expose a partially extended map to another snapshot.
  const bySessionId = new Map(previous);
  await runWithConcurrency([...missing], SIDECAR_READ_CONCURRENCY, async (id) => {
    bySessionId.set(id, await readChatSidecar(path.join(chatSessionsDir, `${id}.json`), current));
  });
  if (!current()) return bySessionId;
  if (reuse) {
    if (sidecarDirCache.get(chatSessionsDir) === cached) cached.bySessionId = bySessionId;
  } else if (folderStat.settled) {
    sidecarDirCache.delete(chatSessionsDir);
    sidecarDirCache.set(chatSessionsDir, { identity: folderStat.identity, at: now, bySessionId });
    if (sidecarDirCache.size > SIDECAR_DIR_CACHE_MAX) {
      const oldest = sidecarDirCache.keys().next().value;
      if (oldest !== undefined) sidecarDirCache.delete(oldest);
    }
  } else {
    sidecarDirCache.delete(chatSessionsDir);
  }
  return bySessionId;
}

function parseChatSidecar(raw: string): Sidecar | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      provider: typeof parsed.provider === "string" ? parsed.provider : null,
      model: typeof parsed.model === "string" ? parsed.model : null,
      awaitingInput: parsed.awaitingInput === true,
      identityKey: typeof parsed.identityKey === "string" ? parsed.identityKey.trim() || null : null,
      sideChatParentSessionId: typeof parsed.sideChatParentSessionId === "string" ? parsed.sideChatParentSessionId.trim() || null : null,
      verifyRunId: typeof parsed.verifyRunId === "string" ? parsed.verifyRunId.trim() || null : null,
      sideChatSessionId: typeof parsed.sideChatSessionId === "string" ? parsed.sideChatSessionId.trim() || null : null,
      sideChatTurnsBehind: positiveInteger(parsed.sideChatTurnsBehind),
      eventSequence: positiveInteger(parsed.eventSequence),
      historyGeneration: positiveInteger(parsed.historyGeneration),
      spawnKind: rosterSpawnKind(parsed.spawnKind),
      orchestrationParentSessionId: rosterParentId(parsed.orchestrationParentSessionId),
      launchedBySessionId: rosterParentId(parsed.launchedBySessionId),
      ...spawnTakeoverMark({
        spawnKind: rosterSpawnKind(parsed.spawnKind),
        reportingTakenOver: typeof parsed.reportingTakenOver === "boolean" ? parsed.reportingTakenOver : null,
        subagentTakeoverPromptShownAt: trimmedNonEmptyString(parsed.subagentTakeoverPromptShownAt),
        takeoverUnknown: parsed.takeoverUnknown === true,
      }),
    };
  } catch {
    return null;
  }
}

/**
 * The last project built from disk alone (no booted scope), with what it was
 * built from. While the database read, the sidecar folder and the registry
 * record are all unchanged, the same object is returned, so the fanout's
 * digests of it are reused too. Valid until the next snooze in it ends (the
 * running count reads the clock) and for at most
 * `DISK_PROJECT_CACHE_MAX_AGE_MS`.
 */
const unbootedProjectMemo = new Map<string, {
  disk: DiskProjectData;
  sidecarFolderIdentity: string | null;
  recordKey: string;
  validUntilMs: number;
  project: SyncRosterProject;
}>();

function rosterRecordKey(record: RosterProjectRecord, account: RosterAccountFields): string {
  return JSON.stringify([
    record.rootPath,
    record.displayName,
    record.lastOpenedAt,
    rosterRepoOriginUrl(record),
    account.accountProjectId ?? null,
    account.githubRepoId ?? null,
  ]);
}

type RosterAccountFields = { accountProjectId?: string; githubRepoId?: number };

function memoValidUntilMs(disk: DiskProjectData, nowMs: number): number {
  let validUntilMs = nowMs + DISK_PROJECT_CACHE_MAX_AGE_MS;
  for (const row of disk.chats) {
    const until = row.snoozed_until ? Date.parse(row.snoozed_until) : Number.NaN;
    if (Number.isFinite(until) && until > nowMs && until < validUntilMs) validUntilMs = until;
  }
  return validUntilMs;
}

// Disk-only status (un-booted project): the truthful persisted state. `running`
// collapses to `idle` because no live runtime is streaming the turn.
//
// Leave that collapse alone. `idle` is a first-class state now, not a softer
// word for "done" — see `ACTIVITY_STATE_GLYPHS.idle` in
// apps/desktop/src/renderer/components/activity/activityPresentation.ts, where
// it means "went quiet mid-work", sorts above `done` and reads "is idle". A row
// whose project is not booted is exactly that: last seen working, nothing
// streaming it now. Promoting it back to `running` would be the lie — the
// Activity island claiming live agents on a machine that has none.
function diskChatStatus(row: TerminalSessionRow, sidecarAwaiting: boolean): SyncRosterChatStatus {
  if (row.attention_requested_at || sidecarAwaiting) return "awaiting";
  if (rosterFailureIsCurrent(row)) return "failed";
  if (row.settled_at) return "ended";
  const status = (row.status ?? "").trim();
  if (status !== "running" && row.exit_code != null && row.exit_code !== 0) return "failed";
  return status === "running" ? "idle" : "ended";
}

/**
 * A persisted failure marker describes this row only until something newer
 * happens. `last_output_at` is written by real output, not by the `done` event
 * that carries the failure, so output after the failure proves the chat ran
 * again. Without the check, a chat that recovered through a route that never
 * completed a turn (restart recovery, a peer message, a runtime that kept
 * going) stayed "failed" in the account Activity feed and the phone roster —
 * and the push publisher counted it into "N chats failed" — while it was
 * demonstrably working.
 */
function rosterFailureIsCurrent(row: TerminalSessionRow): boolean {
  return isPersistedTurnFailureCurrent({
    lastTurnFailedAt: row.last_turn_failed_at,
    lastActivityAt: row.last_output_at,
  });
}

// Live status from a booted scope's agentChatService — true running/awaiting.
function liveChatStatus(live: RosterLiveSession): SyncRosterChatStatus {
  if (live.awaitingInput) return "awaiting";
  if (live.status === "active") return "running";
  // Background work keeps running after the foreground turn ends, and
  // agentChatService reports the chat `idle` for the whole of it. Desktop
  // promotes that back to the `running` phase
  // (`sessionCanonicalState.ts` — `backgroundWork`); the roster has to agree,
  // or Activity maps the session idle → stale → Done and reports a live agent
  // as finished.
  //
  // The count is cross-runtime, not Claude-only: it now also covers Codex
  // background subagents and Cursor cloud runs, so this branch fires for them
  // too without any change here. The phone deliberately reads the TOTAL rather
  // than the working/monitoring split — a roster row has one status, and
  // "something is still running" is the fact it needs.
  if ((live.activeBackgroundTaskCount ?? 0) > 0) return "running";
  if (live.status === "idle") return "idle";
  return "ended";
}

/**
 * The same normalization the desktop's cross-machine repo match applies
 * (`normalizeGitRemoteIdentity`), so the phone can compare roster rows from
 * different machines directly. It also drops any user/token in the URL.
 */
function rosterRepoOriginUrl(record: RosterProjectRecord): string | null {
  return normalizeGitRemoteIdentity(record.gitOriginUrl ?? null);
}

function mapLane(
  row: LaneRow,
  prWaitingReasonByLaneId: ReadonlyMap<string, "ci" | "review">,
): SyncRosterLane {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    icon: row.icon,
    laneType: row.lane_type,
    branchRef: row.branch_ref,
    prWaitingReason: prWaitingReasonByLaneId.get(row.id) ?? null,
  };
}

// Primary lane first, then oldest-created first, then name — loosely mirrors
// `sortWorkLanesForTabs` (primary pinned to the front of the tab strip).
function compareLanes(left: LaneRow, right: LaneRow): number {
  const leftPrimary = (left.lane_type ?? "").trim() === "primary" ? 0 : 1;
  const rightPrimary = (right.lane_type ?? "").trim() === "primary" ? 0 : 1;
  if (leftPrimary !== rightPrimary) return leftPrimary - rightPrimary;
  const createdDelta = (left.created_at ?? "").localeCompare(right.created_at ?? "");
  if (createdDelta !== 0) return createdDelta;
  return left.name.localeCompare(right.name);
}

/**
 * A roster row without its null fields. Every roster field is optional and
 * clients read a missing key and a null the same way (the iOS models decode
 * both as nil), while a 1,000-chat project carried ~11k nulls: about 40% of
 * its JSON, sent again with every change to the project.
 */
function rosterValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!rosterValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left as Record<string, unknown>);
  const rightKeys = Object.keys(right as Record<string, unknown>);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!rosterValuesEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}

/**
 * Previous booted project snapshots, keyed by projectId, used strictly for
 * reference-reuse when newly computed `SyncRosterChat` / `SyncRosterProject`
 * objects are 100% value-identical. Reusing unchanged references lets
 * `syncRosterFanout`'s WeakMap skip `JSON.stringify` + SHA-1 on unchanged rows.
 */
const BOOTED_PROJECT_REUSE_CACHE_MAX = 64;
const bootedProjectReuseCache = new Map<string, {
  project: SyncRosterProject;
  chatsById: Map<string, SyncRosterChat>;
}>();

function reuseUnchangedBootedProject(
  projectId: string,
  candidate: SyncRosterProject,
): SyncRosterProject {
  const prev = bootedProjectReuseCache.get(projectId);
  let allChatsReused = prev != null && prev.project.chats.length === candidate.chats.length;
  const chatsById = new Map<string, SyncRosterChat>();
  const finalChats: SyncRosterChat[] = new Array(candidate.chats.length);
  for (let i = 0; i < candidate.chats.length; i += 1) {
    const nextChat = candidate.chats[i]!;
    const prevChat = prev?.chatsById.get(nextChat.id);
    const chosen = prevChat && rosterValuesEqual(prevChat, nextChat) ? prevChat : nextChat;
    finalChats[i] = chosen;
    chatsById.set(chosen.id, chosen);
    if (allChatsReused && prev!.project.chats[i] !== chosen) {
      allChatsReused = false;
    }
  }
  let chosenProject: SyncRosterProject;
  if (
    allChatsReused
    && prev
    && prev.project.displayName === candidate.displayName
    && prev.project.rootPath === candidate.rootPath
    && prev.project.repoOriginUrl === candidate.repoOriginUrl
    && prev.project.accountProjectId === candidate.accountProjectId
    && prev.project.githubRepoId === candidate.githubRepoId
    && prev.project.lastOpenedAt === candidate.lastOpenedAt
    && prev.project.booted === candidate.booted
    && prev.project.runningCount === candidate.runningCount
    && prev.project.attentionCount === candidate.attentionCount
    && rosterValuesEqual(prev.project.lanes, candidate.lanes)
  ) {
    chosenProject = prev.project;
  } else {
    chosenProject = { ...candidate, chats: finalChats };
  }
  bootedProjectReuseCache.delete(projectId);
  bootedProjectReuseCache.set(projectId, { project: chosenProject, chatsById });
  if (bootedProjectReuseCache.size > BOOTED_PROJECT_REUSE_CACHE_MAX) {
    const oldest = bootedProjectReuseCache.keys().next().value;
    if (oldest !== undefined) bootedProjectReuseCache.delete(oldest);
  }
  return chosenProject;
}

function withoutNullFields<T extends object>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out as T;
}

function emptyRosterProject(record: RosterProjectRecord, account: RosterAccountFields, booted: boolean): SyncRosterProject {
  return {
    projectId: record.projectId,
    rootPath: record.rootPath,
    displayName: record.displayName,
    repoOriginUrl: rosterRepoOriginUrl(record),
    ...account,
    lastOpenedAt: record.lastOpenedAt > 0 ? new Date(record.lastOpenedAt).toISOString() : null,
    booted,
    runningCount: 0,
    attentionCount: 0,
    lanes: [],
    chats: [],
  };
}

// Busy chats can be archived. Only carry forward chats this runtime
// actually showed, and revoke visibility on edits, including mid-scan.
type LiveVisibility = {
  service?: RosterAgentChatService;
  revision: number;
  project?: SyncRosterProject;
  sourceLanes: Map<string, string>;
};
const liveVisibility = new WeakMap<RosterBootedScope["runtime"], LiveVisibility>();

function trackVisibility(runtime: RosterBootedScope["runtime"]): LiveVisibility | undefined {
  if (!runtime.eventBuffer || !runtime.agentChatService?.getRosterWorkInMemory) return;
  const existing = liveVisibility.get(runtime);
  if (existing) return existing;
  const state: LiveVisibility = { revision: 0, sourceLanes: new Map() };
  runtime.eventBuffer.subscribe(({ category, payload }) => {
    if (category !== "runtime") return;
    if (payload.type === "terminal_session_changed") {
      const id = (payload.event as { sessionId?: string } | undefined)?.sessionId;
      if (!id || id === SESSIONS_INVALIDATED_SESSION_ID) state.sourceLanes.clear();
      else state.sourceLanes.delete(id);
    } else if (payload.type === "lane_lifecycle_event" || payload.type === "lane_delete_event") {
      state.sourceLanes.clear();
    } else return;
    if (!state.sourceLanes.size) state.project = undefined;
    state.revision++;
  });
  liveVisibility.set(runtime, state);
  return state;
}

function reportLiveWork(
  project: SyncRosterProject,
  state: LiveVisibility | undefined,
  service: RosterAgentChatService | null | undefined,
): SyncRosterProject {
  const previous = state?.project;
  if (!state || !previous || service !== state.service || !service?.getRosterWorkInMemory || previous.projectId !== project.projectId
    || previous.rootPath !== project.rootPath || previous.accountProjectId !== project.accountProjectId
    || previous.githubRepoId !== project.githubRepoId) return project;
  const lanes = new Set<string>();
  for (const chat of previous.chats) {
    const sourceLane = state.sourceLanes.get(chat.id);
    if (!sourceLane) continue;
    const work = service.getRosterWorkInMemory(chat.id);
    if (!work || work.laneId !== sourceLane) continue;
    lanes.add(chat.laneId);
    const { id, laneId, chatSessionId, title, toolType, snoozedAt, snoozedUntil, spawnKind, orchestrationParentSessionId } = chat;
    project.chats.push(withoutNullFields({
      id, laneId, chatSessionId, title, toolType, snoozedAt, snoozedUntil, spawnKind, orchestrationParentSessionId,
      status: work.awaitingInput ? "awaiting" as const : "running" as const,
      awaitingInput: work.awaitingInput, lastActivityAt: work.lastActivityAt,
    }));
    if (work.awaitingInput) project.attentionCount++;
    else if (!isSessionSnoozed(chat)) project.runningCount++;
  }
  project.lanes = previous.lanes.filter((lane) => lanes.has(lane.id));
  return project;
}

function unavailable(record: RosterProjectRecord, scopes: RosterScopeRegistry): boolean {
  return scopes.isOpenBlocked(record.projectId)
    || folderIsNotAnswering(record.rootPath)
    || unansweringRootOf(record.rootPath) !== null;
}

function evictProjectDisk(root: string): void {
  // Resolving which spelling exists would itself touch the unavailable drive.
  for (const name of ADE_DIR_NAMES) {
    const dbPath = path.join(root, name, "ade.db");
    diskProjectCache.delete(dbPath);
    diskDbSchemaCache.delete(dbPath);
  }
}

async function buildRosterProject(
  record: RosterProjectRecord,
  currentScan: () => boolean,
  scopeRegistry: RosterScopeRegistry,
  activeDbPaths: Set<string>,
  until: AbortSignal,
  logger?: Pick<Logger, "warn"> | null,
  account: RosterAccountFields = {},
): Promise<SyncRosterProject> {
  let bootedPromise: Promise<RosterBootedScope> | null = null;
  try {
    bootedPromise = scopeRegistry.getIfBooted(record.projectId, until);
  } catch {
    // A booted-scope overlay is best-effort; fall back to disk-only fidelity.
  }
  // Path A overlay: only for projects already booted on the runtime. NEVER
  // boots a scope (getIfBooted is non-booting). When booted, listSessions()
  // carries true running/awaiting fidelity keyed by sessionId.
  const scope = bootedPromise
    ? await Promise.race([
        bootedPromise.catch(() => null),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), ROSTER_BOOT_OVERLAY_TIMEOUT_MS),
        ),
      ])
    : null;
  const service = scope?.runtime.agentChatService;
  const booted = Boolean(service);
  const visibility = scope ? trackVisibility(scope.runtime) : undefined;
  const revision = visibility?.revision;
  const offline = () => {
    const project = emptyRosterProject(record, account, booted);
    return scopeRegistry.isOpenBlocked(record.projectId) ? project : reportLiveWork(project, visibility, service);
  };
  if (unavailable(record, scopeRegistry)) {
    if (currentScan()) evictProjectDisk(record.rootPath);
    return offline();
  }
  const available = folderReadGuard(record.rootPath);
  const current = () => currentScan() && available();
  const layout = resolveAdeLayout(record.rootPath);
  activeDbPaths.add(layout.dbPath);
  const liveDb = scope?.runtime.db;
  const disk = (liveDb ? readProjectFromLiveDb(liveDb, logger) : null)
    ?? await readProjectFromDisk(layout, current, logger);
  if (!available()) return offline();
  // The link is part of the key: a sign-out must drop it from a memoized row.
  const recordKey = rosterRecordKey(record, account);
  const sidecarFolderStat = await readSidecarFolderStat(layout.chatSessionsDir);
  if (!available()) return offline();
  const nowMs = Date.now();
  const sidecarFolderIdentity = sidecarFolderStat?.identity ?? null;
  const memo = unbootedProjectMemo.get(record.projectId);
  if (
    memo
    && !bootedPromise
    && memo.disk === disk
    && memo.sidecarFolderIdentity === sidecarFolderIdentity
    && memo.recordKey === recordKey
    && nowMs < memo.validUntilMs
  ) {
    return memo.project;
  }

  const liveBySessionId = new Map<string, RosterLiveSession>();
  let livePtyService: RosterPtyService | null = null;
  let liveChatLogState: ((sessionId: string) => AgentChatLogState | null) | null = null;
  try {
    const agentChatService = scope?.runtime.agentChatService;
    livePtyService = scope?.runtime.ptyService ?? null;
    if (agentChatService) {
      if (typeof agentChatService.getChatLogState === "function") {
        liveChatLogState = (sessionId) => agentChatService.getChatLogState?.(sessionId) ?? null;
      }
      const liveSessions = await (
        typeof agentChatService.listRosterLiveSessions === "function"
          ? agentChatService.listRosterLiveSessions()
          : agentChatService.listSessions(undefined, { includeArchived: false, includeIdentity: true })
      ).catch(() => [] as RosterLiveSession[]);
      for (const live of liveSessions) {
        if (live?.sessionId) liveBySessionId.set(live.sessionId, live);
      }
    }
  } catch {
    // A booted-scope overlay is best-effort; fall back to disk-only fidelity.
  }

  if (!available()) return offline();
  const visibleLanes = disk.lanes
    .filter((lane) => laneExistsOnDisk(lane, record.rootPath))
    .sort(compareLanes);
  const visibleLaneIds = new Set(visibleLanes.map((lane) => lane.id));

  const visibleRows = desktopVisibleRosterRows(disk.chats, visibleLaneIds);
  // Skip the duplicate disk sidecar scan for sessions whose booted live overlay
  // already resolved every sidecar field (all chats served by
  // `listRosterLiveSessions`). Unbooted projects, CLI rows, and legacy test
  // stubs without `sidecarResolved` still read their sidecars identically.
  const rowsNeedingSidecars = visibleRows.filter((row) => liveBySessionId.get(row.id)?.sidecarResolved !== true);
  const sidecarBySessionId = rowsNeedingSidecars.length > 0
    ? await readProjectSidecars(layout.chatSessionsDir, sidecarFolderStat, rowsNeedingSidecars, current)
    : new Map<string, Sidecar | null>();
  if (!available()) return offline();
  const identitySessionIds = new Set<string>();
  for (const row of visibleRows) {
    const liveIdentityKey = liveBySessionId.get(row.id)?.identityKey?.trim() || null;
    const diskIdentityKey = sidecarBySessionId.get(row.id)?.identityKey?.trim() || null;
    if (liveIdentityKey || diskIdentityKey) identitySessionIds.add(row.id);
  }
  let identityDescendantAdded = true;
  while (identityDescendantAdded) {
    identityDescendantAdded = false;
    for (const row of visibleRows) {
      const parentSessionId = normalizedParentSessionId(row);
      if (parentSessionId
        && identitySessionIds.has(parentSessionId)
        && !identitySessionIds.has(row.id)) {
        identitySessionIds.add(row.id);
        identityDescendantAdded = true;
      }
    }
  }

  // On a DAEX Cloud computer that holds one lane, a chat in the main checkout is
  // listed in that lane, as in every session list there (`filedInCloudLane`).
  const mainCheckout = isAdeCloudComputer() && !cloudComputerIsForMainCheckout() ? visibleLanes.find((lane) => (lane.lane_type ?? "").trim() === "primary") : undefined;
  // Counted before the missing folders go, as the computer itself counts (`getCloudComputerLane`).
  const ownLanes = mainCheckout ? disk.lanes.filter((lane) => (lane.lane_type ?? "").trim() !== "primary") : [];
  const listedLaneId = (laneId: string) => (ownLanes.length === 1 && visibleLaneIds.has(ownLanes[0]!.id) && laneId === mainCheckout?.id ? ownLanes[0]!.id : laneId);

  const sourceLanes = new Map<string, string>();
  const chats: RosterChat[] = [];
  let runningCount = 0;
  let attentionCount = 0;
  for (const row of visibleRows) {
    const live = liveBySessionId.get(row.id);
    const sidecar = sidecarBySessionId.get(row.id) ?? null;
    const identityKey = (live?.identityKey ?? sidecar?.identityKey ?? null)
      ?.trim() || null;
    // CTO/identity sessions have their own surface and attention path. They
    // must never become ordinary project-roster rows or contribute to Hub
    // counts, even when their sidecar is the only identity signal available.
    if (identitySessionIds.has(row.id)) continue;
    // A side chat lives inside its main chat; clients reach it from there.
    if (live?.sideChatParentSessionId || sidecar?.sideChatParentSessionId) continue;
    // A Verify reviewer lives inside its run.
    if (live?.verifyRunId || sidecar?.verifyRunId) continue;
    // CLI (terminal) sessions never appear in agentChatService; on a booted
    // scope their liveness comes from the PTY table instead.
    const hasLivePty = livePtyService?.hasLivePty(row.id) === true;
    const signIn = !live && hasLivePty ? livePtyService?.getSignInNeed?.(row.id) : null;
    const cliTurn = !live && hasLivePty ? livePtyService?.getTrackedCliTurn?.(row.id) ?? null : null;
    const exactCliPhase = cliTurn && cliTurn.source !== "heuristic" ? cliTurn.phase : null;
    // A quiet shell at its prompt reads idle here as on this machine's own
    // Work list, not "running" because its terminal is open.
    const plainShellIdle = !live && hasLivePty && exactCliPhase == null
      && isRosterPlainShellToolType(row.tool_type)
      && livePtyService?.getRuntimeState?.(row.id, "running") === "idle";
    const liveStatus = live
      ? liveChatStatus(live)
      : hasLivePty
        ? plainShellIdle || exactCliPhase === "idle"
          // Background agents outlive the turn, as for a chat (`liveChatStatus`).
          ? (cliTurn?.backgroundAgentCount ?? 0) > 0 ? "running" as const : "idle" as const
          : exactCliPhase === "needs-input"
            ? "awaiting" as const
            : "running" as const
        : null;
    /**
     * A live FOREGROUND turn, not merely a row that reports `running`.
     * `liveChatStatus` also returns "running" for an idle chat that still owns
     * background tasks, and the desktop canonical rule is explicit that an
     * orphaned monitor must not mask a failed turn — so only `active` gets the
     * override. A live PTY has no chat summary and is always a live run.
     */
    const liveTurnRunning = live
      ? live.status === "active" && live.awaitingInput !== true
      : hasLivePty && !plainShellIdle && (exactCliPhase == null || exactCliPhase === "working");
    const status: SyncRosterChatStatus = signIn || row.attention_requested_at
      ? "awaiting"
      // Settled is checked against a RUNNING row first, exactly as before:
      // background work keeps a settled chat's published status "running".
      : row.settled_at && liveStatus !== "running"
        ? "ended"
        // A live turn outranks every persisted verdict. A chat that is working
        // right now can never be published as failed/ended because a previous
        // turn died — the desktop `canonicalSessionState` applies the same rule.
        : liveTurnRunning
          ? "running"
          : rosterFailureIsCurrent(row)
            ? "failed"
            // After the settled and failed tiers, as on the Work row: a settled
            // chat stays settled while its watch runs, and a raised hand still wins.
            : live?.activePrWatch && liveStatus !== "awaiting" && row.status !== "disposed"
              ? "running"
              : liveStatus ?? diskChatStatus(row, Boolean(sidecar?.awaitingInput));
    const awaitingInput = status === "awaiting";
    const snoozed = isSessionSnoozed({
      snoozedUntil: row.snoozed_until,
      snoozedAt: row.snoozed_at,
    });
    if (status === "running" && !snoozed) runningCount += 1;
    // Attention drives hub badges AND attention-first project sorting. Only
    // chat rows (and their attached shells) count: a standalone CLI session
    // that exited non-zero months ago must not pin its project to the top
    // forever — mobile has no way to clear it (CLI rows can't be archived).
    // A tracked agent CLI that is live and waiting on the person counts like a
    // chat: that hand is current, unlike an old exit code.
    const countsTowardAttention = isRosterTopLevelToolType(row.tool_type)
      || normalizedParentSessionId(row) != null
      || (status === "awaiting" && hasLivePty && isTrackedAgentCliToolType(row.tool_type as TerminalToolType | null));
    if ((status === "awaiting" || status === "failed") && countsTowardAttention) attentionCount += 1;
    const activityStatus = normalizeSessionActivityReport(row.activity_status_json);
    const activityStatusChangedAt = row.activity_status_changed_at ?? activityStatus?.updatedAt ?? null;
    const lifecycleUpdatedAt = latestActivityTimestamp(
      live?.lastActivityAt,
      row.attention_requested_at,
      row.settled_at,
      row.last_turn_failed_at,
      row.ended_at,
      row.last_output_at,
      row.started_at,
    );
    const lastActivityAt = latestActivityTimestamp(lifecycleUpdatedAt, activityStatusChangedAt);
    // chatLogV2 freshness: inline live counter when provided by the booted
    // overlay, else `getChatLogState`, else the persisted sidecar.
    let chatLog: AgentChatLogState | null = live?.chatLogState ?? null;
    if (!chatLog && live?.sidecarResolved !== true) {
      try {
        chatLog = liveChatLogState?.(row.id) ?? null;
      } catch {
        chatLog = null;
      }
    }
    if (!chatLog && sidecar) {
      chatLog = {
        maxSequence: sidecar.eventSequence ?? 0,
        historyGeneration: sidecar.historyGeneration ?? 1,
      };
    }
    const sideChatSessionId = live ? live.sideChatSessionId : sidecar?.sideChatSessionId;
    const knownTurnsBehind = live ? live.sideChatTurnsBehind : sidecar?.sideChatTurnsBehind;
    const sideChatTurnsBehind = sideChatSessionId ? knownTurnsBehind ?? 0 : 0;
    const sideChatAnswering = Boolean(sideChatSessionId && live?.sideChatAnswering);
    // Spawn lineage: the live summary first (a demote or promote updates it
    // before the sidecar is rewritten), then the chat's sidecar, then a tracked
    // CLI row's resume metadata. Sent only when known, so peers and plain chats
    // add nothing to the wire.
    // Like `sessionService`, only a tracked agent CLI row reads lineage from its
    // resume metadata.
    const cliLineage = isTrackedAgentCliToolType(row.tool_type as TerminalToolType | null)
      ? resumeMetadataLineage(row.resume_metadata_json, row.id, logger)
      : null;
    const spawnKind = rosterSpawnKind(live?.spawnKind)
      ?? sidecar?.spawnKind
      ?? cliLineage?.spawnKind
      ?? null;
    const orchestrationParentSessionId = rosterParentId(live?.orchestrationParentSessionId)
      ?? sidecar?.orchestrationParentSessionId
      ?? cliLineage?.orchestrationParentSessionId
      ?? null;
    const launchedBySessionId = rosterParentId(live?.launchedBySessionId)
      ?? sidecar?.launchedBySessionId
      ?? cliLineage?.launchedBySessionId
      ?? null;
    // A tracked CLI peer has no takeover of its own (`sessionService`).
    const reportingTakenOver = spawnKind === "peer"
      ? live?.reportingTakenOver ?? sidecar?.reportingTakenOver ?? (cliLineage ? false : undefined)
      : undefined;
    const startedAt = trimmedNonEmptyString(row.started_at) ?? trimmedNonEmptyString(live?.startedAt) ?? null;
    const awaitingOwnWorkAt = status === "idle"
      ? trimmedNonEmptyString(live?.awaitingOwnWorkAt)
      : null;
    const turnOpenWorkCount = status === "running" && liveTurnRunning
      ? nonNegativeInteger(live?.turnOpenWorkCount)
      : null;
    // The roster's running bit alone cannot distinguish a watch from a turn.
    const restingPrWatch = status === "running" && !liveTurnRunning ? live?.activePrWatch : null;
    const limit = (restingPrWatch || (status === "failed" && live?.activePrWatch)) ? live?.usageLimitResume : null;
    const workGroup = parseSessionWorkGroupJson(row.work_group_json);
    const lead = parseSessionLeadConfigJson(row.lead_json);
    // A main-checkout chat may be displayed under a different Cloud lane.
    // Compare live work with the source lane, keeping the published placement.
    if (visibility && live?.sidecarResolved && !normalizedParentSessionId(row) && isRosterTopLevelToolType(row.tool_type)) {
      sourceLanes.set(row.id, row.lane_id);
    }
    chats.push(withoutNullFields({
      id: row.id,
      laneId: listedLaneId(row.lane_id),
      chatSessionId: row.chat_session_id,
      ...(spawnKind ? { spawnKind } : {}),
      ...(orchestrationParentSessionId ? { orchestrationParentSessionId } : {}),
      ...(launchedBySessionId ? { launchedBySessionId } : {}),
      ...(reportingTakenOver === undefined ? {} : { reportingTakenOver }),
      title: row.title,
      ...(live?.openCodeRecovery ? { openCodeRecovery: live.openCodeRecovery } : {}),
      ...(live?.inheritedUnattended ? { inheritedUnattended: true as const } : {}),
      provider: live?.provider ?? sidecar?.provider ?? null,
      model: live?.model ?? sidecar?.model ?? null,
      toolType: row.tool_type,
      status,
      ...(identityKey ? { identityKey } : {}),
      ...(sideChatSessionId ? { sideChatSessionId } : {}),
      ...(sideChatTurnsBehind > 0 ? { sideChatTurnsBehind } : {}),
      ...(sideChatAnswering ? { sideChatAnswering: true } : {}),
      ...(awaitingInput ? { awaitingInput: true } : {}),
      ...(row.pinned ? { pinned: true } : {}),
      ...(startedAt ? { startedAt } : {}),
      lastActivityAt,
      lifecycleUpdatedAt,
      activityStatusChangedAt,
      preview: truncatePreview(row.last_output_preview),
      settledAt: row.settled_at,
      statusNote: normalizeSessionStatusNote(row.status_note),
      ...(workGroup ? { workGroup } : {}),
      ...(lead ? { lead } : {}),
      activityStatus,
      attentionRequestedAt: row.attention_requested_at ?? signIn?.since ?? null,
      attentionMessage: signIn ? "Sign in needed" : row.attention_message,
      lastTurnFailedAt: row.last_turn_failed_at,
      exitCode: row.exit_code,
      snoozedUntil: row.snoozed_until,
      snoozedAt: row.snoozed_at,
      ...(live?.nextWakeAt ? { nextWakeAt: live.nextWakeAt } : {}),
      ...(live?.nextWakePurpose ? { nextWakePurpose: live.nextWakePurpose } : {}),
      ...(awaitingOwnWorkAt ? { awaitingOwnWorkAt } : {}),
      // Sent even when empty: an empty list is how a client drops a mark.
      ...(Array.isArray(live?.toolUse) ? { toolUse: live.toolUse } : {}),
      ...(live?.currentTurnStartedAt ? { currentTurnStartedAt: live.currentTurnStartedAt } : {}),
      // Sent even when 0: 0 is what enables 5m silent-turn stall detection.
      ...(turnOpenWorkCount !== null ? { turnOpenWorkCount } : {}),
      ...(restingPrWatch && live ? {
        restingPrWatch,
        backgroundWork: backgroundWorkFromSummary(live) ?? undefined,
        backgroundWorkSince: live.backgroundWorkSince ?? undefined,
      } : {}),
      ...(limit ? { usageLimitResume: {
        state: limit.state, provider: limit.provider, fireAt: limit.fireAt, resetAt: limit.resetAt,
        attempts: limit.attempts, updatedAt: limit.updatedAt,
      } } : {}),
      ...(chatLog
        ? { maxSequence: chatLog.maxSequence, historyGeneration: chatLog.historyGeneration }
        : {}),
    }));
  }

  chats.sort((left, right) => (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? ""));

  const project: SyncRosterProject = {
    projectId: record.projectId,
    rootPath: record.rootPath,
    displayName: record.displayName,
    repoOriginUrl: rosterRepoOriginUrl(record),
    ...account,
    lastOpenedAt: record.lastOpenedAt > 0 ? new Date(record.lastOpenedAt).toISOString() : null,
    booted,
    runningCount,
    attentionCount,
    lanes: visibleLanes.map((lane) => mapLane(lane, disk.prWaitingReasonByLaneId)),
    chats,
  };
  if (!current()) return project;
  if (booted) {
    unbootedProjectMemo.delete(record.projectId);
    const result = reuseUnchangedBootedProject(record.projectId, project);
    if (visibility && visibility.revision === revision) {
      visibility.service = service ?? undefined;
      visibility.project = result;
      visibility.sourceLanes = sourceLanes;
    }
    return result;
  }
  bootedProjectReuseCache.delete(record.projectId);
  unbootedProjectMemo.set(record.projectId, {
    disk,
    sidecarFolderIdentity,
    recordKey,
    validUntilMs: memoValidUntilMs(disk, Date.now()),
    project,
  });
  return project;
}

// --- Cross-project "quick look" transcript resolver --------------------------

export type ForeignChatProjectRegistry = {
  list(): { projectId: string; rootPath: string }[];
};

// A chat session id is a filename segment: reject anything that could escape
// the transcripts dir (path separators, `..`, nul) before it ever touches the
// filesystem. Real ids are UUID/nanoid-shaped.
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Builds a resolver that maps (registered foreign project, sessionId) to that
 * session's on-disk chat transcript JSONL path — the security boundary for
 * cross-project chat streaming. It ONLY resolves projects present in the
 * registry and ONLY returns paths confined to that project's `.ade`
 * transcripts dir; everything else yields null. Never boots a runtime.
 */
export function createForeignChatTranscriptResolver(args: {
  projectRegistry: ForeignChatProjectRegistry;
  /** A project refused as too slow to open: its transcripts are not stat'd here. */
  isOpenBlocked?: (projectId: string) => boolean;
  /**
   * The DAEX Scouts scope (its runtime's own project id and state folder):
   * its scouts' chats are served like a registered project's. Null until the
   * scouts host is built, or with no scouts host.
   */
  botsScope?: () => { projectId: string; rootPath: string } | null;
}): SyncForeignChatTranscriptResolver {
  return {
    resolveTranscriptPath: ({ projectId, projectRootPath, sessionId }) => {
      const safeSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
      if (!SAFE_SESSION_ID.test(safeSessionId)) return null;

      const requestedProjectId = typeof projectId === "string" ? projectId.trim() : "";
      const requestedRootPath = normalizePath(projectRootPath);
      const bots = requestedProjectId ? args.botsScope?.() ?? null : null;
      let rootPath: string;
      if (bots && requestedProjectId === bots.projectId) {
        if (requestedRootPath && !pathsEqual(bots.rootPath, requestedRootPath)) return null;
        rootPath = bots.rootPath;
      } else {
        const records = args.projectRegistry.list();
        const byId = requestedProjectId
          ? records.find((entry) => entry.projectId === requestedProjectId)
          : undefined;
        // Platform path identity: case-folded on Windows and macOS, so a root
        // spelled with different casing still names the registered project.
        const byRoot = requestedRootPath
          ? records.find((entry) => pathsEqual(entry.rootPath, requestedRootPath))
          : undefined;
        // Both selectors given: the project the id names must live at that
        // root, or a request for one project could be answered from another's
        // transcripts.
        if (byId && requestedRootPath && !pathsEqual(byId.rootPath, requestedRootPath)) return null;
        const record = byId ?? byRoot;
        if (!record || args.isOpenBlocked?.(record.projectId)) return null;
        rootPath = record.rootPath;
      }

      const layout = resolveAdeLayout(rootPath);
      const chatTranscriptsDir = path.resolve(layout.chatTranscriptsDir);
      const legacyTranscriptsDir = path.resolve(layout.transcriptsDir);
      // Mirror the chat service's candidate order: the dedicated chat dir
      // first, then the legacy `<transcripts>/<id>.chat.jsonl` location that
      // older/restored sessions may still be writing. Defense in depth: a
      // validated session id already can't traverse, but confirm each
      // resolved path stays inside its transcripts dir.
      const dedicatedPath = path.resolve(path.join(chatTranscriptsDir, `${safeSessionId}.jsonl`));
      if (!dedicatedPath.startsWith(chatTranscriptsDir + path.sep)) return null;
      const legacyPath = path.resolve(path.join(legacyTranscriptsDir, `${safeSessionId}.chat.jsonl`));
      if (!legacyPath.startsWith(legacyTranscriptsDir + path.sep)) return null;
      return resolveReadableHistoryPath(dedicatedPath)
        ?? resolveReadableHistoryPath(legacyPath)
        ?? dedicatedPath;
    },
  };
}

/**
 * Build the all-projects chat roster: every recent project plus the host's own
 * project's lanes + work sessions (agent chats, chat-owned shell rows, and
 * standalone CLI sessions — live or ended), sourced cheaply from disk, with
 * live status overlaid for any already-booted scope. Projects are sorted
 * most-recently-opened first.
 */
export async function buildRosterSnapshot(args: BuildRosterSnapshotArgs): Promise<SyncRosterProject[]> {
  const scan = ++nextRosterScan;
  const registered = args.projectRegistry.listForRpc
    ? await args.projectRegistry.listForRpc()
    : args.projectRegistry.list();
  acceptRosterScan(scan);
  const current = () => latestRosterScan === scan;
  const records = registered
    .filter(
      (record) =>
        record.catalogVisibility === "recent" ||
        record.projectId === args.hostProjectId,
    )
    .slice()
    .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);

  // Check refusals before yielding on the first project. A newer scan
  // can reconnect and hit a busy database before we reach a later row.
  if (current()) {
    for (const record of records) {
      if (unavailable(record, args.scopeRegistry)) evictProjectDisk(record.rootPath);
    }
  }

  // Read the signed-in account once, and only when a record is linked.
  let accountUserId: string | null | undefined;
  const readAccountUserId = (): string | null => {
    if (accountUserId === undefined) accountUserId = args.accountUserId?.() ?? null;
    return accountUserId;
  };
  // Yield between projects so even a cold scan over many unbooted projects
  // never starves Brain RPCs or heartbeat timers in one event-loop turn.
  const projects: SyncRosterProject[] = [];
  const activeDbPaths = new Set<string>();
  for (let index = 0; index < records.length; index += 1) {
    if (index > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const record = records[index]!;
    const account = publicAccountProjectFields(record, readAccountUserId);
    const building = withScopeSnapshot((until) =>
      buildRosterProject(record, current, args.scopeRegistry, activeDbPaths, until, args.logger, account));
    const project = await building.catch((error) => {
      args.logger?.warn?.("sync_host.roster_project_build_failed", {
        projectId: record.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return emptyRosterProject(record, account, false);
    });
    projects.push(project);
  }
  // Prune using only layouts already resolved by this snapshot.
  if (current() && (diskProjectCache.size > activeDbPaths.size || diskDbSchemaCache.size > activeDbPaths.size)) {
    const pruneNow = Date.now();
    for (const [dbPath, entry] of diskProjectCache) {
      if (!activeDbPaths.has(dbPath) || pruneNow >= entry.expiresAt) {
        diskProjectCache.delete(dbPath);
      }
    }
    for (const dbPath of diskDbSchemaCache.keys()) {
      if (!activeDbPaths.has(dbPath)) {
        diskDbSchemaCache.delete(dbPath);
      }
    }
  }
  // The account changed while the build ran: its links were made for the
  // account read above, so none of them goes out.
  if (accountUserId !== undefined && (args.accountUserId?.() ?? null) !== accountUserId) {
    return projects.map((project) => {
      const unlinked = { ...project };
      delete unlinked.accountProjectId;
      return unlinked;
    });
  }
  return projects;
}
