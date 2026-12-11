import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_OFF_HERE,
  APP_STORE_CONNECT_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KIND,
  APP_STORE_CONNECT_VAULT_SCOPE,
  checkAppStoreConnectInput,
  emptyAppStoreConnectStatus,
  encodeAppStoreConnectCredential,
  type AppStoreConnectStatus,
  type AppStoreConnectVaultCredential,
} from "../../../shared/appStoreConnect";
import { normalizeWhereScope, type WhereScope } from "../../../shared/whereScope";
import type { AccountVaultWhereAnswer, AccountVaultWhereChange } from "../../../shared/types/accountVault";
import { beginPinnedToolDownload, ensurePinnedToolPath } from "../ai/pinnedProviderTools";
import {
  ASC_TOOL,
  checkAscCredential,
  findAppStoreConnectVaultRow,
  readAppStoreConnectCredentialHere,
  type AppStoreConnectVaultReader,
  type AppStoreConnectVaultRow,
  type AscCheckResult,
} from "./ascProcess";
import { BRAND } from "../../../shared/brand";

/**
 * The account's App Store Connect key (`app_store_connect` domain): status,
 * connect, check with Apple, disconnect, and which computers get it.
 *
 * Signed in, the key is the account vault item `all / integration /
 * appstore`, and its computer scope (`where`) decides which computers
 * receive it. Signed out, it stays in this computer's encrypted credential
 * file. A key is stored only after Apple accepted it.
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

export function createAppStoreConnectService(deps: AppStoreConnectServiceDeps) {
  const warn = (event: string, data?: Record<string, unknown>) => deps.logger?.warn(event, data);
  const check = deps.check ?? (async (credential: AppStoreConnectVaultCredential) => await checkAscCredential(credential, {
    binaryPath: await ensurePinnedToolPath(ASC_TOOL, "the App Store Connect CLI (asc)"),
    warn,
  }));
  const prepare = deps.prepare ?? (() => beginPinnedToolDownload(ASC_TOOL));
  const now = deps.now ?? (() => new Date());

  /** The vault (signed in), its row, and the key this computer may use, read once. */
  const readHere = () => {
    const vault = deps.vault();
    const row = vault ? findAppStoreConnectVaultRow(vault.list(APP_STORE_CONNECT_VAULT_SCOPE)) : null;
    const here = readAppStoreConnectCredentialHere({ vault, device: deps.device(), row, warn });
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
      const { credential } = here;
      return emptyAppStoreConnectStatus({
        ...base,
        connected: true,
        keyId: credential.keyId,
        issuerId: credential.issuerId,
        keyName: credential.keyName ?? null,
        verifiedAt: credential.verifiedAt ?? null,
        storage: here.storage,
      });
    }
    if (here.state === "off_here") return emptyAppStoreConnectStatus({ ...base, storage: "account", offHere: true });
    return emptyAppStoreConnectStatus(base);
  };

  /** Ask Apple; a refusal becomes the sentence to show. */
  const checkWithApple = async (credential: AppStoreConnectVaultCredential): Promise<void> => {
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
  };

  const writeDevice = (credential: AppStoreConnectVaultCredential): void => {
    const device = deps.device();
    if (!device) throw new AppStoreConnectError(`${BRAND.NAME} cannot save credentials on this computer.`);
    device.setSync(APP_STORE_CONNECT_DEVICE_KEY, encodeAppStoreConnectCredential(credential));
  };

  const dropDeviceCopy = (): void => {
    try {
      deps.device()?.deleteSync(APP_STORE_CONNECT_DEVICE_KEY);
    } catch (error) {
      // Left behind, it comes back as this computer's key after a sign-out.
      warn("app_store_connect.device_delete_failed", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  /** Check the key with Apple, then save it. Throws the sentence to show when it is refused. */
  const connectKey = async (rawArgs: unknown): Promise<AppStoreConnectStatus> => {
    const input = checkAppStoreConnectInput(rawArgs);
    if (!input.ok) throw new AppStoreConnectError(input.error);
    // Where the key goes (account or this computer) is decided before
    // Apple's answer, and still has to hold after it: a sign-out or sign-in
    // meanwhile saves nothing.
    const vault = deps.vault();
    await checkWithApple(input.value);
    if (deps.vault() !== vault) throw new AppStoreConnectError(SIGN_IN_CHANGED);
    const credential = { ...input.value, verifiedAt: now().toISOString() };
    if (vault) {
      // The person's own write replaces whatever is there, and keeps its computers.
      if (!vault.set(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY, encodeAppStoreConnectCredential(credential))) {
        throw new AppStoreConnectError(`${BRAND.NAME} could not save the key to your account. Try again.`);
      }
      // One key: a copy saved here while signed out is now the account's.
      dropDeviceCopy();
    } else {
      writeDevice(credential);
    }
    deps.logger?.info("app_store_connect.connected", { keyId: credential.keyId, signedIn: vault != null });
    return getStatus();
  };

  /**
   * Ask Apple again with the saved key and record when it worked, where the
   * key already is. Never moves it, and never writes over a key another
   * computer replaced meanwhile.
   */
  const verifyKey = async (): Promise<AppStoreConnectStatus> => {
    const { vault, row, here } = readHere();
    if (here.state === "off_here") throw new AppStoreConnectError(APP_STORE_CONNECT_OFF_HERE);
    if (here.state !== "ready") throw new AppStoreConnectError("App Store Connect is not connected.");
    await checkWithApple(here.credential);
    if (deps.vault() !== vault) throw new AppStoreConnectError(SIGN_IN_CHANGED);
    const credential = { ...here.credential, verifiedAt: now().toISOString() };
    if (here.storage === "device") {
      writeDevice(credential);
    } else if (vault && !vault.set(
      APP_STORE_CONNECT_VAULT_SCOPE,
      APP_STORE_CONNECT_VAULT_KIND,
      APP_STORE_CONNECT_VAULT_KEY,
      encodeAppStoreConnectCredential(credential),
      row?.revision ? { expectedRevision: row.revision } : undefined,
    )) {
      throw new AppStoreConnectError(STALE);
    }
    return getStatus();
  };

  /** Remove the key from the account (every computer) and from this computer. */
  const disconnectKey = async (): Promise<AppStoreConnectStatus> => {
    const { vault, row } = readHere();
    if (vault && row && !vault.remove(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY)) {
      throw new AppStoreConnectError(`${BRAND.NAME} could not remove the key from your account. Try again.`);
    }
    dropDeviceCopy();
    deps.logger?.info("app_store_connect.disconnected", {});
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

  return {
    getStatus,

    /**
     * Start fetching asc while the person fills in the card, so their Connect
     * is one Apple request and not a download first.
     */
    prepare,

    connect: async (rawArgs?: unknown) => await recorded("connected", () => connectKey(rawArgs)),
    verify: async () => await recorded("verified", verifyKey),
    disconnect: async () => await recorded("disconnected", disconnectKey),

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
