import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  buildTrackedCliResumeCommand,
  buildTrackedCliResumeLaunchCommand,
  harnessPresetLaunchEnv,
  isRouteHomeId,
  type TrackedCliPresetLaunch,
  withCodexNoAltScreen,
  type TrackedCliUserMcp,
} from "../../../shared/cliLaunch";
import type {
  AgentChatDroidPermissionMode,
  AgentChatSessionSummary,
  AgentChatImportExternalSessionArgs,
  AgentChatImportExternalSessionResult,
  ExternalSessionCapabilities,
  ExternalSessionDetail,
  ExternalSessionDetailArgs,
  ExternalSessionHome,
  ExternalSessionImportArgs,
  ExternalSessionHistoryLoss,
  ExternalSessionImportResult,
  ExternalSessionListArgs,
  ExternalSessionProvider,
  ExternalSessionSummary,
  PtyCreateArgs,
  PtyCreateResult,
  TerminalResumeMetadata,
  TerminalSessionSummary,
  TerminalToolType,
} from "../../../shared/types";
import { execFileOffThread, offThreadSpawnEnabled } from "../shared/offThreadSpawn";
import { markFeatureFound } from "../onboarding/featureFound";
import { transplantClaudeSession } from "./claudeSessionTransplant";
import { liveClaudeSessionIds } from "./claudeLiveSessions";
import { claudeConfigDir } from "./discoverClaude";
import { codexHomeDir } from "./discoverCodex";
import { EXTERNAL_SESSION_DISCOVERERS } from "./discoverers";
import { discoverRecoverableSessions } from "./discoverRecovery";
import { parseClaudeChildSessionId, validateExternalSessionId, validateRecoverySessionId } from "./sessionIds";
import { loadExternalSessionDetail } from "./externalSessionDetail";
import { fillMissingPromptCounts } from "./promptCounts";
import { createSessionHomeResolver, type SessionHomeLane, type SessionHomeResolver } from "./sessionHome";
import {
  comparableShellOutput,
  SHELL_CLOCK_SLACK_MS,
  SHELL_OUTPUT_MAX_BYTES,
  shellSessionEvidence,
  type ShellSessionEvidence,
} from "./shellAgentSessions";
import { importRejectionReason } from "../../../shared/externalSessionPolicy";
import { clampCliNativePermissionModes, clampGenericPermissionMode, type PermissionLevel } from "../../../shared/permissionLadder";
import { PROVIDER_INSTANCE_ENV_KEY } from "../../../shared/types/providerInstances";
import {
  EXTERNAL_SESSION_PROVIDER_CAPABILITIES,
  EXTERNAL_SESSION_PROVIDERS,
  EXTERNAL_SESSION_PROVIDERS_WITH_MANAGED_STORE,
  EXTERNAL_SESSION_RECOVERY_PROVIDERS,
  type ExternalSessionRecovery,
} from "../../../shared/types/externalSessions";
import { BRAND } from "../../../shared/brand";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isChatToolType } from "../../../shared/sessionSpawnNesting";
import { resolveCodexComputerUseMcpConfig } from "../../utils/codexComputerUse";
import { resolveTrackedCliUserMcp } from "../mcp/trackedCliUserMcp";
import { CLAUDE_SESSION_POINTER_MAX_LIMIT } from "../sessions/sessionService";
import { moveProviderThread } from "../chat/providerThreadMove";
import { cloudCliNeedsOriginalRoute, routeConfigHomeId } from "../chat/harnessPresetLaunch";
import {
  admitNewCliConnection, assertLegacyRouteHome, prepareTrackedCliPreset, requiresCliKey,
  trackedCliResumeSelection, trackedCliSelection, type CliConnectionAdmission,
} from "../chat/trackedCliSelection";
import { openCodeConsoleModelSource } from "../../../shared/apiConnections";
import { decodeConnectionRoute, isConnectionRoute } from "../../../shared/connectionRoute";
import { listApiCredentials } from "../ai/apiKeyStore";
import { credentialStoreProviderForHarness } from "../../../shared/harnessCredentialProviders";
import { isRoutePresetId } from "../../../shared/harnessRoutes";
import { getMachineProviderInstanceStore, resolveProviderInstanceForLaunch } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { createImportedSessionStore, type ImportedSessionStore } from "./importedSessionStore";
import {
  createBatchYielder,
  commandArrayToLine,
  cwdIsInScope,
  directShellLaunchForCommandLine,
  isAdeContinuityPrompt,
  isAdeProbeSession,
  MAX_EXTERNAL_SESSION_LIMIT,
  normalizeExternalSessionLimit,
  pathContains,
  realishPath,
  sortDiscoveryRecords,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionDiscoveryStats,
} from "./discoveryUtils";
import { ADE_HARNESS_HOME_ENV_KEY, isAdeHarnessHomeProvider, isAdeLaunchConfigHome } from "./adeConfigHomes";
import { pathsEqual } from "../shared/pathCompare";
import { resolveCliSpawnInvocation } from "../shared/processExecution";
import { resolveDroidExecutable } from "../ai/droidExecutable";
import { providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import {
  liveChatProviderRefsFromPersistedState,
  type ImportedChatSessionRef,
} from "./liveChatProviderRefs";
import {
  handleInspectionUnavailableMessage,
  handleIsOwnedByTrackedPty,
  handlesForSession,
  inspectLiveProviderSessions,
  type LiveProviderSessionIndex,
  type RunCommand,
} from "./providerSessionHandles";

import type { ImportedMessageRepair, repairImportedMessages } from "../chat/repairImportedMessages";

export interface ExternalChatImporter {
  repairRecoveredMessages?(request: ImportedMessageRepair): ReturnType<typeof repairImportedMessages>;
  /**
   * Any importer provider. A continue keeps the provider session; a fork is
   * a native fork (same family) or a full-transcript replay into `model`.
   * `instanceId`/`configHome` name the account the source transcript lives on
   * and the account the new chat should run on.
   */
  importExternalChatSession(
    args: AgentChatImportExternalSessionArgs,
  ): Promise<AgentChatImportExternalSessionResult>;
  /** Imports a session DAEX itself ran. Absent where recovery is not offered. */
  recoverExternalChatSession?(
    args: AgentChatImportExternalSessionArgs,
    source: ExternalChatRecoverySource,
  ): Promise<AgentChatImportExternalSessionResult & { historyPartial: ExternalSessionHistoryLoss | null }>;
  getSessionSummary?(sessionId: string, options?: { readOnly?: boolean }): Promise<AgentChatSessionSummary | null>;
  /** The provider sessions Recently deleted holds, `removed` ones the person took off that list. */
  listDeletedChatSessionRefs?(): DeletedChatSessionRef[];
}

export type DeletedChatSessionRef = { provider: string; externalId: string; deletedChatId: string; removed: boolean };

/** How a recovery import reads its source. Built by this service only, never from a caller's arguments. */
export type ExternalChatRecoverySource = {
  /** The session as discovery found it. Its log is read, whole, for the chat's history. */
  record: ExternalSessionDiscoveryRecord;
  /**
   * Give that history to a new conversation: the way back for a subagent,
   * whose provider session does not run again on its own, and for any copy the
   * provider cannot make without a change to the original. False brings back
   * the provider's session, or its own copy.
   */
  replay: boolean;
  /** The DAEX chat to link the new chat to. */
  parentChatSessionId: string | null;
};

export type { ImportedChatSessionRef } from "./liveChatProviderRefs";

type ChatImportedRefsProvider = () =>
  | ImportedChatSessionRef[]
  | Promise<ImportedChatSessionRef[]>;

type LoggerLike = {
  warn: (message: string, fields?: Record<string, unknown>) => void;
  info?: (message: string, fields?: Record<string, unknown>) => void;
};

type LaneServiceLike = {
  /** Live lanes, for naming each session's home lane. */
  list?: (args?: { includeArchived?: boolean; includeStatus?: boolean }) => Promise<SessionHomeLane[]> | SessionHomeLane[];
  getLaneWorktreePath?: (laneId: string) => string;
  getLaneBaseAndBranch?: (laneId: string) => { worktreePath?: string | null };
};

type SessionServiceLike = {
  list: (args: { limit: number | null }) => TerminalSessionSummary[];
  get?: (sessionId: string) => TerminalSessionSummary | null;
  listClaudeSessionPointers?: (args?: { laneId?: string; limit?: number }) => Array<{
    sessionId: string;
    chatSessionId?: string | null;
  }>;
};

type PtyServiceLike = {
  create: (args: PtyCreateArgs, internal?: { connectionAdmission?: CliConnectionAdmission; restoringCli?: boolean }) => Promise<PtyCreateResult>;
  listLiveTrackedCliPids?: () => number[];
  readTranscriptTail?: (args: { sessionId: string; maxBytes: number; raw?: boolean }) => Promise<string>;
};

type ExternalSessionsServiceArgs = {
  projectRoot: string;
  laneService: LaneServiceLike;
  sessionService: SessionServiceLike;
  ptyService: PtyServiceLike;
  logger: LoggerLike;
  chatImporter?: ExternalChatImporter | null;
  chatImportedRefsProvider?: ChatImportedRefsProvider | null;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Overrides the installed-droid `--fork` probe (tests / callers that already know). */
  droidForkSupported?: boolean;
  /** Overrides the machine-local durable import log (tests). */
  importedSessionStore?: ImportedSessionStore;
  /** Directory of persisted ADE chat JSON (`*.json`). Live chats only. */
  chatSessionsDir?: string;
  /** Test seam for process/handle inspection. */
  inspectLiveSessions?: (args: {
    extraPids?: readonly number[];
  }) => LiveProviderSessionIndex | Promise<LiveProviderSessionIndex>;
  runHandleCommand?: RunCommand;
  /**
   * One call per import attempt that passed argument checks, after it ran or
   * failed. The host turns it into a content-free analytics event; nothing
   * here may carry an id, path, or title.
   */
  onImportOutcome?: (outcome: ExternalSessionImportOutcome) => void;
};

export type ExternalSessionImportOutcome = {
  provider: ExternalSessionProvider;
  target: ExternalSessionImportArgs["target"];
  mode: ExternalSessionImportArgs["mode"];
  outcome: "completed" | "failed";
};

/** What the runtime adds to an agent's import; a caller's own value never gets here. */
type LaneScopedExternalSessionImportArgs = ExternalSessionImportArgs & {
  enforceLaneScopeCwd?: string | null;
  /** The agent's own access: what it imports runs with no more. */
  permissionCeiling?: PermissionLevel | null;
};

const PROVIDERS: ExternalSessionProvider[] = [...EXTERNAL_SESSION_PROVIDERS];
const PROJECT_SCOPE_DISCOVERY_LIMIT = 200;
/** Originals re-listed per call after their ADE copy absorbed them (see `list`). */
const MAX_RESCUED_COPY_ORIGINALS = 25;

type ImportedSessionRef = NonNullable<ExternalSessionSummary["importedSessionRef"]>;

/** A recovery that DAEX refuses is an answer the caller can act on, not a fault to report. */
function recoveryRefusal(message: string): AdeExpectedError {
  return new AdeExpectedError(message, "user");
}

function providerSet(raw: ExternalSessionProvider[] | undefined): ExternalSessionProvider[] {
  if (!Array.isArray(raw) || raw.length === 0) return PROVIDERS;
  const allowed = new Set(PROVIDERS);
  return Array.from(new Set(raw.filter((provider): provider is ExternalSessionProvider => allowed.has(provider))));
}

function safeDirectoryExists(filePath: string, cache?: Map<string, boolean>): boolean {
  const cacheKey = path.resolve(filePath);
  const cached = cache?.get(cacheKey);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    exists = fs.statSync(filePath).isDirectory();
  } catch {
    exists = false;
  }
  cache?.set(cacheKey, exists);
  return exists;
}

function deriveProjectScopeRoots(projectRoot: string): string[] {
  const roots = new Set<string>();
  const raw = path.resolve(projectRoot);
  const resolved = realishPath(projectRoot);
  roots.add(raw);
  roots.add(resolved);
  const marker = `${path.sep}.ade${path.sep}worktrees${path.sep}`;
  for (const root of [raw, resolved]) {
    const markerIdx = root.indexOf(marker);
    if (markerIdx >= 0) {
      roots.add(root.slice(0, markerIdx));
    }
  }
  return Array.from(roots);
}

function resolveLaneCwd(laneService: LaneServiceLike, laneId: string): string {
  const clean = laneId.trim();
  if (!clean) throw new Error("laneId is required.");
  const direct = laneService.getLaneWorktreePath?.(clean);
  const worktreePath = direct ?? laneService.getLaneBaseAndBranch?.(clean)?.worktreePath ?? null;
  if (!worktreePath?.trim()) throw new Error(`Lane '${clean}' has no worktree configured.`);
  return realishPath(worktreePath);
}

/**
 * Whether a session's recorded cwd names the same folder as the requested lane.
 *
 * Compared with `pathsEqual`, not `===`: `fs.realpathSync` does not canonicalize
 * case on Windows — it hands `C:\...\ADE` and `c:\...\ade` straight back
 * unchanged — and PowerShell keeps whatever casing the user typed after `cd`, so
 * a CLI run in the lane folder routinely records a different spelling than the
 * one ADE stores. An `===` here reads that as "different folder" and drops the
 * "belongs to this lane" badge on a session that plainly does belong.
 */
function cwdMatches(cwd: string | null, requestedCwd: string | null): boolean | null {
  if (!requestedCwd) return null;
  if (!cwd) return null;
  return pathsEqual(realishPath(cwd), realishPath(requestedCwd));
}

function refRank(ref: ImportedSessionRef | null): number {
  if (ref?.kind === "chat") return 2;
  if (ref?.kind === "cli") return 1;
  return 0;
}

function putImportedRef(
  refs: Map<string, ImportedSessionRef | null>,
  key: string | null | undefined,
  ref: ImportedSessionRef | null,
): void {
  const cleanKey = key?.trim();
  if (!cleanKey) return;
  if (!refs.has(cleanKey) || refRank(ref) > refRank(refs.get(cleanKey) ?? null)) {
    refs.set(cleanKey, ref);
  }
}

type ImportedRefIndex = {
  refs: Map<string, ImportedSessionRef | null>;
};

async function importedSessionRefs(
  sessionService: SessionServiceLike,
  chatImportedRefsProvider: ChatImportedRefsProvider | null | undefined,
  importedStore: ImportedSessionStore,
  logger: LoggerLike,
  chatSessionsDir?: string | null,
  /**
   * A recovery must not make a second chat of any session a chat still holds:
   * an archived chat and a copy count as holders too.
   */
  forRecovery = false,
): Promise<ImportedRefIndex> {
  const refs = new Map<string, ImportedSessionRef | null>();
  const liveAdeSessionIds = new Set<string>();
  for (const session of sessionService.list({ limit: null })) {
    if (session.archivedAt && !forRecovery) continue;
    liveAdeSessionIds.add(session.id);
    const metadata = session.resumeMetadata as (TerminalResumeMetadata & {
      importedFrom?: { provider?: ExternalSessionProvider; targetId?: string | null; mode?: "resume" | "fork" };
    }) | null | undefined;
    const ref: ImportedSessionRef = {
      kind: isChatToolType(session.toolType) ? "chat" : "cli",
      sessionId: session.id,
    };
    if (metadata?.provider && metadata.targetId) {
      putImportedRef(refs, `${metadata.provider}:${metadata.targetId}`, ref);
    }
    if (metadata?.importedFrom?.provider && metadata.importedFrom.targetId) {
      // A copy leaves the original untouched: list it again, with the
      // "imported before" hint, instead of hiding it behind the copy.
      putImportedRef(
        refs,
        `${metadata.importedFrom.provider}:${metadata.importedFrom.targetId}`,
        metadata.importedFrom.mode === "fork" && !forRecovery ? null : ref,
      );
    }
    if (isChatToolType(session.toolType) && chatSessionsDir) {
      for (const chatRef of await liveChatProviderRefsFromPersistedState(chatSessionsDir, session.id, { includeCopied: forRecovery })) {
        putImportedRef(refs, `${chatRef.provider}:${chatRef.externalId}`, {
          kind: "chat",
          sessionId: session.id,
        });
      }
    }
  }
  // The durable log is the only source that survives deleting the ADE session,
  // and the only one that knows the provider id a fork import created.
  for (const record of importedStore.list()) {
    const ref: ImportedSessionRef | null = liveAdeSessionIds.has(record.adeSessionId)
      ? { kind: record.kind, sessionId: record.adeSessionId }
      : null;
    putImportedRef(refs, `${record.provider}:${record.externalId}`, record.mode === "fork" && !forRecovery ? null : ref);
    if (record.targetId) {
      putImportedRef(refs, `${record.provider}:${record.targetId}`, ref);
    }
  }
  // Claude pointers are one of the imported-marking sources; ask for all of them
  // rather than a page, at exactly the ceiling `sessionService` enforces.
  for (const pointer of sessionService.listClaudeSessionPointers?.({ limit: CLAUDE_SESSION_POINTER_MAX_LIMIT }) ?? []) {
    const sessionId = pointer.sessionId?.trim();
    if (!sessionId) continue;
    const chatSessionId = pointer.chatSessionId?.trim();
    // A pointer outlives the chat it names (deleting a chat keeps it), so it
    // only opens a chat that still exists; otherwise the session lists again
    // as "imported before" instead of staying hidden for good.
    putImportedRef(
      refs,
      `claude:${sessionId}`,
      chatSessionId && liveAdeSessionIds.has(chatSessionId) ? { kind: "chat", sessionId: chatSessionId } : null,
    );
  }
  if (chatImportedRefsProvider) {
    try {
      for (const chatRef of await chatImportedRefsProvider()) {
        const provider = chatRef.provider.trim();
        const externalId = chatRef.externalId.trim();
        const chatSessionId = chatRef.chatSessionId.trim();
        if (!provider || !externalId || !chatSessionId) continue;
        putImportedRef(refs, `${provider}:${externalId}`, { kind: "chat", sessionId: chatSessionId });
      }
    } catch (error) {
      logger.warn("external_sessions.chat_import_refs_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { refs };
}

/**
 * The strongest ref among the ids this row stands for. Discovery collapses
 * continuation chains and fork parents, so the id a session was imported under
 * is often no longer the id it is listed under.
 */
function resolveImportedRef(
  index: ImportedRefIndex,
  record: Pick<ExternalSessionDiscoveryRecord, "id" | "provider" | "lineageIds">,
): { imported: boolean; ref: ImportedSessionRef | null } {
  let imported = false;
  let ref: ImportedSessionRef | null = null;
  for (const id of [record.id, ...(record.lineageIds ?? [])]) {
    const key = `${record.provider}:${id}`;
    if (!index.refs.has(key)) continue;
    imported = true;
    const candidate = index.refs.get(key) ?? null;
    if (refRank(candidate) > refRank(ref)) ref = candidate;
  }
  return { imported, ref };
}

function isSessionLiveNow(
  session: Pick<ExternalSessionDiscoveryRecord, "id" | "provider" | "sourceMtimeMs">,
  liveHandles: LiveProviderSessionIndex,
  liveClaudeIds: Set<string> | null,
  availability: LiveProviderSessionIndex["availability"],
): boolean {
  if (session.provider === "claude" && liveClaudeIds?.has(session.id)) return true;
  if (handlesForSession(liveHandles, session.provider, session.id).length > 0) return true;
  if (availability.available) return false;
  const activeCutoffMs = Date.now() - 2 * 60_000;
  return typeof session.sourceMtimeMs === "number" && session.sourceMtimeMs >= activeCutoffMs;
}

function toolTypeForProvider(provider: ExternalSessionProvider): TerminalToolType {
  if (provider === "cursor") return "cursor-cli";
  return provider;
}


function targetKindForProvider(provider: ExternalSessionProvider): TerminalResumeMetadata["targetKind"] {
  return provider === "codex" ? "thread" : "session";
}

/**
 * The launch settings an import runs with, resolved once from the user's request
 * and whatever discovery recovered from the session. Passed around whole: every
 * consumer — the resume command, each fork command, the stored metadata — needs
 * the same set, and the codex-only `codexComputerUse` is added at the one call
 * site that can await it.
 */
type LaunchOverrides = {
  model: string | null;
  reasoningEffort: string | null;
  fastMode: boolean | null;
  permissionMode: TerminalResumeMetadata["launch"]["permissionMode"];
  codexApprovalPolicy: TerminalResumeMetadata["launch"]["codexApprovalPolicy"];
  codexSandbox: TerminalResumeMetadata["launch"]["codexSandbox"];
  codexConfigSource: TerminalResumeMetadata["launch"]["codexConfigSource"];
  droidPermissionCeiling?: AgentChatDroidPermissionMode | null;
  /** The user's own MCP servers for this launch; never stored in the metadata. */
  userMcp?: TrackedCliUserMcp | null;
};

function metadataForImport(args: {
  provider: ExternalSessionProvider;
  targetId: string | null;
  originalTargetId: string;
  mode: "resume" | "fork";
  overrides: LaunchOverrides;
  /**
   * The account/preset/API-key home the source transcript lives in, when it is
   * not the provider's default home. Recording it lets a later resume of the
   * imported terminal land in the same home instead of a fresh default one.
   */
  launchIdentity?: ExternalSessionConfigHome | null;
}): TerminalResumeMetadata {
  const overrides = args.overrides;
  const instanceId = args.launchIdentity?.instanceId?.trim() || null;
  const presetId = args.launchIdentity?.presetId?.trim() || null;
  const credentialId = presetId ? null : args.launchIdentity?.credentialId?.trim() || null;
  // A route home ADE could not name again: keep the home itself, so a later
  // resume of this terminal runs there and not in the default store.
  const routeHomeId = !instanceId && !presetId && !credentialId && isRouteHomeId(args.launchIdentity?.routeHomeId)
    ? args.launchIdentity.routeHomeId
    : null;
  const launch = {
    ...(overrides.model ? { model: overrides.model } : {}),
    ...(overrides.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
    ...(typeof overrides.fastMode === "boolean" ? { fastMode: overrides.fastMode } : {}),
    ...(overrides.permissionMode ? { permissionMode: overrides.permissionMode } : {}),
    ...(overrides.codexApprovalPolicy ? { codexApprovalPolicy: overrides.codexApprovalPolicy } : {}),
    ...(overrides.codexSandbox ? { codexSandbox: overrides.codexSandbox } : {}),
    ...(overrides.codexConfigSource ? { codexConfigSource: overrides.codexConfigSource } : {}),
    ...(overrides.droidPermissionCeiling ? { droidPermissionCeiling: overrides.droidPermissionCeiling } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(presetId ? { presetId } : {}),
    ...(credentialId ? { credentialId } : {}),
    ...(routeHomeId ? { routeHomeId } : {}),
  };
  return {
    provider: args.provider,
    targetKind: targetKindForProvider(args.provider),
    targetId: args.targetId,
    launch,
    // Writers set both the launch config and this mirror.
    ...(instanceId ? { instanceId } : {}),
    ...(presetId ? { presetId } : {}),
    ...(credentialId ? { credentialId } : {}),
    importedFrom: {
      provider: args.provider,
      targetId: args.originalTargetId,
      mode: args.mode,
      importedAt: new Date().toISOString(),
    },
  } as TerminalResumeMetadata;
}

/** Display names for providers whose copy is refused; any other provider shows its id. */
const COPY_REFUSAL_LABELS: Partial<Record<ExternalSessionProvider, string>> = {
  kimi: "Kimi",
  copilot: "Copilot",
  muse: "Muse",
  antigravity: "Antigravity",
};

async function forkCommandFor(args: {
  provider: ExternalSessionProvider;
  metadata: TerminalResumeMetadata;
  targetId: string;
  overrides: LaunchOverrides;
  transplantedClaude: boolean;
}): Promise<string> {
  const forkMetadata = { ...args.metadata, targetId: args.targetId };

  if (args.provider === "claude") {
    const command = buildTrackedCliResumeCommand(forkMetadata, args.overrides);
    return args.transplantedClaude ? command : `${command} --fork-session`;
  }

  if (args.provider === "codex") {
    return withCodexNoAltScreen(buildTrackedCliResumeLaunchCommand(forkMetadata, {
      ...args.overrides,
      codexComputerUse: await resolveCodexComputerUseMcpConfig(),
    }, { platform: "linux", fork: true }).startupCommand);
  }

  // Droid and Pi copy with `--fork` in place of their resume flag, so the copy
  // starts with the same mode, model and effort as a resume.
  if (args.provider === "droid" || args.provider === "pi") {
    return buildTrackedCliResumeLaunchCommand(forkMetadata, args.overrides, { platform: "linux", fork: true }).startupCommand;
  }

  if (args.provider === "opencode") {
    return `${buildTrackedCliResumeCommand(forkMetadata, args.overrides)} --fork`;
  }

  // Qwen and Grok both copy with `--fork-session` on top of their resume
  // selector (`qwen --resume <id>`, `grok -r <id>`); the copy gets a new id
  // and stays in the source folder.
  if (args.provider === "qwen") {
    return `${buildTrackedCliResumeCommand(forkMetadata, args.overrides)} --fork-session`;
  }

  if (args.provider === "grok") {
    // The resume launch carries Grok's supervision env; a copy must run under
    // the same posture, so it rides in front of the line as `NAME=value`.
    const launch = buildTrackedCliResumeLaunchCommand(forkMetadata, args.overrides, { platform: "linux" });
    const envPrefix = Object.entries(launch.env ?? {}).map(([key, value]) => commandArrayToLine([`${key}=${value}`]));
    return [...envPrefix, `${launch.startupCommand} --fork-session`].join(" ");
  }

  if (args.provider === "cursor") throw new Error("Cursor sessions cannot be forked.");
  throw new Error(`${COPY_REFUSAL_LABELS[args.provider] ?? args.provider} sessions cannot be copied.`);
}

export function createExternalSessionsService(args: ExternalSessionsServiceArgs) {
  const importedStore = args.importedSessionStore ?? createImportedSessionStore({
    ...(args.homeDir ? { homeDir: args.homeDir } : {}),
    ...(args.env ? { env: args.env } : {}),
    logger: args.logger,
  });
  // Factory's docs describe `droid --fork`, but installed CLIs predating it only
  // expose `--resume`; offering fork against such a binary launches a failing command.
  let droidForkProbe: boolean | null = typeof args.droidForkSupported === "boolean" ? args.droidForkSupported : null;
  // `null` means the probe did not answer — see the no-output branch below.
  let droidForkProbePromise: Promise<boolean | null> | null = null;
  const startDroidForkProbe = (): Promise<boolean | null> => {
    if (droidForkProbe !== null) return Promise.resolve(droidForkProbe);
    if (droidForkProbePromise) return droidForkProbePromise;
    droidForkProbePromise = new Promise((resolve) => {
      const env = args.env ?? process.env;
      // ADE's pinned Droid (a native `droid[.exe]`), the one a forked chat
      // would run; never a `droid` from the PATH. Not downloaded yet means
      // the answer is unknown, and the next caller probes again.
      const droid = resolveDroidExecutable({ env });
      if (droid.source === "fallback-command") {
        droidForkProbePromise = null;
        resolve(null);
        return;
      }
      const invocation = resolveCliSpawnInvocation(
        droid.path,
        ["--help"],
        { ...env, ...providerSelfUpdateEnv("droid") },
      );
      const onProbe = (error: unknown, stdout: string | null | undefined, stderr: string | null | undefined) => {
        const help = `${stdout ?? ""}\n${stderr ?? ""}`;
        // A probe that printed nothing did not answer the question — the binary
        // failed to launch, or was killed by the timeout. Caching `false` for
        // that is what permanently disabled fork import on a perfectly good
        // droid: the negative sticks for the lifetime of the service and every
        // later import reports "does not support forking". Leave the answer
        // unknown instead, and let the next caller re-probe.
        if (!help.trim()) {
          args.logger?.warn?.("external_sessions.droid_fork_probe_failed", {
            command: invocation.command,
            error: error instanceof Error ? error.message : error ? String(error) : "no output",
          });
          droidForkProbePromise = null;
          resolve(null);
          return;
        }
        droidForkProbe = /(^|\s)--fork\b/u.test(help);
        resolve(droidForkProbe);
      };
      // The probe runs while a project opens. On Windows a process start runs
      // on the calling thread, and Droid's start held the brain ~700 ms there,
      // so both native droid.exe and shims start on the off-thread spawner.
      if (offThreadSpawnEnabled()) {
        void execFileOffThread(invocation.command, invocation.args, {
          cwd: os.tmpdir(),
          env,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          timeoutMs: 1500,
        })
          .then((result) => onProbe(result.error, result.stdout, result.stderr));
        return;
      }
      execFile(invocation.command, invocation.args, {
        timeout: 1500,
        encoding: "utf8",
        env,
        cwd: os.tmpdir(),
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      }, onProbe);
    });
    return droidForkProbePromise;
  };
  const droidForkAvailable = (): boolean => {
    if (droidForkProbe !== null) return droidForkProbe;
    void startDroidForkProbe();
    return false;
  };
  /**
   * Blocking answer, used on the import path where being wrong costs the user
   * the whole operation. An inconclusive probe is retried once — the eager
   * startup probe can lose a race with a slow shim or a cold binary, and
   * refusing the import on that is exactly the failure this guard is meant to
   * prevent. A second silent probe is treated as a genuine "no".
   */
  const resolveDroidForkAvailable = async (): Promise<boolean> => {
    if (droidForkProbe !== null) return droidForkProbe;
    const first = await startDroidForkProbe();
    if (first !== null) return first;
    return (await startDroidForkProbe()) ?? false;
  };
  void startDroidForkProbe();
  const capabilitiesFor = (
    provider: ExternalSessionProvider,
    session?: Pick<ExternalSessionDiscoveryRecord, "cwd" | "configHome" | "adeOwned"> | null,
    cwdExistenceCache?: Map<string, boolean>,
  ): ExternalSessionCapabilities => {
    const providerBase = provider !== "droid"
      ? EXTERNAL_SESSION_PROVIDER_CAPABILITIES[provider]
      : (() => {
          const fork = droidForkAvailable();
          return { ...EXTERNAL_SESSION_PROVIDER_CAPABILITIES.droid, fork, forkIntoDifferentCwd: fork };
        })();
    // Continuing as an ADE chat seeds the provider's session pointer into a
    // chat that runs on ADE's own default home, where a session from a preset,
    // API-key or route home does not exist. A terminal continue (which runs in
    // that home) and a chat copy (which reads the transcript) still work.
    const base = isAdeHarnessHomeProvider(provider) && isAdeLaunchConfigHome(session?.configHome)
      ? { ...providerBase, importToChat: false }
      : providerBase;
    if (provider === "opencode" && session && session.adeOwned !== true) {
      // The user's own OpenCode store is not the store ADE's managed server
      // reads. Continuing or forking a CLI there would start a fresh session;
      // the ADE-chat copy still reads the transcript and stays available.
      return {
        ...base,
        resumeInPlace: false,
        resumeInDifferentCwd: false,
        fork: false,
        forkIntoDifferentCwd: false,
        importToChat: false,
      };
    }
    if (session === undefined || provider === "codex") return base;
    const cwd = session?.cwd?.trim() ?? "";
    const cwdAvailable = cwd.length > 0 && safeDirectoryExists(cwd, cwdExistenceCache);
    if (cwdAvailable) return base;
    if (provider === "claude" && cwd.length > 0) {
      return {
        ...base,
        resumeInPlace: false,
      };
    }
    if (provider === "droid") {
      // Droid forks are created in the destination lane and do not depend on
      // the source cwd remaining available. Only in-place resume is lost.
      return {
        ...base,
        resumeInPlace: false,
        resumeInDifferentCwd: false,
      };
    }
    return {
      resumeInPlace: false,
      resumeInDifferentCwd: false,
      fork: false,
      forkIntoDifferentCwd: false,
      importToChat: false,
    };
  };

  // Lanes change rarely compared with how often the importer lists, but a
  // stale lane name is worse than a slow list: re-read on every call.
  //
  // `knownLane` is the lane an import targets. It is added when the lane list
  // does not have it, so the import guard never mistakes the target lane's
  // own sessions for sessions from another folder.
  const loadLanes = async (): Promise<SessionHomeLane[]> => {
    try {
      return [...(await args.laneService.list?.({ includeArchived: false, includeStatus: false }) ?? [])];
    } catch (error) {
      args.logger.warn("external_sessions.lane_list_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };
  const loadHomeResolver = async (knownLane?: SessionHomeLane | null): Promise<SessionHomeResolver> => {
    const lanes = await loadLanes();
    if (knownLane && !lanes.some((lane) => lane.id === knownLane.id)) lanes.push(knownLane);
    return createSessionHomeResolver(lanes);
  };

  type ListInputs = {
    imported: ImportedRefIndex;
    extraPids: number[];
    liveHandles: LiveProviderSessionIndex;
  };
  // Shared while in flight only: calls that start together (the dialog's
  // per-provider scan) share one load, and the next call after it settles
  // reads fresh state — a chat deleted a moment ago must list again.
  let listInputs: Promise<ListInputs> | null = null;
  let laneSnapshot: Promise<SessionHomeLane[]> | null = null;
  const loadListInputs = async (): Promise<ListInputs> => {
    const imported = await importedSessionRefs(
      args.sessionService,
      args.chatImportedRefsProvider,
      importedStore,
      args.logger,
      args.chatSessionsDir ?? resolveAdeLayout(args.projectRoot).chatSessionsDir,
    );
    const extraPids = args.ptyService.listLiveTrackedCliPids?.() ?? [];
    const liveHandles = await (args.inspectLiveSessions?.({ extraPids })
      ?? inspectLiveProviderSessions({
        homeDir: args.homeDir,
        env: args.env,
        extraPids,
        runCommand: args.runHandleCommand,
      }));
    if (!liveHandles.availability.available) {
      args.logger.warn?.("external_sessions.handle_inspection_unavailable", {
        reason: liveHandles.availability.reason,
        detail: handleInspectionUnavailableMessage(liveHandles.availability.reason),
      });
    }
    return { imported, extraPids, liveHandles };
  };
  const sharedListInputs = (): Promise<ListInputs> => {
    if (!listInputs) {
      const value = loadListInputs();
      listInputs = value;
      const clear = () => {
        if (listInputs === value) listInputs = null;
      };
      value.then(clear, clear);
    }
    return listInputs;
  };
  const sharedLanes = (): Promise<SessionHomeLane[]> => {
    if (!laneSnapshot) {
      const value = loadLanes();
      laneSnapshot = value;
      const clear = () => {
        if (laneSnapshot === value) laneSnapshot = null;
      };
      value.then(clear, clear);
    }
    return laneSnapshot;
  };
  const sharedHomeResolver = async (): Promise<SessionHomeResolver> => createSessionHomeResolver(await sharedLanes());
  /**
   * The project's folders plus every live lane's worktree. A lane can live
   * anywhere — a sibling `repo-worktrees/feature` checkout is as much a lane as
   * one under `.ade/worktrees/` — and a session recorded there belongs to this
   * project.
   */
  const projectScopeRoots = async (): Promise<string[]> => {
    const roots = new Set(deriveProjectScopeRoots(args.projectRoot));
    for (const lane of await sharedLanes()) {
      for (const root of [lane.worktreePath, lane.attachedRootPath]) {
        const trimmed = root?.trim();
        if (trimmed) roots.add(trimmed);
      }
    }
    return Array.from(roots);
  };
  const dropListSnapshot = () => {
    listInputs = null;
  };

  const recoveryRefs = (): Promise<ImportedRefIndex> => importedSessionRefs(
    args.sessionService,
    args.chatImportedRefsProvider,
    importedStore,
    args.logger,
    args.chatSessionsDir ?? resolveAdeLayout(args.projectRoot).chatSessionsDir,
    true,
  );

  /** A deleted chat goes back through Recently deleted, which keeps more of it than a recovery can. */
  const deletedRefFor = (session: Pick<ExternalSessionDiscoveryRecord, "id" | "provider" | "lineageIds">): DeletedChatSessionRef | null => {
    const ids = new Set([session.id, ...(session.lineageIds ?? [])]);
    const found = (args.chatImporter?.listDeletedChatSessionRefs?.() ?? [])
      .filter((ref) => ref.provider === session.provider && ids.has(ref.externalId));
    return found.find((ref) => !ref.removed) ?? found[0] ?? null;
  };

  /**
   * A Claude copy takes its subagents' files along under the new session id,
   * so one subagent can be on disk under two parents. Claude's own agent ids
   * are random, so the same id under another parent is the same subagent.
   */
  const withCopiedChildIds = (
    session: ExternalSessionDiscoveryRecord,
    imported: ImportedRefIndex,
  ): ExternalSessionDiscoveryRecord => {
    const agentId = session.provider === "claude" ? parseClaudeChildSessionId(session.id)?.agentId : null;
    if (!agentId || !/^a[0-9a-f]{6,}$/u.test(agentId)) return session;
    const lineageIds = [...imported.refs.keys()]
      .filter((key) => key.startsWith("claude:") && key.endsWith(`:${agentId}`))
      .map((key) => key.slice("claude:".length));
    return lineageIds.length ? { ...session, lineageIds } : session;
  };

  const recoveryOf = (
    session: ExternalSessionDiscoveryRecord,
    imported: ImportedRefIndex,
    home: ExternalSessionHome | null,
  ): ExternalSessionRecovery => {
    const parentSessionId = session.recoveryOrigin?.parentSessionId ?? null;
    const deleted = deletedRefFor(session);
    // Claude copies a session by writing a new file. Codex can copy one only
    // after it moves an archived original back, and a subagent or an agy
    // conversation has no copy of its own: those replay the log's history.
    const fork = !session.sourcePath
      ? null
      : session.provider === "claude" && !parentSessionId ? "session" : "history";
    const resume = fork != null && !parentSessionId && importRejectionReason(
      { provider: session.provider, capabilities: capabilitiesFor(session.provider, session), home },
      { target: "chat", mode: "resume", laneId: home?.laneId ?? "" },
    ) === null;
    return {
      startedBy: session.recoveryOrigin?.startedBy ?? "unknown",
      parentSessionId,
      parentSessionRef: parentSessionId ? imported.refs.get(`${session.provider}:${parentSessionId}`) ?? null : null,
      deletedChatId: deleted && !deleted.removed ? deleted.deletedChatId : null,
      resume,
      fork,
    };
  };

  const recoverySummary = (
    session: ExternalSessionDiscoveryRecord,
    context: {
      imported: ImportedRefIndex;
      liveHandles: LiveProviderSessionIndex;
      liveClaudeIds: Set<string> | null;
      homeOf: SessionHomeResolver;
      requestedCwd: string | null;
    },
  ): ExternalSessionSummary => {
    const { imported, ref } = resolveImportedRef(context.imported, session);
    const home = context.homeOf(session.cwd);
    return {
      provider: session.provider,
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      preview: session.preview,
      messages: session.messages,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messageCount,
      launch: session.launch ?? null,
      alreadyImported: ref != null,
      importedBefore: imported && ref == null ? true : undefined,
      importedSessionRef: ref,
      possiblyActive: isSessionLiveNow(session, context.liveHandles, context.liveClaudeIds, context.liveHandles.availability),
      cwdMatchesRequestedLane: cwdMatches(session.cwd, context.requestedCwd),
      capabilities: capabilitiesFor(session.provider, session),
      home,
      sizeBytes: session.sizeBytes ?? null,
      accountId: session.configHome?.instanceId ?? null,
      recovery: recoveryOf(session, context.imported, home),
    };
  };

  /**
   * The Claude, Codex and Antigravity sessions DAEX ran in this project that
   * no chat holds. Reads only; an import names one row by its id.
   */
  const listRecoverable = async (rawArgs: ExternalSessionListArgs): Promise<ExternalSessionSummary[]> => {
    if (rawArgs.scope === "all") {
      throw recoveryRefusal("A recovery reads this project's sessions only. Leave `scope` out.");
    }
    const providers = rawArgs.providers?.length
      ? providerSet(rawArgs.providers)
      : [...EXTERNAL_SESSION_RECOVERY_PROVIDERS];
    if (!providers.length || providers.some((provider) => !EXTERNAL_SESSION_RECOVERY_PROVIDERS.has(provider))) {
      throw recoveryRefusal(`Recovery works for ${[...EXTERNAL_SESSION_RECOVERY_PROVIDERS].join(", ")} sessions only.`);
    }
    const parentSessionId = rawArgs.parentSessionId?.trim() || null;
    const sessionId = rawArgs.sessionId?.trim() || null;
    if ((parentSessionId || sessionId) && providers.length !== 1) {
      throw recoveryRefusal("Name one provider with `sessionId` or `parentSessionId`.");
    }
    if (parentSessionId) validateExternalSessionId(providers[0]!, parentSessionId);
    if (sessionId) validateRecoverySessionId(providers[0]!, sessionId);
    const limit = sessionId ? 1 : normalizeExternalSessionLimit(rawArgs.limit);
    const requestedCwd = rawArgs.cwd?.trim()
      ? realishPath(rawArgs.cwd)
      : rawArgs.laneId ? resolveLaneCwd(args.laneService, rawArgs.laneId) : null;
    const [scopeRoots, imported, { liveHandles, extraPids }] = await Promise.all([projectScopeRoots(), recoveryRefs(), sharedListInputs()]);
    const adePids = new Set(extraPids);
    const held = (session: Pick<ExternalSessionDiscoveryRecord, "id" | "provider" | "lineageIds">): boolean =>
      resolveImportedRef(imported, session).ref != null
      || handlesForSession(liveHandles, session.provider, session.id).some((handle) => handleIsOwnedByTrackedPty(handle, adePids));
    // An exact lookup answers for the id it was asked. The children of one
    // parent stay whole, so the caller sees which already have a chat.
    const listed = (session: ExternalSessionDiscoveryRecord): boolean => sessionId != null || (
      (parentSessionId ? true : !held(session) && session.messageCount !== 0)
      && deletedRefFor(session)?.removed !== true
      && !isAdeContinuityPrompt(session.preview)
      && !isAdeContinuityPrompt(session.title)
      && !isAdeProbeSession(session)
    );
    const settled = await Promise.all(providers.map(async (provider) => {
      try {
        // Most sessions found can be ones a chat holds, so ask for more until
        // enough are left or the store has no more.
        for (let ask = sessionId ? 1 : Math.max(limit, PROJECT_SCOPE_DISCOVERY_LIMIT); ; ask = Math.min(ask * 4, MAX_EXTERNAL_SESSION_LIMIT)) {
          const found = await discoverRecoverableSessions(provider, {
            homeDir: args.homeDir,
            env: args.env,
            projectRoot: args.projectRoot,
            limit: ask,
            sessionId,
            scopeRoots,
            recovery: {
              parentSessionId,
              ...(sessionId || parentSessionId ? {} : { isHeld: (id: string) => held({ provider, id }) }),
            },
            logger: args.logger,
          });
          const candidates = found.map((session) => withCopiedChildIds(session, imported)).filter(listed);
          await fillMissingPromptCounts(candidates);
          // A long session shows only now that it holds no prompt.
          const rows = candidates.filter(listed);
          if (rows.length >= limit || found.length < ask || sessionId || ask >= MAX_EXTERNAL_SESSION_LIMIT) return rows;
        }
      } catch (error) {
        args.logger.warn("external_sessions.recovery_discovery_failed", {
          provider,
          error: error instanceof Error ? error.message : String(error),
        });
        if (providers.length === 1) throw error;
        return [];
      }
    }));
    const context = {
      imported,
      liveHandles,
      liveClaudeIds: providers.includes("claude") ? liveClaudeSessionIds({ homeDir: args.homeDir, env: args.env }) : null,
      homeOf: await sharedHomeResolver(),
      requestedCwd,
    };
    return settled.flat()
      .map((session) => recoverySummary(session, context))
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
      .slice(0, limit);
  };

  /** A plain shell's lifetime, lane and output, for the sessions the person ran in it. Null for any other row. */
  const loadShellRun = async (terminalId: string) => {
    const session = args.sessionService.get?.(terminalId) ?? null;
    const startedAt = Date.parse(session?.startedAt ?? "");
    if (!session || !Number.isFinite(startedAt) || (session.toolType && session.toolType !== "shell")) return null;
    const endedAt = Date.parse(session.endedAt ?? "");
    const raw = await args.ptyService.readTranscriptTail?.({ sessionId: terminalId, maxBytes: SHELL_OUTPUT_MAX_BYTES, raw: true });
    return {
      run: { startedAt, endedAt: Number.isFinite(endedAt) ? endedAt : null },
      laneId: session.laneId,
      output: await comparableShellOutput(raw ?? ""),
    };
  };

  const list = async (rawArgs: ExternalSessionListArgs = {}): Promise<ExternalSessionSummary[]> => {
    if (rawArgs.recover === true) return listRecoverable(rawArgs);
    const shell = rawArgs.ranInTerminal === true ? await loadShellRun(rawArgs.sessionId?.trim() ?? "") : null;
    if (rawArgs.ranInTerminal === true && !shell) return [];
    if (rawArgs.parentSessionId) throw recoveryRefusal("`parentSessionId` needs `recover: true`.");
    const hasRequestedSessionId = !shell && rawArgs.sessionId != null;
    const requestedSessionId = hasRequestedSessionId ? rawArgs.sessionId?.trim() || null : null;
    if (hasRequestedSessionId && !requestedSessionId) return [];
    const limit = requestedSessionId ? 1 : normalizeExternalSessionLimit(rawArgs.limit);
    const projectScoped = rawArgs.scope !== "all";
    const discoveryLimit = requestedSessionId
      ? 1
      : shell
        // An old shell's sessions are behind every newer one.
        ? MAX_EXTERNAL_SESSION_LIMIT
        : projectScoped
          ? Math.max(limit, PROJECT_SCOPE_DISCOVERY_LIMIT)
          : limit;
    const requestedProviders = providerSet(rawArgs.providers);
    const providers = requestedSessionId
      ? requestedProviders.filter((provider) => {
          try {
            validateExternalSessionId(provider, requestedSessionId);
            return true;
          } catch {
            return false;
          }
        })
      : requestedProviders;
    if (providers.length === 0) return [];
    // A shell outlives its lane, and its output still names its sessions.
    const requestedLaneCwd = rawArgs.laneId && !shell ? resolveLaneCwd(args.laneService, rawArgs.laneId) : null;
    const requestedCwd = rawArgs.cwd?.trim() ? realishPath(rawArgs.cwd) : requestedLaneCwd;
    const scopeRoots = projectScoped ? await projectScopeRoots() : [];
    const discoveryArgs: ExternalSessionDiscoveryArgs = {
      homeDir: args.homeDir,
      env: args.env,
      cwd: requestedCwd,
      projectRoot: args.projectRoot,
      limit: discoveryLimit,
      sessionId: requestedSessionId,
      scopeRoots: projectScoped ? scopeRoots : null,
      logger: args.logger,
      ...(shell ? { updatedSinceMs: shell.run.startedAt - SHELL_CLOCK_SLACK_MS } : {}),
    };

    // The dialog scans each provider in its own call, and each call used to
    // redo the same machine-wide work (every chat record, a `ps` + `lsof`
    // sweep, the lane list): ten calls took ~11 s. Concurrent calls now share
    // one in-flight load, begun beside the scan; an import drops it at once.
    const listInputsLoad = sharedListInputs();
    // Awaited below; a failed scan must not leave its rejection unhandled.
    listInputsLoad.catch(() => {});
    const scanScope = projectScoped ? "project" : "all";
    let unreadableFiles = 0;
    const settled = await Promise.all(providers.map(async (provider) => {
      const startedAt = performance.now();
      const scanStats: ExternalSessionDiscoveryStats = { filesRead: 0, unreadable: 0, longestBlockMs: 0 };
      const scanFields = (rows: number) => ({
        provider,
        scope: scanScope,
        ms: Math.round(performance.now() - startedAt),
        rows,
        filesRead: scanStats.filesRead,
        unreadable: scanStats.unreadable,
        longestBlockMs: Math.round(scanStats.longestBlockMs),
      });
      try {
        // OpenCode is the one provider with two stores: the user's own and
        // ADE's managed server. Both hold sessions the person expects to see.
        const rows = await EXTERNAL_SESSION_DISCOVERERS[provider]({
          ...discoveryArgs,
          scanStats,
          ...(EXTERNAL_SESSION_PROVIDERS_WITH_MANAGED_STORE.has(provider) ? { includeAdeOwned: true } : {}),
        });
        await fillMissingPromptCounts(rows);
        unreadableFiles += scanStats.unreadable;
        // Files that exist but give no session at all: the provider may have changed its format.
        if (!rows.length && scanStats.unreadable > 0) args.logger.warn("external_sessions.scan", scanFields(0));
        else args.logger.info?.("external_sessions.scan", scanFields(rows.length));
        return rows;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        args.logger.warn("external_sessions.scan", { ...scanFields(0), error: message });
        if (providers.length === 1) throw error;
        return [] as ExternalSessionDiscoveryRecord[];
      }
    }));

    const { imported, extraPids, liveHandles } = await listInputsLoad;
    const liveClaudeIds = providers.includes("claude")
      ? liveClaudeSessionIds({ homeDir: args.homeDir, env: args.env })
      : null;
    const cwdExistenceCache = new Map<string, boolean>();
    const homeOf = await sharedHomeResolver();
    // Not cut here: some rows are empty, and only the filters below know which.
    const discovered = sortDiscoveryRecords(settled.flat(), Number.POSITIVE_INFINITY);
    // `scopeRoots` is non-empty whenever `projectScoped`, so the util's
    // empty-roots-means-everything behaviour is never reached here.
    const inScope = projectScoped
      ? discovered.filter((session) => cwdIsInScope(session.cwd, scopeRoots))
      : discovered;
    const adePids = new Set(extraPids);
    const isLiveAdeTracked = (
      session: Pick<ExternalSessionDiscoveryRecord, "id" | "provider" | "lineageIds">,
    ): boolean => {
      const { ref } = resolveImportedRef(imported, session);
      if (ref) return true;
      const owners = [
        session.id,
        ...(session.lineageIds ?? []),
      ].flatMap((id) => handlesForSession(liveHandles, session.provider, id));
      return owners.some((handle) => handleIsOwnedByTrackedPty(handle, adePids));
    };
    // ADE's own context-restore sessions start with its continuity header. A
    // provider may keep it as the title (Droid) and show a later prompt as the
    // preview, so both are checked.
    const isAdeContinuitySession = (
      session: Pick<ExternalSessionDiscoveryRecord, "preview" | "title">,
    ): boolean => isAdeContinuityPrompt(session.preview) || isAdeContinuityPrompt(session.title);
    const isEmptyOfUserPrompts = (
      session: Pick<ExternalSessionDiscoveryRecord, "messageCount">,
    ): boolean => session.messageCount === 0;
    // An exact lookup names the session the caller wants and must resolve even
    // when that session is ADE-tracked or empty.
    const ranInShell = new Map<ExternalSessionDiscoveryRecord, ShellSessionEvidence>();
    if (shell) {
      // Each session is searched for in up to 16 MB of output.
      const yielder = createBatchYielder();
      for (const session of inScope) {
        const y = yielder.maybeYield();
        if (y) await y;
        const evidence = shellSessionEvidence(session, {
          run: shell.run,
          output: shell.output,
          // By the lane that owns the folder: the main checkout also holds every lane's worktree.
          inShellLane: homeOf(session.cwd)?.laneId === shell.laneId,
        });
        // A session DAEX holds stays on its shell's list, and its row opens it.
        // One DAEX started itself beside the shell only shares its time and folder.
        if (!evidence || (evidence === "time" && isLiveAdeTracked(session))) continue;
        ranInShell.set(session, evidence);
      }
    }
    const candidates = shell ? [...ranInShell.keys()] : inScope;
    const scoped = requestedSessionId
      ? candidates
      : candidates.filter((session) => (
        // OpenCode rows stay visible even when ADE already tracks them: the
        // import dialog marks them "Already in ADE" and opens the existing
        // chat/terminal. The other providers keep the duplicate guard.
        (shell !== null || !isLiveAdeTracked(session) || session.provider === "opencode")
        && !isEmptyOfUserPrompts(session)
        && !isAdeContinuitySession(session)
        && !isAdeProbeSession(session)
      ));

    // Discovery folds a session into a newer one that shares its history — a
    // Claude continuation, a Codex fork. A copy ADE made shares that history
    // too, so the untouched original folded into ADE's own (hidden) copy and
    // vanished from the list. An original with a copy receipt (a null ref: it
    // was imported as a copy, never continued) is looked up on its own again.
    // A folded ancestor the user *continued* has a live ref and stays folded.
    if (!requestedSessionId && !shell) {
      const listed = new Set(scoped.map((session) => `${session.provider}:${session.id}`));
      const rescued: Array<{ provider: ExternalSessionProvider; id: string }> = [];
      for (const session of inScope) {
        if (!session.lineageIds?.length || !isLiveAdeTracked(session)) continue;
        for (const lineageId of session.lineageIds) {
          const key = `${session.provider}:${lineageId}`;
          if (listed.has(key) || !imported.refs.has(key) || imported.refs.get(key) != null) continue;
          listed.add(key);
          rescued.push({ provider: session.provider, id: lineageId });
        }
      }
      const found = await Promise.all(rescued.slice(0, MAX_RESCUED_COPY_ORIGINALS).map(async (entry) => {
        try {
          const [record] = await EXTERNAL_SESSION_DISCOVERERS[entry.provider]({ ...discoveryArgs, sessionId: entry.id, limit: 1 });
          return record && record.id === entry.id ? record : null;
        } catch {
          return null;
        }
      }));
      const originals = found.filter((record) => record !== null);
      await fillMissingPromptCounts(originals);
      for (const record of originals) {
        if (projectScoped && !cwdIsInScope(record.cwd, scopeRoots)) continue;
        if (isLiveAdeTracked(record) || isEmptyOfUserPrompts(record)) continue;
        scoped.push(record);
      }
    }

    const summaries = scoped
      .map((session): ExternalSessionSummary => {
        const { imported: previouslyImported, ref: importedRef } = resolveImportedRef(imported, session);
        const liveNow = isSessionLiveNow(session, liveHandles, liveClaudeIds, liveHandles.availability);
        return {
          provider: session.provider,
          id: session.id,
          cwd: session.cwd,
          title: session.title,
          preview: session.preview,
          messages: session.messages,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          messageCount: session.messageCount,
          launch: session.launch ?? null,
          alreadyImported: importedRef != null,
          importedBefore: previouslyImported && importedRef == null ? true : undefined,
          importedSessionRef: importedRef,
          possiblyActive: liveNow,
          cwdMatchesRequestedLane: cwdMatches(session.cwd, requestedCwd),
          capabilities: capabilitiesFor(session.provider, session, cwdExistenceCache),
          home: homeOf(session.cwd),
          sizeBytes: session.sizeBytes ?? null,
          accountId: session.configHome?.instanceId ?? null,
          ...(shell ? { ranInTerminal: ranInShell.get(session) ?? null } : {}),
        };
      })
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
    // The session the person wants can be in the file that gave no answer, so
    // this is not "no sessions": the dialog tries again, then names the agent.
    if (!summaries.length && unreadableFiles > 0 && providers.length === 1) {
      throw new Error("Some session files could not be read, and no other session was found.");
    }
    // Every provider discovers up to `discoveryLimit` of its own, so an unscoped
    // union would otherwise hand back `limit x providers` rows for a caller that
    // asked for `limit`.
    return summaries.slice(0, limit);
  };

  /**
   * A lane-scoped import's resolved source. It carries the config home and the
   * exact transcript the session lives in, which never leave the main process.
   */
  type ImportSourceSummary = ExternalSessionSummary & {
    configHome?: ExternalSessionConfigHome | null;
    sourcePath?: string | null;
  };
  const findExternalSummary = async (
    provider: ExternalSessionProvider,
    sessionId: string,
    destinationCwd: string,
    destinationLaneId: string,
  ): Promise<ImportSourceSummary | null> => {
    // OpenCode can omit `directory` from list rows. Its CLI scopes the list by
    // the cwd it runs in, so an exact lookup for a lane-scoped import may use
    // that resolved destination as the missing row's cwd. Keep other providers
    // and unscoped browse discovery conservative: their cwd must come from the
    // provider's own session metadata.
    const openCodeScopeRoots = provider === "opencode"
      ? await projectScopeRoots()
      : null;
    const [session] = await EXTERNAL_SESSION_DISCOVERERS[provider]({
      homeDir: args.homeDir,
      env: args.env,
      ...(provider === "opencode" ? { cwd: destinationCwd } : {}),
      ...(EXTERNAL_SESSION_PROVIDERS_WITH_MANAGED_STORE.has(provider) ? { includeAdeOwned: true } : {}),
      projectRoot: args.projectRoot,
      sessionId,
      limit: 1,
      scopeRoots: openCodeScopeRoots,
      logger: args.logger,
    });
    if (!session || session.id !== sessionId) return null;
    const liveHandles = await (args.inspectLiveSessions?.({ extraPids: args.ptyService.listLiveTrackedCliPids?.() ?? [] })
      ?? inspectLiveProviderSessions({
        homeDir: args.homeDir,
        env: args.env,
        extraPids: args.ptyService.listLiveTrackedCliPids?.() ?? [],
        runCommand: args.runHandleCommand,
      }));
    const liveClaudeIds = provider === "claude"
      ? liveClaudeSessionIds({ homeDir: args.homeDir, env: args.env })
      : null;
    const homeOf = await loadHomeResolver({
      id: destinationLaneId,
      name: destinationLaneId,
      branchRef: "",
      color: null,
      laneType: "worktree",
      worktreePath: destinationCwd,
    });
    return {
      provider: session.provider,
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      preview: session.preview,
      messages: session.messages,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messageCount,
      launch: session.launch ?? null,
      alreadyImported: false,
      importedSessionRef: null,
      possiblyActive: isSessionLiveNow(session, liveHandles, liveClaudeIds, liveHandles.availability),
      cwdMatchesRequestedLane: cwdMatches(session.cwd, destinationCwd),
      capabilities: capabilitiesFor(provider, session),
      home: homeOf(session.cwd),
      sizeBytes: session.sizeBytes ?? null,
      configHome: session.configHome ?? null,
      sourcePath: session.sourcePath ?? null,
    };
  };

  /**
   * Where an account-aware import reads from, runs in, and (when the user
   * picked another account) copies to. Pure: every refusal check here happens
   * before anything is written.
   */
  type ImportAccountPlan = {
    accountProvider: "claude" | "codex" | null;
    requestedAccount: { id: string; configHome: string } | null;
    sourceConfigHome: ExternalSessionConfigHome | null;
    /** The home the CLI must run with, when it is not the provider's default. */
    launchConfigHome: string | null;
    /** Where a fork transcript goes, and where a launch reads its session from. */
    targetConfigHome: string | null;
    /** Set only when the transcript must be copied into another account's home. */
    copyFromHomeDir: string | null;
    copyToHomeDir: string | null;
  };

  const resolveImportAccountPlan = (
    provider: ExternalSessionProvider,
    rawAccountId: string | null | undefined,
    summary: ImportSourceSummary,
  ): ImportAccountPlan => {
    const accountProvider = provider === "claude" || provider === "codex" ? provider : null;
    const requestedAccountId = rawAccountId?.trim() || null;
    if (requestedAccountId && !accountProvider) {
      throw new Error(`${provider} sessions have no accounts to choose; leave the account out of this import.`);
    }
    const requestedAccount = accountProvider && requestedAccountId
      ? resolveProviderInstanceForLaunch(accountProvider, requestedAccountId)
      : null;
    // A removed account id resolves to the provider's default, which is the
    // right fallback for resuming a stored terminal but the wrong answer here:
    // the user asked for an account, and silently moving the session onto the
    // default one would be a different import than the picker promised.
    if (requestedAccountId && accountProvider && requestedAccount?.id !== requestedAccountId) {
      throw new Error(`The ${accountProvider} account '${requestedAccountId}' is no longer on this machine.`);
    }
    const sourceConfigHome = accountProvider ? summary.configHome ?? null : null;
    const defaultConfigHome = accountProvider === "claude"
      ? claudeConfigDir({ env: args.env, homeDir: args.homeDir })
      : accountProvider === "codex"
        ? codexHomeDir({ env: args.env, homeDir: args.homeDir })
        : null;
    const sourceHomeDir = sourceConfigHome?.dir ?? defaultConfigHome;
    const targetConfigHome = requestedAccount
      ? path.resolve(requestedAccount.configHome)
      : sourceHomeDir
        ? path.resolve(sourceHomeDir)
        : null;
    // Only a home that is not the provider's default has to be named to the CLI.
    const launchConfigHome = targetConfigHome && defaultConfigHome && !pathsEqual(targetConfigHome, defaultConfigHome)
      ? targetConfigHome
      : null;
    const copyToHomeDir = targetConfigHome && sourceHomeDir && !pathsEqual(targetConfigHome, sourceHomeDir)
      ? targetConfigHome
      : null;
    return {
      accountProvider,
      requestedAccount: requestedAccount
        ? { id: requestedAccount.id, configHome: path.resolve(requestedAccount.configHome) }
        : null,
      sourceConfigHome,
      launchConfigHome,
      targetConfigHome,
      copyFromHomeDir: copyToHomeDir && sourceHomeDir ? path.resolve(sourceHomeDir) : null,
      copyToHomeDir,
    };
  };

  /**
   * The CLI finds a session by id only inside the home it runs with, so using
   * another account means placing the transcript there first (`moveProviderThread`
   * copies; the source account keeps its copy). Call it only after every
   * refusal check here. The chat service can still refuse; the copy then stays,
   * and the next import uses it.
   */
  const placeTranscriptInAccount = async (
    provider: "claude" | "codex",
    sessionId: string,
    summary: ImportSourceSummary,
    plan: ImportAccountPlan,
  ): Promise<void> => {
    if (!plan.copyFromHomeDir || !plan.copyToHomeDir) return;
    const moved = await moveProviderThread({
      provider,
      threadId: sessionId,
      fromConfigHome: plan.copyFromHomeDir,
      toConfigHome: plan.copyToHomeDir,
      ...(provider === "claude" && summary.sourcePath ? { sourcePath: summary.sourcePath } : {}),
    });
    if (!moved.ok) {
      throw new Error(`Could not copy this session into the chosen ${provider} account: ${moved.message}`);
    }
  };

  /**
   * The route or direct connection whose private home is `routeHomeId`.
   * A route home is named by a hash of that id and holds no record of it, so
   * the only source is ADE's own launch records: the resume metadata of the
   * tracked terminal that ran there, archived ones included.
   */
  const routePresetIdForHome = (routeHomeId: string | null | undefined): string | null => {
    const wanted = routeHomeId?.trim().toLowerCase();
    if (!wanted) return null;
    for (const session of args.sessionService.list({ limit: null })) {
      const metadata = session.resumeMetadata;
      const candidates = [metadata?.launch?.presetId, metadata?.presetId, session.presetId];
      for (const raw of candidates) {
        if (!raw) continue;
        if (isConnectionRoute(raw)) {
          // Never repair a damaged direct ID by trimming it, or pick one
          // mirror of the launch record when the other names another payer.
          if (routeConfigHomeId(raw) !== wanted && (raw === raw.trim() || routeConfigHomeId(raw.trim()) !== wanted)) continue;
          const route = decodeConnectionRoute(raw);
          if (!route || candidates.some(id => id != null && id !== raw) || session.instanceId != null || session.credentialId != null) {
            throw new AdeExpectedError("The original CLI connection is inconsistent. Choose the API key again.", "user");
          }
          if (metadata) trackedCliResumeSelection(route.harness, { ...metadata, presetId: raw });
          return raw;
        }
        const presetId = raw.trim();
        if (isRoutePresetId(presetId) && routeConfigHomeId(presetId) === wanted) {
          if (candidates.some(isConnectionRoute)) {
            throw new AdeExpectedError("The original CLI connection is inconsistent. Choose the API key again.", "user");
          }
          return presetId;
        }
      }
    }
    return null;
  };

  /**
   * The stored key a key home belongs to. The home's folder is the key id in
   * lower case (`configHomeSegment` in harnessPresetConfigHomes.ts), but the
   * key store matches ids exactly, so "Work" must be named again from it.
   */
  const storedCredentialId = (provider: ExternalSessionProvider, folderId: string): string => {
    const wanted = folderId.toLowerCase();
    try {
      return listApiCredentials(credentialStoreProviderForHarness(provider))
        .find((credential) => credential.credentialId.toLowerCase() === wanted)?.credentialId ?? folderId;
    } catch (error) {
      args.logger.warn("external_sessions.import_credential_lookup_failed", {
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
      return folderId;
    }
  };

  /**
   * The launch identity of the home a transcript lives in: an account, a saved
   * preset, a stored key, or a route named again from ADE's records. A route
   * nobody recorded can use the CLI's sign-in only for a legacy home.
   */
  const launchIdentityOf = (
    provider: ExternalSessionProvider,
    home: ExternalSessionConfigHome,
  ): ExternalSessionConfigHome => {
    if (home.presetId) return home;
    if (home.credentialId) {
      const credentialId = storedCredentialId(provider, home.credentialId);
      return credentialId === home.credentialId ? home : { ...home, credentialId };
    }
    if (!home.routeHomeId) return home;
    const presetId = routePresetIdForHome(home.routeHomeId);
    if (!presetId) {
      if (provider === "claude" || provider === "codex") assertLegacyRouteHome(home.dir);
      args.logger.warn("external_sessions.import_route_unresolved", { provider, routeHomeId: home.routeHomeId });
      return home;
    }
    return { ...home, presetId };
  };

  /**
   * The environment a preset or API-key home needs besides its folder: the
   * stored key, endpoint and model table. Only a legacy personal preset can
   * fall back to native sign-in in the same home.
   */
  const presetEnvFor = async (
    provider: ExternalSessionProvider,
    identity: ExternalSessionConfigHome | null,
    model: string | null,
  ): Promise<TrackedCliPresetLaunch | null> => {
    if (!identity?.presetId && !identity?.credentialId) return null;
    const selection = {
      provider, model, presetId: identity.presetId, credentialId: identity.credentialId, instanceId: identity.instanceId,
    };
    // Validation, vault preparation and materialization must all propagate
    // failures for direct connections, including malformed connection.* IDs.
    if (requiresCliKey(selection) || cloudCliNeedsOriginalRoute(provider)) {
      return (await prepareTrackedCliPreset(selection))?.preset ?? null;
    }
    try {
      const preset = (await prepareTrackedCliPreset(selection))?.preset ?? null;
      if (!preset) {
        args.logger.warn("external_sessions.import_preset_unresolved", {
          provider,
          error: "The preset or API key this session ran on is not available on this machine.",
        });
      }
      return preset;
    } catch (error) {
      args.logger.warn("external_sessions.import_preset_unresolved", {
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  // An import creates ADE sessions and receipts that the next list must see,
  // so it drops the shared snapshot however it ends.
  const importExternalSession = async (
    importArgs: LaneScopedExternalSessionImportArgs,
  ): Promise<ExternalSessionImportResult> => {
    const report = (outcome: ExternalSessionImportOutcome["outcome"]): void => {
      if (!PROVIDERS.includes(importArgs.provider)) return;
      try {
        args.onImportOutcome?.({ provider: importArgs.provider, target: importArgs.target, mode: importArgs.mode, outcome });
      } catch {
        // Analytics never changes an import's result.
      }
    };
    try {
      if (importArgs.repairClippedMessages !== undefined) {
        if (importArgs.recover !== true || importArgs.provider !== "antigravity" || importArgs.target !== "chat"
          || importArgs.mode !== "fork" || importArgs.enforceLaneScopeCwd !== undefined
          || !importArgs.repairClippedMessages?.chatSessionId) {
          throw recoveryRefusal("Use a project terminal and an existing Antigravity recovery chat to repair messages.");
        }
        // This action never creates a chat and should not count as a new import.
        return await runImport(importArgs);
      }
      const result = await runImport(importArgs);
      report("completed");
      markFeatureFound("import-chats");
      return result;
    } catch (error) {
      if (importArgs.repairClippedMessages === undefined) report("failed");
      throw error;
    } finally {
      dropListSnapshot();
    }
  };

  /**
   * One recovery per provider session at a time. A second call waits and then
   * runs in full: its own lane and scope checks decide whether it may have the
   * chat the first one made, so it never gets another caller's result.
   */
  const recovering = new Map<string, Promise<unknown>>();

  /**
   * A Claude session can go on in a newer file with the same history. The id
   * alone does not show that, so the folder's recoverable sessions are read
   * once more to learn which ids are one conversation.
   */
  const claudeConversationIds = async (record: Pick<ExternalSessionDiscoveryRecord, "id" | "cwd">): Promise<string[]> => {
    // Without a folder the read would have no scope, and cover every project.
    if (!record.cwd) return [];
    const rows = await discoverRecoverableSessions("claude", {
      homeDir: args.homeDir,
      env: args.env,
      projectRoot: args.projectRoot,
      // The holder can be any file of the folder, not only a recent one.
      limit: MAX_EXTERNAL_SESSION_LIMIT,
      scopeRoots: [record.cwd],
      // Only the ids matter here, so no transcript is read whole.
      recovery: { parentSessionId: null, isHeld: () => true },
      logger: args.logger,
    });
    const row = rows.find((candidate) => candidate.id === record.id || candidate.lineageIds?.includes(record.id));
    return row ? [row.id, ...(row.lineageIds ?? [])] : [];
  };

  /** The account whose folder `configHome` is, or null. */
  const accountIdOfHome = (provider: "claude" | "codex", configHome: string): string | null =>
    getMachineProviderInstanceStore().list(provider)
      .find((instance) => pathsEqual(instance.configHome, configHome))?.id ?? null;

  const runRecovery = async (
    importArgs: LaneScopedExternalSessionImportArgs,
    sessionId: string,
  ): Promise<ExternalSessionImportResult> => {
    const { provider, mode } = importArgs;
    const laneId = importArgs.laneId.trim();
    const laneCwd = resolveLaneCwd(args.laneService, laneId);
    const importer = args.chatImporter;
    if (!importer?.recoverExternalChatSession) {
      throw new Error("Recovery unavailable: this runtime has no chat importer.");
    }
    const [found] = await discoverRecoverableSessions(provider, {
      homeDir: args.homeDir,
      env: args.env,
      projectRoot: args.projectRoot,
      limit: 1,
      sessionId,
      scopeRoots: await projectScopeRoots(),
      recovery: { parentSessionId: null },
      logger: args.logger,
    });
    if (!found || found.id !== sessionId) {
      throw recoveryRefusal(`No ${provider} session '${sessionId}' that ${BRAND.NAME} started was found in this project.`);
    }
    const enforceLaneScopeCwd = importArgs.enforceLaneScopeCwd?.trim();
    if (enforceLaneScopeCwd && (!found.cwd || !pathContains(realishPath(enforceLaneScopeCwd), realishPath(found.cwd)))) {
      throw recoveryRefusal("External session import is not permitted for this lane.");
    }
    const parentSessionId = found.recoveryOrigin?.parentSessionId ?? null;
    const lineageIds = provider === "claude" && !parentSessionId ? await claudeConversationIds(found) : found.lineageIds;
    const imported = await recoveryRefs();
    const record = withCopiedChildIds({ ...found, ...(lineageIds ? { lineageIds } : {}) }, imported);
    const homeOf = await loadHomeResolver({
      id: laneId, name: laneId, branchRef: "", color: null, laneType: "worktree", worktreePath: laneCwd,
    });
    const recovery = recoveryOf(record, imported, homeOf(record.cwd));
    const { ref } = resolveImportedRef(imported, record);
    const request = importArgs.repairClippedMessages;
    if (request && (ref?.kind !== "chat" || ref.sessionId !== request.chatSessionId)) {
      throw recoveryRefusal("The original session is no longer linked to the specified chat.");
    }
    if (ref) {
      const chatSummary = ref.kind === "chat" ? await importer.getSessionSummary?.(ref.sessionId, { readOnly: !!request }) ?? null : null;
      // A caller bound to one lane learns only that the session is taken.
      if (enforceLaneScopeCwd && chatSummary?.laneId !== laneId) {
        throw recoveryRefusal(`This session is already open in ${BRAND.NAME}, in another lane.`);
      }
      if (!chatSummary) {
        throw recoveryRefusal(`This session is already open in ${BRAND.NAME} as ${ref.kind === "cli" ? "terminal" : "chat"} '${ref.sessionId}'.`);
      }
      let repair;
      if (request) {
        if (!importer.repairRecoveredMessages || !record.sourcePath || chatSummary.laneId !== laneId
          || chatSummary.botId || chatSummary.identityKey === "cto") {
          throw recoveryRefusal("This chat cannot be repaired from the selected source.");
        }
        repair = await importer.repairRecoveredMessages({
          chatSessionId: ref.sessionId, laneId, sourceSessionId: sessionId,
          sourcePath: record.sourcePath, digest: request.digest,
        });
      }
      return {
        kind: "chat",
        chatSessionId: ref.sessionId,
        laneId: chatSummary.laneId,
        chatSummary,
        recovery: {
          created: false,
          ...(repair ? { repair } : {}),
          restored: null,
          partial: null,
          parentSessionId: chatSummary.orchestrationParentSessionId ?? null,
          spawnKind: chatSummary.orchestrationParentSessionId ? chatSummary.spawnKind ?? null : null,
        },
      };
    }
    if (recovery.deletedChatId) {
      throw recoveryRefusal(
        `This chat is in Recently deleted. Reopen it from there: \`daex chat deleted reopen ${recovery.deletedChatId}\`.`,
      );
    }
    if (!recovery.fork) {
      throw recoveryRefusal(`The transcript of this ${provider} session cannot be read, so it cannot be recovered.`);
    }

    const { liveHandles } = await sharedListInputs();
    const summary = recoverySummary(record, {
      imported,
      liveHandles,
      liveClaudeIds: provider === "claude" ? liveClaudeSessionIds({ homeDir: args.homeDir, env: args.env }) : null,
      homeOf,
      requestedCwd: laneCwd,
    });
    const rejection = importRejectionReason(summary, { target: "chat", mode, laneId });
    if (rejection) throw recoveryRefusal(rejection);
    if (mode === "resume" && summary.possiblyActive) {
      throw recoveryRefusal("This session is still open somewhere. Close it there first, or import it with mode \"fork\".");
    }

    let parentChatSessionId: string | null = null;
    if (parentSessionId) {
      if (mode !== "fork") {
        throw recoveryRefusal("A subagent's session does not run again on its own. Import it with mode \"fork\" for a chat with its history.");
      }
      // The parent chat can hold a newer file of the same Claude conversation.
      const parentRef = recovery.parentSessionRef ?? (provider === "claude"
        ? resolveImportedRef(imported, {
            provider,
            id: parentSessionId,
            lineageIds: await claudeConversationIds({ id: parentSessionId, cwd: record.cwd }),
          }).ref
        : null);
      if (!parentRef) {
        throw recoveryRefusal(`No ${BRAND.NAME} chat holds the parent session '${parentSessionId}'. Recover the parent first, then this child.`);
      }
      parentChatSessionId = parentRef.sessionId;
      // The child belongs where it ran, or beside its parent. When the lane it
      // ran in is gone, the person names the lane that replaced it.
      const parentLaneId = args.sessionService.list({ limit: null })
        .find((session) => session.id === parentChatSessionId)?.laneId ?? null;
      if (enforceLaneScopeCwd && parentLaneId !== laneId) {
        throw recoveryRefusal("The chat of this subagent's parent is in another lane, so this lane cannot link to it.");
      }
      // An agent may not give the CTO or a scout a child; `chat.setParent` refuses it too.
      if (enforceLaneScopeCwd && (await importer.getSessionSummary?.(parentChatSessionId))?.identityKey) {
        throw recoveryRefusal(`The parent of this subagent is a ${BRAND.NAME} scout. Recover it from your own terminal.`);
      }
      const homeLaneId = summary.home?.kind === "lane" ? summary.home.laneId : null;
      if (homeLaneId && laneId !== homeLaneId && laneId !== parentLaneId) {
        throw recoveryRefusal(`This subagent ran in lane '${homeLaneId}'. Import it there${
          parentLaneId && homeLaneId !== parentLaneId ? `, or in its parent's lane '${parentLaneId}'` : ""}.`);
      }
    }

    const accountPlan = resolveImportAccountPlan(provider, importArgs.accountId, { ...summary, configHome: record.configHome ?? null });
    if (!accountPlan.requestedAccount && record.configHome && isConnectionRoute(launchIdentityOf(provider, record.configHome).presetId)) {
      throw recoveryRefusal("Continue this API key session in the CLI or choose an account to recover it as a chat.");
    }
    const replay = mode === "fork" && recovery.fork === "history";
    // A copy into another account's folder; the original stays where it is.
    if (accountPlan.accountProvider && !replay) {
      await placeTranscriptInAccount(accountPlan.accountProvider, sessionId, { ...summary, sourcePath: record.sourcePath ?? null }, accountPlan);
    }
    // The account whose folder holds the session, so it goes on from there and
    // not from the account new chats start on.
    const instanceId = accountPlan.requestedAccount?.id
      ?? record.configHome?.instanceId
      ?? (accountPlan.accountProvider && accountPlan.targetConfigHome
        ? accountIdOfHome(accountPlan.accountProvider, accountPlan.targetConfigHome)
        : null);
    const result = await importer.recoverExternalChatSession({
      provider,
      externalSessionId: sessionId,
      laneId,
      cwd: record.cwd,
      fork: mode === "fork",
      ...(record.title ? { title: record.title } : {}),
      ...(importArgs.model?.trim() ? { model: importArgs.model.trim() } : {}),
      sourceModel: record.launch?.model?.trim() || null,
      sourceReasoningEffort: record.launch?.reasoningEffort?.trim() || null,
      ...(importArgs.permissionCeiling ? { permissionCeiling: importArgs.permissionCeiling } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(record.configHome?.dir ? { configHome: record.configHome.dir } : {}),
    }, { record, replay, parentChatSessionId });
    const targetId = result.providerTargetId?.trim() || null;
    // A model of another provider also gets the history as a replay.
    const history = replay || result.chatSummary.provider !== provider;
    importedStore.record({
      provider,
      externalId: sessionId,
      targetId: !history && targetId !== sessionId ? targetId : null,
      kind: "chat",
      adeSessionId: result.chatSessionId,
      mode: mode === "fork" ? "fork" : "continue",
    });
    return {
      kind: "chat",
      chatSessionId: result.chatSessionId,
      laneId,
      chatSummary: result.chatSummary,
      recovery: {
        created: true,
        restored: history ? "history" : "session",
        partial: result.historyPartial,
        parentSessionId: parentChatSessionId,
        spawnKind: parentChatSessionId ? result.chatSummary.spawnKind ?? null : null,
      },
    };
  };

  const runImport = async (
    importArgs: LaneScopedExternalSessionImportArgs,
  ): Promise<ExternalSessionImportResult> => {
    if (importArgs.recover === true) {
      if (!EXTERNAL_SESSION_RECOVERY_PROVIDERS.has(importArgs.provider)) {
        throw recoveryRefusal(`Recovery works for ${[...EXTERNAL_SESSION_RECOVERY_PROVIDERS].join(", ")} sessions only.`);
      }
      if (importArgs.target !== "chat") throw recoveryRefusal("A recovery brings a session back as a chat: use target \"chat\".");
      const sessionId = validateRecoverySessionId(importArgs.provider, importArgs.sessionId);
      // One at a time for each provider: two ids can be one conversation (a
      // Claude continuation, a copied subagent), and only the run itself finds out.
      const key = importArgs.provider;
      const previous = recovering.get(key) ?? Promise.resolve();
      const run = previous.then(() => runRecovery(importArgs, sessionId));
      const settled = run.catch(() => undefined);
      recovering.set(key, settled);
      try {
        return await run;
      } finally {
        if (recovering.get(key) === settled) recovering.delete(key);
      }
    }
    const provider = importArgs.provider;
    if (!PROVIDERS.includes(provider)) throw new Error(`Unsupported external session provider '${provider}'.`);
    const sessionId = validateExternalSessionId(provider, importArgs.sessionId);
    const laneId = importArgs.laneId.trim();
    const laneCwd = resolveLaneCwd(args.laneService, laneId);
    // Resolved before any discovery work, so an import that cannot run fails
    // before it reads the provider's session store. Binding the importer here is
    // also what lets the branch below use it without asserting it exists.
    const chatImport = importArgs.target === "chat"
      ? (() => {
          if (!args.chatImporter) {
            throw new Error("Chat import unavailable: external chat importer is not configured.");
          }
          return { provider, importer: args.chatImporter };
        })()
      : null;
    const summary = await findExternalSummary(provider, sessionId, laneCwd, laneId);
    if (!summary) {
      throw new Error(`${provider} external session '${sessionId}' was not found or is not resumable.`);
    }
    const sourceCwd = summary?.cwd ?? null;
    // Claude and Codex transcripts are not always under the provider's default
    // home: ADE runs its own CLI on a per-account (or preset / API-key) config
    // home. The transcript only answers `--resume` when the process runs under
    // the home that holds it, so the import carries the account into the launch
    // and into the stored resume metadata, and can move the transcript when the
    // user picks a different account.
    const accountPlan = resolveImportAccountPlan(provider, importArgs.accountId, summary);
    const { accountProvider, requestedAccount, sourceConfigHome } = accountPlan;
    // The same for the other harnesses ADE runs on a home of its own (Droid,
    // Grok, Kimi, Pi): no accounts, only the preset, key or route home.
    const harnessHome = !accountProvider
      && isAdeHarnessHomeProvider(provider)
      && summary.configHome
      && isAdeLaunchConfigHome(summary.configHome)
      ? launchIdentityOf(provider, summary.configHome)
      : null;
    // Only a launch that stays in the source home needs its identity; picking
    // another account runs under that account instead.
    const sourceIdentity = !requestedAccount && sourceConfigHome && isAdeLaunchConfigHome(sourceConfigHome)
      ? launchIdentityOf(provider, sourceConfigHome)
      : sourceConfigHome;
    const enforceLaneScopeCwd = importArgs.enforceLaneScopeCwd?.trim();
    if (enforceLaneScopeCwd) {
      const scopeRoot = realishPath(enforceLaneScopeCwd);
      if (!sourceCwd || !pathContains(scopeRoot, realishPath(sourceCwd))) {
        throw new Error("External session import is not permitted for this lane.");
      }
    }
    // The list answers the droid `--fork` probe without waiting; an import
    // must not be refused because that probe had not finished yet.
    if (provider === "droid" && importArgs.target === "cli" && importArgs.mode === "fork") {
      const forkAvailable = await resolveDroidForkAvailable();
      if (!forkAvailable) {
        throw new Error("The installed droid CLI does not support forking (--fork unavailable) — resume the session in its original folder or update droid.");
      }
      summary.capabilities = capabilitiesFor(provider, summary);
    }
    // Same plan every client renders: an action the dialog would not offer
    // for this lane is refused here too, in the same words.
    const rejection = importRejectionReason(summary, {
      target: importArgs.target,
      mode: importArgs.mode,
      laneId,
    });
    if (rejection) throw new Error(rejection);
    if (
      chatImport
      && provider === "claude"
      && importArgs.mode === "resume"
      && cwdMatches(sourceCwd, laneCwd) !== true
    ) {
      throw new Error("Claude sessions from another folder must be copied into the target lane; continuing the original across folders is not supported.");
    }
    // Refresh the original route before copying any transcript. An explicit
    // account change uses the destination account instead of the source key.
    const launchIdentity = accountProvider
      ? (sourceIdentity && accountPlan.targetConfigHome && pathsEqual(accountPlan.targetConfigHome, sourceIdentity.dir)
        ? sourceIdentity : null)
      : harnessHome;
    if (chatImport && isConnectionRoute(launchIdentity?.presetId)) {
      throw new AdeExpectedError("Continue this API key session in the CLI or choose an account to import it as a chat.", "user");
    }
    // The OpenCode transcript can name only a model. Recover a pinned
    // integration or API revision from the host's own launch record.
    const prior = provider === "opencode" ? args.sessionService.list({ limit: null })
      .map(row => row.resumeMetadata)
      .find(row => row?.provider === provider && row.targetId === sessionId
        && (row.launch.openCodeSelection !== undefined || row.launch.connectionKeyVersion !== undefined))?.launch : null;
    const saved = provider === "opencode" ? prior ?? summary.launch : null;
    const pinned = saved?.openCodeSelection !== undefined || saved?.connectionKeyVersion !== undefined;
    const direct = isConnectionRoute(launchIdentity?.presetId);
    if (direct && launchIdentity?.presetId) {
      const launch = summary.launch;
      if ((launch?.presetId != null && launch.presetId !== launchIdentity.presetId)
        || (launchIdentity.routeHomeId && routeConfigHomeId(launchIdentity.presetId) !== launchIdentity.routeHomeId)) {
        throw new AdeExpectedError("The original CLI connection is inconsistent. Choose the API key again.", "user");
      }
      // An override cannot repair a contradictory model in the transcript.
      trackedCliSelection({
        provider, presetId: launchIdentity.presetId, model: launch?.model, modelId: importArgs.model,
        credentialId: launch?.credentialId, instanceId: launch?.instanceId,
      });
    }
    const model = direct
      ? importArgs.model ?? summary.launch?.model ?? decodeConnectionRoute(launchIdentity?.presetId)?.model ?? null
      : pinned ? importArgs.model ?? saved?.model ?? null : importArgs.model?.trim() || summary.launch?.model?.trim() || null;
    if (pinned && (chatImport || model !== saved?.model)) {
      throw new AdeExpectedError("Continue this OpenCode session in the CLI with its original connection and model.", "user");
    }
    const openCode = pinned ? trackedCliSelection({
      provider, model, openCodeSelection: saved?.openCodeSelection, connectionKeyVersion: saved?.connectionKeyVersion,
    }) : null;
    if (provider === "opencode" && !openCode && model && openCodeConsoleModelSource(model)) {
      throw new AdeExpectedError("Choose a Console plan and key before opening this OpenCode model.", "user");
    }
    const sourcePreset = chatImport ? null : await presetEnvFor(provider, launchIdentity, model);
    const directFork = importArgs.mode === "fork" && direct;
    const connectionAdmission = directFork || (!chatImport && importArgs.mode === "fork" && provider === "opencode")
      ? await admitNewCliConnection(openCode ?? { provider, model, presetId: launchIdentity?.presetId })
      : undefined;
    // Everything that can refuse the import has run; only now touch another
    // account's home.
    if (accountProvider) {
      await placeTranscriptInAccount(accountProvider, sessionId, summary, accountPlan);
    }

    if (chatImport) {
      const { importer } = chatImport;
      const result = await importer.importExternalChatSession({
        provider: chatImport.provider,
        externalSessionId: sessionId,
        laneId,
        cwd: sourceCwd,
        fork: importArgs.mode === "fork",
        ...(summary?.title ? { title: summary.title } : {}),
        ...(importArgs.model?.trim() ? { model: importArgs.model.trim() } : {}),
        sourceModel: summary.launch?.model?.trim() || null,
        sourceReasoningEffort: summary.launch?.reasoningEffort?.trim() || null,
        ...(summary.launch?.permissionMode ? { sourcePermissionMode: summary.launch.permissionMode } : {}),
        ...(importArgs.permissionCeiling ? { permissionCeiling: importArgs.permissionCeiling } : {}),
        // The chat resumes from its account's home, and the importer reads the
        // source transcript from the home it was discovered in. A session from
        // an account home defaults to that account, not ADE's own default.
        ...(requestedAccount?.id || sourceConfigHome?.instanceId
          ? { instanceId: requestedAccount?.id ?? sourceConfigHome?.instanceId }
          : {}),
        ...(sourceConfigHome?.dir ? { configHome: sourceConfigHome.dir } : {}),
        ...(summary.createdAt != null ? { sourceCreatedAt: summary.createdAt } : {}),
        // For Claude this is only when the file last changed, which a copy or a
        // title written later moves: the importer reads the dates inside.
        ...(summary.updatedAt != null && provider !== "claude" ? { sourceLastActivityAt: summary.updatedAt } : {}),
      });
      // A fork import binds the chat to a provider id that did not exist when
      // the user picked the row; both ids have to be marked, or the fork lists
      // back as a fresh session and the original loses its badge.
      const providerTargetId = result.providerTargetId?.trim() || null;
      const forkImport = importArgs.mode === "fork";
      // A replay copy has no provider id until its first turn runs. The copy is
      // ADE's own chat, so only the original needs a receipt: it stays listed,
      // with the "copied before" hint.
      const replayCopy = forkImport
        && (!providerTargetId || providerTargetId === sessionId)
        && provider !== "claude"
        && provider !== "codex";
      if (replayCopy) {
        importedStore.record({
          provider,
          externalId: sessionId,
          targetId: null,
          kind: "chat",
          adeSessionId: result.chatSessionId,
          mode: "fork",
        });
      } else if (forkImport && (!providerTargetId || providerTargetId === sessionId)) {
        // A fork always mints a new provider id; without it the copy cannot be
        // marked ADE-created, and a source-only receipt would claim this import
        // is accounted for while the copy lists back as a fresh session. Leave
        // both rows unmarked and say why — the chat itself is already imported.
        args.logger.warn("external_sessions.chat_fork_target_unknown", {
          provider,
          sessionId,
          adeSessionId: result.chatSessionId,
        });
      } else {
        importedStore.record({
          provider,
          externalId: sessionId,
          targetId: providerTargetId && providerTargetId !== sessionId ? providerTargetId : null,
          kind: "chat",
          adeSessionId: result.chatSessionId,
          mode: forkImport ? "fork" : "continue",
        });
      }
      return {
        kind: "chat",
        chatSessionId: result.chatSessionId,
        laneId,
        chatSummary: result.chatSummary,
      };
    }

    if (provider === "cursor" && importArgs.mode === "fork") {
      throw new Error("Cursor external sessions do not support fork import.");
    }

    let runCwd = laneCwd;
    let launchTargetId = sessionId;
    let metadataTargetId: string | null = sessionId;
    let transplantedClaude = false;

    if (importArgs.mode === "resume") {
      if (provider !== "codex" && !summary.capabilities.resumeInPlace) {
        throw new Error(`${provider} session '${sessionId}' cannot be resumed because its original folder is unavailable.`);
      }
      if (provider === "codex") {
        runCwd = laneCwd;
      } else {
        if (!sourceCwd) throw new Error(`${provider} session '${sessionId}' has no recoverable cwd and cannot be resumed in place.`);
        runCwd = sourceCwd;
      }
    } else {
      const canFork = provider === "droid" ? await resolveDroidForkAvailable() : summary.capabilities.fork;
      if (!canFork) {
        throw new Error(provider === "droid"
          ? "The installed droid CLI does not support forking (--fork unavailable) — resume the session in its original folder or update droid."
          : `${provider} sessions do not support fork import.`);
      }
      if (provider === "claude") {
        if (!sourceCwd) throw new Error("Claude fork import requires the source session cwd.");
        // Same folder under a different spelling must take the cheap in-place
        // `--fork-session`, not the transplant: transplanting duplicates the
        // whole transcript under a fresh uuid, and a case-sensitive `===` would
        // trigger that on Windows any time the CLI recorded `c:\...` for a lane
        // ADE spells `C:\...`.
        if (!pathsEqual(realishPath(sourceCwd), realishPath(laneCwd))) {
          const transplant = await transplantClaudeSession({
            sessionId,
            sourceCwd,
            targetCwd: laneCwd,
            fork: true,
            configDir: accountPlan.targetConfigHome ?? claudeConfigDir({ env: args.env, homeDir: args.homeDir }),
          });
          launchTargetId = transplant.newSessionId;
          metadataTargetId = transplant.newSessionId;
          transplantedClaude = true;
          runCwd = laneCwd;
        } else {
          metadataTargetId = null;
          runCwd = sourceCwd;
        }
      } else if (provider === "droid" || provider === "codex") {
        metadataTargetId = null;
        runCwd = laneCwd;
      } else if (provider === "opencode" || provider === "pi" || provider === "qwen" || provider === "grok") {
        // These CLIs key a session to the folder it ran in, so the copy is
        // made and run there — a subfolder of the home lane, or the original
        // folder of a session no live lane owns. The policy guard above has
        // already refused a copy into any other lane.
        const label = { opencode: "OpenCode", pi: "Pi", qwen: "Qwen", grok: "Grok" }[provider];
        if (!sourceCwd) throw new Error(`${label} fork import requires the source session cwd.`);
        metadataTargetId = null;
        runCwd = sourceCwd;
      }
    }

    // An explicit permission mode replaces the discovered codex permission
    // triple wholesale; keeping half of each would launch a mix the user never
    // chose. Normalized once so a blank string arriving over IPC counts as "no
    // explicit mode" for both decisions rather than discarding the discovered
    // triple and then falling back to defaults anyway.
    const askedPermissionMode = importArgs.permissionMode?.trim() || null;
    // A CLI started with no mode uses its own settings, which DAEX does not see,
    // so an agent with less than full access always names one.
    const ceiling = importArgs.permissionCeiling;
    const requestedPermissionMode = ceiling && ceiling !== "full-auto"
      ? clampGenericPermissionMode(askedPermissionMode ?? summary.launch?.permissionMode?.trim() ?? "full-auto", ceiling)
      : askedPermissionMode;
    const droidPermissionCeiling = provider === "droid" && ceiling
      ? clampCliNativePermissionModes({ droidPermissionMode: "auto-high" }, ceiling).droidPermissionMode ?? null
      : null;
    if (droidPermissionCeiling === "read-only") {
      throw new Error("Droid opens a saved session in its own mode, so an agent with plan-only access can't open it in a terminal. Import it as a chat.");
    }
    const preserveDiscoveredCodexPermissions = provider === "codex" && requestedPermissionMode == null;
    const overrides: LaunchOverrides = {
      model,
      reasoningEffort: importArgs.reasoningEffort?.trim()
        || summary.launch?.reasoningEffort?.trim()
        || null,
      fastMode: typeof importArgs.fastMode === "boolean"
        ? importArgs.fastMode
        : summary.launch?.fastMode ?? summary.launch?.codexFastMode ?? null,
      // Pi records no mode, and its launch reads "none" as read-only. The
      // person's own Pi settings are what the session ran with.
      permissionMode: (requestedPermissionMode
        || summary.launch?.permissionMode?.trim()
        || (provider === "pi" ? "config-toml" : null)) as TerminalResumeMetadata["launch"]["permissionMode"],
      codexApprovalPolicy: preserveDiscoveredCodexPermissions
        ? summary.launch?.codexApprovalPolicy ?? null
        : null,
      codexSandbox: preserveDiscoveredCodexPermissions
        ? summary.launch?.codexSandbox ?? null
        : null,
      codexConfigSource: preserveDiscoveredCodexPermissions
        ? summary.launch?.codexConfigSource ?? null
        : null,
      ...(droidPermissionCeiling ? { droidPermissionCeiling } : {}),
    };
    const metadata = metadataForImport({
      provider,
      targetId: metadataTargetId,
      originalTargetId: sessionId,
      mode: importArgs.mode,
      overrides,
      // A direct connection still owns the session when its directory
      // happens to match the process's default config home.
      launchIdentity: requestedAccount && accountPlan.launchConfigHome
        ? { dir: accountPlan.launchConfigHome, instanceId: requestedAccount.id }
        : direct || accountPlan.launchConfigHome ? sourceIdentity : harnessHome,
    });
    if (openCode) {
      const identity = {
        ...(openCode.openCodeSelection ? { openCodeSelection: openCode.openCodeSelection } : {}),
        ...(openCode.connectionKeyVersion ? { connectionKeyVersion: openCode.connectionKeyVersion } : {}),
      };
      Object.assign(metadata, identity);
      Object.assign(metadata.launch, identity);
    }
    const userMcp = await resolveTrackedCliUserMcp({
      provider, cwd: runCwd, projectRoot: args.projectRoot, presetEnv: sourcePreset?.env ?? null,
    });
    const resumeOverrides = importArgs.mode === "resume" || directFork
      ? {
          ...overrides,
          ...(provider === "codex" ? { codexComputerUse: await resolveCodexComputerUseMcpConfig() } : {}),
          ...(userMcp ? { userMcp } : {}),
        }
      : null;
    // Keep direct forks as argv too. A model id can itself contain "resume".
    const structuredLaunch = resumeOverrides
      ? buildTrackedCliResumeLaunchCommand(
          directFork ? { ...metadata, targetId: launchTargetId } : metadata,
          resumeOverrides,
          { platform: process.platform, fork: directFork },
        )
      : provider === "droid"
        ? buildTrackedCliResumeLaunchCommand(
            { ...metadata, targetId: launchTargetId },
            overrides,
            { platform: process.platform, fork: true },
          )
        : null;
    if (directFork && provider === "claude" && !transplantedClaude && structuredLaunch) {
      structuredLaunch.args.push("--fork-session");
      structuredLaunch.startupCommand += " --fork-session";
    }
    const startupCommand = directFork && structuredLaunch
      ? structuredLaunch.startupCommand
      : resumeOverrides ? buildTrackedCliResumeCommand(metadata, resumeOverrides)
      : await forkCommandFor({
          provider,
          metadata,
          targetId: launchTargetId,
          overrides: userMcp ? { ...overrides, userMcp } : overrides,
          transplantedClaude,
        });

    // `startupCommand` is the canonical POSIX rendering — what gets persisted and
    // shown. What actually launches has to be argv, because the Windows PTY lands
    // in a shell that does not read POSIX quoting. Droid's resume line is the one
    // shape that is genuinely a shell script rather than a command, so take the
    // platform-aware structured launch when one exists and recover argv from the
    // canonical line otherwise.
    const launchFields = structuredLaunch?.command
      ? {
          command: structuredLaunch.command,
          args: structuredLaunch.args,
          ...(structuredLaunch.env ? { env: structuredLaunch.env } : {}),
        }
      : directShellLaunchForCommandLine(startupCommand);
    // The account's home outranks any inherited env: this terminal exists to
    // resume a transcript that lives there. The preset's own env names the
    // same home and comes last, as on every other launch path.
    const launchEnv: Record<string, string> = {
      ...(launchFields.env ?? {}),
      ...(accountPlan.launchConfigHome && accountProvider
        ? { [PROVIDER_INSTANCE_ENV_KEY[accountProvider]]: accountPlan.launchConfigHome }
        : {}),
      ...(harnessHome && isAdeHarnessHomeProvider(provider)
        ? { [ADE_HARNESS_HOME_ENV_KEY[provider]]: harnessHome.dir }
        : {}),
      ...harnessPresetLaunchEnv(sourcePreset),
    };

    const ptyArgs: PtyCreateArgs = {
      laneId,
      cwd: runCwd,
      // Only a genuinely different folder is "external". A spelling difference
      // is not one, and claiming otherwise loosens a lane containment guard for
      // no reason.
      allowExternalCwd: !pathsEqual(realishPath(runCwd), realishPath(laneCwd)),
      cols: 120,
      rows: 36,
      title: summary?.title ?? `${provider} ${importArgs.mode} ${sessionId.slice(0, 8)}`,
      tracked: true,
      toolType: toolTypeForProvider(provider),
      startupCommand,
      resumeMetadata: metadata,
      ...launchFields,
      ...(Object.keys(launchEnv).length ? { env: launchEnv } : {}),
      // Droid's settings, as data: the PTY host adds DAEX's MCP servers to them.
      ...(structuredLaunch?.droidSettings ? { droidSettings: structuredLaunch.droidSettings } : {}),
    };

    const created = connectionAdmission
      ? await args.ptyService.create(ptyArgs, { connectionAdmission })
      : importArgs.mode === "resume"
        ? await args.ptyService.create(ptyArgs, { restoringCli: true })
        : await args.ptyService.create(ptyArgs);
    importedStore.record({
      provider,
      externalId: sessionId,
      // Only a Claude transplant produces a new provider id ADE knows here; a
      // Codex/Droid CLI fork mints its id inside the launched process.
      targetId: launchTargetId !== sessionId ? launchTargetId : null,
      kind: "cli",
      adeSessionId: created.sessionId,
      mode: importArgs.mode === "fork" ? "fork" : "continue",
    });
    args.logger.info?.("external_sessions.imported_cli", {
      provider,
      sessionId,
      laneId,
      mode: importArgs.mode,
      ptyId: created.ptyId,
      adeSessionId: created.sessionId,
    });
    const session = args.sessionService.get?.(created.sessionId) ?? undefined;
    return {
      kind: "cli",
      sessionId: created.sessionId,
      ptyId: created.ptyId,
      laneId,
      ...(session ? { session } : {}),
    };
  };

  /** Reads the provider's own store; `maxEvents` shrinks the page (the phone asks for fewer). */
  const getDetail = (
    detailArgs: ExternalSessionDetailArgs,
    options: { maxEvents?: number } = {},
  ): Promise<ExternalSessionDetail> => loadExternalSessionDetail(detailArgs, {
    ...options,
    ...(args.homeDir ? { homeDir: args.homeDir } : {}),
    ...(args.env ? { env: args.env } : {}),
  });

  return {
    list,
    importExternalSession,
    import: importExternalSession,
    getDetail,
  };
}

export type ExternalSessionsService = ReturnType<typeof createExternalSessionsService>;
