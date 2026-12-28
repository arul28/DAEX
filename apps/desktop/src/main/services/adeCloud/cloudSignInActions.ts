/** Account-wide API keys and read/delete access to retired Claude passes. */
import {
  cleanCloudCloudKey,
  cloudSignInSpec,
  cloudSignInVaultKey,
  type CloudClaudeLocalAccount,
  type CloudSignInId,
  type CloudSignInStatus,
} from "../../../shared/cloudSignIns";
import { AdeExpectedError } from "../../../shared/expectedError";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import type { UsageSnapshot } from "../../../shared/types/usage";
import { claudePassAccountUse } from "../claudePass/claudePassUse";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";
import { refuseClaudePass } from "./cloudClaudeSignIn";
import {
  readCloudSignIns,
  removeCloudSignIn,
  saveCloudSignIn,
  type CloudSignInVaults,
} from "./cloudSignInStore";
import {
  readClaudePassSummaries,
  removeAllClaudePasses,
  type ClaudePassVault,
} from "./claudePassStore";
import { BRAND } from "../../../shared/brand";

type Logger = {
  info?(event: string, meta?: Record<string, unknown>): void;
  warn?(event: string, meta?: Record<string, unknown>): void;
} | null | undefined;

const SIGNED_OUT = `Sign in to ${BRAND.NAME} on this computer first: ${BRAND.NAME} keeps your sign-ins in your account.`;

function signInId(args: unknown): CloudSignInId {
  const raw = args && typeof args === "object" ? (args as { id?: unknown }).id : undefined;
  const spec = typeof raw === "string" ? cloudSignInSpec(raw) : null;
  if (!spec) throw new AdeExpectedError(`Unknown cloud sign-in ${JSON.stringify(raw)}.`, "user");
  return spec.id;
}

/** The shown usage of this computer's usage service, when it runs here. No poll, no request. */
async function machineUsageSnapshot(): Promise<Pick<UsageSnapshot, "windows" | "accounts"> | null> {
  const [{ peekSharedUsageTrackingService }, { resolveMachineAdeLayout }] = await Promise.all([
    import("../usage/sharedUsageTracking"),
    import("../../../../../ade-cli/src/services/projects/machineLayout"),
  ]);
  return peekSharedUsageTrackingService(resolveMachineAdeLayout().adeDir)?.getUsageSnapshot() ?? null;
}

/** The signed-in Claude accounts of this computer with an email; copies of another account are left out. */
function machineClaudeAccounts(): CloudClaudeLocalAccount[] {
  try {
    return getMachineProviderInstanceStore().list("claude")
      .filter((instance) => instance.signedIn && !instance.sameLoginAs && instance.account?.email?.includes("@"))
      .map((instance) => ({ instanceId: instance.id, email: instance.account!.email!.trim(), isDefault: instance.isDefault }));
  } catch {
    return [];
  }
}

export function buildCloudSignInActions(deps: {
  /** This runtime's account vault, one item per key; null when signed out. */
  vaults: () => CloudSignInVaults | null;
  /** The ADE account signed in now, or null. */
  accountId: () => string | null;
  onSaved?: (id: CloudSignInId) => void;
  passVault?: () => ClaudePassVault | null;
  /** This computer's signed-in Claude accounts, for the account list. */
  localAccounts?: () => CloudClaudeLocalAccount[];
  /** This computer's shown usage (memory only), for the use of each pass. */
  usageSnapshot?: () => Promise<Pick<UsageSnapshot, "windows" | "accounts"> | null>;
  logger?: Logger;
}) {
  const localAccounts = deps.localAccounts ?? machineClaudeAccounts;
  const usageSnapshot = deps.usageSnapshot ?? machineUsageSnapshot;
  const save = async (vaults: CloudSignInVaults, id: CloudSignInId, token: string): Promise<boolean> => {
    const ok = await saveCloudSignIn(vaults, id, token, deps.logger);
    if (ok) deps.onSaved?.(id);
    return ok;
  };

  const requireVaults = (): CloudSignInVaults => {
    const vaults = deps.vaults();
    if (!vaults) throw new AdeExpectedError(SIGNED_OUT, "user");
    return vaults;
  };

  /** The single Claude item of older versions, raw; null when absent or unreadable. */
  const readLegacyClaude = async (vaults: CloudSignInVaults | null): Promise<string | null> => {
    const vault = vaults?.(cloudSignInVaultKey("claude"));
    if (!vault) return null;
    try {
      const read = await vault.get();
      return read.ok ? read.value : null;
    } catch {
      return null;
    }
  };

  const readPasses = async (
    vaults: CloudSignInVaults | null,
    accounts: readonly CloudClaudeLocalAccount[],
  ): Promise<CloudSignInStatus["passes"]> => {
    const passVault = deps.passVault?.() ?? null;
    if (!passVault) return null;
    try {
      return readClaudePassSummaries(passVault, await readLegacyClaude(vaults), accounts);
    } catch (error) {
      deps.logger?.warn?.("claude_pass.read_failed", { reason: error instanceof Error ? error.name : "unknown" });
      return null;
    }
  };

  const status = async (): Promise<CloudSignInStatus> => {
    const vaults = deps.vaults();
    let accounts: CloudClaudeLocalAccount[] = [];
    try {
      accounts = localAccounts();
    } catch {
      // Removal is also available without a local login.
    }
    const [saved, readPassList, usage] = await Promise.all([
      readCloudSignIns(vaults, deps.logger),
      readPasses(vaults, accounts),
      usageSnapshot().catch(() => null),
    ]);
    // Claude's limits belong to the account: a pass shows those of the account
    // with the same verified email that this computer tracks.
    const nowMs = Date.now();
    const passes = readPassList?.map((pass) => (pass.unreadable ? pass : { ...pass, use: claudePassAccountUse(pass, usage, nowMs) })) ?? null;
    return { ...saved, claude: null, localAccounts: accounts, passes };
  };

  return {
    cloud_sign_in_status: status,
    cloud_sign_in_start: refuseClaudePass,
    cloud_sign_in_code: refuseClaudePass,
    cloud_sign_in_keep: refuseClaudePass,
    cloud_sign_in_cancel: status,

    cloud_sign_in_save_key: async (args: unknown) => {
      const id = signInId(args);
      const spec = cloudSignInSpec(id);
      if (spec?.method !== "key") throw new AdeExpectedError("Claude signs in with its own sign-in, not a pasted key.", "user");
      const cleaned = cleanCloudCloudKey(args && typeof args === "object" ? (args as { key?: unknown }).key : undefined);
      if (!cleaned.ok) throw new AdeExpectedError(cleaned.message, "user");
      if (!(await save(requireVaults(), id, cleaned.key))) {
        throw new Error(`${BRAND.NAME} couldn't save your ${spec.keyName} to your account. Try again.`);
      }
      deps.logger?.info?.("cloud.cloud_key_saved", { id });
      notifyProviderLoginsChanged();
      return await status();
    },

    /** For Claude, remove both the original single item and every pass. */
    cloud_sign_in_remove: async (args: unknown) => {
      const id = signInId(args);
      const vaults = requireVaults();
      const passVault = id === "claude" ? deps.passVault?.() ?? null : null;
      const passesRemoved = passVault ? removeAllClaudePasses(passVault, deps.logger) : true;
      if (!(await removeCloudSignIn(vaults, id, deps.logger)) || !passesRemoved) {
        throw new Error(`${BRAND.NAME} couldn't remove it from your account. Try again.`);
      }
      deps.logger?.info?.("cloud.cloud_sign_in_removed", { id });
      notifyProviderLoginsChanged();
      return await status();
    },
  };
}
