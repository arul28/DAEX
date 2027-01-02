/** Account-wide API keys and removal of retired Claude passes. */
import {
  cleanCloudCloudKey,
  cloudSignInSpec,
  type CloudSignInId,
  type CloudSignInStatus,
} from "../../../shared/cloudSignIns";
import { AdeExpectedError } from "../../../shared/expectedError";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";
import { refuseClaudePass } from "./cloudClaudeSignIn";
import {
  readCloudSignIns,
  removeCloudSignIn,
  saveCloudSignIn,
  type CloudSignInVaults,
} from "./cloudSignInStore";
import {
  removeAllClaudePasses,
  type ClaudePassVault,
} from "./claudePassStore";
import { BRAND } from "../../../shared/brand";
import { providerPlanSummaries } from "../../../shared/providerPlans";
import { getErrorMessage } from "../shared/utils";

type Logger = {
  info?(event: string, meta?: Record<string, unknown>): void;
  warn?(event: string, meta?: Record<string, unknown>): void;
} | null | undefined;

const SIGNED_OUT = `Sign in to ${BRAND.NAME} on this computer first: ${BRAND.NAME} keeps your sign-ins in your account.`;

function signInId(args: unknown): CloudSignInId {
  const raw = args && typeof args === "object" ? (args as { id?: unknown }).id : undefined;
  if (raw === "claude") return raw; // Legacy removal and explicit refusal of writes.
  const spec = typeof raw === "string" ? cloudSignInSpec(raw) : null;
  if (!spec) throw new AdeExpectedError(`Unknown cloud sign-in ${JSON.stringify(raw)}.`, "user");
  return spec.id;
}

export function buildCloudSignInActions(deps: {
  /** This runtime's account vault, one item per key; null when signed out. */
  vaults: () => CloudSignInVaults | null;
  onSaved?: (id: CloudSignInId) => void;
  passVault?: () => ClaudePassVault | null;
  /** The account server's sign-in list, for the plan switches. Null when signed out. */
  accountSignIns?: () => Promise<Parameters<typeof providerPlanSummaries>[0]>;
  logger?: Logger;
}) {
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

  const status = async (): Promise<CloudSignInStatus> => {
    const [saved, answer] = await Promise.all([
      readCloudSignIns(deps.vaults(), deps.logger),
      deps.accountSignIns?.().catch((error: unknown) => {
        deps.logger?.warn?.("cloud.provider_plans_read_failed", { error: getErrorMessage(error) });
        return null;
      }),
    ]);
    const plans = providerPlanSummaries(answer);
    return { ...saved, ...(plans ? { plans } : {}) };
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
      if (spec?.method !== "key") throw new AdeExpectedError("Sign in to Claude Code on each computer.", "user");
      const cleaned = cleanCloudCloudKey(args && typeof args === "object" ? (args as { key?: unknown }).key : undefined, id);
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
