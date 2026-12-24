import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY,
  APP_STORE_CONNECT_MAX_VAULT_VALUE_CHARS,
  APP_STORE_CONNECT_OFF_HERE,
  APP_STORE_CONNECT_PENDING_DEVICE_KEY,
  APP_STORE_CONNECT_TEAMS_DEVICE_KEY,
  APP_STORE_CONNECT_TEAMS_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KIND,
  APP_STORE_CONNECT_VAULT_SCOPE,
  bundleToTeamSummaries,
  checkAppStoreConnectInput,
  decodeAppStoreConnectTeamsAddon,
  decodeAppStoreConnectVaultBundle,
  emptyAppStoreConnectStatus,
  encodeAppStoreConnectCredential,
  encodeAppStoreConnectTeamsAddon,
  isLegacyCombinedAppStoreConnectPayload,
  mergeAppStoreConnectVaultParts,
  normalizeAppStoreConnectProjectKey,
  normalizeAppStoreConnectTeamId,
  type AppStoreConnectLocalWebSessionStatus,
  type AppStoreConnectPendingKeySummary,
  type AppStoreConnectStatus,
  type AppStoreConnectTeamCredential,
  type AppStoreConnectVaultBundle,
  type AppStoreConnectVaultCredential,
  type AppleIdSignInSnapshot,
  type AppleIdSignInStartArgs,
} from "../../../shared/appStoreConnect";
import { normalizeWhereScope, type WhereScope } from "../../../shared/whereScope";
import {
  ACCOUNT_VAULT_NO_REVISION,
  type AccountVaultWhereAnswer,
  type AccountVaultWhereChange,
} from "../../../shared/types/accountVault";
import { beginPinnedToolDownload, ensurePinnedToolPath } from "../ai/pinnedProviderTools";
import {
  ASC_TOOL,
  checkAscCredential,
  findAppStoreConnectRawVaultRow,
  findAppStoreConnectVaultRow,
  readAllowLocalAscLogin,
  readAppStoreConnectBundleHere,
  readDeviceAppStoreConnectBundle,
  readDeviceAppStoreConnectBundleStrict,
  readLocalAscWebSessionStatus,
  reclaimStaleAscTempDirs,
  runAscReadJson,
  type AppStoreConnectVaultReader,
  type AscReadResult,
  type AppStoreConnectVaultRow,
  type AscCheckResult,
} from "./ascProcess";
import { createAppStoreConnectOverview } from "./appStoreConnectOverview";
import { lookupAscAppRecord, type AscAppRecordLookup, type AscSigningQuestion } from "./ascAppRecordLookup";
import { createAppleIdSignInManager, type AscWebRunner, type PendingAppleIdKey } from "./appleIdSignIn";
import { BRAND } from "../../../shared/brand";

/**
 * The account's App Store Connect keys (`app_store_connect` domain): status,
 * 1-click Apple ID onboarding, manual `.p8` connect, verify, multi-team
 * management, per-project team binding, disconnect, and computer scope.
 *
 * Signed in, the default team lives in the account vault at
 * `all / integration / appstore` in the single-key shape (for single-key
 * legacy clients and the cloud release builder), while additional teams and
 * per-project bindings live in `all / integration / appstore_teams` so older
 * desktop versions can never erase extra teams during Verify. Signed out, they
 * stay in this computer's encrypted credential file. A key is stored only
 * after Apple accepted it.
 */

type WhereItem = { scope: string; kind: typeof APP_STORE_CONNECT_VAULT_KIND; key: string };

export type AppStoreConnectVaultWriteOptions = {
  expectedRevision?: string;
  expectedAccountUserId?: string;
  where?: WhereScope | null;
};

export type AppStoreConnectVaultRemoveOptions = {
  expectedRevision?: string;
  expectedAccountUserId?: string;
};

export type AppStoreConnectVault = Omit<AppStoreConnectVaultReader, "list"> & {
  list(scope?: string): ReadonlyArray<AppStoreConnectVaultRow & { where?: WhereScope }>;
  /** False when refused, or (with `expectedRevision`) when the item changed since it was read. */
  set(
    scope: string,
    kind: typeof APP_STORE_CONNECT_VAULT_KIND,
    key: string,
    value: string,
    options?: AppStoreConnectVaultWriteOptions,
  ): boolean;
  remove(
    scope: string,
    kind: typeof APP_STORE_CONNECT_VAULT_KIND,
    key: string,
    options?: AppStoreConnectVaultRemoveOptions,
  ): boolean;
  setWhere?(items: ReadonlyArray<WhereItem>, change: AccountVaultWhereChange): Promise<AccountVaultWhereAnswer>;
};

export type AppStoreConnectDeviceStore = {
  getSettledSync?(key: string): string | null;
  getSync(key: string): string | null;
  setSync(key: string, value: string): void;
  deleteSync(key: string): void;
  /** Atomic single-lock read-modify-write across multiple keys (provided by EncryptedFileCredentialStore). */
  updateSync?(updater: (values: Record<string, string>) => boolean | void): void;
};

type Logger = { info(event: string, data?: Record<string, unknown>): void; warn(event: string, data?: Record<string, unknown>): void };

export type AppStoreConnectServiceDeps = {
  /** The account vault, only while signed in. */
  vault: () => AppStoreConnectVault | null;
  /** The signed-in DAEX account user ID, or null when signed out (prevents cross-account saves on shared vaults). */
  accountUserId?: () => string | null;
  /** This computer's encrypted credential file. */
  device: () => AppStoreConnectDeviceStore | null;
  /** One request to Apple with the key. Defaults to DAEX's `asc`. */
  check?: (credential: AppStoreConnectVaultCredential, options?: { signal?: AbortSignal }) => Promise<AscCheckResult>;
  /** One read-only asc command with a team's key. Defaults to DAEX's `asc` (tests replace it). */
  readJson?: (credential: AppStoreConnectVaultCredential, args: readonly string[]) => Promise<AscReadResult>;
  /** The file `daex asc` appends shipped work to on this computer; null when there is none. */
  activityFile?: () => string | null;
  /** Override `asc` binary resolution (mainly for tests). */
  resolveBinaryPath?: () => Promise<string>;
  /** Override `asc web` subprocess runner (mainly for tests). */
  webRunner?: AscWebRunner;
  /** Override local Apple web-session status probe (mainly for tests). */
  readLocalWebSession?: () => Promise<AppStoreConnectLocalWebSessionStatus>;
  /** Start fetching DAEX's `asc` ahead of a check. Defaults to the pinned tools cache. */
  prepare?: () => void;
  now?: () => Date;
  logger?: Logger;
  /** One coarse product fact per change: which change, and whether it worked. Never the key or its IDs. */
  record?: (action: "connected" | "verified" | "disconnected", outcome: "completed" | "failed") => void;
};

type CapturedDestination = {
  storage: "account" | "device";
  vault: AppStoreConnectVault | null;
  accountUserId: string | null;
};

const WHERE_ITEM: WhereItem = {
  scope: APP_STORE_CONNECT_VAULT_SCOPE,
  kind: APP_STORE_CONNECT_VAULT_KIND,
  key: APP_STORE_CONNECT_VAULT_KEY,
};
const TEAMS_WHERE_ITEM: WhereItem = {
  scope: APP_STORE_CONNECT_VAULT_SCOPE,
  kind: APP_STORE_CONNECT_VAULT_KIND,
  key: APP_STORE_CONNECT_TEAMS_VAULT_KEY,
};

const SIGNED_OUT_NOTE = `Saved on this computer only. Sign in to your ${BRAND.NAME} account to use it on your other computers and for cloud builds.`;
const DEVICE_WHILE_SIGNED_IN_NOTE = "Saved on this computer only, from before you signed in. Connect a key while signed in to save to your account.";
const STALE = "The key changed on another computer. Check its status again.";
const SIGN_IN_CHANGED = `Your ${BRAND.NAME} sign-in changed while Apple was checking the key. Nothing was saved; try again.`;
const UNREADABLE_ACCOUNT_ENTRY = `Your account's App Store Connect entry cannot be read on this computer. Refresh or update ${BRAND.NAME} before changing teams.`;
const CANCELLED = "Sign-in was cancelled.";

/** A refusal the card and Settings show as it is. */
export class AppStoreConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppStoreConnectError";
  }
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function createAppStoreConnectService(deps: AppStoreConnectServiceDeps) {
  const warn = (event: string, data?: Record<string, unknown>) => deps.logger?.warn(event, data);
  const resolveBinaryPath = deps.resolveBinaryPath
    ?? (async () => await ensurePinnedToolPath(ASC_TOOL, "the App Store Connect CLI (asc)"));
  const check = deps.check ?? (async (credential: AppStoreConnectVaultCredential, options?: { signal?: AbortSignal }) => await checkAscCredential(credential, {
    binaryPath: await resolveBinaryPath(),
    warn,
    signal: options?.signal,
  }));
  const prepare = deps.prepare ?? (() => beginPinnedToolDownload(ASC_TOOL));
  const now = deps.now ?? (() => new Date());
  let lastAppsCount: { keyId: string; count: number } | null = null;
  let cachedLocalWebSession: { atMs: number; status: AppStoreConnectLocalWebSessionStatus } | null = null;
  const LOCAL_WEB_SESSION_CACHE_TTL_MS = 30_000;
  // Best-effort startup reclamation of abandoned temp directories from crashed runs.
  void reclaimStaleAscTempDirs({ warn });

  const currentAccountUserId = (): string | null => deps.accountUserId?.()?.trim() || null;

  const captureDestination = (): CapturedDestination => {
    const vault = deps.vault();
    return {
      storage: vault ? "account" : "device",
      vault,
      accountUserId: vault ? currentAccountUserId() : null,
    };
  };

  const assertDestinationUnchanged = (captured: CapturedDestination): void => {
    const currentVault = deps.vault();
    const currentUser = currentVault ? currentAccountUserId() : null;
    if (currentVault !== captured.vault || currentUser !== captured.accountUserId) {
      throw new AppStoreConnectError(SIGN_IN_CHANGED);
    }
  };

  /** The vault (signed in), its rows (active and tombstone), and the bundle this computer may use, read once. */
  const readHere = (maintenance = true) => {
    const vault = deps.vault();
    const accountUserId = vault ? currentAccountUserId() : null;
    const rows = vault ? vault.list(APP_STORE_CONNECT_VAULT_SCOPE) : [];
    const row = vault ? findAppStoreConnectVaultRow(rows, APP_STORE_CONNECT_VAULT_KEY) : null;
    const rawRow = vault ? findAppStoreConnectRawVaultRow(rows, APP_STORE_CONNECT_VAULT_KEY) : null;
    const teamsRow = vault ? findAppStoreConnectVaultRow(rows, APP_STORE_CONNECT_TEAMS_VAULT_KEY) : null;
    const rawTeamsRow = vault ? findAppStoreConnectRawVaultRow(rows, APP_STORE_CONNECT_TEAMS_VAULT_KEY) : null;
    const store = deps.device();
    const device = maintenance ? store : store?.getSettledSync ? { getSync: store.getSettledSync.bind(store) } : null;
    const here = readAppStoreConnectBundleHere({ vault, device, row, rawRow, teamsRow, warn });
    const allowLocalAscLogin = readAllowLocalAscLogin(device, warn);
    return { vault, accountUserId, row, rawRow, teamsRow, rawTeamsRow, here, allowLocalAscLogin };
  };

  /**
   * Proactively split a pre-migration combined multi-team payload (account OR
   * device-only) into single-key primary + companion teams entry using CAS /
   * atomic updateSync so older desktop clients running Verify can no longer
   * erase extra teams or bindings.
   */
  const migrateLegacyCombinedIfNeeded = (snapshot: ReturnType<typeof readHere>): void => {
    const { vault, accountUserId, row, rawRow, teamsRow, rawTeamsRow, here } = snapshot;
    if (here.state !== "ready") return;
    if (here.storage === "account") {
      if (!vault || !row || teamsRow) return;
      const primaryRaw = vault.get(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY);
      if (!isLegacyCombinedAppStoreConnectPayload(primaryRaw)) return;
      try {
        saveBundleToTarget(vault, "account", here.bundle, {
          primaryRevision: rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
          teamsRevision: rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
          hasActiveTeamsRow: false,
          primaryWhere: row.where,
          expectedAccountUserId: accountUserId,
        });
      } catch {
        // Best-effort opportunistic CAS migration; stale or refused writes are retried later.
      }
      return;
    }
    if (here.storage === "device") {
      const device = deps.device();
      if (!device) return;
      try {
        if (device.updateSync) {
          // Re-read and decode INSIDE the device file lock so concurrent
          // disconnects or modifications can never be resurrected by a stale snapshot.
          device.updateSync((values) => {
            const primaryRaw = values[APP_STORE_CONNECT_DEVICE_KEY] ?? null;
            const companionRaw = values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY] ?? null;
            if (!primaryRaw || companionRaw || !isLegacyCombinedAppStoreConnectPayload(primaryRaw)) return;
            const decoded = decodeAppStoreConnectVaultBundle(primaryRaw);
            if (!decoded) return;
            writeDeviceBundleIntoMap(values, decoded);
          });
        } else {
          const primaryRaw = device.getSync(APP_STORE_CONNECT_DEVICE_KEY);
          const companionRaw = device.getSync(APP_STORE_CONNECT_TEAMS_DEVICE_KEY);
          if (!primaryRaw || companionRaw || !isLegacyCombinedAppStoreConnectPayload(primaryRaw)) return;
          const decoded = decodeAppStoreConnectVaultBundle(primaryRaw);
          if (!decoded) return;
          writeDeviceBundle(decoded);
        }
      } catch {
        // Best-effort migration; retried on next status read.
      }
    }
  };

  const readPendingKeyMap = (raw: string | null | undefined): Record<string, PendingAppleIdKey> => {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const rec = parsed as Record<string, unknown>;
      // Migrate legacy single-slot format `{ keyId, issuerId, privateKeyPem, ... }`.
      if (typeof rec.keyId === "string" && typeof rec.privateKeyPem === "string") {
        const entry = rec as PendingAppleIdKey;
        return { [entry.keyId]: entry };
      }
      const out: Record<string, PendingAppleIdKey> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as PendingAppleIdKey).keyId === "string") {
          out[k] = v as PendingAppleIdKey;
        }
      }
      return out;
    } catch {
      return {};
    }
  };

  const pendingKeyBelongsToAccount = (entry: PendingAppleIdKey, accountUserId: string | null): boolean => {
    const owner = typeof entry.accountUserId === "string" && entry.accountUserId.trim()
      ? entry.accountUserId.trim()
      : null;
    return owner === accountUserId;
  };

  const isVaultRevisionConfirmed = (revision: string | undefined): boolean =>
    Boolean(revision && !revision.startsWith("local:") && revision !== ACCOUNT_VAULT_NO_REVISION);

  const reconcileAndListPendingKeySummaries = (
    snapshot: ReturnType<typeof readHere>,
  ): AppStoreConnectPendingKeySummary[] => {
    try {
      const accountUserId = snapshot.accountUserId;
      const map = readPendingKeyMap(deps.device()?.getSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY));
      const confirmedIdsToPrune: string[] = [];
      const visible: AppStoreConnectPendingKeySummary[] = [];
      for (const entry of Object.values(map)) {
        if (!pendingKeyBelongsToAccount(entry, accountUserId)) continue;
        if (snapshot.here.state === "ready") {
          const matchingTeam = snapshot.here.bundle.teams.find(
            (team) => team.keyId === entry.keyId && team.issuerId === entry.issuerId,
          );
          if (matchingTeam) {
            // Device storage is durable immediately; account storage is only
            // durable once the server confirms the row's revision (not `local:<seq>`).
            const isConfirmed = snapshot.here.storage === "device"
              || (isVaultRevisionConfirmed(snapshot.rawRow?.revision)
                && (!snapshot.teamsRow || isVaultRevisionConfirmed(snapshot.rawTeamsRow?.revision)));
            if (isConfirmed) {
              confirmedIdsToPrune.push(entry.keyId);
            }
            // Key is already active locally; do not show a spurious recovery banner
            // while keeping it encrypted until server confirmation.
            continue;
          }
        }
        visible.push({
          keyId: entry.keyId,
          issuerId: entry.issuerId,
          keyName: entry.keyName ?? null,
          teamName: entry.teamName ?? null,
          createdAt: entry.createdAt,
        });
      }
      for (const id of confirmedIdsToPrune) {
        clearPendingKey(id);
      }
      return visible;
    } catch {
      return [];
    }
  };

  const assertAccountEntryWritable = (here: ReturnType<typeof readHere>["here"]): void => {
    if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
    if (here.state === "unreadable") throw new AppStoreConnectError(UNREADABLE_ACCOUNT_ENTRY);
  };

  const isAccountSnapshotConfirmed = (snapshot: ReturnType<typeof readHere>): boolean =>
    snapshot.here.state === "ready"
    && snapshot.here.storage === "account"
    && isVaultRevisionConfirmed(snapshot.rawRow?.revision)
    && (!snapshot.teamsRow || isVaultRevisionConfirmed(snapshot.rawTeamsRow?.revision));

  /**
   * Drop any local device-only App Store Connect copy ONLY once the account
   * vault has a server-confirmed revision (never `local:<seq>`) that preserves
   * every device team and project binding verbatim. This ensures a relay CAS
   * conflict during migration can never destroy the only copy of device keys.
   */
  const pruneMigratedDeviceCopyIfConfirmed = (snapshot: ReturnType<typeof readHere>): void => {
    if (!isAccountSnapshotConfirmed(snapshot) || snapshot.here.state !== "ready") return;
    const accountBundle = snapshot.here.bundle;
    const isDeviceBundleFullyPreserved = (deviceBundle: AppStoreConnectVaultBundle | null): boolean => Boolean(
      deviceBundle
      && deviceBundle.teams.every((dt) => accountBundle.teams.some(
        (at) => at.id === dt.id && at.keyId === dt.keyId && at.issuerId === dt.issuerId && at.privateKeyPem === dt.privateKeyPem,
      ))
      && Object.entries(deviceBundle.projectTeams).every(
        ([pk, tid]) => accountBundle.projectTeams[pk] === tid,
      ),
    );
    const device = deps.device();
    if (!device) return;
    if (device.updateSync) {
      // Compare and delete atomically inside the device file lock so a
      // concurrently replaced unconfirmed device key can never be deleted.
      try {
        device.updateSync((values) => {
          const hasPrimary = Object.prototype.hasOwnProperty.call(values, APP_STORE_CONNECT_DEVICE_KEY);
          const hasTeams = Object.prototype.hasOwnProperty.call(values, APP_STORE_CONNECT_TEAMS_DEVICE_KEY);
          if (!hasPrimary && !hasTeams) return;
          const rawPrimary = hasPrimary ? values[APP_STORE_CONNECT_DEVICE_KEY] : null;
          const rawTeams = hasTeams ? values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY] : null;
          if (rawTeams != null && !decodeAppStoreConnectTeamsAddon(rawTeams)) return;
          if (rawPrimary == null) return;
          const currentDevice = mergeAppStoreConnectVaultParts(rawPrimary, rawTeams);
          if (isDeviceBundleFullyPreserved(currentDevice)) {
            delete values[APP_STORE_CONNECT_DEVICE_KEY];
            delete values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY];
          }
        });
      } catch (error) {
        warn("app_store_connect.device_delete_failed", { message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    const deviceBundle = readDeviceAppStoreConnectBundle(device, warn);
    if (isDeviceBundleFullyPreserved(deviceBundle)) {
      dropDeviceCopy();
    }
  };

  const readStatus = (maintenance: boolean): AppStoreConnectStatus => {
    const snapshot = readHere(maintenance);
    if (maintenance) {
      migrateLegacyCombinedIfNeeded(snapshot);
      pruneMigratedDeviceCopyIfConfirmed(snapshot);
    }
    const { vault, row, here, allowLocalAscLogin } = snapshot;
    const pendingKeys = maintenance ? reconcileAndListPendingKeySummaries(snapshot) : [];
    const base = {
      storageNote: !vault ? SIGNED_OUT_NOTE : here.state === "ready" && here.storage === "device" ? DEVICE_WHILE_SIGNED_IN_NOTE : null,
      where: row?.where ? normalizeWhereScope(row.where) : null,
      canChooseComputers: Boolean(vault?.setWhere),
      allowLocalAscLogin,
      ...(pendingKeys.length > 0 ? { pendingKeys } : {}),
    };
    if (here.state === "ready") {
      const { bundle } = here;
      const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0]!;
      return emptyAppStoreConnectStatus({
        ...base,
        connected: true,
        keyId: primary.keyId,
        issuerId: primary.issuerId,
        keyName: primary.keyName ?? null,
        teamName: primary.teamName ?? null,
        verifiedAt: primary.verifiedAt ?? null,
        storage: here.storage,
        teams: bundleToTeamSummaries(bundle),
        projectTeams: { ...bundle.projectTeams },
        appsCount: lastAppsCount?.keyId === primary.keyId ? lastAppsCount.count : null,
      });
    }
    if (here.state === "off_here") return emptyAppStoreConnectStatus({ ...base, storage: "account", offHere: true });
    return emptyAppStoreConnectStatus(base);
  };
  const getStatus = () => readStatus(true);

  /** Ask Apple; a refusal becomes the sentence to show. */
  const checkWithApple = async (
    credential: AppStoreConnectVaultCredential,
    signal?: AbortSignal,
  ): Promise<number | null> => {
    if (signal?.aborted) throw new AppStoreConnectError(CANCELLED);
    let result: AscCheckResult;
    try {
      result = await check(credential, signal ? { signal } : undefined);
    } catch (error) {
      throw new AppStoreConnectError(error instanceof Error ? error.message : String(error));
    }
    if (signal?.aborted) throw new AppStoreConnectError(CANCELLED);
    if (!result.ok) {
      warn("app_store_connect.check_failed", { kind: result.failure.kind, keyId: credential.keyId });
      throw new AppStoreConnectError(result.failure.message);
    }
    if (typeof result.appsCount === "number") {
      lastAppsCount = { keyId: credential.keyId, count: result.appsCount };
      return result.appsCount;
    }
    return null;
  };

  const writeDeviceBundleIntoMap = (values: Record<string, string>, bundle: AppStoreConnectVaultBundle): void => {
    const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0];
    if (!primary) throw new AppStoreConnectError("App Store Connect bundle must contain at least one team.");
    values[APP_STORE_CONNECT_DEVICE_KEY] = encodeAppStoreConnectCredential(primary);
    const addon = encodeAppStoreConnectTeamsAddon(bundle);
    if (addon) {
      values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY] = addon;
    } else {
      delete values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY];
    }
  };

  const writeDeviceBundle = (bundle: AppStoreConnectVaultBundle): void => {
    const device = deps.device();
    if (!device) throw new AppStoreConnectError(`${BRAND.NAME} cannot save credentials on this computer.`);
    if (device.updateSync) {
      device.updateSync((values) => {
        writeDeviceBundleIntoMap(values, bundle);
      });
      return;
    }
    const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0];
    if (!primary) throw new AppStoreConnectError("App Store Connect bundle must contain at least one team.");
    const addon = encodeAppStoreConnectTeamsAddon(bundle);
    // Ordering rule (zero credential loss on partial failure):
    // - Adding/updating companion: write companion (holding all teams) BEFORE primary.
    // - Removing companion: write primary FIRST so the surviving team is safe before deleting companion.
    if (addon) {
      device.setSync(APP_STORE_CONNECT_TEAMS_DEVICE_KEY, addon);
      device.setSync(APP_STORE_CONNECT_DEVICE_KEY, encodeAppStoreConnectCredential(primary));
    } else {
      device.setSync(APP_STORE_CONNECT_DEVICE_KEY, encodeAppStoreConnectCredential(primary));
      try {
        device.deleteSync(APP_STORE_CONNECT_TEAMS_DEVICE_KEY);
      } catch {
        // Ignore absent companion key.
      }
    }
  };

  const dropDeviceCopy = (): void => {
    try {
      const device = deps.device();
      if (!device) return;
      if (device.updateSync) {
        device.updateSync((values) => {
          delete values[APP_STORE_CONNECT_DEVICE_KEY];
          delete values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY];
        });
      } else {
        device.deleteSync(APP_STORE_CONNECT_DEVICE_KEY);
        device.deleteSync(APP_STORE_CONNECT_TEAMS_DEVICE_KEY);
      }
    } catch (error) {
      // Left behind, it comes back as this computer's key after a sign-out.
      warn("app_store_connect.device_delete_failed", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  const saveBundleToTarget = (
    vault: AppStoreConnectVault | null,
    storage: "account" | "device",
    bundle: AppStoreConnectVaultBundle,
    options?: {
      primaryRevision?: string;
      teamsRevision?: string;
      hasActiveTeamsRow?: boolean;
      primaryWhere?: WhereScope;
      expectedAccountUserId?: string | null;
      /**
       * Write `appstore` BEFORE `appstore_teams` when the previous default team
       * is being removed, so a CAS failure on `appstore` never leaves the
       * companion missing the old primary team (which would hide surviving teams).
       */
      primaryFirst?: boolean;
    },
  ): void => {
    if (storage === "device") {
      writeDeviceBundle(bundle);
      return;
    }
    if (!vault) {
      throw new AppStoreConnectError(`${BRAND.NAME} could not save the key to your account. Try again.`);
    }
    const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0];
    if (!primary) throw new AppStoreConnectError("App Store Connect bundle must contain at least one team.");

    const expectedAccountUserId = options?.expectedAccountUserId ?? undefined;
    const primaryRevision = options?.primaryRevision ?? ACCOUNT_VAULT_NO_REVISION;
    const teamsRevision = options?.teamsRevision ?? ACCOUNT_VAULT_NO_REVISION;
    const primaryPayload = encodeAppStoreConnectCredential(primary);
    const addonPayload = encodeAppStoreConnectTeamsAddon(bundle);

    if (
      primaryPayload.length > APP_STORE_CONNECT_MAX_VAULT_VALUE_CHARS
      || (addonPayload !== null && addonPayload.length > APP_STORE_CONNECT_MAX_VAULT_VALUE_CHARS)
    ) {
      throw new AppStoreConnectError(
        `App Store Connect teams and project bindings exceed your ${BRAND.NAME} account storage limit. Remove unused project overrides or teams and try again.`,
      );
    }

    // Pre-verify BOTH local vault revisions + account owner BEFORE mutating
    // either row so a local CAS mismatch on the second row can never leave
    // the first row queued alone.
    if (expectedAccountUserId !== undefined && currentAccountUserId() !== expectedAccountUserId) {
      throw new AppStoreConnectError(SIGN_IN_CHANGED);
    }
    const currentRows = vault.list(APP_STORE_CONNECT_VAULT_SCOPE);
    const currentRawPrimary = findAppStoreConnectRawVaultRow(currentRows, APP_STORE_CONNECT_VAULT_KEY);
    const currentRawTeams = findAppStoreConnectRawVaultRow(currentRows, APP_STORE_CONNECT_TEAMS_VAULT_KEY);
    const currentPrimaryRev = currentRawPrimary?.revision ?? ACCOUNT_VAULT_NO_REVISION;
    const currentTeamsRev = currentRawTeams?.revision ?? ACCOUNT_VAULT_NO_REVISION;
    if (
      currentPrimaryRev !== primaryRevision
      || ((addonPayload || options?.hasActiveTeamsRow) && currentTeamsRev !== teamsRevision)
    ) {
      throw new AppStoreConnectError(STALE);
    }

    // Ordering rule (zero credential loss on partial CAS failure):
    // - When writing a companion that still contains the previous default team,
    //   write `appstore_teams` first with CAS, then write single-key `appstore`.
    // - When removing the default team (`primaryFirst: true`) OR removing the
    //   companion (shrinking to 1 team with no project bindings), write
    //   single-key `appstore` FIRST so a CAS conflict on `appstore` can NEVER
    //   drop the old primary from `appstore_teams` or delete `appstore_teams`
    //   before `appstore` switches to the surviving team.
    if (addonPayload && !options?.primaryFirst) {
      const addonOk = vault.set(
        APP_STORE_CONNECT_VAULT_SCOPE,
        APP_STORE_CONNECT_VAULT_KIND,
        APP_STORE_CONNECT_TEAMS_VAULT_KEY,
        addonPayload,
        {
          expectedRevision: teamsRevision,
          ...(expectedAccountUserId ? { expectedAccountUserId } : {}),
          ...(options?.primaryWhere !== undefined ? { where: options.primaryWhere } : {}),
        },
      );
      if (!addonOk) throw new AppStoreConnectError(STALE);

      const primaryOk = vault.set(
        APP_STORE_CONNECT_VAULT_SCOPE,
        APP_STORE_CONNECT_VAULT_KIND,
        APP_STORE_CONNECT_VAULT_KEY,
        primaryPayload,
        {
          expectedRevision: primaryRevision,
          ...(expectedAccountUserId ? { expectedAccountUserId } : {}),
        },
      );
      if (!primaryOk) {
        throw new AppStoreConnectError(STALE);
      }
    } else if (addonPayload && options?.primaryFirst) {
      const primaryOk = vault.set(
        APP_STORE_CONNECT_VAULT_SCOPE,
        APP_STORE_CONNECT_VAULT_KIND,
        APP_STORE_CONNECT_VAULT_KEY,
        primaryPayload,
        {
          expectedRevision: primaryRevision,
          ...(expectedAccountUserId ? { expectedAccountUserId } : {}),
        },
      );
      if (!primaryOk) {
        throw new AppStoreConnectError(STALE);
      }

      const addonOk = vault.set(
        APP_STORE_CONNECT_VAULT_SCOPE,
        APP_STORE_CONNECT_VAULT_KIND,
        APP_STORE_CONNECT_TEAMS_VAULT_KEY,
        addonPayload,
        {
          expectedRevision: teamsRevision,
          ...(expectedAccountUserId ? { expectedAccountUserId } : {}),
          ...(options?.primaryWhere !== undefined ? { where: options.primaryWhere } : {}),
        },
      );
      if (!addonOk) throw new AppStoreConnectError(STALE);
    } else {
      const primaryOk = vault.set(
        APP_STORE_CONNECT_VAULT_SCOPE,
        APP_STORE_CONNECT_VAULT_KIND,
        APP_STORE_CONNECT_VAULT_KEY,
        primaryPayload,
        {
          expectedRevision: primaryRevision,
          ...(expectedAccountUserId ? { expectedAccountUserId } : {}),
        },
      );
      if (!primaryOk) {
        throw new AppStoreConnectError(STALE);
      }

      if (options?.hasActiveTeamsRow) {
        const removeAddonOk = vault.remove(
          APP_STORE_CONNECT_VAULT_SCOPE,
          APP_STORE_CONNECT_VAULT_KIND,
          APP_STORE_CONNECT_TEAMS_VAULT_KEY,
          {
            expectedRevision: teamsRevision,
            ...(expectedAccountUserId ? { expectedAccountUserId } : {}),
          },
        );
        if (!removeAddonOk) throw new AppStoreConnectError(STALE);
      }
    }
  };

  const mergeCredentialIntoBundle = (
    existing: AppStoreConnectVaultBundle | null,
    credential: AppStoreConnectVaultCredential,
    options: { addTeam: boolean; projectKey?: string | null },
  ): AppStoreConnectVaultBundle => {
    const teamId = normalizeAppStoreConnectTeamId(credential.issuerId);
    const nextTeam: AppStoreConnectTeamCredential = { ...credential, id: teamId };
    const normalizedProjectKey = options.projectKey ? normalizeAppStoreConnectProjectKey(options.projectKey) : "";
    if (!existing) {
      const bindings: Record<string, string> = {};
      if (normalizedProjectKey) bindings[normalizedProjectKey] = teamId;
      return { defaultTeamId: teamId, teams: [nextTeam], projectTeams: bindings };
    }
    // Always preserve other connected teams and project bindings when rotating
    // or adding a key (including from legacy/iOS callers that omit `addTeam`).
    const existingIdx = existing.teams.findIndex((t) => t.id === teamId);
    const teams = existingIdx >= 0
      ? existing.teams.map((t, idx) => (idx === existingIdx ? { ...nextTeam, teamName: nextTeam.teamName ?? t.teamName ?? null } : t))
      : [...existing.teams, nextTeam];
    const projectTeams = { ...existing.projectTeams };
    if (normalizedProjectKey) {
      projectTeams[normalizedProjectKey] = teamId;
    }
    return {
      defaultTeamId: options.addTeam ? (existing.defaultTeamId || teamId) : teamId,
      teams,
      projectTeams,
    };
  };

  /** Check the key with Apple, then save it. Throws the sentence to show when it is refused. */
  const connectKey = async (
    rawArgs: unknown,
    internal?: { signal?: AbortSignal; expectedDestination?: CapturedDestination },
  ): Promise<AppStoreConnectStatus> => {
    if (internal?.signal?.aborted) throw new AppStoreConnectError(CANCELLED);
    const record = asRecord(rawArgs);
    const pendingKeyId = typeof record.pendingKeyId === "string" && record.pendingKeyId.trim()
      ? record.pendingKeyId.trim().toUpperCase()
      : null;
    const dest = internal?.expectedDestination ?? captureDestination();
    assertDestinationUnchanged(dest);
    let connectRecord = record;
    if (pendingKeyId) {
      const pendingMap = readPendingKeyMap(deps.device()?.getSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY));
      const pending = pendingMap[pendingKeyId];
      if (!pending || !pendingKeyBelongsToAccount(pending, dest.accountUserId)) {
        throw new AppStoreConnectError(`Pending App Store Connect key ${pendingKeyId} was not found on this computer.`);
      }
      connectRecord = {
        ...record,
        keyId: pending.keyId,
        issuerId: pending.issuerId,
        privateKeyPem: pending.privateKeyPem,
        keyName: pending.keyName ?? null,
        teamName: pending.teamName ?? null,
        addTeam: record.addTeam !== false,
        projectKey: typeof record.projectKey === "string" ? record.projectKey : pending.projectKey ?? null,
      };
    }
    const input = checkAppStoreConnectInput(connectRecord);
    if (!input.ok) throw new AppStoreConnectError(input.error);
    const addTeam = connectRecord.addTeam === true;
    const migrateDeviceKeys = connectRecord.migrateDeviceKeys === true;
    const projectKey = typeof connectRecord.projectKey === "string" && connectRecord.projectKey.trim()
      ? connectRecord.projectKey.trim()
      : null;

    // Where the key goes (account or this computer) and which account owns it
    // must hold before and after Apple's check. Also refuse withheld or
    // unreadable account entries BEFORE contacting Apple.
    const before = readHere();
    assertAccountEntryWritable(before.here);

    await checkWithApple(input.value, internal?.signal);
    if (internal?.signal?.aborted) throw new AppStoreConnectError(CANCELLED);
    assertDestinationUnchanged(dest);

    const latest = readHere();
    assertAccountEntryWritable(latest.here);
    if (internal?.signal?.aborted) throw new AppStoreConnectError(CANCELLED);

    const credential: AppStoreConnectVaultCredential = { ...input.value, verifiedAt: now().toISOString() };

    if (dest.storage === "account" && dest.vault) {
      // Never silently merge device-only teams/bindings into the account vault
      // unless the caller explicitly asked to migrate them.
      let existingAccountBundle: AppStoreConnectVaultBundle | null =
        latest.here.state === "ready" && latest.here.storage === "account" ? latest.here.bundle : null;
      const existingDeviceBundle = readDeviceAppStoreConnectBundle(deps.device(), warn);
      if (migrateDeviceKeys && existingDeviceBundle) {
        if (!existingAccountBundle) {
          existingAccountBundle = existingDeviceBundle;
        } else {
          // Merge device-only teams and non-conflicting project bindings into the existing account bundle.
          const mergedTeams = [...existingAccountBundle.teams];
          const existingIds = new Set(mergedTeams.map((t) => t.id));
          for (const deviceTeam of existingDeviceBundle.teams) {
            if (!existingIds.has(deviceTeam.id)) {
              mergedTeams.push(deviceTeam);
              existingIds.add(deviceTeam.id);
            }
          }
          const mergedBindings = { ...existingDeviceBundle.projectTeams, ...existingAccountBundle.projectTeams };
          existingAccountBundle = {
            defaultTeamId: existingAccountBundle.defaultTeamId,
            teams: mergedTeams,
            projectTeams: mergedBindings,
          };
        }
      }
      const nextBundle = mergeCredentialIntoBundle(existingAccountBundle, credential, { addTeam, projectKey });
      saveBundleToTarget(dest.vault, "account", nextBundle, {
        primaryRevision: latest.rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
        teamsRevision: latest.rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
        hasActiveTeamsRow: Boolean(latest.teamsRow),
        primaryWhere: latest.row?.where,
        expectedAccountUserId: dest.accountUserId,
      });
      // Do NOT delete the device copy immediately on queued account writes
      // (`local:<seq>`): `getStatus()` invokes `pruneMigratedDeviceCopyIfConfirmed`
      // which drops the redundant device copy ONLY once the relay confirms the
      // account rows with every device team and project binding preserved verbatim.
      // Likewise, retain any encrypted pending key until server confirmation.
      deps.logger?.info("app_store_connect.connected", { keyId: credential.keyId, signedIn: true, teams: nextBundle.teams.length });
    } else {
      const existingDeviceBundle = latest.here.state === "ready" && latest.here.storage === "device"
        ? latest.here.bundle
        : null;
      const nextBundle = mergeCredentialIntoBundle(existingDeviceBundle, credential, { addTeam, projectKey });
      saveBundleToTarget(null, "device", nextBundle);
      if (pendingKeyId) clearPendingKey(pendingKeyId);
      deps.logger?.info("app_store_connect.connected", { keyId: credential.keyId, signedIn: false, teams: nextBundle.teams.length });
    }
    return getStatus();
  };

  /**
   * Ask Apple again with the saved key (default team or `teamId`) and record
   * when it worked, where the key already is. Never moves it, never writes
   * over a key another computer replaced meanwhile, and never resurrects a
   * disconnected device key.
   */
  const verifyKey = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const requestedTeamId = typeof args.teamId === "string" && args.teamId.trim()
      ? normalizeAppStoreConnectTeamId(args.teamId)
      : null;
    const dest = captureDestination();
    const { vault, row, rawRow, teamsRow, rawTeamsRow, here } = readHere();
    assertAccountEntryWritable(here);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    const targetTeam = requestedTeamId
      ? here.bundle.teams.find((t) => t.id === requestedTeamId)
      : here.bundle.teams.find((t) => t.id === here.bundle.defaultTeamId) ?? here.bundle.teams[0];
    if (!targetTeam) throw new AppStoreConnectError("That App Store Connect team is no longer connected.");

    await checkWithApple(targetTeam);
    assertDestinationUnchanged(dest);
    const verifiedAt = now().toISOString();

    if (here.storage === "device") {
      // Atomically reread + verify exact key + update ONLY `verifiedAt` inside a
      // single file lock (`updateSync`) so concurrent cross-process edits or
      // disconnects can never be overwritten or resurrected.
      const device = deps.device();
      if (!device) throw new AppStoreConnectError(STALE);
      const applyVerifiedAt = (currentDevice: AppStoreConnectVaultBundle | null): AppStoreConnectVaultBundle => {
        if (!currentDevice) throw new AppStoreConnectError(STALE);
        const currentTeam = currentDevice.teams.find((t) => t.id === targetTeam.id);
        if (
          !currentTeam
          || currentTeam.keyId !== targetTeam.keyId
          || currentTeam.issuerId !== targetTeam.issuerId
          || currentTeam.privateKeyPem !== targetTeam.privateKeyPem
        ) {
          throw new AppStoreConnectError(STALE);
        }
        return {
          ...currentDevice,
          teams: currentDevice.teams.map((t) => (t.id === targetTeam.id ? { ...t, verifiedAt } : t)),
        };
      };
      if (device.updateSync) {
        device.updateSync((values) => {
          const hasPrimary = Object.prototype.hasOwnProperty.call(values, APP_STORE_CONNECT_DEVICE_KEY);
          const hasTeams = Object.prototype.hasOwnProperty.call(values, APP_STORE_CONNECT_TEAMS_DEVICE_KEY);
          const rawPrimary = hasPrimary ? values[APP_STORE_CONNECT_DEVICE_KEY] : null;
          const rawTeams = hasTeams ? values[APP_STORE_CONNECT_TEAMS_DEVICE_KEY] : null;
          if (rawTeams != null && !decodeAppStoreConnectTeamsAddon(rawTeams)) {
            throw new AppStoreConnectError(UNREADABLE_ACCOUNT_ENTRY);
          }
          const currentDevice = mergeAppStoreConnectVaultParts(rawPrimary, rawTeams);
          const nextBundle = applyVerifiedAt(currentDevice);
          writeDeviceBundleIntoMap(values, nextBundle);
        });
      } else {
        const strictDevice = readDeviceAppStoreConnectBundleStrict(device, warn);
        if (strictDevice.state === "unreadable") throw new AppStoreConnectError(UNREADABLE_ACCOUNT_ENTRY);
        writeDeviceBundle(applyVerifiedAt(strictDevice.state === "ready" ? strictDevice.bundle : null));
      }
      return getStatus();
    }

    const nextBundle: AppStoreConnectVaultBundle = {
      ...here.bundle,
      teams: here.bundle.teams.map((t) => (t.id === targetTeam.id ? { ...t, verifiedAt } : t)),
    };
    saveBundleToTarget(vault, "account", nextBundle, {
      primaryRevision: rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      teamsRevision: rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      hasActiveTeamsRow: Boolean(teamsRow),
      primaryWhere: row?.where,
      expectedAccountUserId: dest.accountUserId,
    });
    return getStatus();
  };

  /** Remove connected keys from the active storage (account vault when signed in with account keys, else this computer). */
  const disconnectKey = async (): Promise<AppStoreConnectStatus> => {
    const dest = captureDestination();
    const { vault, row, teamsRow, here } = readHere();
    const removeOpts: AppStoreConnectVaultRemoveOptions = dest.accountUserId
      ? { expectedAccountUserId: dest.accountUserId }
      : {};
    if (vault && (row || teamsRow)) {
      // Remove the companion row BEFORE tombstoning the primary row so a
      // partial failure can never leave an orphaned `appstore_teams` that
      // resurrects disconnected teams upon reconnecting the same key.
      if (teamsRow && !vault.remove(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_TEAMS_VAULT_KEY, removeOpts)) {
        throw new AppStoreConnectError(`${BRAND.NAME} could not remove the key from your account. Try again.`);
      }
      if (row && !vault.remove(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY, removeOpts)) {
        throw new AppStoreConnectError(`${BRAND.NAME} could not remove the key from your account. Try again.`);
      }
    } else if ((here.state === "ready" && here.storage === "device") || !vault) {
      dropDeviceCopy();
    }
    lastAppsCount = null;
    deps.logger?.info("app_store_connect.disconnected", {});
    return getStatus();
  };

  /** Switch the account-wide default team when multiple teams are connected. */
  const setDefaultTeam = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const teamId = typeof args.teamId === "string" ? normalizeAppStoreConnectTeamId(args.teamId) : "";
    const dest = captureDestination();
    const { vault, row, rawRow, teamsRow, rawTeamsRow, here } = readHere();
    assertAccountEntryWritable(here);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    if (!here.bundle.teams.some((t) => t.id === teamId)) {
      throw new AppStoreConnectError("Pick one of your connected App Store Connect teams.");
    }
    const nextBundle: AppStoreConnectVaultBundle = { ...here.bundle, defaultTeamId: teamId };
    saveBundleToTarget(vault, here.storage, nextBundle, {
      primaryRevision: rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      teamsRevision: rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      hasActiveTeamsRow: Boolean(teamsRow),
      primaryWhere: row?.where,
      expectedAccountUserId: dest.accountUserId,
    });
    return getStatus();
  };

  /** Remove a single team; if it was the last team, disconnects with revision protection. */
  const removeTeam = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const teamId = typeof args.teamId === "string" ? normalizeAppStoreConnectTeamId(args.teamId) : "";
    const dest = captureDestination();
    const { vault, row, rawRow, teamsRow, rawTeamsRow, here } = readHere();
    assertAccountEntryWritable(here);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    const remaining = here.bundle.teams.filter((t) => t.id !== teamId);
    if (remaining.length === here.bundle.teams.length) {
      throw new AppStoreConnectError("That App Store Connect team is not connected.");
    }
    if (remaining.length === 0) {
      return await recorded("disconnected", async () => {
        if (here.storage === "account") {
          if (!vault) throw new AppStoreConnectError(SIGN_IN_CHANGED);
          // Pre-check BOTH revisions before removing either row, and remove the
          // companion BEFORE the primary so a failed companion removal never
          // leaves an orphan behind a tombstoned primary.
          const currentRows = vault.list(APP_STORE_CONNECT_VAULT_SCOPE);
          const currentPrimaryRev = findAppStoreConnectRawVaultRow(currentRows, APP_STORE_CONNECT_VAULT_KEY)?.revision ?? ACCOUNT_VAULT_NO_REVISION;
          const currentTeamsRev = findAppStoreConnectRawVaultRow(currentRows, APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.revision ?? ACCOUNT_VAULT_NO_REVISION;
          const expectedPrimaryRev = rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION;
          const expectedTeamsRev = rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION;
          if (currentPrimaryRev !== expectedPrimaryRev || (teamsRow && currentTeamsRev !== expectedTeamsRev)) {
            throw new AppStoreConnectError(STALE);
          }
          if (teamsRow) {
            const teamsRemoved = vault.remove(
              APP_STORE_CONNECT_VAULT_SCOPE,
              APP_STORE_CONNECT_VAULT_KIND,
              APP_STORE_CONNECT_TEAMS_VAULT_KEY,
              {
                expectedRevision: expectedTeamsRev,
                ...(dest.accountUserId ? { expectedAccountUserId: dest.accountUserId } : {}),
              },
            );
            if (!teamsRemoved) throw new AppStoreConnectError(STALE);
          }
          const primaryRemoved = vault.remove(
            APP_STORE_CONNECT_VAULT_SCOPE,
            APP_STORE_CONNECT_VAULT_KIND,
            APP_STORE_CONNECT_VAULT_KEY,
            {
              expectedRevision: expectedPrimaryRev,
              ...(dest.accountUserId ? { expectedAccountUserId: dest.accountUserId } : {}),
            },
          );
          if (!primaryRemoved) throw new AppStoreConnectError(STALE);
        } else {
          dropDeviceCopy();
        }
        lastAppsCount = null;
        deps.logger?.info("app_store_connect.disconnected", {});
        return getStatus();
      });
    }
    const defaultTeamId = remaining.some((t) => t.id === here.bundle.defaultTeamId)
      ? here.bundle.defaultTeamId
      : remaining[0]!.id;
    const projectTeams: Record<string, string> = {};
    for (const [projectKey, boundId] of Object.entries(here.bundle.projectTeams)) {
      if (boundId !== teamId) projectTeams[projectKey] = boundId;
    }
    const nextBundle: AppStoreConnectVaultBundle = { defaultTeamId, teams: remaining, projectTeams };
    saveBundleToTarget(vault, here.storage, nextBundle, {
      primaryRevision: rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      teamsRevision: rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      hasActiveTeamsRow: Boolean(teamsRow),
      primaryWhere: row?.where,
      expectedAccountUserId: dest.accountUserId,
      primaryFirst: teamId === here.bundle.defaultTeamId,
    });
    return getStatus();
  };

  /** Bind a project key to a specific team, or clear its binding (`teamId: null`) to follow the default team. */
  const setProjectTeam = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const rawProjectKey = typeof args.projectKey === "string" ? args.projectKey.trim() : "";
    const projectKey = normalizeAppStoreConnectProjectKey(rawProjectKey);
    if (!projectKey) throw new AppStoreConnectError("Choose a project first.");
    const aliasKeys = new Set<string>([projectKey]);
    if (Array.isArray(args.projectAliases)) {
      for (const alias of args.projectAliases) {
        if (typeof alias !== "string") continue;
        const normalizedAlias = normalizeAppStoreConnectProjectKey(alias);
        if (normalizedAlias) aliasKeys.add(normalizedAlias);
      }
    }
    const teamIdRaw = typeof args.teamId === "string" ? normalizeAppStoreConnectTeamId(args.teamId) : null;
    const dest = captureDestination();
    const { vault, row, rawRow, teamsRow, rawTeamsRow, here } = readHere();
    assertAccountEntryWritable(here);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    const projectTeams = { ...here.bundle.projectTeams };
    // Clear any legacy non-normalized spelling or historical rename alias of the same project.
    for (const existingKey of Object.keys(projectTeams)) {
      if (aliasKeys.has(normalizeAppStoreConnectProjectKey(existingKey))) {
        delete projectTeams[existingKey];
      }
    }
    if (teamIdRaw) {
      if (!here.bundle.teams.some((t) => t.id === teamIdRaw)) {
        throw new AppStoreConnectError("Pick one of your connected App Store Connect teams.");
      }
      projectTeams[projectKey] = teamIdRaw;
    }
    const nextBundle: AppStoreConnectVaultBundle = { ...here.bundle, projectTeams };
    saveBundleToTarget(vault, here.storage, nextBundle, {
      primaryRevision: rawRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      teamsRevision: rawTeamsRow?.revision ?? ACCOUNT_VAULT_NO_REVISION,
      hasActiveTeamsRow: Boolean(teamsRow),
      primaryWhere: row?.where,
      expectedAccountUserId: dest.accountUserId,
    });
    return getStatus();
  };

  /** One product fact per change, whatever surface asked. */
  const recorded = async (
    action: "connected" | "verified" | "disconnected",
    change: () => Promise<AppStoreConnectStatus>,
  ): Promise<AppStoreConnectStatus> => {
    try {
      const status = await change();
      deps.record?.(action, "completed");
      return status;
    } catch (error) {
      deps.record?.(action, "failed");
      throw error;
    }
  };

  const savePendingKey = (pending: PendingAppleIdKey, capturedDestination?: unknown): void => {
    const device = deps.device();
    if (!device) throw new Error("Encrypted device credential store is unavailable.");
    const ownerAccountUserId =
      capturedDestination && typeof capturedDestination === "object" && "accountUserId" in capturedDestination
        ? (typeof (capturedDestination as CapturedDestination).accountUserId === "string"
          ? (capturedDestination as CapturedDestination).accountUserId
          : null)
        : currentAccountUserId();
    const scopedPending: PendingAppleIdKey = { ...pending, accountUserId: ownerAccountUserId };
    const upsert = (raw: string | null | undefined): string => {
      const map = readPendingKeyMap(raw);
      // Never silently discard older unrecovered pending keys (a one-time `.p8`
      // cannot be re-downloaded from Apple); preserve all unrecovered entries
      // across accounts and let confirmation/recovery prune them cleanly.
      map[scopedPending.keyId] = scopedPending;
      return JSON.stringify(map);
    };
    if (device.updateSync) {
      device.updateSync((values) => {
        values[APP_STORE_CONNECT_PENDING_DEVICE_KEY] = upsert(values[APP_STORE_CONNECT_PENDING_DEVICE_KEY]);
      });
    } else {
      device.setSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY, upsert(device.getSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY)));
    }
  };

  const clearPendingKey = (keyId: string): void => {
    const device = deps.device();
    if (!device) return;
    try {
      const prune = (raw: string | null | undefined): string | null => {
        const map = readPendingKeyMap(raw);
        if (!(keyId in map)) return raw ?? null;
        delete map[keyId];
        return Object.keys(map).length > 0 ? JSON.stringify(map) : null;
      };
      if (device.updateSync) {
        device.updateSync((values) => {
          const next = prune(values[APP_STORE_CONNECT_PENDING_DEVICE_KEY]);
          if (next === null) delete values[APP_STORE_CONNECT_PENDING_DEVICE_KEY];
          else values[APP_STORE_CONNECT_PENDING_DEVICE_KEY] = next;
        });
      } else {
        const next = prune(device.getSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY));
        if (next === null) device.deleteSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY);
        else device.setSync(APP_STORE_CONNECT_PENDING_DEVICE_KEY, next);
      }
    } catch {
      // Ignore corrupt pending entry.
    }
  };

  const appleIdSignIn = createAppleIdSignInManager({
    resolveBinaryPath,
    runner: deps.webRunner,
    logger: deps.logger,
    captureDestination,
    validateDestination: (captured) => {
      const dest = captured as CapturedDestination;
      assertDestinationUnchanged(dest);
      assertAccountEntryWritable(readHere().here);
    },
    savePendingKey,
    clearPendingKey,
    saveMintedCredential: async (credential, options) => {
      return await recorded("connected", () => connectKey(
        {
          ...credential,
          addTeam: options.addTeam,
          projectKey: options.projectKey,
        },
        {
          signal: options.signal,
          expectedDestination: options.capturedDestination as CapturedDestination | undefined,
        },
      ));
    },
  });

  const overview = createAppStoreConnectOverview({
    team: (teamId) => {
      const { here } = readHere(false);
      if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
      if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
      const requested = teamId ? normalizeAppStoreConnectTeamId(teamId) : null;
      const team = requested
        ? here.bundle.teams.find((t) => t.id === requested)
        : here.bundle.teams.find((t) => t.id === here.bundle.defaultTeamId) ?? here.bundle.teams[0];
      if (!team) throw new AppStoreConnectError("That App Store Connect team is no longer connected.");
      return team;
    },
    readJson: deps.readJson ?? (async (credential, args) => await runAscReadJson(credential, args, { binaryPath: await resolveBinaryPath(), warn })),
    fail: (message) => new AppStoreConnectError(message),
    activityFile: deps.activityFile,
    now,
    warn,
  });

  return {
    getStatus,
    getPlanningStatus: () => readStatus(false),

    /**
     * Read-only: is there an App Store Connect app for this bundle ID on the
     * team? Two GETs, nothing created. Not connected here answers `unchecked`.
     */
    lookupAppRecord: async (input: { bundleId: string; teamId?: string | null } & AscSigningQuestion): Promise<AscAppRecordLookup> => {
      const { here } = readHere(false);
      if (here.state !== "ready") return { state: "unchecked", reason: "App Store Connect is not connected here", keyRefused: false };
      const requested = input.teamId ? normalizeAppStoreConnectTeamId(input.teamId) : null;
      // A named team that isn't here is not answered by another team's key.
      const team = requested ? here.bundle.teams.find((t) => t.id === requested)
        : here.bundle.teams.find((t) => t.id === here.bundle.defaultTeamId) ?? here.bundle.teams[0];
      if (!team && requested) return { state: "unchecked", reason: "that App Store Connect team is not connected here", keyRefused: false };
      if (!team) return { state: "unchecked", reason: "no App Store Connect team is connected", keyRefused: false };
      return await lookupAscAppRecord(team, input.bundleId, {
        developerTeam: input.developerTeam,
        appGroupBundleIds: input.appGroupBundleIds,
      });
    },

    /**
     * Start fetching asc while the person fills in the card, so their Connect
     * is one Apple request and not a download first.
     */
    prepare,

    connect: async (rawArgs?: unknown) => await recorded("connected", () => connectKey(rawArgs)),
    verify: async (rawArgs?: unknown) => await recorded("verified", () => verifyKey(rawArgs)),
    disconnect: async () => await recorded("disconnected", disconnectKey),
    setDefaultTeam,
    removeTeam,
    setProjectTeam,

    /**
     * User-only, machine-local toggle (default OFF): allows `daex asc` to use
     * this computer's local `asc` login, OS Keychain, and Apple web sessions.
     * Guarded as user-only + this-desktop-only in `actionPolicy.ts` / `adeActionAccess.ts`.
     */
    setAllowLocalAscLogin: (rawArgs?: unknown): AppStoreConnectStatus => {
      const args = asRecord(rawArgs);
      const enabled = args.enabled === true;
      const device = deps.device();
      if (!device) throw new AppStoreConnectError(`${BRAND.NAME} cannot save local settings on this computer.`);
      if (device.updateSync) {
        device.updateSync((values) => {
          if (enabled) values[APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY] = "1";
          else delete values[APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY];
        });
      } else if (enabled) {
        device.setSync(APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY, "1");
      } else {
        try {
          device.deleteSync(APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY);
        } catch (error) {
          warn("app_store_connect.local_login_delete_failed", { message: error instanceof Error ? error.message : String(error) });
        }
      }
      cachedLocalWebSession = null;
      deps.logger?.info("app_store_connect.local_login_updated", { enabled });
      return getStatus();
    },

    /**
     * Read-only probe of this computer's cached Apple web session (`asc web auth status`).
     * Strictly returns `null` unless the user has opted into `allowLocalAscLogin === true`.
     */
    getLocalWebSessionStatus: async (rawArgs?: unknown): Promise<AppStoreConnectLocalWebSessionStatus | null> => {
      const args = asRecord(rawArgs);
      const fresh = args.fresh === true;
      if (!readAllowLocalAscLogin(deps.device(), warn)) {
        cachedLocalWebSession = null;
        return null;
      }
      const nowMs = now().getTime();
      if (!fresh && cachedLocalWebSession && nowMs - cachedLocalWebSession.atMs < LOCAL_WEB_SESSION_CACHE_TTL_MS) {
        return cachedLocalWebSession.status;
      }
      try {
        const status = deps.readLocalWebSession
          ? await deps.readLocalWebSession()
          : await readLocalAscWebSessionStatus({
              binaryPath: await resolveBinaryPath(),
              warn,
              now,
            });
        cachedLocalWebSession = { atMs: now().getTime(), status };
        return status;
      } catch (error) {
        warn("app_store_connect.local_web_session_check_failed", { message: error instanceof Error ? error.message : String(error) });
        return {
          state: "unknown",
          authenticated: false,
          expiresAt: null,
          lastUsed: null,
          autoSignIn: false,
          autoSignInPausedUntil: null,
          summary: "Could not check local Apple web session status.",
          checkedAt: now().toISOString(),
        };
      }
    },

    // Local-only 1-click Apple ID sign-in lifecycle
    appleIdStart: async (rawArgs?: unknown): Promise<AppleIdSignInSnapshot> => {
      const args = asRecord(rawArgs);
      return await appleIdSignIn.start({
        appleId: typeof args.appleId === "string" ? args.appleId : "",
        password: typeof args.password === "string" ? args.password : "",
        method: args.method === "sms" || args.method === "security-key" ? args.method : "auto",
        phoneId: typeof args.phoneId === "number" ? args.phoneId : undefined,
        securityKeyPin: typeof args.securityKeyPin === "string" ? args.securityKeyPin : undefined,
        projectKey: typeof args.projectKey === "string" ? args.projectKey : null,
      } satisfies AppleIdSignInStartArgs);
    },
    appleIdStatus: async (rawArgs?: unknown): Promise<AppleIdSignInSnapshot> => {
      const args = asRecord(rawArgs);
      return appleIdSignIn.getStatus(typeof args.sessionId === "string" ? args.sessionId : "");
    },
    appleIdSubmitCode: async (rawArgs?: unknown): Promise<AppleIdSignInSnapshot> => {
      const args = asRecord(rawArgs);
      return await appleIdSignIn.submitCode(
        typeof args.sessionId === "string" ? args.sessionId : "",
        typeof args.code === "string" ? args.code : "",
      );
    },
    appleIdSelectTeam: async (rawArgs?: unknown): Promise<AppleIdSignInSnapshot> => {
      const args = asRecord(rawArgs);
      return await appleIdSignIn.selectTeam(
        typeof args.sessionId === "string" ? args.sessionId : "",
        typeof args.publicProviderId === "string" ? args.publicProviderId : "",
      );
    },
    appleIdConfirmCreate: async (rawArgs?: unknown): Promise<AppleIdSignInSnapshot> => {
      const args = asRecord(rawArgs);
      return await appleIdSignIn.confirmCreateKey(
        typeof args.sessionId === "string" ? args.sessionId : "",
        typeof args.keyName === "string" ? args.keyName : undefined,
      );
    },
    /** A finished sign-in that can still add another team without signing in again, or null. */
    appleIdWarmSession: async (): Promise<AppleIdSignInSnapshot | null> => appleIdSignIn.warmSession(),

    // The App Store Connect home (reads only).
    listApps: overview.listApps,
    appStatus: overview.appStatus,
    activity: overview.activity,

    appleIdCancel: async (rawArgs?: unknown): Promise<{ ok: true }> => {
      const args = asRecord(rawArgs);
      await appleIdSignIn.cancel(typeof args.sessionId === "string" ? args.sessionId : "");
      return { ok: true };
    },

    /** Which computers receive the key. `null` or "everywhere": all of them. */
    async setWhere(rawArgs?: unknown): Promise<AppStoreConnectStatus> {
      const { vault, row } = readHere();
      if (!vault?.setWhere) {
        throw new AppStoreConnectError(`Sign in to your ${BRAND.NAME} account to choose which computers get the key.`);
      }
      if (!row) throw new AppStoreConnectError("Connect App Store Connect to your account first.");
      const raw = rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>).where : null;
      const where = raw && typeof raw === "object" ? normalizeWhereScope(raw as WhereScope) : null;
      // Always scope BOTH `appstore` and `appstore_teams` atomically on the server
      // even if this machine's cache has not pulled a newly created companion yet
      // (the relay safely skips absent/deleted rows).
      const items = [WHERE_ITEM, TEAMS_WHERE_ITEM];
      const answer = await vault.setWhere(items, { where: where && where.mode !== "everywhere" ? where : null });
      if (answer === "stale") throw new AppStoreConnectError(STALE);
      if (answer === "unsupported") throw new AppStoreConnectError(`Update ${BRAND.NAME} to choose computers for this key.`);
      if (answer !== "ok") throw new AppStoreConnectError(`${BRAND.NAME} could not reach your account. Try again.`);
      return getStatus();
    },
  };
}

export type AppStoreConnectService = ReturnType<typeof createAppStoreConnectService>;
