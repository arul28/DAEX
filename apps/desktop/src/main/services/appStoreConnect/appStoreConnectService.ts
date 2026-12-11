import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_OFF_HERE,
  APP_STORE_CONNECT_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KIND,
  APP_STORE_CONNECT_VAULT_SCOPE,
  bundleToTeamSummaries,
  checkAppStoreConnectInput,
  emptyAppStoreConnectStatus,
  encodeAppStoreConnectVaultBundle,
  normalizeAppStoreConnectTeamId,
  type AppStoreConnectStatus,
  type AppStoreConnectTeamCredential,
  type AppStoreConnectVaultBundle,
  type AppStoreConnectVaultCredential,
  type AppleIdSignInSnapshot,
  type AppleIdSignInStartArgs,
} from "../../../shared/appStoreConnect";
import { normalizeWhereScope, type WhereScope } from "../../../shared/whereScope";
import type { AccountVaultWhereAnswer, AccountVaultWhereChange } from "../../../shared/types/accountVault";
import { beginPinnedToolDownload, ensurePinnedToolPath } from "../ai/pinnedProviderTools";
import {
  ASC_TOOL,
  checkAscCredential,
  findAppStoreConnectVaultRow,
  readAppStoreConnectBundleHere,
  type AppStoreConnectVaultReader,
  type AppStoreConnectVaultRow,
  type AscCheckResult,
} from "./ascProcess";
import { createAppleIdSignInManager, type AscWebRunner } from "./appleIdSignIn";
import { BRAND } from "../../../shared/brand";

/**
 * The account's App Store Connect keys (`app_store_connect` domain): status,
 * 1-click Apple ID onboarding, manual `.p8` connect, verify, multi-team
 * management, per-project team binding, disconnect, and computer scope.
 *
 * Signed in, keys live in the account vault at `all / integration / appstore`
 * in a backwards-compatible shape (default team always at the top level for
 * single-key readers and the cloud release builder). Signed out, they stay in
 * this computer's encrypted credential file. A key is stored only after Apple
 * accepted it.
 */

type WhereItem = { scope: string; kind: typeof APP_STORE_CONNECT_VAULT_KIND; key: string };

export type AppStoreConnectVault = Omit<AppStoreConnectVaultReader, "list"> & {
  list(scope?: string): ReadonlyArray<AppStoreConnectVaultRow & { where?: WhereScope }>;
  /** False when refused, or (with `expectedRevision`) when the item changed since it was read. */
  set(scope: string, kind: typeof APP_STORE_CONNECT_VAULT_KIND, key: string, value: string, options?: { expectedRevision?: string }): boolean;
  remove(scope: string, kind: typeof APP_STORE_CONNECT_VAULT_KIND, key: string): boolean;
  setWhere?(items: ReadonlyArray<WhereItem>, change: AccountVaultWhereChange): Promise<AccountVaultWhereAnswer>;
};

export type AppStoreConnectDeviceStore = {
  getSync(key: string): string | null;
  setSync(key: string, value: string): void;
  deleteSync(key: string): void;
};

type Logger = { info(event: string, data?: Record<string, unknown>): void; warn(event: string, data?: Record<string, unknown>): void };

export type AppStoreConnectServiceDeps = {
  /** The account vault, only while signed in. */
  vault: () => AppStoreConnectVault | null;
  /** This computer's encrypted credential file. */
  device: () => AppStoreConnectDeviceStore | null;
  /** One request to Apple with the key. Defaults to DAEX's `asc`. */
  check?: (credential: AppStoreConnectVaultCredential) => Promise<AscCheckResult>;
  /** Override `asc` binary resolution (mainly for tests). */
  resolveBinaryPath?: () => Promise<string>;
  /** Override `asc web` subprocess runner (mainly for tests). */
  webRunner?: AscWebRunner;
  /** Start fetching DAEX's `asc` ahead of a check. Defaults to the pinned tools cache. */
  prepare?: () => void;
  now?: () => Date;
  logger?: Logger;
  /** One coarse product fact per change: which change, and whether it worked. Never the key or its IDs. */
  record?: (action: "connected" | "verified" | "disconnected", outcome: "completed" | "failed") => void;
};

const WHERE_ITEM: WhereItem = {
  scope: APP_STORE_CONNECT_VAULT_SCOPE,
  kind: APP_STORE_CONNECT_VAULT_KIND,
  key: APP_STORE_CONNECT_VAULT_KEY,
};

const SIGNED_OUT_NOTE = `Saved on this computer only. Sign in to your ${BRAND.NAME} account to use it on your other computers and for cloud builds.`;
const DEVICE_WHILE_SIGNED_IN_NOTE = "Saved on this computer only, from before you signed in. Rotate the key here to move it to your account.";
const STALE = "The key changed on another computer. Check its status again.";
const SIGN_IN_CHANGED = `Your ${BRAND.NAME} sign-in changed while Apple was checking the key. Nothing was saved; try again.`;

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
  const check = deps.check ?? (async (credential: AppStoreConnectVaultCredential) => await checkAscCredential(credential, {
    binaryPath: await resolveBinaryPath(),
    warn,
  }));
  const prepare = deps.prepare ?? (() => beginPinnedToolDownload(ASC_TOOL));
  const now = deps.now ?? (() => new Date());
  let lastAppsCount: { keyId: string; count: number } | null = null;

  /** The vault (signed in), its row, and the bundle this computer may use, read once. */
  const readHere = () => {
    const vault = deps.vault();
    const row = vault ? findAppStoreConnectVaultRow(vault.list(APP_STORE_CONNECT_VAULT_SCOPE)) : null;
    const here = readAppStoreConnectBundleHere({ vault, device: deps.device(), row, warn });
    return { vault, row, here };
  };

  const getStatus = (): AppStoreConnectStatus => {
    const { vault, row, here } = readHere();
    const base = {
      storageNote: !vault ? SIGNED_OUT_NOTE : here.state === "ready" && here.storage === "device" ? DEVICE_WHILE_SIGNED_IN_NOTE : null,
      where: row?.where ? normalizeWhereScope(row.where) : null,
      canChooseComputers: Boolean(vault?.setWhere),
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

  /** Ask Apple; a refusal becomes the sentence to show. */
  const checkWithApple = async (credential: AppStoreConnectVaultCredential): Promise<number | null> => {
    let result: AscCheckResult;
    try {
      result = await check(credential);
    } catch (error) {
      throw new AppStoreConnectError(error instanceof Error ? error.message : String(error));
    }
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

  const writeDeviceBundle = (bundle: AppStoreConnectVaultBundle): void => {
    const device = deps.device();
    if (!device) throw new AppStoreConnectError(`${BRAND.NAME} cannot save credentials on this computer.`);
    device.setSync(APP_STORE_CONNECT_DEVICE_KEY, encodeAppStoreConnectVaultBundle(bundle));
  };

  const dropDeviceCopy = (): void => {
    try {
      deps.device()?.deleteSync(APP_STORE_CONNECT_DEVICE_KEY);
    } catch (error) {
      // Left behind, it comes back as this computer's key after a sign-out.
      warn("app_store_connect.device_delete_failed", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  const saveBundleToTarget = (
    vault: AppStoreConnectVault | null,
    storage: "account" | "device",
    bundle: AppStoreConnectVaultBundle,
    expectedRevision?: string,
  ): void => {
    if (storage === "device") {
      writeDeviceBundle(bundle);
      return;
    }
    if (!vault || !vault.set(
      APP_STORE_CONNECT_VAULT_SCOPE,
      APP_STORE_CONNECT_VAULT_KIND,
      APP_STORE_CONNECT_VAULT_KEY,
      encodeAppStoreConnectVaultBundle(bundle),
      expectedRevision ? { expectedRevision } : undefined,
    )) {
      throw new AppStoreConnectError(expectedRevision ? STALE : `${BRAND.NAME} could not save the key to your account. Try again.`);
    }
  };

  const mergeCredentialIntoBundle = (
    existing: AppStoreConnectVaultBundle | null,
    credential: AppStoreConnectVaultCredential,
    options: { addTeam: boolean; projectKey?: string | null },
  ): AppStoreConnectVaultBundle => {
    const teamId = normalizeAppStoreConnectTeamId(credential.issuerId);
    const nextTeam: AppStoreConnectTeamCredential = { ...credential, id: teamId };
    if (!existing) {
      const bindings: Record<string, string> = {};
      if (options.projectKey?.trim()) bindings[options.projectKey.trim()] = teamId;
      return { defaultTeamId: teamId, teams: [nextTeam], projectTeams: bindings };
    }
    // Always preserve other connected teams and project bindings when rotating
    // or adding a key (including from legacy/iOS callers that omit `addTeam`).
    const existingIdx = existing.teams.findIndex((t) => t.id === teamId);
    const teams = existingIdx >= 0
      ? existing.teams.map((t, idx) => (idx === existingIdx ? { ...nextTeam, teamName: nextTeam.teamName ?? t.teamName ?? null } : t))
      : [...existing.teams, nextTeam];
    const projectTeams = { ...existing.projectTeams };
    if (options.projectKey?.trim()) {
      projectTeams[options.projectKey.trim()] = teamId;
    }
    return {
      defaultTeamId: options.addTeam ? (existing.defaultTeamId || teamId) : teamId,
      teams,
      projectTeams,
    };
  };

  /** Check the key with Apple, then save it. Throws the sentence to show when it is refused. */
  const connectKey = async (rawArgs: unknown): Promise<AppStoreConnectStatus> => {
    const record = asRecord(rawArgs);
    const input = checkAppStoreConnectInput(record);
    if (!input.ok) throw new AppStoreConnectError(input.error);
    const addTeam = record.addTeam === true;
    const projectKey = typeof record.projectKey === "string" && record.projectKey.trim() ? record.projectKey.trim() : null;
    // Where the key goes (account or this computer) is decided before
    // Apple's answer, and still has to hold after it: a sign-out or sign-in
    // meanwhile saves nothing. Re-read right before writing so adding a team
    // merges against the latest revision and passes optimistic concurrency.
    const { vault } = readHere();
    await checkWithApple(input.value);
    if (deps.vault() !== vault) throw new AppStoreConnectError(SIGN_IN_CHANGED);
    const latest = readHere();
    const credential: AppStoreConnectVaultCredential = { ...input.value, verifiedAt: now().toISOString() };
    const existingBundle = latest.here.state === "ready" ? latest.here.bundle : null;
    const nextBundle = mergeCredentialIntoBundle(existingBundle, credential, { addTeam, projectKey });
    if (vault) {
      saveBundleToTarget(vault, "account", nextBundle, latest.row?.revision);
      dropDeviceCopy();
    } else {
      saveBundleToTarget(null, "device", nextBundle);
    }
    deps.logger?.info("app_store_connect.connected", { keyId: credential.keyId, signedIn: vault != null, teams: nextBundle.teams.length });
    return getStatus();
  };

  /**
   * Ask Apple again with the saved key (default team or `teamId`) and record
   * when it worked, where the key already is. Never moves it, and never writes
   * over a key another computer replaced meanwhile.
   */
  const verifyKey = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const requestedTeamId = typeof args.teamId === "string" && args.teamId.trim()
      ? normalizeAppStoreConnectTeamId(args.teamId)
      : null;
    const { vault, row, here } = readHere();
    if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    const targetTeam = requestedTeamId
      ? here.bundle.teams.find((t) => t.id === requestedTeamId)
      : here.bundle.teams.find((t) => t.id === here.bundle.defaultTeamId) ?? here.bundle.teams[0];
    if (!targetTeam) throw new AppStoreConnectError("That App Store Connect team is no longer connected.");
    await checkWithApple(targetTeam);
    if (deps.vault() !== vault) throw new AppStoreConnectError(SIGN_IN_CHANGED);
    const verifiedAt = now().toISOString();
    const nextBundle: AppStoreConnectVaultBundle = {
      ...here.bundle,
      teams: here.bundle.teams.map((t) => (t.id === targetTeam.id ? { ...t, verifiedAt } : t)),
    };
    saveBundleToTarget(vault, here.storage, nextBundle, here.storage === "account" ? row?.revision : undefined);
    return getStatus();
  };

  /** Remove all keys from the account (every computer) and from this computer. */
  const disconnectKey = async (): Promise<AppStoreConnectStatus> => {
    const { vault, row } = readHere();
    if (vault && row && !vault.remove(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY)) {
      throw new AppStoreConnectError(`${BRAND.NAME} could not remove the key from your account. Try again.`);
    }
    dropDeviceCopy();
    lastAppsCount = null;
    deps.logger?.info("app_store_connect.disconnected", {});
    return getStatus();
  };

  /** Switch the account-wide default team when multiple teams are connected. */
  const setDefaultTeam = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const teamId = typeof args.teamId === "string" ? normalizeAppStoreConnectTeamId(args.teamId) : "";
    const { vault, row, here } = readHere();
    if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    if (!here.bundle.teams.some((t) => t.id === teamId)) {
      throw new AppStoreConnectError("Pick one of your connected App Store Connect teams.");
    }
    const nextBundle: AppStoreConnectVaultBundle = { ...here.bundle, defaultTeamId: teamId };
    saveBundleToTarget(vault, here.storage, nextBundle, here.storage === "account" ? row?.revision : undefined);
    return getStatus();
  };

  /** Remove a single team; if it was the last team, disconnects completely. */
  const removeTeam = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const teamId = typeof args.teamId === "string" ? normalizeAppStoreConnectTeamId(args.teamId) : "";
    const { vault, row, here } = readHere();
    if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    const remaining = here.bundle.teams.filter((t) => t.id !== teamId);
    if (remaining.length === here.bundle.teams.length) {
      throw new AppStoreConnectError("That App Store Connect team is not connected.");
    }
    if (remaining.length === 0) {
      return await recorded("disconnected", disconnectKey);
    }
    const defaultTeamId = remaining.some((t) => t.id === here.bundle.defaultTeamId)
      ? here.bundle.defaultTeamId
      : remaining[0]!.id;
    const projectTeams: Record<string, string> = {};
    for (const [projectKey, boundId] of Object.entries(here.bundle.projectTeams)) {
      if (boundId !== teamId) projectTeams[projectKey] = boundId;
    }
    const nextBundle: AppStoreConnectVaultBundle = { defaultTeamId, teams: remaining, projectTeams };
    saveBundleToTarget(vault, here.storage, nextBundle, here.storage === "account" ? row?.revision : undefined);
    return getStatus();
  };

  /** Bind a project key to a specific team, or clear its binding (`teamId: null`) to follow the default team. */
  const setProjectTeam = async (rawArgs?: unknown): Promise<AppStoreConnectStatus> => {
    const args = asRecord(rawArgs);
    const projectKey = typeof args.projectKey === "string" ? args.projectKey.trim() : "";
    if (!projectKey) throw new AppStoreConnectError("Choose a project first.");
    const teamIdRaw = typeof args.teamId === "string" ? normalizeAppStoreConnectTeamId(args.teamId) : null;
    const { vault, row, here } = readHere();
    if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    const projectTeams = { ...here.bundle.projectTeams };
    if (!teamIdRaw) {
      delete projectTeams[projectKey];
    } else {
      if (!here.bundle.teams.some((t) => t.id === teamIdRaw)) {
        throw new AppStoreConnectError("Pick one of your connected App Store Connect teams.");
      }
      projectTeams[projectKey] = teamIdRaw;
    }
    const nextBundle: AppStoreConnectVaultBundle = { ...here.bundle, projectTeams };
    saveBundleToTarget(vault, here.storage, nextBundle, here.storage === "account" ? row?.revision : undefined);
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

  const appleIdSignIn = createAppleIdSignInManager({
    resolveBinaryPath,
    runner: deps.webRunner,
    logger: deps.logger,
    saveMintedCredential: async (credential, options) => {
      return await recorded("connected", () => connectKey({
        ...credential,
        addTeam: options.addTeam,
        projectKey: options.projectKey,
      }));
    },
  });

  return {
    getStatus,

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
      const answer = await vault.setWhere([WHERE_ITEM], { where: where && where.mode !== "everywhere" ? where : null });
      if (answer === "stale") throw new AppStoreConnectError(STALE);
      if (answer === "unsupported") throw new AppStoreConnectError(`Update ${BRAND.NAME} to choose computers for this key.`);
      if (answer !== "ok") throw new AppStoreConnectError(`${BRAND.NAME} could not reach your account. Try again.`);
      return getStatus();
    },
  };
}

export type AppStoreConnectService = ReturnType<typeof createAppStoreConnectService>;
