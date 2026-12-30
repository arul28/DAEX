import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { AdeDb, RemoteSettleTupleChange } from "../state/kvDb";
import { laneAcceptsSessionsSql } from "../lanes/leadLaneSessions";
import type { Logger } from "../logging/logger";
import { deletePullRequestChatLinksForSessions } from "../prs/pullRequestRowCleanup";
import { removeCursorMcpPlugin } from "../mcp/cursorMcpPluginDir";
import { DEFAULT_PROCESS_REGISTRY_LIVENESS_WINDOW_MS, type ProcessRegistryService } from "../runtime/processRegistryService";
import { RESTART_RESUME_MAX_AGE_MS } from "../../../shared/chatAutoResume";
import { chatToolProvider, isChatToolType, isLiveChatToolType } from "../../../shared/sessionSpawnNesting";
import { createSettleLifecycleWriter, isLeadSql, settledAtSql } from "./settleLifecycleWriter";
import { createAgentShellCleanup } from "./agentShellCleanup";
import {
  normalizeSettledCursor,
  pageOfMergedSessions,
  resolveSessionPageLimits,
  settledRoomFor,
} from "./sessionPagination";
import type { SettleAbortedReason, SettleAbortedSession, SettleSessionsOutcome } from "./settlingStateRegistry";
import type { SettleCheckOutcome } from "./settleTurnCheck";
import type { SubagentLink } from "./settleWiring";
import type {
  ClaudeSessionPointer,
  SessionAttentionSource,
  SessionSettleSource,
  SessionSettleOverride,
  SessionWakeReason,
  TerminalSessionDetail,
  TerminalSessionChangedEvent,
  TerminalResumeMetadata,
  TerminalResumeProvider,
  TerminalRuntimeState,
  TerminalSessionStatus,
  TerminalSessionSummary,
  TerminalToolType,
  ListSessionsArgs,
  UpdateSessionMetaArgs,
  SessionActivityReport,
  SessionActivityValue,
  LaneType,
} from "../../../shared/types";
import { isAgentChatDroidPermissionMode } from "../../../shared/types/chat";
import { normalizeSessionStatusNote } from "../../../shared/sessionStatusNote";
import {
  createSessionWorkGroupId,
  normalizeSessionWorkGroup,
  normalizeWorkGroupId,
  normalizeWorkGroupName,
  parseSessionWorkGroupJson,
  serializeSessionWorkGroup,
  type SessionPrFollowUpVerdict,
  type SessionWorkGroup,
  type WorkGroupSummary,
} from "../../../shared/workGroups";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isCopilotGithubUserId } from "../../../shared/types/copilotAccounts";
import {
  normalizeSessionLeadConfig,
  parseSessionLeadConfigJson,
  serializeSessionLeadConfig,
  withoutLeadSettleAndSnooze,
  LEAD_STAYS_OPEN_MESSAGE,
  type SessionLeadConfig,
} from "../../../shared/lead";
import {
  isSessionActivityValue,
  nextAgentActivityReport,
  nextDetectedActivityReport,
  normalizeSessionActivityReport,
} from "../../../shared/sessionActivity";
import {
  isTrackedAgentCliToolType,
  parseSessionSettleOverride,
  SESSION_WAKE_REASONS,
} from "../../../shared/types";
import { isSettleTupleSettled, isWakingSessionError } from "../../../shared/sessionCanonicalState";
import { stripAnsi } from "../../../shared/ansiStrip";
import { isRouteHomeId } from "../../../shared/cliLaunch";
import { parseOpenCodeSelection } from "../../../shared/connectionPreferences";
import { isConnectionRoute } from "../../../shared/connectionRoute";
import { readHistoryFileSync } from "../storage/historyCompression";
import { resolveChatTranscriptReadPath } from "../storage/legacyChatTranscripts";
import {
  buildTrackedCliResumeCommand,
  defaultResumeCommandForTool,
  normalizeResumeCommand,
  parseTrackedCliLaunchConfig,
  parseTrackedCliResumeCommand,
  providerFromTool,
  sanitizeResumeTargetId,
} from "../../utils/terminalSessionSignals";

type SessionRow = {
  id: string;
  laneId: string;
  laneName: string;
  laneType: LaneType | null;
  ptyId: string | null;
  ownerPid: number | null;
  ownerProcessStartedAt: string | null;
  tracked: number;
  pinned: number;
  manuallyNamed: number;
  goal: string | null;
  toolType: string | null;
  title: string;
  status: TerminalSessionStatus;
  startedAt: string;
  endedAt: string | null;
  archivedAt: string | null;
  settledAt: string | null;
  statusNote: string | null;
  workGroupJson: string | null;
  leadJson: string | null;
  activityStatusJson: string | null;
  activityStatusChangedAt: string | null;
  attentionRequestedAt: string | null;
  attentionMessage: string | null;
  attentionSource: string | null;
  lastTurnFailedAt: string | null;
  settleOverride: string | null;
  settleSource: string | null;
  settleNudgeTurnId: string | null;
  settleNudgeDoneProbability: number | null;
  settleNudgeDismissedTurnId: string | null;
  snoozedUntil: string | null;
  snoozedAt: string | null;
  wokeAt: string | null;
  wokeReason: string | null;
  exitCode: number | null;
  transcriptPath: string;
  headShaStart: string | null;
  headShaEnd: string | null;
  lastOutputPreview: string | null;
  lastActivityAt: string | null;
  summary: string | null;
  resumeCommand: string | null;
  resumeMetadataJson: string | null;
  chatSessionId: string | null;
};

type ClaudeSessionRow = {
  sessionId: string;
  laneId: string;
  laneName: string;
  chatSessionId: string | null;
  title: string | null;
  tagsJson: string | null;
  createdAt: string;
  updatedAt: string;
};

// A dead PTY has no sign-in hold to release. Leave every other attention owner intact.
const CLEAR_STALE_SIGN_IN_SQL = `
  attention_requested_at = case when attention_source = 'sign_in' then null else attention_requested_at end,
  attention_message = case when attention_source = 'sign_in' then null else attention_message end,
  attention_source = nullif(attention_source, 'sign_in')`;

export const STALE_RUNNING_SESSION_FRESH_ACTIVITY_GRACE_MS = 2 * 60 * 1000;

/**
 * How long a host must wait before re-running `reconcileStaleRunningSessions`
 * after startup.
 *
 * BOTH windows have to elapse or the rescan just skips the same rows again: the
 * owner is only provably gone once the process registry stops counting it live,
 * and a row with fresh activity is held back until its grace expires. Owned
 * here, next to the grace it is built from, so the two hosts that schedule the
 * rescan — desktop `main.ts` and the brain's `bootstrap.ts` — cannot drift.
 */
export const STALE_RUNNING_SESSION_RESCAN_DELAY_MS = Math.max(
  DEFAULT_PROCESS_REGISTRY_LIVENESS_WINDOW_MS,
  STALE_RUNNING_SESSION_FRESH_ACTIVITY_GRACE_MS,
) + 1_000;

/** Bounded so a large sweep cannot open a chat-service read per session at once. */
const SETTLE_CHECK_CONCURRENCY = 4;
/** Set once the one-time archived-lane session backfill has run in this project. */
const ARCHIVED_LANE_SESSIONS_BACKFILL_KEY = "lane_archive.sessions_backfill.v1";

const SESSION_COLUMNS = `
  s.id as id,
  s.lane_id as laneId,
  l.name as laneName,
  l.lane_type as laneType,
  s.pty_id as ptyId,
  s.owner_pid as ownerPid,
  s.owner_process_started_at as ownerProcessStartedAt,
  s.tracked as tracked,
  s.pinned as pinned,
  s.manually_named as manuallyNamed,
  s.goal as goal,
  s.tool_type as toolType,
  s.title as title,
  s.status as status,
  s.started_at as startedAt,
  s.ended_at as endedAt,
  s.archived_at as archivedAt,
  ${settledAtSql("s")} as settledAt,
  s.status_note as statusNote,
  s.work_group_json as workGroupJson,
  s.lead_json as leadJson,
  s.activity_status_json as activityStatusJson,
  s.activity_status_changed_at as activityStatusChangedAt,
  s.attention_requested_at as attentionRequestedAt,
  s.attention_message as attentionMessage,
  s.attention_source as attentionSource,
  s.last_turn_failed_at as lastTurnFailedAt,
  s.settle_override as settleOverride,
  s.settle_source as settleSource,
  s.settle_nudge_turn_id as settleNudgeTurnId,
  s.settle_nudge_done_probability as settleNudgeDoneProbability,
  s.settle_nudge_dismissed_turn_id as settleNudgeDismissedTurnId,
  s.snoozed_until as snoozedUntil,
  s.snoozed_at as snoozedAt,
  s.woke_at as wokeAt,
  s.woke_reason as wokeReason,
  s.exit_code as exitCode,
  s.transcript_path as transcriptPath,
  s.head_sha_start as headShaStart,
  s.head_sha_end as headShaEnd,
  s.last_output_preview as lastOutputPreview,
  s.last_output_at as lastActivityAt,
  s.summary as summary,
  s.resume_command as resumeCommand,
  s.resume_metadata_json as resumeMetadataJson,
  s.chat_session_id as chatSessionId
`;

export const CLAUDE_SESSION_POINTER_MAX_LIMIT = 5000;

const CLAUDE_SESSION_COLUMNS = `
  c.session_id as sessionId,
  c.lane_id as laneId,
  l.name as laneName,
  c.chat_session_id as chatSessionId,
  c.title as title,
  c.tags_json as tagsJson,
  c.created_at as createdAt,
  c.updated_at as updatedAt
`;

function isResumeProvider(value: unknown): value is TerminalResumeProvider {
  return value === "claude"
    || value === "codex"
    || value === "cursor"
    || value === "droid"
    || value === "opencode"
    || value === "pi"
    || value === "muse"
    || value === "qwen"
    || value === "kimi"
    || value === "grok"
    || value === "copilot"
    || value === "antigravity";
}

function normalizeAttentionSource(value: unknown): SessionAttentionSource | null {
  return value === "agent_explicit"
    || value === "provider_structured"
    || value === "user"
    || value === "linear"
    || value === "turn_end_question"
    || value === "cli_prompt"
    || value === "sign_in"
    ? value
    : null;
}

function normalizeSettleSource(value: unknown): SessionSettleSource | null {
  return value === "agent_explicit" || value === "user" || value === "pr_merge" || value === "operator"
    ? value
    : null;
}

function normalizeResumeMetadata(raw: unknown): TerminalResumeMetadata | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const provider = isResumeProvider(record.provider) ? record.provider : null;
  const targetKind = record.targetKind === "session" || record.targetKind === "thread" ? record.targetKind : null;
  const legacyTarget = typeof record.target === "string" ? record.target.trim() : "";
  const rawTargetId = typeof record.targetId === "string" ? record.targetId.trim() : legacyTarget;
  const targetId = sanitizeResumeTargetId(rawTargetId);
  const launchRecord = record.launch != null && typeof record.launch === "object" && !Array.isArray(record.launch)
    ? (record.launch as Record<string, unknown>)
    : {};
  type LaunchPermissionMode = TerminalResumeMetadata["launch"]["permissionMode"];
  let permissionMode: LaunchPermissionMode | null = null;
  if (typeof launchRecord.permissionMode === "string") {
    permissionMode = launchRecord.permissionMode as LaunchPermissionMode;
  } else if (typeof record.permissionMode === "string") {
    permissionMode = record.permissionMode as LaunchPermissionMode;
  }
  const claudePermissionMode = typeof launchRecord.claudePermissionMode === "string" ? launchRecord.claudePermissionMode : null;
  const model = typeof launchRecord.model === "string" && launchRecord.model.trim().length
    ? launchRecord.model.trim()
    : null;
  const reasoningEffort = typeof launchRecord.reasoningEffort === "string" && launchRecord.reasoningEffort.trim().length
    ? launchRecord.reasoningEffort.trim()
    : null;
  const fastMode = typeof launchRecord.fastMode === "boolean"
    ? launchRecord.fastMode
    : typeof launchRecord.codexFastMode === "boolean"
      ? launchRecord.codexFastMode
      : null;
  const codexApprovalPolicy = launchRecord.codexApprovalPolicy === "untrusted"
    || launchRecord.codexApprovalPolicy === "on-request"
    || launchRecord.codexApprovalPolicy === "on-failure"
    || launchRecord.codexApprovalPolicy === "auto-review"
    || launchRecord.codexApprovalPolicy === "never"
    ? launchRecord.codexApprovalPolicy
    : null;
  const codexSandbox = launchRecord.codexSandbox === "read-only"
    || launchRecord.codexSandbox === "workspace-write"
    || launchRecord.codexSandbox === "danger-full-access"
    ? launchRecord.codexSandbox
    : null;
  const codexConfigSource = launchRecord.codexConfigSource === "flags" || launchRecord.codexConfigSource === "config-toml"
    ? launchRecord.codexConfigSource
    : null;
  // WHY: the launch identity is the whole point of `--instance` / `--preset` /
  // `--credential`. It is read back on resume (`trackedCliResumePresetId` and
  // the instance re-resolve), so dropping it here would silently reattach a
  // terminal to the provider's default account or sign-in — the one failure
  // mode the mirror fields on `TerminalResumeMetadata` exist to prevent. Both
  // the `launch` copy and the top-level mirror are normalized, and a writer
  // that set only one still round-trips with both.
  const identityField = (key: "instanceId" | "presetId" | "credentialId"): string | null => {
    const fromLaunch = typeof launchRecord[key] === "string" ? (launchRecord[key] as string).trim() : "";
    if (fromLaunch) return fromLaunch;
    const fromRoot = typeof record[key] === "string" ? (record[key] as string).trim() : "";
    return fromRoot || null;
  };
  const instanceId = identityField("instanceId");
  // Retain a refusal on corrupt billing metadata. Removing the identity
  // would reopen the terminal under the machine's own sign-in.
  const original = launchRecord.presetId ?? record.presetId;
  const inconsistentRoute = (launchRecord.presetId != null && record.presetId != null && launchRecord.presetId !== record.presetId)
    || (typeof original === "string" && isConnectionRoute(original) && (
      original !== original.trim() || (launchRecord.model != null && launchRecord.model !== model)
      || launchRecord.instanceId != null || record.instanceId != null
      || launchRecord.credentialId != null || record.credentialId != null || launchRecord.routeHomeId
    ));
  const presetId = inconsistentRoute ? "connection.invalid" : identityField("presetId");
  const credentialId = identityField("credentialId");
  const choices = [launchRecord.openCodeSelection, record.openCodeSelection]
    .filter(value => value !== undefined).map(parseOpenCodeSelection);
  const versions = [launchRecord.connectionKeyVersion, record.connectionKeyVersion].filter(value => value !== undefined);
  const choice = choices[0];
  const version = versions[0];
  const openCodeIdentity = {
    ...(choices.length ? { openCodeSelection: choice && choices.every(other =>
      other?.id === choice.id && other.source === choice.source && other.keyVersion === choice.keyVersion) ? choice : null } : {}),
    ...(versions.length ? { connectionKeyVersion: typeof version === "string" && /^[A-Za-z0-9._:+/=~-]{1,256}$/.test(version)
      && versions.every(other => other === version) ? version : "" } : {}),
  };
  // Keep a damaged ID as zero. Without it, a resume would use the default account.
  const githubUserId = provider !== "copilot" || launchRecord.githubUserId === undefined
    ? undefined
    : isCopilotGithubUserId(launchRecord.githubUserId) ? launchRecord.githubUserId : 0;
  // Only the folder-name shape: the id becomes a path on resume.
  const routeHomeId = !instanceId && !presetId && !credentialId
    && isRouteHomeId(launchRecord.routeHomeId)
    ? launchRecord.routeHomeId
    : null;
  const importedFromRecord = record.importedFrom != null && typeof record.importedFrom === "object" && !Array.isArray(record.importedFrom)
    ? record.importedFrom as Record<string, unknown>
    : null;
  const importedFromProvider = isResumeProvider(importedFromRecord?.provider)
    ? importedFromRecord.provider
    : null;
  const importedFromTargetId = sanitizeResumeTargetId(
    typeof importedFromRecord?.targetId === "string" ? importedFromRecord.targetId : null,
  );
  const importedFromMode = importedFromRecord?.mode === "fork" ? "fork" : importedFromRecord?.mode === "resume" ? "resume" : null;
  const importedFromAt = typeof importedFromRecord?.importedAt === "string" && importedFromRecord.importedAt.trim().length
    ? importedFromRecord.importedAt.trim()
    : null;
  if (!provider || !targetKind) return null;
  return {
    provider,
    targetKind,
    targetId,
    launch: {
      ...(permissionMode ? { permissionMode } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(fastMode !== null ? { fastMode } : {}),
      ...(fastMode === true && launchRecord.fastTier === "ultrafast" ? { fastTier: "ultrafast" as const } : {}),
      ...(claudePermissionMode ? { claudePermissionMode: claudePermissionMode as TerminalResumeMetadata["launch"]["claudePermissionMode"] } : {}),
      ...(codexApprovalPolicy ? { codexApprovalPolicy: codexApprovalPolicy as TerminalResumeMetadata["launch"]["codexApprovalPolicy"] } : {}),
      ...(codexSandbox ? { codexSandbox: codexSandbox as TerminalResumeMetadata["launch"]["codexSandbox"] } : {}),
      ...(codexConfigSource ? { codexConfigSource: codexConfigSource as TerminalResumeMetadata["launch"]["codexConfigSource"] } : {}),
      ...(isAgentChatDroidPermissionMode(launchRecord.droidPermissionCeiling)
        ? { droidPermissionCeiling: launchRecord.droidPermissionCeiling }
        : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(presetId ? { presetId } : {}),
      ...(credentialId ? { credentialId } : {}),
      ...openCodeIdentity,
      ...((provider === "antigravity" || provider === "copilot") && launchRecord.disableAutomaticApiKey === true ? { disableAutomaticApiKey: true } : {}),
      ...(githubUserId !== undefined ? { githubUserId } : {}),
      ...(routeHomeId ? { routeHomeId } : {}),
    },
    ...(importedFromProvider && importedFromTargetId && importedFromMode
      ? {
          importedFrom: {
            provider: importedFromProvider,
            targetId: importedFromTargetId,
            mode: importedFromMode,
            ...(importedFromAt ? { importedAt: importedFromAt } : {}),
          },
        }
      : {}),
    ...(legacyTarget ? { target: legacyTarget } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(presetId ? { presetId } : {}),
    ...(credentialId ? { credentialId } : {}),
    ...openCodeIdentity,
    ...normalizeSpawnLineage(record),
  };
}

/** Who launched a CLI session, and as what. Stored with the session's metadata. */
type SessionSpawnLineage = Pick<TerminalResumeMetadata, "orchestrationParentSessionId" | "launchedBySessionId" | "spawnKind" | "inheritedUnattended"> & { reportingTakenOver?: boolean };

/**
 * The spawn lineage in a stored metadata record, whether or not the record is
 * resumable. A CLI ADE cannot resume (Devin: it never learns the session id)
 * has no resume metadata, but an agent that launched it still owns it: the
 * link drives the spawn card, the completion report and the parent's right to
 * write to the terminal.
 */
function normalizeSpawnLineage(raw: unknown): SessionSpawnLineage {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const orchestrationParentSessionId = typeof record.orchestrationParentSessionId === "string"
    ? record.orchestrationParentSessionId.trim()
    : "";
  const launchedBySessionId = typeof record.launchedBySessionId === "string"
    ? record.launchedBySessionId.trim()
    : "";
  const spawnKind = record.spawnKind === "subagent" || record.spawnKind === "peer"
    ? record.spawnKind
    : null;
  return {
    ...(record.inheritedUnattended === true ? { inheritedUnattended: true } : {}),
    ...(orchestrationParentSessionId ? { orchestrationParentSessionId } : {}),
    ...(launchedBySessionId ? { launchedBySessionId } : {}),
    ...(spawnKind ? { spawnKind } : {}),
    ...(spawnKind === "peer" && record.reportingTakenOver === true ? { reportingTakenOver: true } : {}),
  };
}

/** Decode terminal metadata the same way for live rows and Recently deleted. */
export function readStoredSessionMetadata(json: string | null): {
  resumeMetadata: TerminalResumeMetadata | null;
  lineage: SessionSpawnLineage;
} {
  if (json) {
    try {
      const stored = JSON.parse(json) as unknown;
      return { resumeMetadata: normalizeResumeMetadata(stored), lineage: normalizeSpawnLineage(stored) };
    } catch {
      // A damaged record can still be opened as a fresh terminal.
    }
  }
  return { resumeMetadata: null, lineage: {} };
}

/**
 * The chat that started a chat, from its stored metadata column: its
 * orchestration parent, else (also when that is blank) its launcher. Null when
 * unknown or unreadable.
 */
export function spawnParentOfStoredMetadata(json: string | null | undefined): string | null {
  if (!json) return null;
  const lineage = normalizeSpawnLineage(JSON.parse(json) as unknown);
  return lineage.orchestrationParentSessionId ?? lineage.launchedBySessionId ?? null;
}

/** A row's own lineage, to carry across a metadata write that does not name one. */
function sessionSpawnLineage(session: TerminalSessionSummary | null | undefined): SessionSpawnLineage {
  return normalizeSpawnLineage(session ?? null);
}

/**
 * The stored metadata column: the resume metadata with the session's lineage
 * kept on it, or, for a session with no resume metadata, the lineage alone.
 * `normalizeResumeMetadata` reads a lineage-only record as no resume metadata.
 */
function serializeResumeMetadata(
  metadata: TerminalResumeMetadata | null | undefined,
  lineage: SessionSpawnLineage = {},
): string | null {
  if (metadata) return JSON.stringify({ ...lineage, ...metadata });
  return Object.keys(lineage).length ? JSON.stringify(lineage) : null;
}

function deriveResumeMetadataCommand(
  metadata: TerminalResumeMetadata | null | undefined,
  legacyResumeCommand: string | null,
  toolType: TerminalToolType | null,
): string | null {
  if (metadata) {
    return buildTrackedCliResumeCommand(metadata);
  }
  return normalizeResumeCommand(legacyResumeCommand, toolType);
}

function parseLaunchMetadataFromCurrentSession(
  currentSession: TerminalSessionSummary | null,
): TerminalResumeMetadata | null {
  if (!currentSession) return null;
  const currentMetadata = currentSession.resumeMetadata ?? null;
  if (currentMetadata) return currentMetadata;

  const provider = providerFromTool(currentSession.toolType);
  if (!provider) return null;

  return {
    provider,
    targetKind: provider === "codex" ? "thread" : "session",
    targetId: null,
    launch: {},
  };
}

function normalizeClaudeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of value) {
    const tag = typeof entry === "string" ? entry.trim() : "";
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

function parseClaudeTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    return normalizeClaudeTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

function serializeClaudeTags(tags: string[]): string | null {
  const normalized = normalizeClaudeTags(tags);
  return normalized.length ? JSON.stringify(normalized) : null;
}

function normalizeOwnerPid(ownerPid: unknown): number | null {
  if (typeof ownerPid !== "number" || !Number.isFinite(ownerPid)) return null;
  const normalized = Math.trunc(ownerPid);
  return normalized > 0 ? normalized : null;
}

function normalizeOwnerProcessStartedAt(startedAt: unknown): string | null {
  const normalized = typeof startedAt === "string" ? startedAt.trim() : "";
  return normalized.length ? normalized : null;
}

/** One key for one owner identity: a pid means nothing without the process start time. */
function ownerIdentityKey(pid: number, startedAt: string): string {
  return `${pid}\0${startedAt}`;
}

/**
 * Normalize a persisted timestamp column to a valid ISO string or null, so
 * downstream idle-age math never keys off an empty/garbage string (which would
 * otherwise show a misleading floored age instead of "no activity recorded").
 */
function normalizeIsoTimestamp(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  return Number.isFinite(Date.parse(text)) ? text : null;
}

function normalizeOptionalText(value: unknown, maxChars: number): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length ? text.slice(0, maxChars) : null;
}

function normalizeSettleOverride(value: unknown): SessionSettleOverride | null {
  // undefined (unrecognized) collapses to null here — this is the persistence
  // boundary, and the throwing parsers upstream have already rejected garbage.
  return parseSessionSettleOverride(value) ?? null;
}

function normalizeWakeReason(value: unknown): SessionWakeReason | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (SESSION_WAKE_REASONS as readonly string[]).includes(text)
    ? (text as SessionWakeReason)
    : null;
}

function normalizeSessionIds(sessionIds: string[]): string[] {
  return Array.from(new Set(
    (Array.isArray(sessionIds) ? sessionIds : [])
      .map((sessionId) => (typeof sessionId === "string" ? sessionId.trim() : ""))
      .filter(Boolean),
  ));
}

export type SettledChat = { sessionId: string; laneId: string; provider: string | null };
type SettleCommitGuard = (sessionId: string) => boolean;

export function createSessionService({
  db,
  logger,
  checkSettle,
  onRemoteSettleWrite,
  onChatSettled,
  listSubagentLinks,
  activeWatchSessionIds,
}: {
  activeWatchSessionIds?: () => readonly string[];
  db: AdeDb;
  /** Optional: the delete cascade's best-effort PR-link purge and the clean-stop owner scan report through it. */
  logger?: Logger;
  /**
   * Refuses a settle while the session's turn is running (`settleTurnCheck.ts`).
   * It stops nothing: settle is a classification, and a settled chat keeps its
   * background work, scheduled wakes and subagents. Awaited INSIDE the settling
   * window, which is what makes the suspension point safe: the window is
   * exclusive (R4), abortable (R1/R6) and in-memory so a crash resolves to
   * not-settled. Late-bound, because the chat service is built later.
   */
  checkSettle?: (sessionId: string) => Promise<SettleCheckOutcome>;
  /**
   * Fired when a peer's settle-tuple write had to be reconciled. Telemetry
   * only: post-step-0 this should be zero in the field, and if it is not we
   * want to know which writer is still out there before deciding whether a
   * protocol-level token is justified.
   */
  onRemoteSettleWrite?: (args: { columns: string[]; changesetSessionCount: number }) => void;
  /**
   * Fired after a chat's settle that this host declared has landed. Not fired
   * for a shell or a tracked CLI session. A subagent that follows its settled
   * parent is not reported: the caller settled one chat, and a listener must
   * hear about one. A peer's settle is not reported either; the host that
   * declared it reports it.
   */
  onChatSettled?: (chat: SettledChat) => void;
  /**
   * The subagents of these sessions (not peers). Late-bound like the check,
   * because the chat service that knows the lineage is built later. A settled
   * parent settles its subagents too, so a lane is not left holding orphan
   * subagents of work the user already filed away; unsettling the parent
   * brings them back.
   */
  listSubagentLinks?: (parentSessionIds: readonly string[]) => Promise<SubagentLink[]>;
}) {
  const changeListeners = new Set<(event: TerminalSessionChangedEvent) => void>();

  // Every settle-tuple mutation goes through this writer; see
  // `settleLifecycleWriter.ts` for why it is its own module and what the
  // revision guarantees.
  const settleLifecycle = createSettleLifecycleWriter(db);
  const writeSettleLifecycle = settleLifecycle.write;
  const statusNoteUpdatedAtById = new Map<string, string>();

  /**
   * The settle-tuple clear a turn start makes. The pending nudge marker
   * invalidates any Jev answer already in flight: a unique value lets the
   * eventual write fail its compare-and-set.
   */
  const turnStartSettleClear = () => ({
    kind: "clearOnActivity" as const,
    cause: "turn_start" as const,
    settleNudgeTurnId: `pending:${randomUUID()}`,
  });

  /**
   * Shared skeleton for the single-session lifecycle mutators: trim, existence
   * probe, run the mutation, broadcast. Settle-tuple writes inside `run` go
   * through `writeSettleLifecycle`; everything else keeps its SQL at the call
   * site.
   */
  const mutateSessionMeta = (sessionId: string, run: (id: string) => void): boolean => {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    const existing = db.get<{ present: number }>(
      "select 1 as present from terminal_sessions where id = ? limit 1",
      [trimmed],
    );
    if (!existing) return false;
    run(trimmed);
    emitChanged({ sessionId: trimmed, reason: "meta-updated" });
    return true;
  };

  /**
   * Notify same-lane ancestor chats when a nested child's Lead or pinned-Lead
   * state changes so cached `settledSubagentCount` badges refresh in place.
   */
  const emitAncestorSubagentCountChanges = (sessionId: string, laneId: string): void => {
    const visited = new Set<string>([sessionId]);
    let currentId = sessionId;
    for (let depth = 0; depth < 8; depth += 1) {
      const link = db.get<{ parentId: string | null; parentLaneId: string | null }>(
        `select sl.orchestration_parent_session_id as parentId, p.lane_id as parentLaneId
           from session_spawn_lineage sl
           join terminal_sessions p on p.id = sl.orchestration_parent_session_id
          where sl.session_id = ?
            and sl.spawn_kind = 'subagent'
            and p.archived_at is null`,
        [currentId],
      );
      const parentId = link?.parentId?.trim() ?? "";
      if (!parentId || link?.parentLaneId !== laneId || visited.has(parentId)) break;
      visited.add(parentId);
      emitChanged({ sessionId: parentId, reason: "meta-updated" });
      currentId = parentId;
    }
  };

  const writeLeadJson = (id: string, lead: SessionLeadConfig | null): void => {
    const serialized = serializeSessionLeadConfig(lead);
    mutateSessionMeta(id, (targetId) => {
      db.run(
        "update terminal_sessions set lead_json = ? where id = ?",
        [serialized, targetId],
      );
    });
  };

  /** The Leads among `ids`: these never settle or snooze. */
  const leadIdsAmong = (ids: readonly string[]): Set<string> => {
    if (!ids.length) return new Set();
    const rows = db.all<{ id: string; leadJson: string | null }>(
      `select id, lead_json as leadJson from terminal_sessions where lead_json is not null and id in (${ids.map(() => "?").join(", ")})`,
      [...ids],
    );
    return new Set(rows.filter((row) => parseSessionLeadConfigJson(row.leadJson)).map((row) => row.id));
  };

  /**
   * After a settle or snooze write: without the ones that another process made a Lead since the caller looked. The write
   * itself left them out (`NOT_A_LEAD`), so nothing is reported or announced for them.
   */
  const withoutLeads = (ids: string[]): string[] => {
    const leads = leadIdsAmong(ids);
    return leads.size ? ids.filter((id) => !leads.has(id)) : ids;
  };

  const refuseForLead = (sessionId: string): void => {
    if (leadIdsAmong([sessionId.trim()]).size > 0) throw new AdeExpectedError(LEAD_STAYS_OPEN_MESSAGE, "user");
  };

  /** Takes a settle and a snooze off a Lead's own row. Its crew keeps theirs. */
  const reopenLead = (sessionId: string): boolean => {
    const row = db.get<{ marked: number }>(
      `select 1 as marked from terminal_sessions
        where id = ? and (settled_at is not null or settle_override = 'settled' or snoozed_until is not null or woke_at is not null)`,
      [sessionId],
    );
    if (!row) return false;
    writeSettleLifecycle({ intent: { kind: "unsettleDeclared" }, sessionIds: [sessionId] });
    db.run(
      "update terminal_sessions set snoozed_until = null, snoozed_at = null, woke_at = null, woke_reason = null where id = ?",
      [sessionId],
    );
    emitChanged({ sessionId, reason: "meta-updated" });
    return true;
  };

  type ParsedWorkGroupRow = {
    id: string;
    group: SessionWorkGroup;
    settledAt: string | null;
  };

  const readWorkGroupRows = (includeArchived: boolean): ParsedWorkGroupRow[] => {
    const sql = includeArchived
      ? "select id, work_group_json as workGroupJson, settled_at as settledAt from terminal_sessions where work_group_json is not null"
      : "select id, work_group_json as workGroupJson, settled_at as settledAt from terminal_sessions where work_group_json is not null and archived_at is null";
    const rows = db.all<{ id: string; workGroupJson: string | null; settledAt: string | null }>(sql);
    const parsed: ParsedWorkGroupRow[] = [];
    for (const row of rows) {
      const group = parseSessionWorkGroupJson(row.workGroupJson);
      if (group) parsed.push({ id: row.id, group, settledAt: row.settledAt });
    }
    return parsed;
  };

  const resolveWorkGroupTargetId = (rows: readonly ParsedWorkGroupRow[], needle: string): string => {
    const lowerNeedle = needle.toLowerCase();
    let nameMatchId: string | null = null;
    for (const row of rows) {
      if (row.group.id === needle) return needle;
      if (!nameMatchId && row.group.name.trim().toLowerCase() === lowerNeedle) {
        nameMatchId = row.group.id;
      }
    }
    return nameMatchId ?? needle;
  };

  /**
   * The one writer for `activity_status_json`. Skips the write (and the change
   * broadcast) when the row already holds exactly this report, so a detector
   * re-confirming its state or a turn-start clear on an empty row costs a PK
   * read and nothing else.
   */
  const writeSessionActivityRow = (
    sessionId: string,
    next: (current: SessionActivityReport | null, nowIso: string) => SessionActivityReport | null | undefined,
  ): boolean => {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    const existing = db.get<{ activityStatusJson: string | null }>(
      "select activity_status_json as activityStatusJson from terminal_sessions where id = ? limit 1",
      [trimmed],
    );
    if (!existing) return false;
    const current = normalizeSessionActivityReport(existing.activityStatusJson);
    const nowIso = new Date().toISOString();
    const report = next(current, nowIso);
    // `undefined` means "leave the row as it is"; `null` clears it.
    if (report === undefined) return true;
    const json = report ? JSON.stringify(report) : null;
    if (json === (current ? JSON.stringify(current) : null)) return true;
    db.run(
      "update terminal_sessions set activity_status_json = ?, activity_status_changed_at = ? where id = ?",
      [json, nowIso, trimmed],
    );
    emitChanged({ sessionId: trimmed, reason: "meta-updated" });
    return true;
  };

  const writeSessionActivity = (sessionId: string, value: unknown): boolean => {
    if (value !== null && !isSessionActivityValue(value)) {
      throw new Error("setSessionActivity requires a supported activity value or null.");
    }
    return writeSessionActivityRow(sessionId, (current, nowIso) => (
      value === null ? null : nextAgentActivityReport(current, value, nowIso)
    ));
  };

  /**
   * Move a session row back to `running`, restricted to the given scope.
   *
   * One conditional statement, no read-modify-write: the scope predicate lives
   * in the WHERE, so a concurrent writer cannot lose a race against a value
   * this process read earlier. It is a PK seek that matches nothing in the
   * normal case. `status` / `ended_at` / `exit_code` are plain CRR columns (not
   * settle-tuple columns, so this stays outside the settle chokepoint); a
   * simple column write is exactly what cr-sqlite merges by last-writer-wins,
   * and nothing here filters columns out of a changeset. Emits only when a row
   * actually moved, so calling it on an already-running row is idempotent and
   * silent.
   */
  const reopenRow = (sessionId: string, scope: "detached-only" | "any-non-running"): boolean => {
    const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!trimmed) return false;
    const changed = db.runChanged(
      `
        update terminal_sessions
        set status = 'running',
            ended_at = null,
            exit_code = null
        where id = ? and status ${scope === "detached-only" ? "= 'detached'" : "!= 'running'"}
      `,
      [trimmed],
    );
    // Without this, the renderer never learns the session went from
    // stopped/ended back to running, so the Work tab keeps showing the frozen
    // ClosedCliSessionSurface even though the PTY is live and streaming output
    // that remote clients receive.
    if (changed > 0) emitStatusChanged(trimmed);
    return changed > 0;
  };

  /**
   * Undo a stale `detached` on real activity — the repair that lands BETWEEN
   * turns.
   *
   * `reconcileStaleRunningSessions` decides liveness from the process registry,
   * which can be wrong for a session whose owner is another ADE process (or
   * whose registry row has not been observed yet at boot). This one rides every
   * output write instead of waiting for a turn, so a session that keeps
   * streaming for hours is repaired mid-stream. It also covers PTY/CLI
   * sessions, whose only life signal is output and which `reopen` never sees —
   * every `reopen` call site is a chat lifecycle site. Until this fires, an
   * agent-CLI row sits behind the frozen `ClosedCliSessionSurface` (the main
   * pane's "Ended" copy).
   *
   * Narrow on purpose: it reopens only from `detached`. The wider per-turn
   * repair, which reopens from any non-running status, is `reopen`.
   *
   * Only the two activity writers call this, and they only fire while the live
   * runtime in THIS process is producing output for the session — so the caller
   * is by construction the owner, and a genuinely dead session produces no
   * activity and can never be resurrected here.
   */
  const repairStaleDetachOnActivity = (sessionId: string): void => {
    reopenRow(sessionId, "detached-only");
  };

  /**
   * Early wake (hand-raising), shared by every trigger site.
   *
   * A snoozed row wakes BEFORE its timer when a pending approval / input
   * request appears, when a session error strictly NEWER than `snoozed_at`
   * lands, or when a running turn completes. The newer-than comparison is
   * load-bearing: without it the very error the user snoozed on top of
   * re-wakes the row instantly and snooze does nothing.
   *
   * Waking clears the snooze columns and records why, so the UI can show a
   * "woke" marker with its reason until the user visits the row. Timer expiry
   * is NOT handled here — it is derived from `snoozed_until` at read time, so
   * no scheduler or watchdog exists.
   *
   * Returns the recorded reason, or null when the row was not snoozed / the
   * signal did not qualify. Does not broadcast; call sites are already inside
   * a mutation that emits.
   */
  const wakeSnoozedRow = (
    sessionId: string,
    reason: SessionWakeReason,
    opts: { errorAt?: string | null } = {},
  ): SessionWakeReason | null => {
    const row = db.get<{ snoozedUntil: string | null; snoozedAt: string | null }>(
      "select snoozed_until as snoozedUntil, snoozed_at as snoozedAt from terminal_sessions where id = ? limit 1",
      [sessionId],
    );
    const snoozedUntil = normalizeIsoTimestamp(row?.snoozedUntil);
    if (!snoozedUntil) return null;
    if (
      reason === "error"
      && !isWakingSessionError(
        { snoozedUntil, snoozedAt: normalizeIsoTimestamp(row?.snoozedAt) },
        opts.errorAt,
      )
    ) {
      return null;
    }
    db.run(
      `
        update terminal_sessions
        set snoozed_until = null,
            snoozed_at = null,
            woke_at = ?,
            woke_reason = ?
        where id = ?
      `,
      [new Date().toISOString(), reason, sessionId],
    );
    return reason;
  };

  /**
   * Did this session END in failure? The PTY-backed mirror of the canonical
   * failure tier (`canonicalSessionState` rules 3-4), minus the runtime-state
   * check the end write site cannot see:
   *   - a non-zero exit code is the process reporting it died,
   *   - status "failed" covers spawn/setup deaths that never got an exit code,
   *   - "disposed" is a user/system stop, not a failure,
   *   - exit code 0 is the SETTLED path — the process declaring it's done — and
   *     must never raise a hand.
   */
  // In-memory Jev PR follow-up verdicts (fallback cleanly to deterministic cues after restart)
  // and sessions the user explicitly ungrouped so Jev auto-matching respects their choice.
  const prFollowUpVerdicts = new Map<string, SessionPrFollowUpVerdict>();
  const manuallyUngroupedSessionIds = new Set<string>();

  const isFailedSessionEnd = (
    exitCode: number | null | undefined,
    status: TerminalSessionStatus,
  ): boolean => {
    if (status === "disposed") return false;
    if (typeof exitCode === "number" && Number.isFinite(exitCode)) return exitCode !== 0;
    return status === "failed";
  };

  /**
   * The `running` rows whose owner columns and status this database wrote
   * itself, never merged from another machine by sync.
   *
   * Rows synced from another machine carry that machine's pids, which mean
   * nothing here. That is why the rescan closes only rows of owners in this
   * computer's registry. Before clean stops ended their rows, a stopped
   * process left rows `running` with an owner the registry no longer knows.
   * These rows prove such an owner is from this computer, so
   * `closeStrandedLocalSessions` can check whether the process is gone. They
   * name the rows too: an owner's other rows may carry a status a peer wrote
   * last, and those are not this computer's to end.
   *
   * The proof is the cr-sqlite clock: site ordinal 0 is this database's own
   * writes. A database that is not set up for sync has no clock, so it
   * proves nothing and the list is empty.
   */
  const listRunningRowsWrittenHere = (): Array<{ id: string; pid: number; startedAt: string }> => {
    const hasClock = db.get<{ present: number }>(
      "select 1 as present from sqlite_master where type = 'table' and name = 'terminal_sessions__crsql_clock' limit 1",
    );
    const hasPks = db.get<{ present: number }>(
      "select 1 as present from sqlite_master where type = 'table' and name = 'terminal_sessions__crsql_pks' limit 1",
    );
    if (!hasClock || !hasPks) return [];
    const localColumn = (column: string) => `exists (
      select 1 from terminal_sessions__crsql_clock c
       where c.key = p.__crsql_key and c.col_name = '${column}' and c.site_id = 0
    )`;
    try {
      const rows = db.all<{ id: string; pid: number; startedAt: string }>(
        `
          select s.id as id, s.owner_pid as pid, s.owner_process_started_at as startedAt
            from terminal_sessions s
            join terminal_sessions__crsql_pks p on p.id = s.id
           where s.status = 'running'
             and s.owner_pid is not null
             and s.owner_process_started_at is not null
             and ${localColumn("owner_pid")}
             and ${localColumn("owner_process_started_at")}
             and ${localColumn("status")}
        `,
      );
      return rows
        .map((row) => ({
          id: typeof row.id === "string" ? row.id.trim() : "",
          pid: normalizeOwnerPid(row.pid),
          startedAt: normalizeOwnerProcessStartedAt(row.startedAt),
        }))
        .filter((row): row is { id: string; pid: number; startedAt: string } => (
          row.id.length > 0 && row.pid != null && row.startedAt != null
        ));
    } catch (error) {
      // A clock this cr-sqlite version lays out differently proves nothing, but
      // a database that cannot answer this is a fault, not a quiet empty answer.
      logger?.warn("sessions.local_owner_scan_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };

  const emitChanged = (event: TerminalSessionChangedEvent): void => {
    for (const listener of changeListeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener failures so persistence stays best-effort.
      }
    }
  };

  const emitStatusChanged = (sessionId: string): void => {
    emitChanged({ sessionId, reason: "meta-updated" });
    if (!changeListeners.size) return;
    const child = db.get<{ laneId: string }>(
      "select s.lane_id as laneId from session_spawn_lineage sl join terminal_sessions s on s.id = sl.session_id where sl.session_id = ? and sl.spawn_kind = 'subagent'",
      [sessionId],
    );
    if (child) emitAncestorSubagentCountChanges(sessionId, child.laneId);
  };

  const runtimeStateFromStatus = (status: TerminalSessionStatus): TerminalRuntimeState => {
    if (status === "running") return "running";
    if (status === "disposed") return "killed";
    return "exited";
  };

  const normalizeToolType = (raw: unknown): TerminalToolType | null => {
    const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!value) return null;
    const allowed: TerminalToolType[] = [
      "shell",
      "claude",
      "codex",
      "cursor-cli",
      "droid",
      "opencode",
      "pi",
      "muse",
      "claude-orchestrated",
      "codex-orchestrated",
      "opencode-orchestrated",
      "t3-chat",
      "codex-chat",
      "claude-chat",
      "opencode-chat",
      "pi-chat",
      "muse-chat",
      "cursor",
      "droid-chat",
      "qwen",
      "kimi",
      "grok",
      "copilot",
      "devin",
      "antigravity",
      "qwen-chat",
      "kimi-chat",
      "grok-chat",
      "copilot-chat",
      "devin-chat",
      "antigravity-chat",
      "aider",
      "continue",
      "other"
    ];
    return (allowed as string[]).includes(value) ? (value as TerminalToolType) : "other";
  };

  const inferToolTypeFromResumeCommand = (
    toolType: TerminalToolType | null,
    resumeCommand: string | null,
  ): TerminalToolType | null => {
    if (toolType && toolType !== "other") return toolType;
    const normalized = String(resumeCommand ?? "").trim().toLowerCase();
    if (!normalized) return toolType;
    if (normalized.startsWith("chat:droid:")) return "droid-chat";
    if (normalized.startsWith("chat:cursor:")) return "cursor";
    if (normalized.startsWith("chat:unified:")) return "opencode-chat";
    if (normalized.startsWith("chat:claude:")) return "claude-chat";
    if (normalized.startsWith("chat:qwen:")) return "qwen-chat";
    if (normalized.startsWith("chat:kimi:")) return "kimi-chat";
    if (normalized.startsWith("chat:grok:")) return "grok-chat";
    if (normalized.startsWith("chat:copilot:")) return "copilot-chat";
    if (normalized.startsWith("chat:devin:")) return "devin-chat";
    if (normalized.startsWith("chat:antigravity:")) return "antigravity-chat";
    if (normalized.startsWith("chat:muse:")) return "muse-chat";
    if (normalized === "chat:codex" || normalized.startsWith("chat:codex:")) return "codex-chat";
    return toolType;
  };

  const normalizeToolTypes = (raw: unknown): TerminalToolType[] => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<TerminalToolType>();
    for (const value of raw) {
      const normalized = normalizeToolType(value);
      if (normalized) seen.add(normalized);
    }
    return Array.from(seen);
  };

  /**
   * The last mapped form of each row, reused while every column read is the
   * same: lists re-read hundreds of rows per refresh and most never change.
   * Compared by value, so a changed row (from any writer, or sync) maps again.
   * Callers get a copy of their own; the nested objects are shared, and no
   * caller writes into them.
   */
  const mappedRows = new Map<string, { row: SessionRow; mapped: ReturnType<typeof mapRowUncached> }>();
  const MAPPED_ROWS_MAX = 2_000;
  const sameRow = (left: SessionRow, right: SessionRow): boolean => {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    let count = 0;
    for (const key in b) {
      if (a[key] !== b[key]) return false;
      count += 1;
    }
    return count === Object.keys(a).length;
  };
  const mapRow = (row: SessionRow) => {
    const cached = mappedRows.get(row.id);
    if (cached && sameRow(cached.row, row)) return { ...cached.mapped };
    const mapped = mapRowUncached(row);
    mappedRows.delete(row.id);
    mappedRows.set(row.id, { row, mapped: { ...mapped } });
    if (mappedRows.size > MAPPED_ROWS_MAX) {
      const oldest = mappedRows.keys().next().value;
      if (oldest !== undefined) mappedRows.delete(oldest);
    }
    return mapped;
  };

  /**
   * A row's resume command for a read. A row another build wrote can carry a
   * launch setting this build refuses (a newer build allows a permission mode
   * for a provider that this one does not, on a project folder both share),
   * and one such row must never fail a whole list: every client and every
   * other machine reads this machine's sessions through it. That row keeps the
   * command it was stored with. Resuming it still builds its own command and
   * refuses with the reason.
   */
  const rowResumeCommand = (
    row: SessionRow,
    resumeMetadata: TerminalResumeMetadata | null,
    toolType: TerminalToolType | null,
  ): string | null => {
    try {
      return deriveResumeMetadataCommand(resumeMetadata, row.resumeCommand, toolType);
    } catch (error) {
      logger?.warn("sessions.resume_command_unbuildable", {
        sessionId: row.id,
        provider: resumeMetadata?.provider ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      return normalizeResumeCommand(row.resumeCommand, toolType);
    }
  };

  const mapRowUncached = (row: SessionRow) => {
    const { activityStatusJson, ...summaryRow } = row;
    const activityStatus = normalizeSessionActivityReport(activityStatusJson);
    const toolType = inferToolTypeFromResumeCommand(
      normalizeToolType(row.toolType),
      row.resumeCommand ?? null,
    );
    const { resumeMetadata, lineage } = readStoredSessionMetadata(row.resumeMetadataJson);
    return withoutLeadSettleAndSnooze({
      ...summaryRow,
      tracked: row.tracked === 1,
      pinned: row.pinned === 1,
      manuallyNamed: row.manuallyNamed === 1,
      goal: row.goal ?? null,
      toolType,
      summary: row.summary ?? null,
      lastActivityAt: normalizeIsoTimestamp(row.lastActivityAt),
      runtimeState: runtimeStateFromStatus(row.status),
      resumeMetadata,
      resumeCommand: rowResumeCommand(row, resumeMetadata, toolType),
      archivedAt: row.archivedAt ?? null,
      settledAt: normalizeIsoTimestamp(row.settledAt),
      statusNote: normalizeSessionStatusNote(row.statusNote),
      workGroup: parseSessionWorkGroupJson(row.workGroupJson),
      lead: parseSessionLeadConfigJson(row.leadJson),
      prFollowUpVerdict: prFollowUpVerdicts.get(row.id) ?? null,
      activityStatus,
      activityStatusChangedAt: normalizeIsoTimestamp(row.activityStatusChangedAt) ?? activityStatus?.updatedAt ?? null,
      attentionRequestedAt: normalizeIsoTimestamp(row.attentionRequestedAt),
      attentionMessage: normalizeOptionalText(row.attentionMessage, 500),
      attentionSource: normalizeAttentionSource(row.attentionSource),
      lastTurnFailedAt: normalizeIsoTimestamp(row.lastTurnFailedAt),
      settleOverride: normalizeSettleOverride(row.settleOverride),
      settleSource: normalizeSettleSource(row.settleSource),
      settleNudgeTurnId: normalizeOptionalText(row.settleNudgeTurnId, 512),
      settleNudgeDoneProbability: typeof row.settleNudgeDoneProbability === "number"
        && Number.isFinite(row.settleNudgeDoneProbability)
        && row.settleNudgeDoneProbability >= 0
        && row.settleNudgeDoneProbability <= 1
        ? row.settleNudgeDoneProbability
        : null,
      settleNudgeDismissedTurnId: normalizeOptionalText(row.settleNudgeDismissedTurnId, 512),
      snoozedUntil: normalizeIsoTimestamp(row.snoozedUntil),
      snoozedAt: normalizeIsoTimestamp(row.snoozedAt),
      wokeAt: normalizeIsoTimestamp(row.wokeAt),
      wokeReason: normalizeWakeReason(row.wokeReason),
      chatSessionId: row.chatSessionId ?? null,
      ownerPid: normalizeOwnerPid(row.ownerPid),
      ownerProcessStartedAt: normalizeOwnerProcessStartedAt(row.ownerProcessStartedAt),
      // Read from the stored record, not the resume metadata: a CLI ADE
      // cannot resume (Devin) still has the parent that launched it.
      ...(isTrackedAgentCliToolType(toolType) ? lineage : {}),
      // Older CLI peers were launched without reporting.
      ...(isTrackedAgentCliToolType(toolType) && lineage.spawnKind === "peer" ? { reportingTakenOver: lineage.reportingTakenOver === true } : {}),
    });
  };

  const mapClaudeSessionRow = (row: ClaudeSessionRow): ClaudeSessionPointer => ({
    sessionId: row.sessionId,
    laneId: row.laneId,
    laneName: row.laneName,
    chatSessionId: row.chatSessionId ?? null,
    title: row.title ?? null,
    tags: parseClaudeTags(row.tagsJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  let spawnLineageBackfillComplete = false;
  let spawnLineageBackfillDataVersion: number | null = null;
  let spawnLineageBackfillTotalChanges: number | null = null;
  const readDbWriteStamp = (): { dataVersion: number | null; totalChanges: number | null } => {
    try {
      const dataVersion = db.get<{ data_version: number }>("pragma data_version")?.data_version ?? null;
      const totalChanges = db.get<{ total: number }>("select total_changes() as total")?.total ?? null;
      return { dataVersion, totalChanges };
    } catch {
      return { dataVersion: null, totalChanges: null };
    }
  };

  const upsertSpawnLineage = (
    entries: ReadonlyArray<{
      sessionId: string;
      orchestrationParentSessionId?: string | null;
      spawnKind?: TerminalResumeMetadata["spawnKind"] | null;
      isHidden?: boolean;
    }>,
  ): void => {
    if (!entries.length) return;
    const write = () => {
      for (const entry of entries) {
        const id = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
        if (!id) continue;
        const parentId = typeof entry.orchestrationParentSessionId === "string"
          && entry.orchestrationParentSessionId.trim().length > 0
          ? entry.orchestrationParentSessionId.trim()
          : null;
        const spawnKind = entry.spawnKind === "subagent" || entry.spawnKind === "peer"
          ? entry.spawnKind
          : null;
        const isHidden = entry.isHidden === true ? 1 : 0;
        db.run(
          `
            insert into session_spawn_lineage(session_id, orchestration_parent_session_id, spawn_kind, is_hidden)
            values (?, ?, ?, ?)
            on conflict(session_id) do update set
              orchestration_parent_session_id = excluded.orchestration_parent_session_id,
              spawn_kind = excluded.spawn_kind,
              is_hidden = excluded.is_hidden
          `,
          [id, parentId, spawnKind, isHidden],
        );
      }
    };
    if (entries.length === 1) {
      write();
    } else {
      db.run("savepoint session_spawn_lineage_batch");
      try {
        write();
        db.run("release savepoint session_spawn_lineage_batch");
      } catch (error) {
        try { db.run("rollback to savepoint session_spawn_lineage_batch"); } catch { /* ignore */ }
        try { db.run("release savepoint session_spawn_lineage_batch"); } catch { /* ignore */ }
        throw error;
      }
    }
  };

  /**
   * Backfills non-chat rows directly from `resume_metadata_json` and returns
   * chat session ids that still lack a `session_spawn_lineage` entry so the
   * caller can populate them once from persisted chat state. Memoized once a
   * full pass finds zero missing rows so steady-state polls pay zero SQL cost.
   */
  const listMissingSpawnLineageSessionIds = (options?: { includeArchived?: boolean }): string[] => {
    const stamp = readDbWriteStamp();
    if (
      spawnLineageBackfillComplete
      && options?.includeArchived === false
      && stamp.dataVersion !== null
      && stamp.totalChanges !== null
      && stamp.dataVersion === spawnLineageBackfillDataVersion
      && stamp.totalChanges === spawnLineageBackfillTotalChanges
    ) {
      return [];
    }
    const whereSql = options?.includeArchived === false ? "and s.archived_at is null" : "";
    const missing = db.all<{ id: string; toolType: string | null; resumeMetadataJson: string | null }>(
      `
        select s.id as id, s.tool_type as toolType, s.resume_metadata_json as resumeMetadataJson
        from terminal_sessions s
        left join session_spawn_lineage sl on sl.session_id = s.id
        where sl.session_id is null
          ${whereSql}
      `,
    );
    if (!missing.length) {
      if (options?.includeArchived === false) {
        const nextStamp = readDbWriteStamp();
        spawnLineageBackfillComplete = true;
        spawnLineageBackfillDataVersion = nextStamp.dataVersion;
        spawnLineageBackfillTotalChanges = nextStamp.totalChanges;
      }
      return [];
    }
    const nonChatEntries: Array<{
      sessionId: string;
      orchestrationParentSessionId: string | null;
      spawnKind: TerminalResumeMetadata["spawnKind"] | null;
      isHidden: boolean;
    }> = [];
    const missingChatIds: string[] = [];
    for (const row of missing) {
      const toolType = row.toolType?.trim().toLowerCase() ?? "";
      const isChat = toolType === "cursor" || toolType.endsWith("-chat");
      if (isChat) {
        missingChatIds.push(row.id);
        continue;
      }
      let lineage: SessionSpawnLineage = {};
      if (row.resumeMetadataJson) {
        try {
          lineage = normalizeSpawnLineage(JSON.parse(row.resumeMetadataJson) as unknown);
        } catch {
          lineage = {};
        }
      }
      nonChatEntries.push({
        sessionId: row.id,
        orchestrationParentSessionId: lineage.orchestrationParentSessionId ?? null,
        spawnKind: lineage.spawnKind ?? null,
        isHidden: false,
      });
    }
    if (nonChatEntries.length > 0) upsertSpawnLineage(nonChatEntries);
    if (missingChatIds.length === 0 && options?.includeArchived === false) {
      const nextStamp = readDbWriteStamp();
      spawnLineageBackfillComplete = true;
      spawnLineageBackfillDataVersion = nextStamp.dataVersion;
      spawnLineageBackfillTotalChanges = nextStamp.totalChanges;
    }
    return missingChatIds;
  };

  /** The sessions whose indexed spawn lineage says they are subagents of `parentSessionId`. */
  const listIndexedSubagentIds = (parentSessionId: string): string[] =>
    db.all<{ id: string }>(
      `
        select sl.session_id as id
        from session_spawn_lineage sl
        join terminal_sessions s on s.id = sl.session_id
        where sl.orchestration_parent_session_id = ? and sl.spawn_kind = 'subagent'
      `,
      [parentSessionId],
    ).map((row) => row.id);

  /** A Lead's own open crew, in any lane: no archived chat, and no Lead, which is not its crew. Ids only: no row is loaded. */
  const listOpenCrewIds = (leadSessionId: string): string[] =>
    db.all<{ id: string }>(
      `
        select sl.session_id as id
        from session_spawn_lineage sl
        join terminal_sessions s on s.id = sl.session_id
        where sl.orchestration_parent_session_id = ? and sl.spawn_kind = 'subagent'
          and s.archived_at is null and not (${isLeadSql("s")})
      `,
      [leadSessionId],
    ).map((row) => row.id);

  const quietSubagentSql = (a: string) => `
    coalesce(${a}.settle_override, '') != 'active'
    and ${a}.attention_requested_at is null
    and coalesce(${a}.attention_source, '') != 'provider_structured'
    and not (${isLeadSql(a)})`;

  // Scheduled work is persisted in kv. Keep this subquery uncorrelated so
  // SQLite builds the pending session set once per statement.
  const finishedSubagentSql = (a: string) => `
    ${a}.status in ('completed', 'detached')
    and ${a}.last_turn_failed_at is null
    and coalesce(${a}.pinned, 0) = 0
    and ${a}.snoozed_until is null
    and ${a}.id not in (select value from json_each(?))
    and ${a}.id not in (
      select session_id from pull_request_chat_watches where stopped_at is null and session_id is not null
    )
    and ${a}.id not in (
      select session_id from chat_event_waits
      where status in ('waiting', 'ready', 'delivering') and session_id is not null
    )
    and ${a}.id not in (
      select json_extract(job.value, '$.sessionId')
      from kv, json_each(case when json_valid(kv.value) then kv.value end, '$.schedules') job
      where kv.key = 'agent-chat:scheduled-work:v1'
        and job.type = 'object'
        and json_extract(job.value, '$.status') in ('scheduled', 'paused', 'fired')
        and json_extract(job.value, '$.sessionId') is not null
    )`;
  const protectedIds = () => JSON.stringify(activeWatchSessionIds?.() ?? []);
  type Counts = Pick<TerminalSessionSummary, "settledSubagentCount" | "rolledUpSubagentCount">;
  const countNestedSubagents = (parentIds: readonly string[], activeIds: string | null): Map<string, Counts> => {
    const uniqueIds = [...new Set(parentIds.map((id) => id.trim()).filter(Boolean))];
    const counts = new Map<string, Counts>();
    if (!uniqueIds.length) return counts;
    const nowIsoStr = new Date().toISOString();
    const placeholders = uniqueIds.map(() => "?").join(", ");
    // Legacy clients only understand settled children. Keep the extra wait
    // queries and finished-child traversal entirely out of their SQL.
    const finished = activeIds === null ? null : finishedSubagentSql("c");
    const eligibleChild = finished ? `(c.settled_at is not null or (${finished}))` : "c.settled_at is not null";
    const totals = finished
      ? `sum(case when rollup_kind = 1 then 1 else 0 end) as settledCount,
          sum(case when rollup_kind = 2 then 1 else 0 end) as finishedCount`
      : "count(distinct session_id) as settledCount";
    const rows = db.all<{ parentId: string; settledCount: number; finishedCount?: number }>(
      `
        with recursive descendants(root_id, session_id, lane_id, is_chat, is_lead, root_quiet, parent_quiet, rollup_kind, path, depth) as (
          select
            s.id,
            s.id,
            s.lane_id,
            1,
            case when ${isLeadSql("s")} then 1 else 0 end,
            case
              when ${isLeadSql("s")} then 0
              when (
                s.settled_at is not null
                and coalesce(s.settle_override, '') != 'active'
                and s.attention_requested_at is null
                and coalesce(s.attention_source, '') != 'provider_structured'
                and coalesce(s.pinned, 0) = 0
              ) or (s.snoozed_until is not null and s.snoozed_until > ?)
              then 1
              else 0
            end,
            case
              when ${isLeadSql("s")} then 0
              when (
                s.settled_at is not null
                and coalesce(s.settle_override, '') != 'active'
                and s.attention_requested_at is null
                and coalesce(s.attention_source, '') != 'provider_structured'
                and coalesce(s.pinned, 0) = 0
              ) or (s.snoozed_until is not null and s.snoozed_until > ?)
              then 1
              else 0
            end,
            0,
            ',' || s.id || ',',
            0
          from terminal_sessions s
          left join session_spawn_lineage psl on psl.session_id = s.id
          where s.id in (${placeholders})
            and s.archived_at is null
            and coalesce(psl.is_hidden, 0) = 0
            and (lower(coalesce(s.tool_type, '')) = 'cursor' or lower(coalesce(s.tool_type, '')) like '%-chat')
          union all
          select
            d.root_id,
            c.id,
            c.lane_id,
            case
              when lower(coalesce(c.tool_type, '')) = 'cursor' or lower(coalesce(c.tool_type, '')) like '%-chat'
              then 1
              else 0
            end,
            case when ${isLeadSql("c")} then 1 else 0 end,
            d.root_quiet,
            case
              when ${isLeadSql("c")} then 0
              when (
                c.settled_at is not null
                and coalesce(c.settle_override, '') != 'active'
                and c.attention_requested_at is null
                and coalesce(c.attention_source, '') != 'provider_structured'
                and coalesce(c.pinned, 0) = 0
              ) or (c.snoozed_until is not null and c.snoozed_until > ?)
              then 1
              else 0
            end,
            case
              when not (${quietSubagentSql("c")}) then 0
              when c.settled_at is not null then 1
              ${finished ? `when ${finished} then 2` : ""}
              else 0
            end,
            d.path || c.id || ',',
            d.depth + 1
          -- Keep the parent lookup ahead of the lane predicate. Otherwise
          -- SQLite can scan an entire busy lane for every root on the page.
          from descendants d
          cross join session_spawn_lineage sl on sl.orchestration_parent_session_id = d.session_id
          cross join terminal_sessions c on c.id = sl.session_id
          where d.is_chat = 1
            and (d.depth = 0 or d.is_lead = 0)
            and sl.spawn_kind = 'subagent'
            and coalesce(sl.is_hidden, 0) = 0
            and c.archived_at is null
            and c.lane_id = d.lane_id
            and instr(d.path, ',' || c.id || ',') = 0
            and d.depth < 8
            and not (
              (d.parent_quiet = 1 or d.root_quiet = 1)
              and not (${eligibleChild} and ${quietSubagentSql("c")})
            )
        )
        select root_id as parentId, ${totals}
        from descendants
        where depth > 0 and rollup_kind != 0
        group by root_id
      `,
      [nowIsoStr, nowIsoStr, ...uniqueIds, nowIsoStr, ...(activeIds === null ? [] : [activeIds, activeIds])],
    );
    for (const row of rows) {
      counts.set(row.parentId, {
        ...(row.settledCount ? { settledSubagentCount: row.settledCount } : {}),
        ...(row.finishedCount ? { rolledUpSubagentCount: row.finishedCount } : {}),
      });
    }
    return counts;
  };

  // Also the terminals such a chat opened: with no chat row to sit under, each
  // would stand alone in Work.
  const HIDDEN_CHAT_EXCLUSION_SQL = `not exists (
    select 1
    from session_spawn_lineage slh
    where slh.session_id in (s.id, s.chat_session_id)
      and slh.is_hidden = 1
  )`;

  /** Every chat that is never a Work row (`isHiddenFromWork`): the CTO's, each scout's, each side chat. */
  const listHiddenChatIds = (): string[] =>
    db.all<{ id: string }>("select session_id as id from session_spawn_lineage where is_hidden = 1")
      .map((row) => row.id);

  const QUIET_NESTED_SUBAGENT_SQL = `(
    ${quietSubagentSql("s")}
    and exists (
      select 1
      from session_spawn_lineage sl
      join terminal_sessions p on p.id = sl.orchestration_parent_session_id
      join session_spawn_lineage psl on psl.session_id = p.id
      where sl.session_id = s.id
        and sl.spawn_kind = 'subagent'
        and p.id != s.id
        and p.archived_at is null
        and p.lane_id = s.lane_id
        and psl.is_hidden = 0
        and (lower(coalesce(p.tool_type, '')) = 'cursor' or lower(coalesce(p.tool_type, '')) like '%-chat')
    )
  )`;

  const FINISHED_NESTED_SUBAGENT_SQL = `(
    s.settled_at is null and ${finishedSubagentSql("s")}
    and ${QUIET_NESTED_SUBAGENT_SQL}
  )`;

  const list = ({
    laneId,
    status,
    limit,
    toolTypes,
    chatSessionId,
    includeArchived,
    openOnly,
    settledLimit,
    excludeSettledSubagents,
    rollUpFinishedSubagents,
    settledOnly,
    settledBefore,
    workPage,
  }: ListSessionsArgs = {}) => {
    const where: string[] = [];
    const params: (string | number | null)[] = [];
    const { effectiveLimit, effectiveSettledLimit } = resolveSessionPageLimits({ limit, settledLimit });
    const normalizedSettledBefore = normalizeSettledCursor(settledBefore);
    const trimmedChatSessionId = typeof chatSessionId === "string" ? chatSessionId.trim() : "";
    const rollUpSettledSubagents = excludeSettledSubagents === true && !laneId && !trimmedChatSessionId;
    const activeIds = rollUpSettledSubagents && rollUpFinishedSubagents === true ? protectedIds() : null;
    const excludeHiddenChatsInSql = !trimmedChatSessionId
      && (rollUpSettledSubagents || settledOnly === true || Boolean(normalizedSettledBefore));

    if (laneId) {
      where.push("s.lane_id = ?");
      params.push(laneId);
    }
    if (status) {
      where.push("s.status = ?");
      params.push(status);
    }
    // One chat's attached shells. A shell is owned by exactly one chat, so this
    // is the pane's read for its Shells section.
    if (trimmedChatSessionId) {
      where.push("s.chat_session_id = ?");
      params.push(trimmedChatSessionId);
    }
    if (includeArchived === false) where.push("s.archived_at is null");
    if (openOnly) where.push("s.ended_at is null");
    if (excludeHiddenChatsInSql) where.push(HIDDEN_CHAT_EXCLUSION_SQL);
    if (activeIds !== null) {
      where.push(`not (
        coalesce(s.tool_type, '') = 'shell' and s.status = 'disposed'
        and s.chat_session_id is not null and trim(s.chat_session_id) != ''
        and coalesce(s.pinned, 0) = 0 and s.attention_requested_at is null
        and coalesce(s.attention_source, '') != 'provider_structured'
      )`);
      where.push(`not ${FINISHED_NESTED_SUBAGENT_SQL}`);
      params.push(activeIds);
    }

    const buildSettledCursorWhere = (): { clauses: string[]; values: (string | number | null)[] } => {
      if (!normalizedSettledBefore) return { clauses: [], values: [] };
      // Prefer the cursor row's exact SQLite sort tuple so projection differences
      // between chat.lastActivityAt and s.last_output_at cannot skip or duplicate rows.
      const dbCursor = db.get<{
        settledAt: string | null;
        activityAt: string;
        startedAt: string;
        id: string;
      }>(
        `
          select
            settled_at as settledAt,
            coalesce(last_output_at, started_at) as activityAt,
            started_at as startedAt,
            id as id
          from terminal_sessions
          where id = ?
          limit 1
        `,
        [normalizedSettledBefore.id],
      );
      // Prefer the cursor row's exact SQLite sort tuple ONLY when its settledAt
      // still matches the cursor (an unsettled or re-settled row must not mix
      // stale settledAt with mutated activityAt or rewind the cursor).
      const matchesCursorRow = dbCursor != null && dbCursor.settledAt === normalizedSettledBefore.settledAt;
      const settledAt = matchesCursorRow ? dbCursor.settledAt! : normalizedSettledBefore.settledAt;
      const activityAt = matchesCursorRow
        ? dbCursor.activityAt
        : (normalizedSettledBefore.lastActivityAt ?? normalizedSettledBefore.startedAt);
      const startedAt = matchesCursorRow ? dbCursor.startedAt : normalizedSettledBefore.startedAt;
      const id = matchesCursorRow ? dbCursor.id : normalizedSettledBefore.id;
      return {
        clauses: [
          `(
            s.settled_at < ?
            or (s.settled_at = ? and coalesce(s.last_output_at, s.started_at) < ?)
            or (s.settled_at = ? and coalesce(s.last_output_at, s.started_at) = ? and s.started_at < ?)
            or (s.settled_at = ? and coalesce(s.last_output_at, s.started_at) = ? and s.started_at = ? and s.id < ?)
          )`,
        ],
        values: [settledAt, settledAt, activityAt, settledAt, activityAt, startedAt, settledAt, activityAt, startedAt, id],
      };
    };

    const settledCursorFilter = buildSettledCursorWhere();
    const normalizedToolTypes = normalizeToolTypes(toolTypes);
    const queryRows = (
      extraWhere: string[],
      extraParams: (string | number | null)[],
      rowLimit: number | null,
      orderBySql = "s.started_at desc",
    ): SessionRow[] => {
      const queryWhere = [...where, ...extraWhere];
      const queryParams: (string | number | null)[] = [...params, ...extraParams];
      const whereSql = queryWhere.length ? `where ${queryWhere.join(" and ")}` : "";
      const limitSql = rowLimit === null ? "" : "limit ?";
      if (rowLimit !== null) queryParams.push(rowLimit);

      return db.all<SessionRow>(
        `
          select ${SESSION_COLUMNS}
          from terminal_sessions s
          join lanes l on l.id = s.lane_id
          ${whereSql}
          order by ${orderBySql}
          ${limitSql}
        `,
        queryParams
      );
    };
    const settledExtraWhere = (extraWhere: string[]): string[] => [
      ...extraWhere,
      `s.settled_at is not null and not (${isLeadSql("s")})`,
      ...(rollUpSettledSubagents ? [`not ${QUIET_NESTED_SUBAGENT_SQL}`] : []),
      ...settledCursorFilter.clauses,
    ];
    const settledExtraParams = (extraParams: (string | number | null)[]): (string | number | null)[] => [
      ...extraParams,
      ...settledCursorFilter.values,
    ];
    const ACTIVITY_ORDER_BY_SQL = "coalesce(s.last_output_at, s.started_at) desc, s.started_at desc, s.id desc";
    const SETTLED_ORDER_BY_SQL = `s.settled_at desc, ${ACTIVITY_ORDER_BY_SQL}`;

    const settledOnlyLimit = effectiveLimit === null
      ? effectiveSettledLimit
      : effectiveSettledLimit === null
        ? effectiveLimit
        : Math.min(effectiveLimit, effectiveSettledLimit);

    // The live-first page: every unsettled row (up to `limit`), then only the
    // most recently settled ones in the room left. Ordering settled rows by
    // settlement and output recency (not creation time) keeps a long-running
    // coordinator chat ahead of the younger subagents it spawned before the
    // lane settled.
    const fetchRows = (
      extraWhere: string[] = [],
      extraParams: (string | number | null)[] = [],
    ): SessionRow[] => {
      if (settledOnly) {
        return queryRows(
          settledExtraWhere(extraWhere),
          settledExtraParams(extraParams),
          settledOnlyLimit,
          SETTLED_ORDER_BY_SQL,
        );
      }
      if (effectiveSettledLimit === null && !rollUpSettledSubagents && !normalizedSettledBefore) {
        return queryRows(extraWhere, extraParams, effectiveLimit);
      }
      // A batch of newer idle chats (e.g. imported subagents) can fill the
      // entire Work page. Select by activity before LIMIT, then present the
      // chosen rows in the usual newest-created order.
      const unsettled = queryRows(
        [...extraWhere, `(s.settled_at is null or ${isLeadSql("s")})`], extraParams, effectiveLimit,
        effectiveSettledLimit === null ? undefined : ACTIVITY_ORDER_BY_SQL,
      );
      const settledRoom = effectiveSettledLimit === null
        ? (effectiveLimit === null ? null : Math.max(0, effectiveLimit - unsettled.length))
        : settledRoomFor(effectiveSettledLimit, effectiveLimit, unsettled.length);
      const settled = settledRoom === 0 ? [] : queryRows(
        settledExtraWhere(extraWhere),
        settledExtraParams(extraParams),
        settledRoom,
        SETTLED_ORDER_BY_SQL,
      );
      return [...unsettled, ...settled]
        .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    };

    const attachSettledSubagentCounts = (summaries: TerminalSessionSummary[]): TerminalSessionSummary[] => {
      if (!rollUpSettledSubagents || summaries.length === 0) return summaries;
      const counts = countNestedSubagents(summaries.map((session) => session.id), activeIds);
      if (counts.size === 0) return summaries;
      return summaries.map((session) => {
        const count = counts.get(session.id);
        return count ? { ...session, ...count } : session;
      });
    };

    if (workPage !== undefined) {
      // The head can contain a mixture of active, settled and rescued parent
      // rows in display order. It is not a contiguous prefix of history.
      // Walk the creation index instead, so settling, typing or deleting the
      // cursor row between requests cannot move the page boundary.
      if (!workPage || typeof workPage !== "object" || Array.isArray(workPage)
        || (workPage.rescueParents !== undefined && typeof workPage.rescueParents !== "boolean")
        || !rollUpSettledSubagents || includeArchived !== false || openOnly || status
        || normalizedToolTypes.length || settledOnly || settledBefore || settledLimit != null) {
        throw new Error("Work history requires an unfiltered, non-archived Work list.");
      }
      const before = workPage.before;
      const clauses = [`(s.settled_at is null or not ${QUIET_NESTED_SUBAGENT_SQL})`];
      const values: string[] = [];
      if (before !== undefined) {
        if (!before || typeof before.startedAt !== "string" || !before.startedAt.trim()
          || typeof before.id !== "string" || !before.id.trim()) {
          throw new Error("Invalid Work history cursor.");
        }
        clauses.push("(s.started_at, s.id) < (?, ?)");
        values.push(before.startedAt, before.id);
      }
      const pageSize = effectiveLimit != null && Number.isFinite(effectiveLimit) && effectiveLimit > 0
        ? Math.min(Math.trunc(effectiveLimit), 200) : 120;
      const page = queryRows(clauses, values, pageSize, "s.started_at desc, s.id desc");
      return attachSettledSubagentCounts(page.map(mapRow) as TerminalSessionSummary[]);
    }

    if (normalizedToolTypes.length > 0) {
      const legacyChatClauses: string[] = [];
      const legacyChatParams: (string | number | null)[] = [];

      for (const toolType of normalizedToolTypes) {
        if (toolType === "codex-chat") {
          legacyChatClauses.push(
            "(lower(coalesce(s.resume_command, '')) = ? or lower(coalesce(s.resume_command, '')) like ?)",
          );
          legacyChatParams.push("chat:codex", "chat:codex:%");
        } else if (toolType === "claude-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:claude:%");
        } else if (toolType === "opencode-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:unified:%");
        } else if (toolType === "cursor") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:cursor:%");
        } else if (toolType === "droid-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:droid:%");
        } else if (toolType === "qwen-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:qwen:%");
        } else if (toolType === "kimi-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:kimi:%");
        } else if (toolType === "grok-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:grok:%");
        } else if (toolType === "copilot-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:copilot:%");
        } else if (toolType === "devin-chat") {
          legacyChatClauses.push("lower(coalesce(s.resume_command, '')) like ?");
          legacyChatParams.push("chat:devin:%");
        }
      }

      // One statement: each part keeps its own indexed, limited read, and
      // SQLite merges them, so only the rows kept come back to JavaScript.
      const parts: Array<{ where: string[]; params: (string | number | null)[] }> = normalizedToolTypes
        .map((toolType) => ({ where: ["s.tool_type = ?"], params: [toolType] }));
      // Asking for type 'other' already reads every legacy chat row.
      if (legacyChatClauses.length > 0 && !normalizedToolTypes.includes("other")) {
        parts.push({ where: ["s.tool_type = 'other'", `(${legacyChatClauses.join(" or ")})`], params: legacyChatParams });
      }
      if (effectiveSettledLimit === null && !rollUpSettledSubagents && !settledOnly && !normalizedSettledBefore) {
        const limitSql = effectiveLimit === null ? "" : "limit ?";
        const unionParams: (string | number | null)[] = [];
        const unionSql = parts.map((part) => {
          const queryWhere = [...where, ...part.where];
          unionParams.push(...params, ...part.params);
          if (effectiveLimit !== null) unionParams.push(effectiveLimit);
          return `select * from (
            select ${SESSION_COLUMNS}
            from terminal_sessions s
            join lanes l on l.id = s.lane_id
            where ${queryWhere.join(" and ")}
            order by s.started_at desc
            ${limitSql}
          )`;
        }).join(" union all ");
        if (effectiveLimit !== null) unionParams.push(effectiveLimit);
        const rows = db.all<SessionRow>(`${unionSql} order by startedAt desc ${limitSql}`, unionParams);
        // A row matches one part only (its stored type is one value), so the
        // merge has no duplicates.
        rows.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
        return rows.map(mapRow) as TerminalSessionSummary[];
      }

      // The live-first page splits each part by settled state, so it keeps one
      // read per part and applies the page rule to the merged rows.
      const rowsById = new Map<string, SessionRow>();
      for (const part of parts) {
        for (const row of fetchRows(part.where, part.params)) rowsById.set(row.id, row);
      }
      const rows = Array.from(rowsById.values())
        .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
      return attachSettledSubagentCounts(pageOfMergedSessions(rows, { limit, settledLimit, settledOnly }).map(mapRow) as TerminalSessionSummary[]);
    }

    const rows = fetchRows();

    return attachSettledSubagentCounts(rows.map(mapRow) as TerminalSessionSummary[]);
  };

  /** In the write itself: another process or a sync can make the chat a Lead right after a check, which moves no lifecycle revision. */
  const NOT_A_LEAD = `not (${isLeadSql("terminal_sessions")})`;
  const SETTLE_GUARD = `(settled_at is null or settle_override is not null) and ${NOT_A_LEAD}`;

  const settleMany = (
    sessionIds: string[],
    options: { outcome?: string; settledAt?: string; source?: SessionSettleSource } = {},
    announce: ((chat: SettledChat) => void) | null = null,
    commitGuard?: SettleCommitGuard,
    commitGuardResult?: { rejected: boolean },
    expectedLifecycleRevision?: number,
  ): string[] => {
    const ids = normalizeSessionIds(sessionIds);
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const settling = db.all<{ id: string; laneId: string; toolType: string | null; resumeCommand: string | null }>(
      `
        select id, lane_id as laneId, tool_type as toolType, resume_command as resumeCommand from terminal_sessions
        where ${SETTLE_GUARD}
          and id in (${placeholders})
      `,
      ids,
    );
    let newlySettled = settling.map((row) => row.id);
    if (!newlySettled.length) {
      if (commitGuard && commitGuardResult) commitGuardResult.rejected = true;
      return [];
    }
    const hasOutcome = Object.prototype.hasOwnProperty.call(options, "outcome");
    const writeSettle = () => {
      const written = writeSettleLifecycle({
        intent: {
          kind: "settle",
          settledAt: normalizeIsoTimestamp(options.settledAt) ?? new Date().toISOString(),
          source: options.source ?? "user",
        },
        extraSet: {
          ...(hasOutcome ? { status_note: normalizeSessionStatusNote(options.outcome) } : {}),
          attention_requested_at: null,
          attention_message: null,
          attention_source: null,
        },
        guard: SETTLE_GUARD,
        sessionIds: newlySettled,
      });
      if (written < newlySettled.length) newlySettled = withoutLeads(newlySettled);
      if (!newlySettled.length) return;
      // The row's settle columns are wiped by the next turn, so this line is the
      // only record of what settled a chat.
      logger?.info("session.settled", { sessionIds: newlySettled, source: options.source ?? "user" });
    };
    if (commitGuard) {
      if (newlySettled.length !== 1) {
        throw new Error("A guarded settle commit must name exactly one session.");
      }
      const savepoint = "session_settle_commit_guard";
      db.run(`savepoint ${savepoint}`);
      try {
        if (!commitGuard(newlySettled[0])) {
          db.run(`rollback to savepoint ${savepoint}`);
          db.run(`release savepoint ${savepoint}`);
          if (commitGuardResult) commitGuardResult.rejected = true;
          return [];
        }
        // The commit guard's write acquires SQLite's write lock. Re-read the
        // shared lifecycle revision while that lock is held so a sibling
        // process's activity or reopen between the settle check and this transaction
        // cannot be overwritten by this settle.
        if (
          expectedLifecycleRevision !== undefined
          && settleLifecycle.readRevision(newlySettled[0]) !== expectedLifecycleRevision
        ) {
          db.run(`rollback to savepoint ${savepoint}`);
          db.run(`release savepoint ${savepoint}`);
          if (commitGuardResult) commitGuardResult.rejected = true;
          return [];
        }
        writeSettle();
        db.run(`release savepoint ${savepoint}`);
      } catch (error) {
        try {
          db.run(`rollback to savepoint ${savepoint}`);
          db.run(`release savepoint ${savepoint}`);
        } catch {
          // Preserve the original guard or lifecycle write error.
        }
        throw error;
      }
    } else {
      writeSettle();
    }
    for (const id of newlySettled) {
      emitChanged({ sessionId: id, reason: "meta-updated" });
    }
    if (announce) {
      for (const row of settling) {
        if (!newlySettled.includes(row.id)) continue;
        // The same inference a session row gets when it is read: an old chat
        // row can carry tool type "other" and name its provider only in its
        // resume command.
        const toolType = inferToolTypeFromResumeCommand(normalizeToolType(row.toolType), row.resumeCommand);
        if (!isChatToolType(toolType)) continue;
        // The settle has landed. A listener that throws must not turn it into
        // a failed settle; the listener reports its own failure.
        try {
          announce({ sessionId: row.id, laneId: row.laneId, provider: chatToolProvider(toolType) });
        } catch {
          // See above.
        }
      }
    }
    return newlySettled;
  };

  /**
   * Settle through the settling window.
   *
   * Per session: read the revision, open the window, run the settle check
   * (refuses a running turn), then apply the settle ONLY if nothing moved.
   * "Nothing moved" is two checks that catch different things — the abort flag
   * (a human decision arrived and said so) and the revision (anything else
   * changed the settle tuple, including a change this host did not make
   * through a caller).
   */
  const settleManyThroughWindow = async (
    sessionIds: string[],
    options: { outcome?: string; settledAt?: string; source?: SessionSettleSource } = {},
    /** Null for subagents that follow a settled parent; see `onChatSettled`. */
    announce: ((chat: SettledChat) => void) | null = onChatSettled ?? null,
    commitGuard?: SettleCommitGuard,
    /** Of subagents that follow: the parents of each, one of which must still be settled when it settles. */
    followedParents?: ReadonlyMap<string, readonly string[]>,
  ): Promise<SettleSessionsOutcome> => {
    const ids = normalizeSessionIds(sessionIds);
    const settled: string[] = [];
    const aborted: SettleAbortedSession[] = [];

    // Concurrent, not sequential. Each session takes its own exclusive window,
    // so two settles never interact, and iOS allows a settle command 30s total:
    // a slow chat-service read must not be paid once per session in series.
    //
    // Bounded, so a fifty-session sweep cannot open fifty `getSessionSummary`
    // reads at once.
    const settleOne = async (id: string): Promise<SettleSessionsOutcome> => {
      const outcome: SettleSessionsOutcome = { settled: [], aborted: [] };
      if (leadIdsAmong([id]).size > 0) {
        outcome.aborted.push({ sessionId: id, reason: "lead" });
        return outcome;
      }

      const revisionBefore = settleLifecycle.readRevision(id);
      const begin = settleLifecycle.settling.begin(id);
      // Joined an in-flight settle rather than starting a second one: R4.
      // The owner reports the outcome; reporting it twice would double-count.
      if (begin.kind === "joined") {
        // A joiner that returns nothing looks identical to a settle that was
        // never eligible, and a caller with a durable consequence — the PR
        // poller marking a merge handled — would consume the merge on the
        // strength of someone else's in-flight settle that may yet abort.
        outcome.aborted.push({ sessionId: id, reason: "joined_in_flight" });
        return outcome;
      }

      try {
        let check: SettleCheckOutcome | null = null;
        try {
          check = checkSettle ? await checkSettle(id) : null;
        } catch (error) {
          // A check that throws could not tell whether a turn is running. A
          // persistence failure below must not wear this label: those propagate,
          // as they did before the settling window existed.
          logger?.warn("session.settle_check_failed", {
            sessionId: id,
            error: error instanceof Error ? error.message : String(error),
          });
          check = { abortedBy: "status_unknown" };
        }
        // A running turn (or one ADE could not rule out). Nothing may be filed.
        if (check?.abortedBy) {
          outcome.aborted.push({ sessionId: id, reason: check.abortedBy });
          return outcome;
        }

        // Same scoping after the await: if this window was replaced while the
        // check ran, the settle it belonged to is gone and must not land.
        if (settleLifecycle.settling.abandoned(id, begin.token)) {
          outcome.aborted.push({
            sessionId: id,
            reason: settleLifecycle.settling.abortedBy(id) ?? "lifecycle_changed",
          });
          return outcome;
        }
        // Made a Lead on another computer while the check ran.
        if (leadIdsAmong([id]).size > 0) {
          outcome.aborted.push({ sessionId: id, reason: "lead" });
          return outcome;
        }
        // Its parent came back, or became a Lead, while the check ran.
        const parents = followedParents?.get(id);
        if (parents && !parents.some((parentId) => settledAtMs(parentId) != null)) {
          outcome.aborted.push({ sessionId: id, reason: "lifecycle_changed" });
          return outcome;
        }
        // The revision catches everything the abort flag cannot: a settle-tuple
        // change from a path that never announced itself as a decision.
        if (settleLifecycle.readRevision(id) !== revisionBefore) {
          outcome.aborted.push({ sessionId: id, reason: "lifecycle_changed" });
          return outcome;
        }

        const commitGuardResult = { rejected: false };
        const changed = settleMany(
          [id],
          options,
          announce,
          commitGuard,
          commitGuardResult,
          commitGuard ? revisionBefore : undefined,
        );
        // Nothing settled: another process may have made it a Lead since the check.
        if (!changed.length && leadIdsAmong([id]).size > 0) {
          outcome.aborted.push({ sessionId: id, reason: "lead" });
          return outcome;
        }
        outcome.settled.push(...changed);
        if (commitGuardResult.rejected) {
          outcome.aborted.push({ sessionId: id, reason: "lifecycle_changed" });
        }
        return outcome;
      } finally {
        settleLifecycle.settling.end(id, begin.token);
      }
    };

    // A worker pool, not chunks: a chunk barrier idles the other workers until
    // its slowest member finishes, and one slow read must not hold the rest of
    // a sweep against the 30s iOS command budget.
    const perSession = new Map<string, SettleSessionsOutcome>();
    const queue = [...ids];
    // A persistence failure propagates (a SQLite lock is not a settle outcome
    // and must not be dressed up as one), but it must not leave the other
    // workers settling sessions the caller has already given up on. Draining
    // the queue stops new work; the sessions already in flight finish, so
    // nothing is abandoned half-written.
    let failure: unknown = null;
    await Promise.all(
      Array.from({ length: Math.min(SETTLE_CHECK_CONCURRENCY, queue.length) }, async () => {
        for (;;) {
          const id = queue.shift();
          if (id === undefined) return;
          try {
            perSession.set(id, await settleOne(id));
          } catch (error) {
            failure ??= error;
            queue.length = 0;
            return;
          }
        }
      }),
    );
    // Rethrown only after every worker has stopped, so the throw cannot race
    // more writes. Whatever did settle is already durable, and settle is
    // idempotent (`coalesce(settled_at, ?)`), so the caller's retry re-reports
    // it rather than double-filing it.
    if (failure !== null) throw failure;

    // Reassembled in request order. `settled` is a changed-id list that callers
    // compare against what they asked for, so it must not come back shuffled by
    // whichever check happened to finish first. `normalizeSessionIds`
    // dedupes, so every id has exactly one entry.
    for (const id of ids) {
      const outcome = perSession.get(id);
      if (!outcome) continue;
      settled.push(...outcome.settled);
      aborted.push(...outcome.aborted);
    }

    // Subagents follow a parent that is settled, whether by this call or an
    // earlier one (so a retry reaches a subagent that refused last time). They
    // are settled through the same window (a subagent mid-turn refuses), and the
    // recursion reaches grandchildren. A subagent that refuses is left as it is
    // and is not reported as an abort: the caller asked about the parent, and
    // the PR-merge poller must not treat a busy subagent as a failure to file
    // the merged lane.
    // Read now, and again right before each subagent settles: a parent can
    // become a Lead while another session of this call is still checked.
    const settledParents = ids.filter((id) => settledAtMs(id) != null);
    if (settledParents.length && listSubagentLinks) {
      const requested = new Set(ids);
      let links: SubagentLink[] = [];
      try {
        links = await listSubagentLinks(settledParents);
      } catch {
        links = [];
      }
      const parentsOf = new Map<string, string[]>();
      for (const link of links) parentsOf.set(link.sessionId, [...(parentsOf.get(link.sessionId) ?? []), link.parentSessionId]);
      // Only subagents still unsettled: that ends the recursion even if
      // lineage ever formed a cycle, and an already-settled subagent does not
      // get settled twice.
      const children = [...parentsOf.keys()].filter((childId) => !requested.has(childId) && settledAtMs(childId) == null);
      if (children.length) {
        const followers = await settleManyThroughWindow(children, options, null, undefined, parentsOf);
        settled.push(...followers.settled);
      }
    }

    return { settled, aborted };
  };

  /**
   * Settle ONE session and say why if it did not take.
   *
   * A local function rather than an object method: both public entry points
   * delegate here, and a method would break the moment a caller destructured it
   * off the service.
   */
  const settleOneReportingAbort = async (
    sessionId: string,
    opts: { outcome?: string | null; settledAt?: string; source?: SessionSettleSource } = {},
  ): Promise<{ found: boolean; settled: boolean; abortedBy?: SettleAbortedReason }> => {
    const trimmed = sessionId.trim();
    if (!trimmed) return { found: false, settled: false };
    // `settleMany` returns [] for both "missing" and "already settled", so the
    // found/settled split needs its own existence check to stay honest.
    const exists = db.get<{ present: number }>(
      "select 1 as present from terminal_sessions where id = ? limit 1",
      [trimmed],
    );
    if (!exists) return { found: false, settled: false };
    // The key must be ABSENT, not `undefined`. `settleMany` decides whether to
    // touch `status_note` with hasOwnProperty, so passing `outcome: undefined`
    // writes null and erases the note a previous settle left behind.
    const note = normalizeSessionStatusNote(opts.outcome);
    const result = await settleManyThroughWindow([trimmed], {
      ...(note ? { outcome: note } : {}),
      settledAt: opts.settledAt,
      source: opts.source,
    });
    const abortedBy = result.aborted[0]?.reason;
    return abortedBy
      ? { found: true, settled: false, abortedBy }
      : { found: true, settled: true };
  };

  const archiveSession = (sessionId: string, archivedAt: string = new Date().toISOString()): boolean => {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    const existing = db.get<{ present: number }>(
      "select 1 as present from terminal_sessions where id = ? limit 1",
      [trimmed],
    );
    if (!existing) return false;
    db.run("update terminal_sessions set archived_at = coalesce(archived_at, ?) where id = ?", [archivedAt, trimmed]);
    emitChanged({ sessionId: trimmed, reason: "meta-updated" });
    return true;
  };

  /**
   * The attached shells a chat owns: live (non-archived) terminal sessions whose
   * `chat_session_id` is this chat, excluding chat-kind tool types so a tracked
   * CLI child can never be mistaken for a shell. Ordered oldest first.
   */
  const listAttachedShellIds = (chatSessionId: string): string[] => {
    const trimmed = chatSessionId.trim();
    if (!trimmed) return [];
    const rows = db.all<{ id: string; toolType: string | null }>(
      `
        select id, tool_type as toolType
        from terminal_sessions
        where chat_session_id = ?
          and archived_at is null
        order by started_at asc
      `,
      [trimmed],
    );
    return rows
      .filter((row) => !isChatToolType(row.toolType))
      .map((row) => row.id);
  };

  /**
   * Archive every shell attached to a chat that is going away. Archive only sets
   * `archived_at`: the row and its transcript stay, so nothing is lost and the
   * step is reversible. Never deletes, and never touches a child chat — a child
   * chat is work, a shell is a tool of the chat that ran it.
   */
  const archiveAttachedShellsForChat = (chatSessionId: string): string[] => {
    const archived: string[] = [];
    for (const sessionId of listAttachedShellIds(chatSessionId)) {
      if (archiveSession(sessionId)) archived.push(sessionId);
    }
    return archived;
  };

  /**
   * Archive every chat, CLI and shell of a lane that is being archived. The
   * caller has already stopped the lane's live work, so this only sets
   * `archived_at`; rows and transcripts stay.
   *
   * The stamp is the lane's own `archived_at`, and that equality is the mark
   * that the lane archived them: `unarchiveSessionsForLane` clears exactly
   * the rows carrying it. A session the user archived on its own keeps its
   * earlier stamp (`archived_at is null` skips it) and stays archived when
   * the lane comes back. No new column, because `terminal_sessions` syncs to
   * the phone and older peers through cr-sqlite.
   */
  const archiveSessionsForLane = (laneId: string, laneArchivedAt: string): string[] => {
    const trimmed = laneId.trim();
    if (!trimmed || !laneArchivedAt) return [];
    const ids = db.all<{ id: string }>(
      "select id from terminal_sessions where lane_id = ? and archived_at is null",
      [trimmed],
    ).map((row) => row.id);
    if (ids.length === 0) return [];
    db.run(
      "update terminal_sessions set archived_at = ? where lane_id = ? and archived_at is null",
      [laneArchivedAt, trimmed],
    );
    for (const sessionId of ids) emitChanged({ sessionId, reason: "meta-updated" });
    return ids;
  };

  const deleteSession = (sessionId: string): boolean => {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    const existing = db.get<{ present: number }>(
      "select 1 as present from terminal_sessions where id = ? limit 1",
      [trimmed],
    );
    if (!existing) return false;
    db.run("delete from terminal_sessions where id = ?", [trimmed]);
    db.run("delete from session_spawn_lineage where session_id = ?", [trimmed]);
    statusNoteUpdatedAtById.delete(trimmed);
    // A Cursor terminal's private MCP plugin folder, outside the lane.
    removeCursorMcpPlugin(trimmed);
    // Reap the lifecycle token with its row. ADE has been bitten before by a
    // local table with no reaper, and every other session-keyed side table is
    // already cascaded here.
    settleLifecycle.forget(trimmed);
    // PR links are routing metadata for one chat; a link outliving its chat
    // pins its lane's PR (the primary lane can never shed those). The row is
    // already gone, so a failed purge must not report the delete as failed —
    // but it still says so, because the orphan it leaves is otherwise invisible.
    try {
      deletePullRequestChatLinksForSessions(db, [trimmed]);
    } catch (error) {
      logger?.warn("sessions.pr_chat_link_purge_failed", {
        sessionId: trimmed,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    emitChanged({ sessionId: trimmed, reason: "deleted" });
    return true;
  };

  const agentShells = createAgentShellCleanup({ db, deleteSession, archiveSession });

  const settledAtMs = (sessionId: string): number | null => {
    const row = db.get<{ settledAt: string | null }>(
      `select ${settledAtSql("terminal_sessions")} as settledAt from terminal_sessions where id = ? limit 1`,
      [sessionId],
    );
    const ms = row?.settledAt ? Date.parse(row.settledAt) : Number.NaN;
    return Number.isFinite(ms) ? ms : null;
  };

  /**
   * The undo half of the settle cascade. Call before unsettling `parentIds`;
   * run the returned step after. It brings back their subagents that were
   * settled with their own parent or later. A subagent the user settled on its
   * own before its parent stays settled.
   */
  const prepareSubagentUnsettle = (parentIds: readonly string[], unsettle: (ids: string[]) => void): (() => void) => {
    if (!listSubagentLinks) return () => {};
    const parentSettledAt = new Map<string, number>();
    for (const id of parentIds) {
      const ms = settledAtMs(id);
      if (ms != null) parentSettledAt.set(id, ms);
    }
    if (!parentSettledAt.size) return () => {};
    return () => {
      void listSubagentLinks([...parentSettledAt.keys()])
        .then((children) => {
          const settledWithParent = children
            .filter(({ sessionId, parentSessionId }) => {
              const ms = settledAtMs(sessionId);
              const parentMs = parentSettledAt.get(parentSessionId);
              return ms != null && parentMs != null && ms >= parentMs;
            })
            .map(({ sessionId }) => sessionId);
          if (settledWithParent.length) unsettle(settledWithParent);
        })
        .catch(() => {});
    };
  };

  const unsettleSessions = (sessionIds: string[]): void => {
    const ids = normalizeSessionIds(sessionIds);
    if (!ids.length) return;
    const unsettleSubagents = prepareSubagentUnsettle(ids, unsettleSessions);
    writeSettleLifecycle({
      intent: { kind: "unsettleDeclared" },
      sessionIds: ids,
    });
    for (const id of ids) {
      emitChanged({ sessionId: id, reason: "meta-updated" });
    }
    unsettleSubagents();
  };

  return {
    list,
    upsertSpawnLineage,
    listMissingSpawnLineageSessionIds,
    listHiddenChatIds,
    listIndexedSubagentIds,
    listOpenCrewIds,
    countSettledNestedSubagents(parentIds: readonly string[]) {
      const settled = new Map<string, number>();
      for (const [id, counts] of countNestedSubagents(parentIds, null)) {
        if (counts.settledSubagentCount) settled.set(id, counts.settledSubagentCount);
      }
      return settled;
    },

    upsertClaudeSessionPointer(args: {
      sessionId: string;
      laneId: string;
      chatSessionId?: string | null;
      title?: string | null;
      tags?: string[] | null;
      createdAt?: string;
      updatedAt?: string;
    }): ClaudeSessionPointer | null {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      const laneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
      if (!sessionId || !laneId) return null;

      const existing = this.getClaudeSessionPointer(sessionId);
      const now = args.updatedAt ?? new Date().toISOString();
      const createdAt = existing?.createdAt ?? args.createdAt ?? now;
      const chatSessionId = args.chatSessionId !== undefined
        ? (typeof args.chatSessionId === "string" && args.chatSessionId.trim().length ? args.chatSessionId.trim() : null)
        : existing?.chatSessionId ?? null;
      const title = args.title !== undefined
        ? (typeof args.title === "string" && args.title.trim().length ? args.title.trim() : null)
        : existing?.title ?? null;
      const tags = args.tags !== undefined
        ? normalizeClaudeTags(args.tags ?? [])
        : existing?.tags ?? [];

      const hasCompetingChatLink = chatSessionId
        ? Boolean(
          db.get<{ present: number }>(
            "select 1 as present from claude_sessions where chat_session_id = ? and session_id <> ? limit 1",
            [chatSessionId, sessionId],
          ),
        )
        : false;
      if (hasCompetingChatLink) {
        db.run(
          "update claude_sessions set chat_session_id = null, updated_at = ? where chat_session_id = ? and session_id <> ?",
          [now, chatSessionId, sessionId],
        );
      }

      const tagsUnchanged = existing != null
        && existing.tags.length === tags.length
        && existing.tags.every((tag, idx) => tag === tags[idx]);
      if (
        existing
        && existing.laneId === laneId
        && existing.chatSessionId === chatSessionId
        && existing.title === title
        && tagsUnchanged
      ) {
        return existing;
      }

      db.run(
        `
          insert into claude_sessions(session_id, lane_id, chat_session_id, title, tags_json, created_at, updated_at)
          values (?, ?, ?, ?, ?, ?, ?)
          on conflict(session_id) do update set
            lane_id = excluded.lane_id,
            chat_session_id = excluded.chat_session_id,
            title = excluded.title,
            tags_json = excluded.tags_json,
            updated_at = excluded.updated_at
        `,
        [sessionId, laneId, chatSessionId, title, serializeClaudeTags(tags), createdAt, now],
      );

      return this.getClaudeSessionPointer(sessionId);
    },

    getClaudeSessionPointer(sessionId: string): ClaudeSessionPointer | null {
      const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
      if (!trimmed) return null;
      const row = db.get<ClaudeSessionRow>(
        `
          select ${CLAUDE_SESSION_COLUMNS}
          from claude_sessions c
          join lanes l on l.id = c.lane_id
          where c.session_id = ?
          limit 1
        `,
        [trimmed],
      );
      return row ? mapClaudeSessionRow(row) : null;
    },

    getClaudeSessionPointerByChatSessionId(chatSessionId: string): ClaudeSessionPointer | null {
      const trimmed = typeof chatSessionId === "string" ? chatSessionId.trim() : "";
      if (!trimmed) return null;
      const row = db.get<ClaudeSessionRow>(
        `
          select ${CLAUDE_SESSION_COLUMNS}
          from claude_sessions c
          join lanes l on l.id = c.lane_id
          where c.chat_session_id = ?
          order by c.updated_at desc
          limit 1
        `,
        [trimmed],
      );
      return row ? mapClaudeSessionRow(row) : null;
    },

    listClaudeSessionPointersByChatSessionId(): Map<string, ClaudeSessionPointer> {
      const rows = db.all<ClaudeSessionRow>(
        `
          select ${CLAUDE_SESSION_COLUMNS}
          from claude_sessions c
          join lanes l on l.id = c.lane_id
          where c.chat_session_id is not null and c.chat_session_id != ''
          order by c.updated_at desc
        `,
      );
      const byChatSessionId = new Map<string, ClaudeSessionPointer>();
      for (const row of rows) {
        const chatSessionId = row.chatSessionId;
        if (!chatSessionId || byChatSessionId.has(chatSessionId)) continue;
        byChatSessionId.set(chatSessionId, mapClaudeSessionRow(row));
      }
      return byChatSessionId;
    },

    listClaudeSessionPointers(args: { laneId?: string; limit?: number } = {}): ClaudeSessionPointer[] {
      const params: Array<string | number | null> = [];
      const where: string[] = [];
      const laneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
      if (laneId) {
        where.push("c.lane_id = ?");
        params.push(laneId);
      }
      // External-session import asks for every pointer it can get to decide
      // which Claude transcripts are already in ADE; a 500-row silent clamp made
      // older imports look un-imported without telling the caller.
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
        ? Math.min(Math.trunc(args.limit), CLAUDE_SESSION_POINTER_MAX_LIMIT)
        : 200;
      params.push(limit);
      const rows = db.all<ClaudeSessionRow>(
        `
          select ${CLAUDE_SESSION_COLUMNS}
          from claude_sessions c
          join lanes l on l.id = c.lane_id
          ${where.length ? `where ${where.join(" and ")}` : ""}
          order by c.updated_at desc
          limit ?
        `,
        params,
      );
      return rows.map(mapClaudeSessionRow);
    },

    updateClaudeSessionPointerMeta(args: {
      sessionId: string;
      title?: string | null;
      tags?: string[] | null;
      updatedAt?: string;
    }): ClaudeSessionPointer | null {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      if (!sessionId) return null;
      const existing = this.getClaudeSessionPointer(sessionId);
      if (!existing) return null;
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (args.title !== undefined) {
        sets.push("title = ?");
        params.push(typeof args.title === "string" && args.title.trim().length ? args.title.trim() : null);
      }
      if (args.tags !== undefined) {
        sets.push("tags_json = ?");
        params.push(serializeClaudeTags(normalizeClaudeTags(args.tags ?? [])));
      }
      if (!sets.length) return existing;
      sets.push("updated_at = ?");
      params.push(args.updatedAt ?? new Date().toISOString());
      params.push(sessionId);
      db.run(`update claude_sessions set ${sets.join(", ")} where session_id = ?`, params);
      return this.getClaudeSessionPointer(sessionId);
    },

    onChanged(listener: (event: TerminalSessionChangedEvent) => void): () => void {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },

    /**
     * Tell every client a session changed without writing its row: state that
     * lives beside the row (a chat's terminal watches) moved, and the chat's
     * pane re-reads it on this event.
     */
    notifyChanged(sessionId: string): void {
      const trimmed = sessionId.trim();
      if (trimmed) emitChanged({ sessionId: trimmed, reason: "meta-updated" });
    },

    reconcileStaleRunningSessions({
      endedAt,
      status,
      isRestingChat,
      excludeToolTypes,
      liveOwnerPids,
      liveOwnerIdentities,
      knownOwnerPids,
      knownOwnerIdentities,
      /**
       * Owner liveness alone is not evidence a session is dead: a session owned
       * by another ADE process (or one whose registry row has not been observed
       * yet at boot) reads as "no live owner" while it is still streaming.
       * Rows that produced output inside this window are therefore skipped.
       * Overridable for tests; every caller wants the default.
       */
      freshActivityGraceMs = STALE_RUNNING_SESSION_FRESH_ACTIVITY_GRACE_MS,
      /**
       * Owners proven gone (`listDeadProcessIdentities`): known to this
       * computer's registry and no longer running. Their rows skip the
       * fresh-activity grace, which exists for owners this process cannot
       * see yet; a dead process cannot still be streaming.
       */
      deadOwnerIdentities,
    }: {
      endedAt?: string;
      status?: TerminalSessionStatus;
      isRestingChat?: (row: { id: string; lastActivityAt: string }) => boolean;
      excludeToolTypes?: string[];
      liveOwnerPids?: Set<number>;
      liveOwnerIdentities?: Array<{ pid: number; startedAt: string }>;
      knownOwnerPids?: Set<number>;
      knownOwnerIdentities?: Array<{ pid: number; startedAt: string }>;
      freshActivityGraceMs?: number;
      deadOwnerIdentities?: Array<{ pid: number; startedAt: string }>;
    } = {}): number {
      const normalizedExcludedToolTypes = Array.isArray(excludeToolTypes)
        ? excludeToolTypes
            .map((toolType) => normalizeToolType(toolType))
            .filter((toolType): toolType is TerminalToolType => toolType != null)
        : [];
      type SqlClause = { sql: string; params: Array<string | number> };
      const exclusionClause: SqlClause = normalizedExcludedToolTypes.length
        ? {
            sql: ` and (tool_type is null or tool_type not in (${normalizedExcludedToolTypes.map(() => "?").join(", ")}))`,
            params: normalizedExcludedToolTypes,
          }
        : { sql: "", params: [] };
      const ownerParams = liveOwnerPids
        ? Array.from(liveOwnerPids)
            .map((pid) => normalizeOwnerPid(pid))
            .filter((pid): pid is number => pid != null)
        : [];
      const ownerIdentities = liveOwnerIdentities
        ? liveOwnerIdentities
            .map((identity) => ({
              pid: normalizeOwnerPid(identity?.pid),
              startedAt: normalizeOwnerProcessStartedAt(identity?.startedAt),
            }))
            .filter((identity): identity is { pid: number; startedAt: string } => (
              identity.pid != null && identity.startedAt != null
            ))
        : [];
      const ownerIdentityParams = ownerIdentities.flatMap((identity) => [
        identity.pid,
        identity.startedAt,
      ]);
      const knownOwnerIdentityRows = knownOwnerIdentities
        ? knownOwnerIdentities
            .map((identity) => ({
              pid: normalizeOwnerPid(identity?.pid),
              startedAt: normalizeOwnerProcessStartedAt(identity?.startedAt),
            }))
            .filter((identity): identity is { pid: number; startedAt: string } => (
              identity.pid != null && identity.startedAt != null
            ))
        : [];
      const knownOwnerPidSet = new Set<number>([
        ...(knownOwnerPids
          ? Array.from(knownOwnerPids)
              .map((pid) => normalizeOwnerPid(pid))
              .filter((pid): pid is number => pid != null)
          : []),
        ...knownOwnerIdentityRows.map((identity) => identity.pid),
      ]);
      const knownOwnerParams = Array.from(knownOwnerPidSet);
      const knownOwnerIdentityParams = knownOwnerIdentityRows.flatMap((identity) => [
        identity.pid,
        identity.startedAt,
      ]);
      const ownerGuardClause = ((): SqlClause => {
        if (liveOwnerPids === undefined) return { sql: " and owner_pid is null", params: [] };
        const hasKnownOwnerScope = knownOwnerPids !== undefined || knownOwnerIdentities !== undefined;
        if (!hasKnownOwnerScope) {
          if (ownerIdentities.length) {
            return {
              sql: ` and (owner_pid is null or owner_process_started_at is null or not (${ownerIdentities.map(() => "(owner_pid = ? and owner_process_started_at = ?)").join(" or ")}))`,
              params: ownerIdentityParams,
            };
          }
          return ownerParams.length
            ? {
                sql: ` and (owner_pid is null or owner_pid not in (${ownerParams.map(() => "?").join(", ")}))`,
                params: ownerParams,
              }
            : { sql: "", params: [] };
        }

        const staleKnownClauses = ["owner_pid is null"];
        const params: Array<string | number> = [];
        if (knownOwnerIdentityRows.length) {
          const knownIdentitySql = knownOwnerIdentityRows.map(() => "(owner_pid = ? and owner_process_started_at = ?)").join(" or ");
          const liveIdentitySql = ownerIdentities.length
            ? ownerIdentities.map(() => "(owner_pid = ? and owner_process_started_at = ?)").join(" or ")
            : "0";
          staleKnownClauses.push(`(owner_process_started_at is not null and (${knownIdentitySql}) and not (${liveIdentitySql}))`);
          params.push(...knownOwnerIdentityParams, ...ownerIdentityParams);
        }
        if (knownOwnerParams.length) {
          const knownPidSql = knownOwnerParams.map(() => "?").join(", ");
          const livePidSql = ownerParams.length
            ? ` and owner_pid not in (${ownerParams.map(() => "?").join(", ")})`
            : "";
          staleKnownClauses.push(`(owner_process_started_at is null and owner_pid in (${knownPidSql})${livePidSql})`);
          params.push(...knownOwnerParams, ...ownerParams);
        }
        return { sql: ` and (${staleKnownClauses.join(" or ")})`, params };
      })();
      const graceMs = typeof freshActivityGraceMs === "number" && Number.isFinite(freshActivityGraceMs)
        ? Math.max(0, freshActivityGraceMs)
        : 0;
      const endedAtMs = endedAt ? Date.parse(endedAt) : NaN;
      const nowMs = Number.isFinite(endedAtMs) ? endedAtMs : Date.now();
      const cutoffMs = nowMs - graceMs;
      const activityCutoff = graceMs > 0 && Number.isFinite(cutoffMs)
        ? new Date(cutoffMs).toISOString()
        : null;
      const deadOwners = (deadOwnerIdentities ?? [])
        .map((identity) => ({
          pid: normalizeOwnerPid(identity?.pid),
          startedAt: normalizeOwnerProcessStartedAt(identity?.startedAt),
        }))
        .filter((identity): identity is { pid: number; startedAt: string } => (
          identity.pid != null && identity.startedAt != null
        ));
      const deadOwnerClause: SqlClause = deadOwners.length
        ? {
            sql: [
              ...deadOwners.map(() => "(owner_pid = ? and owner_process_started_at = ?)"),
              `(owner_process_started_at is null and owner_pid in (${deadOwners.map(() => "?").join(", ")}))`,
            ].join(" or "),
            params: [
              ...deadOwners.flatMap((identity) => [identity.pid, identity.startedAt]),
              ...deadOwners.map((identity) => identity.pid),
            ],
          }
        : { sql: "", params: [] };
      const activityClause: SqlClause = activityCutoff
        ? deadOwnerClause.sql
          ? {
              sql: ` and ((started_at < ? and (last_output_at is null or last_output_at < ?)) or ${deadOwnerClause.sql})`,
              params: [activityCutoff, activityCutoff, ...deadOwnerClause.params],
            }
          : {
              sql: " and started_at < ? and (last_output_at is null or last_output_at < ?)",
              params: [activityCutoff, activityCutoff],
            }
        : { sql: "", params: [] };
      const clauses = [exclusionClause, ownerGuardClause, activityClause];
      const whereSql = `status = 'running'${clauses.map((clause) => clause.sql).join("")}`;
      const params = clauses.flatMap((clause) => clause.params);
      const rows = db.all<{ id: string; toolType: string | null; resumeCommand: string | null; lastActivityAt: string }>(
        `select id, tool_type as toolType, resume_command as resumeCommand,
          coalesce(last_output_at, started_at) as lastActivityAt from terminal_sessions where ${whereSql}`,
        params,
      );
      if (!rows.length) return 0;

      const finalEndedAt = endedAt ?? new Date().toISOString();
      const finalStatus = status ?? "detached";
      const restingIds = status == null ? rows.filter((row) =>
        Date.parse(row.lastActivityAt) < nowMs - RESTART_RESUME_MAX_AGE_MS
        && isChatToolType(inferToolTypeFromResumeCommand(normalizeToolType(row.toolType), row.resumeCommand))
        && isRestingChat?.(row) === true,
      ).map((row) => row.id) : [];
      const statusSql = restingIds.length
        ? "case when id in (select value from json_each(?)) then 'completed' else ? end"
        : "?";
      db.run(
        `update terminal_sessions set ended_at = ?, exit_code = ?, status = ${statusSql}, pty_id = null, ${CLEAR_STALE_SIGN_IN_SQL} where ${whereSql}`,
        [
          finalEndedAt,
          null,
          ...(restingIds.length ? [JSON.stringify(restingIds)] : []),
          finalStatus,
          ...params,
        ],
      );
      // Same hand-raise rule as the single-session `end()`: a reconcile that
      // ends rows AS FAILED wakes any snoozed row it touched (the exit code is
      // always null here, so only the status can carry the failure). The usual
      // "detached" reconcile is not a failure and wakes nothing, and a clean
      // exit never reaches this path at all.
      const reconcileFailed = isFailedSessionEnd(null, finalStatus);
      for (const row of rows) {
        if (typeof row.id === "string" && row.id.trim().length) {
          if (reconcileFailed) wakeSnoozedRow(row.id, "error", { errorAt: finalEndedAt });
          emitStatusChanged(row.id);
        }
      }
      return rows.length;
    },

    /**
     * End the rows that stopped processes still hold `running`.
     *
     * The stale-row rescan closes a row only when its owner is in this
     * computer's process registry (`reconcileStaleRunningSessions`). A clean
     * stop removes the owner from the registry, so a row it left `running`
     * matched nothing and stayed `running` for good. A stopping process calls
     * this before it removes its registry row, and a start calls it for
     * owners that earlier clean stops left behind.
     *
     * Two end states:
     *   - `completed`: a chat at rest (`isRestingChat`). Restart recovery skips
     *     it, so the next start does not load it; a send reopens the row as
     *     it does for any chat that is not running.
     *   - `detached`: everything else (a chat with work in flight, a CLI, a
     *     shell). That is the state a crash leaves, which restart recovery
     *     resumes.
     *
     * Exact owner identity only (pid and registry start time): another
     * process on this computer, or a row synced from another machine, never
     * matches. The identity is re-checked in the update, so a chat another
     * brain takes over between the select and the write is left alone.
     * `sessionIds` limits the call to those rows. `endedAt: "last-activity"`
     * stamps each row with its own last output instead of now, for owners
     * whose stop time is not known.
     */
    endRunningSessionsOwnedBy(
      owners: ReadonlyArray<{ pid: number; startedAt: string | null }>,
      options: {
        sessionIds?: readonly string[];
        isRestingChat?: (row: { id: string; lastActivityAt: string }) => boolean;
        endedAt?: string | "last-activity";
      } = {},
    ): { detached: number; completed: number } {
      const result = { detached: 0, completed: 0 };
      const identities = owners
        .map((owner) => ({
          pid: normalizeOwnerPid(owner?.pid),
          startedAt: normalizeOwnerProcessStartedAt(owner?.startedAt),
        }))
        .filter((owner): owner is { pid: number; startedAt: string } => owner.pid != null && owner.startedAt != null);
      if (!identities.length) return result;
      const sessionIds = options.sessionIds
        ?.map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id.length > 0);
      if (sessionIds && !sessionIds.length) return result;
      const ownerSql = identities.map(() => "(owner_pid = ? and owner_process_started_at = ?)").join(" or ");
      const ownerParams = identities.flatMap((owner) => [owner.pid, owner.startedAt]);
      const idSql = sessionIds ? ` and id in (${sessionIds.map(() => "?").join(", ")})` : "";
      const rows = db.all<{
        id: string;
        toolType: string | null;
        resumeCommand: string | null;
        lastActivityAt: string;
      }>(
        `select id, tool_type as toolType, resume_command as resumeCommand,
                coalesce(last_output_at, started_at) as lastActivityAt
           from terminal_sessions
          where status = 'running' and (${ownerSql})${idSql}`,
        [...ownerParams, ...(sessionIds ?? [])],
      );
      const nowIso = new Date().toISOString();
      for (const row of rows) {
        if (typeof row.id !== "string" || !row.id.trim().length) continue;
        // The row mapper's chat test, so a legacy row whose tool type is "other"
        // and whose resume command names a chat counts as one.
        const toolType = inferToolTypeFromResumeCommand(normalizeToolType(row.toolType), row.resumeCommand);
        const resting = isChatToolType(toolType) && options.isRestingChat?.(row) === true;
        const status: TerminalSessionStatus = resting ? "completed" : "detached";
        const endedAt = options.endedAt === "last-activity"
          ? normalizeIsoTimestamp(row.lastActivityAt) ?? nowIso
          : options.endedAt ?? nowIso;
        const changed = db.runChanged(
          `update terminal_sessions set ended_at = ?, exit_code = null, status = ?, pty_id = null, ${CLEAR_STALE_SIGN_IN_SQL}
            where id = ? and status = 'running' and (${ownerSql})`,
          [endedAt, status, row.id, ...ownerParams],
        );
        if (changed <= 0) continue;
        result[status === "completed" ? "completed" : "detached"] += 1;
        emitStatusChanged(row.id);
      }
      return result;
    },

    /**
     * End the rows that earlier clean stops left `running` on this computer
     * (`listRunningRowsWrittenHere`), once their owner process is gone.
     * Runs at every start and rescan, so rows from older builds that share
     * this database are cleaned too.
     *
     * A clean stop removes the owner from the registry. Listed owners stay
     * with crash reconciliation, which applies the same chat age threshold.
     *
     * The owner's stop time is not known, so each row ends at its own last
     * output. A chat whose last output is older than the restart resume
     * window ends `completed`: restart recovery never loads it, resumes it or
     * tells it that a restart cut it off. A newer chat ends `detached`, so
     * restart recovery can still resume a turn the stop cut off.
     */
    closeStrandedLocalSessions(
      registry: Pick<ProcessRegistryService, "listDeadProcessIdentities" | "listKnownProcessIdentities">,
      nowMs = Date.now(),
    ): { detached: number; completed: number } {
      const localRows = listRunningRowsWrittenHere();
      if (!localRows.length) return { detached: 0, completed: 0 };
      // An owner the registry still lists crashed; `reconcileStaleRunningSessions`
      // keeps recent chats eligible for restart recovery.
      const knownOwnerKeys = new Set(
        registry.listKnownProcessIdentities().map((identity) => ownerIdentityKey(identity.pid, identity.startedAt)),
      );
      const strandedRows = localRows.filter((row) => !knownOwnerKeys.has(ownerIdentityKey(row.pid, row.startedAt)));
      if (!strandedRows.length) return { detached: 0, completed: 0 };
      const strandedOwnerByIdentity = new Map(
        strandedRows.map((row) => [ownerIdentityKey(row.pid, row.startedAt), { pid: row.pid, startedAt: row.startedAt }]),
      );
      const strandedOwners = Array.from(strandedOwnerByIdentity.values());
      const deadOwnerKeys = new Set(
        registry.listDeadProcessIdentities(strandedOwners)
          .map((identity) => ownerIdentityKey(identity.pid, identity.startedAt)),
      );
      if (!deadOwnerKeys.size) return { detached: 0, completed: 0 };
      const deadOwners = strandedOwners
        .filter((owner) => deadOwnerKeys.has(ownerIdentityKey(owner.pid, owner.startedAt)));
      // The rows themselves, not every row of a dead owner: a row a peer wrote
      // the status of last is that peer's, and stays `running` here.
      const sessionIds = strandedRows
        .filter((row) => deadOwnerKeys.has(ownerIdentityKey(row.pid, row.startedAt)))
        .map((row) => row.id);
      const resumeWindowStartMs = nowMs - RESTART_RESUME_MAX_AGE_MS;
      return this.endRunningSessionsOwnedBy(deadOwners, {
        sessionIds,
        endedAt: "last-activity",
        isRestingChat: (row) => {
          const lastActivityMs = Date.parse(row.lastActivityAt);
          return Number.isFinite(lastActivityMs) && lastActivityMs < resumeWindowStartMs;
        },
      });
    },

    getByIds(sessionIds: readonly string[]): TerminalSessionSummary[] {
      const uniqueIds = [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))];
      if (!uniqueIds.length) return [];
      const placeholders = uniqueIds.map(() => "?").join(", ");
      const rows = db.all<SessionRow>(
        `
          select ${SESSION_COLUMNS}
          from terminal_sessions s
          join lanes l on l.id = s.lane_id
          where s.id in (${placeholders})
          order by s.started_at desc
        `,
        uniqueIds,
      );
      return rows.map(mapRow) as TerminalSessionSummary[];
    },

    get(sessionId: string, options?: { rollUpFinishedSubagents: boolean }): TerminalSessionDetail | null {
      const row = db.get<SessionRow & { indexedSpawnKind: string | null; hasChildren: number }>(
        `
          select ${SESSION_COLUMNS},
            (select spawn_kind from session_spawn_lineage where session_id = s.id) as indexedSpawnKind,
            exists(select 1 from session_spawn_lineage where orchestration_parent_session_id = s.id
              and spawn_kind = 'subagent') as hasChildren
          from terminal_sessions s
          join lanes l on l.id = s.lane_id
          where s.id = ?
          limit 1
        `,
        [sessionId]
      );
      if (!row) return null;
      const { indexedSpawnKind, hasChildren, ...sessionRow } = row;
      const mapped = mapRow(sessionRow) as TerminalSessionDetail;
      // Chat lineage lives in the index until chat projection runs.
      // Detail reads support both badge fields. Rescued rows inherit the list capability.
      const includeFinished = options?.rollUpFinishedSubagents ?? true;
      const candidate = includeFinished && !mapped.settledAt && (mapped.status === "completed" || mapped.status === "detached")
        && (mapped.spawnKind ?? indexedSpawnKind) === "subagent";
      const parent = hasChildren && isChatToolType(mapped.toolType);
      if (!candidate && !parent) return mapped;
      const activeIds = includeFinished ? protectedIds() : null;
      if (candidate && db.get(
        `select 1 from terminal_sessions s where s.id = ? and ${FINISHED_NESTED_SUBAGENT_SQL}`, [sessionId, activeIds],
      )) mapped.rolledUpSubagent = true;
      if (parent) {
        const counts = countNestedSubagents([mapped.id], activeIds).get(mapped.id);
        Object.assign(mapped, counts);
        // Unversioned detail patches reach both generations of client. Only a
        // mixed subtree can have settled descendants behind a finished child.
        if (!options && counts?.rolledUpSubagentCount && counts.settledSubagentCount) {
          mapped.compactSettledSubagentCount = counts.settledSubagentCount;
          mapped.settledSubagentCount = countNestedSubagents([mapped.id], null).get(mapped.id)?.settledSubagentCount;
        }
      }
      return mapped;
    },

    /** Resolve the chat's own row, falling back to its newest attached terminal for legacy chats. */
    getByChatSessionId(chatSessionId: string): TerminalSessionSummary | null {
      const trimmedId = typeof chatSessionId === "string" ? chatSessionId.trim() : "";
      if (!trimmedId) return null;
      const row = db.get<SessionRow>(
        `
          select ${SESSION_COLUMNS}
          from terminal_sessions s
          join lanes l on l.id = s.lane_id
          where s.chat_session_id = ?
          order by case when s.id = ? then 0 else 1 end, s.started_at desc
          limit 1
        `,
        [trimmedId, trimmedId],
      );
      return row ? mapRow(row) as TerminalSessionSummary : null;
    },

    // A Cloud change must not start a turn of its own while it waits for
    // the agent to go idle. Keep the note through a CLI restart.
    queueCliNote(id: string, note: string): void {
      const key = `tracked-cli.note.${id}`;
      db.setJson(key, [db.getJson<string>(key), note].filter(Boolean).join("\n").slice(-8192));
    },
    cliNote(id: string): string | null {
      return db.getJson<string>(`tracked-cli.note.${id}`) ?? null;
    },
    clearCliNote(id: string, sent: string): void {
      const key = `tracked-cli.note.${id}`;
      if (db.getJson<string>(key) === sent) db.setJson(key, null);
    },

    // Unlike a resume-target backfill this replaces lineage, including on
    // CLIs without resumable metadata. Keep the parent index in step.
    setCliLineage(sessionId: string, lineage: SessionSpawnLineage): void {
      const row = this.get(sessionId);
      if (!row?.tracked || !isTrackedAgentCliToolType(row.toolType)) throw new Error("Expected a tracked CLI session.");
      // The public projection hides unsupported providers and unknown launch
      // fields. Patch the stored object in place. JSON Merge Patch removes
      // keys set to null, including a takeover cleared by promotion.
      const parent = lineage.orchestrationParentSessionId ?? null;
      const kind = parent ? lineage.spawnKind ?? null : null;
      const patch = {
        orchestrationParentSessionId: parent,
        launchedBySessionId: null,
        spawnKind: kind,
        reportingTakenOver: kind === "peer" && lineage.reportingTakenOver === true ? true : null,
      };
      db.run(
        "update terminal_sessions set resume_metadata_json = json_patch(case when json_valid(resume_metadata_json) then resume_metadata_json else '{}' end, ?) where id = ?",
        [JSON.stringify(patch), sessionId],
      );
      upsertSpawnLineage([{ sessionId, ...lineage }]);
      emitChanged({ sessionId, reason: "meta-updated" });
    },

    updateMeta(args: UpdateSessionMetaArgs): TerminalSessionSummary | null {
      const sessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
      if (!sessionId) return null;
      const currentSession = this.get(sessionId);
      const currentMetadata = currentSession?.resumeMetadata ?? null;
      const nextMetadata = args.resumeMetadata !== undefined
        ? normalizeResumeMetadata(args.resumeMetadata)
        : currentMetadata;
      let nextResumeCommand: string | null | undefined;

      const sets: string[] = [];
      const params: (string | number | null)[] = [];

      if (typeof args.pinned === "boolean") {
        sets.push("pinned = ?");
        params.push(args.pinned ? 1 : 0);
      }

      if (typeof args.manuallyNamed === "boolean") {
        sets.push("manually_named = ?");
        params.push(args.manuallyNamed ? 1 : 0);
      }

      const nextLaneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
      if (nextLaneId) {
        sets.push("lane_id = ?");
        params.push(nextLaneId);
      }

      if (args.title !== undefined) {
        const nextTitle = typeof args.title === "string" ? args.title.trim() : "";
        if (nextTitle.length) {
          sets.push("title = ?");
          params.push(nextTitle);
        }
      }

      if (args.goal !== undefined) {
        sets.push("goal = ?");
        params.push(args.goal == null ? null : String(args.goal));
      }

      if (args.toolType !== undefined) {
        const normalized = normalizeToolType(args.toolType);
        sets.push("tool_type = ?");
        params.push(normalized);
      }

      if (args.resumeCommand !== undefined) {
        const preferredToolType = args.toolType !== undefined
          ? normalizeToolType(args.toolType)
          : currentSession?.toolType ?? null;
        const nextParsed = parseTrackedCliResumeCommand(args.resumeCommand, preferredToolType);
        nextResumeCommand = nextMetadata && nextMetadata.provider === nextParsed?.provider
          ? buildTrackedCliResumeCommand({
              ...nextMetadata,
              targetId: nextParsed?.targetId ?? nextMetadata.targetId,
            })
          : normalizeResumeCommand(args.resumeCommand, preferredToolType);
      }

      if (args.resumeMetadata !== undefined) {
        const mergedLineage = { ...sessionSpawnLineage(currentSession), ...normalizeSpawnLineage(nextMetadata) };
        sets.push("resume_metadata_json = ?");
        params.push(serializeResumeMetadata(nextMetadata, sessionSpawnLineage(currentSession)));
        upsertSpawnLineage([{
          sessionId,
          orchestrationParentSessionId: mergedLineage.orchestrationParentSessionId ?? null,
          spawnKind: mergedLineage.spawnKind ?? null,
        }]);
        if (nextResumeCommand === undefined) {
          nextResumeCommand = deriveResumeMetadataCommand(nextMetadata, currentSession?.resumeCommand ?? null, currentSession?.toolType ?? null);
        }
      }

      if (nextResumeCommand !== undefined) {
        sets.push("resume_command = ?");
        params.push(nextResumeCommand);
      }

      if (sets.length) {
        params.push(sessionId);
        const update = `update terminal_sessions set ${sets.join(", ")} where id = ?`;
        if (nextLaneId) {
          const moved = db.runChanged(`${update} and (lane_id = ? or ${laneAcceptsSessionsSql})`, [...params, nextLaneId, nextLaneId]);
          if (!moved) {
            if (!currentSession) return null;
            throw new AdeExpectedError("That lane is being deleted or is gone. Choose another lane.", "user");
          }
        } else {
          db.run(update, params);
        }
        emitChanged({ sessionId, reason: "meta-updated" });
        if (
          typeof args.pinned === "boolean"
          && currentSession
          && currentSession.pinned !== args.pinned
          && Boolean(currentSession.settledAt)
        ) {
          emitAncestorSubagentCountChanges(sessionId, currentSession.laneId);
        }
      }

      const updated = this.get(sessionId);
      if (!updated) return null;
      if (args.resumeCommand !== undefined) return updated;

      if (args.toolType !== undefined && !updated.resumeCommand) {
        const fallback = defaultResumeCommandForTool(updated.toolType);
        if (fallback) {
          db.run("update terminal_sessions set resume_command = ? where id = ?", [fallback, sessionId]);
          const withResume = this.get(sessionId);
          return withResume ?? updated;
        }
      }
      return updated;
    },

    create({
      sessionId,
      laneId,
      ptyId,
      title,
      startedAt,
      lastActivityAt,
      importedHistory,
      transcriptPath,
      tracked,
      toolType,
      resumeCommand,
      resumeMetadata,
      chatSessionId,
      ownerPid,
      ownerProcessStartedAt,
      goal,
    }: {
      sessionId: string;
      laneId: string;
      ptyId: string | null;
      tracked: boolean;
      title: string;
      startedAt: string;
      lastActivityAt?: string | null;
      importedHistory?: { preview: string; pinned: boolean; settledAt: string | null; snoozedUntil: string | null };
      transcriptPath: string;
      toolType?: TerminalToolType | null;
      resumeCommand?: string | null;
      resumeMetadata?: TerminalResumeMetadata | null;
      chatSessionId?: string | null;
      ownerPid?: number | null;
      ownerProcessStartedAt?: string | null;
      goal?: string | null;
    }): void {
      const normalizedToolType = normalizeToolType(toolType);
      const normalizedMetadata = normalizeResumeMetadata(resumeMetadata);
      const normalizedResumeCommand = normalizedMetadata
        ? buildTrackedCliResumeCommand(normalizedMetadata)
        : normalizeResumeCommand(resumeCommand, normalizedToolType) ?? defaultResumeCommandForTool(normalizedToolType);
      const normalizedChatSessionId = typeof chatSessionId === "string" && chatSessionId.trim().length
        ? chatSessionId.trim()
        : null;
      const normalizedOwnerPid = normalizeOwnerPid(ownerPid);
      const normalizedOwnerProcessStartedAt = normalizeOwnerProcessStartedAt(ownerProcessStartedAt);
      const normalizedGoal = typeof goal === "string" && goal.trim().length
        ? goal.trim()
        : null;
      const inserted = db.runChanged(
        `
          insert into terminal_sessions(
            id, lane_id, pty_id, tracked, title, started_at, ended_at, exit_code, transcript_path,
            head_sha_start, head_sha_end, status, last_output_preview, last_output_at, summary, tool_type, resume_command, resume_metadata_json, chat_session_id, owner_pid, owner_process_started_at, goal,
            pinned, settled_at, settle_override, snoozed_until, snoozed_at
          ) select ?, ?, ?, ?, ?, ?, ?, null, ?, null, null, ?, ?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          where ${laneAcceptsSessionsSql}
        `,
        [
          sessionId,
          laneId,
          ptyId ?? null,
          tracked ? 1 : 0,
          title,
          startedAt,
          importedHistory ? lastActivityAt ?? startedAt : null,
          transcriptPath,
          importedHistory ? "completed" : "running",
          importedHistory?.preview ?? null,
          normalizeIsoTimestamp(lastActivityAt),
          normalizedToolType,
          normalizedResumeCommand ?? null,
          // The launcher's lineage is stored even when the provider has no
          // resume metadata (Devin), so the parent link exists from the start.
          serializeResumeMetadata(normalizedMetadata, normalizeSpawnLineage(resumeMetadata)),
          normalizedChatSessionId,
          normalizedOwnerPid,
          normalizedOwnerProcessStartedAt,
          normalizedGoal,
          importedHistory?.pinned ? 1 : 0,
          importedHistory?.settledAt ?? null,
          importedHistory ? (importedHistory.settledAt ? "settled" : "active") : null,
          importedHistory?.snoozedUntil ?? null,
          importedHistory?.snoozedUntil ? lastActivityAt ?? startedAt : null,
          laneId,
        ]
      );
      if (!inserted) throw new AdeExpectedError("That lane is being deleted or is gone. Choose another lane.", "user");
      const createdLineage = normalizeSpawnLineage(resumeMetadata);
      const isChatCreated = normalizedToolType === "cursor" || Boolean(normalizedToolType?.endsWith("-chat"));
      if (!isChatCreated || createdLineage.orchestrationParentSessionId || createdLineage.spawnKind) {
        upsertSpawnLineage([{
          sessionId,
          orchestrationParentSessionId: createdLineage.orchestrationParentSessionId ?? null,
          spawnKind: createdLineage.spawnKind ?? null,
        }]);
      } else {
        // Chat lineage will be written on persistChatState; clear the backfill
        // latch so an intervening list read backfills if persist has not landed yet.
        spawnLineageBackfillComplete = false;
      }
      emitChanged({ sessionId, reason: "created" });
    },

    /** A shell can wait for sign-in long before the CLI starts writing its session. */
    markCliLaunchStarted(sessionId: string, ptyId: string, startedAt: string): void {
      if (db.runChanged(
        "update terminal_sessions set started_at = ? where id = ? and pty_id = ? and status = 'running'",
        [startedAt, sessionId, ptyId],
      )) emitChanged({ sessionId, reason: "meta-updated" });
    },

    /** Initial import only. A historical preview is not new activity or a wake. */
    setImportedTimestamps(sessionId: string, timestamps: {
      startedAt?: string | null;
      lastActivityAt?: string | null;
      lastOutputPreview?: string | null;
    }): void {
      const startedAt = normalizeIsoTimestamp(timestamps.startedAt);
      const activityAt = normalizeIsoTimestamp(timestamps.lastActivityAt);
      const sets: string[] = [];
      const values: (string | null)[] = [];
      if (startedAt) {
        sets.push("started_at = ?");
        values.push(startedAt);
      }
      if (activityAt) {
        sets.push("last_output_at = ?");
        values.push(activityAt);
      }
      if (timestamps.lastOutputPreview !== undefined) {
        sets.push("last_output_preview = ?");
        values.push(timestamps.lastOutputPreview);
      }
      if (sets.length && db.runChanged(
        `update terminal_sessions set ${sets.join(", ")} where id = ?`, [...values, sessionId],
      )) emitChanged({ sessionId, reason: "meta-updated" });
    },

    setChatSessionId(sessionId: string, chatSessionId: string | null): void {
      const normalized = typeof chatSessionId === "string" && chatSessionId.trim().length
        ? chatSessionId.trim()
        : null;
      db.run(
        "update terminal_sessions set chat_session_id = ? where id = ?",
        [normalized, sessionId],
      );
      emitChanged({ sessionId, reason: "meta-updated" });
    },

    /**
     * Reopen a row that is not `running`.
     *
     * The repair a turn is entitled to make. A boot/liveness reconcile decides
     * ownership from the process registry, which is wrong for a session owned
     * by another ADE process, so a still-live chat can be left `detached` — or
     * `ended` — while it keeps streaming; an agent-CLI row stuck that way shows
     * the frozen `ClosedCliSessionSurface` in the main pane. A turn arriving
     * for the session is proof the row is wrong.
     *
     * Wider than `repairStaleDetachOnActivity` on purpose: that one rides every
     * output write, where only the narrow stale-detach case is safe to assume,
     * and it is what repairs a row between turns. This one runs from chat
     * lifecycle callers about to drive the session themselves — turn start,
     * restart recovery, keeping a chat open across a runtime close — so it may
     * reopen from any non-running status. See `reopenRow` for the SQL's race
     * and idempotence properties.
     */
    reopen(sessionId: string): void {
      reopenRow(sessionId, "any-non-running");
    },

    reattach(args: { sessionId: string; ptyId: string | null; startedAt: string; ownerPid?: number | null; ownerProcessStartedAt?: string | null; transcriptPath?: string }): TerminalSessionSummary | null {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      if (!sessionId) return null;
      const ownerPid = normalizeOwnerPid(args.ownerPid);
      const ownerProcessStartedAt = normalizeOwnerProcessStartedAt(args.ownerProcessStartedAt);
      const ownerSql = args.ownerPid !== undefined || args.ownerProcessStartedAt !== undefined
        ? ",\n              owner_pid = ?,\n              owner_process_started_at = ?"
        : "";
      if (args.transcriptPath) {
        db.run("update terminal_sessions set transcript_path = ? where id = ?", [args.transcriptPath, sessionId]);
      }
      db.run(
        `
          update terminal_sessions
          set pty_id = ?,
              started_at = ?,
              status = 'running',
              ended_at = null,
              exit_code = null,
              summary = null,
              head_sha_end = null${ownerSql}
          where id = ?
        `,
        args.ownerPid !== undefined || args.ownerProcessStartedAt !== undefined
          ? [args.ptyId, args.startedAt, ownerPid, ownerProcessStartedAt, sessionId]
          : [args.ptyId, args.startedAt, sessionId],
      );
      // Resuming a stopped CLI session lands here (ptyService.create →
      // reattach). The renderer needs to know so it can swap the closed
      // snapshot surface for the live TerminalView pointed at the new ptyId.
      emitStatusChanged(sessionId);
      return this.get(sessionId);
    },

    setOwnerPid(sessionId: string, ownerPid: number | null, ownerProcessStartedAt?: string | null): void {
      const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
      if (!trimmed) return;
      db.run(
        "update terminal_sessions set owner_pid = ?, owner_process_started_at = ? where id = ?",
        [normalizeOwnerPid(ownerPid), normalizeOwnerProcessStartedAt(ownerProcessStartedAt), trimmed],
      );
      emitChanged({ sessionId: trimmed, reason: "meta-updated" });
    },

    setHeadShaStart(sessionId: string, sha: string): void {
      db.run("update terminal_sessions set head_sha_start = ? where id = ?", [sha, sessionId]);
    },

    setHeadShaEnd(sessionId: string, sha: string): void {
      db.run("update terminal_sessions set head_sha_end = ? where id = ?", [sha, sessionId]);
    },

    /**
     * Callers decide whether output un-settles. Ordinary PTYs pass
     * `clearSettled: true`, while chat previews and tracked agent CLIs preserve
     * a declared settle through the agent's final output. Those agent sessions
     * are cleared explicitly at the next user turn start.
     */
    setLastOutputPreview(sessionId: string, preview: string, opts?: { clearSettled?: boolean }): void {
      const now = new Date().toISOString();
      if (!opts?.clearSettled) {
        // Common path (~1 Hz per active session): update preview in one SQLite
        // write without running a separate `repairStaleDetachOnActivity` UPDATE.
        // Only when the row is actually `detached` (0 rows matched here) do we
        // repair status/ended_at/exit_code and emit `meta-updated`.
        const updated = db.runChanged(
          `update terminal_sessions
           set last_output_preview = ?, last_output_at = ?
           where id = ? and (status is null or status != 'detached')`,
          [preview, now, sessionId],
        );
        if (updated === 0) {
          const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
          if (trimmed) {
            const repaired = db.runChanged(
              `update terminal_sessions
               set last_output_preview = ?,
                   last_output_at = ?,
                   status = 'running',
                   ended_at = null,
                   exit_code = null
               where id = ? and status = 'detached'`,
              [preview, now, trimmed],
            );
            if (repaired > 0) emitStatusChanged(trimmed);
          }
        }
        return;
      }
      repairStaleDetachOnActivity(sessionId);
      writeSettleLifecycle({
        intent: { kind: "clearOnActivity", cause: "mechanical" },
        extraSet: { last_output_preview: preview, last_output_at: now },
        sessionIds: [sessionId],
      });
    },

    /** Clears a declared settle plus any `'settled'` override, and the settle cascade's. */
    unsettleSession(sessionId: string): boolean {
      const unsettleSubagents = prepareSubagentUnsettle([sessionId.trim()], unsettleSessions);
      const changed = mutateSessionMeta(sessionId, (id) => {
        writeSettleLifecycle({
          intent: { kind: "unsettleDeclared" },
          sessionIds: [id],
        });
      });
      if (changed) unsettleSubagents();
      return changed;
    },

    /** Explicit settle override, cleared with `settled_at` on real activity. */
    setSettleOverride(
      sessionId: string,
      override: SessionSettleOverride | null,
      source: SessionSettleSource = "user",
    ): boolean {
      const normalized = override == null ? null : normalizeSettleOverride(override);
      const normalizedSource = normalizeSettleSource(source) ?? "user";
      if (normalized === "settled") refuseForLead(sessionId);
      return mutateSessionMeta(sessionId, (id) => {
        writeSettleLifecycle({
          intent: { kind: "override", value: normalized, source: normalizedSource },
          ...(normalized === "settled" ? { guard: NOT_A_LEAD } : {}),
          sessionIds: [id],
        });
        if (normalized === "settled") refuseForLead(id);
      });
    },

    setSettleOverrides(sessionIds: string[], override: SessionSettleOverride | null): string[] {
      const ids = normalizeSessionIds(sessionIds);
      if (!ids.length) return [];
      const normalized = override == null ? null : normalizeSettleOverride(override);
      const placeholders = ids.map(() => "?").join(", ");
      const leads = normalized === "settled" ? leadIdsAmong(ids) : null;
      const present = db.all<{ id: string }>(
        `select id from terminal_sessions where id in (${placeholders})`,
        ids,
      ).map((row) => row.id).filter((id) => !leads?.has(id));
      if (!present.length) return [];
      writeSettleLifecycle({
        intent: { kind: "override", value: normalized, source: "user" },
        ...(normalized === "settled" ? { guard: NOT_A_LEAD } : {}),
        sessionIds: present,
      });
      const written = normalized === "settled" ? withoutLeads(present) : present;
      for (const id of written) {
        emitChanged({ sessionId: id, reason: "meta-updated" });
      }
      return written;
    },

    /**
     * The host-local settle concurrency token for a session.
     *
     * Read it before a decision that takes time, and require it to be unchanged
     * before applying that decision — that is the whole point of the
     * chokepoint. 0 means "no settle-lifecycle mutation has been recorded for
     * this session", which a caller must treat as a real value, not as absent.
     */
    getSettleLifecycleRevision(sessionId: string): number {
      return settleLifecycle.readRevision(sessionId);
    },

    async settleSessions(sessionIds: string[]): Promise<string[]> {
      return (await settleManyThroughWindow(sessionIds)).settled;
    },

    /**
     * Refresh only the activity timestamp (not the preview text). Lets the PTY
     * layer record that a session is still producing output even when the
     * derived preview line is blank or unchanged (spinners, repeated status
     * lines), so the stale-session detector does not treat live work as idle.
     * PTY-only. Ordinary shell output un-settles by default; tracked agent
     * CLIs opt out because an agent's trailing output would otherwise undo a
     * settle the user just took on the row. Their next input explicitly clears
     * the markers.
     */
    touchSessionActivity(
      sessionId: string,
      at: string = new Date().toISOString(),
      opts?: { clearSettled?: boolean },
    ): void {
      repairStaleDetachOnActivity(sessionId);
      if (opts?.clearSettled === false) {
        db.run("update terminal_sessions set last_output_at = ? where id = ?", [at, sessionId]);
        return;
      }
      writeSettleLifecycle({
        intent: { kind: "clearOnActivity", cause: "mechanical" },
        extraSet: { last_output_at: at },
        sessionIds: [sessionId],
      });
    },

    setSummary(sessionId: string, summary: string | null): void {
      db.run("update terminal_sessions set summary = ? where id = ?", [summary, sessionId]);
    },

    setResumeCommand(sessionId: string, resumeCommand: string | null): void {
      const currentSession = this.get(sessionId);
      const preferredToolType = currentSession?.toolType ?? null;
      const parsed = parseTrackedCliResumeCommand(resumeCommand, preferredToolType);
      const currentMetadata = currentSession?.resumeMetadata ?? null;
      const launchFromResumeCommand = typeof resumeCommand === "string"
        ? parseTrackedCliLaunchConfig(resumeCommand, preferredToolType)
        : null;
      const nextMetadata = parsed
        ? {
            ...currentMetadata,
            provider: parsed.provider,
            targetKind: parsed.provider === "codex" ? "thread" : "session",
            targetId: parsed.targetId ?? currentMetadata?.targetId ?? null,
            launch: currentMetadata?.launch
              ?? launchFromResumeCommand
              ?? parseLaunchMetadataFromCurrentSession(currentSession)?.launch
              ?? {},
          } satisfies TerminalResumeMetadata
        : currentMetadata;
      const next = nextMetadata
        ? buildTrackedCliResumeCommand(nextMetadata)
        : normalizeResumeCommand(resumeCommand, preferredToolType);
      if (!nextMetadata) {
        // An unrecognized resume hint cannot replace opaque launch metadata.
        db.run("update terminal_sessions set resume_command = ? where id = ?", [next, sessionId]);
        return;
      }
      // A hint updates the target. Preserve opaque fields from the same
      // provider, but never carry them across a provider change.
      const metadata = serializeResumeMetadata(nextMetadata, sessionSpawnLineage(currentSession));
      db.run(
        `update terminal_sessions set resume_command = ?, resume_metadata_json = case
           when not json_valid(resume_metadata_json) then ?
           when json_extract(resume_metadata_json, '$.provider') = ? then json_patch(resume_metadata_json, ?)
           else ? end where id = ?`,
        [next, metadata, nextMetadata.provider, metadata, metadata, sessionId],
      );
    },

    end({
      sessionId,
      endedAt,
      exitCode,
      status
    }: {
      sessionId: string;
      endedAt: string;
      exitCode: number | null;
      status: TerminalSessionStatus;
    }): void {
      const changed = db.runChanged("update terminal_sessions set ended_at = ?, exit_code = ?, status = ?, pty_id = null where id = ?", [
        endedAt,
        exitCode,
        status,
        sessionId
      ]);
      // A session that DIED is a hand-raise, exactly like a failed chat turn:
      // it wakes a snoozed row early and records why, so the row carries a
      // persisted "woke · errored" marker instead of staying hidden until its
      // (possibly ~100-year "until I'm asked") deadline. Reason "error" keeps
      // the newer-than-`snoozed_at` guard, so snoozing on top of an already
      // dead session stays snoozed. A clean exit 0 does not wake because it is
      // neither a failure nor an explicit request for attention.
      if (isFailedSessionEnd(exitCode, status)) {
        wakeSnoozedRow(sessionId, "error", { errorAt: endedAt });
      }
      // Every end says so, once, after its row is written (and after the wake
      // above, which it covers): a clean exit changed the row as much as a
      // failed one, and another machine's lists only hear about a session's
      // state through this event. No row, no event.
      if (changed > 0) emitStatusChanged(sessionId);
    },

    archiveSession,

    listAttachedShellIds,

    archiveAttachedShellsForChat,

    agentShells,

    unarchiveSession(sessionId: string): boolean {
      const trimmed = sessionId.trim();
      if (!trimmed) return false;
      const existing = db.get<{ present: number }>(
        "select 1 as present from terminal_sessions where id = ? limit 1",
        [trimmed],
      );
      if (!existing) return false;
      db.run("update terminal_sessions set archived_at = null where id = ?", [trimmed]);
      spawnLineageBackfillComplete = false;
      emitChanged({ sessionId: trimmed, reason: "meta-updated" });
      return true;
    },

    archiveSessionsForLane,

    /** Undo `archiveSessionsForLane`: only the rows stamped with the lane's archive time. */
    unarchiveSessionsForLane(laneId: string, laneArchivedAt: string): string[] {
      const trimmed = laneId.trim();
      if (!trimmed || !laneArchivedAt) return [];
      const ids = db.all<{ id: string }>(
        "select id from terminal_sessions where lane_id = ? and archived_at = ?",
        [trimmed, laneArchivedAt],
      ).map((row) => row.id);
      if (ids.length === 0) return [];
      db.run(
        "update terminal_sessions set archived_at = null where lane_id = ? and archived_at = ?",
        [trimmed, laneArchivedAt],
      );
      spawnLineageBackfillComplete = false;
      for (const sessionId of ids) emitChanged({ sessionId, reason: "meta-updated" });
      return ids;
    },

    /**
     * One-time catch-up for lanes archived before lane archive took their
     * sessions along (or by a peer on an older ADE). Runs once per project,
     * behind a kv marker: a chat the user restores from an archived lane must
     * stay restored, so a later start must not archive it again.
     */
    archiveSessionsOfArchivedLanes(): number {
      if (db.getJson(ARCHIVED_LANE_SESSIONS_BACKFILL_KEY)) return 0;
      const lanes = db.all<{ laneId: string; archivedAt: string }>(
        `
          select l.id as laneId, l.archived_at as archivedAt
            from lanes l
           where l.status = 'archived'
             and l.archived_at is not null
             and exists (
               select 1 from terminal_sessions s
                where s.lane_id = l.id and s.archived_at is null
             )
        `,
      );
      let archived = 0;
      for (const lane of lanes) {
        archived += archiveSessionsForLane(lane.laneId, lane.archivedAt).length;
      }
      db.setJson(ARCHIVED_LANE_SESSIONS_BACKFILL_KEY, { at: new Date().toISOString() });
      return archived;
    },

    async settleSession(
      sessionId: string,
      opts: { outcome?: string | null; settledAt?: string; source?: SessionSettleSource } = {},
    ): Promise<boolean> {
      // Through the settling window, like the bulk paths. This is the route a
      // USER takes (row menu -> settleTerminalSession -> here), which is the
      // "user settle" R4 names — so it has to be joinable and abortable.
      //
      // Delegates rather than duplicating: the boolean form is exactly the typed
      // form with the reason discarded, and keeping two copies of the existence
      // probe and the option-spread is how they drift.
      return (await settleOneReportingAbort(sessionId, opts)).settled;
    },

    /**
     * `settleSession` with the abort reason kept, for callers that report WHY.
     * The boolean form cannot distinguish "no such session" from "a turn started
     * mid-settle", and rendering the second as the first misleads the user.
     */
    settleSessionReportingAbort: settleOneReportingAbort,

    /**
     * Reconcile inbound settle-tuple writes from a peer (design 3c-i / R7).
     *
     * Post-step-0 every legitimate settle decision originates at a host running
     * this chokepoint, so a replicated settle-tuple write is either a legacy
     * client or a bug. Either way it must not land raw: a raw write bypasses the
     * lifecycle revision, so an in-flight settle would neither see it nor abort
     * for it, and it could silently overwrite a peer's explicit reactivation.
     *
     * The VALUES are left to CRR merge, which is the only thing that keeps the
     * per-column clocks convergent — an earlier version rebuilt the intent and
     * re-decided them, which left this host's clock permanently behind the peer
     * and made its next genuine decision lose every merge. What the chokepoint
     * contributes is the lifecycle revision: an in-flight settle re-reads it
     * after its check await, sees it moved, and abandons rather than
     * overwriting the peer's decision.
     *
     * No peer-visible concurrency token is involved; that is a protocol change
     * the evidence does not justify. `onRemoteSettleWrite` measures how often
     * this path runs — it is NOT an anomaly signal: a paired second desktop
     * replicating its own settles is legitimate and lands here by design.
     */
    reconcileRemoteSettleTuple(changes: RemoteSettleTupleChange[]): void {
      const columnsBySession = new Map<string, Set<string>>();
      for (const change of changes) {
        const columns = columnsBySession.get(change.sessionId) ?? new Set<string>();
        columns.add(change.column);
        columnsBySession.set(change.sessionId, columns);
      }

      const reconciled: string[] = [];
      for (const [sessionId, columns] of columnsBySession) {
        // Per session, so one unreadable row cannot discard the rest. The values
        // already landed; what is at stake here is only the revision bump.
        try {
          // The row can be absent: a settle for a session this host has never
          // seen. Nothing to reconcile, and not a peer writer worth reporting.
          const exists = db.get<{ present: number }>(
            "select 1 as present from terminal_sessions where id = ? limit 1",
            [sessionId],
          );
          if (!exists) continue;
          writeSettleLifecycle({ intent: { kind: "observeRemote" }, sessionIds: [sessionId] });
          // Trip the abort too, not just the revision: the peer's decision
          // outranks a settle that is still in its window here.
          settleLifecycle.settling.abort(sessionId, "remote_lifecycle_changed");
          emitChanged({ sessionId, reason: "meta-updated" });
          reconciled.push(...columns);
        } catch (error) {
          // Best effort per session: the peer's values are already applied, and
          // one unreadable row must not cost the rest of the batch its bump.
          void error;
        }
      }
      // ONE report per changeset, not one per session. A bulk settle on a peer
      // arrives as a single apply covering N sessions, and reporting each would
      // turn one remote action into an N-event burst.
      if (reconciled.length) {
        onRemoteSettleWrite?.({
          columns: [...new Set(reconciled)].sort(),
          changesetSessionCount: columnsBySession.size,
        });
      }
    },

    /**
     * Settle, reporting abandoned sessions explicitly.
     *
     * `settleSessions` leaves an aborted id simply absent from its changed-id
     * list, which is *almost* the right contract — a caller cannot tell "filed"
     * from "not filed, and here is why". This is that distinction, and it is
     * what a caller with a durable consequence (the PR-merge auto-settle marking
     * a PR handled) has to branch on.
     */
    async settleSessionsReportingAborts(
      sessionIds: string[],
      options: { outcome?: string; settledAt?: string; source?: SessionSettleSource } = {},
      commitGuard?: SettleCommitGuard,
    ): Promise<SettleSessionsOutcome> {
      return await settleManyThroughWindow(sessionIds, options, onChatSettled ?? null, commitGuard);
    },

    unsettleSessions,

    // -----------------------------------------------------------------------
    // Snooze — synced VISIBILITY overlay. It never touches lifecycle columns
    // and `canonicalSessionState()` never reads it; only the UI's filing does.
    // -----------------------------------------------------------------------

    /**
     * Snooze a session until `untilIso`. Stamps `snoozed_at` (the baseline the
     * early-wake error comparison needs) and clears any stale "woke" marker.
     * Returns false for a missing row or an unparseable deadline.
     */
    snoozeSession(
      sessionId: string,
      untilIso: string,
      opts: { snoozedAt?: string } = {},
    ): boolean {
      const until = normalizeIsoTimestamp(untilIso);
      if (!until) return false;
      refuseForLead(sessionId);
      const snoozedAt = normalizeIsoTimestamp(opts.snoozedAt) ?? new Date().toISOString();
      return mutateSessionMeta(sessionId, (id) => {
        db.run(
          `
            update terminal_sessions
            set snoozed_until = ?,
                snoozed_at = ?,
                woke_at = null,
                woke_reason = null
            where id = ? and ${NOT_A_LEAD}
          `,
          [until, snoozedAt, id],
        );
        refuseForLead(id);
      });
    },

    /** Bulk snooze; mirrors `settleSessions` and returns the ids it changed. A Lead is left out. */
    snoozeSessions(sessionIds: string[], untilIso: string, opts: { snoozedAt?: string } = {}): string[] {
      const until = normalizeIsoTimestamp(untilIso);
      if (!until) return [];
      const ids = normalizeSessionIds(sessionIds);
      if (!ids.length) return [];
      const placeholders = ids.map(() => "?").join(", ");
      const leads = leadIdsAmong(ids);
      const present = db.all<{ id: string }>(
        `select id from terminal_sessions where id in (${placeholders})`,
        ids,
      ).map((row) => row.id).filter((id) => !leads.has(id));
      if (!present.length) return [];
      const snoozedAt = normalizeIsoTimestamp(opts.snoozedAt) ?? new Date().toISOString();
      db.run(
        `
          update terminal_sessions
          set snoozed_until = ?,
              snoozed_at = ?,
              woke_at = null,
              woke_reason = null
          where id in (${present.map(() => "?").join(", ")}) and ${NOT_A_LEAD}
        `,
        [until, snoozedAt, ...present],
      );
      const written = withoutLeads(present);
      for (const id of written) {
        emitChanged({ sessionId: id, reason: "meta-updated" });
      }
      return written;
    },

    /**
     * Wake a snoozed session now and record why. Returns false when the row is
     * missing or was not snoozed (nothing to wake).
     */
    wakeSession(sessionId: string, reason: SessionWakeReason = "manual"): boolean {
      const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
      if (!trimmed) return false;
      const woke = wakeSnoozedRow(trimmed, normalizeWakeReason(reason) ?? "manual");
      if (!woke) return false;
      emitChanged({ sessionId: trimmed, reason: "meta-updated" });
      return true;
    },

    /** Bulk wake; mirrors `unsettleSessions`. */
    wakeSessions(sessionIds: string[], reason: SessionWakeReason = "manual"): string[] {
      const ids = normalizeSessionIds(sessionIds);
      if (!ids.length) return [];
      const normalizedReason = normalizeWakeReason(reason) ?? "manual";
      const woken: string[] = [];
      for (const id of ids) {
        if (wakeSnoozedRow(id, normalizedReason)) woken.push(id);
      }
      for (const id of woken) {
        emitChanged({ sessionId: id, reason: "meta-updated" });
      }
      return woken;
    },

    /**
     * Early-wake entry point for hand-raise signals owned by other services
     * (chat runtimes, PTY, the action registry). `reason: "error"` additionally
     * requires `errorAt` to be strictly newer than the row's `snoozed_at`;
     * everything else wakes unconditionally when the row is snoozed. Returns
     * the recorded reason, or null when the row stayed asleep.
     */
    wakeSessionIfSnoozed(
      sessionId: string,
      reason: SessionWakeReason,
      opts: { errorAt?: string | null } = {},
    ): SessionWakeReason | null {
      const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
      if (!trimmed) return null;
      const normalizedReason = normalizeWakeReason(reason);
      if (!normalizedReason) return null;
      const woke = wakeSnoozedRow(trimmed, normalizedReason, opts);
      if (woke) emitChanged({ sessionId: trimmed, reason: "meta-updated" });
      return woke;
    },

    /** Drop the "woke" marker once the user has visited the row. */
    clearWokeMarker(sessionId: string): boolean {
      return mutateSessionMeta(sessionId, (id) => {
        db.run("update terminal_sessions set woke_at = null, woke_reason = null where id = ?", [id]);
      });
    },

    /**
     * `recordUpdatedAt: false` is for a clear the host makes: it forgets when the
     * note was written, so nothing reads the clear as the agent's own.
     */
    setStatusNote(sessionId: string, note: string | null, options?: { recordUpdatedAt?: boolean }): boolean {
      return mutateSessionMeta(sessionId, (id) => {
        db.run(
          "update terminal_sessions set status_note = ? where id = ?",
          [normalizeSessionStatusNote(note), id],
        );
        if (options?.recordUpdatedAt === false) statusNoteUpdatedAtById.delete(id);
        else statusNoteUpdatedAtById.set(id, new Date().toISOString());
      });
    },

    setLead(sessionId: string, lead: SessionLeadConfig | null): TerminalSessionSummary | null {
      const trimmed = sessionId.trim();
      if (!trimmed) return null;
      const normalized = lead ? normalizeSessionLeadConfig(lead) : null;
      if (lead && !normalized) {
        throw new Error("Invalid lead configuration.");
      }
      const existing = this.get(trimmed);
      if (!existing || existing.archivedAt || !isLiveChatToolType(existing.toolType)) return null;
      writeLeadJson(existing.id, normalized);
      if (normalized) {
        // A settle still in its window lands on the new Lead otherwise.
        settleLifecycle.settling.abort(existing.id, "lead");
        reopenLead(existing.id);
      }
      if (Boolean(existing.lead) !== Boolean(normalized)) {
        emitAncestorSubagentCountChanges(existing.id, existing.laneId);
      }
      return this.get(existing.id);
    },

    /**
     * At startup: no avatar is being drawn yet, so a Lead still marked as
     * drawing lost its drawing to a restart. Only chats `runsHere` accepts are
     * touched: another machine's Lead may really be drawing, and this write
     * would sync over its result.
     */
    clearStaleLeadDrawings(runsHere: (sessionId: string) => boolean): number {
      const rows = db.all<{ id: string; leadJson: string }>(
        `select id, lead_json as leadJson from terminal_sessions
          where lead_json is not null and lead_json like '%"generating":true%'`,
      );
      let cleared = 0;
      for (const row of rows) {
        const lead = parseSessionLeadConfigJson(row.leadJson);
        if (!lead?.avatar.generating || !runsHere(row.id)) continue;
        const existing = this.get(row.id);
        if (!existing || !isLiveChatToolType(existing.toolType)) continue;
        writeLeadJson(existing.id, { ...lead, avatar: { ...lead.avatar, generating: false } });
        cleared += 1;
      }
      return cleared;
    },

    /**
     * At startup: a Lead settled or snoozed before this rule comes back. Only
     * chats `runsHere` accepts, as this write syncs to the other machines.
     */
    reopenSettledLeads(runsHere: (sessionId: string) => boolean): number {
      const rows = db.all<{ id: string; leadJson: string }>(
        `select id, lead_json as leadJson from terminal_sessions
          where lead_json is not null and (settled_at is not null or settle_override = 'settled' or snoozed_until is not null)`,
      );
      return rows.filter((row) => parseSessionLeadConfigJson(row.leadJson) && runsHere(row.id) && reopenLead(row.id)).length;
    },

    setWorkGroup(sessionId: string, group: SessionWorkGroup | null): boolean {
      const normalized = group ? normalizeSessionWorkGroup(group) : null;
      if (group && !normalized) {
        throw new Error("Invalid work group: requires non-empty id and name.");
      }
      const trimmed = sessionId.trim();
      if (!trimmed) return false;
      const resolvedRow = db.get<{ id: string }>(
        "select id from terminal_sessions where id = ? or chat_session_id = ? order by case when id = ? then 0 else 1 end, started_at desc limit 1",
        [trimmed, trimmed, trimmed],
      );
      if (!resolvedRow) return false;
      const targetId = resolvedRow.id;
      const serialized = serializeSessionWorkGroup(normalized);
      const changed = mutateSessionMeta(targetId, (id) => {
        db.run(
          "update terminal_sessions set work_group_json = ? where id = ?",
          [serialized, id],
        );
      });
      if (changed) {
        if (normalized) {
          manuallyUngroupedSessionIds.delete(targetId);
          manuallyUngroupedSessionIds.delete(trimmed);
        } else {
          manuallyUngroupedSessionIds.add(targetId);
        }
      }
      return changed;
    },

    setLaneWorkGroup(laneId: string, group: SessionWorkGroup | null): string[] {
      const normalized = group ? normalizeSessionWorkGroup(group) : null;
      if (group && !normalized) {
        throw new Error("Invalid work group: requires non-empty id and name.");
      }
      const trimmedLane = laneId.trim();
      if (!trimmedLane) return [];
      const rows = db.all<{ id: string }>(
        "select id from terminal_sessions where lane_id = ? and archived_at is null",
        [trimmedLane],
      );
      const updatedIds: string[] = [];
      const serialized = serializeSessionWorkGroup(normalized);
      for (const row of rows) {
        const changed = mutateSessionMeta(row.id, (id) => {
          db.run(
            "update terminal_sessions set work_group_json = ? where id = ?",
            [serialized, id],
          );
        });
        if (changed) {
          if (normalized) {
            manuallyUngroupedSessionIds.delete(row.id);
          } else {
            manuallyUngroupedSessionIds.add(row.id);
          }
          updatedIds.push(row.id);
        }
      }
      return updatedIds;
    },

    resolveOrCreateWorkGroup(input: {
      id?: string | null;
      name?: string | null;
      icon?: string | null;
      color?: string | null;
    }): SessionWorkGroup | null {
      const rawId = typeof input.id === "string" ? input.id.trim() : "";
      const explicitValidId = rawId ? normalizeWorkGroupId(rawId) : null;
      const normalizedName = normalizeWorkGroupName(input.name) ?? "";
      const rows = readWorkGroupRows(false);
      let existingById: SessionWorkGroup | null = null;
      let existingByName: SessionWorkGroup | null = null;
      const lowerName = normalizedName.toLowerCase();
      for (const row of rows) {
        if (explicitValidId && row.group.id === explicitValidId) {
          existingById = row.group;
          break;
        }
        if (!explicitValidId && normalizedName && !existingByName && row.group.name.trim().toLowerCase() === lowerName) {
          existingByName = row.group;
        }
      }
      // Preserve an explicit valid cross-machine group id even if a different
      // local group happens to share the same name.
      const existing = existingById ?? (!explicitValidId ? existingByName : null);
      if (existing) {
        return normalizeSessionWorkGroup({
          id: existing.id,
          name: normalizedName || existing.name,
          icon: input.icon !== undefined ? input.icon : (existing.icon ?? null),
          color: input.color !== undefined ? input.color : (existing.color ?? null),
        });
      }
      const nextName = normalizedName || rawId;
      if (!nextName) return null;
      const nextId = explicitValidId ?? createSessionWorkGroupId(nextName);
      return normalizeSessionWorkGroup({
        id: nextId,
        name: nextName,
        ...(input.icon ? { icon: input.icon } : {}),
        ...(input.color ? { color: input.color } : {}),
      });
    },

    isManuallyUngrouped(sessionId: string): boolean {
      return manuallyUngroupedSessionIds.has(sessionId);
    },

    setPrFollowUpVerdict(sessionId: string, verdict: SessionPrFollowUpVerdict | null): void {
      const prev = prFollowUpVerdicts.get(sessionId) ?? null;
      if (verdict) {
        prFollowUpVerdicts.set(sessionId, verdict);
      } else {
        if (!prev) return;
        prFollowUpVerdicts.delete(sessionId);
      }
      mappedRows.delete(sessionId);
      for (const [id, entry] of mappedRows) {
        if (entry.row.chatSessionId === sessionId) {
          mappedRows.delete(id);
        }
      }
      emitChanged({ sessionId, reason: "meta-updated" });
    },

    updateWorkGroup(
      groupId: string,
      patch: { name?: string | null; icon?: string | null; color?: string | null },
    ): { updated: number; group: SessionWorkGroup | null } {
      const needle = groupId.trim();
      if (!needle) return { updated: 0, group: null };
      const rows = readWorkGroupRows(true);
      const targetId = resolveWorkGroupTargetId(rows, needle);
      let updated = 0;
      let latestGroup: SessionWorkGroup | null = null;
      for (const row of rows) {
        if (row.group.id !== targetId) continue;
        const nextCandidate: SessionWorkGroup = {
          id: row.group.id,
          name: patch.name !== undefined && patch.name !== null ? patch.name : row.group.name,
          icon: patch.icon !== undefined ? patch.icon : (row.group.icon ?? null),
          color: patch.color !== undefined ? patch.color : (row.group.color ?? null),
        };
        const normalized = normalizeSessionWorkGroup(nextCandidate);
        if (!normalized) {
          throw new Error("Invalid work group update: name must be non-empty.");
        }
        db.run(
          "update terminal_sessions set work_group_json = ? where id = ?",
          [serializeSessionWorkGroup(normalized), row.id],
        );
        latestGroup = normalized;
        updated += 1;
        emitChanged({ sessionId: row.id, reason: "meta-updated" });
      }
      return { updated, group: latestGroup };
    },

    dissolveWorkGroup(groupId: string): number {
      const needle = groupId.trim();
      if (!needle) return 0;
      const rows = readWorkGroupRows(true);
      const targetId = resolveWorkGroupTargetId(rows, needle);
      let updated = 0;
      for (const row of rows) {
        if (row.group.id !== targetId) continue;
        db.run("update terminal_sessions set work_group_json = null where id = ?", [row.id]);
        manuallyUngroupedSessionIds.add(row.id);
        updated += 1;
        emitChanged({ sessionId: row.id, reason: "meta-updated" });
      }
      return updated;
    },

    listWorkGroups(): WorkGroupSummary[] {
      const rows = readWorkGroupRows(false);
      const byId = new Map<string, WorkGroupSummary>();
      for (const row of rows) {
        const group = row.group;
        let entry = byId.get(group.id);
        if (!entry) {
          entry = { group, sessionIds: [], activeCount: 0, totalCount: 0 };
          byId.set(group.id, entry);
        } else {
          // Prefer whichever member carries icon/color metadata if another omitted it.
          entry.group = {
            id: entry.group.id,
            name: entry.group.name,
            icon: entry.group.icon ?? group.icon ?? null,
            color: entry.group.color ?? group.color ?? null,
          };
        }
        entry.sessionIds.push(row.id);
        entry.totalCount += 1;
        if (!row.settledAt) entry.activeCount += 1;
      }
      return [...byId.values()].sort((a, b) => a.group.name.localeCompare(b.group.name));
    },

    /** Store one host-timestamped, fixed-value activity report for this session. */
    setSessionActivity(sessionId: string, value: unknown): boolean {
      return writeSessionActivity(sessionId, value);
    },

    /**
     * Persist one successful Jev answer only while its source turn is still current.
     * No row-status check: a chat row stays `running` between turns, so the
     * caller reads busy-ness from the chat; the turn marker and
     * `last_output_at` catch a turn that started meanwhile.
     */
    setSettleNudgeVerdict(args: {
      sessionId: string;
      turnId: string;
      doneProbability: number;
      expectedTurnMarker: string | null;
      expectedLastActivityAt: string | null;
    }): boolean {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      const turnId = typeof args.turnId === "string" ? args.turnId.trim().slice(0, 512) : "";
      const doneProbability = Number(args.doneProbability);
      if (
        !sessionId
        || !turnId
        || !Number.isFinite(doneProbability)
        || doneProbability < 0
        || doneProbability > 1
      ) return false;
      const expectedTurnMarker = normalizeOptionalText(args.expectedTurnMarker, 512);
      const expectedLastActivityAt = normalizeIsoTimestamp(args.expectedLastActivityAt);
      const changed = db.runChanged(
        `update terminal_sessions
            set settle_nudge_turn_id = ?,
                settle_nudge_done_probability = ?,
                settle_nudge_dismissed_turn_id = null
          where id = ?
            and settle_nudge_turn_id is ?
            and last_output_at is ?
            and archived_at is null
            and settled_at is null
            and settle_override is null
            and attention_requested_at is null
            and last_turn_failed_at is null
            and (snoozed_until is null or snoozed_until <= ?)`,
        [turnId, doneProbability, sessionId, expectedTurnMarker, expectedLastActivityAt, new Date().toISOString()],
      );
      if (changed > 0) emitChanged({ sessionId, reason: "meta-updated" });
      return changed > 0;
    },

    getStatusNoteUpdatedAt(sessionId: string): string | null {
      return statusNoteUpdatedAtById.get(sessionId.trim()) ?? null;
    },

    /**
     * A pending approval / input request is the loudest hand-raise there is:
     * it un-settles (including any override) and it wakes a snoozed row early,
     * before its timer.
     */
    requestAttention(
      sessionId: string,
      message: string | null,
      source: SessionAttentionSource = "agent_explicit",
    ): boolean {
      return mutateSessionMeta(sessionId, (id) => {
        writeSettleLifecycle({
          intent: { kind: "clearOnActivity", cause: "attention_requested" },
          extraSet: {
            attention_requested_at: new Date().toISOString(),
            attention_message: normalizeOptionalText(message, 500),
            attention_source: source,
          },
          sessionIds: [id],
        });
        wakeSnoozedRow(id, "needs_you");
      });
    },

    /**
     * Clears the attention marker. `expectedSource` fences the owner; the
     * optional timestamp fence preserves a same-source request newer than the
     * event asking for the clear.
     */
    clearAttentionRequest(
      sessionId: string,
      expectedSource?: SessionAttentionSource,
      notNewerThan?: string,
    ): boolean {
      return mutateSessionMeta(sessionId, (id) => {
        const timestampFence = notNewerThan ? normalizeIsoTimestamp(notNewerThan) : null;
        // A timestamp fence is meaningful only with an ownership fence. Do not
        // let an invalid or unowned conditional clear degrade to an unguarded
        // delete.
        if (notNewerThan && (!expectedSource || !timestampFence)) return;
        if (expectedSource) {
          db.run(
            timestampFence
              ? "update terminal_sessions set attention_requested_at = null, attention_message = null, attention_source = null where id = ? and attention_source = ? and attention_requested_at <= ?"
              : "update terminal_sessions set attention_requested_at = null, attention_message = null, attention_source = null where id = ? and attention_source = ?",
            timestampFence ? [id, expectedSource, timestampFence] : [id, expectedSource],
          );
          return;
        }
        db.run(
          "update terminal_sessions set attention_requested_at = null, attention_message = null, attention_source = null where id = ?",
          [id],
        );
      });
    },

    markLastTurnFailed(sessionId: string, at?: string): boolean {
      const failedAt = normalizeIsoTimestamp(at) ?? new Date().toISOString();
      return mutateSessionMeta(sessionId, (id) => {
        // A turn failure also un-settles: the declared outcome is now in doubt
        // and the row must surface red, not hide in the quiet tier. This keeps
        // settled/failed mutually exclusive at write time, so every surface's
        // precedence order agrees by construction.
        writeSettleLifecycle({
          intent: { kind: "clearOnActivity", cause: "turn_failed" },
          extraSet: { last_turn_failed_at: failedAt },
          sessionIds: [id],
        });
        // Early wake, but ONLY for an error newer than the snooze. Snoozing on
        // top of an existing failure must stay snoozed.
        wakeSnoozedRow(id, "error", { errorAt: failedAt });
      });
    },

    /**
     * A later turn supersedes an earlier failure; never touches
     * settle/attention. Its `done` event is also the "running turn completed"
     * early-wake trigger, so a snoozed row comes back as soon as its work is
     * done.
     *
     * `wakeSnoozed: false` is for the other caller — a turn START. Starting
     * work is not the completion a snoozed row is waiting for, and the
     * `turn_complete` copy would be a lie. That path exists because the
     * documented contract is "cleared when the next turn starts", and a turn
     * can be started by a scheduled wake, an auto-resume, a peer message, or
     * restart recovery — not only by the user typing.
     */
    clearLastTurnFailed(sessionId: string, options: { wakeSnoozed?: boolean } = {}): boolean {
      return mutateSessionMeta(sessionId, (id) => {
        db.run("update terminal_sessions set last_turn_failed_at = null where id = ?", [id]);
        if (options.wakeSnoozed !== false) wakeSnoozedRow(id, "turn_complete");
      });
    },

    /** Clear the activity at a real turn boundary, not on PTY keystrokes. */
    clearSessionActivity(sessionId: string): boolean {
      return writeSessionActivity(sessionId, null);
    },

    /**
     * Store what ADE's tool-call detector sees for a live chat turn. The
     * detector is the primary source; an agent report from this turn survives
     * only while it still covers the detected activity (see
     * `nextDetectedActivityReport`).
     */
    setDetectedSessionActivity(
      sessionId: string,
      value: SessionActivityValue,
      turnStartedAt: string | null,
      options: { onlyIfEmpty?: boolean; contextTokens?: number; failDetail?: string } = {},
    ): boolean {
      return writeSessionActivityRow(sessionId, (current, nowIso) => (
        options.onlyIfEmpty && current
          ? undefined
          : (() => {
              const details = {
                ...(options.contextTokens !== undefined ? { contextTokens: options.contextTokens } : {}),
                ...(options.failDetail ? { failDetail: options.failDetail } : {}),
              };
              const next = nextDetectedActivityReport(current, value, { turnStartedAt, nowIso });
              if (next) return { ...next, ...details };
              // Same activity, newer details (a token count for "compacting", a
              // reason for "compaction_failed"): keep the report, update them.
              const changed = current?.value === value && Object.entries(details)
                .some(([key, detail]) => (current as Record<string, unknown>)[key] !== detail);
              return changed && current ? { ...current, ...details } : undefined;
            })()
      ));
    },

    /**
     * Any turn start takes a settled chat out of settled: a scheduled wake, a
     * cron, a background job reporting back, a subagent result, a restart
     * resume. Settle is a classification of a chat at rest, so a chat that is
     * working again is not settled.
     *
     * Unlike `clearTurnStartMarkers` this touches only the settle tuple: a
     * wake must not take down a question the agent raised for the person. A
     * row that is not settled (including one pinned keep-active) is left
     * alone, so the common case writes nothing.
     */
    clearSettleOnTurnStart(sessionId: string): boolean {
      const trimmed = sessionId.trim();
      if (!trimmed) return false;
      const row = db.get<{ settledAt: string | null; settleOverride: string | null }>(
        "select settled_at as settledAt, settle_override as settleOverride from terminal_sessions where id = ? limit 1",
        [trimmed],
      );
      if (!row) return false;
      if (!isSettleTupleSettled(row)) {
        // A settle still in its window has not written yet: abort it, and
        // write nothing, so a keep-active pin survives.
        settleLifecycle.settling.abort(trimmed, "turn_start");
        return false;
      }
      return mutateSessionMeta(trimmed, (id) => {
        writeSettleLifecycle({ intent: turnStartSettleClear(), sessionIds: [id] });
      });
    },

    clearTurnStartMarkers(sessionId: string): boolean {
      const changed = mutateSessionMeta(sessionId, (id) => {
        writeSettleLifecycle({
          intent: turnStartSettleClear(),
          extraSet: {
            last_turn_failed_at: null,
            attention_requested_at: null,
            attention_message: null,
            attention_source: null,
          },
          sessionIds: [id],
        });
      });
      return changed;
    },

    deleteSession,

    async readTranscriptTail(
      transcriptPath: string,
      maxBytes: number,
      options?: { raw?: boolean; alignToLineBoundary?: boolean }
    ): Promise<string> {
      if (!transcriptPath) return "";
      // A chat row names its legacy `<id>.chat.jsonl`; the dedicated transcript
      // holds every event (the legacy copy stopped at 8 MB and is no longer written).
      const sourcePath = resolveChatTranscriptReadPath(transcriptPath);
      const readablePath = fs.existsSync(sourcePath)
        ? sourcePath
        : fs.existsSync(`${sourcePath}.gz`)
          ? `${sourcePath}.gz`
          : sourcePath;
      if (readablePath.endsWith(".gz")) {
        try {
          const full = readHistoryFileSync(readablePath);
          const start = Math.max(0, full.length - maxBytes);
          let slice = full.subarray(start);
          if (options?.alignToLineBoundary === true && start > 0 && slice.length > 0) {
            const nextNewline = slice.indexOf(0x0a);
            if (nextNewline >= 0 && nextNewline + 1 < slice.length) {
              slice = slice.subarray(nextNewline + 1);
            }
          }
          const text = slice.toString("utf8");
          return options?.raw ? text : stripAnsi(text);
        } catch {
          return "";
        }
      }
      let fh: fs.promises.FileHandle | null = null;
      try {
        fh = await fs.promises.open(readablePath, "r");
        const stat = await fh.stat();
        const size = stat.size;
        const start = Math.max(0, size - maxBytes);
        const out = Buffer.alloc(size - start);
        await fh.read(out, 0, out.length, start);
        const alignToLineBoundary = options?.alignToLineBoundary === true;
        let slice = out;
        if (alignToLineBoundary && start > 0 && out.length > 0) {
          const nextNewline = out.indexOf(0x0a);
          if (nextNewline >= 0 && nextNewline + 1 < out.length) {
            slice = out.subarray(nextNewline + 1);
          }
        }
        const text = slice.toString("utf8");
        return options?.raw ? text : stripAnsi(text);
      } catch {
        return "";
      } finally {
        await fh?.close().catch(() => {});
      }
    }
  };
}
