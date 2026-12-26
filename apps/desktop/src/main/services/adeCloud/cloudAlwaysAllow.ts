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

import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE,
  cloudAlwaysAllowRulesEqual,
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

/** What a save changes. `linuxRefusedAt` left out: it stays as it is. */
export type CloudAlwaysAllowChange = Pick<CloudAlwaysAllow, "alwaysAllow" | "linuxRefusedAt">;

export type CloudAlwaysAllowStore = {
  read(): Promise<CloudAlwaysAllow>;
  /**
   * Saves what `build` makes of the current rules (null: change nothing).
   * On the account server the save names the revision `build` saw, so a rule
   * another device removed meanwhile is refused (`limits_changed`) instead of
   * put back. Signed out, only this computer's copy changes. A refusal or a
   * failure throws the sentence, and nothing is saved.
   */
  update(build: (current: CloudAlwaysAllow) => CloudAlwaysAllowChange | null): Promise<CloudAlwaysAllow>;
};

function valueOf(agents: Record<string, unknown> | null | undefined): CloudAlwaysAllowValueRead {
  return { alwaysAllow: normalizeCloudAlwaysAllowRules(agents?.alwaysAllow), linuxRefusedAt: normalizeCloudLinuxRefusedAt(agents?.linuxRefusedAt) };
}
type CloudAlwaysAllowValueRead = { alwaysAllow: CloudAgentAlwaysAllowRule[]; linuxRefusedAt: number | null };

/**
 * Refuses a save made from an older list: a rule or a "no" another device
 * saved meanwhile stays. `base`: the list the person saw; an older app sends none.
 */
export function refuseStaleAlwaysAllow(base: unknown, current: CloudAlwaysAllow): void {
  if (!base || typeof base !== "object") return;
  const seen = base as Partial<CloudAlwaysAllow>;
  if (cloudAlwaysAllowRulesEqual(seen.alwaysAllow, current.alwaysAllow)
    && normalizeCloudLinuxRefusedAt(seen.linuxRefusedAt) === normalizeCloudLinuxRefusedAt(current.linuxRefusedAt)) return;
  throw Object.assign(new AdeExpectedError(CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE, "user"), { code: "limits_changed" });
}

/** What the store holds after `change`, or null when that is what it holds already. */
function changed(current: CloudAlwaysAllow, change: CloudAlwaysAllowChange | null): CloudAlwaysAllowValueRead | null {
  if (!change) return null;
  const before = normalizeCloudLinuxRefusedAt(current.linuxRefusedAt);
  const linuxRefusedAt = change.linuxRefusedAt === undefined ? before : normalizeCloudLinuxRefusedAt(change.linuxRefusedAt);
  if (linuxRefusedAt === before && cloudAlwaysAllowRulesEqual(current.alwaysAllow, change.alwaysAllow)) return null;
  return { alwaysAllow: normalizeCloudAlwaysAllowRules(change.alwaysAllow), linuxRefusedAt };
}

export function createCloudAlwaysAllowStore(deps: {
  vault: () => CloudVault | null;
  machineStore: () => { getSync(key: string): string | null; setSync(key: string, value: string): void } | null;
  /** The account server; null signed out. */
  accountApi?: () => Pick<CloudApiClient, "alwaysAllow" | "saveAlwaysAllow"> | null;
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
  const withRules = (stored: string | null | undefined, value: CloudAlwaysAllowValueRead): string =>
    JSON.stringify({ v: 3, agents: { ...storedAgentsOf(stored), alwaysAllow: value.alwaysAllow, linuxRefusedAt: value.linuxRefusedAt } });
  const keepHere = (value: CloudAlwaysAllowValueRead): boolean => {
    try {
      const store = local();
      store?.setSync(MACHINE_CREDENTIAL_KEY, withRules(store.getSync(MACHINE_CREDENTIAL_KEY), value));
      return store != null;
    } catch (error) {
      deps.logger?.warn?.("cloud.always_allow_local_write_failed", { error: getErrorMessage(error) });
      return false;
    }
  };
  /** The account server's answer; this computer keeps a copy for when the account can't answer. */
  const fromServer = (raw: CloudAlwaysAllow): CloudAlwaysAllow => {
    const value = valueOf(raw);
    keepHere(value);
    return value;
  };
  const readVault = async (): Promise<{ ok: boolean; value: string | null }> => {
    const vault = deps.vault();
    if (!vault) return { ok: false, value: null };
    try {
      const got = await vault.get();
      return got.ok ? { ok: true, value: got.value ?? null } : { ok: false, value: null };
    } catch (error) {
      deps.logger?.warn?.("cloud.always_allow_account_read_failed", { error: getErrorMessage(error) });
      return { ok: false, value: null };
    }
  };

  /**
   * An account server that predates `linuxRefusedAt` answers without it, but
   * keeps the stored field: the vault item itself says it. Vault silent too:
   * this computer's copy, so a "no" is not forgotten.
   */
  const withRefusal = async (limits: CloudAlwaysAllow): Promise<CloudAlwaysAllow> => {
    if (limits.linuxRefusedAt !== undefined) return limits;
    const got = await readVault();
    const agents = got.ok ? storedAgentsOf(got.value) : storedAgentsOf(local()?.getSync(MACHINE_CREDENTIAL_KEY));
    return { ...limits, linuxRefusedAt: valueOf(agents).linuxRefusedAt };
  };

  const read = async (): Promise<CloudAlwaysAllow> => {
    // The account server first, so a change from Settings, another computer,
    // the web or the phone counts at once. Then the synced vault item, then
    // this computer's copy.
    const api = deps.accountApi?.() ?? null;
    if (api) {
      try {
        const answer = await api.alwaysAllow();
        if (answer) return fromServer(await withRefusal(answer.limits));
      } catch (error) {
        deps.logger?.warn?.("cloud.always_allow_server_read_failed", { error: getErrorMessage(error) });
      }
    }
    const got = await readVault();
    const stored = storedAgentsOf(got.value);
    if (stored) return valueOf(stored);
    const here = valueOf(storedAgentsOf(local()?.getSync(MACHINE_CREDENTIAL_KEY)));
    // The account answered and has nothing saved: these are the rules. Else
    // another computer may have removed one (`fallback`).
    return got.ok && got.value == null ? here : { ...here, fallback: true };
  };

  return {
    read,
    async update(build) {
      const api = deps.accountApi?.() ?? null;
      if (api) {
        try {
          const current = await api.alwaysAllow();
          if (current) {
            const knowsRefusal = current.limits.linuxRefusedAt !== undefined;
            const before = valueOf(await withRefusal(current.limits));
            const next = changed(before, build(before));
            if (!next) return fromServer(before);
            // A server that predates the field drops it from a save without a word: that save goes to the vault item below.
            if (knowsRefusal || next.linuxRefusedAt === before.linuxRefusedAt) {
              const saved = await api.saveAlwaysAllow({
                limits: { alwaysAllow: next.alwaysAllow, ...(knowsRefusal ? { linuxRefusedAt: next.linuxRefusedAt } : {}) },
                ifRevision: current.revision,
              });
              if (saved) return fromServer(await withRefusal(saved.limits));
            }
          }
        } catch (error) {
          // What `build` itself refused, in its own words.
          if (error instanceof AdeExpectedError) throw error;
          if (error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.message) {
            // The server's own sentence (`limits_changed`, `limits_unreadable`, a blocked account): no Report.
            throw Object.assign(new AdeExpectedError(error.message, "user"), { code: error.code || null });
          }
          deps.logger?.warn?.("cloud.always_allow_server_write_failed", { error: getErrorMessage(error) });
          throw new AdeExpectedError(`${BRAND.NAME} couldn't reach your ${BRAND.NAME} account to save your always-allowed list. Try again.`, "network");
        }
      }
      // Signed out, or an account server without the route or the field.
      const current = await read();
      const next = changed(current, build(current));
      if (!next) return current;
      const vault = deps.vault();
      const saved = vault
        ? await vault.set(withRules((await readVault()).value, next)).catch((error: unknown) => {
          deps.logger?.warn?.("cloud.always_allow_account_write_failed", { error: getErrorMessage(error) });
          return false;
        })
        : false;
      // Signed in, only the account counts: a copy here alone would be lost at the next read of the account.
      if ((!saved && api) || (!keepHere(next) && !saved)) throw new Error(`${BRAND.NAME} couldn't save that to your ${api ? `${BRAND.NAME} account` : "account or this computer"}. Try again.`);
      return next;
    },
  };
}
