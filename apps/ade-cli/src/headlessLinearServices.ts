import { randomUUID } from "node:crypto";
import { STEER_NO_LONGER_QUEUED_MESSAGE } from "../../desktop/src/shared/steerOrder";
import { createGithubUpstreamCredential } from "../../desktop/src/main/services/github/githubUpstreamCredential";
import { ACCOUNT_SCOPE_ALL } from "../../desktop/src/shared/accountSettingsScope";
import { GITHUB_CONNECT_MODE_SETTING_KEY } from "../../desktop/src/shared/githubConnectMode";
import { createGithubOriginReader } from "../../desktop/src/main/services/github/gitConfigOrigin";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../../desktop/src/main/services/logging/logger";
import type { AdeDb } from "../../desktop/src/main/services/state/kvDb";
import type { createLaneService } from "../../desktop/src/main/services/lanes/laneService";
import type { createOperationService } from "../../desktop/src/main/services/history/operationService";
import type { createProjectConfigService } from "../../desktop/src/main/services/config/projectConfigService";
import type { createConflictService } from "../../desktop/src/main/services/conflicts/conflictService";
import type { createFileService } from "../../desktop/src/main/services/files/fileService";
import type { createPrService } from "../../desktop/src/main/services/prs/prService";
import type { createLinearClient } from "../../desktop/src/main/services/cto/linearClient";
import type { AccountVaultBridge } from "../../desktop/src/main/services/account/accountVaultBridge";
import type { createLinearIssueTracker } from "../../desktop/src/main/services/cto/linearIssueTracker";
import type { ComputerUseArtifactBrokerService } from "../../desktop/src/main/services/computerUse/computerUseArtifactBrokerService";
import { resolveSmartLinkPreview } from "../../desktop/src/main/services/chat/smartLinkPreviewService";
import type { SmartLinkPreview } from "../../desktop/src/shared/smartLinks";
import {
  getModelById,
  getRuntimeModelRefForDescriptor,
  resolveModelAlias,
} from "../../desktop/src/shared/modelRegistry";
import {
  readCredentialWithState,
  readCredentialWithStateAsync,
} from "../../desktop/src/main/services/github/credentialReadState";
import type {
  GitHubStatus,
  CtoAttentionState,
  CtoNeedsSnapshot,
} from "../../desktop/src/shared/types";
import {
  createGithubService,
  type GitHubCliAuthResult,
  type GithubCliLogin,
  type GithubPatStorage,
  type GithubService,
  type GithubStatusLookup,
  type GithubStatusReader,
} from "../../desktop/src/main/services/github/githubService";
import type { GitHubRelaySecretReader } from "../../desktop/src/main/services/github/githubRelayConfig";
import { runWithCaller, startSharedWork } from "../../desktop/src/main/services/runtime/callerScope";
import { createBrainLogger } from "./services/runtime/brainLogger";
import { githubCliLoginEnv, githubCliOnlyFromCache } from "../../desktop/src/main/services/github/githubConnectMode";
import { brainLogPath, resolveMachineAdeDir } from "./services/projects/machineLayout";
import type { AdeRuntimePaths } from "./bootstrap";
import type { HeadlessLinearCredentialService } from "./services/linear/headlessLinearCredentialService";
import { EncryptedFileCredentialStore } from "./services/credentials/credentialStore";
import { ghConfigDir } from "./services/credentials/ghConfigDir";
import { createExpiringPromiseCache } from "../../desktop/src/shared/expiringPromiseCache";
import { runReapedCommand } from "../../desktop/src/main/services/shared/runReapedCommand";
import { createFailureBackoff } from "../../desktop/src/shared/failureBackoff";
import {
  GITHUB_CREDENTIAL_CACHE_TTL_MS,
  GITHUB_STATUS_CACHE_TTL_MS,
} from "../../desktop/src/shared/githubOperationCredential";
import { githubCredentialInventoryKey } from "../../desktop/src/main/services/github/githubCredentialHealth";
import {
  GH_AUTH_TOKEN_TIMEOUT_MS,
  parseGhAuthTokenMetadata,
  parseGhHostsFileToken,
} from "../../desktop/src/main/services/github/ghCliAuth";
import { resolveExecutableFromKnownLocations } from "../../desktop/src/main/services/ai/cliExecutableResolver";
import type { GithubAuthTelemetryCapture } from "../../desktop/src/main/services/analytics/githubAuthTelemetry";
import { BRAND } from "../../desktop/src/shared/brand";

export type HeadlessGitHubService = GithubService;

type HeadlessAgentChatSession = {
  id: string;
  sessionId: string;
  laneId: string;
  provider: "codex";
  model: string;
  modelId: string;
  title: string | null;
  status: "idle" | "ended";
  startedAt: string;
  endedAt: string | null;
  createdAt: string;
  lastActivityAt: string;
  lastOutputPreview: string | null;
  summary: string | null;
  identityKey?: string;
  reasoningEffort?: string | null;
  permissionMode?: string;
};

type HeadlessTranscriptEntry = {
  role: "user" | "assistant";
  text: string;
  timestamp: string;
};

type HeadlessAgentChatMessageKind =
  | "auto"
  | "queue"
  | "wake"
  | "interrupt-replace";

type HeadlessAgentChatMessageArgs = {
  sessionId: string;
  text: string;
  kind?: HeadlessAgentChatMessageKind;
};

export type HeadlessLinearDeps = {
  getMachineKey?: () => string | null | undefined;
  projectRoot: string;
  adeDir: string;
  /** The project's folder in DAEX's home (`projectHome.ts`). */
  settingsDir: string;
  paths: AdeRuntimePaths;
  projectId: string;
  db: AdeDb;
  logger: Logger;
  projectConfigService: ReturnType<typeof createProjectConfigService>;
  laneService: ReturnType<typeof createLaneService>;
  operationService: ReturnType<typeof createOperationService>;
  conflictService: ReturnType<typeof createConflictService>;
  openExternal?: (url: string) => Promise<void>;
  onGitHubStatusChanged?: (status: GitHubStatus) => void;
  getAccountAccessToken?: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  getAccountVault?: () => AccountVaultBridge | null | undefined;
  getAccountUserId?: () => string | null;
  /** See `absentAccountUserId`. */
  getAbsentAccountUserId?: () => string | null | undefined;
  getAccountSetting?: (scope: string, key: string) => unknown;
  productAnalyticsService?: GithubAuthTelemetryCapture | null;
  /** The account directory address, for the account's GitHub App sign-in. */
  getAccountDirectoryBaseUrl?: () => string | null;
  getDeviceId?: () => string | null;
  refreshDefaultBranchAfterMerge?: (baseBranch: string) => Promise<void>;
  /** A PR entered or left the hot-refresh set; wakes the PR poller, as desktop main does. */
  onPrHotRefreshChanged?: () => void;
};

export type HeadlessLinearServices = {
  githubService: HeadlessGitHubService;
  linearCredentialService: HeadlessLinearCredentialService;
  linearClient: ReturnType<typeof createLinearClient>;
  linearIssueTracker: ReturnType<typeof createLinearIssueTracker>;
  fileService: ReturnType<typeof createFileService>;
  prService: ReturnType<typeof createPrService>;
  agentChatService: {
    resolveSmartLinkPreview: (args: { url: string }) => Promise<SmartLinkPreview | null>;
    listSessions: () => Promise<HeadlessAgentChatSession[]>;
    getSessionSummary: (
      sessionId: string,
    ) => Promise<Record<string, unknown> | null>;
    /** Mirrors the desktop chat service so `cto_state.getAttention` resolves headlessly. */
    getCtoAttention: () => Promise<CtoAttentionState>;
    /** Mirrors the desktop chat service so `cto_state.getNeeds` resolves headlessly. */
    getCtoNeeds: () => Promise<CtoNeedsSnapshot>;
    getChatTranscript: (args: {
      sessionId: string;
      limit?: number;
      maxChars?: number;
    }) => Promise<{
      sessionId: string;
      entries: Array<{
        role: "user" | "assistant";
        text: string;
        timestamp: string;
      }>;
      truncated: boolean;
      totalEntries: number;
    }>;
    getChatTranscriptPage: (args: {
      sessionId: string;
      beforeOffset?: number;
      limit?: number;
      maxChars?: number;
      signal?: AbortSignal;
    }) => Promise<{
      sessionId: string;
      entries: Array<{
        role: "user" | "assistant";
        text: string;
        timestamp: string;
      }>;
      truncated: boolean;
      totalEntries: number;
      nextCursor: number | null;
      cursorKind: "index";
    }>;
    createSession: (args: {
      laneId: string;
      title?: string;
    }) => Promise<HeadlessAgentChatSession>;
    updateSession: (args: {
      sessionId: string;
      title?: string | null;
    }) => Promise<HeadlessAgentChatSession>;
    sendMessage: (args: { sessionId: string; text: string }) => Promise<void>;
    messageSession: (args: HeadlessAgentChatMessageArgs) => Promise<{
      sessionId: string;
      kind: HeadlessAgentChatMessageKind;
      routedAction: "sendMessage" | "steer" | "interrupt-replace";
      statusBefore: HeadlessAgentChatSession["status"];
      awaitingInputBefore: false;
      delivery: "sent" | "delivered" | "queued";
      steerId?: string;
      queued?: boolean;
    }>;
    steer: (args: { sessionId: string; text: string }) => Promise<{
      steerId: string;
      queued: boolean;
      reason?: "queue_full";
    }>;
    interrupt: (args: { sessionId: string }) => Promise<void>;
    /**
     * Mirrors the desktop chat service so the CTO operator tools
     * (`cancelSteer`) and the `chat.cancelSteer` sync command resolve
     * headlessly instead of throwing "not a function".
     */
    cancelSteer: (args: {
      sessionId: string;
      steerId: string;
      requireQueued?: boolean;
    }) => Promise<void>;
    /** Headless runs spawn no sub-agents; kept so `chat.listSubagents` answers. */
    listSubagents: (args: { sessionId: string }) => Promise<never[]>;
    /** Headless runs never raise approval requests; kept so callers get a real error. */
    approveToolUse: (args: {
      sessionId: string;
      itemId: string;
      decision: "accept" | "accept_for_session" | "decline" | "cancel";
      responseText?: string | null;
    }) => Promise<void>;
    resumeSession: (args: {
      sessionId: string;
    }) => Promise<HeadlessAgentChatSession>;
    dispose: (args: { sessionId: string }) => Promise<void>;
    ensureIdentitySession: (args: {
      identityKey: string;
      laneId: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      reuseExisting?: boolean;
      permissionMode?: string;
    }) => Promise<HeadlessAgentChatSession>;
    setComputerUseArtifactBrokerService: (
      svc: ComputerUseArtifactBrokerService,
    ) => void;
  };
  dispose: () => void;
};

/**
 * gh's file-based credential store. The launchd brain has a minimal PATH (no
 * Homebrew) and spawning bare "gh" fails silently, which left every headless
 * GitHub call reporting "auth missing" while the desktop worked — reading
 * hosts.yml directly is the only auth path that is reliable headless.
 * Handles both layouts: host-level `oauth_token:` and the newer nested
 * `users:<login>:oauth_token:`.
 */
function readGhHostsFileToken(): string | null {
  try {
    const raw = fs.readFileSync(path.join(ghConfigDir(), "hosts.yml"), "utf8");
    return parseGhHostsFileToken(raw);
  } catch {
    // No hosts.yml (keychain-stored creds or gh absent) — fall through.
  }
  return null;
}

async function readGhHostsFileTokenAsync(): Promise<string | null> {
  try {
    const raw = await fs.promises.readFile(path.join(ghConfigDir(), "hosts.yml"), "utf8");
    return parseGhHostsFileToken(raw);
  } catch {
    // No hosts.yml (keychain-stored creds or gh absent) — fall through.
  }
  return null;
}

async function resolveGhCliPathAsync(): Promise<string> {
  const resolved = resolveExecutableFromKnownLocations("gh");
  if (resolved?.path) return resolved.path;
  const candidates = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"];
  for (const candidate of candidates) {
    try {
      await fs.promises.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return "gh";
}

function runCommandAsync(
  executable: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; timeoutSignal?: "SIGKILL" | "SIGTERM" },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  // Reaped: `gh` leaves its keychain helper behind when the keychain hangs.
  // On Windows this runs off the event loop; `gh auth token` runs here (at most
  // every 30 s), and a spawn on the loop blocked it ~120 ms each time.
  return runReapedCommand(executable, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    timeoutSignal: options.timeoutSignal,
    maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
  }).then(({ exitCode, stdout, stderr, error }) => ({
    exitCode: error ? 1 : exitCode ?? 1,
    stdout,
    stderr: stderr || (error ? error.message : ""),
  }));
}

/**
 * `gh auth token` that keeps failing is a sign-in problem, not a blip: with a
 * locked keychain every attempt opens another password dialog and leaves
 * another stuck helper. Failures back off from 30 s to 15 min and return the
 * last failure meanwhile. Signing in or out of gh (a `hosts.yml` rewrite) or a
 * forced status refresh clears the wait.
 */
const ghAuthFailureBackoff = createFailureBackoff({ baseMs: 30_000, maxMs: 15 * 60_000 });
let lastGhAuthFailure: GitHubCliAuthResult | null = null;
let lastGhAuthResult: { result: GitHubCliAuthResult; at: number } | null = null;
let ghAuthBackoffSignature: string | null = null;

/** A changed hosts.yml (a gh sign-in or sign-out) ends the wait. */
function noteGhHostsSignature(signature: string): void {
  if (signature === ghAuthBackoffSignature) return;
  ghAuthBackoffSignature = signature;
  ghAuthFailureBackoff.reset();
  lastGhAuthResult = null;
}

function noteGhAuthResult(result: GitHubCliAuthResult): GitHubCliAuthResult {
  lastGhAuthResult = { result, at: Date.now() };
  if (result.token) {
    ghAuthFailureBackoff.reset();
    lastGhAuthFailure = null;
  } else {
    ghAuthFailureBackoff.recordFailure();
    lastGhAuthFailure = result;
  }
  return result;
}

function ghAuthToken(): GitHubCliAuthResult {
  if (process.env.ADE_DISABLE_GH_AUTH_FALLBACK === "1") {
    return { token: null, ghCliPath: null, ghAuthError: null };
  }
  // Only returns a non-expiring plaintext `oauth_token` when `hosts.yml` has
  // no `refreshable_oauth_token` entry; expiring and keyring logins always
  // fall through to `gh auth token`.
  const hostsToken = readGhHostsFileToken();
  if (hostsToken) {
    return { token: hostsToken, ghCliPath: null, ghAuthError: null };
  }
  noteGhHostsSignature(readGhHostsFileSignatureSync());
  if (lastGhAuthFailure && !ghAuthFailureBackoff.canAttempt()) return lastGhAuthFailure;
  // Never spawn `gh auth token` synchronously on the Brain event loop (blocks
  // up to 5 s on Windows and cannot reap a stuck keychain helper). Reuse the
  // cached async answer and refresh asynchronously off the loop when cold or stale.
  if (lastGhAuthResult) {
    if (Date.now() - lastGhAuthResult.at >= GITHUB_CREDENTIAL_CACHE_TTL_MS) {
      void ghAuthTokenAsync().catch(() => undefined);
    }
    return lastGhAuthResult.result;
  }
  void ghAuthTokenAsync().catch(() => undefined);
  return { token: null, ghCliPath: null, ghAuthError: null };
}

/**
 * One `gh` lookup per {@link GITHUB_CREDENTIAL_CACHE_TTL_MS} for the whole
 * brain, shared by every project's GitHub service. The TTL starts when a
 * lookup begins.
 *
 * Every GitHub request, status read and background-pause check builds a
 * credential inventory, and each build asked `gh auth token` again. With the
 * token in the macOS keychain that is a `gh` process plus a `security` process
 * (about 55 ms of CPU) roughly every 1.5 s on an idle brain. The cache is keyed
 * on `hosts.yml` as well, which `gh auth login` and `gh auth logout` rewrite,
 * so signing in or out of `gh` takes effect on the next read, not after the TTL.
 */
async function readGhHostsFileSignatureAsync(): Promise<string> {
  try {
    const stat = await fs.promises.stat(path.join(ghConfigDir(), "hosts.yml"));
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

function readGhHostsFileSignatureSync(): string {
  try {
    const stat = fs.statSync(path.join(ghConfigDir(), "hosts.yml"));
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

/** Drops the shared `gh` lookup, for a forced GitHub status refresh. */
function clearGhAuthTokenCache(): void {
  ghAuthTokenCache.clear();
  ghAuthFailureBackoff.reset();
  lastGhAuthResult = null;
}

async function ghAuthTokenAsync(): Promise<GitHubCliAuthResult> {
  if (process.env.ADE_DISABLE_GH_AUTH_FALLBACK === "1") {
    return { token: null, ghCliPath: null, ghAuthError: null };
  }
  const signature = await readGhHostsFileSignatureAsync();
  noteGhHostsSignature(signature);
  return await ghAuthTokenCache.read(signature);
}

async function readGhAuthTokenUncachedAsync(): Promise<GitHubCliAuthResult> {
  // Only returns a non-expiring plaintext `oauth_token` when `hosts.yml` has
  // no `refreshable_oauth_token` entry; expiring and keyring logins always
  // fall through to `gh auth token` so `gh` refreshes them itself.
  const hostsToken = await readGhHostsFileTokenAsync();
  if (hostsToken) {
    return { token: hostsToken, ghCliPath: null, ghAuthError: null };
  }
  if (lastGhAuthFailure && !ghAuthFailureBackoff.canAttempt()) return lastGhAuthFailure;
  const ghCliPath = await resolveGhCliPathAsync();
  // Always github.com: without --hostname, gh picks GH_HOST, so a person
  // signed in to a GitHub Enterprise host would hand ADE that host's token.
  // Polite SIGTERM on timeout so `gh` v2.108+ is never SIGKILL'd mid-refresh.
  const result = await runCommandAsync(ghCliPath, ["auth", "token", "--hostname", "github.com"], {
    timeoutMs: GH_AUTH_TOKEN_TIMEOUT_MS,
    timeoutSignal: "SIGTERM",
    maxBuffer: 64 * 1024,
    env: githubCliLoginEnv(),
  });
  const token = result.exitCode === 0 ? result.stdout.trim() : "";
  if (token) {
    const meta = parseGhAuthTokenMetadata(result.stderr);
    return noteGhAuthResult({ token, ghCliPath, ghAuthError: null, expiring: meta.expiring, tokenExpiresAt: meta.expiresAt });
  }
  return noteGhAuthResult({
    token: null,
    ghCliPath,
    ghAuthError: result.stderr.trim()
      || "GitHub CLI is installed, but `gh auth token` did not return a token.",
  });
}

const ghAuthTokenCache = createExpiringPromiseCache<GitHubCliAuthResult>({
  ttlMs: GITHUB_CREDENTIAL_CACHE_TTL_MS,
  build: readGhAuthTokenUncachedAsync,
});

/**
 * The machine-scoped sink the daemon's GitHub request accounting writes to.
 *
 * `createHeadlessGitHubService` is handed a project logger — and in the
 * multi-project RPC server, a no-op one — but a GitHub quota is a fact about
 * this computer's credentials, so the summary belongs in `brain.jsonl` next to
 * the rest of the machine's operational record. Opened lazily and only once,
 * mirroring how the daemon builds it in `cli.ts`.
 */
let sharedBrainRequestAccountingLogger: Logger | null = null;

function getBrainRequestAccountingLogger(): Logger {
  if (!sharedBrainRequestAccountingLogger) {
    sharedBrainRequestAccountingLogger = createBrainLogger(
      brainLogPath(),
    );
  }
  return sharedBrainRequestAccountingLogger;
}

/** The brain's copy of the pasted GitHub token: the encrypted machine credential file. */
function createHeadlessGithubPatStorage(credentialStore: EncryptedFileCredentialStore): GithubPatStorage {
  const tokenKey = "github.token.v1";
  let tokenOverride: string | null = null;
  // An undecryptable store returns an EMPTY view instead of throwing, so without
  // this a remote runtime reports a corrupted store as "GitHub was never
  // connected" — identical to a fresh install. See GitHubStatus.credentialStoreUnreadable.
  let storeUnreadable = false;
  // A write that landed re-sealed the store with a key this process holds, so
  // whatever made the previous read unreadable no longer applies.
  const written = (): void => {
    storeUnreadable = false;
  };
  return {
    read() {
      if (tokenOverride != null) return tokenOverride;
      const read = readCredentialWithState(credentialStore, tokenKey);
      storeUnreadable = read.unreadable;
      return read.value;
    },
    async readWithState() {
      if (tokenOverride != null) return { token: tokenOverride, storeUnreadable };
      const read = await readCredentialWithStateAsync(credentialStore, tokenKey);
      storeUnreadable = read.unreadable;
      return { token: read.value, storeUnreadable };
    },
    peek: () => readCredentialWithState(credentialStore, tokenKey).value,
    save(token) {
      tokenOverride = token;
      credentialStore.setSync(tokenKey, token);
      written();
    },
    remove() {
      tokenOverride = null;
      credentialStore.deleteSync(tokenKey);
      written();
    },
    forget() {
      const previous = tokenOverride;
      tokenOverride = null;
      return previous;
    },
    decryptionFailed: () => storeUnreadable,
  };
}

function createHeadlessGithubCliLogin(provider: (() => GitHubCliAuthResult) | null | undefined): GithubCliLogin {
  return {
    async read(options) {
      if (provider) return provider();
      if (options?.fresh) clearGhAuthTokenCache();
      return await ghAuthTokenAsync();
    },
    peekToken: () => (provider?.() ?? ghAuthToken()).token,
    expiring: () => lastGhAuthResult?.result.expiring ?? null,
    credentialsChanged(cause) {
      // The account's copy of a `gh` login leaves this machine's own lookup
      // cached, so a vault change starts no `gh` process.
      if (cause !== "account-gh") clearGhAuthTokenCache();
    },
  };
}

/** One lookup for each set of credentials and repository, shared by every caller that waits for it. */
function createHeadlessGithubStatusReader(lookup: GithubStatusLookup): GithubStatusReader {
  type Running = { generation: number; promise: Promise<GitHubStatus>; join(): Promise<GitHubStatus> };
  let cached: { status: GitHubStatus; at: number; binding: string } | null = null;
  let generation = 0;
  let running: (Running & { binding: string }) | null = null;
  let runningForced: Running | null = null;
  const invalidate = (): void => {
    cached = null;
    generation += 1;
  };

  const readOnce = async (forceRefresh: boolean, startGeneration: number): Promise<GitHubStatus> => {
    const input = await lookup.readInput(forceRefresh);
    const { repo } = input.origin;
    const binding = `${githubCredentialInventoryKey(input.inventory.candidates)}:${repo?.owner ?? ""}/${repo?.name ?? ""}`;
    if (!forceRefresh && cached?.binding === binding && Date.now() - cached.at < GITHUB_STATUS_CACHE_TTL_MS) {
      const kept = lookup.refreshCached(cached.status, input);
      if (kept) return kept;
      cached = null;
    }
    if (!forceRefresh && running?.generation === startGeneration && running.binding === binding) {
      return await running.join();
    }
    const shared = startSharedWork(() => lookup.compute(input));
    const current = { ...shared, generation: startGeneration, binding };
    if (!forceRefresh) running = current;
    try {
      const status = await shared.promise;
      if (generation === startGeneration) cached = { status, at: Date.now(), binding };
      lookup.reportAuthMethod(status);
      return status;
    } finally {
      if (running === current) running = null;
    }
  };

  return {
    cached: () => cached?.status ?? null,
    invalidate,
    async read(options) {
      if (runningForced?.generation === generation) return await runningForced.join();
      // Shared and cached: the lookup runs to its end whoever stopped waiting
      // (`startSharedWork`), so an abandoned caller never caches a failure.
      if (!options.forceRefresh) {
        return await runWithCaller({ signal: null }, () => readOnce(false, generation));
      }
      invalidate();
      lookup.forgetInventory();
      clearGhAuthTokenCache();
      lookup.clearAccountAppNegative();
      const startGeneration = generation;
      const current = { ...startSharedWork(() => readOnce(true, startGeneration)), generation: startGeneration };
      runningForced = current;
      try {
        return await current.promise;
      } finally {
        if (runningForced === current) runningForced = null;
      }
    },
  };
}

/** The brain's GitHub service: the desktop app's own service, with no Electron. */
export function createHeadlessGitHubService(
  projectRoot: string,
  logger: Logger,
  options: {
    onStatusChanged?: (status: GitHubStatus) => void;
    githubRelaySecretReader?: GitHubRelaySecretReader | null;
    getAccountAccessToken?: ((options?: { forceRefresh?: boolean }) => Promise<string | null>) | null;
    ghAuthTokenProvider?: (() => GitHubCliAuthResult) | null;
    fetchImpl?: typeof fetch;
    /** For a pasted token to follow the owner's ADE account to their other machines. */
    getAccountVault?: () => AccountVaultBridge | null | undefined;
    getAccountUserId?: () => string | null;
    getAccountSetting?: (scope: string, key: string) => unknown;
    productAnalyticsService?: GithubAuthTelemetryCapture | null;
    /**
     * The account directory address. With the account token and user id, it
     * turns on the account's GitHub App sign-in (`account_app`).
     */
    getAccountDirectoryBaseUrl?: (() => string | null | undefined) | null;
    /** Resolves the account project ID (`ap_...`) for DAEX -> GitHub publish move endpoints. */
    resolveAccountProjectId?: ((daexSlug?: string | null) => Promise<string | null> | string | null) | null;
    /** Optional machine key for publish confirm-computer calls. */
    getMachineKey?: (() => string | null | undefined) | null;
    /** Leaves out the person's DAEX Upstream sign-in, for a caller that treats it apart. */
    withoutUpstream?: boolean;
  } = {},
): HeadlessGitHubService {
  const originReader = createGithubOriginReader(projectRoot, logger, 2_000);
  const credentialStore = new EncryptedFileCredentialStore();
  let credentialRevision = 0;
  return createGithubService({
    logger,
    projectRoot,
    clientKind: "cli",
    userAgent: "ade-cli",
    apiHeaders: {},
    fetchGithub: (input, init) => (options.fetchImpl ?? fetch)(input, init),
    fetchImpl: options.fetchImpl,
    machineLogger: getBrainRequestAccountingLogger,
    rules: { userQuotaIsShared: false, namesUnreachableCause: false, failureCarriesBody: false },
    messages: {
      authMissing: "GitHub auth missing. Set ADE_GITHUB_TOKEN/GITHUB_TOKEN, run `gh auth login -h github.com -s repo -s workflow`, or add a PAT in Settings.",
      writeAuthMissing: "GitHub write access is unavailable. Set ADE_GITHUB_TOKEN/GITHUB_TOKEN, connect GitHub CLI, or add a PAT in Settings.",
    },
    cliOnly: options.getAccountSetting
      ? () => options.getAccountSetting?.(ACCOUNT_SCOPE_ALL, GITHUB_CONNECT_MODE_SETTING_KEY) === "cli_only"
      : githubCliOnlyFromCache(resolveMachineAdeDir(), options.getAccountUserId),
    originReader,
    credentialStore,
    pat: createHeadlessGithubPatStorage(credentialStore),
    gh: createHeadlessGithubCliLogin(options.ghAuthTokenProvider),
    // A cloud computer's last answer, when the account keeps no other GitHub
    // login (githubUpstreamCredential.ts).
    upstream: createGithubUpstreamCredential({
      ...options,
      ...(options.withoutUpstream ? { getAccountAccessToken: null } : {}),
      readRepo: async () => (await originReader.read()).repo,
      logger,
    }),
    keepsWholeInventory: false,
    credentialRevision: {
      current: () => credentialRevision,
      bump: () => {
        credentialRevision += 1;
      },
    },
    createStatusReader: createHeadlessGithubStatusReader,
    runGh: async (ghArgs, runOptions) => {
      const result = await runCommandAsync(await resolveGhCliPathAsync(), ghArgs, {
        cwd: runOptions.cwd,
        timeoutMs: runOptions.timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      if (result.exitCode !== 0) {
        throw new Error(result.stderr.trim() || `gh ${ghArgs.slice(0, 2).join(" ")} failed (exit ${result.exitCode}).`);
      }
      return result.stdout;
    },
    githubRelaySecretReader: options.githubRelaySecretReader,
    getAccountAccessToken: options.getAccountAccessToken,
    getAccountVault: options.getAccountVault,
    getAccountUserId: options.getAccountUserId,
    getAccountDirectoryBaseUrl: options.getAccountDirectoryBaseUrl,
    getMachineKey: options.getMachineKey,
    resolveAccountProjectId: options.resolveAccountProjectId,
    productAnalyticsService: options.productAnalyticsService,
    onStatusChanged: options.onStatusChanged,
  });
}

export function createHeadlessAgentChatService(
  projectRoot: string,
  githubService: HeadlessGitHubService,
  linearIssueTracker: ReturnType<typeof createLinearIssueTracker>,
): HeadlessLinearServices["agentChatService"] {
  const sessions = new Map<string, HeadlessAgentChatSession>();
  const identitySessionIds = new Map<string, string>();
  const transcripts = new Map<string, HeadlessTranscriptEntry[]>();

  const HEADLESS_MODEL_ID = "openai/gpt-5.6-sol";

  const clipText = (value: string, maxChars: number): string => {
    const trimmed = value.trim();
    if (trimmed.length <= maxChars) return trimmed;
    return `${trimmed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
  };

  const defaultTitle = (identityKey?: string): string => {
    if (identityKey === "cto") return "CTO Headless Session";
    if (identityKey) return "Headless Employee Session";
    return "Headless Work Chat";
  };

  const defaultSummary = (identityKey?: string): string =>
    identityKey
      ? `Headless ${BRAND.NAME} session for ${identityKey}. Automatic agent execution is not available in this runtime.`
      : `Headless ${BRAND.NAME} chat session. Automatic agent execution is not available in this runtime.`;

  const resolveHeadlessModel = (
    modelId?: string | null,
  ): { modelId: string; model: string } => {
    const requested = modelId?.trim() || HEADLESS_MODEL_ID;
    const descriptor = getModelById(requested) ?? resolveModelAlias(requested);
    if (descriptor) {
      return {
        modelId: descriptor.id,
        model: getRuntimeModelRefForDescriptor(descriptor),
      };
    }
    return {
      modelId: requested,
      model: requested,
    };
  };

  const ensureTranscript = (sessionId: string): HeadlessTranscriptEntry[] => {
    const existing = transcripts.get(sessionId);
    if (existing) return existing;
    const created: HeadlessTranscriptEntry[] = [];
    transcripts.set(sessionId, created);
    return created;
  };

  const ensureSession = (args: {
    sessionId?: string;
    laneId: string;
    title?: string | null;
    identityKey?: string;
    modelId?: string | null;
    reasoningEffort?: string | null;
    permissionMode?: string;
    status?: "idle" | "ended";
    endedAt?: string | null;
  }): HeadlessAgentChatSession => {
    const sessionId = args.sessionId?.trim() || `chat-${randomUUID()}`;
    const now = new Date().toISOString();
    const resolvedModel = resolveHeadlessModel(args.modelId);
    const existing = sessions.get(sessionId);
    if (existing) {
      const updated = {
        ...existing,
        laneId: existing.laneId || args.laneId,
        title: args.title?.trim() || existing.title,
        model: resolvedModel.model,
        modelId: resolvedModel.modelId,
        status: args.status ?? existing.status,
        endedAt: args.endedAt === undefined ? existing.endedAt : args.endedAt,
        identityKey: args.identityKey ?? existing.identityKey,
        reasoningEffort:
          args.reasoningEffort ?? existing.reasoningEffort ?? null,
        permissionMode: args.permissionMode ?? existing.permissionMode,
        summary:
          existing.summary ??
          defaultSummary(args.identityKey ?? existing.identityKey),
        lastActivityAt: now,
      };
      sessions.set(sessionId, updated);
      ensureTranscript(sessionId);
      if (updated.identityKey) {
        identitySessionIds.set(updated.identityKey, sessionId);
      }
      return updated;
    }
    const created: HeadlessAgentChatSession = {
      id: sessionId,
      sessionId,
      laneId: args.laneId,
      provider: "codex",
      model: resolvedModel.model,
      modelId: resolvedModel.modelId,
      title: args.title?.trim() || defaultTitle(args.identityKey),
      status: args.status ?? "idle",
      startedAt: now,
      endedAt: args.endedAt ?? null,
      createdAt: now,
      lastActivityAt: now,
      lastOutputPreview: null,
      summary: defaultSummary(args.identityKey),
      ...(args.identityKey ? { identityKey: args.identityKey } : {}),
      ...(args.reasoningEffort !== undefined
        ? { reasoningEffort: args.reasoningEffort }
        : {}),
      ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
    };
    sessions.set(sessionId, created);
    ensureTranscript(sessionId);
    if (created.identityKey) {
      identitySessionIds.set(created.identityKey, sessionId);
    }
    return created;
  };

  const appendUserMessage = (args: {
    sessionId: string;
    text: string;
  }): HeadlessAgentChatSession | null => {
    const sessionId = args.sessionId.trim();
    const existing = sessions.get(sessionId);
    if (!existing) return null;
    const now = new Date().toISOString();
    ensureTranscript(sessionId).push({
      role: "user",
      text: args.text,
      timestamp: now,
    });
    const updated = {
      ...existing,
      lastActivityAt: now,
    };
    sessions.set(sessionId, updated);
    return updated;
  };

  const touchSession = (sessionId: string): void => {
    const trimmedSessionId = sessionId.trim();
    const existing = sessions.get(trimmedSessionId);
    if (!existing) return;
    sessions.set(trimmedSessionId, {
      ...existing,
      lastActivityAt: new Date().toISOString(),
    });
  };

  const normalizeMessageKind = (
    kind: HeadlessAgentChatMessageKind | undefined,
  ): HeadlessAgentChatMessageKind => {
    if (kind == null || kind === "auto") return "auto";
    if (kind === "queue" || kind === "wake" || kind === "interrupt-replace") {
      return kind;
    }
    throw new Error(`Unsupported chat message kind: ${String(kind)}`);
  };

  const steerMessage = (args: { sessionId: string; text: string }) => {
    appendUserMessage(args);
    return {
      steerId: `steer-${randomUUID()}`,
      queued: false,
    };
  };

  return {
    resolveSmartLinkPreview: ({ url }: { url: string }) => resolveSmartLinkPreview({
      url,
      githubService,
      linearIssueTracker,
    }),
    async listSessions() {
      return Array.from(sessions.values()).sort(
        (left, right) =>
          Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt),
      );
    },
    async getSessionSummary(sessionId: string) {
      return sessions.get(sessionId.trim()) ?? null;
    },
    async getCtoAttention() {
      // The `cto_state.getAttention` action calls this unconditionally
      // (`runtime.agentChatService?.getCtoAttention()` only guards a null
      // service, not a missing method), so the headless runtime must answer or
      // `ade actions run cto_state.getAttention` throws a TypeError. Headless
      // sessions never block on user input — there is no turn loop to block —
      // so "not waiting" is the truthful answer, not a placeholder.
      return { status: "idle", awaitingInput: false, since: null };
    },
    async getCtoNeeds() {
      // Headless sessions start no children, so nothing waits on the person.
      return { needs: [] };
    },
    async getChatTranscript({
      sessionId,
      limit,
      maxChars,
    }: {
      sessionId: string;
      limit?: number;
      maxChars?: number;
    }) {
      const safeLimit = Math.max(1, Math.min(500, Math.floor(limit ?? 100)));
      const safeMaxChars = Math.max(
        32,
        Math.min(20_000, Math.floor(maxChars ?? 4_000)),
      );
      const source = ensureTranscript(sessionId.trim());
      const entries = source.slice(-safeLimit).map((entry) => ({
        ...entry,
        text: clipText(entry.text, safeMaxChars),
      }));
      return {
        sessionId,
        entries,
        truncated:
          source.length > entries.length ||
          entries.some((entry) => entry.text.length >= safeMaxChars),
        totalEntries: source.length,
      };
    },
    async getChatTranscriptPage({
      sessionId,
      beforeOffset,
      limit,
      maxChars,
      signal,
    }: {
      sessionId: string;
      beforeOffset?: number;
      limit?: number;
      maxChars?: number;
      signal?: AbortSignal;
    }) {
      signal?.throwIfAborted();
      const source = ensureTranscript(sessionId.trim());
      const safeLimit = Math.max(1, Math.min(1_000, Math.floor(limit ?? 200)));
      const safeMaxChars = Math.max(
        200,
        Math.min(2_000_000, Math.floor(maxChars ?? 600_000)),
      );
      const end = Math.max(
        0,
        Math.min(
          source.length,
          typeof beforeOffset === "number" && Number.isFinite(beforeOffset)
            ? Math.floor(beforeOffset)
            : source.length,
        ),
      );
      const byLimit = source.slice(Math.max(0, end - safeLimit), end);
      const newestFirst: typeof byLimit = [];
      let remainingChars = safeMaxChars;
      let contentTruncated = false;
      for (let index = byLimit.length - 1; index >= 0; index -= 1) {
        signal?.throwIfAborted();
        const entry = byLimit[index]!;
        if (remainingChars <= 0) {
          contentTruncated = true;
          break;
        }
        if (entry.text.length > remainingChars) contentTruncated = true;
        newestFirst.push({
          ...entry,
          text: clipText(entry.text, remainingChars),
        });
        remainingChars -= Math.min(entry.text.length, remainingChars);
      }
      const entries = newestFirst.reverse();
      const nextCursor = end - entries.length;
      return {
        sessionId,
        entries,
        truncated: nextCursor > 0 || contentTruncated || entries.length < byLimit.length,
        totalEntries: source.length,
        nextCursor: nextCursor > 0 ? nextCursor : null,
        cursorKind: "index" as const,
      };
    },
    async createSession(args: { laneId: string; title?: string }) {
      return ensureSession({ laneId: args.laneId, title: args.title });
    },
    async updateSession(args: { sessionId: string; title?: string | null }) {
      const existing =
        sessions.get(args.sessionId) ??
        ensureSession({ sessionId: args.sessionId, laneId: "lane-headless" });
      return ensureSession({
        sessionId: existing.id,
        laneId: existing.laneId,
        title: args.title ?? existing.title,
      });
    },
    async sendMessage(args: { sessionId: string; text: string }) {
      appendUserMessage(args);
    },
    async messageSession(args: HeadlessAgentChatMessageArgs) {
      const sessionId = args.sessionId.trim();
      const statusBefore = sessions.get(sessionId)?.status ?? "idle";
      const kind = normalizeMessageKind(args.kind);
      if (kind === "queue") {
        const result = steerMessage({ sessionId, text: args.text });
        return {
          sessionId,
          kind,
          routedAction: "steer",
          statusBefore,
          awaitingInputBefore: false,
          delivery: "queued",
          steerId: result.steerId,
          queued: true,
        };
      }
      if (kind === "interrupt-replace") {
        touchSession(sessionId);
        appendUserMessage({ sessionId, text: args.text });
        return {
          sessionId,
          kind,
          routedAction: "interrupt-replace",
          statusBefore,
          awaitingInputBefore: false,
          delivery: "sent",
        };
      }
      appendUserMessage({ sessionId, text: args.text });
      return {
        sessionId,
        kind,
        routedAction: "sendMessage",
        statusBefore,
        awaitingInputBefore: false,
        delivery: "sent",
      };
    },
    async steer(args: { sessionId: string; text: string }) {
      return steerMessage(args);
    },
    async interrupt(args: { sessionId: string }) {
      touchSession(args.sessionId);
    },
    async cancelSteer(args: {
      sessionId: string;
      steerId: string;
      requireQueued?: boolean;
    }) {
      // `steerMessage` appends immediately and reports `queued: false`, so a
      // headless steer is never sitting in a queue to pull back. This mirrors
      // the desktop service's "no live runtime" branch exactly: reject only
      // when the caller demanded the steer still be queued.
      if (args.requireQueued) throw new Error(STEER_NO_LONGER_QUEUED_MESSAGE);
      touchSession(args.sessionId);
    },
    async listSubagents(_args: { sessionId: string }) {
      // No turn loop, so no sub-agents are ever tracked. Empty is the truthful
      // answer, not a placeholder.
      return [] as never[];
    },
    async approveToolUse(args: {
      sessionId: string;
      itemId: string;
      decision: "accept" | "accept_for_session" | "decline" | "cancel";
      responseText?: string | null;
    }) {
      // Headless sessions never emit approval requests, so any itemId a caller
      // passes is unresolvable. Throw rather than silently succeed — a caller
      // that believes it approved a tool use would be wrong.
      throw new Error(
        `No pending approval found for item '${args.itemId}' (headless chat runtime raises no approvals).`,
      );
    },
    async resumeSession(args: { sessionId: string }) {
      return ensureSession({
        sessionId: args.sessionId,
        laneId: sessions.get(args.sessionId)?.laneId ?? "lane-headless",
        status: "idle",
        endedAt: null,
      });
    },
    async dispose(args: { sessionId: string }) {
      const existing = sessions.get(args.sessionId);
      sessions.delete(args.sessionId);
      transcripts.delete(args.sessionId);
      if (
        existing?.identityKey &&
        identitySessionIds.get(existing.identityKey) === args.sessionId
      ) {
        identitySessionIds.delete(existing.identityKey);
      }
    },
    async ensureIdentitySession(args: {
      identityKey: string;
      laneId: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      reuseExisting?: boolean;
      permissionMode?: string;
    }) {
      const identityKey = args.identityKey.trim();
      const existingSessionId = identitySessionIds.get(identityKey);
      if (args.reuseExisting !== false && existingSessionId) {
        const existing = sessions.get(existingSessionId);
        if (existing) {
          return ensureSession({
            sessionId: existingSessionId,
            laneId: existing.laneId,
            title: existing.title,
            identityKey,
            modelId: args.modelId,
            reasoningEffort: args.reasoningEffort,
            permissionMode: args.permissionMode,
          });
        }
      }
      return ensureSession({
        laneId: args.laneId,
        title: defaultTitle(identityKey),
        identityKey,
        modelId: args.modelId,
        reasoningEffort: args.reasoningEffort,
        permissionMode: args.permissionMode,
      });
    },
    setComputerUseArtifactBrokerService() {
      // no-op in headless mode
      void projectRoot;
    },
  };
}
