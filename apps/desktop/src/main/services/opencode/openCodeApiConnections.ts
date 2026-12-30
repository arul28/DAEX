import { createHash } from "node:crypto";
import {
  apiConnectionId,
  apiConnectionPrefix,
  connectionBasePath,
  connectionModelName,
  hasTestedApiKey,
  isLoopback,
  isOpenCodeApiConnectionProviderId,
  openCodeConsoleModelSource,
  OPENCODE_API_CONNECTION_PROVIDER_PREFIX,
  parseStoredApiConnection,
  type ApiFormat,
  type StoredApiConnection,
} from "../../../shared/apiConnections";
import { parseOpenCodeSelection, type ConnectionSelection } from "../../../shared/connectionPreferences";
import { decodeOpenCodeRegistryId, type ModelDescriptor } from "../../../shared/modelRegistry";
import type { ConnectionRoute } from "../../../shared/connectionRoute";
import { isAccountVaultItemUploaded, type AccountVaultItem } from "../../../shared/types/accountVault";
import {
  DEFAULT_WHERE_SCOPE,
  normalizeWhereScope,
  whereAllowsMachine,
  type WhereScope,
} from "../../../shared/whereScope";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { getOrCreateLocalAccountMachineIdentity } from "../account/localMachineIdentity";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import type { Logger } from "../logging/logger";
import { stableStringify } from "../shared/utils";
import type { OpenCodeProviderBlock, OpenCodeProviderMap } from "./openCodeConfig";
import { resolveNativeKeyLinks, type NativeKeyTarget, type ResolvedNativeKey } from "./nativeKeyLinks";

/**
 * Syncs scoped account API connections from the encrypted account vault.
 * Only OpenCode-enabled rows enter OpenCode 2.6.7's in-memory provider map.
 * Other harnesses resolve one explicitly selected route at launch.
 *
 * Security & storage contract:
 * - Reads ONLY from the existing encrypted account vault (`scope: "all"`,
 *   `kind: "integration"`, `key: "api-connection/<uuid>"`) via `AccountVaultBridge`.
 *   A linked row additionally checks its pinned provider_api_key and metadata.
 * - Never duplicates connections or secrets into `apiKeyStore`, project config
 *   files (`ade.yaml`/`local.yaml`), or inventory cache files.
 * - Like other OpenCode provider keys, active provider blocks are written only
 *   to OpenCode's ephemeral, per-server, mode `0600` runtime `OPENCODE_CONFIG`
 *   file while a server is running (`openCodeServer.ts`), and are immediately
 *   rewritten or removed when connections change, become withheld, or purge.
 * - Honors relay `withheld` (`value: null` / `withheld: true`), current vault
 *   item `where` scope, `keptSeparate`, tombstones/deletions, key/header
 *   rotations, sign-out, and account switches.
 * - Never fetches on startup: reads happen lazily on vault-ready ticks, explicit
 *   OpenCode inventory refreshes, or OpenCode chat/terminal launches.
 */

export { isOpenCodeApiConnectionProviderId, OPENCODE_API_CONNECTION_PROVIDER_PREFIX };

const ACCOUNT_VAULT_SCOPE = "all";
const ACCOUNT_VAULT_KIND = "integration";
const VAULT_PULL_TIMEOUT_MS = 5_000;
const VAULT_GET_CONCURRENCY = 8;
const FORBIDDEN_HEADER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type ApiConnectionsLogger = Pick<Logger, "info" | "warn">;

export type ConfigureOpenCodeApiConnectionsOptions = {
  getAccountVault?: (() => AccountVaultBridge | null | undefined) | null;
  getAccountUserId?: (() => string | null) | null;
  /** Test seam; production reads `getOrCreateLocalAccountMachineIdentity().machineKey`. */
  getMachineKey?: (() => string | null) | null;
  /** Test seam; production reads `isAdeCloudComputer()`. */
  isCloud?: (() => boolean) | null;
  /** Whether this computer has "Keep this computer separate" enabled. */
  isKeptSeparate?: (() => boolean) | null;
  logger?: ApiConnectionsLogger | null;
};

export type SyncOpenCodeApiConnectionsOptions = {
  /** Pull fresh changes from the account relay before reading the vault cache. */
  pullVault?: boolean;
  logger?: ApiConnectionsLogger | null;
};

export type SyncOpenCodeApiConnectionsResult = {
  ok: boolean;
  changed: boolean;
  count: number;
  /** The account itself answered during this sync, not only the local cache. */
  pulled?: true;
};

type RuntimeConfig = {
  getAccountVault: (() => AccountVaultBridge | null | undefined) | null;
  getAccountUserId: (() => string | null) | null;
  getMachineKey: (() => string | null) | null;
  isCloud: (() => boolean) | null;
  isKeptSeparate: (() => boolean) | null;
  logger: ApiConnectionsLogger | null;
};

type CachedVaultCandidate = {
  revision: string | null;
  itemWhere: WhereScope | undefined;
  raw: string;
  parsed: StoredApiConnection;
};

type RuntimeState = {
  accountUserId: string | null;
  /** Only the OpenCode subset enters inventory, fingerprints and server configuration. */
  connections: Map<string, StoredApiConnection>;
  /** Per-account parsed candidate cache keyed by connection UUID; cleared on purge/account switch. */
  parsedByUuid: Map<string, CachedVaultCandidate>;
  resolvedNativeKeys: Map<string, ResolvedNativeKey>;
  fullFingerprint: string;
  catalogFingerprint: string;
  loaded: boolean;
};

/** `openCodeApiConnectionsFingerprint` with no connection. */
export const NO_API_CONNECTIONS_FINGERPRINT = "0";

let runtimeConfig: RuntimeConfig = {
  getAccountVault: null,
  getAccountUserId: null,
  getMachineKey: null,
  isCloud: null,
  isKeptSeparate: null,
  logger: null,
};

let state: RuntimeState = emptyState();

let syncEpoch = 0;
let inFlightSync: { pullVault: boolean; promise: Promise<SyncOpenCodeApiConnectionsResult> } | null = null;

function safeErrorKind(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === "string" && code.trim() ? `${error.name}:${code.trim()}` : error.name || "Error";
  }
  return "unknown";
}

/** Stable OpenCode provider ID for an account API connection UUID. */
export function openCodeApiConnectionProviderId(id: string): string {
  return `${OPENCODE_API_CONNECTION_PROVIDER_PREFIX}${id}`;
}

function stripTrailingSlashes(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * OpenCode 2.6.7's `@opencode/ai/providers/azure/*` appends `/v1` when
 * `baseURL`'s hostname ends with `.openai.azure.com` (and uses `baseURL` as-is
 * for non-`.openai.azure.com` hosts such as Azure AI Foundry or custom proxies).
 * Normalize `.openai.azure.com` URLs so a user-entered `.../openai/v1` (or bare
 * origin `https://<resource>.openai.azure.com`) resolves to `.../openai/v1`
 * instead of `.../openai/v1/v1`.
 */
function normalizeAzureOpenCodeBaseURL(raw: string): string {
  const trimmed = stripTrailingSlashes(raw);
  try {
    const url = new URL(trimmed);
    if (url.hostname.toLowerCase().endsWith(".openai.azure.com")) {
      const pathname = url.pathname.replace(/\/+$/, "");
      if (!pathname) return `${url.origin}/openai`;
      if (pathname.toLowerCase().endsWith("/v1")) {
        const stripped = pathname.slice(0, -3).replace(/\/+$/, "");
        return `${url.origin}${stripped || "/openai"}`;
      }
    }
  } catch {
    // Keep the validated trimmed URL on parse fallback.
  }
  return trimmed;
}

/** Pinned OpenCode 2.6.7 built-in package + normalized baseURL for all 8 API formats. */
function resolveOpenCodeFormatAdapter(format: ApiFormat, baseUrl: string): { package: string; baseURL: string } {
  switch (format) {
    case "chat":
      return { package: "@opencode/ai/providers/openai-compatible", baseURL: stripTrailingSlashes(baseUrl) };
    case "responses":
      return { package: "@opencode/ai/providers/openai-compatible/responses", baseURL: stripTrailingSlashes(baseUrl) };
    case "anthropic":
      return { package: "@opencode/ai/providers/anthropic-compatible", baseURL: stripTrailingSlashes(baseUrl) };
    case "gemini":
      return { package: "@opencode/ai/providers/google", baseURL: stripTrailingSlashes(baseUrl) };
    case "azure-chat":
      return { package: "@opencode/ai/providers/azure/chat", baseURL: normalizeAzureOpenCodeBaseURL(baseUrl) };
    case "azure-responses":
      return { package: "@opencode/ai/providers/azure/responses", baseURL: normalizeAzureOpenCodeBaseURL(baseUrl) };
    case "ollama":
    case "lmstudio": {
      const address = new URL(baseUrl);
      return { package: "@opencode/ai/providers/openai-compatible", baseURL: address.origin + connectionBasePath(address.pathname, format) };
    }
  }
}

/** Build the OpenCode 2.6.7 `Config.Provider` block for one validated connection. */
export function buildOpenCodeApiConnectionProviderBlock(connection: StoredApiConnection): OpenCodeProviderBlock {
  const adapter = resolveOpenCodeFormatAdapter(connection.format, connection.baseUrl);
  const apiKey = connection.key.trim();
  const headers: Record<string, string> = {};
  for (const entry of connection.headers) {
    const name = entry.name.trim();
    const value = entry.value.trim();
    if (!name || !value || FORBIDDEN_HEADER_KEYS.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  const models: Record<string, { name?: string }> = {};
  for (const modelId of connection.models) {
    const trimmed = modelId.trim();
    if (!trimmed) continue;
    models[trimmed] = { name: trimmed };
  }
  return {
    name: connection.name.trim() || openCodeApiConnectionProviderId(connection.id),
    package: adapter.package,
    settings: {
      baseURL: adapter.baseURL,
      // 2.6.7 rejects boolean apiKey values for the compatible adapter.
      // An explicit empty string also keeps host defaults out of keyless local requests.
      apiKey,
    },
    ...(Object.keys(headers).length ? { headers } : {}),
    models,
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function computeFingerprints(connections: ReadonlyMap<string, StoredApiConnection>): {
  fullFingerprint: string;
  catalogFingerprint: string;
} {
  if (connections.size === 0) {
    return { fullFingerprint: NO_API_CONNECTIONS_FINGERPRINT, catalogFingerprint: NO_API_CONNECTIONS_FINGERPRINT };
  }
  const sorted = [...connections.values()].sort((left, right) => left.id.localeCompare(right.id));
  const fullFingerprint = sha256Hex(stableStringify(sorted.map((conn) => ({
    id: conn.id,
    name: conn.name,
    format: conn.format,
    baseUrl: conn.baseUrl,
    key: conn.key,
    headers: conn.headers,
    models: conn.models,
  }))));
  const catalogFingerprint = sha256Hex(stableStringify(sorted.map((conn) => ({
    id: conn.id,
    name: conn.name,
    format: conn.format,
    baseUrl: conn.baseUrl,
    models: conn.models,
    modelNicknames: conn.modelNicknames,
    apiKeyTested: hasTestedApiKey(conn),
  }))));
  return { fullFingerprint, catalogFingerprint };
}

function currentAccountUserId(): string | null {
  try {
    return runtimeConfig.getAccountUserId?.()?.trim() || null;
  } catch {
    return null;
  }
}

function isRunningOnCloud(): boolean {
  try {
    return runtimeConfig.isCloud ? runtimeConfig.isCloud() : isAdeCloudComputer();
  } catch {
    return false;
  }
}

function currentMachineKey(isCloud: boolean): string | null {
  if (isCloud) return null;
  try {
    if (runtimeConfig.getMachineKey) return runtimeConfig.getMachineKey()?.trim() || null;
    return getOrCreateLocalAccountMachineIdentity().machineKey?.trim() || null;
  } catch {
    return null;
  }
}

function isKeptSeparateHere(): boolean {
  try {
    return runtimeConfig.isKeptSeparate ? runtimeConfig.isKeptSeparate() === true : false;
  } catch {
    return false;
  }
}

function emptyState(): RuntimeState {
  return {
    accountUserId: null,
    connections: new Map(),
    parsedByUuid: new Map(),
    resolvedNativeKeys: new Map(),
    fullFingerprint: NO_API_CONNECTIONS_FINGERPRINT,
    catalogFingerprint: NO_API_CONNECTIONS_FINGERPRINT,
    loaded: false,
  };
}

function currentNativeKeyTarget(target: NativeKeyTarget): boolean {
  try {
    const cloud = runtimeConfig.isCloud ? runtimeConfig.isCloud() : isAdeCloudComputer();
    return target.isCloud === cloud && (cloud || !!target.machineKey)
      && target.machineKey === currentMachineKey(cloud)
      && target.keptSeparate === (runtimeConfig.isKeptSeparate?.() === true);
  } catch {
    return false;
  }
}

/** Drop in-memory state if the signed-in account changed or signed out. */
function enforceAccountOwnershipSync(): void {
  if (!runtimeConfig.getAccountUserId) return;
  const userId = currentAccountUserId();
  if (!userId || (state.accountUserId !== null && state.accountUserId !== userId)) {
    if (state.connections.size > 0 || state.parsedByUuid.size > 0 || state.accountUserId !== null || state.loaded) {
      purgeOpenCodeApiConnections();
    }
  } else if (state.resolvedNativeKeys.size) {
    // Do not carry a warm provider block across a target or isolation change.
    const target = state.resolvedNativeKeys.values().next().value!.target;
    if (!currentNativeKeyTarget(target)) dropResolvedNativeKeys();
  }
}

function buildProviderMapFrom(connections: ReadonlyMap<string, StoredApiConnection>): OpenCodeProviderMap {
  const providers: OpenCodeProviderMap = {};
  const sorted = [...connections.values()].sort((left, right) => left.id.localeCompare(right.id));
  for (const connection of sorted) {
    providers[openCodeApiConnectionProviderId(connection.id)] = buildOpenCodeApiConnectionProviderBlock(connection);
  }
  return providers;
}

// Modules register once when loaded. Vault refreshes never import a server
// just to notify it, and the same hooks run in ESM and packaged builds.
type SyncServers = (providers: OpenCodeProviderMap, logger?: ApiConnectionsLogger | null) => void;
let updateServers: SyncServers | undefined;
/**
 * The connections this computer may use were read, changed or dropped.
 * `outdated`: saved model lists were built from other connections. A first read
 * of the vault is not that: a list saved from the same connections is still good.
 */
type ApiConnectionInventoryChange = { modelsMayHaveChanged: boolean; outdated: boolean };
let updateInventory: ((change: ApiConnectionInventoryChange) => void) | undefined;
export function registerApiConnectionServerSync(sync: SyncServers): void {
  updateServers = sync;
}
export function registerApiConnectionInventorySync(sync: typeof updateInventory): void {
  updateInventory = sync;
}

function notifyServers(logger?: ApiConnectionsLogger | null): void {
  updateServers?.(buildProviderMapFrom(state.connections), logger ?? runtimeConfig.logger);
}

function notifyInventory(change: ApiConnectionInventoryChange, logger?: ApiConnectionsLogger | null): void {
  try {
    updateInventory?.(change);
  } catch (error) {
    logger?.warn("opencode.api_connections_cache_clear_failed", { error: safeErrorKind(error) });
  }
}

/**
 * Bind the account vault bridge and account identity readers. Never fetches
 * anything at startup; only drops cached state if the account changed.
 */
export function configureOpenCodeApiConnections(options: ConfigureOpenCodeApiConnectionsOptions): void {
  const nextVault = options.getAccountVault ?? null;
  const nextUserIdGetter = options.getAccountUserId ?? null;
  const nextMachineKey = options.getMachineKey !== undefined ? options.getMachineKey : runtimeConfig.getMachineKey;
  const nextIsCloud = options.isCloud !== undefined ? options.isCloud : runtimeConfig.isCloud;
  const nextIsKeptSeparate = options.isKeptSeparate !== undefined ? options.isKeptSeparate : runtimeConfig.isKeptSeparate;
  runtimeConfig = {
    getAccountVault: nextVault,
    getAccountUserId: nextUserIdGetter,
    getMachineKey: nextMachineKey,
    isCloud: nextIsCloud,
    isKeptSeparate: nextIsKeptSeparate,
    logger: options.logger ?? null,
  };
  const nextUser = currentAccountUserId();
  const ownerGone = nextUserIdGetter !== null
    && (!nextUser || (state.accountUserId !== null && state.accountUserId !== nextUser));
  if (ownerGone) {
    purgeOpenCodeApiConnections(options.logger ?? null);
  } else if (!nextVault || !nextUser) {
    // No vault bound here says nothing about the account (the desktop app binds
    // the key store before any project): saved model lists stay as they are.
    dropLoadedConnections(options.logger ?? null, false);
  }
}

function dropLoadedConnections(logger: ApiConnectionsLogger | null | undefined, ownerGone: boolean): void {
  syncEpoch += 1;
  inFlightSync = null;
  const hadConnections = state.connections.size > 0;
  state = emptyState();
  if (hadConnections) notifyServers(logger);
  if (hadConnections || ownerGone) {
    notifyInventory({ modelsMayHaveChanged: hadConnections, outdated: false }, logger);
  }
}

/** A failed refresh must also revoke any materialized OpenCode credentials. */
function dropResolvedNativeKeys(logger?: ApiConnectionsLogger | null): void {
  if (!state.resolvedNativeKeys.size) return;
  state.resolvedNativeKeys.clear();
  const connections = new Map([...state.connections].filter(([, row]) => !row.nativeKeyRef));
  if (connections.size === state.connections.size) return;
  state = { ...state, connections, ...computeFingerprints(connections) };
  notifyServers(logger);
  notifyInventory({ modelsMayHaveChanged: true, outdated: true }, logger);
}

/**
 * Drop all in-memory synced account API connections and strip them from every
 * running OpenCode server (without starting any server) and from the saved
 * model lists, also when this process never read them. Called on sign-out and
 * account switches.
 */
export function purgeOpenCodeApiConnections(logger?: ApiConnectionsLogger | null): void {
  dropLoadedConnections(logger, true);
}

/**
 * Current `where` scope carried on a vault list item, if the bridge/store
 * exposed it. An explicit `where: null` means unrestricted (`everywhere`) and
 * supersedes any older `where` inside the encrypted JSON payload (e.g. after
 * `setWhere`). `undefined` means the list surface did not carry `where`.
 */
function readVaultItemWhere(item: AccountVaultItem): WhereScope | undefined {
  if (!Object.prototype.hasOwnProperty.call(item, "where") || item.where === undefined) {
    return undefined;
  }
  if (item.where === null) return DEFAULT_WHERE_SCOPE;
  return normalizeWhereScope(item.where);
}

function connectionAllowedHere(
  connection: StoredApiConnection,
  authoritativeWhere: WhereScope | undefined,
  machineKey: string | null,
  isCloud: boolean,
  keptSeparate: boolean,
): boolean {
  const effectiveWhere = authoritativeWhere ?? connection.where;
  if (!whereAllowsMachine(effectiveWhere, machineKey, isCloud, keptSeparate)) return false;
  if (isCloud) {
    try {
      if (isLoopback(new URL(connection.baseUrl))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function materializeConnection(
  parsed: StoredApiConnection,
  itemWhere: WhereScope | undefined,
  resolved: ResolvedNativeKey | undefined,
  machineKey: string | null,
  cloud: boolean,
  separate: boolean,
): StoredApiConnection | null {
  if (!connectionAllowedHere(parsed, itemWhere, machineKey, cloud, separate)) return null;
  if (!parsed.nativeKeyRef) return parsed;
  if (!resolved || !itemWhere || !whereAllowsMachine(parsed.where, machineKey, cloud, separate)
    || !whereAllowsMachine(resolved.where, machineKey, cloud, separate)) return null;
  return { ...parsed, key: resolved.key };
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  shouldStop: () => boolean,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (!shouldStop()) {
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;
      await worker(items[idx]!);
    }
  };
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, () => runWorker()));
}

async function runSync(options: SyncOpenCodeApiConnectionsOptions): Promise<SyncOpenCodeApiConnectionsResult> {
  const log = options.logger ?? runtimeConfig.logger;
  const startUserId = currentAccountUserId();

  if (!startUserId) {
    const hadAny = state.connections.size > 0;
    purgeOpenCodeApiConnections(log);
    return { ok: true, changed: hadAny, count: 0 };
  }

  // Account switched before reading the new user's vault: purge immediately so
  // the previous user's secrets cannot linger if the new vault read fails.
  // Capture `startEpoch` AFTER this purge so the new user's sync is not aborted.
  if (state.accountUserId !== null && state.accountUserId !== startUserId) {
    purgeOpenCodeApiConnections(log);
  }
  const startEpoch = syncEpoch;

  let vault: AccountVaultBridge | null = null;
  try {
    vault = runtimeConfig.getAccountVault?.() ?? null;
  } catch (error) {
    log?.warn("opencode.api_connections_vault_unavailable", {
      error: safeErrorKind(error),
    });
    return { ok: false, changed: false, count: state.connections.size };
  }
  if (!vault) {
    return { ok: false, changed: false, count: state.connections.size };
  }

  let pulled = false;
  if (options.pullVault === true && typeof vault.sync === "function") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        vault.sync(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), VAULT_PULL_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      pulled = answer?.ok === true && answer.value === "ready";
    } catch (error) {
      log?.warn("opencode.api_connections_vault_pull_failed", {
        error: safeErrorKind(error),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  let listed: Awaited<ReturnType<AccountVaultBridge["list"]>>;
  try {
    listed = await vault.list(ACCOUNT_VAULT_SCOPE);
  } catch (error) {
    log?.warn("opencode.api_connections_vault_list_failed", {
      error: safeErrorKind(error),
    });
    return { ok: false, changed: false, count: state.connections.size };
  }
  if (!listed.ok) {
    log?.warn("opencode.api_connections_vault_list_failed", {
      reason: "unavailable" in listed && listed.unavailable ? "unavailable" : "rejected",
    });
    return { ok: false, changed: false, count: state.connections.size };
  }

  if (syncEpoch !== startEpoch || currentAccountUserId() !== startUserId) {
    return { ok: false, changed: false, count: state.connections.size };
  }

  const isCloud = isRunningOnCloud();
  const machineKey = currentMachineKey(isCloud);
  const keptSeparate = isKeptSeparateHere();
  const prevParsedByUuid = state.accountUserId === startUserId ? state.parsedByUuid : new Map<string, CachedVaultCandidate>();
  const nextParsedByUuid = new Map<string, CachedVaultCandidate>();

  const candidateItems = listed.value.filter((item) =>
    item.scope === ACCOUNT_VAULT_SCOPE
    && item.kind === ACCOUNT_VAULT_KIND
    && item.key.startsWith(apiConnectionPrefix)
    && item.deleted !== true
    && apiConnectionId.test(item.key.slice(apiConnectionPrefix.length)),
  );

  // Older `AccountVaultBridge.list()` implementations omit `readable`/`withheld`/`where`, so a row
  // that became withheld at the same revision (`changedAtSameStamp`) keeps its
  // revision string. Only skip `vault.get()` when the list item explicitly
  // carries `readable` metadata proving the row is readable and unchanged;
  // otherwise issue bounded parallel `vault.get()` calls and reuse parsed
  // objects when raw JSON is unchanged.
  type CandidateToFetch = {
    id: string;
    key: string;
    revision: string | null;
    itemWhere: WhereScope | undefined;
    cached: CachedVaultCandidate | undefined;
  };
  const toFetch: CandidateToFetch[] = [];

  for (const item of candidateItems) {
    if (item.withheld === true || item.readable === false) continue;
    const id = item.key.slice(apiConnectionPrefix.length);
    const revision = typeof item.revision === "string" && item.revision.length > 0 ? item.revision : null;
    const itemWhere = readVaultItemWhere(item);
    const cached = prevParsedByUuid.get(id);
    if (item.readable === true && revision !== null && cached && cached.revision === revision) {
      nextParsedByUuid.set(id, { ...cached, itemWhere });
      continue;
    }
    toFetch.push({ id, key: item.key, revision, itemWhere, cached });
  }

  let aborted = false;
  let failed = false;
  const shouldStop = (): boolean =>
    aborted || failed || syncEpoch !== startEpoch || currentAccountUserId() !== startUserId;

  await runBounded(
    toFetch,
    VAULT_GET_CONCURRENCY,
    async (candidate) => {
      if (shouldStop()) return;
      let got: Awaited<ReturnType<AccountVaultBridge["get"]>>;
      try {
        got = await vault.get(ACCOUNT_VAULT_SCOPE, ACCOUNT_VAULT_KIND, candidate.key);
      } catch (error) {
        if (!failed) {
          failed = true;
          log?.warn("opencode.api_connections_vault_get_failed", {
            error: safeErrorKind(error),
          });
        }
        return;
      }
      if (!got.ok) {
        if (!failed) {
          failed = true;
          log?.warn("opencode.api_connections_vault_get_failed", {
            reason: "unavailable" in got && got.unavailable ? "unavailable" : "rejected",
          });
        }
        return;
      }
      if (syncEpoch !== startEpoch || currentAccountUserId() !== startUserId) {
        aborted = true;
        return;
      }
      // `null` means withheld from this computer, deleted, or unreadable: omit it.
      if (typeof got.value !== "string" || !got.value) return;
      let parsed: StoredApiConnection | null;
      if (candidate.cached && candidate.cached.raw === got.value) {
        parsed = candidate.cached.parsed;
      } else {
        parsed = parseStoredApiConnection(got.value);
      }
      if (!parsed || parsed.id !== candidate.id) return;
      nextParsedByUuid.set(candidate.id, {
        revision: candidate.revision,
        itemWhere: candidate.itemWhere,
        raw: got.value,
        parsed,
      });
    },
    shouldStop,
  );

  // A replacement can land between list() and get(). Never bind the new
  // secret to the revision the person approved before that read.
  if (!shouldStop() && toFetch.some(({ id }) => nextParsedByUuid.get(id)?.parsed.harnesses !== undefined)) {
    try {
      const confirmed = await vault.list(ACCOUNT_VAULT_SCOPE);
      if (!confirmed.ok) return { ok: false, changed: false, count: state.connections.size };
      const items = new Map(confirmed.value.filter(item =>
        item.scope === ACCOUNT_VAULT_SCOPE && item.kind === ACCOUNT_VAULT_KIND,
      ).map(item => [item.key, item]));
      for (const [id, candidate] of nextParsedByUuid) {
        const item = items.get(apiConnectionPrefix + id);
        if (!item || item.deleted || item.withheld || item.readable === false || (item.revision ?? null) !== candidate.revision) {
          nextParsedByUuid.delete(id);
        } else {
          candidate.itemWhere = readVaultItemWhere(item);
        }
      }
    } catch (error) {
      log?.warn("opencode.api_connections_vault_list_failed", { error: safeErrorKind(error) });
      return { ok: false, changed: false, count: state.connections.size };
    }
  }
  if (shouldStop()) {
    return { ok: false, changed: false, count: state.connections.size };
  }

  let resolvedNativeKeys = new Map<string, ResolvedNativeKey>();
  const target = { machineKey, isCloud, keptSeparate };
  if ((!options.pullVault || pulled) && [...nextParsedByUuid.values()].some(row => row.parsed.nativeKeyRef)
    && currentNativeKeyTarget(target)) {
    const stopped = () => shouldStop() || !currentNativeKeyTarget(target);
    const links = await resolveNativeKeyLinks(vault, startUserId, listed.value, nextParsedByUuid, target, stopped);
    if (shouldStop()) return { ok: false, changed: false, count: state.connections.size };
    if (currentNativeKeyTarget(target)) resolvedNativeKeys = links;
  }
  const nextConnections = new Map<string, StoredApiConnection>();
  for (const [id, { parsed, itemWhere }] of nextParsedByUuid) {
    // Console models carry their native registry channel. A daex-<uuid>
    // adapter would bypass that selection and advertise a second paid route.
    if (parsed.openCodeConsole === true) continue;
    // Before harness selection existed, these connections belonged to OpenCode alone.
    if (parsed.harnesses !== undefined && !parsed.harnesses.includes("opencode")) continue;
    const connection = materializeConnection(parsed, itemWhere, resolvedNativeKeys.get(id), machineKey, isCloud, keptSeparate);
    if (connection) nextConnections.set(id, connection);
  }
  const { fullFingerprint, catalogFingerprint } = computeFingerprints(nextConnections);
  const firstRead = !state.loaded;
  const changed = fullFingerprint !== state.fullFingerprint;
  const catalogChanged = catalogFingerprint !== state.catalogFingerprint;
  const prevCount = state.connections.size;

  state = {
    accountUserId: startUserId,
    connections: nextConnections,
    parsedByUuid: nextParsedByUuid,
    resolvedNativeKeys,
    fullFingerprint,
    catalogFingerprint,
    loaded: true,
  };

  if (changed) notifyServers(log);
  if (changed || catalogChanged || firstRead) {
    notifyInventory({ modelsMayHaveChanged: catalogChanged, outdated: changed && !firstRead }, log);
  }
  if (changed) {
    log?.info("opencode.api_connections_synced", {
      previousCount: prevCount,
      count: nextConnections.size,
      catalogChanged,
    });
  }

  return { ok: true, changed, count: nextConnections.size, ...(pulled ? { pulled: true as const } : {}) };
}

/**
 * Reconcile in-memory OpenCode providers against the account vault.
 * Deduplicates concurrent calls; a caller requesting `pullVault: true` waits
 * for a fresh pull if only a local-cache sync was in flight.
 */
export async function syncOpenCodeApiConnections(
  options: SyncOpenCodeApiConnectionsOptions = {},
): Promise<SyncOpenCodeApiConnectionsResult> {
  const wantsPull = options.pullVault === true;
  if (inFlightSync) {
    if (!wantsPull || inFlightSync.pullVault) return await inFlightSync.promise;
    await inFlightSync.promise.catch(() => {});
    if (inFlightSync) return syncOpenCodeApiConnections(options);
  }
  let verified = false;
  const promise = runSync(options).then(result => {
    verified = result.ok && (!wantsPull || result.pulled === true);
    return result;
  }).finally(() => {
    // A failed lookup cannot leave a usable direct plan from a previous
    // snapshot. A superseded pull must not invalidate the new owner's keys.
    if (inFlightSync?.promise !== promise) return;
    inFlightSync = null;
    if (!verified) {
      dropResolvedNativeKeys(options.logger);
      state.parsedByUuid.clear();
    }
  });
  inFlightSync = { pullVault: wantsPull, promise };
  return await promise;
}

export type OpenCodeConsoleLaunch = {
  harness: "opencode";
  openCodeSelection: ConnectionSelection;
  connectionKeyVersion: string;
  /** The complete registry ID pins the paid service as well as the model. */
  model: string;
};

/**
 * Main-process only. Recheck ownership and scope at the synchronous launch
 * boundary, including on resume. The route never supplies an endpoint or key.
 * For Console, refresh the vault before launch. A miss cannot select a
 * different plan, a local sign-in or a generic OpenCode provider.
 */
export function scopedApiConnectionForLaunch(route: ConnectionRoute | OpenCodeConsoleLaunch): StoredApiConnection | null {
  enforceAccountOwnershipSync();
  if (!state.accountUserId) return null;
  const { harness, model } = route;
  let id: string;
  let revision: string;
  if ("openCodeSelection" in route) {
    if (harness !== "opencode" || "id" in route || "revision" in route
      || "presetId" in route || "credentialId" in route || "instanceId" in route) return null;
    const choice = parseOpenCodeSelection(route.openCodeSelection);
    if (!choice?.id.startsWith("api:") || !choice.keyVersion || choice.keyVersion !== route.connectionKeyVersion
      || openCodeConsoleModelSource(model) !== choice.source) return null;
    id = choice.id.slice("api:".length);
    revision = choice.keyVersion;
  } else {
    if (harness !== "claude" && harness !== "codex" && harness !== "copilot") return null;
    id = route.id;
    revision = route.revision;
  }
  const candidate = state.parsedByUuid.get(id);
  if (!candidate || (candidate.parsed.openCodeConsole === true) !== (harness === "opencode")
    || candidate.revision !== revision || !isAccountVaultItemUploaded({ revision })
    || !candidate.parsed.harnesses?.includes(harness)
    || !candidate.parsed.models.includes(model)) return null;
  // Warm sessions also check this boundary before reusing an existing plan.
  const listed = harness === "codex" || harness === "claude" ? candidate.parsed.modelsByHarness?.[harness] : undefined;
  if (listed !== undefined && !listed.includes(model)) return null;
  try {
    const cloud = runtimeConfig.isCloud ? runtimeConfig.isCloud() : isAdeCloudComputer();
    const machineKey = currentMachineKey(cloud);
    if (!cloud && !machineKey) return null;
    const separate = runtimeConfig.isKeptSeparate?.() === true;
    return materializeConnection(candidate.parsed, candidate.itemWhere, state.resolvedNativeKeys.get(id),
      machineKey, cloud, separate);
  } catch {
    return null;
  }
}

/**
 * Ensure the local vault cache has been read at least once for the current
 * signed-in account. Zero network requests; returns immediately once loaded.
 */
export async function ensureOpenCodeApiConnectionsLoaded(
  logger?: ApiConnectionsLogger | null,
): Promise<void> {
  enforceAccountOwnershipSync();
  const userId = currentAccountUserId();
  if (!userId || !runtimeConfig.getAccountVault) return;
  if (state.loaded && state.accountUserId === userId) return;
  await syncOpenCodeApiConnections({ pullVault: false, logger });
}

/**
 * `missing` only when the account answered just now and does not offer the model
 * here. `unknown` when that could not be checked: signed out, no vault bound yet
 * (a new Cloud computer before its first project opens), or a failed pull.
 */
export type OpenCodeApiConnectionReadiness = "ready" | "missing" | "unknown";

/**
 * Prepare synced API connections before starting an OpenCode session/terminal.
 * - Non-`daex-<uuid>` launches only ensure the local vault cache was read once
 *   (zero network).
 * - `daex-<uuid>` launches re-read the vault cache and pull if the requested
 *   model hasn't arrived yet (fresh computer, or saved moments ago elsewhere).
 *   A linked credential needs a fresh pull even with a warm connection row.
 */
async function prepareConnection(
  model: { providerID: string; id: string } | null | undefined,
  logger?: ApiConnectionsLogger | null,
): Promise<OpenCodeApiConnectionReadiness> {
  enforceAccountOwnershipSync();
  if (!model || !isOpenCodeApiConnectionProviderId(model.providerID)) {
    await ensureOpenCodeApiConnectionsLoaded(logger);
    return "ready";
  }
  const userId = currentAccountUserId();
  if (!userId || !runtimeConfig.getAccountVault) return "unknown";
  const uuid = model.providerID.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length);
  const available = () => currentAccountUserId() === userId && state.accountUserId === userId
    && state.connections.get(uuid)?.models.includes(model.id) === true;
  const local = await syncOpenCodeApiConnections({ pullVault: false, logger });
  if (local.ok && available() && (local.pulled || !state.connections.get(uuid)?.nativeKeyRef)) return "ready";
  // Always a real pull, however recent the last one was. Pulls are shared, so
  // the first may have started before the model was saved; the second cannot have.
  for (let pull = 0; pull < 2; pull += 1) {
    if (currentAccountUserId() !== userId) return "unknown";
    const refreshed = await syncOpenCodeApiConnections({ pullVault: true, logger });
    if (refreshed.ok && available()) return "ready";
    if (!refreshed.ok || !refreshed.pulled) return "unknown";
  }
  return "missing";
}

export async function ensureOpenCodeApiConnectionsForLaunch(
  model: { providerID: string; id: string } | null | undefined,
  logger?: ApiConnectionsLogger | null,
): Promise<void> {
  const readiness = await prepareConnection(model, logger);
  if (readiness === "unknown") {
    throw new Error("DAEX couldn’t check this model with your account. Check your connection and DAEX sign-in, then try again.");
  }
  if (readiness === "missing") {
    throw new Error("This model isn’t available on this computer. Check the model and computer access in Settings → Providers → API keys.");
  }
}

/** Current OpenCode provider blocks (`daex-<uuid>`) for the signed-in account. */
export function getOpenCodeApiConnectionProviders(): OpenCodeProviderMap {
  enforceAccountOwnershipSync();
  return buildProviderMapFrom(state.connections);
}

/** Non-secret base URL for a synced `daex-<uuid>` provider, or null when absent. */
export function getOpenCodeApiConnectionBaseUrl(providerId: string | null | undefined): string | null {
  enforceAccountOwnershipSync();
  if (!isOpenCodeApiConnectionProviderId(providerId)) return null;
  const uuid = providerId!.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length);
  return state.connections.get(uuid)?.baseUrl ?? null;
}

/** A saved endpoint is never a fallback credential for an unrelated model. */
export function apiConnectionModel(modelId?: string | null) {
  const id = modelId?.trim();
  if (!id) return null;
  const decoded = decodeOpenCodeRegistryId(id.startsWith("opencode/") ? id : "opencode/" + id);
  return decoded && isOpenCodeApiConnectionProviderId(decoded.openCodeProviderId) ? decoded : null;
}

/** Whether a registry model id (`opencode/daex-<uuid>/<model>`) can run here. */
export async function openCodeApiConnectionReadiness(modelId?: string | null): Promise<OpenCodeApiConnectionReadiness> {
  const route = apiConnectionModel(modelId);
  if (!route) return "missing";
  return prepareConnection({ providerID: route.openCodeProviderId, id: route.openCodeModelId });
}

/**
 * One-way SHA-256 fingerprint of the active synced account API connections
 * (no secret material). Used by `openCodeInventory.ts` to detect changes.
 */
export function openCodeApiConnectionsFingerprint(): string {
  enforceAccountOwnershipSync();
  return state.fullFingerprint;
}

/** Whether the signed-in account's connections have been read from the vault here. */
export function openCodeApiConnectionsLoaded(): boolean {
  enforceAccountOwnershipSync();
  return state.loaded;
}

/**
 * Whether a saved inventory row may be shown: always for OpenCode's own
 * providers, and for `daex-<uuid>` only while that connection (and model, when
 * named) is synced here.
 */
export function openCodeInventoryRowAllowed(providerId: string | null | undefined, modelId?: string): boolean {
  if (!isOpenCodeApiConnectionProviderId(providerId)) return true;
  enforceAccountOwnershipSync();
  const connection = state.connections.get(providerId!.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length));
  return connection !== undefined && (modelId === undefined || connection.models.includes(modelId));
}

// Picker metadata belongs to the current vault snapshot. A nickname edit or
// retest doesn't require restarting a server or re-probing a sleeping machine.
const modelSets = new WeakMap<StoredApiConnection, Set<string>>();
export function scopedInventoryModel(model: ModelDescriptor): ModelDescriptor | null {
  if (!isOpenCodeApiConnectionProviderId(model.openCodeProviderId)) return model;
  enforceAccountOwnershipSync();
  const row = state.connections.get(model.openCodeProviderId!.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length));
  const id = model.openCodeModelId;
  if (!row || !id) return null;
  let selected = modelSets.get(row);
  if (!selected) modelSets.set(row, selected = new Set(row.models));
  if (!selected.has(id)) return null;
  const displayName = connectionModelName(row, id);
  const apiKeyTested = hasTestedApiKey(row);
  if (model.displayName === displayName && model.apiKeyTested === apiKeyTested && model.apiConnectionName === row.name) return model;
  return { ...model, displayName, apiKeyTested, apiConnectionName: row.name };
}

/** Test hook: clear configuration and in-memory state. */
export function __resetOpenCodeApiConnectionsForTests(): void {
  syncEpoch += 1;
  inFlightSync = null;
  runtimeConfig = {
    getAccountVault: null,
    getAccountUserId: null,
    getMachineKey: null,
    isCloud: null,
    isKeptSeparate: null,
    logger: null,
  };
  state = emptyState();
}
