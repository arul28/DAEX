/**
 * The account's always-allow rules: which agents may start DAEX Cloud
 * computers without a card. Granted only by a person's own click on a card,
 * and removable in Settings. Beside them sits the person's "no" to agents on
 * the Linux computers (`linuxRefusedAt`).
 *
 * The vault item, the server route and this computer's copy keep the names
 * they got when they also held agent limits, which DAEX no longer has.
 *
 * No Electron here: the desktop and the brain's `cloud` actions share it.
 */

import { cloudNoAfterSave } from "../../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE,
  activeCloudAlwaysAllowRules,
  cloudAlwaysAllowRulesEqual,
  cloudLinuxLastNoAt,
  normalizeCloudAlwaysAllowRules,
  normalizeCloudLinuxRefusedAt,
  type CloudAgentAlwaysAllowRule,
  type CloudAlwaysAllow,
} from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { getErrorMessage } from "../shared/utils";
import type { CloudVault } from "./cloudAccess";
import type { CloudLogger } from "./cloudProvider";

/** The account vault item. This computer's copy sits in the shared credential file. */
export const CLOUD_ALWAYS_ALLOW_VAULT_KEY = "cloud-budget";
const MACHINE_CREDENTIAL_KEY = "cloud.budget.v1";

/** The stored `agents` object, or null when nothing readable is stored. */
function storedAgentsOf(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; agents?: unknown };
    if (parsed?.v !== 2 && parsed?.v !== 3) return null;
    return parsed.agents && typeof parsed.agents === "object" ? parsed.agents as Record<string, unknown> : {};
  } catch {
    return null;
  }
}

/**
 * What a save changes. `linuxRefusedAt` left out: it stays as it is.
 * `linuxLastNoAt`: the last "no" of the list it was made from. A new Linux
 * rule counts only when that is still the account's (`cloudNoAfterSave`).
 */
export type CloudAlwaysAllowChange = Omit<CloudAlwaysAllow, "fallback">;

/** Another account signed in meanwhile: nothing was read from it or saved to it. */
const otherAccount = () =>
  Object.assign(new AdeExpectedError(`Another ${BRAND.NAME} account signed in meanwhile, so nothing was changed. Try again.`, "user"), { code: "other_account" });

export type CloudAlwaysAllowStore = {
  /**
   * The account's rules and "no". `fallback` marks an answer the account did
   * not confirm: a "no" in it still stops a start, a rule in it starts
   * nothing. `account`: the only account whose rules these may be (left out:
   * the one signed in now); a switch meanwhile throws.
   */
  read(account?: string): Promise<CloudAlwaysAllow>;
  /**
   * Saves what `build` makes of the current rules (null: change nothing).
   * On the account server the save names the revision `build` saw, so a rule
   * another device removed meanwhile is refused (`limits_changed`) instead of
   * put back, and it answers only once the account has the save. Signed out,
   * only this computer's copy changes. A refusal or a failure throws the
   * sentence, and nothing is saved.
   */
  update(build: (current: CloudAlwaysAllow) => CloudAlwaysAllowChange | null, account?: string): Promise<CloudAlwaysAllow>;
};

type CloudAlwaysAllowValueRead = { alwaysAllow: CloudAgentAlwaysAllowRule[]; linuxRefusedAt: number | null; linuxLastNoAt: number | null };
function valueOf(agents: Record<string, unknown> | CloudAlwaysAllow | null | undefined): CloudAlwaysAllowValueRead {
  const value = agents as CloudAlwaysAllow | null | undefined;
  return {
    alwaysAllow: activeCloudAlwaysAllowRules(value),
    linuxRefusedAt: normalizeCloudLinuxRefusedAt(value?.linuxRefusedAt),
    linuxLastNoAt: cloudLinuxLastNoAt(value),
  };
}

/**
 * Refuses a save made from an older list: a rule or a "no" another device
 * saved meanwhile stays. `base`: the list the person saw; an older app sends none.
 */
export function refuseStaleAlwaysAllow(base: unknown, current: CloudAlwaysAllow): void {
  if (!base || typeof base !== "object") return;
  const seen = base as Partial<CloudAlwaysAllow>;
  if (cloudAlwaysAllowRulesEqual(seen.alwaysAllow, current.alwaysAllow)
    && normalizeCloudLinuxRefusedAt(seen.linuxRefusedAt) === normalizeCloudLinuxRefusedAt(current.linuxRefusedAt)
    && cloudLinuxLastNoAt(seen) === cloudLinuxLastNoAt(current)) return;
  throw Object.assign(new AdeExpectedError(CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE, "user"), { code: "limits_changed" });
}

/** What the store holds after `change`, or null when that is what it holds already. */
function changed(current: CloudAlwaysAllowValueRead, change: CloudAlwaysAllowChange | null): CloudAlwaysAllowValueRead | null {
  if (!change) return null;
  const { no, keeps } = cloudNoAfterSave(current, change);
  const value = { alwaysAllow: normalizeCloudAlwaysAllowRules(change.alwaysAllow).filter(keeps), ...no };
  return no.linuxRefusedAt === current.linuxRefusedAt && cloudAlwaysAllowRulesEqual(current.alwaysAllow, value.alwaysAllow) ? null : value;
}

export function createCloudAlwaysAllowStore(deps: {
  /** The account's vault item; null signed out. */
  vault: () => CloudVault | null;
  machineStore: () => { getSync(key: string): string | null; setSync(key: string, value: string): void } | null;
  /** The account server, for the account signed in when it is called; null signed out. */
  accountApi?: () => Pick<CloudApiClient, "alwaysAllow" | "saveAlwaysAllow"> | null;
  /** The signed-in account's id; null signed out. */
  accountId: () => string | null;
  logger?: CloudLogger;
}): CloudAlwaysAllowStore {
  const local = () => {
    try {
      return deps.machineStore();
    } catch (error) {
      deps.logger?.warn?.("cloud.always_allow_local_unavailable", { error: getErrorMessage(error) });
      return null;
    }
  };
  /** The stored value with these rules and answer: an older app's own fields beside them stay. */
  const withRules = (stored: string | null | undefined, value: CloudAlwaysAllowValueRead, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ ...extra, v: 3, agents: { ...storedAgentsOf(stored), ...value } });

  /** One read or save, for one account from start to end: each step that takes or keeps something asks again who is signed in. */
  const begin = (account?: string) => {
    const who = deps.accountId();
    const check = (): void => {
      if (deps.accountId() !== who) throw otherAccount();
    };
    if (account !== undefined && account !== (who ?? "")) throw otherAccount();
    const api = deps.accountApi?.() ?? null;
    const vault = deps.vault();

    /** This computer's copy, unless it is another account's. */
    const here = (): CloudAlwaysAllowValueRead => {
      const raw = local()?.getSync(MACHINE_CREDENTIAL_KEY) ?? null;
      const agents = storedAgentsOf(raw);
      if (!agents || !raw) return valueOf(null);
      const owner = (JSON.parse(raw) as { account?: unknown }).account;
      return valueOf(typeof owner === "string" && who && owner !== who ? null : agents);
    };
    const keepHere = (value: CloudAlwaysAllowValueRead): boolean => {
      check();
      try {
        const store = local();
        store?.setSync(MACHINE_CREDENTIAL_KEY, withRules(store.getSync(MACHINE_CREDENTIAL_KEY), value, who ? { account: who } : {}));
        return store != null;
      } catch (error) {
        deps.logger?.warn?.("cloud.always_allow_local_write_failed", { error: getErrorMessage(error) });
        return false;
      }
    };
    /**
     * What the account server said, kept here for when it can't answer. Null:
     * it predates the "no" and leaves it out, so its rules may be from before
     * one and prove nothing.
     */
    const confirmed = (limits: CloudAlwaysAllow): CloudAlwaysAllowValueRead | null => {
      if (limits.linuxRefusedAt === undefined) return null;
      const value = valueOf(limits);
      keepHere(value);
      return value;
    };
    const readVault = async (): Promise<{ ok: boolean; value: string | null }> => {
      try {
        const got = await vault?.get();
        check();
        return got?.ok ? { ok: true, value: got.value ?? null } : { ok: false, value: null };
      } catch (error) {
        check();
        deps.logger?.warn?.("cloud.always_allow_account_read_failed", { error: getErrorMessage(error) });
        return { ok: false, value: null };
      }
    };
    /**
     * Without the account server: the vault item, then this computer's copy.
     * `routeless`: signed out, or a server without the route, so the item is
     * all there is. Else the server itself says more than this copy.
     */
    const readCopy = async (routeless: boolean): Promise<CloudAlwaysAllow & CloudAlwaysAllowValueRead> => {
      const got = await readVault();
      const stored = storedAgentsOf(got.value);
      const sure = routeless && got.ok && (stored != null || got.value == null);
      return { ...(stored ? valueOf(stored) : here()), ...(sure ? {} : { fallback: true as const }) };
    };
    return { api, vault, check, keepHere, confirmed, readVault, readCopy };
  };
  const notSaved = () => new AdeExpectedError(`${BRAND.NAME} couldn't save that to your ${BRAND.NAME} account. Try again.`, "network");

  return {
    async read(account) {
      const { api, check, confirmed, readCopy } = begin(account);
      // The account server first, so a change from Settings, another computer,
      // the web or the phone counts at once.
      let routeless = true;
      if (api) {
        try {
          const answer = await api.alwaysAllow();
          check();
          const value = answer ? confirmed(answer.limits) : null;
          if (value) return value;
          routeless = !answer;
        } catch (error) {
          check();
          routeless = false;
          deps.logger?.warn?.("cloud.always_allow_server_read_failed", { error: getErrorMessage(error) });
        }
      }
      return await readCopy(routeless);
    },
    async update(build, account) {
      const { api, vault, check, keepHere, confirmed, readVault, readCopy } = begin(account);
      if (api) {
        try {
          const now = await api.alwaysAllow();
          check();
          if (now) {
            const before = confirmed(now.limits);
            if (!before) throw notSaved();
            const next = changed(before, build(before));
            if (!next) return before;
            check();
            const saved = await api.saveAlwaysAllow({ limits: { ...next, linuxLastNoAt: before.linuxLastNoAt }, ifRevision: now.revision });
            check();
            const value = saved ? confirmed(saved.limits) : null;
            if (!value) throw notSaved();
            return value;
          }
        } catch (error) {
          // What `build` or this store refused, in its own words.
          if (error instanceof AdeExpectedError) throw error;
          if (error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.message) {
            // The server's own sentence (`limits_changed`, `limits_unreadable`, a blocked account): no Report.
            throw Object.assign(new AdeExpectedError(error.message, "user"), { code: error.code || null });
          }
          deps.logger?.warn?.("cloud.always_allow_server_write_failed", { error: getErrorMessage(error) });
          throw new AdeExpectedError(`${BRAND.NAME} couldn't reach your ${BRAND.NAME} account to save your always-allowed list. Try again.`, "network");
        }
      }
      // Signed out, or an account server without the route.
      const current = await readCopy(true);
      const next = changed(current, build(current));
      if (!next) return current;
      const stored = (await readVault()).value;
      const savedHere = keepHere(next);
      const saved = vault
        ? await vault.set(withRules(stored, next)).catch((error: unknown) => {
          deps.logger?.warn?.("cloud.always_allow_account_write_failed", { error: getErrorMessage(error) });
          return false;
        })
        : false;
      if (!saved && !savedHere) throw new Error(`${BRAND.NAME} couldn't save that to your account or this computer. Try again.`);
      return next;
    },
  };
}
