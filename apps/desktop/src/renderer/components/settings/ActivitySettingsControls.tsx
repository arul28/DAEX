import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ElementType, type ReactNode } from "react";
import {
  DesktopTower,
  HourglassMedium,
  LockKey,
  SpeakerHigh,
} from "@phosphor-icons/react";

import {
  ATTENTION_DEVICE_NAMES_FEATURE,
  ATTENTION_SCOPE_EVENT_POLICIES_FEATURE,
  DEFAULT_ATTENTION_PREFERENCES,
  upgradeAttentionEventPolicies,
  type AttentionAccountDevice,
  type AttentionPreferences,
  type AttentionScopePatch,
} from "../../../shared/types";
import { applyAttentionScopePatchLocally } from "../../../shared/attention/attentionScope";
import { ipcErrorMessage } from "../../lib/format";
import { captureError } from "../../../shared/sentry/capture";
import { isMac } from "../../lib/platform";
import { useAccountStatus } from "../../lib/account";
import { useActivityStore } from "../../state/activityStore";
import { attentionDeviceKindNoun } from "./PhoneNameField";
import { BRAND } from "../../../shared/brand";

/**
 * The Activity settings model, and the rows the gear in the Activity popover
 * and pane shows. Settings › Notifications (`notifications/`) reads and saves
 * through the same model, so what saving means has one answer.
 */

export const ESCALATION_OPTIONS = [
  { value: "0", label: "Immediately" },
  { value: "30", label: "After 30 seconds" },
  { value: "120", label: "After 2 minutes" },
  { value: "300", label: "After 5 minutes" },
];

export const DOCK_BADGE_SCOPE_OPTIONS: {
  value: AttentionPreferences["account"]["dockBadgeScope"];
  label: string;
}[] = [
  { value: "local", label: "This computer" },
  { value: "account", label: "All my computers" },
];

export type ActivityMachineOption = {
  machineKey: string;
  name: string;
  online: boolean;
};

export type ActivityProjectOption = {
  /** The key project settings use (`AttentionProjectRef.settingsKey`). */
  projectId: string;
  name: string;
};

/** A place notification settings can differ from the account's. */
export type NotificationScopeCollection = "projects" | "machines" | "devices";

export type ActivitySettingsModel = ReturnType<typeof useActivitySettings>;


/**
 * Account fields an older build may still carry. The notch that read them is
 * gone, so they are dropped on load and never saved back to the account.
 */
const RETIRED_ACCOUNT_PREFERENCE_KEYS = ["notchRevealMode", "notchExpandedPanel"] as const;

function normalizeActivityPreferences(
  preferences: AttentionPreferences,
): AttentionPreferences {
  const saved = upgradeAttentionEventPolicies(preferences.account ?? {});
  const account: AttentionPreferences["account"] & Record<string, unknown> = {
    ...DEFAULT_ATTENTION_PREFERENCES.account,
    ...saved,
    // The defaults hold only the item events (see DEFAULT_ATTENTION_PREFERENCES).
    eventPolicies: {
      ...DEFAULT_ATTENTION_PREFERENCES.account.eventPolicies,
      ...saved.eventPolicies,
    },
    quietHours: {
      ...DEFAULT_ATTENTION_PREFERENCES.account.quietHours,
      ...saved.quietHours,
    },
  };
  for (const key of RETIRED_ACCOUNT_PREFERENCE_KEYS) delete account[key];
  return {
    ...DEFAULT_ATTENTION_PREFERENCES,
    ...preferences,
    account,
    devices: preferences.devices ?? {},
    machines: preferences.machines ?? {},
    projects: preferences.projects ?? {},
    mutedSessionIds: preferences.mutedSessionIds ?? [],
  };
}

/**
 * Load, hold, and persist every Activity preference. Both surfaces call this,
 * so "what does saving mean" has exactly one answer no matter which gear the
 * user reached for.
 */
export function useActivitySettings({ includeDevices = false }: { includeDevices?: boolean } = {}) {
  const { status: accountStatus } = useAccountStatus();
  const accountOwnerId = accountStatus.signedIn ? accountStatus.userId : null;
  const itemsById = useActivityStore((state) => state.itemsById);

  const [preferences, setPreferences] = useState<AttentionPreferences>(
    DEFAULT_ATTENTION_PREFERENCES,
  );
  const [loading, setLoading] = useState(true);
  // The account's real preferences never arrived. Every control is locked:
  // saving now would write the defaults above over them.
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveErrors, setSaveErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [saved, setSaved] = useState(false);
  const [loadedOwnerId, setLoadedOwnerId] = useState<string | null>(null);
  const [savingTargets, setSavingTargets] = useState<ReadonlySet<string>>(() => new Set());
  const accountScope = useRef({ ownerId: accountOwnerId, pending: new Set<string>() });
  useLayoutEffect(() => {
    accountScope.current = { ownerId: accountOwnerId, pending: new Set() };
    setSavingTargets(accountScope.current.pending);
    setSaved(false);
    setLoadError(null);
    setSaveErrors(new Map());
    setLoadedOwnerId(null);
  }, [accountOwnerId]);
  const mounted = useRef(true);
  const savedTimer = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (savedTimer.current != null) window.clearTimeout(savedTimer.current);
    };
  }, []);

  useEffect(() => {
    const api = typeof window !== "undefined" ? window.ade?.attention : null;
    if (!api || !accountOwnerId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void api.getPreferences(accountOwnerId)
      .then((next) => {
        if (cancelled || !mounted.current) return;
        // `null`: the account service is unreachable right now.
        if (!next) {
          setLoadFailed(true);
          setLoadError(`${BRAND.NAME} can’t reach its account service right now, so your Activity settings didn’t load.`);
          return;
        }
        setPreferences(normalizeActivityPreferences(next));
        setLoadedOwnerId(accountOwnerId);
        setLoadFailed(false);
        setLoadError(null);
      })
      .catch((loadError: unknown) => {
        if (cancelled || !mounted.current) return;
        setLoadFailed(true);
        setLoadError(ipcErrorMessage(loadError)
          || `${BRAND.NAME} couldn’t load your Activity settings.`);
      })
      .finally(() => {
        if (!cancelled && mounted.current) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [accountOwnerId, loadAttempt]);

  // The account's phones. A host without the call lists none; a failed read
  // says so under Machines (with Retry), and every other setting still works.
  const [phoneLoadAttempt, setPhoneLoadAttempt] = useState(0);
  const [phoneRoster, setPhoneRoster] = useState<{
    ownerId: string;
    phones: AttentionAccountDevice[] | null;
  } | null>(null);
  const ownPhoneRoster = phoneRoster?.ownerId === accountOwnerId ? phoneRoster : null;
  const canReadDevices = includeDevices && typeof window !== "undefined" && Boolean(window.ade?.attention?.listDevices);
  useEffect(() => {
    setPhoneRoster(null);
    if (!canReadDevices || !accountOwnerId) return;
    const listDevices = window.ade.attention?.listDevices;
    if (!listDevices) return;
    let cancelled = false;
    void listDevices(accountOwnerId)
      .then((next) => {
        if (!cancelled && mounted.current) setPhoneRoster({ ownerId: accountOwnerId, phones: next });
      })
      .catch((listError: unknown) => {
        if (cancelled || !mounted.current) return;
        setPhoneRoster({ ownerId: accountOwnerId, phones: null });
        captureError(listError, { tags: { area: "activity_settings", step: "list_phones" }, fingerprint: ["activity_settings", "list_phones"] });
      });
    return () => { cancelled = true; };
  }, [accountOwnerId, canReadDevices, phoneLoadAttempt]);

  const retryLoad = useCallback(() => setLoadAttempt((attempt) => attempt + 1), []);
  const retryPhones = useCallback(() => setPhoneLoadAttempt((attempt) => attempt + 1), []);

  const flashSaved = useCallback(() => {
    setSaved(true);
    if (savedTimer.current != null) window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => {
      if (mounted.current) setSaved(false);
    }, 1_600);
  }, []);

  const setSaveError = useCallback((key: string, message: string | null) => {
    setSaveErrors((current) => {
      if (message == null && !current.has(key)) return current;
      const next = new Map(current);
      if (message == null) next.delete(key);
      else next.set(key, message);
      return next;
    });
  }, []);

  /**
   * One write under `key`, after the caller's own checks: it counts as
   * pending until it settles, and its answer is dropped if the account
   * changed or the page closed meanwhile. A success clears the key's error
   * and flashes Saved; a failure stores the caller's message. Resolves true
   * only when the write saved and its answer was applied.
   */
  const runPendingWrite = useCallback(async <T,>(
    scope: typeof accountScope.current,
    key: string,
    write: () => Promise<T>,
    handlers: {
      saved?: (result: T) => void;
      /** Runs before the error is stored, e.g. to restore a value shown early. */
      rollback?: () => void;
      failed: (error: unknown) => string;
    },
  ): Promise<boolean> => {
    scope.pending.add(key);
    setSavingTargets(new Set(scope.pending));
    try {
      const result = await write();
      if (!mounted.current || accountScope.current !== scope) return false;
      handlers.saved?.(result);
      setSaveError(key, null);
      flashSaved();
      return true;
    } catch (saveError) {
      if (!mounted.current || accountScope.current !== scope) return false;
      handlers.rollback?.();
      setSaveError(key, handlers.failed(saveError));
      return false;
    } finally {
      scope.pending.delete(key);
      if (mounted.current && accountScope.current === scope) setSavingTargets(new Set(scope.pending));
    }
  }, [flashSaved, setSaveError]);

  const updateAccount = useCallback(async (patch: Partial<AttentionPreferences["account"]>) => {
    const scope = accountScope.current;
    if (!accountOwnerId || loadFailed || loadedOwnerId !== accountOwnerId || scope.ownerId !== accountOwnerId || scope.pending.has("account")) return;
    const api = window.ade?.attention;
    if (!api) {
      setSaveError("account", `${BRAND.NAME} couldn’t save your Activity settings.`);
      return;
    }
    // The account endpoint replaces the whole account scope. Keep one save
    // in flight so a failed request can restore its last confirmed value.
    const previous = preferences.account;
    const account = { ...previous, ...patch };
    setPreferences((current) => ({ ...current, account }));
    await runPendingWrite(scope, "account", () => api.putPreferences(accountOwnerId, { ...preferences, account }), {
      rollback: () => setPreferences((current) => ({ ...current, account: previous })),
      failed: (saveError) => ipcErrorMessage(saveError)
        || `${BRAND.NAME} couldn’t save your Activity settings.`,
    });
  }, [accountOwnerId, loadFailed, loadedOwnerId, preferences, runPendingWrite, setSaveError]);

  /** Change one project, machine or phone scope through its own relay route. */
  const updateScope = useCallback(async (
    collection: NotificationScopeCollection,
    id: string,
    patch: AttentionScopePatch,
  ) => {
    const account = accountScope.current;
    if (!accountOwnerId || loadedOwnerId !== accountOwnerId || loadFailed || account.ownerId !== accountOwnerId) return;
    const api = window.ade?.attention;
    const put = collection === "machines"
      ? api?.putMachinePreferences
      : collection === "devices"
        ? api?.putDevicePreferences
        : api?.putProjectPreferences;
    const noun = collection === "machines" ? "machine" : collection === "devices" ? "phone" : "project";
    const key = `${collection}:${id}`;
    if (!put) {
      setSaveError(key, `This ${BRAND.NAME} build can’t change per-${noun} notifications yet.`);
      return;
    }
    if (account.pending.has(key)) return;
    await runPendingWrite(account, key, () => put(accountOwnerId, id, patch), {
      saved: () => setPreferences((current) => {
        const next = applyAttentionScopePatchLocally(current[collection][id], patch);
        const scopes = { ...current[collection] };
        if (Object.keys(next).length > 0) scopes[id] = next;
        else delete scopes[id];
        return { ...current, [collection]: scopes };
      }),
      failed: (saveError) => ipcErrorMessage(saveError)
        || `${BRAND.NAME} couldn’t change notifications for that ${noun}.`,
    });
  }, [accountOwnerId, loadFailed, loadedOwnerId, runPendingWrite, setSaveError]);

  const setMachineMuted = useCallback(
    (machineKey: string, muted: boolean) => updateScope("machines", machineKey, { notificationsEnabled: !muted }),
    [updateScope],
  );
  const setPhoneNotificationsEnabled = useCallback(
    (deviceId: string, enabled: boolean) => updateScope("devices", deviceId, { deviceDeliveryEnabled: enabled }),
    [updateScope],
  );

  /**
   * Name a phone on the account, or clear its name with `null`. The relay
   * cleans and stores it; the row then shows what it stored. Resolves true
   * when the name saved, so the row can close its field. A rename started
   * before an account switch is dropped, like every other scope write here.
   */
  const renameDevice = useCallback(async (
    phone: AttentionAccountDevice,
    customName: string | null,
  ): Promise<boolean> => {
    const account = accountScope.current;
    if (!accountOwnerId || loadedOwnerId !== accountOwnerId || loadFailed || account.ownerId !== accountOwnerId) return false;
    const key = `devices:${phone.deviceId}:name`;
    const failed = `Couldn’t rename this ${attentionDeviceKindNoun(phone)}.`;
    const rename = window.ade?.attention?.renameDevice;
    // The model hands `renameDevice` to any caller; only the row checks
    // `deviceNamesAvailable` first.
    if (!rename) {
      setSaveError(key, failed);
      return false;
    }
    if (account.pending.has(key)) return false;
    return runPendingWrite(account, key, () => rename(accountOwnerId, phone.deviceId, customName), {
      saved: (stored) => setPhoneRoster((current) => current && current.ownerId === accountOwnerId && current.phones
        ? {
            ...current,
            phones: current.phones.map((entry) => entry.deviceId === phone.deviceId
              ? { ...entry, customName: stored.customName, name: stored.customName ?? entry.reportedName }
              : entry),
          }
        : current),
      failed: () => failed,
    });
  }, [accountOwnerId, loadFailed, loadedOwnerId, runPendingWrite, setSaveError]);

  // The roster comes from the snapshot on screen, so it can only ever offer
  // machines the account actually has.
  const machines = useMemo<ActivityMachineOption[]>(() => {
    const byKey = new Map<string, ActivityMachineOption>();
    for (const item of Object.values(itemsById)) {
      const existing = byKey.get(item.machine.machineKey);
      if (existing) {
        existing.online = existing.online || item.machine.online;
        continue;
      }
      byKey.set(item.machine.machineKey, {
        machineKey: item.machine.machineKey,
        name: item.machine.name,
        online: item.machine.online,
      });
    }
    return [...byKey.values()].sort((left, right) => left.name.localeCompare(right.name));
  }, [itemsById]);

  // Projects the account has Activity for, by their settings key (the
  // repository, so every checkout of it is one choice), plus any project that
  // already has its own settings.
  const projects = useMemo<ActivityProjectOption[]>(() => {
    const byId = new Map<string, ActivityProjectOption>();
    for (const item of Object.values(itemsById)) {
      const projectId = item.project.settingsKey?.trim() || item.project.canonicalId?.trim();
      if (!projectId || byId.has(projectId)) continue;
      byId.set(projectId, { projectId, name: item.project.name });
    }
    for (const projectId of Object.keys(preferences.projects)) {
      // A repository key reads as itself; a folder's checkout id gets a short tag
      // so two such projects stay distinguishable.
      if (!byId.has(projectId)) {
        byId.set(projectId, {
          projectId,
          name: projectId.includes("/") ? projectId : `Project not in Activity · ${projectId.slice(0, 8)}`,
        });
      }
    }
    return [...byId.values()].sort((left, right) => left.name.localeCompare(right.name));
  }, [itemsById, preferences.projects]);

  const busy = loading || !accountOwnerId || loadedOwnerId !== accountOwnerId || loadFailed;
  const error = loadError ?? saveErrors.get("account") ?? saveErrors.values().next().value ?? null;
  return {
    accountOwnerId,
    signedOut: !accountOwnerId,
    loading,
    loadFailed,
    retryLoad,
    retryPhones,
    /** Controls are read-only: loading, signed out, or the real values never arrived. */
    busy,
    accountBusy: busy || savingTargets.has("account"),
    savingTargets,
    error,
    saved: saved && error == null,
    preferences,
    account: preferences.account,
    machines,
    projects,
    /**
     * The account service merges per-scope events (an older one let one
     * scoped event replace the account's whole map), so Settings may offer
     * events per project, computer and phone.
     */
    scopedEventsAvailable: Boolean(preferences.relayFeatures?.includes(ATTENTION_SCOPE_EVENT_POLICIES_FEATURE)),
    /** The account service stores a phone's custom name, and this host can send one. */
    deviceNamesAvailable: Boolean(preferences.relayFeatures?.includes(ATTENTION_DEVICE_NAMES_FEATURE))
      && typeof window !== "undefined"
      && Boolean(window.ade?.attention?.renameDevice),
    renameDevice,
    projectScopesAvailable: typeof window !== "undefined" && Boolean(window.ade?.attention?.putProjectPreferences),
    updateAccount,
    updateScope,
    setMachineMuted,
    machineMuted: (machineKey: string) =>
      preferences.machines[machineKey]?.notificationsEnabled === false,
    phones: ownPhoneRoster?.phones ?? [],
    phonesFailed: ownPhoneRoster?.phones === null,
    phonesLoading: Boolean(accountOwnerId && canReadDevices && !ownPhoneRoster),
    setPhoneNotificationsEnabled,
    phoneNotificationsEnabled: (deviceId: string) =>
      preferences.devices[deviceId]?.deviceDeliveryEnabled !== false,
    phoneHasNotificationsEnabled: (deviceId: string) =>
      preferences.devices[deviceId]?.notificationsEnabled !== false,
  };
}

function PopoverRow({
  icon: Icon,
  label,
  description,
  badge,
  disabled,
  control,
}: {
  icon: ElementType;
  label: string;
  description: string;
  badge?: string;
  disabled?: boolean;
  control: ReactNode;
}) {
  return (
    <div className="activity-settings-row" data-disabled={disabled || undefined}>
      <span className="activity-settings-row-icon" aria-hidden>
        <Icon size={16} weight="duotone" />
      </span>
      <span className="activity-settings-row-copy">
        <span>
          <strong>{label}</strong>
          {badge ? <small>{badge}</small> : null}
        </span>
        <em>{description}</em>
      </span>
      {control}
    </div>
  );
}

function PopoverSwitch({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      className="activity-settings-switch"
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

/** The compact rows of the Activity popover. */
export function ActivitySettingsControls({ model }: { model: ActivitySettingsModel }) {
  const {
    account,
    accountBusy: busy,
    machines,
    updateAccount,
    setMachineMuted,
    machineMuted,
  } = model;

  return (
    <>
      <section>
        <h3>Account</h3>
        <PopoverRow
          icon={DesktopTower}
          label={isMac ? "Dock badge counts" : "App badge counts"}
          description="Choose whether the app badge counts this computer or your whole account."
          disabled={busy}
          control={
            <select
              aria-label={isMac ? "Dock badge counts" : "App badge counts"}
              value={account.dockBadgeScope}
              disabled={busy}
              onChange={(event) => updateAccount({
                dockBadgeScope: event.target.value as AttentionPreferences["account"]["dockBadgeScope"],
              })}
            >
              {DOCK_BADGE_SCOPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          }
        />
        <PopoverRow
          icon={SpeakerHigh}
          label="Activity sounds"
          description="Restrained cues for events that need you."
          disabled={busy}
          control={
            <PopoverSwitch
              label="Activity sounds"
              checked={account.soundsEnabled}
              disabled={busy}
              onChange={(soundsEnabled) => updateAccount({ soundsEnabled })}
            />
          }
        />
        <PopoverRow
          icon={LockKey}
          label="Hide previews"
          description="Use private summaries instead of agent text on ambient surfaces."
          disabled={busy}
          control={
            <PopoverSwitch
              label="Hide previews"
              checked={account.hideDetails}
              disabled={busy}
              onChange={(hideDetails) => updateAccount({ hideDetails })}
            />
          }
        />
        <PopoverRow
          icon={HourglassMedium}
          label="Escalate to phone"
          description="How long an event waits on the desktop before your phone is used too."
          disabled={busy || !account.desktopFirstEnabled}
          control={
            <select
              aria-label="Escalate to phone"
              value={String(account.desktopFirstDelaySeconds)}
              disabled={busy || !account.desktopFirstEnabled}
              onChange={(event) => updateAccount({
                desktopFirstDelaySeconds: Number(event.target.value),
              })}
            >
              {ESCALATION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          }
        />
      </section>

      {machines.length > 0 ? (
        <section>
          <h3>Machines</h3>
          <div className="activity-settings-machines">
            {machines.map((machine) => (
              <PopoverRow
                key={machine.machineKey}
                icon={DesktopTower}
                label={machine.name}
                description={
                  model.loadFailed
                    ? "Notification setting didn’t load."
                    : machineMuted(machine.machineKey)
                    ? "Visible in Activity; never notifies."
                    : machine.online
                      ? "Online · notifies normally."
                      : "Offline · notifies when it reconnects."
                }
                control={
                  <PopoverSwitch
                    label={`Notify me about ${machine.name}`}
                    checked={!machineMuted(machine.machineKey)}
                    disabled={model.busy || model.savingTargets.has(`machines:${machine.machineKey}`)}
                    onChange={(enabled) =>
                      void setMachineMuted(machine.machineKey, !enabled)}
                  />
                }
              />
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
