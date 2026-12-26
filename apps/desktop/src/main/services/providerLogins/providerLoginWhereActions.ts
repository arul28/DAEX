/**
 * The person's actions for which computers have an account (Settings ›
 * Providers): `setOnComputer`, `chooseComputers` and `signOutEverywhere`. Each
 * answers with the status and what it did (`ProviderLoginChange`). A change
 * that could not be made is taken back, so "failed" means nothing changed.
 * Only "Sign out everywhere" ends a login; the others move copies.
 */

import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { PROVIDER_LOGINS_CLOUD_SETTING, cloudChoiceKey, withClaudePassOnMachine } from "../../../shared/providerLoginsCloudSetting";
import {
  accountIdentityOf,
  claudePassAccountId,
  isClaudePassKey,
  type ProviderLoginChange,
  type ProviderLoginProvider,
  type ProviderLoginStatus,
} from "../../../shared/types/providerLogins";
import { DAEX_CLOUD_WHERE_KEY, type WhereScope } from "../../../shared/whereScope";
import { BRAND } from "../../../shared/brand";
import { antigravityKeyringItemExists, peekAntigravityKeyringPresent } from "../ai/antigravityAuth";
import { noteProviderLoginChanged } from "../ai/providerLoginChanged";
import { setProviderOffHere } from "../ai/providerOffHere";
import { isRecord } from "../shared/utils";
import { parseClaudePass } from "../adeCloud/claudePassStore";
import { claudePassVerifiedEmail } from "../claudePass/claudePassUse";
import { carryRow } from "./providerLoginCarry";
import { isCodexAccountKey } from "./providerLoginCodexAccounts";
import type { ProviderOwnSignOut } from "../ai/providerOwnSignOut";
import { readBackLoginHashes, removeLocalLogins, restoreLocalLoginFiles, snapshotLocalLoginFiles, type LocalLoginFileBackup } from "./providerLoginApply";
import { countProviderLoginInUse, notifyProviderLoginPass, notifyProviderLoginsChanged } from "./providerLoginHooks";
import { PROVIDER_LOGIN_VAULT_KIND, carriedFileBytes, parseProviderLoginKey, readProviderLoginPayload, shortHash, type ProviderLoginMachine } from "./providerLoginPayload";
import type { ProviderLoginStateFile } from "./providerLoginState";
import { OFF_MESSAGES, PROVIDER_NAMES, STABLE_AGE_MS, clearLocalSlotsForPlace, delay, type ProviderLoginVault, type SyncShared } from "./providerLoginSyncShared";
import { STUCK_MESSAGES, loginRows, type TurnedOn, type WhereParts } from "./providerLoginWhere";

const OTHER_NAMES: Partial<Record<ProviderLoginProvider, string>> = {
  claude: "Claude", cursor: "Cursor", copilot: "Copilot", qwen: "Qwen", devin: "Devin", antigravity: "Antigravity", muse: "Muse",
};
const nameOf = (provider: ProviderLoginProvider): string => PROVIDER_NAMES[provider] ?? OTHER_NAMES[provider] ?? provider;
const withArticle = (label: string): string => (/^[aeiou]/i.test(label) ? `an ${label}` : `a ${label}`);

const failed = (message: string): ProviderLoginChange => ({ result: "failed", message });

const WHERE_FAILED: Record<"unsupported" | "stale" | "unavailable", string> = {
  unsupported: `${BRAND.NAME}'s account service can't do this yet. Nothing changed.`,
  stale: "This account changed on another computer at the same moment. Nothing changed. Try again.",
  unavailable: `${BRAND.NAME} couldn't reach your account. Nothing changed. Try again in a moment.`,
};

type Ready = { vault: ProviderLoginVault; machine: ProviderLoginMachine; accountUserId: string; state: ProviderLoginStateFile };

export function createWhereActions(s: SyncShared, parts: WhereParts) {
  const { deps, now, jobs } = s;
  const { metaFor, captureOffReason, cloudSetting, loadState, saveState, saveApplied } = s;
  const { stuck, presentKeys, accountOf, turnOnHere } = parts;

  /** Every copy in the account of the same account as `key`: each computer that signed in to it made its own. */
  function keysOfAccount(vault: ProviderLoginVault, state: ProviderLoginStateFile, provider: ProviderLoginProvider, key: string): string[] {
    const rows = loginRows(vault);
    const row = rows.get(key);
    if (!row || row.deleted || !key.startsWith(`${provider}/`)) return [];
    const identity = accountIdentityOf(provider, accountOf(vault, row, state));
    // Pi signs in to several services; each one is its own place.
    const slotOf = (entry: string): string | null => (provider === "pi" ? parseProviderLoginKey(entry)?.slot ?? null : null);
    return [...rows.values()]
      .filter((other) => !other.deleted && other.key.startsWith(`${provider}/`) && slotOf(other.key) === slotOf(key)
        && (other.key === key || (identity !== null && accountIdentityOf(provider, accountOf(vault, other, state)) === identity)))
      .map((other) => other.key);
  }

  async function ready(provider: ProviderLoginProvider): Promise<Ready | ProviderLoginChange> {
    const off = await captureOffReason();
    const vault = deps.staticOff ? null : deps.vault();
    const machine = deps.staticOff ? null : deps.machine();
    const accountUserId = deps.staticOff ? null : deps.accountUserId();
    if (off || !vault || !machine || !accountUserId) return failed(`${OFF_MESSAGES[off ?? "vault_unavailable"]} Nothing changed.`);
    if (!deps.cloudComputer && provider === "antigravity" && peekAntigravityKeyringPresent() === null) {
      await antigravityKeyringItemExists(s.ctx.env, s.platform).catch((error: unknown) => {
        deps.logger.warn("provider_login.keyring_probe_failed", {
          provider: "antigravity",
          name: error instanceof Error ? error.name : "unknown",
        });
        return false;
      });
    }
    await syncNow(vault);
    await jobs.pass([provider]);
    return { vault, machine, accountUserId, state: loadState(accountUserId) };
  }

  const answer = async (change: ProviderLoginChange): Promise<ProviderLoginStatus> => ({ ...(await jobs.status()), change });

  /** The chats and terminals that use one of these copies here now, as the question to ask; null when none do. */
  function askInUse(provider: ProviderLoginProvider, keys: readonly string[], state: ProviderLoginStateFile): ProviderLoginChange | null {
    const account = jobs.codexAccounts?.instanceOf(state, new Set(keys)) ?? null;
    const present = presentKeys(state);
    const chats = account
      ? countProviderLoginInUse(provider, [account])
      : keys.some((key) => present.has(key)) ? countProviderLoginInUse(provider) : 0;
    return chats ? inUse(provider, chats) : null;
  }
  const inUse = (provider: ProviderLoginProvider, chats: number): ProviderLoginChange => ({
    result: "in_use",
    chats,
    message: `${chats === 1 ? "One chat or terminal uses" : `${chats} chats and terminals use`} ${nameOf(provider)} on this computer now.`,
  });

  async function setWhere(vault: ProviderLoginVault, keys: readonly string[], change: { machine: string; on: boolean } | { end: true }) {
    if (!vault.setWhere) return "unsupported" as const;
    return await vault.setWhere(keys.map((key) => ({ scope: ACCOUNT_SCOPE_ALL, kind: PROVIDER_LOGIN_VAULT_KIND, key })), change)
      .catch((error: unknown) => {
        warn("provider_login.where_failed", error);
        return "unavailable" as const;
      });
  }
  const warn = (event: string, error: unknown): void =>
    deps.logger.warn(event, { name: error instanceof Error ? error.name : "unknown", code: (error as NodeJS.ErrnoException)?.code ?? null });
  const syncNow = async (vault: ProviderLoginVault): Promise<void> => {
    await vault.sync?.().catch((error: unknown) => warn("provider_login.where_sync_failed", error));
  };

  /** Passes until `done`, with the account told in between: a login leaves only after its newest copy is there. */
  async function settle(vault: ProviderLoginVault, provider: ProviderLoginProvider, done: () => boolean): Promise<boolean> {
    for (let round = 0; round < 4; round += 1) {
      await jobs.pass([provider]);
      if (done()) break;
      await syncNow(vault);
      // A login file written a moment ago is read only once it is stable.
      if (round === 1) await delay(STABLE_AGE_MS + 250);
    }
    // The renewal this computer gave up reaches the account now, not at the next tick.
    await syncNow(vault);
    return done();
  }

  const noneHere = (state: ProviderLoginStateFile, keys: readonly string[]) => (): boolean => {
    const present = presentKeys(state);
    return keys.every((key) => !present.has(key));
  };

  async function turnOff({ vault, machine, state }: Ready, provider: ProviderLoginProvider, keys: string[], evenIfInUse: boolean): Promise<ProviderLoginChange> {
    const ask = evenIfInUse ? null : askInUse(provider, keys, state);
    if (ask) return ask;
    const words = STUCK_MESSAGES(nameOf(provider));
    const rows = loginRows(vault);
    const wereOn = keys.filter((key) => !rows.get(key)?.withheld);
    const told = await setWhere(vault, keys, { machine: machine.machineKey, on: false });
    if (told !== "ok") return failed(WHERE_FAILED[told]);
    for (const key of keys) stuck.delete(key);
    if (await settle(vault, provider, noneHere(state, keys))) {
      return { result: "done", message: `Signed out of ${nameOf(provider)} on this computer. Your other computers stay signed in.` };
    }
    const why = keys.map((key) => stuck.get(key)).find(Boolean);
    const finishing: ProviderLoginChange = { result: "finishing", message: `${nameOf(provider)} signs out on this computer in a moment.` };
    if (!why) return finishing;
    return await setWhere(vault, wereOn, { machine: machine.machineKey, on: true }) === "ok" ? failed(`${words[why]} Nothing changed.`) : finishing;
  }

  const expiredCopyChange = (provider: ProviderLoginProvider): ProviderLoginChange => ({
    result: "sign_in_there",
    message: `Your account's copy of this ${nameOf(provider)} login has ended. Sign in on this computer.`,
  });

  const unusableTargetChange = (provider: ProviderLoginProvider, reason: "unreadable" | "expired"): ProviderLoginChange =>
    reason === "expired"
      ? expiredCopyChange(provider)
      : failed(`${BRAND.NAME} can't read your account's copy of this ${nameOf(provider)} login. Nothing changed.`);

  /**
   * Pick a readable, non-withheld, usable vault copy from `keys` (preferring
   * `preferredKey`). Called after `enableTargetWhere` so copies that were
   * withheld on this computer have synced down before touching the active login.
   */
  function pickUsableTarget(
    vault: ProviderLoginVault,
    provider: ProviderLoginProvider,
    preferredKey: string,
    keys: readonly string[],
    options: { allowRenewingExpired: boolean },
  ): { ok: true; key: string } | { ok: false; reason: "unreadable" | "expired" } {
    const rows = loginRows(vault);
    const ordered = [preferredKey, ...keys.filter((candidate) => candidate !== preferredKey)];
    let sawReadable = false;
    for (const candidate of ordered) {
      const row = rows.get(candidate);
      if (!row || row.deleted || row.withheld || !row.readable) continue;
      const meta = metaFor(vault, row);
      if (!meta) continue;
      sawReadable = true;
      const expired = meta.expiresAt != null && meta.expiresAt <= now();
      const canRenew = options.allowRenewingExpired && meta.class === "renewing" && jobs.takeoverHow(provider, candidate) != null;
      if (!expired || canRenew) return { ok: true, key: candidate };
    }
    return { ok: false, reason: sawReadable ? "expired" : "unreadable" };
  }

  /** Enable `keys` in the account's `where` scope and sync down any copies that were withheld here. */
  async function enableTargetWhere(
    { vault, machine }: Ready,
    keys: readonly string[],
    wasOff: readonly string[],
  ): Promise<{ ok: true; revert: () => Promise<void> } | { ok: false; change: ProviderLoginChange }> {
    const told = await setWhere(vault, keys, { machine: machine.machineKey, on: true });
    if (told !== "ok") return { ok: false, change: failed(WHERE_FAILED[told]) };
    const revert = async () => {
      if (wasOff.length) await setWhere(vault, wasOff, { machine: machine.machineKey, on: false });
    };
    if (wasOff.length) await syncNow(vault);
    return { ok: true, revert };
  }

  /** Arm `selectedKey` in `applied.chosen[place]` under the single-writer pass boundary. */
  async function armTurnOnHere(accountUserId: string, selectedKey: string, state: ProviderLoginStateFile) {
    await s.drainInFlight();
    const applied = await jobs.loadApplied(accountUserId);
    turnOnHere(selectedKey, state, applied);
    saveState(state);
    return applied;
  }

  /** Wait for `selectedKey` to apply here, rolling back `chosen` and `where` on terminal failure. */
  async function applySelected(
    { vault, accountUserId, state }: Ready,
    provider: ProviderLoginProvider,
    place: string | null,
    selectedKey: string,
    here: () => boolean,
    revertWhere: () => Promise<void>,
    restoreLocal?: () => Promise<boolean>,
  ): Promise<ProviderLoginChange> {
    if (here()) return { result: "done", message: `${nameOf(provider)} is signed in on this computer.` };
    const applied = await armTurnOnHere(accountUserId, selectedKey, state);
    if (await settle(vault, provider, here)) return { result: "done", message: `Signed in to ${nameOf(provider)} on this computer.` };
    const why = place ? s.applyStates.get(place)?.state : null;
    if (why !== "expired" && why !== "failed" && why !== "kept_local") {
      return { result: "finishing", message: `${nameOf(provider)} signs in on this computer in a moment.` };
    }
    if (place && applied.chosen?.[place]) delete applied.chosen[place];
    saveApplied(applied);
    state.codexWanted = state.codexWanted?.filter((entry) => entry !== selectedKey);
    saveState(state);
    await revertWhere();
    const restored = !restoreLocal || await restoreLocal();
    if (why === "expired") return expiredCopyChange(provider);
    if (!restored) {
      return failed(`${BRAND.NAME} couldn't write the ${nameOf(provider)} login on this computer, and the previous local login was removed. Sign in again there.`);
    }
    return failed(why === "kept_local"
      ? `This computer has ${withArticle(nameOf(provider))} login that isn't in your account. Sign out of it there first. Nothing changed.`
      : `${BRAND.NAME} couldn't write the ${nameOf(provider)} login on this computer. Nothing changed.`);
  }

  async function replaceTrackedAccount(
    at: Ready,
    provider: ProviderLoginProvider,
    place: string,
    current: string,
    key: string,
    keys: string[],
    wasOff: string[],
    args: { replace: boolean; evenIfInUse: boolean },
    here: () => boolean,
  ): Promise<ProviderLoginChange> {
    const { vault, accountUserId, state } = at;
    const row = loginRows(vault).get(current);
    const account = row ? metaFor(vault, row)?.account : null;
    const label = account?.email ?? account?.id ?? null;
    if (!args.replace) {
      return {
        result: "other_account",
        otherAccount: label,
        otherAccountUntracked: false,
        message: `${nameOf(provider)} on this computer is signed in to ${label ?? "another account"}, and it holds one account at a time.`,
      };
    }
    const before = keysOfAccount(vault, state, provider, current);
    const ask = args.evenIfInUse ? null : askInUse(provider, before, state);
    if (ask) return ask;
    // Enable and validate the target copies before signing out the active account.
    const enabled = await enableTargetWhere(at, keys, wasOff);
    if (!enabled.ok) return enabled.change;
    const target = pickUsableTarget(vault, provider, key, keys, { allowRenewingExpired: true });
    if (!target.ok) {
      await enabled.revert();
      return unusableTargetChange(provider, target.reason);
    }
    const off = await turnOff(at, provider, before, true);
    if (off.result === "failed") {
      await enabled.revert();
      return off;
    }
    if (off.result === "finishing") {
      // Current account is still uploading before leaving; arm `chosen[place]`
      // so the next pass completes the switch instead of leaving no login.
      await armTurnOnHere(accountUserId, target.key, state);
      return { result: "finishing", message: `Switching ${nameOf(provider)} on this computer in a moment.` };
    }
    const switched = await applySelected(at, provider, place, target.key, here, enabled.revert);
    if (switched.result !== "failed" && switched.result !== "sign_in_there") return switched;
    // If another local login is already present (`kept_local`), never overwrite it on rollback.
    if (s.applyStates.get(place)?.state === "kept_local") return switched;
    const back = await turnOn(at, provider, current, before, { replace: false, evenIfInUse: true });
    return back.result === "done" || back.result === "finishing" ? switched : failed(
      `${nameOf(provider)} couldn't switch accounts, and ${label ?? "the account it used"} is signed out on this computer now. Sign in again there.`,
    );
  }

  async function turnOn(at: Ready, provider: ProviderLoginProvider, key: string, keys: string[], args: { replace: boolean; evenIfInUse: boolean }): Promise<ProviderLoginChange> {
    const { vault, state } = at;
    const here = () => !noneHere(state, keys)();
    const rows = loginRows(vault);
    const wasOff = keys.filter((entry) => rows.get(entry)?.withheld);
    const parsed = parseProviderLoginKey(key);
    const place = parsed ? cloudChoiceKey(parsed.provider, parsed.slot) : null;
    // Codex holds several accounts, so a second one never replaces the first.
    // Only live (non-deleted) vault entries count as a tracked current account;
    // a copy removed from the account whose file stayed locally is handled by
    // the untracked-local replacement path below (never infinite recursion via
    // an empty `keysOfAccount`).
    const isLiveRow = (entry: string) => {
      const row = rows.get(entry);
      return row != null && !row.deleted;
    };
    const current = !place || provider === "codex" || here() ? undefined : [...presentKeys(state)].find((entry) => {
      if (!isLiveRow(entry)) return false;
      const other = parseProviderLoginKey(entry);
      return other && !keys.includes(entry) && cloudChoiceKey(other.provider, other.slot) === place;
    });
    if (current && place) return await replaceTrackedAccount(at, provider, place, current, key, keys, wasOff, args, here);

    const localSlot = provider === "pi" ? parsed?.slot ?? null : null;
    const hasUntrackedLocal = !here() && provider !== "codex" && Boolean(place) && (
      Boolean(carryRow(provider).osStore?.(s.ctx))
      || [...(s.localStates.get(provider)?.entries() ?? [])].some(([slotId, local]) => {
        if (localSlot && slotId.includes(":") && !slotId.endsWith(`:${localSlot}`)) return false;
        return local.state !== "not_signed_in" && local.state !== "not_checked" && local.state !== "settling" && local.state !== "from_saved_key";
      })
      || readBackLoginHashes(provider, localSlot, s.ctx).length > 0
    );
    if (hasUntrackedLocal) {
      if (!args.replace) {
        return {
          result: "other_account",
          otherAccount: null,
          otherAccountUntracked: true,
          message: `${nameOf(provider)} on this computer has a local sign-in that isn't in your account, and it holds one account at a time.`,
        };
      }
      const chats = args.evenIfInUse ? 0 : countProviderLoginInUse(provider);
      if (chats) return inUse(provider, chats);
    }
    const enabled = await enableTargetWhere(at, keys, wasOff);
    if (!enabled.ok) return enabled.change;

    let selectedKey = key;
    if (!hasUntrackedLocal) {
      const target = pickUsableTarget(vault, provider, key, keys, { allowRenewingExpired: true });
      if (target.ok) selectedKey = target.key;
      return await applySelected(at, provider, place, selectedKey, here, enabled.revert);
    }

    // Pre-validate that the target vault copy is readable and not already
    // expired before touching the computer's untracked local credentials.
    const target = pickUsableTarget(vault, provider, key, keys, { allowRenewingExpired: false });
    if (!target.ok) {
      await enabled.revert();
      return unusableTargetChange(provider, target.reason);
    }
    selectedKey = target.key;

    let localBackup: LocalLoginFileBackup = [];
    let removedLocalFiles = false;
    let clearedLocalKeyring = false;
    const droppedStaleMarks: Array<[string, ProviderLoginStateFile["pushed"][string]]> = [];
    const restoreUntrackedLocal = async (): Promise<boolean> => {
      const filesOk = !removedLocalFiles || (localBackup.length > 0 && await restoreLocalLoginFiles(localBackup));
      if (filesOk && droppedStaleMarks.length > 0) {
        for (const [entry, mark] of droppedStaleMarks) state.pushed[entry] = mark;
        saveState(state);
      }
      return filesOk && !clearedLocalKeyring;
    };

    const hadOsStore = Boolean(carryRow(provider).osStore?.(s.ctx));
    localBackup = snapshotLocalLoginFiles(provider, localSlot, s.ctx, now());
    try {
      const remove = () => removeLocalLogins(provider, localSlot, s.ctx, now());
      const files = await (deps.renewer?.withLock ? deps.renewer.withLock(remove) : remove()) ?? "kept";
      if (files === "kept") {
        await enabled.revert();
        return failed(`${STUCK_MESSAGES(nameOf(provider))[provider === "qwen" ? "own_settings" : "in_use"]} Nothing changed.`);
      }
      removedLocalFiles = files === "removed";
      const cleared = await deps.signOutOfOwnLogin?.(provider) ?? null;
      clearedLocalKeyring = hadOsStore && (cleared != null || peekAntigravityKeyringPresent() === false);
      if (provider === "antigravity" && state.keychain?.antigravity && (cleared != null || peekAntigravityKeyringPresent() === false)) {
        delete state.keychain.antigravity;
        saveState(state);
      }
    } catch (error) {
      deps.logger.warn("provider_login.sign_out_failed", { provider, code: (error as NodeJS.ErrnoException)?.code ?? null });
      const restored = await restoreUntrackedLocal();
      await enabled.revert();
      return failed(restored
        ? `${nameOf(provider)} couldn't sign out its local login on this computer. Nothing changed.`
        : `${nameOf(provider)} removed its local sign-in file, but couldn't clear its OS keyring login on this computer.`);
    }
    // Drop any stale removed-from-account upload mark for this slot so capture
    // immediately sees the cleared slot. Keep a copy for rollback on failure.
    for (const entry of Object.keys(state.pushed)) {
      if (isLiveRow(entry)) continue;
      const pushed = parseProviderLoginKey(entry);
      if (pushed && pushed.provider === provider && cloudChoiceKey(pushed.provider, pushed.slot) === place) {
        droppedStaleMarks.push([entry, state.pushed[entry]!]);
        delete state.pushed[entry];
      }
    }
    if (droppedStaleMarks.length > 0) saveState(state);
    // Clear cached slot observations before `applySelected` arms `chosen[place]`
    // and runs its pass, so no unrelated synced account can auto-apply first.
    if (place) clearLocalSlotsForPlace(s, provider, place);
    return await applySelected(at, provider, place, selectedKey, here, enabled.revert, restoreUntrackedLocal);
  }

  /** Another computer, or DAEX Cloud: the account knows now, and that computer does it at its next pass. */
  async function changeElsewhere(vault: ProviderLoginVault, provider: ProviderLoginProvider, key: string, keys: string[], machineKey: string, on: boolean): Promise<ProviderLoginChange> {
    const cloud = machineKey === DAEX_CLOUD_WHERE_KEY;
    if (cloud && keys.every(isCodexAccountKey)) return failed(`${BRAND.CLOUD_NAME} uses the main Codex login of your computers, not an extra account. Nothing changed.`);
    const told = await setWhere(vault, keys, { machine: machineKey, on });
    if (told !== "ok") return failed(WHERE_FAILED[told]);
    if (cloud) {
      // The older switch of the same thing, which every app reads.
      const setting = cloudSetting();
      setting.off = on ? setting.off.filter((entry) => !keys.includes(entry)) : [...new Set([...setting.off, ...keys])];
      if (on) {
        const parsed = parseProviderLoginKey(key);
        const place = parsed ? cloudChoiceKey(parsed.provider, parsed.slot) : key;
        // Pin this account for DAEX Cloud so a background refresh of another
        // account on another computer cannot silently take DAEX Cloud back.
        setting.inUse[place] = key;
      } else {
        for (const [place, picked] of Object.entries(setting.inUse)) if (keys.includes(picked)) delete setting.inUse[place];
      }
      await jobs.saveSetting(setting);
      return { result: "done", message: on ? `${BRAND.CLOUD_NAME} can use this ${nameOf(provider)} account.` : `${BRAND.CLOUD_NAME} no longer uses this ${nameOf(provider)} account.` };
    }
    if (on) {
      const settings = deps.settings();
      const raw = settings?.get(ACCOUNT_SCOPE_ALL, PROVIDER_LOGINS_CLOUD_SETTING);
      const fields = isRecord(raw) ? raw : { v: 1 };
      const all = isRecord(fields.turnedOn) ? fields.turnedOn : {};
      const mine = isRecord(all[machineKey]) ? all[machineKey] as Record<string, unknown> : {};
      const parsed = parseProviderLoginKey(key);
      const place = parsed ? cloudChoiceKey(parsed.provider, parsed.slot) : key;
      const turnedOn = { ...all, [machineKey]: { ...mine, [place]: { key, at: now() } satisfies TurnedOn } };
      if (!settings?.set?.(ACCOUNT_SCOPE_ALL, PROVIDER_LOGINS_CLOUD_SETTING, { ...fields, turnedOn })) return failed(WHERE_FAILED.unavailable);
    }
    return { result: "later_offline", message: `That computer ${on ? "signs in to" : "signs out of"} ${nameOf(provider)} when it is back on.` };
  }

  /** How to end one copy's login at its provider; null when DAEX can't (another provider, an unreadable copy). */
  function loginToEnd(provider: ProviderLoginProvider, copy: ReturnType<typeof readProviderLoginPayload>): { id: string; end: () => Promise<boolean> } | null {
    if (provider === "codex") {
      const file = copy?.files.find((entry) => entry.rel === "auth.json");
      const bytes = file ? carriedFileBytes(file) : null;
      return bytes && deps.endCodexLogin ? { id: shortHash(bytes), end: () => deps.endCodexLogin!(bytes) } : null;
    }
    if (provider === "opencode") {
      const row = copy?.parts?.openCodeCredential;
      const value = isRecord(row) && isRecord(row.value) ? row.value : null;
      return value && deps.endOpenCodeLogin ? { id: shortHash(JSON.stringify(value)), end: () => deps.endOpenCodeLogin!(value) } : null;
    }
    return null;
  }

  function loginChanged(provider: ProviderLoginProvider): void {
    noteProviderLoginChanged(provider);
  }

  /** A sign-out here that the account has no part in: no copy of this login is in it, or there is no account. */
  async function signOutOnlyHere(provider: ProviderLoginProvider, slot: string | null, evenIfInUse: boolean): Promise<ProviderLoginChange> {
    const chats = evenIfInUse ? 0 : countProviderLoginInUse(provider);
    if (chats) return inUse(provider, chats);
    const name = nameOf(provider);
    let clearedOwn: ProviderOwnSignOut = null;
    try {
      const remove = () => removeLocalLogins(provider, slot, s.ctx, now());
      const files = await (deps.renewer?.withLock ? deps.renewer.withLock(remove) : remove()) ?? "kept";
      if (files === "kept") return failed(`${STUCK_MESSAGES(name)[provider === "qwen" ? "own_settings" : "in_use"]} Nothing changed.`);
      clearedOwn = await deps.signOutOfOwnLogin?.(provider) ?? null;
      if (files === "none" && !clearedOwn) return failed(`${BRAND.NAME} found no ${name} login it can remove on this computer. Sign out in ${name} itself.`);
    } catch (error) {
      deps.logger.warn("provider_login.sign_out_failed", { provider, code: (error as NodeJS.ErrnoException)?.code ?? null });
      return failed(`${name} couldn't sign out on this computer. Try again.`);
    }
    // It stays signed out: no copy in the account takes its place by itself.
    const accountUserId = deps.staticOff ? null : deps.accountUserId();
    const place = cloudChoiceKey(provider, slot ?? "base");
    if (accountUserId) {
      await s.drainInFlight();
      const applied = await jobs.loadApplied(accountUserId);
      if (applied.applied[place]) delete applied.applied[place];
      if (applied.chosen?.[place]) delete applied.chosen[place];
      applied.declined = { ...(applied.declined ?? {}), [place]: now() };
      saveApplied(applied);
      // Only here: a copy that other computers use stays in the account.
      const state = loadState(accountUserId);
      if (provider === "antigravity" && state.keychain?.antigravity && (clearedOwn != null || peekAntigravityKeyringPresent() === false)) {
        delete state.keychain.antigravity;
      }
      for (const key of Object.keys(state.pushed)) {
        const parsed = parseProviderLoginKey(key);
        if (parsed?.provider === provider && cloudChoiceKey(provider, parsed.slot) === place) delete state.pushed[key];
      }
      saveState(state);
    }
    clearLocalSlotsForPlace(s, provider, place, { resetToSignedOut: true });
    loginChanged(provider);
    return { result: "done", message: `Signed out of ${name} on this computer.` };
  }

  /**
   * A Claude pass on one of the person's own computers: the account setting
   * names the computers that use it (`claudePassMachines`). This computer's
   * pass reconcile (claudePassSync.ts) makes or removes its account at once;
   * another computer does it at its next reconcile. No login file moves.
   */
  async function claudePassOnComputer(key: string, on: boolean, elsewhere: string | null, evenIfInUse: boolean): Promise<ProviderLoginChange> {
    const vault = deps.staticOff ? null : deps.vault();
    const settings = deps.staticOff ? null : deps.settings();
    const accountUserId = deps.staticOff ? null : deps.accountUserId();
    if (!accountUserId) return failed(`${OFF_MESSAGES[deps.staticOff ?? "signed_out"]} Nothing changed.`);
    if (!vault || !settings?.set) return failed(`${OFF_MESSAGES.vault_unavailable} Nothing changed.`);
    const targetMachine = elsewhere ?? (deps.machine()?.machineKey?.trim() || null);
    if (targetMachine === DAEX_CLOUD_WHERE_KEY) {
      return failed(`${BRAND.CLOUD_NAME} has its own switch for this Claude pass. Nothing changed.`);
    }
    if (!targetMachine) return failed(`${BRAND.NAME} couldn't tell which computer this is. Nothing changed.`);
    if (on) {
      const pass = parseClaudePass(vault.get(ACCOUNT_SCOPE_ALL, PROVIDER_LOGIN_VAULT_KIND, key));
      if (!pass || pass.endedAt != null) {
        return { result: "sign_in_there", message: "That Claude pass is no longer active. Sign in on this computer instead." };
      }
      if (!claudePassVerifiedEmail(pass.account)) {
        return { result: "sign_in_there", message: "That Claude pass isn't verified for this account yet. Sign in on this computer instead." };
      }
    } else if (!elsewhere && !evenIfInUse) {
      const chats = countProviderLoginInUse("claude", [claudePassAccountId(key)]);
      if (chats > 0) return inUse("claude", chats);
    }
    const raw = settings.get(ACCOUNT_SCOPE_ALL, PROVIDER_LOGINS_CLOUD_SETTING);
    if (!settings.set(ACCOUNT_SCOPE_ALL, PROVIDER_LOGINS_CLOUD_SETTING, withClaudePassOnMachine(raw, targetMachine, key, on))) {
      return failed(WHERE_FAILED.unavailable);
    }
    if (elsewhere) {
      return { result: "later_offline", message: `That computer ${on ? "starts using" : "stops using"} this Claude pass at its next check, or when it is back on.` };
    }
    // The pass reconcile hears this and makes (or removes) the account here before the answer.
    notifyProviderLoginPass({ accountUserId, cloudComputer: deps.cloudComputer, providers: ["claude"], captureOff: null });
    if (on && vault.health?.().syncReady === false) {
      return {
        result: "finishing",
        message: "This computer will start using this Claude pass as soon as your account finishes syncing.",
      };
    }
    return {
      result: "done",
      message: on ? "This computer uses this Claude pass now." : "This computer no longer uses this Claude pass.",
    };
  }

  async function copilot(on: boolean, elsewhere: boolean, evenIfInUse: boolean): Promise<ProviderLoginChange> {
    if (elsewhere) return failed("Copilot's login stays on each computer. Change it there while that computer is on. Nothing changed.");
    const chats = on || evenIfInUse ? 0 : countProviderLoginInUse("copilot");
    if (chats) return inUse("copilot", chats);
    let own: ProviderOwnSignOut = null;
    try {
      own = on ? null : await deps.signOutOfOwnLogin?.("copilot") ?? null;
    } catch (error) {
      deps.logger.warn("provider_login.sign_out_failed", { provider: "copilot", code: (error as NodeJS.ErrnoException)?.code ?? null });
      return failed("Copilot couldn't sign out on this computer. Try again.");
    }
    // With no login of its own, Copilot goes on with the GitHub CLI's, which git uses too: only DAEX's use of it is off.
    if (!own?.next) setProviderOffHere("copilot", !on, deps.adeDir);
    loginChanged("copilot");
    if (own) return { result: "done", message: own.next ? `Signed out. Copilot uses ${own.next} on this computer now.` : "Signed out of Copilot on this computer." };
    return {
      result: "done",
      message: on
        ? `${BRAND.NAME} uses Copilot on this computer, with the GitHub login it already has.`
        : `${BRAND.NAME} no longer uses Copilot on this computer. The GitHub login that git uses stays.`,
    };
  }

  return {
    async setOnComputer(args: {
      provider: ProviderLoginProvider; key?: string | null; slot?: string | null; on: boolean; machineKey?: string | null; replace?: boolean; evenIfInUse?: boolean;
    }): Promise<ProviderLoginStatus> {
      const { provider, on } = args;
      const thisMachine = deps.staticOff ? null : deps.machine()?.machineKey ?? null;
      // A DAEX Cloud computer answers for DAEX Cloud: it is one machine to the person.
      const elsewhere = args.machineKey && args.machineKey !== thisMachine ? args.machineKey : deps.cloudComputer ? DAEX_CLOUD_WHERE_KEY : null;
      const change = await (async (): Promise<ProviderLoginChange> => {
        if (provider === "copilot") return copilot(on, Boolean(elsewhere), args.evenIfInUse === true);
        // A Claude pass is never a carried login: the account setting names the computers that use it.
        if (provider === "claude" && args.key && isClaudePassKey(args.key)) {
          return await claudePassOnComputer(args.key, on, elsewhere, args.evenIfInUse === true);
        }
        const slot = args.slot ?? null;
        /** A key from an older list can name an account that left: what is here now is another one. */
        const isHere = (entry: string): boolean => !isCodexAccountKey(entry) && [...(s.localStates.get(provider)?.values() ?? [])].some((local) => local.key === entry);
        const onlyHere = !on && !elsewhere ? () => signOutOnlyHere(provider, slot, args.evenIfInUse === true) : null;
        if (onlyHere && carryRow(provider).carry === "fallback") return await onlyHere();
        if (carryRow(provider).carry !== "carried") {
          return { result: "sign_in_there", message: `${nameOf(provider)} signs in and out on each computer. ${BRAND.NAME} never copies its login.` };
        }
        const at = await ready(provider);
        if ("result" in at) {
          // Not known now whether others have a copy of it: this computer may hold the newest one.
          const off = await captureOffReason();
          return onlyHere && !args.key && off && off !== "ade_cloud_unknown" && off !== "vault_unavailable" ? await onlyHere() : at;
        }
        const key = args.key ?? [...presentKeys(at.state)].find((entry) =>
          entry.startsWith(`${provider}/`) && !jobs.codexAccounts?.instanceOf(at.state, new Set([entry])) && (!slot || parseProviderLoginKey(entry)?.slot === slot)) ?? null;
        const keys = key ? keysOfAccount(at.vault, at.state, provider, key) : [];
        if (onlyHere && !keys.length && (!args.key || isHere(args.key))) return await onlyHere();
        if (!key || !keys.length) {
          const row = (await jobs.status(provider)).providers[0];
          return failed(`${row?.message ?? "This sign-in is not in your account."} Nothing changed.`);
        }
        if (elsewhere) return await changeElsewhere(at.vault, provider, key, keys, elsewhere, on);
        return on
          ? await turnOn(at, provider, key, keys, { replace: args.replace === true, evenIfInUse: args.evenIfInUse === true })
          : await turnOff(at, provider, keys, args.evenIfInUse === true);
      })();
      deps.logger.info("provider_login.set_on_computer", { provider, on, elsewhere: Boolean(elsewhere), result: change.result });
      notifyProviderLoginsChanged();
      return await answer(change);
    },

    /** "Sign out" of one Codex account here (`signOutOfSharedLogin`). */
    async signOutHere(instanceId: string): Promise<boolean> {
      if (deps.cloudComputer || deps.staticOff) return false;
      const at = await ready("codex");
      if ("result" in at) {
        // Not known now whether others have a copy: a logout could end theirs.
        const off = await captureOffReason();
        if (off === "ade_cloud_unknown" || off === "vault_unavailable" || !off) throw new Error(at.message);
        return false;
      }
      const { vault, state } = at;
      const key = [...presentKeys(state)].find((entry) => entry.startsWith("codex/")
        && (jobs.codexAccounts?.instanceOf(state, new Set([entry])) ?? "codex") === instanceId);
      const keys = key ? keysOfAccount(vault, state, "codex", key) : [];
      if (!keys.length) return false;
      const change = await turnOff(at, "codex", keys, true);
      if (change.result === "failed") throw new Error(change.message);
      return true;
    },

    /** "Use it on", before a sign-in here. */
    async chooseComputers(args: { provider: ProviderLoginProvider; where: WhereScope | null }): Promise<ProviderLoginStatus> {
      const accountUserId = deps.staticOff ? null : deps.accountUserId();
      if (!accountUserId) throw new Error(OFF_MESSAGES[deps.staticOff ?? "signed_out"]);
      await s.drainInFlight();
      const state = loadState(accountUserId);
      const { [args.provider]: _before, ...rest } = state.nextWhere ?? {};
      state.nextWhere = args.where ? { ...rest, [args.provider]: { where: args.where, at: now() } } : rest;
      saveState(state);
      return await jobs.status();
    },

    /**
     * End one account: every computer and DAEX Cloud removes its copy, the ones
     * that are off when they return. For Codex and OpenCode, DAEX also ends the
     * login itself, at OpenAI or opencode.ai.
     */
    async signOutEverywhere(args: { provider: ProviderLoginProvider; key: string; evenIfInUse?: boolean }): Promise<ProviderLoginStatus> {
      const { provider } = args;
      if (carryRow(provider).carry !== "carried" || provider === "copilot") {
        return await answer({ result: "sign_in_there", message: `${nameOf(provider)} signs out on each computer. ${BRAND.NAME} never copies its login.` });
      }
      const at = await ready(provider);
      if ("result" in at) return await answer(at);
      const { vault, state } = at;
      const keys = keysOfAccount(vault, state, provider, args.key);
      if (!keys.length) return await answer(failed("That sign-in is not in your account. Nothing changed."));
      const ask = args.evenIfInUse ? null : askInUse(provider, keys, state);
      if (ask) return await answer(ask);
      // Read before the account drops them: ending a login takes its full copy.
      const logins = keys.map((key) => loginToEnd(provider, readProviderLoginPayload(vault.get(ACCOUNT_SCOPE_ALL, PROVIDER_LOGIN_VAULT_KIND, key))));
      const told = await setWhere(vault, keys, { end: true });
      if (told !== "ok") return await answer(failed(WHERE_FAILED[told]));
      const gone = await settle(vault, provider, noneHere(state, keys));
      let ended = true;
      const tried = new Set<string>();
      for (const login of logins) {
        if (login && tried.has(login.id)) continue;
        if (login) tried.add(login.id);
        ended = Boolean(login && await login.end().catch((error: unknown) => {
          warn("provider_login.end_failed", error);
          return false;
        })) && ended;
      }
      deps.logger.info("provider_login.signed_out_everywhere", { provider, copies: keys.length, ended });
      notifyProviderLoginsChanged();
      return await answer({
        result: gone ? "done" : "finishing",
        ended,
        message: ended
          ? `Signed out of ${nameOf(provider)} everywhere.`
          : `${BRAND.NAME} removes this ${nameOf(provider)} login from every computer. To end it at the provider too, use the provider's website.`,
      });
    },
  };
}
