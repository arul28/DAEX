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

import { cloudNoAfterSave, cloudRuleOutlivesNo } from "../../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE,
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

/** What a save changes. `linuxRefusedAt` left out: it stays as it is. */
export type CloudAlwaysAllowChange = Pick<CloudAlwaysAllow, "alwaysAllow" | "linuxRefusedAt">;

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
   * put back. Signed out, only this computer's copy changes. A refusal or a
   * failure throws the sentence, and nothing is saved. Signed in, it answers
   * only once the account has the save.
   */
  update(build: (current: CloudAlwaysAllow) => CloudAlwaysAllowChange | null, account?: string): Promise<CloudAlwaysAllow>;
};

type CloudAlwaysAllowValueRead = { alwaysAllow: CloudAgentAlwaysAllowRule[]; linuxRefusedAt: number | null; linuxLastNoAt: number | null };
function valueOf(agents: Record<string, unknown> | CloudAlwaysAllow | null | undefined): CloudAlwaysAllowValueRead {
  const linuxRefusedAt = normalizeCloudLinuxRefusedAt(agents?.linuxRefusedAt);
  const linuxLastNoAt = cloudLinuxLastNoAt({ linuxRefusedAt, linuxLastNoAt: normalizeCloudLinuxRefusedAt(agents?.linuxLastNoAt) });
  return {
    alwaysAllow: normalizeCloudAlwaysAllowRules(agents?.alwaysAllow).filter((rule) => cloudRuleOutlivesNo(rule, linuxLastNoAt)),
    linuxRefusedAt,
    linuxLastNoAt,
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
    && normalizeCloudLinuxRefusedAt(seen.linuxRefusedAt) === normalizeCloudLinuxRefusedAt(current.linuxRefusedAt)) return;
  throw Object.assign(new AdeExpectedError(CLOUD_ALWAYS_ALLOW_CHANGED_SENTENCE, "user"), { code: "limits_changed" });
}

/** What the store holds after `change`, or null when that is what it holds already. */
function changed(current: CloudAlwaysAllowValueRead, change: CloudAlwaysAllowChange | null): CloudAlwaysAllowValueRead | null {
  if (!change) return null;
  const alwaysAllow = normalizeCloudAlwaysAllowRules(change.alwaysAllow);
  const next = change.linuxRefusedAt === undefined ? undefined : normalizeCloudLinuxRefusedAt(change.linuxRefusedAt);
  const no = cloudNoAfterSave(current, next, [...current.alwaysAllow, ...alwaysAllow]);
  const value = { alwaysAllow: alwaysAllow.filter((rule) => cloudRuleOutlivesNo(rule, no.linuxLastNoAt)), ...no };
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
    /** The vault item: `confirmed` when the account itself said it, else this computer's copy of the vault, which can be old. */
    const readVault = async (): Promise<{ value: string | null; confirmed: { revision: string } | null }> => {
      try {
        const now = await vault?.getFromAccount?.();
        check();
        if (now?.ok) return { value: now.value, confirmed: { revision: now.revision } };
        const got = await vault?.get();
        check();
        return { value: got?.ok ? got.value ?? null : null, confirmed: null };
      } catch (error) {
        check();
        deps.logger?.warn?.("cloud.always_allow_account_read_failed", { error: getErrorMessage(error) });
        return { value: null, confirmed: null };
      }
    };

    /**
     * An account server that predates the "no" answers without it, but keeps
     * the stored field: the vault item itself says it. When the account didn't
     * confirm that item, the answer is this computer's (`fallback`), so a "no"
     * is not forgotten and an old yes starts nothing.
     */
    const withNo = async (limits: CloudAlwaysAllow): Promise<CloudAlwaysAllow & CloudAlwaysAllowValueRead> => {
      if (limits.linuxRefusedAt !== undefined) return valueOf(limits);
      const got = await readVault();
      const agents = storedAgentsOf(got.value);
      const { linuxRefusedAt, linuxLastNoAt } = agents ? valueOf(agents) : here();
      return { ...valueOf({ ...limits, linuxRefusedAt, linuxLastNoAt }), ...(got.confirmed ? {} : { fallback: true as const }) };
    };
    /** The account's own answer; this computer keeps a copy for when the account can't answer. */
    const answered = (value: CloudAlwaysAllow & CloudAlwaysAllowValueRead): CloudAlwaysAllow => {
      if (value.fallback !== true) keepHere(valueOf(value));
      return value;
    };
    return { signedOut: !who && !api && !vault, api, vault, check, here, keepHere, readVault, withNo, answered };
  };

  return {
    async read(account) {
      const { api, check, here, readVault, withNo, answered } = begin(account);
      // The account server first, so a change from Settings, another computer,
      // the web or the phone counts at once. Then the vault item, then this
      // computer's copy.
      if (api) {
        try {
          const answer = await api.alwaysAllow();
          check();
          if (answer) return answered(await withNo(answer.limits));
        } catch (error) {
          check();
          deps.logger?.warn?.("cloud.always_allow_server_read_failed", { error: getErrorMessage(error) });
        }
      }
      const got = await readVault();
      if (got.confirmed) return valueOf(storedAgentsOf(got.value));
      const stored = storedAgentsOf(got.value);
      return { ...(stored ? valueOf(stored) : here()), fallback: true };
    },
    async update(build, account) {
      const { signedOut, api, vault, check, here, keepHere, readVault, withNo, answered } = begin(account);
      if (api) {
        try {
          const current = await api.alwaysAllow();
          check();
          if (current) {
            const knowsNo = current.limits.linuxRefusedAt !== undefined;
            const before = await withNo(current.limits);
            const next = changed(before, build(before));
            if (!next) return answered(before);
            // A server that predates the field drops it from a save without a word: that save goes to the vault item below.
            if (knowsNo || next.linuxRefusedAt === before.linuxRefusedAt) {
              const saved = await api.saveAlwaysAllow({
                limits: { alwaysAllow: next.alwaysAllow, ...(knowsNo ? { linuxRefusedAt: next.linuxRefusedAt } : {}) },
                ifRevision: current.revision,
              });
              check();
              if (saved) return answered(await withNo(saved.limits));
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
      if (signedOut) {
        // Only this computer's copy.
        const current = { ...here(), fallback: true as const };
        const next = changed(current, build(current));
        if (next && !keepHere(next)) throw new Error(`${BRAND.NAME} couldn't save that to this computer. Try again.`);
        return next ?? current;
      }
      // An account server without the route or the field: the vault item, over exactly what was read, and saved only once the account has it.
      const got = await readVault();
      const agents = storedAgentsOf(got.value);
      // An item only a newer DAEX can read is never written over.
      const current = got.confirmed && (agents || !got.value) ? valueOf(agents) : null;
      const next = current ? changed(current, build(current)) : null;
      if (current && !next) return current;
      check();
      const saved = got.confirmed && next
        ? await vault?.setOnAccount?.(withRules(got.value, next), got.confirmed.revision).catch((error: unknown) => {
          deps.logger?.warn?.("cloud.always_allow_account_write_failed", { error: getErrorMessage(error) });
          return false;
        })
        : false;
      check();
      if (!saved || !next) throw new Error(`${BRAND.NAME} couldn't save that to your ${BRAND.NAME} account. Try again.`);
      keepHere(next);
      return next;
    },
  };
}
