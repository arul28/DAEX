import fs from "node:fs";
import path from "node:path";
import { ghConfigDir } from "../../../../../ade-cli/src/services/credentials/ghConfigDir";
import { resolveMachineAdeDir } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { createFailureBackoff, type FailureBackoff } from "../../../shared/failureBackoff";
import { GITHUB_STATUS_CACHE_TTL_MS } from "../../../shared/githubOperationCredential";
import type { GitHubRepoRef, GitHubStatus } from "../../../shared/types";
import { resolveExecutableFromKnownLocationsAsync } from "../ai/cliExecutableResolver";
import type { Logger } from "../logging/logger";
import { getMachineMainLogger } from "../logging/machineLogger";
import { startSharedWork } from "../runtime/callerScope";
import { runReapedCommandStdout } from "../shared/runReapedCommand";
import { createDesktopGithubPatStorage } from "./desktopGithubPatStorage";
import { parseGhHostsFileToken, runGhAuthTokenCommand } from "./ghCliAuth";
import { createGithubOriginReader } from "./gitConfigOrigin";
import { GITHUB_REST_API_VERSION } from "./githubApiVersion";
import { GITHUB_AUTH_MISSING_MESSAGE, githubCliOnlyFromCache } from "./githubConnectMode";
import { githubCredentialInventoryKey, githubCredentialTokenDigest } from "./githubCredentialHealth";
import { isTransientGithubProbeFailure } from "./githubRateLimit";
import {
  createGithubService,
  type GitHubCliAuthResult,
  type GithubCliLogin,
  type GithubService,
  type GithubServiceHost,
  type GithubStatusLookup,
  type GithubStatusReader,
  type SharedGithubStatusProbeResult,
} from "./githubService";

const GH_AUTH_TOKEN_CACHE_TTL_MS = 30_000;
const GH_HOSTS_TOKEN_CACHE_MAX_ENTRIES = 32;
const GITHUB_STATUS_FAILURE_COOLDOWN_MS = 30_000;

const processGhHostsTokenCache = new Map<string, { expiresAt: number; token: string | null }>();

function cacheGhHostsToken(hostsPath: string, token: string | null): void {
  processGhHostsTokenCache.delete(hostsPath);
  processGhHostsTokenCache.set(hostsPath, {
    expiresAt: Date.now() + GH_AUTH_TOKEN_CACHE_TTL_MS,
    token,
  });
  while (processGhHostsTokenCache.size > GH_HOSTS_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = processGhHostsTokenCache.keys().next().value as string | undefined;
    if (!oldest) break;
    processGhHostsTokenCache.delete(oldest);
  }
}

type GitHubCliAuthProvider = () => GitHubCliAuthResult | Promise<GitHubCliAuthResult>;

type ProcessGithubAuthState = {
  authCache: (GitHubCliAuthResult & { expiresAt: number }) | null;
  authInFlight: Promise<GitHubCliAuthResult> | null;
  statusCache: Map<string, { expiresAt: number; result: SharedGithubStatusProbeResult }>;
  statusInFlight: Map<string, { promise: Promise<SharedGithubStatusProbeResult>; join(): Promise<SharedGithubStatusProbeResult> }>;
  credentialInventoryRevision: number;
  /** Spaces out `gh auth token` while it keeps failing; see readGhAuthToken. */
  authFailureBackoff: FailureBackoff;
  /** gh's hosts.yml (size and mtime) when the cached failure was recorded. */
  authFailureHostsSignature: string | null;
};

const processGithubAuthStates = new WeakMap<GitHubCliAuthProvider, ProcessGithubAuthState>();

function processGithubAuthState(provider: GitHubCliAuthProvider): ProcessGithubAuthState {
  const existing = processGithubAuthStates.get(provider);
  if (existing) return existing;
  const created: ProcessGithubAuthState = {
    authCache: null,
    authInFlight: null,
    statusCache: new Map(),
    statusInFlight: new Map(),
    credentialInventoryRevision: 0,
    authFailureBackoff: createFailureBackoff({ baseMs: GH_AUTH_TOKEN_CACHE_TTL_MS, maxMs: 15 * 60_000 }),
    authFailureHostsSignature: null,
  };
  processGithubAuthStates.set(provider, created);
  return created;
}

function githubStatusProbeKey(token: string, repo: GitHubRepoRef | null): string {
  const tokenDigest = githubCredentialTokenDigest(token);
  return `${tokenDigest}:${repo ? `${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}` : "no-repo"}`;
}

/** Size and mtime of gh's hosts.yml, which `gh auth login` and `logout` rewrite. */
async function ghHostsFileSignature(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const stat = await fs.promises.stat(path.join(ghConfigDir(env), "hosts.yml"));
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/**
 * Read the gh CLI's stored oauth token directly from its hosts.yml. gh keeps
 * file-based tokens here (keychain-stored ones won't appear — those need the
 * gh binary).
 */
function readGhHostsFileToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const hostsPath = path.join(ghConfigDir(env), "hosts.yml");
  const cached = processGhHostsTokenCache.get(hostsPath);
  if (cached && cached.expiresAt > Date.now()) {
    processGhHostsTokenCache.delete(hostsPath);
    processGhHostsTokenCache.set(hostsPath, cached);
    return cached.token;
  }
  try {
    const raw = fs.readFileSync(hostsPath, "utf8");
    const token = parseGhHostsFileToken(raw);
    if (token) {
      cacheGhHostsToken(hostsPath, token);
      return token;
    }
  } catch {
    // No hosts.yml or unreadable — fall through.
  }
  cacheGhHostsToken(hostsPath, null);
  return null;
}

async function readGitHubCliAuthToken(): Promise<GitHubCliAuthResult> {
  if (process.env.ADE_DISABLE_GH_AUTH_FALLBACK === "1") {
    return { token: null, ghCliPath: null, ghAuthError: null };
  }

  // Only returns a non-expiring plaintext `oauth_token` when `hosts.yml` has
  // no `refreshable_oauth_token` entry; expiring and keyring logins always
  // fall through to `gh auth token` so `gh` manages refresh itself.
  const hostsToken = readGhHostsFileToken();
  if (hostsToken) {
    return { token: hostsToken, ghCliPath: null, ghAuthError: null };
  }

  const resolved = await resolveExecutableFromKnownLocationsAsync("gh");
  if (!resolved?.path) {
    return {
      token: null,
      ghCliPath: null,
      ghAuthError: "GitHub CLI was not found. Install gh to use your CLI sign-in.",
    };
  }

  // Reaped: when the keychain hangs, gh exits after ~3 s and its `security`
  // helper is reaped on exit. On timeout, polite SIGTERM after
  // GH_AUTH_TOKEN_TIMEOUT_MS ensures `gh` v2.108+ is never killed mid-refresh.
  // Always github.com: without --hostname, gh picks GH_HOST, so a person
  // signed in to a GitHub Enterprise host would hand ADE that host's token.
  const { token, meta, result } = await runGhAuthTokenCommand({
    resolvedPath: resolved.path,
    maxBuffer: 256 * 1024,
  });
  if (token.length > 0) {
    return {
      token,
      ghCliPath: resolved.path,
      ghAuthError: null,
      expiring: meta.expiring,
      tokenExpiresAt: meta.expiresAt,
    };
  }
  return {
    token: null,
    ghCliPath: resolved.path,
    ghAuthError: result.stderr.trim()
      || (result.error ? result.error.message : "GitHub CLI is installed, but `gh auth token` did not return a token."),
  };
}

/**
 * The desktop app's `gh` login. Its cache belongs to the provider, so every
 * project's service in this process shares one lookup.
 */
function createDesktopGithubCliLogin(
  sharedGhAuth: ProcessGithubAuthState,
  ghAuthProvider: GitHubCliAuthProvider,
): GithubCliLogin {
  const readGhAuthToken = async (): Promise<GitHubCliAuthResult> => {
    if (process.env.ADE_DISABLE_GH_AUTH_FALLBACK === "1") {
      sharedGhAuth.authCache = null;
      return { token: null, ghCliPath: null, ghAuthError: null };
    }
    // A cached failure lasts up to 15 min; signing in or out of gh ends it.
    if (
      sharedGhAuth.authCache
      && !sharedGhAuth.authCache.token
      && sharedGhAuth.authFailureHostsSignature !== null
      && (await ghHostsFileSignature()) !== sharedGhAuth.authFailureHostsSignature
    ) {
      sharedGhAuth.authCache = null;
      sharedGhAuth.authFailureBackoff.reset();
    }
    const now = Date.now();
    if (sharedGhAuth.authCache && sharedGhAuth.authCache.expiresAt > now) {
      return {
        token: sharedGhAuth.authCache.token,
        ghCliPath: sharedGhAuth.authCache.ghCliPath,
        ghAuthError: sharedGhAuth.authCache.ghAuthError,
        expiring: sharedGhAuth.authCache.expiring,
        tokenExpiresAt: sharedGhAuth.authCache.tokenExpiresAt,
      };
    }
    if (sharedGhAuth.authInFlight) return await sharedGhAuth.authInFlight;
    const work = Promise.resolve().then(() => ghAuthProvider());
    sharedGhAuth.authInFlight = work;
    try {
      const result = await work;
      // A failure that repeats (a locked keychain, a signed-out gh) is kept
      // for longer each time instead of being retried every 30 s.
      let ttlMs = GH_AUTH_TOKEN_CACHE_TTL_MS;
      sharedGhAuth.authFailureHostsSignature = null;
      if (result.token) {
        sharedGhAuth.authFailureBackoff.reset();
      } else if (result.ghCliPath) {
        ttlMs = sharedGhAuth.authFailureBackoff.recordFailure();
        sharedGhAuth.authFailureHostsSignature = await ghHostsFileSignature();
      }
      sharedGhAuth.authCache = { ...result, expiresAt: Date.now() + ttlMs };
      return result;
    } finally {
      if (sharedGhAuth.authInFlight === work) sharedGhAuth.authInFlight = null;
    }
  };

  return {
    async read(options) {
      if (options?.fresh) {
        sharedGhAuth.authCache = null;
        processGhHostsTokenCache.clear();
      }
      return await readGhAuthToken();
    },
    peekToken() {
      if (process.env.ADE_DISABLE_GH_AUTH_FALLBACK === "1") {
        sharedGhAuth.authCache = null;
        return null;
      }
      const kept = sharedGhAuth.authCache;
      return kept && kept.expiresAt > Date.now() ? kept.token : readGhHostsFileToken();
    },
    expiring: () => sharedGhAuth.authCache?.expiring ?? null,
    credentialsChanged(cause) {
      if (cause !== "pat") return;
      sharedGhAuth.authCache = null;
      sharedGhAuth.authFailureBackoff.reset();
      sharedGhAuth.statusCache.clear();
    },
  };
}

/** Checks the `gh` login once for every project's service in this process. */
function createSharedGhProbe(
  lookup: GithubStatusLookup,
  sharedGhAuth: ProcessGithubAuthState,
): GithubStatusLookup["probe"] {
  return async (candidate, repo, forceRefresh) => {
    if (candidate.source !== "gh") return await lookup.probe(candidate, repo, forceRefresh);
    const key = githubStatusProbeKey(candidate.token, repo);
    if (forceRefresh) {
      const existing = sharedGhAuth.statusInFlight.get(key);
      if (existing) await existing.join().catch(() => {});
      const newer = sharedGhAuth.statusInFlight.get(key);
      if (newer && newer !== existing) return await newer.join();
      sharedGhAuth.statusCache.delete(key);
    } else {
      const cached = sharedGhAuth.statusCache.get(key);
      if (cached && cached.expiresAt > Date.now()) return cached.result;
      const inFlight = sharedGhAuth.statusInFlight.get(key);
      if (inFlight) return await inFlight.join();
    }

    // Shared and cached: it runs to its end whoever stopped waiting, so an
    // abandoned caller can never leave a cached "unreachable" behind.
    const shared = startSharedWork(() => lookup.probe(candidate, repo, forceRefresh));
    const work = shared.promise;
    sharedGhAuth.statusInFlight.set(key, shared);
    try {
      const result = await work;
      if (!result.ok && result.alreadyCooling) return result;
      let isNetworkFailure = false;
      if (!result.ok) {
        isNetworkFailure = isTransientGithubProbeFailure(result.error);
      } else if (result.value.repoAccessOk === false) {
        isNetworkFailure = isTransientGithubProbeFailure(result.value.repoAccessError);
      }
      sharedGhAuth.statusCache.set(key, {
        expiresAt: Date.now() + (isNetworkFailure
          ? GITHUB_STATUS_FAILURE_COOLDOWN_MS
          : GH_AUTH_TOKEN_CACHE_TTL_MS),
        result,
      });
      if (isNetworkFailure && sharedGhAuth.authCache?.token === candidate.token) {
        sharedGhAuth.authCache.expiresAt = Math.max(
          sharedGhAuth.authCache.expiresAt,
          Date.now() + GITHUB_STATUS_FAILURE_COOLDOWN_MS,
        );
      }
      while (sharedGhAuth.statusCache.size > 32) {
        const oldest = sharedGhAuth.statusCache.keys().next().value as string | undefined;
        if (!oldest) break;
        sharedGhAuth.statusCache.delete(oldest);
      }
      return result;
    } finally {
      if (sharedGhAuth.statusInFlight.get(key) === shared) {
        sharedGhAuth.statusInFlight.delete(key);
      }
    }
  };
}

/** Status reads of one service run one at a time, and a reader joins the one that runs. */
function createDesktopGithubStatusReader(
  lookup: GithubStatusLookup,
  sharedGhAuth: ProcessGithubAuthState,
  logger: Logger,
): GithubStatusReader {
  let cached: { status: GitHubStatus; at: number; inventoryKey: string } | null = null;
  let generation = 0;
  let inFlight: { generation: number; promise: Promise<GitHubStatus>; join(): Promise<GitHubStatus> } | null = null;
  const probe = createSharedGhProbe(lookup, sharedGhAuth);

  return {
    cached: () => cached?.status ?? null,
    invalidate() {
      cached = null;
      generation += 1;
    },
    async read(options) {
      const forceRefresh = options.forceRefresh === true;
      const startGeneration = generation;
      if (forceRefresh) {
        cached = null;
        sharedGhAuth.authCache = null;
        sharedGhAuth.statusCache.clear();
        processGhHostsTokenCache.clear();
        lookup.forgetInventory();
        sharedGhAuth.credentialInventoryRevision += 1;
        lookup.clearAccountAppNegative();
      }
      const input = await lookup.readInput(forceRefresh);
      const { candidates } = input.inventory;
      const inventoryKey = githubCredentialInventoryKey(candidates);
      if (
        candidates.length > 0
        && cached?.status.tokenStored
        && Date.now() - cached.at < GITHUB_STATUS_CACHE_TTL_MS
      ) {
        const kept = cached.inventoryKey === inventoryKey ? lookup.refreshCached(cached.status, input) : null;
        if (kept) return kept;
        cached = null;
      }
      const status = await lookup.compute(input, probe);
      if (status.repo && status.tokenType === "fine-grained" && status.repoAccessOk === false) {
        logger.warn("github.repo_probe_failed", {
          repo: `${status.repo.owner}/${status.repo.name}`,
          tokenType: status.tokenType,
          error: status.repoAccessError,
        });
      }
      if (generation === startGeneration) cached = { status, at: Date.now(), inventoryKey };
      return status;
    },
    async share(options, work) {
      while (inFlight) {
        if (!options.forceRefresh && inFlight.generation === generation) return await inFlight.join();
        await inFlight.promise.catch(() => {});
      }
      // Shared and cached: it runs to its end whoever stopped waiting.
      const shared = startSharedWork(async () => {
        const status = await work();
        lookup.reportAuthMethod(status);
        return status;
      });
      const current = { ...shared, generation };
      inFlight = current;
      try {
        return await current.promise;
      } finally {
        if (inFlight === current) inFlight = null;
      }
    },
  };
}

/** The desktop app's GitHub service. Only Electron's main process may import this file. */
export function createDesktopGithubService({
  logger,
  projectRoot,
  appDataDir,
  credentialStore,
  ghAuthTokenProvider,
  ...account
}: {
  logger: Logger;
  projectRoot: string;
  appDataDir: string;
  ghAuthTokenProvider?: GitHubCliAuthProvider | null;
} & Pick<
  GithubServiceHost,
  | "credentialStore"
  | "githubRelaySecretReader"
  | "getAccountAccessToken"
  | "onAppUserAuthChanged"
  | "getAccountVault"
  | "getAccountUserId"
  | "getAccountDirectoryBaseUrl"
  | "getMachineKey"
  | "resolveAccountProjectId"
  | "productAnalyticsService"
>): GithubService {
  const ghAuthProvider = ghAuthTokenProvider ?? readGitHubCliAuthToken;
  const sharedGhAuth = processGithubAuthState(ghAuthProvider);
  return createGithubService({
    ...account,
    logger,
    projectRoot,
    credentialStore,
    clientKind: "desktop",
    userAgent: "ade-desktop",
    apiHeaders: { "x-github-api-version": GITHUB_REST_API_VERSION },
    bodylessHeaders: { "content-type": "text/plain" },
    fetchGithub: (input, init) => fetch(String(input), init),
    machineLogger: getMachineMainLogger,
    rules: { userQuotaIsShared: true, namesUnreachableCause: true, failureCarriesBody: true },
    messages: {
      authMissing: GITHUB_AUTH_MISSING_MESSAGE,
      writeAuthMissing: "GitHub write access is unavailable. Connect GitHub CLI or add a personal access token in Settings.",
    },
    cliOnly: githubCliOnlyFromCache(resolveMachineAdeDir(), account.getAccountUserId),
    originReader: createGithubOriginReader(projectRoot, logger),
    pat: createDesktopGithubPatStorage({ logger, projectRoot, appDataDir, credentialStore }),
    gh: createDesktopGithubCliLogin(sharedGhAuth, ghAuthProvider),
    keepsWholeInventory: true,
    credentialRevision: {
      current: () => sharedGhAuth.credentialInventoryRevision,
      bump: () => {
        sharedGhAuth.credentialInventoryRevision += 1;
      },
    },
    createStatusReader: (lookup) => createDesktopGithubStatusReader(lookup, sharedGhAuth, logger),
    runGh: async (ghArgs, options) => {
      const resolved = await resolveExecutableFromKnownLocationsAsync("gh");
      if (!resolved?.path) throw new Error("GitHub CLI was not found. Install gh, or remove the pictures.");
      return await runReapedCommandStdout(resolved.path, ghArgs, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        maxBuffer: 1024 * 1024,
      });
    },
  });
}
